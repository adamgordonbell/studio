/**
 * lint-plane.ts — what listening to and checking the open project yields: its audio energy, the silences its
 * labels show, and the findings.
 *
 * In: a view of the open project. Out: each of these for the head as it is, once per head; and a call when
 * findings are new. Owns the values, per view (lib/fst/per-head.ts), what a relint may reuse, and the
 * check on that reuse. Must not know writes, requests or pages.
 */
import type { FstBackend } from "../fst-backend.js";
import type { Labels } from "./labels.js";
import type { View } from "./session.js";
import type { AudioFetcher, EnergyMap } from "../../lib/audio/audio-energy.js";
import { musicLevels, type LevelsMemo } from "../../lib/audio/music-levels.js";
import { musicRefs, musicSounds } from "../../lib/audio/music-sounds.js";
import { resolveProjectEnergy, resolveTrackEnergyAsync, type TrackEnergy } from "../../lib/audio/resolve-energy.js";
import { draftManifestFiles } from "../../lib/build/draft-registry.js";
import { stampFindings } from "../../lib/fst/finding-stamp.js";
import { lintCacheKey, readLintCache, writeLintCache } from "../../lib/fst/lint-cache.js";
import { unmeasured, type MusicLevels } from "../../lib/fst/music-levels.js";
import type { MusicSounds } from "../../lib/fst/music-variety.js";
import { PerHead, type Head } from "../../lib/fst/per-head.js";
import { fileStamp } from "../../lib/fst/reply-cache.js";
import type { StatusResponse } from "../../lib/fst/routes.js";
import { labelsToDecide } from "../../lib/labels.js";
import { silenceTilesByRef, type LabelsByRef } from "../../lib/label-lift.js";
import { LintReuse, liveRules, runLintYielding } from "../../lib/lint/index.js";
import { notRunText, type Missing } from "../../lib/lint/inputs.js";
import type { LiveRule } from "../../lib/lint/rule-names.js";
import type { Issue } from "../../lib/lint/types.js";
import type { DescriptDocument, ResolvedProject } from "../../lib/types.js";
import { hashDoc } from "./session.js";

type At = Head<DescriptDocument, ResolvedProject>;
type Kept<T> = PerHead<DescriptDocument, ResolvedProject, T>;

/** What a lint of one head found, and the rules that did not look, or not everywhere, with what they lacked. */
export interface Found {
  issues: Issue[];
  notRun: [LiveRule, Missing[]][];
}

export interface LintPlane {
  /** The findings of the head as it is when they are handed over, never of one an edit has replaced, and
   *  the rules that could not look. Those who wait are answered in the order they asked: a write asks as
   *  soon as it is made, so its History row and undo plan are there before a page has the new list. */
  found(view: View): Promise<Found>;
  /** The findings of the head, if they have been worked out. */
  cached(view: View): Issue[] | null;
  /** How loud each ref is over time. */
  mix(view: View): Promise<EnergyMap>;
  /** The same per track, with its words. */
  tracks(view: View): Promise<TrackEnergy[]>;
  /** Where each ref is silent by the labels: on a combined ref, where every track is. Empty without labels:
   *  a plan then goes by the clips alone. */
  tiles(view: View): Promise<LabelsByRef>;
  /** Of the relints that kept earlier findings, how many a full one agreed with. */
  readonly check: StatusResponse["lintCheck"];
}

/** How long after a relint that reused findings the full one runs. */
const RECHECK_DELAY_MS = 1_500;

interface Values {
  mix: Kept<EnergyMap>;
  tracks: Kept<TrackEnergy[]>;
  music: Kept<MusicSounds>;
  levels: Kept<MusicLevels>;
  found: Kept<Found>;
  /** per rule, what it found and exactly what it read (lib/lint/reuse.ts) */
  reuse: LintReuse;
  /** the draft files as the last lint read them: a rewritten draft is a relint */
  drafts: string;
}

export function lintPlane(o: {
  backend: Pick<FstBackend, "audio">;
  labels: Labels;
  /** Keep a lint on disk under its every input, and use one found there; the value names this code. Null: always run the rules. */
  diskCache: string | null;
  onReady: (e: { seq: number; lintGen: number }) => void;
}): LintPlane {
  const check: LintPlane["check"] = { checked: 0, mismatches: 0, superseded: 0, lastMismatch: null };
  const kept = new WeakMap<View, Values>();
  let made = 0;
  const ready = (view: View): void => o.onReady({ seq: view.session.seq, lintGen: ++made });

  const valuesOf = (view: View): Values => {
    const had = kept.get(view);
    if (had) return had;
    const fetcher: AudioFetcher = (guid) => o.backend.audio(view.session.projectId, guid);
    const keep = <T>(make: (head: At) => Promise<T>): Kept<T> => new PerHead(() => view.session.doc, () => view.project, make);
    const mixed: LevelsMemo = new Map();
    const v: Values = {
      mix: keep(({ project }) => {
        const refs = new Set(project.compositions.flatMap((c) => c.taus.flatMap((t) => (t.audioSegment?.mediaRefId ? [t.audioSegment.mediaRefId] : []))));
        return resolveProjectEnergy(project, refs, { fetcher });
      }),
      tracks: keep(({ project }) => resolveTrackEnergyAsync(project, { fetcher })),
      music: keep(({ project }) => musicSounds(project, fetcher)),
      levels: keep(({ project }) => musicLevels(project, fetcher, mixed)),
      found: keep((head) => lint(view, v, head)),
      reuse: new LintReuse(),
      drafts: "",
    };
    kept.set(view, v);
    return v;
  };

  const draftsOf = (view: View): string => draftManifestFiles(view.session.projectId).map(fileStamp).join("|");

  async function lint(view: View, v: Values, head: At): Promise<Found> {
    const { doc, project } = head;
    const { projectId } = view.session;
    const isHead = () => view.session.doc === doc;
    v.drafts = draftsOf(view);
    const labelsDir = o.labels.dir(projectId);
    const cacheKey =
      o.diskCache === null
        ? null
        : lintCacheKey({ docHash: isHead() ? view.session.hash() : hashDoc(doc), scope: project.scope, code: o.diskCache, dirs: [labelsDir], files: draftManifestFiles(projectId) });
    const onDisk = cacheKey ? readLintCache<Found>(projectId, cacheKey) : null;
    if (onDisk) {
      console.log(`   ⏱ lint: ${onDisk.issues.length} issue(s) from the cache (document, code and input files unchanged)`);
      void v.mix.of(head).then(() => v.tracks.of(head)).catch(() => {}); // edits and the audio rules want them soon; nobody waits here
      if (isHead()) ready(view);
      return onDisk;
    }
    const t0 = Date.now();
    const mix = await v.mix.of(head);
    const t1 = Date.now();
    const tracks = await v.tracks.of(head);
    const music = await v.music.of(head), levels = await v.levels.of(head);
    const t2 = Date.now();
    const supplied = { mix, tracks, music, levels, labelsDir, projectId, scope: project.scope };
    const result = await runLintYielding(doc, liveRules, { ...supplied, project }, { reuse: v.reuse });
    logLint(result, { energy: t1 - t0, tracks: t2 - t1, rules: Date.now() - t2 });
    // what a full lint has to agree with, taken before the stamps below go into the same objects
    const reused = result.reuse && result.reuse.rules + result.reuse.comps > 0 ? JSON.stringify([...result.issuesByRule]) : null;
    const all: Found = { issues: stamped(result.issuesByRule, project), notRun: [...result.notRun] };
    if (isHead()) {
      // a recording that could not be had is asked for again, not remembered as missing
      if (cacheKey && musicRefs(project).every((r) => music.has(r)) && ![...levels.values()].some((x) => unmeasured(x) && x.failed)) writeLintCache(projectId, cacheKey, all);
      ready(view);
      if (reused) setTimeout(() => void recheck(view, v, head, reused, supplied, cacheKey).catch((e: Error) => console.error(`   lint check failed: ${e.message}`)), RECHECK_DELAY_MS);
    }
    return all;
  }

  /** The safety net under reuse: the same document linted again from scratch when the server is quiet. When
   *  it differs, a rule's `docReads` (or a `staged` part) is wrong, or the head's project is not what
   *  its document resolves to (this run resolves it again): the full result is shown, what was kept is
   *  dropped, and the log and /status say so. An edit meanwhile ends it; the next relint gets its own. */
  async function recheck(view: View, v: Values, { doc, project }: At, served: string, supplied: Parameters<typeof runLintYielding>[2], cacheKey: string | null): Promise<void> {
    const moved = () => view.session.doc !== doc;
    await v.found.quiet();
    const full = moved() ? null : await runLintYielding(doc, liveRules, supplied, { stop: moved });
    if (!full || full.stopped || moved()) {
      check.superseded++;
      return;
    }
    check.checked++;
    if (JSON.stringify([...full.issuesByRule]) === served) return;
    const { projectId } = view.session;
    const was = new Map(JSON.parse(served) as [string, unknown][]);
    const rules = [...full.issuesByRule].filter(([n, xs]) => JSON.stringify(xs) !== JSON.stringify(was.get(n) ?? [])).map(([n]) => n);
    check.mismatches++;
    check.lastMismatch = { at: Date.now(), projectId, rules };
    console.error(`   ✖✖ LINT REUSE MISMATCH (${projectId.slice(0, 8)}): the reused relint differed from a full one in ${rules.join(", ")} — showing the full result; a docReads declaration or staged part is wrong (lib/lint/reuse.ts)`);
    v.reuse.clear();
    const all: Found = { issues: stamped(full.issuesByRule, project), notRun: [...full.notRun] };
    if (cacheKey) writeLintCache(projectId, cacheKey, all);
    v.found.put(doc, all);
    ready(view);
  }

  const tracks: LintPlane["tracks"] = (view) => valuesOf(view).tracks.latest();
  const found: LintPlane["found"] = (view) => {
    const v = valuesOf(view);
    // the rules on drafts read files the document does not name
    if (v.found.cached && v.drafts !== draftsOf(view)) v.found.drop();
    return v.found.latest();
  };
  return {
    check,
    found,
    cached: (view) => kept.get(view)?.found.cached?.issues ?? null,
    mix: (view) => valuesOf(view).mix.latest(),
    tracks,
    tiles: async (view) => {
      try {
        const energies = await tracks(view);
        const { project, session } = view;
        return silenceTilesByRef(project, energies.map((track) => ({ track, tilings: labelsToDecide(o.labels.of(project, session.projectId, track.name)).tilings })));
      } catch (err) {
        console.warn(`   slivers: labeling unavailable — ${(err as Error).message}`);
        return {};
      }
    },
  };
}

/** The findings in one list, each with the raw and sequence times it has in the document it was found in. */
function stamped(byRule: ReadonlyMap<string, Issue[]>, project: ResolvedProject): Issue[] {
  const all = [...byRule.values()].flat();
  stampFindings(all, project);
  return all;
}

/** Where a relint's time went (docs/edit-latency.md). `rules` is the wall clock, `in-rules` the time inside
 *  the rules: the gap went to other requests. */
function logLint(result: Awaited<ReturnType<typeof runLintYielding>>, ms: { energy: number; tracks: number; rules: number }): void {
  for (const [rule, missing] of result.notRun) console.log(`   lint: ${notRunText(rule, missing)}`);
  const slow = [...(result.msByRule ?? [])]
    .filter(([, t]) => t >= 100)
    .sort((a, b) => b[1] - a[1])
    .map(([n, t]) => `${n} ${Math.round(t)}`);
  const r = result.reuse;
  const kept = r ? ` · kept ${r.rules} rule(s) whole, ${r.comps} composition slice(s), re-ran ${r.rerunComps} (keys ${Math.round(r.keyMs)}ms)` : "";
  console.log(`   ⏱ lint: energy ${ms.energy}ms · trackEnergy ${ms.tracks}ms · rules ${ms.rules}ms (in-rules ${Math.round(result.ruleMs ?? 0)}ms)${kept}${slow.length ? " · slow: " + slow.join(", ") : ""}`);
}
