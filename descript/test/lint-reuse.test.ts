/**
 * lint-reuse.test.ts — a relint that reuses (lib/lint/reuse.ts) shows exactly the rows a full
 * relint shows, after every step of a seeded run of editor edits.
 *
 * The run is the editor's: comp trims, cuts and clip removals on either composition, track
 * redacts (one word and a batch), a silence trim, spreads, undos. After each step the energy is
 * re-derived as fst-serve does (the per-track envelopes are the same audio, the sequence mix is
 * laid out again through the edited scenes), then the live rules run twice — once plain, once
 * through one LintReuse held across the whole run — and the two results must match to the byte.
 * That checks every `docReads` declaration and every `staged` part against the edits that
 * would expose a wrong one: a "sequences" rule reused across a composition edit, a
 * "per-composition" rule reused for the composition an edit did not touch, a stage reused while
 * only compositions moved.
 *
 * The audio is synthetic and deterministic (an envelope loud over each track's words, a noise
 * floor elsewhere), so the suite needs no decode and no audio cache. The real-size check (the
 * same chain on a two-hour episode, with its own audio) is reported in docs/edit-latency.md.
 */
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { computeSpreadEdits } from "../lib/spread-edits.js";
import { planSilence, buildWordTimingMap } from "../lib/audio/silence-plan.js";
import { liveRules, runLint, LintReuse, type LintResult } from "../lib/lint/index.js";
import { compositionView, lintInputs, checkWith } from "../lib/lint/inputs.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { trackById } from "../lib/id-types.js";
import { uiEdit } from "./exact-fixtures.js";
import { sliceEdit } from "./ui-edit-slice.js";
import { energy, envelopes } from "./lint-energy.js";
import { mulberry32, randomFstEdit, installUuidMock, resetUuid, COMP } from "./fst-commit-fuzz-util.js";

const LABELS = path.join(__dirname, "fixtures/ui-edit/labels");
const OTHER = "ui-edit-fixture-orig";
const STEPS = Number(process.env.FUZZ_N ?? 18);
const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed);

beforeAll(() => installUuidMock());

const rowsOf = (r: LintResult) => JSON.stringify([...r.issuesByRule]);
const differing = (a: LintResult, b: LintResult) =>
  [...a.issuesByRule].filter(([n, xs]) => JSON.stringify(xs) !== JSON.stringify(b.issuesByRule.get(n))).map(([n]) => n);

/** The composition named `name` presented as the fuzz generator's COMP, so it can aim at either. */
const aimAt = (p: ResolvedProject, name: string): ResolvedProject =>
  name === COMP ? p : { ...p, compositions: p.compositions.filter((c) => c.composition.name === name).map((c) => ({ ...c, composition: { ...c.composition, name: COMP } })) };

describe("lint reuse", () => {
  // The whole episode is not taken past its first 5 steps (a trim, a cut, a redact, a trim of the other composition,
  // a silence): every other kind of step runs on the slice.
  it.each([
    ["the slice", sliceEdit, STEPS, ["trim", "cut", "redact", "spread", "undo", "redact-batch", "remove-taus", "silence"]],
    ["the whole episode", uiEdit, 5, ["trim", "cut", "redact", "trim-other", "silence"]],
  ] as const)("an edit run on %s: the reusing relint's rows are the full relint's, every step", (_, load, steps, expected) => {
    const rng = mulberry32(SEED);
    let project = load();
    const env = envelopes(project, mulberry32(7));
    const reuse = new LintReuse();
    const undo: DescriptDocument[] = [];
    const seen = new Set<string>();
    let kept = 0;
    let last: LintResult | null = null;

    const step = (label: string) => {
      const { tracks, mix } = energy(project, env);
      const supplied = { tracks, mix, labelsDir: LABELS };
      const full = runLint(project.doc, liveRules, supplied);
      const inc = runLint(project.doc, liveRules, supplied, { reuse });
      expect(rowsOf(inc), `${label}: rules differing — ${differing(full, inc).join(", ")}`).toBe(rowsOf(full));
      kept += (inc.reuse?.rules ?? 0) + (inc.reuse?.comps ?? 0);
      seen.add(label.replace(/ .*/, ""));
      last = full;
    };
    const apply = (edits: Edit[]) => {
      undo.push(project.doc);
      resetUuid();
      project = applyEdits(project, edits, { share: true });
    };

    step("load");
    const kinds = ["trim", "cut", "redact", "trim-other", "silence", "spread", "undo", "remove-taus", "redact-batch", "cut-other", "undo", "undo"] as const;
    for (let k = 0; k < steps; k++) {
      const kind = kinds[k % kinds.length];
      if (kind === "undo") {
        if (!undo.length) continue;
        project = resolveProject(undo.pop()!);
      } else if (kind === "silence") {
        const rc = project.compositions.find((c) => c.composition.name === COMP)!;
        const items = planSilence(rc.taus, energy(project, env).mix, buildWordTimingMap(project)).items;
        if (!items.length) continue;
        apply(items[Math.floor(rng() * items.length)].edits);
      } else if (kind === "redact-batch") {
        const tr = project.tracks[Math.floor(rng() * project.tracks.length)];
        const ws = tr.formattedWords.filter((w) => w.endTime - w.startTime > 0.1);
        const i0 = Math.floor(rng() * Math.max(1, ws.length - 8));
        apply(buildTrackRedactBatchEdits(project, ws.slice(i0, i0 + 6).map((w) => ({ track: trackById(tr.mediaRef.id), s0: w.startTime, s1: w.endTime }))).edits);
      } else if (kind === "spread") {
        const rows = [...(last!.issuesByRule.get("tau-tight-seam") ?? []), ...(last!.issuesByRule.get("tau-crosstalk") ?? [])] as { data?: Record<string, unknown> }[];
        let done = false;
        for (const r of rows) {
          const d = r.data as { spreads?: { first: string; second: string }[]; srcStart: number; srcEnd: number; overlap?: number; gap?: number } | undefined;
          if (!d?.spreads?.length) continue;
          try {
            apply(computeSpreadEdits(project, { first: d.spreads[0].first, second: d.spreads[0].second, s0: d.srcStart as never, s1: d.srcEnd as never, overlap: d.overlap, gap: d.gap }).edits);
            done = true;
            break;
          } catch {
            /* refused at this spot: try the next */
          }
        }
        if (!done) continue;
      } else {
        const target = kind.endsWith("-other") ? OTHER : COMP;
        const op = kind.replace(/-other$/, "") as "trim" | "cut" | "redact" | "remove-taus";
        let edits: Edit[] | null = null;
        for (let i = 0; i < 40 && !edits; i++) {
          const e = randomFstEdit(aimAt(project, target), rng, op) as ({ comp?: string } & Parameters<typeof buildFstEdits>[1]) | null;
          if (!e) continue;
          if (e.comp) e.comp = target;
          try {
            edits = buildFstEdits(project, e);
          } catch {
            /* an invalid pick: draw again */
          }
        }
        if (!edits) continue;
        apply(edits);
      }
      step(`${kind} (step ${k + 1})`);
    }
    // the run did exercise reuse, and every kind of edit it is for
    expect(kept).toBeGreaterThan(0);
    expect([...seen].sort()).toEqual(expect.arrayContaining([...expected]));
  }, 600_000);

  it("a per-composition rule's findings are its findings on each composition alone, in order", () => {
    const project = uiEdit();
    const { tracks, mix } = energy(project, envelopes(project, mulberry32(7)));
    const src = { doc: project.doc, tracks, mix, labelsDir: LABELS };
    const inp = lintInputs(src);
    for (const rule of liveRules.filter((r) => r.docReads === "per-composition")) {
      const whole = checkWith(rule, src, inp);
      const parts = (inp.doc.compositions ?? []).flatMap((c) => {
        const r = checkWith(rule, src, compositionView(inp, c));
        return "issues" in r ? r.issues : [];
      });
      expect(JSON.stringify(parts), rule.name).toBe(JSON.stringify("issues" in whole ? whole.issues : []));
    }
  });

  it("a changed label file, or other audio, drops what was kept", () => {
    const project = uiEdit();
    const env = envelopes(project, mulberry32(7));
    const { tracks, mix } = energy(project, env);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-reuse-labels-"));
    try {
      for (const f of fs.readdirSync(LABELS)) fs.copyFileSync(path.join(LABELS, f), path.join(dir, f));
      const reuse = new LintReuse();
      const supplied = { tracks, mix, labelsDir: dir };
      runLint(project.doc, liveRules, supplied, { reuse });
      expect(runLint(project.doc, liveRules, supplied, { reuse }).reuse?.rerunComps).toBe(0);
      const f = path.join(dir, fs.readdirSync(dir)[0]);
      fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
      const after = runLint(project.doc, liveRules, supplied, { reuse }).reuse!;
      expect(after.rules + after.comps).toBe(0);
      // other audio for a track: a new envelope
      const louder = tracks.map((t, i) => (i === 0 ? { ...t, rms: t.rms.map((x) => x * 2) } : t));
      const other = runLint(project.doc, liveRules, { ...supplied, tracks: louder }, { reuse }).reuse!;
      expect(other.rules + other.comps).toBe(0);
      // back to the first audio: inputs a recent relint saw, so its findings are kept again
      expect(runLint(project.doc, liveRules, supplied, { reuse }).reuse?.rerunComps).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
