/**
 * lint/reuse.ts — what a relint may keep from the last one.
 *
 * The editor relints after every edit, and most edits touch one composition: the rules that
 * read only the sequences (track scenes, alignment) would find exactly what they found last
 * time, and a rule that works one composition at a time would find the same in every other
 * composition. A rule says which of those it is (`Rule.docReads`); this keeps each such rule's
 * findings keyed on exactly what they were computed from, and hands them back while that is
 * unchanged:
 *
 *   context  — everything besides the document: the scope, the project id, the supplied layers
 *              (each track's and each mix entry's envelope, by content), the label files the
 *              rules and the spread planner read (size + mtime of each), the draft/transcript
 *              overrides. A different context drops every entry. Not the music levels: every edit near a
 *              bed changes them, and the rule that reads them declares nothing and so always runs.
 *   base     — the document without its compositions, by content. Nor its `validity`, which no rule
 *              can read (lint/inputs.ts LintDocument) and the first edit after a load clears.
 *   comp     — each composition, by content.
 *
 *   "sequences"        rule → reused while context + base are unchanged.
 *   "per-composition"  rule → each composition's slice reused while context + base and that
 *                      composition are unchanged; the rest re-run, one composition at a time
 *                      (lint/inputs.ts compositionView), and the slices are put back in order.
 *   undeclared         rule → runs every time.
 *
 * Keys are content hashes, never object identity: nothing here trusts that a document object
 * was not changed in place. What a rule returns is cloned going in and coming out, so a caller
 * that annotates findings (the editor stamps them) can't change what is kept.
 *
 * Not used when the rules run once per sequence twin (an unscoped lint of a project with
 * twins, lint/inputs.ts lintPlan): every rule runs then.
 *
 * The proof is test/lint-reuse.test.ts: after every step of a seeded run of edits, the rows a
 * reusing relint gives are byte-identical to a full relint's.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Composition, DescriptDocument } from "../types.js";
import type { Issue, Rule } from "./types.js";
import { cannotRun, compositionView, lacking, type AllInputs, type Checked, type LintSources, type Stage } from "./inputs.js";
import { labelsDirFor } from "../labels.js";
import { localProjectId } from "../project-local-id.js";

interface Entry {
  /** the context it was computed in: a run still going when another (a new scope) started keeps
   *  writing under its own */
  context: string;
  base: string;
  /** a rule's stage (lint/inputs.ts staged) */
  value?: unknown;
  /** "sequences": the findings */
  all?: Issue[];
  /** "per-composition": each composition's findings, by the composition's hash */
  byComp?: Map<string, Issue[]>;
}

/** What one relint reused, for the server's timing line. */
export interface ReuseStats {
  /** rules whose findings were all reused */
  rules: number;
  /** compositions whose slice was reused, summed over the per-composition rules */
  comps: number;
  /** compositions re-run, summed likewise */
  rerunComps: number;
  /** ms spent hashing the document and the context */
  keyMs: number;
}

/** Results kept per rule (one per context and base): an undo or redo returns to a document, and
 *  inputs, a recent relint saw. */
const HISTORY = 4;
/** Compositions kept beyond the current ones, per rule and base: an undo of a composition edit
 *  brings back a version a recent relint saw. */
const OLD_COMPS = 8;

/** One project's reusable findings. Hold one per open project and pass it to every relint. */
export class LintReuse {
  /** per rule (or stage), the most recent first, one per context and base */
  private entries = new Map<string, Entry[]>();

  /** Forget everything (a change the keys can't see: new rule code, say). */
  clear(): void {
    this.entries.clear();
  }

  /** The checker one run uses: the plan's own check, with reuse for the rules that declare it.
   *  Also gives `inp` its `stage` (lint/inputs.ts staged), keyed like a "sequences" rule. */
  session(src: LintSources, inp: AllInputs, check: (rule: Rule) => Checked): { check: (rule: Rule) => Checked; stats: ReuseStats } {
    const t0 = performance.now();
    // entries are found by context and base together; others age out (HISTORY), so an undo
    // that brings back a context (the mix follows the scenes) brings back its findings
    const context = contextKey(src);
    const base = docBaseHash(src.doc);
    const comps: Composition[] = inp.doc.compositions ?? [];
    let compHashes: string[] | undefined;
    const hashes = () => (compHashes ??= comps.map((c) => sha1(JSON.stringify(c) ?? "")));
    const stats: ReuseStats = { rules: 0, comps: 0, rerunComps: 0, keyMs: performance.now() - t0 };
    (inp as { stage?: Stage }).stage = <T>(key: string, compute: () => T): T => {
      const k = `stage:${key}`;
      const prev = this.find(k, context, base);
      if (prev) return prev.value as T;
      const value = compute();
      this.keep(k, { context, base, value });
      return value;
    };
    const views = new Map<number, AllInputs>(); // shared by the rules of this run (what a view works out, one rule leaves for the next)
    const viewOf = (i: number) => {
      let v = views.get(i);
      if (!v) views.set(i, (v = compositionView(inp, comps[i])));
      return v;
    };

    const run = (rule: Rule): Checked => {
      const missing = lacking(rule.needs, src, inp); // of the whole document, whichever part re-runs
      if (cannotRun(missing)) return { issues: [], missing };
      const fresh = this.find(rule.name, context, base);

      if (rule.docReads === "sequences") {
        if (fresh?.all) {
          stats.rules++;
          return { issues: clone(fresh.all), missing };
        }
        const { issues } = check(rule);
        this.keep(rule.name, { context, base, all: clone(issues) });
        return { issues, missing };
      }

      // per-composition
      const t1 = performance.now();
      const hs = hashes();
      stats.keyMs += performance.now() - t1;
      const out: Issue[] = [];
      const byComp = new Map<string, Issue[]>();
      let reused = 0;
      for (let i = 0; i < comps.length; i++) {
        const h = hs[i];
        let slice = byComp.get(h) ?? fresh?.byComp?.get(h);
        if (slice) reused++;
        else {
          slice = clone(rule.check(viewOf(i)));
          stats.rerunComps++;
        }
        byComp.set(h, slice);
        for (const i of clone(slice)) out.push(i);
      }
      // keep a few older versions too (an undo brings one back)
      let extra = 0;
      for (const [h, slice] of fresh?.byComp ?? []) {
        if (extra >= OLD_COMPS) break;
        if (!byComp.has(h)) {
          byComp.set(h, slice);
          extra++;
        }
      }
      stats.comps += reused;
      if (reused === comps.length && comps.length > 0) stats.rules++;
      this.keep(rule.name, { context, base, byComp });
      return { issues: out, missing };
    };

    return {
      stats,
      check: (rule) => (rule.docReads ? run(rule) : check(rule)),
    };
  }

  private find(name: string, context: string, base: string): Entry | undefined {
    return this.entries.get(name)?.find((e) => e.context === context && e.base === base);
  }

  private keep(name: string, e: Entry): void {
    const rest = (this.entries.get(name) ?? []).filter((x) => !(x.context === e.context && x.base === e.base));
    this.entries.set(name, [e, ...rest].slice(0, HISTORY));
  }
}

const sha1 = (s: string | Buffer): string => crypto.createHash("sha1").update(s).digest("hex");

/** The parts of the document the base hash leaves out. */
const NOT_IN_BASE: ReadonlySet<string> = new Set<keyof DescriptDocument>(["compositions", "validity"]);

/** The document without its compositions, by content. */
export function docBaseHash(doc: DescriptDocument): string {
  const h = crypto.createHash("sha1");
  for (const k of Object.keys(doc).sort()) {
    if (NOT_IN_BASE.has(k)) continue;
    h.update(`${k}\0${JSON.stringify((doc as unknown as Record<string, unknown>)[k]) ?? "u"}\0`);
  }
  return h.digest("hex");
}

/** An envelope's hash, once per array (envelopes are never written once made). */
const envHash = new WeakMap<Float64Array, string>();
function envelopeHash(a: Float64Array): string {
  let h = envHash.get(a);
  if (!h) envHash.set(a, (h = sha1(Buffer.from(a.buffer, a.byteOffset, a.byteLength))));
  return h;
}

/** Every file in a folder, name + size + mtime; the folder's absence is a value too. */
function dirStamp(dir: string): string {
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return `${dir}:absent`;
  }
  return (
    `${dir}:` +
    names
      .map((n) => {
        try {
          const st = fs.statSync(path.join(dir, n));
          return `${n}:${st.size}:${st.mtimeMs}`;
        } catch {
          return `${n}:gone`;
        }
      })
      .join("|")
  );
}

/** Everything a run reads besides the document. TrackEnergy words are left out on purpose:
 *  they are the document's (trackMeta), so the base hash covers them. */
export function contextKey(src: LintSources): string {
  let pid: string | undefined;
  try {
    pid = src.projectId ?? localProjectId(src.doc);
  } catch {
    pid = undefined;
  }
  const dirs = new Set<string>();
  if (src.labelsDir) dirs.add(src.labelsDir);
  // the spread planner reads the project's own label folder whatever labelsDir says
  for (const id of [pid, safe(() => localProjectId(src.doc))]) {
    const d = id ? safe(() => labelsDirFor(id)) : undefined;
    if (d) dirs.add(d);
  }
  return sha1(
    JSON.stringify({
      pid,
      scope: src.scope ?? null,
      tracks: (src.tracks ?? []).map((t) => [t.name, t.speakerId, t.hz, t.threshold, envelopeHash(t.rms)]),
      mix: [...(src.mix ?? [])].map(([id, e]) => [id, e.hz, envelopeHash(e.rms)]),
      music: [...(src.music ?? [])].map(([id, n]) => [id, n.key]),
      drafts: src.drafts ?? null,
      transcripts: src.transcripts ?? null,
      labels: [...dirs].map(dirStamp),
    }),
  );
}

function safe<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

const clone = (xs: Issue[]): Issue[] => structuredClone(xs);
