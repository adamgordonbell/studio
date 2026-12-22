#!/usr/bin/env tsx
/**
 * fst-serve.ts — TS-native Folded Source Timeline viewer.
 *
 * The replacement for the Python fst.py prototype: loads a composition LIVE via
 * ProjectStore (no .debackup, no subprocess), derives view-segments with the
 * pure lib/fst port, and serves the interactive UI itself. Peaks come from the
 * local source WAVs (resolveSourceAudio — the same mics fst.py uses), decoded
 * per-window via lib/audio/wav-peaks.
 *
 * Usage:
 *   descript fst-ts <project> [--comp <name>] [--port <n>] [--source <wav>] [--labels-dir <dir>]
 *
 * The port is --port, else $FST_PORT, else 8772.
 *
 * See docs/folded-source-timeline.md.
 */

import http from "node:http";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolveProjectId } from "./shared.js";
import { sseSend as sseSendTo, sseBroadcast as sseBroadcastTo } from "./sse.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { compositionScope, docSequences, twinGroups } from "../lib/sequence-twins.js";
import { serializeDoc } from "../lib/hash-doc.js";
import { codeStamp, lintCacheKey, readLintCache, writeLintCache } from "../lib/fst/lint-cache.js";
import { ReplyCache, fileStamp, dirStamp, gzipOf, gzipOnly, type Body } from "../lib/fst/reply-cache.js";
import { draftManifestFiles } from "../lib/build/draft-registry.js";
import { isStaleBaseError } from "../lib/transport/projects.js";
import { parseProjectId } from "../lib/transport/transport.js";
import { DescriptBackend, LocalBackend, type FstBackend } from "./fst-backend.js";
import { fstStateDir } from "../lib/fst/state-dir.js";
import { trimAudioCache } from "../lib/audio-cache-dir.js";
import {
  expandSourceFiles,
  resolveProjectEnergy,
  resolveTrackEnergyAsync,
  trackMeta,
} from "../lib/audio/resolve-energy.js";
import { type TileLabel, labelSlug, labelsFileStamp, trackNamed, trackLabelFile, readLabelFile, labelCoverage, labelsDirFor, RELABEL_HINT } from "../lib/labels.js";
import { localProjectId } from "../lib/project-local-id.js";
import type { EnergyMap } from "../lib/audio/audio-energy.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { seqWindowSlices } from "../lib/resolve-formatted-words.js";
import { resolve } from "../lib/coordinate-clock.js";
import { liveRules, runLintYielding, LintReuse } from "../lib/lint/index.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import type { Issue } from "../lib/lint/types.js";
import type { DescriptDocument, Tau } from "../lib/types.js";
import {
  decodeToCachedPcm,
  peaksFromArray,
  readMixWindow,
  concatWithXfade,
  encodeWav16,
  blendPeaksFromArrays,
  PEAKS_CACHE_SR,
} from "../lib/audio/wav-peaks.js";
import type { PeakBin, PeakMode } from "../lib/audio/wav-peaks.js";
import { spectroFromArray } from "../lib/audio/spectro.js";
import { handleChain } from "../lib/chain/serve.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import { renderFstHtml } from "./fst-html.js";
import { buildClient, buildClientBundle, ENTRIES } from "../scripts/build-client.js";
import type { BundleName } from "../scripts/build-client.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib.js";
import { buildFstEdits, buildCompRangeDeleteEdits, buildTrackRedactRangeEdits, type FstEdit } from "../lib/fst/edits.js";
import { computeRemoveFillerEdits, type FillerPool, type RemoveFillersStats } from "../lib/remove-fillers-edits.js";
import { computeSpreadEdits, findSpreadSpacers, spreadSeqPos, type SpreadStats, type SpreadRecord } from "../lib/spread-edits.js";
import type { Edit } from "../lib/store/types.js";
import { readIgnores, addIgnore, removeIgnore, ignoresDir } from "../lib/fst/ignores.js";
import { stampRaw, stampSeq, stamped, recordedSeqSpan, rawForFinding, sameFinding, durableSpans, rawEntries, type RawSpans, type FindingId } from "../lib/fst/finding-id.js";
import { asTrackRefId, type TrackName, type TrackRefId } from "../lib/id-types.js";
import { spanClockOfRule } from "../lib/lint/finding-span.js";
import {
  readResolved,
  addResolved,
  removeActions,
  dedupeFindings,
  isResolvedEntry,
  listedInComp,
  reversedIds,
  REVERSED_IN_LOG,
  buildActionRow,
  newestUndoable,
  newestRedoable,
  editAvailability,
  staleHeadRefusal,
  reversalRefusal,
  type ReversalKind,
  type ResolvedEntry,
  type ActionEntry,
  resolvedDir,
} from "../lib/fst/resolved.js";
import {
  computeAppliedLanes,
  attachSourceAnchors,
  lanesForFinding,
  computeInverseEdits,
  uninvertibleReason,
  warnUninvertible,
  type AppliedLane,
} from "../lib/fst/action-log.js";
import { computeRevert, type RevertPlan } from "../lib/fst/revert.js";
import { computeEditorRevert, type EditorRevertPlan } from "../lib/fst/editor-revert.js";
import { describeSelfCheck, selfCheckRun } from "../lib/fst/run-check.js";
import { foreignChange, shouldReportForeignHead, type ForeignChange } from "../lib/fst/head-poll.js";
import { type SilenceTile } from "../lib/fst/absorb.js";
import { planSliver } from "../lib/fst/sliver-plan.js";
import { findingTier } from "../lib/fst/tier.js";
import { planSilence, buildWordTimingMap } from "../lib/audio/silence-plan.js";
import { tightSeamInComp } from "../lib/lint/rules/tau-tight-seam.js";
import { turnDirection } from "../lib/lint/rules/tau-crosstalk.js";
import { computeResolveSliverEdits, type ResolveSliversStats } from "../lib/resolve-slivers-edits.js";
import { labelsToSequence, combineLabelings, silenceTilesByRef } from "../lib/label-lift.js";
import { pickCompByName, cname } from "../lib/pick-comp.js";
import { asComp, asRef, asSeq, asTrack, later, type CompT, type RefT, type SeqT, type TrackT } from "../lib/clock-types.js";
import { sceneClocks, trackToSeq, rawSpanToComp } from "../lib/audio/track-clock.js";
import { seqMappers } from "../lib/fst/seq-mappers.js";
import { listMarkSets, marksDir, readMarkSet, readFeedback, setFeedback, archiveSet, writeMarkSet, markLabels, markKind, renderMarksHtml, rowQuestion, isAnswered, isPointMark, type Mark, type MarkRow, type PointMark } from "../lib/fst/marks.js";
import type { MergeWarning } from "../lib/transport/history.js";
import { readMergeAcks, addMergeAcks } from "../lib/fst/merge-acks.js";
import type { ResolvedComposition, ResolvedProject, SequenceScope } from "../lib/types.js";
import { isRuleName, type RuleName } from "../lib/lint/rule-names.js";
import type {
  AbsorbBody,
  ApiErrorBody,
  CutBody,
  DeleteRangeCompBody,
  DeleteRangeTrackBody,
  EditAvail,
  EditCommon,
  EditReply,
  Health,
  HistoryRow,
  IgnoreBody,
  InjectBody,
  LastWrite,
  LintRow,
  FindingRow,
  PanelMarkRow,
  MarkFeedbackBody,
  MarkClearBody,
  QuestionSetSummary,
  MergeBody,
  RedactBody,
  RemovePoolBody,
  RemoveTausBody,
  RestoreBody,
  RevertBody,
  RoutePath,
  RouteQuery,
  RouteResponse,
  SpreadBody,
  SseEvent,
  SseEvents,
  StaleInfo,
  TrimBody,
  TrimSilenceBody,
  ReturnGateBlock,
} from "../lib/fst/routes.js";
import { returnLogState } from "../lib/episode/rollup-version.js";
import { returnGateOn, returnGateRows } from "../lib/episode/return-gate.js";
import { printChainAfterReset } from "./return-gate.js";

/** The port when neither --port nor FST_PORT says otherwise. */
const DEFAULT_FST_PORT = 8772;

// Loopback only by default: the server runs with --allow-write, and binding every
// interface put an unauthenticated editor on whatever Wi-Fi the laptop joined. Remote
// access belongs behind a reverse proxy or tunnel that forwards to 127.0.0.1. FST_HOST
// overrides for the rare case that needs a different bind.
const LISTEN_HOST = process.env.FST_HOST || "127.0.0.1";

// Everything that talks to Descript (load, commit, audio, head poll, project list). Live by
// default; `--offline <doc.json.gz>` swaps in a LocalBackend over a saved document
// (cli/fst-backend.ts, docs/fst-offline-plan.md).
let backend: FstBackend = new DescriptBackend();

function parse(argv: string[]) {
  const comps: string[] = [];
  const sourceOverride: string[] = [];
  // --port wins, then FST_PORT, then the default.
  let port = parseInt(process.env.FST_PORT ?? "", 10) || DEFAULT_FST_PORT;
  let input: string | null = null;
  let allowWrite = false;
  let noOpen = false;
  let noClientBuild = false;
  let noResume = false;
  let labelsDir: string | undefined;
  let offline: string | undefined;
  let stateDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--labels-dir" && argv[i + 1]) labelsDir = argv[++i];
    else if (a === "--offline" && argv[i + 1]) offline = argv[++i];
    else if (a === "--state-dir" && argv[i + 1]) stateDir = argv[++i];
    else if (a === "--comp" && argv[i + 1]) comps.push(argv[++i]);
    else if (a === "--source" && argv[i + 1]) sourceOverride.push(argv[++i]);
    else if (a === "--port" && argv[i + 1]) port = parseInt(argv[++i], 10);
    else if (a === "--allow-write") allowWrite = true;
    else if (a === "--no-open") noOpen = true;
    else if (a === "--no-client-build") noClientBuild = true;
    else if (a === "--no-resume") noResume = true;
    else if (!a.startsWith("--")) input = a;
  }
  return { comps, sourceOverride, port, input, allowWrite, noOpen, noClientBuild, noResume, labelsDir, offline, stateDir };
}

// cname + the name matcher now live in lib/pick-comp.ts (shared verbatim with the FST client,
// which used to keep its own copy). Thin wrapper keeps the project-taking call sites below.
const pickComp = (project: ResolvedProject, name: string | undefined): ResolvedComposition | null =>
  pickCompByName(project.compositions, name);

/**
 * Read a sequence-time window [s0,s1] from ONE track's source PCM. Each audio tau's
 * slice is placed at its correct offset within the window; spacers and cuts stay
 * silent. Always returns a fixed-length buffer (the window's sample count), so windows
 * from different tracks are equal-length and sequence-aligned — sample/bin i is the
 * same sequence instant in every track. The mix/blend/peak math relies on that, and
 * it's what keeps the fold lane from blanking where a window straddles a spacer edge.
 */
function readSeqWindow(path: string, taus: Tau[], s0: number, s1: number, sr: number): Float32Array {
  const count = Math.floor(s1 * sr) - Math.floor(s0 * sr);
  if (count <= 0) return new Float32Array(0);
  const out = new Float32Array(count);
  // seqWindowSlices treats NO audio segs as identity — the standalone-ref convention
  // (empty taus). A real track whose taus are all blocked/spacers plays NOTHING; letting
  // it fall through would resurrect its raw audio at source time. Silence, not identity.
  if (taus.length > 0 && resolve(taus).length === 0) return out;
  for (const sl of seqWindowSlices(s0, s1, taus)) {
    const chunk = readMixWindow([path], sl.srcStart, sl.srcEnd, sr);
    const off = Math.round(sl.outStart * sr);
    const m = Math.min(chunk.length, count - off);
    for (let i = 0; i < m; i++) out[off + i] += chunk[i];
  }
  return out;
}

/**
 * Mix a sequence-time window [s0,s1] from per-track source PCM. Each track is read
 * sequence-aligned (readSeqWindow), so non-co-timed tracks read the right source slice
 * and silence-pad their spacers. Returns the window's full sample count (silence where
 * no track has audio) so composition timing is preserved.
 */
function readMixWindowRemapped(trackSources: TrackSource[], s0: number, s1: number, sr: number): Float32Array {
  if (trackSources.length === 0) return new Float32Array(0);
  const count = Math.floor(s1 * sr) - Math.floor(s0 * sr);
  if (count <= 0) return new Float32Array(0);
  const mix = new Float32Array(count);
  for (const { path: p, taus } of trackSources) {
    const w = readSeqWindow(p, taus, s0, s1, sr);
    const m = Math.min(count, w.length);
    for (let i = 0; i < m; i++) mix[i] += w[i];
  }
  if (trackSources.length > 1) {
    const scale = 1 / Math.sqrt(trackSources.length);
    for (let i = 0; i < count; i++) mix[i] *= scale;
  }
  return mix;
}

/**
 * Assemble a composition-time window [c0,c1] from the cached source PCM —
 * kept slices read from source, silence as zeros — the TS port of fst.py's
 * `render_window`. Returns a 16-bit WAV. Threshold-independent (kept/silence
 * times don't depend on the marker threshold).
 */
function renderCompWindow(L: Loaded, segs: ReturnType<typeof deriveViewSegments>, c0: number, c1: number): Buffer {
  const sr = PEAKS_CACHE_SR;
  const chunks: Float32Array[] = [];
  for (const s of segs) {
    if (!s.playable) continue;
    const a = Math.max(c0, s.outStart);
    const b = Math.min(c1, s.outEnd);
    if (b <= a) continue;
    if (s.type === "silence") {
      chunks.push(new Float32Array(Math.round((b - a) * sr)));
    } else {
      // ss/se are in this segment's ref coordinate; readMixWindowRemapped converts each
      // of the ref's tracks to source time before reading. Per-segment ref lookup means
      // narration/overdub clips read their OWN audio, not the main sequence's.
      //
      // The `* s.speed` is the outer (comp→ref) hop of the coordinate clock: an output
      // offset `(a - outStart)` becomes a ref offset by scaling at the clip's speed —
      // identical to clip()'s `srcStart + (lo - outStart) * speed`. With derive-segments
      // now on resolveAll, outStart/speed are speed-correct, so a sped (speed≠1) clip
      // reads the right source samples instead of running ~speed× too slow. The inner
      // ref→source hop is readMixWindowRemapped (already on the clock via seqWindowSlices).
      const ss = s.sourceStart + (a - s.outStart) * s.speed;
      const se = s.sourceStart + (b - s.outStart) * s.speed;
      chunks.push(readMixWindowRemapped(sourcesForRef(L, (s as { sourceId?: string }).sourceId), ss, se, sr));
    }
  }
  return encodeWav16(concatWithXfade(chunks, sr), sr);
}

/** Per-track PCM path paired with that track's tau list for sequence↔source remapping. */
interface TrackSource {
  path: string;
  taus: Tau[];
}

/** A main-sequence track's scene taus, REQUIRED. Empty taus mean identity mapping in
 *  seqWindowSlices — right for standalone (narration) refs, never for a real track: a
 *  track whose timeline went missing would silently render its audio/words at raw
 *  source time (the guest-displacement bug — an in-memory doc lost a scene binding
 *  and every viewer surface played/drew/labelled one speaker ~10s late). Fail loudly. */
function requireTrackTaus(tr: ResolvedProject["tracks"][number], where: string): Tau[] {
  const taus = tr.scene.timeline?.superTau?.taus;
  if (!taus || taus.length === 0) {
    const name = tr.scene.name ?? tr.mediaRef.name ?? tr.mediaRef.id;
    throw new Error(
      `${where}: track "${name}" has no scene timeline taus — refusing the identity fallback (its audio/words would be displaced to raw source time)`,
    );
  }
  return taus;
}

/**
 * Mixed peak envelope for a sequence-time window [s0,s1], remapping each track to
 * its own source time first. Each track returns `n` bins over the SAME sequence-time
 * window, so bin i lines up across tracks — merge by index into a single min/max
 * envelope. This is the peaks analogue of readMixWindowRemapped, and the correct
 * source for the fold lane (which reads sequence/composition-time ranges).
 */
function peaksFromPcmRemapped(
  trackSources: TrackSource[],
  s0: number,
  s1: number,
  n: number,
  mode: PeakMode = "peak",
): PeakBin[] {
  if (trackSources.length === 0) return [];
  const perTrack = trackSources.map((ts) =>
    peaksFromArray(readSeqWindow(ts.path, ts.taus, s0, s1, PEAKS_CACHE_SR), n, mode),
  );
  if (perTrack.length === 1) return perTrack[0];
  const out: PeakBin[] = Array.from({ length: n }, () => [0, 0] as PeakBin);
  for (const bins of perTrack) {
    for (let i = 0; i < bins.length && i < n; i++) {
      if (bins[i][0] < out[i][0]) out[i][0] = bins[i][0];
      if (bins[i][1] > out[i][1]) out[i][1] = bins[i][1];
    }
  }
  return out;
}

/** Everything the server needs for the currently-loaded project. Mutable so the project picker can swap it. */
interface Loaded {
  project: ResolvedProject;
  rawDoc: DescriptDocument;
  // The doc the BACKEND currently equals — the base every persist diffs against.
  // rawDoc/project are the IN-MEMORY head and advance at APPLY time (the UI reads
  // them immediately); backendBase advances only when a persist lands. headRef/
  // serverIndex belong to backendBase. Persists run in order on persistChain, so
  // backendBase always converges on rawDoc; on a persist failure the in-memory
  // head is reverted to backendBase (see persistFailure).
  backendBase: DescriptDocument;
  headRef: string;
  serverIndex: number;
  // Generation counter for queued persists: a persist failure reverts the head
  // and bumps the generation, abandoning queued persists from the failed lineage
  // (running them would resurrect the reverted edits).
  persistGen: number;
  // Monotonic head identifier for the sync plane (frontend-migration Chunk 1). Bumped
  // once per applied head move in advanceHead (edit/undo/redo/batch/revert); a freshly
  // loaded project seeds it past that project's high-water (projectSeqHighWater) rather
  // than resetting to 0, so an in-process reload/load never rewinds it under a constant
  // serverSession. Opaque to the client — the /doc payload and every
  // SSE poke carry it as the truth; the event is just the doorbell. NOT headRef/serverIndex
  // (those stay CRDT-internal per 04-data-contract.md).
  seq: number;
  // Generation counter for the lint plane: bumped when a fresh lint result caches on a
  // stable head (ensureLint), carried by the SSE lint-ready poke so the client knows a
  // newer /lint is available.
  lintGen: number;
  // Cached sha1 of the head doc (hashDoc), computed lazily via headHash() and nulled by
  // advanceHead on every head move. Stamps /doc and the applied/hello/settled pokes cheaply.
  headHash: string | null;
  name: string;
  projectId: string;
  pcmPaths: string[];
  trackSources: TrackSource[]; // default (main sequence) tracks; fallback when a ref isn't mapped
  // Per-ref source model: composition refId → the track(s) whose source audio realises it,
  // each paired with the taus that map that ref's offset coordinate to source time.
  //  - combined sequence ref (trackSceneIds) → constituent tracks, offset in sequence coord
  //  - standalone ref (own assetGuid, e.g. narration) → its own WAV, offset == source time (empty taus = identity)
  refSources: Map<string, TrackSource[]>;
  refNames: Map<string, string[]>; // refId → per-track display names (drives source-panel lanes)
  // track mediaRef id → decoded PCM path. Stable across edits (assets don't change), so an
  // edit rebuilds refSources/trackSources with FRESH taus from these same paths — without
  // it, /peaks keeps serving the pre-edit taus and the waveform never reflects a redact.
  trackPcmById: Map<string, string>;
  compNames: string[];
  srcNames: string[]; // one per source mic of the MAIN sequence (default source panel)
  defaultComp: ResolvedComposition;
  refName: (id: string) => string;
  lintIssues: Issue[] | null; // computed lazily on first /lint
  /** the draft files' stamps when lintIssues was computed: a draft rewritten since (`descript pull`, a hand edit) means a relint */
  lintDraftStamp?: string;
  // Revert-verdict memo (slice 3 display perf): /lint and /history run computeRevert —
  // a tau scan — for EVERY resolved entry on every call, in the post-edit refresh path
  // whose latency is budgeted (⏱ lines). The verdict is pure in (project, entry) and
  // the project only changes when seq moves, so memoise per head. Display-only: the
  // /edit/revert apply still recomputes authoritatively against the settled head.
  revertCache: { seq: number; plans: Map<string, RevertPlan> };
  /** The `/doc` and `/lint` bodies last built for this project, keyed by what they read
   *  (lib/fst/reply-cache.ts). Holds the latest body per comp/variant only. */
  replies: ReplyCache;
  // Decoded audio energy — depends only on the source files, NOT the edit. Cached here
  // so a /reload (re-fetch the edited doc) can re-run lint without re-decoding audio.
  energy: EnergyMap | null;
  trackEnergy: TrackEnergy[] | null;
  // Single-flight guard for the cold energy decode: an edit's reloadAfterEdit and the client's
  // /lint fetch both call ensureLint, and on a cold cache both would decode the full-episode PCM
  // concurrently (double memory + a race writing the same .rms cache) — which crashed the process.
  // Share one in-flight decode instead; cleared when it settles.
  energyInflight: Promise<EnergyMap> | null;
  // Single-flight for the rule pass (mirror of energyInflight): after an apply
  // invalidates the cache, the edit chain's tail and the client's /lint both call
  // ensureLint — share one run instead of doubling the ~1s rule pass.
  lintInflight: Promise<Issue[]> | null;
  // What the last relints found, kept per rule against exactly what each rule reads (the
  // sequences, each composition): a relint after an edit reruns only the rules — and for the
  // per-composition ones, only the compositions — the edit changed (lib/lint/reuse.ts).
  lintReuse: LintReuse;
  // Load-time alarms surfaced to the UI (banner) as well as the console. Currently
  // server-merge warnings: a divergent app branch folded onto the sequence may have
  // desynced the tracks (this morning's incident) — the banner points at track-sync.
  // Each carries the merge commit's id so the banner's dismiss (/ack-merges) can
  // acknowledge exactly these merges; acknowledged ones don't warn again.
  warnings: MergeWarning[];
  // The return gate on load (lib/episode/return-gate.ts): a stop or alarm blocks the editor and
  // refuses every write; a notice (or a reset done) rides the banner.
  returnGate?: ReturnGateBlock | null;
  gateNotice?: { id: string; message: string } | null;
  // The commit log as the gate read it on load: over twins the verdict is per sequence, so a
  // change of open sequence decides again from this (scopeTo), without another fetch.
  gateLog?: Parameters<typeof returnGateOn>[1];
  // Sequence twins (lib/sequence-twins.ts): sequences over the same recordings. Over twins
  // `project` is resolved within the sequence the open composition plays (`scope`, from
  // `scopeComp`), so its tracks, the track audio, the lints and the edits are that twin's
  // alone; scopeTo re-scopes on every composition switch. `twins` false (the usual project):
  // no scope ever, everything as before. `scopeProblem`: the open composition can't tell
  // which twin (it plays both, or neither) — writes are refused with it. `scopeGen` bumps on
  // every re-scope, so a lint or energy run begun in the old scope doesn't cache.
  twins: boolean;
  scope?: SequenceScope;
  scopeComp?: string;
  scopeProblem: string | null;
  scopeGen: number;
}

// Per-project high-water mark for the sync-plane seq, held for the life of the server
// process. loadProject seeds a fresh Loaded from here (not from 0) so an in-process
// /reload or /load-back-to-same never rewinds seq under a constant serverSession —
// 09-sync-design.md §2 promises seq is monotonic per (serverSession, projectId), and a
// backwards seq reads as stale/already-seen to a client tracking a high-water mark.
const projectSeqHighWater = new Map<string, number>();

async function loadProject(projectId: string, compArg?: string, explicitSources: string[] = []): Promise<Loaded> {
  // backend.load (not store.load) so we keep the raw doc — the lint rules check it directly.
  const { doc: rawDoc, project: projectInfo, headRef, serverIndex } = await backend.load(projectId);
  const tRes0 = Date.now();
  const whole = resolveProject(rawDoc);
  const tRes1 = Date.now();
  // Over sequence twins, everything below works within the sequence the opening composition
  // plays (see Loaded.twins). No twins: `project` IS `whole`, as before.
  const twins = twinGroups(rawDoc).length > 0;
  const opening = twins ? pickComp(whole, compArg) ?? whole.compositions[0] : undefined;
  const opened = opening ? compositionScope(rawDoc, cname(opening)) : {};
  const project = opened.scope ? resolveProject(rawDoc, { scope: opened.scope }) : whole;
  // Server-merge alarm: a divergent app branch folded onto main can silently desync
  // the tracks (this morning's incident). Warn loudly at load AND hand the entries to
  // the UI banner; the fix — running track-sync — is what proves whether it did damage.
  // Acknowledged merges (banner dismiss → .fst-acks/) stay quiet; new merges alarm anew.
  const tLoad0 = Date.now();
  console.log(`   ⏱ load: resolve ${tRes1 - tRes0}ms · scoped resolve ${tLoad0 - tRes1}ms`);
  const warnings = await backend.mergeWarnings(projectId, readMergeAcks(projectId));
  const tLoad1 = Date.now();
  for (const w of warnings) console.log(`   ⚠ ${w.message}`);
  // A viewer draws the audio the composition REFERENCES (download by assetGuid),
  // so it can never diverge from Descript. Local WAVs are used ONLY when passed
  // explicitly via --source — never inherited from the build's per-project
  // manifest (a build side-effect that would silently repoint the viewer; that
  // exact footgun once made this draw raw, un-post-processed audio).
  const sources = explicitSources;
  const localPcm = sources.length > 0 ? await Promise.all(sources.map(decodeToCachedPcm)) : [];

  // Download + decode an asset's audio to cached PCM (cached on disk; null on failure).
  const pcmForGuid = async (guid?: string | null): Promise<string | null> => {
    if (!guid) return null;
    try {
      return await decodeToCachedPcm(await backend.audio(projectId, guid));
    } catch {
      return null;
    }
  };

  // Resolve a PCM path per MAIN-sequence track: prefer a local file (name-matched),
  // else download the track's own asset. Index-aligned with project.tracks.
  const trackPcm: (string | null)[] = [];
  for (let i = 0; i < project.tracks.length; i++) {
    const tr = project.tracks[i];
    let path: string | null = null;
    if (localPcm.length > 0) {
      const trackName = (tr.scene.name ?? tr.mediaRef.name ?? "")
        .toLowerCase()
        .replace(/\.(wav|flac|m4a|mp3|aiff?)$/i, "");
      path =
        localPcm.find((p) => {
          const base = p
            .split("/")
            .pop()!
            .toLowerCase()
            .replace(/\.(f32|wav|flac|m4a|mp3|aiff?)$/i, "");
          return base.startsWith(trackName.slice(0, 5)) || trackName.startsWith(base.slice(0, 5));
        }) ??
        localPcm[i] ??
        null;
    }
    if (!path) path = await pcmForGuid(tr.mediaRef.assetGuid);
    trackPcm.push(path);
  }

  console.log(`   ⏱ load: merge warnings ${tLoad1 - tLoad0}ms · track audio ${Date.now() - tLoad1}ms`);
  const trackSources: TrackSource[] = project.tracks
    .map((tr, i) => (trackPcm[i] ? { path: trackPcm[i], taus: requireTrackTaus(tr, "loadProject") } : null))
    .filter((ts): ts is TrackSource => ts !== null);
  const pcmPaths = trackPcm.filter((p): p is string => !!p);
  // stable track-id → PCM path (paths don't change on edit; taus do — see rebuildSources)
  const trackPcmById = new Map<string, string>();
  project.tracks.forEach((tr, i) => {
    if (trackPcm[i]) trackPcmById.set(tr.mediaRef.id, trackPcm[i]);
  });

  // ── Per-ref source model ─────────────────────────────────────────────────
  const refSources = new Map<string, TrackSource[]>();
  const refNames = new Map<string, string[]>();
  // (a) Combined sequence refs → their constituent tracks (offset in sequence coordinate).
  for (const seq of project.sequences) {
    const tks: TrackSource[] = [];
    const nms: string[] = [];
    for (const tr of seq.tracks) {
      const idx = project.tracks.indexOf(tr);
      const p = trackPcm[idx];
      if (!p) continue;
      tks.push({ path: p, taus: requireTrackTaus(tr, "loadProject refSources") });
      nms.push(tr.scene.name ?? tr.mediaRef.name ?? `track${idx}`);
    }
    if (tks.length) {
      refSources.set(seq.mediaRef.id, tks);
      refNames.set(seq.mediaRef.id, nms);
    }
  }
  // Standalone refs (narration/overdub) are sourced LAZILY per-composition via
  // ensureCompSourced — downloading every comp's refs upfront is slow and wasteful.

  const srcNames =
    sources.length > 0
      ? sources.map((s) => s.split("/").pop() ?? s)
      : project.tracks.map((t) => t.scene.name ?? t.mediaRef.name ?? "track");

  console.log(
    `   "${projectInfo.name}" — ${whole.compositions.length} comps, ${pcmPaths.length} main-source WAV(s), ` +
      `${refSources.size} sequence ref(s) sourced (standalone refs load on demand)` +
      (pcmPaths.length === 0 && refSources.size === 0 ? " (no audio)" : ""),
  );

  const refName = (id: string): string => project.mediaRefById.get(id)?.displayName ?? id.slice(0, 8);
  const defaultComp = opening ? (pickComp(project, cname(opening)) ?? opening) : (pickComp(project, compArg) ?? project.compositions[0]);
  // Seed seq past this project's high-water so a reload/load never rewinds it (the load
  // itself is a head move, so it also consumes a fresh seq); reserve it now so back-to-back
  // loads with no edits between them still get distinct, increasing seqs.
  const seq = (projectSeqHighWater.get(projectId) ?? -1) + 1;
  projectSeqHighWater.set(projectId, seq);
  const L: Loaded = {
    project,
    rawDoc,
    backendBase: rawDoc,
    headRef,
    serverIndex,
    persistGen: 0,
    seq,
    lintGen: 0,
    headHash: null,
    name: projectInfo.name,
    projectId,
    pcmPaths,
    trackSources,
    refSources,
    refNames,
    trackPcmById,
    compNames: whole.compositions.map((c) => cname(c)), // every composition, whichever twin it plays
    srcNames,
    defaultComp,
    refName,
    lintIssues: null,
    revertCache: { seq: -1, plans: new Map() },
    replies: new ReplyCache(),
    energy: null,
    trackEnergy: null,
    energyInflight: null,
    lintInflight: null,
    lintReuse: new LintReuse(),
    warnings,
    twins,
    scope: opened.scope,
    scopeComp: opening ? cname(opening) : undefined,
    scopeProblem: opened.problem ?? null,
    scopeGen: 0,
  };
  if (opened.scope) console.log(`   twins: working in the sequence composition "${cname(opening!)}" plays`);
  if (opened.problem) console.log(`   ⚠ ${opened.problem}`);
  // Source the default comp's standalone refs so the first view is correct.
  if (defaultComp) await ensureCompSourced(L, defaultComp);
  return L;
}

/** Download + source any standalone refs a composition uses that aren't sourced yet.
 *  Combined sequence refs are already mapped at load; this covers narration/overdub
 *  refs (own assetGuid, offset == source time). Idempotent and cached on disk, so
 *  re-viewing a comp is instant. Returns how many refs it newly downloaded. */
async function ensureCompSourced(L: Loaded, comp: ResolvedComposition): Promise<number> {
  let n = 0;
  for (const t of comp.taus) {
    const refId = t.audioSegment?.mediaRefId;
    if (!refId || L.refSources.has(refId)) continue;
    const ref = L.project.mediaRefById.get(refId);
    const guid = ref?.assetGuid;
    if (!guid) continue;
    try {
      const pcm = await decodeToCachedPcm(await backend.audio(L.projectId, guid));
      L.refSources.set(refId, [{ path: pcm, taus: [] }]); // empty taus → source-time identity
      L.refNames.set(refId, [ref?.displayName ?? `ref ${refId.slice(0, 8)}`]);
      n++;
    } catch {
      /* leave unsourced → falls back to main sequence */
    }
  }
  if (n > 0) console.log(`   sourced ${n} standalone ref(s) for "${cname(comp)}"`);
  return n;
}

/** Tracks to read+merge for a composition segment's ref, falling back to the main
 *  sequence tracks when the ref wasn't sourced (keeps combined-ref behaviour intact). */
function sourcesForRef(L: Loaded, refId: string | null | undefined): TrackSource[] {
  return (refId && L.refSources.get(refId)) || L.trackSources;
}

/** Per-ref + per-track energy for the project, resolved once (local WAVs or download) and
 *  cached on the Loaded. Single-flight: concurrent callers (an edit's reload + a client
 *  /lint, or /edit/trim-silence before the first lint) share ONE cold decode rather than
 *  racing two full-episode PCM decodes (which crashed the process cold). Energy depends
 *  only on the source files, so it survives reloads of the edited doc; the per-track
 *  WORDS come from the doc, so trackEnergy is cached only if the head hasn't moved on. */
async function ensureEnergy(L: Loaded, project: ResolvedProject = L.project, doc: DescriptDocument = L.rawDoc): Promise<EnergyMap | null> {
  if (L.energy && L.trackEnergy) return L.energy;
  if (!L.energyInflight) {
    const gen = L.scopeGen; // a re-scope mid-decode: the result is this run's, not cached
    const fetcher: AudioFetcher = (g) => backend.audio(L.projectId, g);
    L.energyInflight = (async () => {
      const refIds = new Set<string>();
      for (const comp of project.compositions)
        for (const t of comp.taus) if (t.audioSegment?.mediaRefId) refIds.add(t.audioSegment.mediaRefId);
      const energy = await resolveProjectEnergy(project, refIds, { fetcher });
      if (L.scopeGen === gen) L.energy = energy;
      // Per-track energy (tau-filler, tau-cut-sound, tau-suspect-seam, …). Download fallback so the
      // viewer's lints work straight from the project — no manifest / local WAVs.
      const te = await resolveTrackEnergyAsync(project, { fetcher });
      if (L.rawDoc === doc && L.scopeGen === gen) L.trackEnergy = te;
      return energy;
    })();
    const inflight = L.energyInflight;
    void inflight.finally(() => { if (L.energyInflight === inflight) L.energyInflight = null; }).catch(() => {});
  }
  return L.energyInflight;
}

/** Run all lint rules once for the loaded project (energy resolved from local WAVs or
 *  downloaded), cache on the Loaded. The expensive part is energy resolution for the
 *  audio rules — cached on disk as .rms after the first run. */
/** Set at boot (never under --offline): reuse a lint whose every input is unchanged. */
let LINT_CACHE_ON = false;
const LINT_CODE_STAMP = codeStamp(["lib", "cli"].map((d) => path.join(path.dirname(fileURLToPath(import.meta.url)), "..", d)));

/** The background check on reused relints (verifyReusedLint): counts for /status. */
const lintCheck = { checked: 0, mismatches: 0, superseded: 0, lastMismatch: null as null | { at: number; projectId: string; rules: string[] } };

/** How long the server must have been quiet (no lint running) before the check starts. */
const LINT_CHECK_DELAY_MS = 1500;

/**
 * The safety net under lint reuse. A relint that kept anything from an earlier one is served at
 * once; then, when the server is quiet, the same document is linted again from scratch. Equal →
 * counted and done. Different → a rule's `docReads` (or a `staged` part) is wrong: the panel gets
 * the full result (a new lintGen, lint-ready), the reuse store is dropped, and the mismatch is
 * logged loudly and counted in /status — a wrong declaration shows itself instead of hiding.
 * A newer edit or re-scope ends the check (counted as superseded): the next relint gets its own.
 */
function verifyReusedLint(L: Loaded, doc: DescriptDocument, proj: ResolvedProject, served: string, supplied: Parameters<typeof runLintYielding>[2], cacheKey: string | null): void {
  const gen = L.scopeGen;
  const current = () => L.rawDoc === doc && L.scopeGen === gen;
  setTimeout(() => {
    void (async () => {
      while (L.lintInflight) await L.lintInflight.catch(() => {}); // after any relint in flight
      if (!current()) {
        lintCheck.superseded++;
        return;
      }
      const full = await runLintYielding(doc, liveRules, supplied, { stop: () => !current() });
      if (full.stopped || !current()) {
        lintCheck.superseded++;
        return;
      }
      lintCheck.checked++;
      if (JSON.stringify([...full.issuesByRule]) === served) return;
      const servedByRule = new Map(JSON.parse(served) as [string, unknown][]);
      const rules = [...full.issuesByRule].filter(([n, xs]) => JSON.stringify(xs) !== JSON.stringify(servedByRule.get(n) ?? [])).map(([n]) => n);
      lintCheck.mismatches++;
      lintCheck.lastMismatch = { at: Date.now(), projectId: L.projectId, rules };
      console.error(`   ✖✖ LINT REUSE MISMATCH (${L.projectId.slice(0, 8)}): the reused relint differed from a full one in ${rules.join(", ")} — showing the full result; a docReads declaration or staged part is wrong (lib/lint/reuse.ts)`);
      L.lintReuse.clear();
      const all: Issue[] = [];
      for (const arr of full.issuesByRule.values()) all.push(...arr);
      const clocks = sceneClocks(proj);
      for (const i of all) {
        stampRaw(i.data, clocks);
        stampSeq(i.data, clocks);
      }
      if (cacheKey) writeLintCache(L.projectId, cacheKey, all); // the on-disk copy took the reused rows
      L.lintIssues = all;
      L.lintGen++;
      sseBroadcast("lint-ready", { seq: L.seq, lintGen: L.lintGen });
    })().catch((e) => console.error(`   lint check failed: ${(e as Error).message}`));
  }, LINT_CHECK_DELAY_MS);
}

async function ensureLint(L: Loaded): Promise<Issue[]> {
  // the draft-reading rules (comp-draft-missing) read files the head does not cover
  const draftStamp = draftManifestFiles(L.projectId).map(fileStamp).join("|");
  if (L.lintIssues && L.lintDraftStamp !== undefined && L.lintDraftStamp !== draftStamp && !L.lintInflight) L.lintIssues = null;
  if (L.lintIssues) return L.lintIssues;
  if (!L.lintInflight) L.lintDraftStamp = draftStamp;
  if (L.lintInflight) return L.lintInflight;
  const run = (async (): Promise<Issue[]> => {
    // The doc this run lints. If an apply advances the head mid-run, the result is
    // still returned to callers (it's correct for the doc they asked about) but NOT
    // cached — the next call recomputes against the new head.
    const docAtStart = L.rawDoc;
    const projAtStart = L.project;
    const genAtStart = L.scopeGen; // re-scoped mid-run (lib/sequence-twins.ts): return, don't cache
    // Energy depends only on the source files — reuse it across reloads of the edited doc.
    // Single-flight: concurrent callers (an edit's reload + a client /lint) share ONE cold decode
    // rather than racing two full-episode PCM decodes (which crashed the process cold).
    const fetcher: AudioFetcher = (g) => backend.audio(L.projectId, g);
    // The same document, code and input files as a lint already on disk: that lint (lib/fst/lint-cache.ts).
    // Not under --offline: the test server always runs the rules it is there to test.
    const cacheKey = LINT_CACHE_ON
      ? lintCacheKey({
          docHash: L.rawDoc === docAtStart ? headHash(L) : hashDoc(docAtStart),
          scope: projAtStart.scope,
          code: LINT_CODE_STAMP,
          dirs: [labelsDirOf(L.projectId)],
          files: draftManifestFiles(L.projectId),
        })
      : null;
    const cached = cacheKey ? readLintCache<Issue>(L.projectId, cacheKey) : null;
    if (cached) {
      console.log(`   ⏱ lint: ${cached.length} issue(s) from the cache (document, code and input files unchanged)`);
      void ensureEnergy(L, projAtStart, docAtStart).catch(() => {}); // edits and audio rules want it soon; nobody waits for it here
      if (L.rawDoc === docAtStart && L.scopeGen === genAtStart) {
        L.lintIssues = cached;
        L.lintGen++;
        sseBroadcast("lint-ready", { seq: L.seq, lintGen: L.lintGen });
      }
      return cached;
    }
    const tEnergy0 = Date.now();
    const mix = await ensureEnergy(L, projAtStart, docAtStart);
    if (!mix) throw new Error("energy decode failed");
    // trackEnergy can be missing here (the shared decode was for a superseded doc) —
    // re-derive for THIS doc; the PCM/.rms caches are warm, so it's ~0.3s.
    let tracks = L.trackEnergy;
    const tLint0 = Date.now();
    if (!tracks) {
      tracks = await resolveTrackEnergyAsync(projAtStart, { fetcher });
      if (L.rawDoc === docAtStart && L.scopeGen === genAtStart) L.trackEnergy = tracks;
    }
    const tRules0 = Date.now();
    const supplied = { mix, tracks, labelsDir: labelsDirOf(L.projectId), projectId: L.projectId, scope: projAtStart.scope };
    const result = await runLintYielding(docAtStart, liveRules, supplied, { reuse: L.lintReuse });
    // anything kept from an earlier relint → a full one checks it when the server is quiet
    const reused = result.reuse && result.reuse.rules + result.reuse.comps > 0 ? JSON.stringify([...result.issuesByRule]) : null;
    if (result.skipped.size) console.log(`   lint: not run — ${[...result.skipped].map(([n, l]) => `${n} (no ${l.join(", ")})`).join(", ")}`);
    // Where a relint's time goes (docs/edit-latency.md). `rules` is the wall clock across
    // the yielding pass; `in-rules` is the sum inside rule.check — the gap is what the
    // yields handed to other requests (the client's post-edit /doc + /peaks refresh).
    {
      const wall = Date.now() - tRules0;
      const slow = [...(result.msByRule ?? [])].filter(([, ms]) => ms >= 100).sort((a, b) => b[1] - a[1]).map(([n, ms]) => `${n} ${Math.round(ms)}`);
      const r = result.reuse;
      const kept = r ? ` · kept ${r.rules} rule(s) whole, ${r.comps} composition slice(s), re-ran ${r.rerunComps} (keys ${Math.round(r.keyMs)}ms)` : "";
      console.log(`   ⏱ lint: energy ${tLint0 - tEnergy0}ms · trackEnergy ${tRules0 - tLint0}ms · rules ${wall}ms (in-rules ${Math.round(result.ruleMs ?? 0)}ms)${kept}${slow.length ? " · slow: " + slow.join(", ") : ""}`);
    }
    const all: Issue[] = [];
    for (const arr of result.issuesByRule.values()) all.push(...arr);
    // Stamp each spanned finding with its raw-clock identity NOW, against the doc it
    // was detected on — ignores and the resolved diff match on this, and it can't be
    // recomputed later (a subsequent edit changes the clocks). See lib/fst/finding-id.ts.
    const clocks = sceneClocks(projAtStart);
    for (const i of all) {
      stampRaw(i.data, clocks);
      stampSeq(i.data, clocks);
    }
    if (cacheKey) writeLintCache(L.projectId, cacheKey, all);
    if (L.rawDoc === docAtStart && L.scopeGen === genAtStart) {
      L.lintIssues = all;
      // Fresh lint cached on a stable head → poke the sync plane. Fires for BOTH the
      // post-edit relint and a cold GET /lint (the head guard means we never announce a
      // result for a head that already moved on). seq names the head this lint describes.
      L.lintGen++;
      sseBroadcast("lint-ready", { seq: L.seq, lintGen: L.lintGen });
      if (reused) verifyReusedLint(L, docAtStart, projAtStart, reused, supplied, cacheKey);
    }
    return all;
  })().finally(() => { if (L.lintInflight === run) L.lintInflight = null; }); // a re-scope may have started another
  L.lintInflight = run;
  return run;
}

/** The finding-id of a spanned issue (null for span-less rows — those have no durable identity). */
function findingIdOf(i: Issue): FindingId | null {
  const d = stamped(i);
  if (typeof d.srcStart !== "number" || typeof d.srcEnd !== "number") return null;
  return {
    rule: i.rule,
    speaker: typeof d.speaker === "string" ? d.speaker : undefined,
    // a row's span is on the clock its rule files on (spanClockOfRule) — kept as that, unread
    s0: d.srcStart,
    s1: d.srcEnd,
    run: typeof d.runStart === "number" && typeof d.runEnd === "number" ? [asRef(d.runStart), asRef(d.runEnd)] : undefined,
    raw: d.raw,
  };
}

/** Diff pre-edit findings against the relint and log the vanished ones as resolved
 *  by `op`. Identity-matched (raw clock), so a spread's downstream sequence shift
 *  doesn't read as "everything after the edit resolved + reappeared". Each entry
 *  carries the subset of the write's applied lanes attributable to it (slice 0 —
 *  what revert needs). Returns the recorded entry ids (persist-failure rollback). */
function recordResolved(
  L: Loaded,
  before: Issue[],
  after: Issue[],
  op: string,
  lanes: AppliedLane[] = [],
  reqComp?: string, // the comp the user was working in — the fallback comp stamp
  // Trailing metadata, as one object rather than three more positional optionals:
  //   spread     — the plan, when this write was a spread. It has to ride here and not only on
  //                the manual branch: a spread that RESOLVES a finding (ordinary crosstalk
  //                triage) is recorded as a ResolvedEntry, and without the plan computeRevert
  //                has nothing to invert (an insert removes no audio), so it bails with
  //                "not supported yet — use undo". That is how all 22 of one episode's spreads on
  //                2026-07-29 ended up unrevertible while the undo stack was empty.
  //
  // Only FORWARD writes reach here. A reverting write (↩, ⌘Z, ⌘⇧Z) is recorded as one manual
  // row by the caller instead, because it reverses one row rather than resolving findings — see
  // the comment at that call site for the multi-band record truncation this avoids. `spreadRedo`,
  // `reverts` and `via` are not parameters because nothing carrying them arrives, and that is now
  // enforced rather than asserted: both branches build their rows with buildActionRow, whose
  // finding-attributed overload has no slot for them.
  meta: { spread?: SpreadRecord; sequence?: string[] } = {},
): string[] {
  const { spread, sequence } = meta;
  // The diff is COMP-SCOPED: sameFinding is deliberately comp-blind (ignores apply
  // across comps), but a comp-level edit (cut/delete-range) clears the finding in ONE
  // comp while its twin in another comp survives — a comp-blind diff would read that
  // as "nothing resolved" and the cut would never be recorded (fixture: ui-edit-fixture
  // vs -orig). Comp-less (global/track) findings compare with comp "".
  const compOf = ({ data: d }: Issue): string => (d && "compName" in d && typeof d.compName === "string" ? d.compName : "");
  const afterIds = after
    .map((i) => ({ fid: findingIdOf(i), comp: compOf(i) }))
    .filter((x): x is { fid: FindingId; comp: string } => x.fid != null);
  const gone: ResolvedEntry[] = [];
  const at = new Date().toISOString();
  for (const i of before) {
    const fid = findingIdOf(i);
    if (!fid || afterIds.some((b) => b.comp === compOf(i) && sameFinding(fid, b.fid))) continue;
    // The clip-ref cut span (tau-filler) — the clock the applied comp bands live on.
    const d = i.data;
    const seq =
      d && "seqStart" in d && "seqEnd" in d && typeof d.seqStart === "number" && typeof d.seqEnd === "number"
        ? ([d.seqStart, d.seqEnd] as [number, number])
        : undefined;
    const applied = lanes.length > 0 ? lanesForFinding(lanes, { rule: fid.rule, speaker: fid.speaker, s0: fid.s0, s1: fid.s1, raw: fid.raw, seq }) : undefined;
    const comp = compOf(i) || reqComp; // finding's own comp, else the comp being worked on
    gone.push(buildActionRow({ op, at, lanes: applied, comp, sequence, spread }, { ...fid, message: i.message }));
  }
  // Dedupe intra-batch before persisting: a single lint pass can carry the same finding twice
  // (mirror rows), which would write byte-identical entries sharing this `at`. addResolved only
  // dedupes NEW-vs-OLD across calls, so the intra-batch collapse (keep first) happens here.
  const deduped = dedupeFindings(gone);
  if (deduped.length > 0) addResolved(L.projectId, deduped);
  return deduped.map((e) => e.id!);
}

/** computeEditorRevert memoised on (head document, row id, log length). The editor's plan for a
 *  track-silence undo applies the revert in memory to find the clips to re-join, and `avail`
 *  asks for it after every write (SSE) and on every /edit-state poll; the /undo that follows
 *  asks again of the same head. The log length is in the key because the joins read the log
 *  (other rows' clips and pinned ids), and a row is appended after the head moves. */
const editorPlans = new WeakMap<ResolvedProject, Map<string, EditorRevertPlan>>();
function editorRevert(project: ResolvedProject, e: ActionEntry, log: ActionEntry[]): EditorRevertPlan {
  if (!e.id) return computeEditorRevert(project, e, log);
  const key = `${e.id}:${log.length}`;
  let memo = editorPlans.get(project);
  if (!memo) editorPlans.set(project, (memo = new Map()));
  const hit = memo.get(key);
  if (hit) return hit;
  const plan = computeEditorRevert(project, e, log);
  memo.set(key, plan);
  return plan;
}

/** computeRevert memoised on (head seq, entry id) — see Loaded.revertCache. Entries
 *  without an id (pre-slice-0) skip the memo: their compute is a cheap no-lanes bail. */
function cachedRevert(L: Loaded, e: ActionEntry): RevertPlan {
  if (!e.id) return computeRevert(L.project, e);
  if (L.revertCache.seq !== L.seq) L.revertCache = { seq: L.seq, plans: new Map() };
  const hit = L.revertCache.plans.get(e.id);
  if (hit) return hit;
  const plan = computeRevert(L.project, e);
  L.revertCache.plans.set(e.id, plan);
  return plan;
}

/** Resolve per-track source energy only (no full lint), cached on the Loaded.
 *  Lighter than ensureLint — the tiling viewer doesn't need the rule pass. */
async function ensureTrackEnergy(L: Loaded): Promise<TrackEnergy[]> {
  if (!L.trackEnergy) {
    const fetcher: AudioFetcher = (g) => backend.audio(L.projectId, g);
    L.trackEnergy = await resolveTrackEnergyAsync(L.project, { fetcher });
  }
  return L.trackEnergy;
}

// ── Labeling (the new labeled file) ────────────────────────────────────────────
// Per-track word|silence|noise labeling produced by `descript label <project>`
// (python/tile.py), read from descript/.labels/<projectId>/ (lib/labels.ts trackLabelFile says
// which file is a track's — keyed by recording + words, so sequence twins don't share one slot). Replaces the
// snap/content/tail WordBounds for the viewer — see docs/word-boundary-tiling.md.
// kind is OPEN-VOCAB — whatever the labeler emits (today word|silence|noise). The
// viewer derives its layer toggles from the distinct kinds present, so adding/renaming
// a label flows through without a UI change; only the lints attach meaning to a name.
// Word labels also carry EDGE FREEDOM from the producer (tile.py v5): startKind/endKind
// (neighbour tile kind — silence/noise/clip = free, word = embedded) + startDb/endDb (the
// floor-margin at each boundary). The schema + reader are shared in lib/labels.ts (the
// lints read the same files); this wraps the reader with an in-memory cache keyed on the
// file's mtime+size, so a re-tile (`just descript label`) is picked up on the next request
// — no server restart. (It used to need one, and a stale labeling is INVISIBLE: the
// overlays simply stop wherever the old file ended, which reads as a broken layer.)
type Label = TileLabel;
/** Where this server reads labels from when pinned. Unset = each project's own folder (`labelsDirFor`),
 *  which is right for real work but NOT for a fixture: the playwright fixture project was
 *  silently reading whatever episode was last tiled, so its filler counts tracked the
 *  developer's working tree. `--labels-dir` pins it, the same fix the spread unit tests got. */
let LABELS_DIR: string | undefined;
const labelsCache = new Map<string, string | null>(); // track → file stamp last logged
/** The silence map sliver plans read, keyed by the mediaRefId comp taus cite. Comp clips
 *  normally reference the COMBINED sequence ref, so the honest question for them is "is the
 *  combined audio silent here" — combineLabelings' silence INTERSECTION (silent only where
 *  every covering track is). Per-track refs are keyed too, for comps that cite a track
 *  directly. Empty when there is no labeling/energy: plans then fall back to geometry alone
 *  (orphan stubs still delete; nothing is dismissed as silent). */
async function sliverTiles(L: Loaded): Promise<Record<string, SilenceTile[]>> {
  try {
    const etracks = await ensureTrackEnergy(L);
    return silenceTilesByRef(L.project, etracks.map((tr) => ({ track: tr, labels: loadTrackLabels(L, tr.name) ?? [] })));
  } catch (err) {
    console.warn(`   slivers: labeling unavailable — ${(err as Error).message}`);
    return {};
  }
}

/** This project's labeling folder — `--labels-dir` when pinned (fixtures), else the
 *  project's own folder, so FST can never show another episode's "host" labels. */
const labelsDirOf = (projectId: string) => LABELS_DIR ?? labelsDirFor(projectId);

/** The labeling of the track `name` names in this (scoped) project — over twins, the open
 *  sequence's own track's file. The parse is cached by file stamp in lib/labels.ts; this logs
 *  which file was read whenever that changes. */
function loadTrackLabels(L: { project: ResolvedProject; projectId: string }, name: TrackName): Label[] | null {
  const dir = labelsDirOf(L.projectId);
  const tr = trackNamed(L.project, name);
  const found = tr ? trackLabelFile(L.project, tr.t, tr.meta, dir) : null;
  const labels = readLabelFile(found?.file ?? null);
  const key = path.join(dir, `${labelSlug(name)}#${tr?.t.scene.id ?? "?"}`);
  const stamp = labelsFileStamp(found?.file ?? null);
  const had = labelsCache.has(key);
  if (!had || labelsCache.get(key) !== stamp) {
    labelsCache.set(key, stamp);
    console.log(
      `labels: ${had ? "re-read" : "read"} ${found?.file ?? key} — ${labels?.length ?? 0} tiles` +
        (found?.state === "stale" ? " (STALE: made from older words — `just descript label` refreshes it)" : "") +
        (labels?.length ? ` (0–${labels[labels.length - 1].end.toFixed(1)}s)` : " (NO LABELING FILE — run `just descript label`)"),
    );
  }
  return labels;
}

/** Per-track "your labeling is truncated" notices for the banner. The console line above
 *  already printed the covered span, but a log the editor never reads is how one episode shipped
 *  14% coverage unnoticed — this is the same fact where it can be seen. Reads
 *  through the mtime cache, so a re-tile clears the banner on the next load with no
 *  restart. Coverage is judged per track against that track's own media duration. */
/** The banner's notices: labelings, and the return gate's notice or reset when it had one. */
function bannerNotices(L: Loaded): { id: string; message: string }[] {
  return [
    ...labelCoverageNotices(L.project),
    ...(L.gateNotice ? [L.gateNotice] : []),
    ...(L.scopeProblem ? [{ id: "sequence-scope", message: `${L.scopeProblem}. Edits are refused in this composition.` }] : []),
  ];
}

function labelCoverageNotices(project: ResolvedProject): { id: string; message: string }[] {
  const out: { id: string; message: string }[] = [];
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    const cov = labelCoverage(loadTrackLabels({ project, projectId: localProjectId(project.doc) }, meta.name), t.mediaRef.audio?.duration);
    if (cov?.short) out.push({ id: `labels:${labelSlug(meta.name)}`, message: `${meta.name}: ${cov.message} — ${RELABEL_HINT}` });
  });
  return out;
}

// ── Editing (writes — gated behind --allow-write) ────────────────────────────
// The two FST inline-edit ops persist through the same Edit[] → applyEdits →
// ProjectStore path as every other mutation. A per-project undo stack of whole-doc
// snapshots — the backend CRDT is append-only (no native undo), so a revert is itself a
// new forward commit, exactly like Descript's own app.
//
// An entry is the doc itself — in-session, where structural sharing keeps it cheap.
//
// There is NO redo stack any more. Redo is not a second mechanism: it is "revert the newest
// live row that undo created", the same compensating-edit path ⌘Z and ↩ take one step further
// along the action log (newestRedoable). The snapshot redo stack answered a different question
// — "is there a doc in memory" — and answered it wrongly the moment a log-driven undo ran
// through applyBatchEdits, which cleared it. Deleted 2026-07-30 with `/clear-redo`, its only
// remaining consumer.
//
// The UNDO stack stays, for one case: a row predating the log's slice-0 coverage, which carries
// no `applied` bands and so has no derivable inverse. It is IN-SESSION ONLY, deliberately.
// A previous version handed it to the next run as chains
// of deltas in .fst-session/<project>.undo.json.gz, which is what made undo look durable. It
// never really was: 10 levels deep, discarded whenever the head or the doc fingerprint moved,
// and on a real episode it held 1-3 levels across ~8 restarts and was empty when it was needed.
// The durable record is the action log (History), whose reverts are recomputed against
// the LIVE document and so cannot go stale.
const undoStacks = new Map<string, DescriptDocument[]>();
const stackDepths = (projectId: string) => ({
  undo: undoStacks.get(projectId)?.length ?? 0,
});

// What ⌘Z / ⌘⇧Z can actually DO — read off the action log, never the stack above. The stack
// answers "is there a snapshot in memory", which is a different question and was the wrong one
// to gate the toolbar on (see editAvailability's note in lib/fst/resolved.ts). The log is what
// the /undo and /redo handlers consult, so gating on it makes the button state and the handler
// agree by construction, and survives a restart. Reads the file each call, like the write tail.
// The shape (EditAvail) is part of the route contract: lib/fst/routes.ts.

/** Above this, a plan is not shipped — undo round-trips instead. A revert batch is normally
 *  a handful of replaceTaus; a spread's is not, and `avail` rides the SSE channel after every
 *  write, so an unbounded payload here would tax every edit to speed up the rare undo of a
 *  big one. Round-tripping that case costs the same ~600ms it costs today. */
const PLAN_MAX_BYTES = 256 * 1024;

const editAvail = (L?: Loaded | null, projectId?: string): EditAvail => {
  const id = projectId ?? L?.projectId;
  if (!id) return { undo: false, redo: false };
  try {
    const log = L ? scopedLog(L, readResolved(id)) : readResolved(id); // over twins: this twin's rows
    const base = editAvailability(log);
    if (!L) return base;
    // The PLANS, not just the booleans. Undo is `computeRevert(project, newestUndoable(log))`
    // and that is the whole edit — so shipping it lets the client apply ⌘Z locally through the
    // ordinary optimistic path (~0ms) instead of POST → apply → refetch → reresolve → relint
    // (~600ms measured on a real episode). The client cannot compute it itself: computeRevert reaches
    // resolved.ts, labels.ts and audio-energy.ts, three separate node:fs subtrees, so it
    // cannot enter the browser bundle at all (esbuild refuses it outright).
    //
    // This is NOT the precomputed-inverse revert.ts forbids. That rule is about STORING an
    // inverse and applying it later, blind, against a document that has moved. This plan is
    // computed against the current head, stamped with that head's seq, and discarded by the
    // client the moment its own seq differs — and behind that sits the same compare-and-set
    // plus whole-document hash tripwire every other optimistic op runs under. The server still
    // recomputes the revert authoritatively when the POST lands; the shipped plan only has to
    // be a correct PREDICTION, and a wrong one diverges loudly instead of silently.
    const plan = (target: ActionEntry | undefined): Edit[] | undefined => {
      if (!target) return undefined;
      try {
        // the editor's plan (with the re-join), exactly what the /undo and /redo handlers apply
        const p = editorRevert(L.project, target, log);
        if (!p.ok) return undefined; // refused (stale row) — ⌘Z round-trips and reports the reason
        return JSON.stringify(p.edits).length <= PLAN_MAX_BYTES ? p.edits : undefined;
      } catch {
        return undefined;
      }
    };
    const undoPlan = base.undo ? plan(newestUndoable(log)) : undefined;
    const redoPlan = base.redo ? plan(newestRedoable(log)) : undefined;
    return { ...base, ...(undoPlan ? { undoPlan } : {}), ...(redoPlan ? { redoPlan } : {}), planSeq: L.seq };
  } catch {
    return { undo: false, redo: false }; // unreadable log — offer nothing rather than guess
  }
};


// ── "Where was I" memory ────────────────────────────────────────────────────
// .fst-session/last.json remembers the last-loaded project and the last-viewed
// comp PER project. Boot resumes from it (the launchd/CLI arg is just the
// first-run seed; --no-resume forces the arg); the picker's /load consults the
// per-project comp; the client pings POST /last-comp on every comp switch.
// Best-effort on both ends — a missing/corrupt file is a normal cold start.
interface LastState {
  projectId?: string;
  comps?: Record<string, string>;
}
const lastFile = () => path.join(fstStateDir("session"), "last.json");
function readLast(): LastState {
  try {
    return JSON.parse(fs.readFileSync(lastFile(), "utf-8")) as LastState;
  } catch {
    return {};
  }
}
function writeLast(patch: LastState): void {
  try {
    const prev = readLast();
    const next: LastState = {
      projectId: patch.projectId ?? prev.projectId,
      comps: { ...prev.comps, ...patch.comps },
    };
    fs.mkdirSync(fstStateDir("session"), { recursive: true });
    fs.writeFileSync(lastFile(), JSON.stringify(next, null, 2));
  } catch {
    /* best-effort */
  }
}
// SHA-1 hex of the doc's canonical serialization. The serialization is single-sourced in
// lib/hash-doc.ts (serializeDoc) so the client's crypto.subtle hash (hashDocAsync) is the
// SAME hash of the SAME bytes — the Chunk 2 confirm tripwire rests on that (R4). This side
// keeps Node's sync createHash because headHash is read inline (SSE pokes, undo handoff).
const hashDoc = (doc: DescriptDocument) => createHash("sha1").update(serializeDoc(doc)).digest("hex");

/** The head's sha1, cached on the Loaded and recomputed lazily after a head move
 *  (advanceHead nulls it). Reuses hashDoc — the same identity the
 *  09-sync-design.md's confirm hash use — so /doc and the SSE pokes stay cheap. */
const headHash = (L: Loaded): string => (L.headHash ??= hashDoc(L.rawDoc));

// ── SSE sync plane (frontend-migration Chunk 1) ─────────────────────────────
// One process-wide nonce: a reconnecting client seeing a NEW serverSession knows the
// server restarted underneath it and hard-reloads (replaces the client half of the
// live-reload tmp-file dance; the server-side beatFile heartbeat stays). Module-level
// (not inside main) so top-level emitters (ensureLint's lint-ready) can reach the fan-out.
const serverSession = randomUUID();
// Boot-time stub for the eventual engine-version gate (09 §7). Chunk 2 wires the real
// content hash of the shared lib/ closure + the HTTP-426 enforcement; for Chunk 1 it is a
// stable constant so the hello contract field exists.
const engineVersion = createHash("sha1").update("fst-engine-chunk1-server").digest("hex").slice(0, 12);
const sseClients = new Set<http.ServerResponse>();
// Event names and payloads are the /events contract (lib/fst/routes.ts SseEvents).
const sseSend = <E extends SseEvent>(res: http.ServerResponse, event: E, data: SseEvents[E]): boolean =>
  sseSendTo(sseClients, res, event, data);
const sseBroadcast = <E extends SseEvent>(event: E, data: SseEvents[E]): void => sseBroadcastTo(sseClients, event, data);

// ── live-reload, client half. client/ sources are esbuild-bundled PER REQUEST, so a client
// edit only needs the BROWSER to refresh: watch the dir and poke every /events page — the
// client reloads itself once no edit is pending. (The server half — cli/ + lib/, which can
// only redeploy by restarting the process — is the staleness watcher below plus an explicit
// `POST /restart`, deliberately NOT automatic on save; see that block for why.)
try {
  const clientDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client");
  let reloadT: NodeJS.Timeout | null = null;
  fs.watch(clientDir, { recursive: true }, (_ev, f) => {
    if (!f || !/\.ts$/.test(String(f)) || String(f).startsWith("dist")) return;
    if (reloadT) clearTimeout(reloadT); // debounce a burst of saves into one poke
    reloadT = setTimeout(() => sseBroadcast("client-changed", { file: String(f) }), 400);
  });
} catch {
  // fs.watch recursive unavailable → live-reload off; everything else works
}

// ── server-code staleness (what replaced `tsx watch`'s restart-on-save) ──────
// cli/ and lib/ are the SERVER half — a change there can only take effect by restarting
// this process. That restart used to be automatic (`tsx watch` under the supervisor), and
// it yanked the rug out from whoever was EDITING: a restart landing mid-write killed the
// in-flight POST (502 / ERR_INCOMPLETE_CHUNKED_ENCODING) and bounced the tab, on every
// save by anyone touching the code. So the watcher no longer restarts anything. It flips
// a STALE flag, says so in the log and in every open page, and waits for an explicit
// `POST /restart` (curl, or the banner's button) — which drains
// first and never exits with a write in flight. Never silent: as long as the flag is set,
// the page carries a banner saying this server is running old code.
const bootedAt = Date.now();
let stale: StaleInfo | null = null;
const STALE_MAX_FILES = 8;
/** Assigned by main() once the idle-restart scheduler exists (it needs main-scope
 *  state: requestRestart, inflightWrites, lastActivity). Until then, a no-op. */
let idleRestartPoke: () => void = () => {};
function markStale(file: string): void {
  const first = stale === null;
  const files = stale?.files ?? [];
  if (!files.includes(file) && files.length < STALE_MAX_FILES) files.push(file);
  stale = { since: stale?.since ?? Date.now(), files };
  if (first) {
    console.warn(`\n   ⚠ SERVER CODE CHANGED (${file}) — this process is running STALE code.`);
    console.warn(`     Auto-applies after ~3 min of no FST activity (~30s if no tabs are connected),`);
    console.warn(`     or apply now with:  curl -X POST http://127.0.0.1:<port>/restart     (either way, never under an in-flight write)`);
  }
  sseBroadcast("server-stale", { since: stale.since, files: stale.files });
  idleRestartPoke();
}
try {
  const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const dir of ["cli", "lib"]) {
    let t: NodeJS.Timeout | null = null;
    fs.watch(path.join(rootDir, dir), { recursive: true }, (_ev, f) => {
      const name = String(f ?? "");
      if (!/\.ts$/.test(name) || name.startsWith(".")) return;
      if (t) clearTimeout(t); // debounce a burst of saves (and editors' write-rename churn)
      t = setTimeout(() => markStale(`${dir}/${name}`), 400);
    });
  }
} catch {
  // fs.watch unavailable → no staleness signal; `POST /restart` still works
}

/** Read + parse a JSON POST body. Untrusted: each route reads it through a typed reader below. */
function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      try {
        resolve(chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// ── request-body readers ────────────────────────────────────────────────────
// A body arrives untyped. Each route reads it through one of these: the parameter type
// names exactly the fields the route's contract (lib/fst/routes.ts) declares, so reading a
// field the contract doesn't have is a compile error; the values are still checked here.
// A `{ error }` return is the route's 400, message as the client sees it.

/** A request body as received: the contract's field names, values not yet checked. */
type Raw<T> = { [K in keyof T]?: unknown };
type Refusal = { error: string };
const refused = <T extends object>(r: T | Refusal): r is Refusal => "error" in r;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
/** A body field read as text: strings as sent, numbers and booleans spelled out, anything else (missing, an object) the fallback. */
const text = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : fallback;
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const numPair = (v: unknown): [number, number] | undefined =>
  Array.isArray(v) && typeof v[0] === "number" && typeof v[1] === "number" ? [v[0], v[1]] : undefined;

const readEditCommon = (b: Raw<EditCommon>): EditCommon => ({ baseSeq: num(b.baseSeq), comp: str(b.comp), defer: b.defer === true });

/** /edit/trim. Validated by the handler: a toCompTime has to be mapped through the clip first. */
const readTrim = (b: Raw<TrimBody>, defComp: string): TrimBody & { comp: string } => ({
  comp: text(b.comp, defComp),
  tauId: text(b.tauId),
  edge: b.edge === "start" ? "start" : "end",
  toSrcTime: num(b.toSrcTime),
  toCompTime: num(b.toCompTime),
});

const readCut = (b: Raw<CutBody>, defComp: string): (CutBody & { comp: string }) | Refusal => {
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  if (Number.isNaN(s0) || Number.isNaN(s1)) return { error: "cut needs {comp, s0, s1}" };
  return { comp: text(b.comp, defComp), tauId: nonEmpty(b.tauId), refId: nonEmpty(b.refId), s0, s1 };
};

const readMerge = (b: Raw<MergeBody>, defComp: string): (MergeBody & { comp: string }) | Refusal => {
  const headTauId = text(b.headTauId);
  if (!headTauId) return { error: "merge needs {comp, headTauId}" };
  return { comp: text(b.comp, defComp), headTauId };
};

const readRemoveTaus = (b: Raw<RemoveTausBody>, defComp: string): (RemoveTausBody & { comp: string }) | Refusal => {
  const tauIds = Array.isArray(b.tauIds) ? b.tauIds.filter((t: unknown): t is string => typeof t === "string" && t !== "") : [];
  if (tauIds.length === 0) return { error: "remove-taus needs {comp, tauIds: [string, …]}" };
  return { comp: text(b.comp, defComp), tauIds };
};

const readAbsorb = (b: Raw<AbsorbBody>, defComp: string): (AbsorbBody & { comp: string }) | Refusal => {
  const sliverTauId = text(b.sliverTauId);
  const tauId = text(b.tauId);
  const edge = b.edge === "start" ? "start" : b.edge === "end" ? "end" : null;
  const toSrcTime = Number(b.toSrcTime);
  if (!sliverTauId || !tauId || !edge || !Number.isFinite(toSrcTime))
    return { error: "absorb needs {comp, sliverTauId, tauId, edge, toSrcTime}" };
  return { comp: text(b.comp, defComp), sliverTauId, tauId, edge, toSrcTime };
};

/** A redact/restore target: the voice name (`speaker`, alias `track`) and/or the track's
 *  mediaRef id (`ref`, alias `trackMediaRefId`), and the span. */
interface TrackSpan {
  speaker?: string;
  trackMediaRefId?: TrackRefId;
  s0: number;
  s1: number;
}
const readTrackSpan = (b: Raw<RedactBody> & Raw<RestoreBody>, op: "redact" | "restore"): TrackSpan | Refusal => {
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  const speaker = str(b.speaker) ?? str(b.track);
  const refId = str(b.ref) ?? str(b.trackMediaRefId);
  const trackMediaRefId = refId == null ? undefined : asTrackRefId(refId);
  if (Number.isNaN(s0) || Number.isNaN(s1) || (!speaker && !trackMediaRefId)) return { error: `${op} needs {speaker|ref, s0, s1}` };
  return { speaker, trackMediaRefId, s0, s1 };
};
/** /edit/redact. coord:"sequence" = sequence time (the source-panel drag); else track time. */
const readRedact = (b: Raw<RedactBody>): (TrackSpan & { seqCoord: boolean }) | Refusal => {
  const t = readTrackSpan(b, "redact");
  return refused(t) ? t : { ...t, seqCoord: b.coord === "sequence" };
};
/** /edit/restore — always sequence time. */
const readRestore = (b: Raw<RestoreBody>): TrackSpan | Refusal => readTrackSpan(b, "restore");

const readRemovePool = (
  b: Raw<RemovePoolBody>,
  defComp: string,
): { comp: string; pool: FillerPool; conf?: "high" | "rescued" | "low" } | Refusal => {
  const pool = text(b.pool);
  if (pool !== "auto" && pool !== "seam-safe" && pool !== "word-safe" && pool !== "near-word" && pool !== "default")
    return { error: `remove-pool needs {pool: default|auto|seam-safe|word-safe|near-word}, got "${pool}"` };
  // conf restricts the batch to one confidence band — the UI sends it when a
  // conf chip is active, so the cut matches the rows on screen exactly.
  // "low" is the supervised opt-in: the owner reviewed the low band and
  // Ignored the keepers; without it low-conf hits never batch-cut.
  const conf = b.conf === "high" || b.conf === "rescued" || b.conf === "low" ? b.conf : undefined;
  return { comp: text(b.comp, defComp), pool, conf };
};

const readSpread = (b: Raw<SpreadBody>): { first: string; second: string; s0: SeqT; s1: SeqT; overlap?: number; gap?: number } | Refusal => {
  const first = text(b.first);
  const second = text(b.second);
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  if (!first || !second || Number.isNaN(s0) || Number.isNaN(s1))
    return { error: "spread needs {first, second, s0, s1} (sequence-clock span)" };
  // Optional: the graze (tight-seam) resolve button sends the true collision
  // magnitude so a WIDE span doesn't inflate d past the priced minor value, and
  // the pad-to-target gap so the applied gap lands where priced. Crosstalk omits
  // both → computeSpreadEdits defaults overlap to s1−s0 and gap to TURN_GAP.
  const overlap = b.overlap == null ? undefined : Number(b.overlap);
  const gap = b.gap == null ? undefined : Number(b.gap);
  return {
    first,
    second,
    s0: asSeq(s0), // the /edit/spread contract: a sequence-time span
    s1: asSeq(s1),
    ...(overlap != null && !Number.isNaN(overlap) ? { overlap } : {}),
    ...(gap != null && !Number.isNaN(gap) ? { gap } : {}),
  };
};

type RangeReq =
  | { kind: "comp"; comp: string; t0: CompT; t1: CompT }
  | { kind: "track"; speaker?: string; trackMediaRefId?: TrackRefId; s0: SeqT; s1: SeqT };
/** /edit/delete-range: a speaker or ref makes it the track form, else the comp form. */
const readDeleteRange = (b: Raw<DeleteRangeCompBody> & Raw<DeleteRangeTrackBody>, defComp: string): RangeReq | Refusal => {
  const speaker = str(b.speaker);
  const ref = str(b.ref);
  if (speaker || ref) {
    const s0 = Number(b.s0);
    const s1 = Number(b.s1);
    if (Number.isNaN(s0) || Number.isNaN(s1) || !(s1 > s0))
      return { error: "delete-range (track) needs {speaker|ref, s0, s1} (sequence time)" };
    return { kind: "track", speaker, trackMediaRefId: ref == null ? undefined : asTrackRefId(ref), s0: asSeq(s0), s1: asSeq(s1) }; // a lane selection: sequence time
  }
  const t0 = Number(b.t0);
  const t1 = Number(b.t1);
  if (Number.isNaN(t0) || Number.isNaN(t1) || !(t1 > t0))
    return { error: "delete-range (comp) needs {comp, t0, t1} (composition time)" };
  return { kind: "comp", comp: text(b.comp, defComp), t0: asComp(t0), t1: asComp(t1) }; // a fold selection: composition time
};

const readRevert = (b: Raw<RevertBody>): { id: string } | Refusal => {
  const id = str(b.id) ?? "";
  return id ? { id } : { error: "revert needs {id} (an action-log entry id)" };
};

const readTrimSilence = (b: Raw<TrimSilenceBody>, defComp: string): TrimSilenceBody & { comp: string } => ({
  comp: text(b.comp, defComp),
  s0: num(b.s0),
  s1: num(b.s1),
  run: numPair(b.run),
});

/** /ignore, /unignore. `rule` must be a lint rule (a review mark's `mark-<set>` is refused). */
const readIgnore = (b: Raw<IgnoreBody>): { rule: RuleName; s0: number; s1: number; speaker?: string; run?: [number, number]; text?: string; comp?: string } | Refusal => {
  const rule = isRuleName(b.rule) ? b.rule : undefined;
  const s0 = Number(b.s0);
  const s1 = Number(b.s1);
  if (!rule || Number.isNaN(s0) || Number.isNaN(s1)) return { error: "ignore needs {rule, s0, s1}" };
  // Stable word-run span (tau-filler) — the drift-proof veto identity, in the
  // same raw label frame as s0/s1. Recorded so a later two-signal seam upgrade
  // can't slip the veto (see lib/fst/finding-id.ts).
  return { rule, s0, s1, speaker: str(b.speaker), run: numPair(b.run), text: str(b.text), comp: str(b.comp) };
};

const readMarkFeedback = (b: Raw<MarkFeedbackBody>): MarkFeedbackBody => ({
  set: text(b.set),
  id: text(b.id),
  choices: Array.isArray(b.choices) ? b.choices.filter((c): c is string => typeof c === "string") : undefined,
  verdict: str(b.verdict),
  note: str(b.note),
});

const readMarkClear = (b: Raw<MarkClearBody>): MarkClearBody => ({ set: text(b.set) });

const readInject = (b: Raw<InjectBody>): InjectBody => ({
  rejectPersists: num(b.rejectPersists),
  failPersists: num(b.failPersists),
  persistDelayMs: num(b.persistDelayMs),
  moveHead: b.moveHead === true,
});

/** Advance the IN-MEMORY head to `target`. This is the moment the UI's view of the
 *  project changes — /doc, /peaks, /lint all read L.rawDoc/L.project. Durability
 *  (the Descript POST) happens later on the persist chain; see queuePersist. */
function advanceHead(L: Loaded, target: DescriptDocument): void {
  L.seq++; // monotonic head identifier for the sync plane (see Loaded.seq)
  projectSeqHighWater.set(L.projectId, L.seq); // so a later reload/load seeds past it, never rewinds
  L.headHash = null; // invalidate the cached head hash — recomputed lazily by headHash()
  L.replies.clear(); // bodies built from the old head (their keys would miss anyway): don't keep it alive
  L.rawDoc = target;
  L.project = resolveProject(target, L.scope ? { scope: L.scope } : undefined); // within the open twin (Loaded.twins)
}

/** Persist one applied revision: diff `target` against the BACKEND base and POST the
 *  delta. Runs on the serialized persist chain, strictly in apply order, so each diff's
 *  base is exactly what the backend holds. validateDocumentDeep runs warn-only (parity
 *  with the old --force save). */
async function persistDoc(L: Loaded, target: DescriptDocument, op: string): Promise<void> {
  const validation = validateDocumentDeep(target);
  if (validation.errors.length > 0) {
    console.warn(`   Validation warnings (--allow-write): ${validation.errors.length} skipped`);
  }
  const { newHeadRef, newServerIndex } = await backend.persist({
    projectId: L.projectId,
    originalDoc: L.backendBase, // what the backend holds (immutable — applies never mutate)
    editedDoc: target,
    headRef: L.headRef,
    serverIndex: L.serverIndex,
    // the edit's name goes into the project's own log, so a later `build` can tell an FST
    // spread (which a rebuild keeps) from an FST cut (which it would lose): lib/episode/stage.ts
    note: { ops: [`fst:${op}`] },
  });
  L.backendBase = target;
  L.headRef = newHeadRef;
  L.serverIndex = newServerIndex;
}

/** Apply one FST edit IN MEMORY via the structural-sharing fast path: immer copy-on-write
 *  over the real base, so the edited doc SHARES every unchanged subtree with L.rawDoc —
 *  letting persistDoc's jsondiffpatch.diff short-circuit the unchanged ~99% in O(1)
 *  (trim/cut diff: ~2.6s → ~0.1ms; redact is alignment-bound). The committed delta is
 *  identical to the old clone path (proven byte-identical over 500 fuzz edits).
 *
 *  L.rawDoc is the undo snapshot directly — the share path never mutates it, and
 *  advanceHead REASSIGNS L.rawDoc, so the prior object stays a pristine, immutable
 *  pre-edit doc. Because edited.doc was produced FROM it via immer, the two share
 *  unchanged subtrees, so undo diffs stay fast too. */
function applyFstEdit(L: Loaded, e: FstEdit): Edit[] {
  const preDoc = L.rawDoc; // immutable pre-edit snapshot for undo (no clone needed)
  // Resolve REUSE (resolve-elimination, 2026-07-18): advanceHead already resolved this head
  // into L.project (its .doc IS L.rawDoc — the immer base for structural sharing), and a
  // fresh resolve over the already-clamped base is a no-op re-clamp (~185ms on a real episode).
  // Reuse it when the identity invariant holds; otherwise fall back to a fresh resolve.
  // Mirrors the client's applyLocalEdit reuse; the reuse-equivalence fuzz suite is the gate.
  const working = L.project && L.project.doc === L.rawDoc ? L.project : resolveProject(L.rawDoc, L.scope ? { scope: L.scope } : undefined);
  const edits = buildFstEdits(working, e);
  const edited = applyEdits(working, edits, { share: true });
  const stack = undoStacks.get(L.projectId) ?? [];
  stack.push(preDoc);
  undoStacks.set(L.projectId, stack);
  advanceHead(L, edited.doc);
  return edits; // the exact applied batch — the action log derives its lane capture from it
}

/** Apply a pre-computed Edit[] batch (remove-pool, spread) as ONE undo unit — same
 *  share fast path and snapshot discipline as applyFstEdit, minus the FstEdit
 *  translation (the batch already IS store edits). */
function applyBatchEdits(L: Loaded, edits: Edit[]): void {
  const preDoc = L.rawDoc; // immutable pre-batch snapshot — one undo entry for the whole batch
  const working = L.project && L.project.doc === L.rawDoc ? L.project : resolveProject(L.rawDoc, L.scope ? { scope: L.scope } : undefined); // reuse (see applyFstEdit)
  const edited = applyEdits(working, edits, { share: true });
  const stack = undoStacks.get(L.projectId) ?? [];
  stack.push(preDoc);
  undoStacks.set(L.projectId, stack);
  advanceHead(L, edited.doc);
}

/** Revert the most recent edit IN MEMORY by re-advancing to the pre-edit doc. False if
 *  nothing to undo.
 *
 *  Reached only when the action log has NO undoable row — i.e. a write predating slice 0,
 *  which carries no `applied` bands to derive an inverse from. Every logged write reverses
 *  through computeRevert instead, and the redo direction has no snapshot path at all: it is
 *  always "reverse the newest live undo row". */
function applyUndo(L: Loaded): boolean {
  const stack = undoStacks.get(L.projectId);
  if (!stack || stack.length === 0) return false;
  const prevDoc = stack.pop()!;
  advanceHead(L, prevDoc);
  return true;
}

/** Rebuild the per-track source model (taus) from the now-current L.project, reusing the
 *  stable PCM paths. The taus changed with the edit; /peaks + /blendpeaks read these, so
 *  without this the waveform keeps drawing the pre-edit audio (a redact never appears to
 *  empty). Mirrors the main-sequence construction in loadProject. Standalone (narration)
 *  refs are dropped here and re-sourced lazily by ensureCompSourced on next access. */
function rebuildSources(L: Loaded): void {
  const pcmFor = (tr: ResolvedProject["tracks"][number]) => L.trackPcmById.get(tr.mediaRef.id) ?? null;
  L.trackSources = L.project.tracks
    .map((tr) => { const p = pcmFor(tr); return p ? { path: p, taus: requireTrackTaus(tr, "rebuildSources") } : null; })
    .filter((ts): ts is TrackSource => ts !== null);
  const refSources = new Map<string, TrackSource[]>();
  for (const seq of L.project.sequences) {
    const tks: TrackSource[] = [];
    const nms: string[] = [];
    for (const tr of seq.tracks) {
      const p = pcmFor(tr);
      if (p) {
        tks.push({ path: p, taus: requireTrackTaus(tr, "rebuildSources refSources") });
        nms.push(tr.scene.name ?? tr.mediaRef.name ?? `track${L.project.tracks.indexOf(tr)}`);
      }
    }
    if (tks.length) refSources.set(seq.mediaRef.id, tks);
    // over twins a re-scope can bring in a sequence the load never sourced: name its lanes
    if (tks.length && L.twins) L.refNames.set(seq.mediaRef.id, nms);
  }
  // Over twins, keep the other twin's lanes as they were: an edit here never touches its
  // track scenes, and a second tab still open on it draws from them.
  if (L.twins) {
    const combined = new Set(docSequences(L.rawDoc).map((d) => d.refId));
    for (const [id, tks] of L.refSources) if (combined.has(id) && !refSources.has(id)) refSources.set(id, tks);
  }
  L.refSources = refSources;
}

/** Over sequence twins, work within the sequence composition `comp` plays: re-resolve the
 *  project in that scope, rebuild the track audio from it and drop everything derived from the
 *  old one (lints, energy, revert plans). A no-op without twins, without a name, or when the
 *  scope doesn't change. `comp` is matched as pickComp does, against every composition. */
function scopeTo(L: Loaded, comp: string | undefined): void {
  if (!L.twins || !comp) return;
  const q = comp.toLowerCase();
  const name = L.compNames.find((n) => n === comp) ?? L.compNames.find((n) => n.toLowerCase().includes(q));
  if (!name || name === L.scopeComp) return;
  const { scope, problem } = compositionScope(L.rawDoc, name);
  L.scopeComp = name;
  L.scopeProblem = problem ?? null;
  if (JSON.stringify(scope) === JSON.stringify(L.scope)) return;
  L.scope = scope;
  L.scopeGen++;
  L.project = resolveProject(L.rawDoc, scope ? { scope } : undefined);
  L.defaultComp = pickComp(L.project, name) ?? L.defaultComp;
  L.energy = null;
  L.energyInflight = null;
  L.lintInflight = null;
  L.revertCache = { seq: -1, plans: new Map() };
  invalidateDerived(L);
  // The return gate's verdict belongs to the sequence it compared. The other twin may sit on an
  // older roll-up rule, or be the one the app re-rolled: decide again for the one now open. A
  // reset is only named here, never applied on a change of composition (load and reload do it).
  if (L.gateLog !== undefined) {
    const { verdict: v } = returnGateOn(L.project, L.gateLog, { full: process.argv.includes("--full") });
    L.returnGate = v.action === "stop" || v.action === "alarm" ? { action: v.action, message: v.message } : null;
    L.gateNotice = v.action === "notice" || v.action === "reset" ? { id: "return-gate", message: v.action === "reset" ? `${v.message} Not done on a change of composition: reload the project to apply it.` : v.message } : null;
  }
  console.log(`   twins: working in the sequence "${name}" plays${problem ? ` (⚠ ${problem})` : ""}`);
}

/** The action log as the open scope sees it: over twins, the rows recorded in another twin are
 *  not this one's to list, undo or revert. Rows with no `sequence` (no twins when written) stay. */
function scopedLog(L: Loaded, log: ActionEntry[]): ActionEntry[] {
  const within = L.scope?.sequenceRefIds;
  if (!L.twins || !within) return log;
  return log.filter((e) => !e.sequence || e.sequence.some((id) => within.includes(id)));
}

/** After an apply/undo/redo advanced the head: DROP the derived view state so every
 *  read recomputes against the new doc. The track WORDS must refresh — a redacted word
 *  leaves the alignment, which is exactly what makes its mute row clear on
 *  re-lint. The source RMS energy is unchanged by an edit (disk-cached), so the
 *  recompute is fast. The relint itself runs in the edit chain's tail (or on the next
 *  /lint, whichever comes first — ensureLint single-flights them). */
function invalidateDerived(L: Loaded): void {
  L.trackEnergy = null; // force refresh (words re-derived from the edited doc)
  L.lintIssues = null;
  rebuildSources(L); // taus changed — refresh the source model /peaks reads (else stale waveform)
}

// Single-flight the /app.js in-memory rebuild: concurrent requests (two tabs, a fast
// double-reload, /app.js.map racing /app.js) coalesce onto one build instead of each
// kicking off its own. Cleared on settle so the next request still rebuilds — per-request
// hot edits preserved, minus the concurrent-write tear.
/** One in-flight build per bundle, so overlapping requests share a compile. */
const inflightBuilds = new Map<BundleName, Promise<{ js: Buffer; map: Buffer }>>();

/** The bundle routes: the editor's app.js and the chain view's chain.js. */
const CLIENT_BUNDLE_ROUTES = new Set(
  Object.values(ENTRIES).flatMap((e) => [`/${e.out}`, `/${e.out}.map`]),
);
function buildClientBundleCoalesced(
  name: BundleName = "app",
): Promise<{ js: Buffer; map: Buffer }> {
  let inflight = inflightBuilds.get(name);
  if (!inflight) {
    inflight = buildClientBundle(name).finally(() => {
      inflightBuilds.delete(name);
    });
    inflightBuilds.set(name, inflight);
  }
  return inflight;
}

// ── Boot resilience: the port must never be silently unbound ─────────────────
// A supervised server runs arg-less and boots from .fst-session/last.json. When that
// remembered project is gone (deleted in the Descript app), the load threw and
// main() exited — but the `tsx watch` SUPERVISOR survives its child, so the service manager
// saw a live pid + exit 0 and reported healthy while the port was unbound. The
// viewer was silently dead for ~4d19h that way (2026-07-28).
//
// So the initial load is no longer allowed to be fatal. bootLoad tries the
// remembered project, then the arg project, then any OTHER project in the
// picker list; the first that loads wins and the caller proceeds exactly as
// before. Only if NOTHING loads (expired JWT, offline) does it bind the port
// with a small diagnostic server that states the reason and keeps retrying —
// so "port bound" means "server alive" in every case, and a recovery (reopening
// the Descript app) is picked up on its own without a restart.
//
// Deliberately additive: the happy path runs the same calls in the same order
// and returns on the first try, and `cur` stays a non-null Loaded, so none of
// the ~90 downstream references or request handlers change.
const DEGRADED_RETRY_MS = 15_000;

/** Serve a diagnostic page on `port` until `attempt` succeeds; resolves with the load. */
/**
 * Is the Descript app running right now?
 *
 * Worth surfacing on the degraded page because it is almost always the whole
 * answer, and it is the one thing the reader cannot check from the page. The
 * session JWT lives ~3 minutes and Descript's cookie is its ONLY refresh source,
 * so a closed Descript puts fst here within ~3 minutes, every time.
 *
 * `pgrep -x` matches the executable name exactly — a plain `pgrep -f Descript`
 * also matches Chrome helper processes whose command lines mention it, which
 * reads as "running" when it is not.
 */
function descriptAppRunning(): boolean {
  try {
    execSync("pgrep -x Descript", { stdio: "ignore" });
    return true;
  } catch {
    return false; // non-zero exit = no match (or no pgrep, in which case: don't claim)
  }
}

async function serveDegradedUntilLoaded(port: number, reason: string, attempt: () => Promise<Loaded>): Promise<Loaded> {
  let latest = reason;
  const server = http.createServer((req, res) => {
    // Only the shell is HTML; every other route is an honest 503 so a still-open
    // viewer tab's polls fail loudly rather than parsing a diagnostic page as state.
    if ((req.url ?? "/").split("?")[0] !== "/") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "fst-serve: no project loaded", reason: latest }));
      return;
    }
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><meta charset="utf-8"><title>FST — no project loaded</title>` +
        `<meta http-equiv="refresh" content="10">` +
        `<style>body{font:14px/1.6 ui-monospace,monospace;max-width:46rem;margin:4rem auto;padding:0 1.5rem}` +
        `h1{font-size:1.1rem}code{background:#8883;padding:.1rem .3rem;border-radius:3px}</style>` +
        `<h1>FST is running, but no project could be loaded.</h1>` +
        `<p><b>Reason:</b> <code>${latest.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</code></p>` +
        `<p>Retrying every ${DEGRADED_RETRY_MS / 1000}s. This page refreshes itself; it will start serving the ` +
        `viewer as soon as a project loads — <b>no restart needed</b>.</p>` +
        (descriptAppRunning()
          ? `<p><b>Descript app: running.</b> So the session cookie is being refreshed. If you only just ` +
            `opened it, give it one ${DEGRADED_RETRY_MS / 1000}s retry — the token is picked up on the next ` +
            `tick, not on this page's refresh. If it persists past that, the cause is something else: most ` +
            `likely the remembered project in <code>.fst-session/last.json</code> no longer exists (the ` +
            `reason above will say so).</p>`
          : `<p><b>Descript app: NOT running — that is almost certainly the cause.</b> The session JWT lives ` +
            `~3 minutes and Descript's cookie is its only refresh source, so fst lands here within ~3 minutes ` +
            `of the app closing. Open Descript; this recovers on its own within ${DEGRADED_RETRY_MS / 1000}s.</p>`),
    );
  });
  // A kickstart/Ctrl-C while degraded must still exit promptly. There is no edit
  // state to drain here (nothing ever loaded), so a plain exit is the whole job;
  // main() installs the real draining handlers once a project is in hand.
  const bail = (): void => process.exit(0);
  process.on("SIGINT", bail);
  process.on("SIGTERM", bail);
  await new Promise<void>((r) => server.listen(port, LISTEN_HOST, r));
  console.error(`   ⚠ no project loaded (${latest}) — serving a diagnostic page on :${port} and retrying`);
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, DEGRADED_RETRY_MS));
      try {
        const loaded = await attempt();
        // Hand the port back cleanly before main() binds it for real, or the
        // listen() below would be the very EADDRINUSE this function exists to avoid.
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
        console.log(`   recovered — loaded "${loaded.name}" (${loaded.projectId})`);
        return loaded;
      } catch (e) {
        latest = (e as Error).message;
        console.error(`   still down: ${latest}`);
      }
    }
  } finally {
    process.off("SIGINT", bail);
    process.off("SIGTERM", bail);
  }
}

/**
 * Load the project to serve, tolerating a dead/unloadable one. Never throws:
 * falls back through the picker list and, in the worst case, blocks on a
 * degraded server (port bound) until something loads.
 */
async function bootLoad(o: {
  port: number;
  argProjectId: string;
  compArg?: string;
  initialSources: string[];
  last: LastState;
}): Promise<Loaded> {
  // The candidate order preserves the previous behaviour exactly: remembered
  // project first (the launchd arg is a static seed, not a fresh choice), then
  // the arg. Everything after that is new fallback that only runs on failure.
  // argProjectId is "" when there was no arg, no memory, or the id was unparseable
  // / unauthenticatable — those candidates are simply dropped and the picker-list
  // fallback below carries the boot.
  const primary: { id: string; comp?: string; sources: string[]; why: string }[] = [];
  const { last, argProjectId } = o;
  if (last.projectId && last.projectId !== argProjectId) {
    primary.push({ id: last.projectId, comp: last.comps?.[last.projectId], sources: [], why: "remembered" });
    primary.push({ id: argProjectId, comp: o.compArg, sources: o.initialSources, why: "arg fallback" });
  } else {
    primary.push({
      id: argProjectId,
      comp: last.comps?.[argProjectId] ?? o.compArg,
      sources: o.initialSources,
      why: "arg",
    });
  }

  const attempt = async (): Promise<Loaded> => {
    const tried = new Set<string>();
    let firstErr: Error | null = null;
    for (const c of primary) {
      if (!c.id || tried.has(c.id)) continue;
      tried.add(c.id);
      try {
        if (c.why !== "arg") console.log(`   resuming ${c.why} project ${c.id}`);
        return await loadProject(c.id, c.comp, c.sources);
      } catch (e) {
        firstErr ??= e as Error;
        console.log(`   ${c.why} project ${c.id} failed to load (${(e as Error).message})`);
      }
    }
    // Both intended projects are gone. Rather than die, serve SOMETHING real —
    // any loadable project puts the full viewer (and its picker) on screen, which
    // is the one UI that lets the user pick a live project and move on.
    const others = await backend.list(30);
    for (const p of others) {
      if (tried.has(p.id)) continue;
      try {
        const loaded = await loadProject(p.id, undefined, []);
        console.log(`   fell back to most-recent project "${p.name || p.id}" — use the picker to switch`);
        return loaded;
      } catch {
        /* try the next one */
      }
    }
    throw firstErr ?? new Error("no loadable project found");
  };

  try {
    return await attempt();
  } catch (e) {
    return await serveDegradedUntilLoaded(o.port, (e as Error).message, attempt);
  }
}

async function main(): Promise<void> {
  const {
    comps: compArgs,
    sourceOverride,
    port,
    input: argInput,
    allowWrite,
    noOpen,
    noClientBuild,
    noResume: noResumeArg,
    labelsDir,
    offline,
    stateDir,
  } = parse(process.argv.slice(2));
  // State folders (ignores, resolve log, acks, session) under one dir. Offline always gets
  // one — a temp dir if none is given — so an offline run never touches the real state.
  LINT_CACHE_ON = !offline && !process.argv.includes("--no-lint-cache");
  if (stateDir) process.env.FST_STATE_DIR = path.resolve(stateDir);
  else if (offline) process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-state-"));
  if (process.env.FST_STATE_DIR) console.log(`   state dir: ${process.env.FST_STATE_DIR}`);
  if (offline) {
    // A fixture that ships trimmed audio must not share the live audio cache: energy is cached
    // by asset guid (<guid>.rms), so a mostly-silent fixture track would overwrite the real
    // track's energy for any project on the same asset. STUDIO_AUDIO_CACHE is read at import,
    // so it has to come from the environment (test/fst-offline-server.ts sets it).
    const shipsAudio = fs.existsSync(path.join(path.dirname(path.resolve(offline)), "audio"));
    if (shipsAudio && !process.env.STUDIO_AUDIO_CACHE) {
      console.error(
        "   --offline: this fixture ships its own audio, so it needs its own audio cache.\n" +
          "   Re-run with STUDIO_AUDIO_CACHE=~/.cache/studio/descript/audio-offline (any dir but the live cache).",
      );
      process.exit(2);
    }
    backend = new LocalBackend(path.resolve(offline), argInput ?? "offline-fixture");
    console.log(`   OFFLINE: serving ${offline} — no Descript calls; commits stay in memory`);
  }
  // Offline is always a throwaway run: never resume, never remember.
  const noResume = noResumeArg || !!offline;
  if (labelsDir) {
    LABELS_DIR = path.resolve(labelsDir);
    console.log(`   labels dir: ${LABELS_DIR}`);
  }
  // The project arg is optional: with none given, boot from the remembered last
  // project (.fst-session/last.json) — the launchd invocation runs arg-less and
  // simply reopens where you were. resolveProjectId(null) would drop into the
  // interactive terminal picker, which a launchd session has no TTY for.
  const input = argInput ?? readLast().projectId ?? null;
  if (!input) {
    // Not fatal any more: with no arg and no memory we still boot, on the most
    // recent project in the picker list (bootLoad's fallback). Exiting here left
    // launchd's supervisor alive with the port unbound — the silent-death shape.
    console.error("   no project given and none remembered in .fst-session/last.json — using the most recent project");
  }
  // Build the client bundle at boot so /app.js always matches the running checkout
  // (~12 ms). --no-client-build serves a prebuilt client/dist (CI). Client edits do
  // NOT restart the server (client/ is excluded from tsx-watch); the /app.js route
  // rebuilds per request so a reload picks up hot edits.
  if (!noClientBuild) {
    try {
      await buildClient();
    } catch (e) {
      console.error(`   client bundle build failed: ${(e as Error).message}`);
    }
  }
  if (sourceOverride.length > 0) console.log(`   (--source override applies to the initial project only)`);

  console.log(offline ? "1. Loading the offline fixture..." : "1. Authenticating + loading project (live)...");
  // Resolve WITHOUT letting it kill the boot. Two pre-listen() exits used to live
  // in here: resolveProjectId() process.exit(1)s on an unparseable id, and the
  // getDescriptJWT() inside it THROWS when the Descript session is gone — both
  // landed in main().catch → exit 1 → supervisor alive, port unbound. Parsing the
  // id ourselves first means resolveProjectId can no longer reach its exit path,
  // and the try/catch routes an auth failure into bootLoad's degraded server.
  let projectId = "";
  if (offline) {
    projectId = (backend as LocalBackend).projectId;
  } else if (input) {
    const parsed = parseProjectId(input);
    if (!parsed) {
      console.error(`   cannot parse a project id from "${input}" — falling back to the picker list`);
    } else {
      try {
        ({ projectId } = await resolveProjectId(parsed));
      } catch (e) {
        console.error(`   authentication failed (${(e as Error).message}) — will retry`);
        projectId = parsed;
      }
    }
  }
  // Apply any explicit --source override for the initial project (expandSourceFiles,
  // NOT resolveSourceAudio — never read or write the build's manifest). Switching
  // projects in the picker always downloads (no local override carried over).
  const initialSources = expandSourceFiles(sourceOverride.join(",") || undefined);
  if (initialSources.length > 0) await Promise.all(initialSources.map(decodeToCachedPcm));
  // Resume "where was I": prefer last.json's project + its remembered comp over the
  // CLI arg (which under launchd is a static seed, not a fresh choice). Skipped when
  // --no-resume or --source is given (an explicit --source binds to the arg project),
  // or when last.json points at the arg project anyway. Any resume failure falls back
  // to the arg — a deleted/renamed remembered project must not brick the boot.
  const last = noResume || initialSources.length > 0 ? {} : readLast();
  // Never fatal: falls back through the picker list and, worst case, binds the
  // port with a diagnostic page and retries. See bootLoad above.
  let cur: Loaded = await bootLoad({
    port,
    argProjectId: projectId,
    compArg: compArgs[0],
    initialSources,
    last,
  });
  // --no-resume means "this run is a throwaway": it must not READ the resume memory (above),
  // and equally must not WRITE it. A dev/test server booted on a pinned project id used to
  // overwrite last.json, so the NEXT boot of the real server resumed the TEST's project.
  const rememberLast = (patch: LastState): void => {
    if (!noResume) writeLast(patch);
  };
  rememberLast({ projectId: cur.projectId, comps: { [cur.projectId]: cname(cur.defaultComp) } });
  // ── Write pipeline: apply now, persist behind ──────────────────────────────
  // Each /edit|/undo|/redo APPLIES in memory on writeChain (serialized; each task
  // also runs the relint in its tail, so applies never interleave with a stale
  // rule pass) and queues the Descript POST on persistChain (serialized diffs,
  // each against the exact backend head). Three settle points:
  //   appliedFront — the latest write is visible in memory (UI refreshes here)
  //   writeChain   — its relint + resolved-diff finished (next write waits here)
  //   persistChain — it is durable in Descript (/edit-state?settled=1 waits here)
  let writeChain: Promise<unknown> = Promise.resolve();
  let appliedFront: Promise<unknown> = Promise.resolve();
  let persistChain: Promise<unknown> = Promise.resolve();
  // Writes accepted but not yet fully answered — held from the moment the route is entered
  // (before the body is even parsed, i.e. BEFORE writeChain is reassigned) until the
  // response has been written. The restart drain waits on this as well as on the chains;
  // without it a write could slip through the gap between the two and get its socket
  // destroyed by process.exit.
  let inflightWrites = 0;
  // Applied revisions POSTed to Descript but not yet acked. Each has already moved (or is
  // about to move) the server's head to a ref `headRef` does not carry yet, so the head poll
  // below must treat a mismatch as ours-in-flight rather than foreign.
  let pendingPersists = 0;

  // ── Descript-session health: edits are only worth applying if they can persist.
  // A heartbeat keeps the JWT fresh while the Descript app is open (its cookie is
  // the only refresh source). When the token runs out AND can't refresh, writes
  // FREEZE (503 + health on /edit-state) so the client disables the editing UI —
  // finding out before the edit beats an applied-then-reverted save failure.
  let health: Health = { ok: true };
  const checkHealth = (): void => {
    const wasOk = health.ok;
    health = backend.health();
    // Push the verdict to connected clients only when it FLIPS — replaces the client's
    // 30s /edit-state health poll. /edit-state's own `health` field is unchanged.
    if (health.ok !== wasOk) sseBroadcast("health", health);
  };
  // Heartbeat only while the viewer is in use — otherwise an idle server touches
  // disk+crypto every few minutes forever (cookie-DB decrypt) and never pages out.
  // Anything but the tab's background /edit-state poll counts as activity; the
  // first request after a long idle re-checks synchronously, so nothing is lost.
  const IDLE_AFTER_MS = 5 * 60_000;
  let lastActivity = Date.now();
  /** Last N activity-counting requests (path + when), for /status. */
  const recentActivity: ({ path: string; at: number } | null)[] = new Array(12).fill(null);
  let recentActivityIdx = 0;
  setInterval(() => {
    if (Date.now() - lastActivity < IDLE_AFTER_MS) checkHealth();
  }, 30_000).unref();
  // ── Head poll (plan criterion 4): FST must not silently show a document that differs
  // from Descript. `head-moved` already existed but only fired REACTIVELY, when a /load or
  // /reload happened to surface merge warnings — so a commit made in the Descript app while
  // FST sat idle went unnoticed until the next manual reload, and every edit made in between
  // was computed against a stale base. This is the proactive half.
  //
  // The decision is NOT inline: `shouldReportForeignHead` is pure and unit-tested, because
  // the failure that would kill the feature — firing on our OWN commits — cannot be
  // exercised from here without a live project. Reported once per divergence; the client
  // escalates to a blocking modal, and only a reload clears it.
  let headDivergenceReported = false;
  const HEAD_POLL_MS = 20_000;
  const pollHead = async (): Promise<void> => {
    if (Date.now() - lastActivity >= IDLE_AFTER_MS) return; // idle: nobody is looking
    if (!health.ok) return; // no usable token — the read would just fail
    let liveHeadRef: string | undefined;
    // Snapshot BEFORE the read: the answer describes the server as of the send, and a
    // background persist can land (advancing cur.headRef, pendingPersists → 0) while the
    // read is in the air. Comparing the stale answer against the advanced head fired the
    // foreign-commit modal on our own commits (see head-poll.ts).
    const knownHeadRefAtSend = cur.headRef;
    const pendingPersistsAtSend = pendingPersists;
    try {
      liveHeadRef = await backend.liveHead(cur.projectId);
    } catch {
      return; // transient read failure is not evidence of divergence
    }
    if (
      !shouldReportForeignHead({
        liveHeadRef,
        knownHeadRef: cur.headRef,
        knownHeadRefAtSend,
        pendingPersistsAtSend,
        inflightWrites,
        pendingPersists,
        alreadyReported: headDivergenceReported,
      })
    ) {
      return;
    }
    headDivergenceReported = true;
    console.warn(`   ⚠ project moved on the server (head ${liveHeadRef?.substring(0, 12)} != ours ${cur.headRef.substring(0, 12)}) — telling clients to reload`);
    sseBroadcast("head-moved", { seq: cur.seq, hash: headHash(cur), source: "external", changed: await whatChanged(cur) });
  };
  setInterval(() => void pollHead(), HEAD_POLL_MS).unref();

  // ── The return gate (lib/episode/return-gate.ts), on boot, /load and /reload: is the stored
  // sequence text still our roll-up, and if not, did the app re-roll it? An app re-roll is
  // reset here, through the same apply + persist + History path as any edit; anything else
  // blocks the editor (the client's modal lists where it differs) and refuses writes.
  const gateSkip = process.argv.includes("--no-return-gate");
  const gateFull = process.argv.includes("--full");
  const gateOnLoad = async (L: Loaded): Promise<void> => {
    L.returnGate = null;
    L.gateNotice = null;
    if (gateSkip) return;
    let raw;
    const tGate0 = Date.now();
    try {
      raw = await backend.commitLog(L.projectId);
    } catch (e) {
      console.warn(`   (return gate: the commit log could not be read: ${(e as Error).message})`);
      raw = undefined;
    }
    if (raw === null) return; // offline: no log, no gate
    const log = raw ? returnLogState(raw.commits, { partial: raw.partial }) : "unreadable";
    L.gateLog = log;
    const tGate1 = Date.now();
    const { verdict: v, reset } = returnGateOn(L.project, log, { full: gateFull });
    console.log(`   ⏱ return gate: commit log ${tGate1 - tGate0}ms · compare ${Date.now() - tGate1}ms`);
    if (v.action === "proceed") return;
    console.log(`   ${v.message.split("\n").join("\n   ")}`);
    if (v.action === "stop" || v.action === "alarm") {
      L.returnGate = { action: v.action, message: v.message };
      return;
    }
    if (v.action === "notice" || !reset || reset.steps.length === 0) {
      L.gateNotice = { id: "return-gate", message: v.message };
      return;
    }
    if (!allowWrite) {
      L.gateNotice = { id: "return-gate", message: `${v.message} Not done: this server is read-only (--allow-write does it on load).` };
      return;
    }
    for (const st of reset.steps) applyBatchEdits(L, st.edits);
    invalidateDerived(L);
    queuePersist(L, L.rawDoc, "return-gate");
    const rows = returnGateRows(reset.steps);
    try {
      addResolved(L.projectId, rows);
      trackPendingActions(L.seq, rows.map((r) => r.id!));
    } catch (err) {
      console.error(`[record-failed] return-gate: the reset is applied but NO History row was written —`, err);
    }
    printChainAfterReset(L.projectId, L.rawDoc);
    L.gateNotice = { id: "return-gate", message: v.message };
  };
  // What the foreign commits changed, for the "changed in Descript" notice; undefined offline.
  const whatChanged = async (L: Loaded): Promise<ForeignChange | undefined> => {
    try {
      const raw = await backend.commitLog(L.projectId);
      return raw ? foreignChange(raw.commits, L.serverIndex) : undefined;
    } catch {
      return "unknown";
    }
  };
  // SSE keep-alive: a comment ping every 15s survives proxy idle windows (common 30–60s).
  // The 30s health event doubles as liveness, but this is the guaranteed keep-alive.
  // .unref() so it never holds the process open (mirrors the health interval above).
  setInterval(() => {
    for (const c of [...sseClients]) {
      try {
        c.write(": ping\n\n");
      } catch {
        sseClients.delete(c);
      }
    }
  }, 15_000).unref();
  // Outcome of the most recent background write, surfaced via /edit-state so the client can
  // report a failure that happened after the (immediate) POST response.
  let lastWrite: LastWrite | null = null;

  // ── Action-log durability tracking (slice 0). Entries are recorded in the write
  // tail (fast, before the background persist lands); if that persist FAILS the whole
  // in-memory lineage is reverted, so the entries recorded for it must not survive —
  // "persist-failed writes appear nowhere". Track ids per applied seq until the seq's
  // persist acks; on failure remove every still-pending id from the log.
  const pendingActionIds = new Map<number, string[]>();
  let persistedSeqHighWater = 0;
  const trackPendingActions = (seq: number, ids: string[]): void => {
    if (ids.length === 0 || seq <= persistedSeqHighWater) return; // already durable
    pendingActionIds.set(seq, [...(pendingActionIds.get(seq) ?? []), ...ids]);
  };

  /** Queue one applied revision for background persistence. Ordered; a failure
   *  reverts the in-memory head to the last durable doc and abandons the queued
   *  lineage (running later persists would resurrect the reverted edits). */
  const queuePersist = (L: Loaded, target: DescriptDocument, op: string): void => {
    const gen = L.persistGen;
    const queuedSeq = L.seq; // the revision this persist makes durable (the head may move on before it lands)
    pendingPersists++; // the head poll must not read our own not-yet-landed commit as foreign
    persistChain = persistChain.then(async () => {
      if (L.persistGen !== gen) {
        pendingPersists--;
        return; // lineage abandoned by an earlier failure
      }
      try {
        const t0 = Date.now();
        await persistDoc(L, target, op);
        console.log(`   ⏱ ${op}: persist ${Date.now() - t0}ms (background)`);
        // This revision (and everything before it) is durable — its action-log
        // entries are permanent now; stop tracking them.
        persistedSeqHighWater = Math.max(persistedSeqHighWater, queuedSeq);
        for (const k of [...pendingActionIds.keys()]) if (k <= queuedSeq) pendingActionIds.delete(k);
        // Durable ack for the queued revision (09 §2 settled). Replaces the client's
        // /edit-state?settled=1 poll for the success case.
        sseBroadcast("settled", { seq: queuedSeq, ok: true });
      } catch (err) {
        console.error(`[persist] ${op}:`, err);
        L.persistGen++;
        // Revert to the last state the backend actually holds. The undo stack
        // references the abandoned lineage — clear it rather than lie.
        advanceHead(L, L.backendBase);
        invalidateDerived(L);
        undoStacks.set(L.projectId, []);
        // The abandoned lineage's action-log entries record writes that no longer
        // exist — remove them ("persist-failed writes appear nowhere", slice 0).
        const failedIds = [...pendingActionIds.values()].flat();
        pendingActionIds.clear();
        if (failedIds.length > 0) removeActions(L.projectId, failedIds);
        lastWrite = {
          ok: false,
          op,
          error: `save to Descript failed (${String((err as Error).message)}) — timeline reverted to the last saved state`,
        };
        // Replaces today's /edit-state?settled=1 → last.ok=false side channel. The revert
        // above already bumped L.seq (advanceHead) to the reverted head → revertedToSeq.
        sseBroadcast("persist-failed", {
          seq: queuedSeq,
          revertedToSeq: L.seq,
          hash: headHash(L),
          error: lastWrite.error,
          // removeActions above just deleted the abandoned lineage's rows, so what ⌘Z can
          // reach moved — re-derive rather than let the client assume 0/0.
          avail: editAvail(L),
        });
        // A stale base is not just a failed save — it is PROOF the project moved under us, the
        // same fact the head poll hunts for on a timer. Before this, the refusal surfaced as an
        // error line at the top of the page and nothing else: the server stayed on the stale
        // head, so the retry, and every retry after it, failed identically. Worse, if the poll
        // had already reported (its flag latches for the life of the process and only /load and
        // /reload clear it — a browser reload does not), no modal ever came, leaving the session
        // with no in-app exit at all. Raise the same alarm here, where we have certainty.
        if (isStaleBaseError(err)) {
          headDivergenceReported = true; // the poll would otherwise re-fire this same divergence
          console.warn(`   ⚠ stale base on persist — project moved in Descript; telling clients to reload`);
          void whatChanged(L).then((changed) => sseBroadcast("head-moved", { seq: L.seq, hash: headHash(L), source: "external", changed }));
        }
      } finally {
        pendingPersists--;
      }
    });
  };
  // the boot load's gate runs here, once the persist path it may use exists
  await gateOnLoad(cur);

  console.log("2. Listing recent projects for the picker...");
  let projectList: { id: string; name: string }[] = [];

  // Re-fetch the 30 most-recent projects and keep the currently-served one pinned at the
  // top even if it's fallen out of that window. The picker is rendered inline in the `/`
  // page shell. The shell does NOT wait for this: it renders with the list it has and starts
  // a refresh behind it (stale-while-revalidate), so a project created since boot shows up
  // on the next page load. Waiting cost every new tab a Descript round trip before its first
  // byte (0.3-0.7 s measured, 21 s once when the list call stalled). Best-effort: a transient
  // list failure keeps the prior list rather than blanking the picker. Throttled and
  // single-flighted so rapid reloads don't each hit the API.
  let lastProjectListFetch = 0;
  let projectListInflight: Promise<void> | null = null;
  const pinCurrentProject = () => {
    if (!projectList.some((p) => p.id === cur.projectId)) projectList.unshift({ id: cur.projectId, name: cur.name });
  };
  const refreshProjectList = (force = false): Promise<void> => {
    if (projectListInflight) return projectListInflight;
    if (!force && Date.now() - lastProjectListFetch < 3000) return Promise.resolve();
    projectListInflight = (async () => {
      try {
        const fresh = await backend.list(30);
        if (fresh.length > 0) projectList = fresh;
        lastProjectListFetch = Date.now();
      } catch {
        /* keep the existing list on a transient list failure */
      }
      pinCurrentProject();
    })().finally(() => { projectListInflight = null; });
    return projectListInflight;
  };
  await refreshProjectList(true);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);
    // /edit-state is the tab's background poll and /status is monitoring
    // (scripts, supervisors) — neither means a human is using the app, and
    // counting /status would let a status poller hold off the idle auto-restart.
    if (url.pathname !== "/edit-state" && url.pathname !== "/status") {
      if (Date.now() - lastActivity > IDLE_AFTER_MS) checkHealth(); // waking from idle — the cached verdict is stale
      lastActivity = Date.now();
      // Ring buffer of what counted, surfaced in /status. Exists because "the idle
      // restart never fires" is otherwise undebuggable: the bump above is path-blind,
      // and phantom pollers (a forgotten tab, a probe) are invisible without it.
      recentActivity[recentActivityIdx++ % recentActivity.length] = { path: url.pathname, at: Date.now() };
    }
    const send = (ct: string, body: string | Buffer) => {
      // gzip is a transport content-coding: gated on the client advertising it, so a
      // client that doesn't (a raw curl) gets byte-identical bytes to before. Restricted
      // to JSON/HTML above 1KB — audio/wav (/audio, /audition) and small bodies stay raw.
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const acceptsGzip = /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
      // octet-stream is here for /spectro: its cells are ~50% floor bytes on real
      // tape (mutes, empty high bands), so they gzip hard. audio/wav stays out.
      const compressible = ct.startsWith("application/json") || ct.startsWith("text/html")
        || ct.startsWith("application/octet-stream");
      if (acceptsGzip && compressible && buf.length > 1024) {
        const gz = zlib.gzipSync(buf);
        res.writeHead(200, { "Content-Type": ct, "Content-Encoding": "gzip" });
        res.end(gz);
      } else {
        res.writeHead(200, { "Content-Type": ct });
        res.end(buf);
      }
    };
    /** A memoised JSON reply (lib/fst/reply-cache.ts): the same bytes `send` would write for
     *  `body.json`, its gzip made once and kept with it. */
    const acceptsGzip = (): boolean => /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
    const sendBody = (body: Body): void => {
      if (acceptsGzip() && Buffer.byteLength(body.json) > 1024) {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
        res.end(gzipOf(body));
      } else send("application/json", body.json);
    };
    // A route's JSON reply, built against its contract (lib/fst/routes.ts).
    const sendJson = <P extends RoutePath>(_path: P, payload: RouteResponse<P>): void =>
      send("application/json", JSON.stringify(payload));
    // A refused request's JSON body.
    const sendError = (status: number, body: ApiErrorBody): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // A query parameter by its contract name.
    const query = <P extends RoutePath | "/spectro" | "/audio" | "/audition" | "/marks">(_path: P, key: keyof RouteQuery<P> & string): string | null =>
      url.searchParams.get(key);
    void (async () => {
      try {
        // /chain/<episode> — the stacked per-stage audio view. Owns its own
        // routes and shares no state with the editor, so it gets first refusal
        // and falls through when the path isn't its own.
        // no-store: the page embeds its own client, so a cached copy silently
        // pins the UI to an older script while the server serves new routes —
        // which reads exactly like "the buttons don't work".
        if (url.pathname.startsWith("/chain/")) res.setHeader("Cache-Control", "no-store");
        // Path prefix we're proxied under, per-request. A reverse proxy that serves the app
        // under a prefix sets it (X-Forwarded-Prefix: /audio-editor); direct hits on
        // http://localhost:<port> send no such header and mount stays "".
        const mount = String(req.headers["x-forwarded-prefix"] ?? "").replace(/\/+$/, "");
        if (await handleChain(url, send, (pid) => (pid === cur.projectId ? cur.rawDoc : null), mount)) {
          return;
        } else if (url.pathname === "/") {
          // The page shell (chrome + boot object) for the esbuild bundle client. The picker
          // list refreshes behind the reply (see refreshProjectList), never in front of it.
          void refreshProjectList();
          pinCurrentProject();
          send(
            "text/html",
            renderFstHtml({
              project: cur.name,
              projectId: cur.projectId,
              projects: projectList,
              comps: cur.compNames,
              srcNames: cur.srcNames,
              defaultComp: cname(cur.defaultComp),
              allowWrite,
              warnings: cur.warnings,
              notices: bannerNotices(cur),
              returnGate: cur.returnGate ?? null,
              mount,
            }),
          );
        } else if (CLIENT_BUNDLE_ROUTES.has(url.pathname)) {
          // The extracted client bundle + sourcemap. Rebuilt per request (~12 ms) so
          // client edits show on reload without a server restart; no-store because the
          // server process IS the cache boundary on localhost. The rebuild is in-memory
          // (buildClientBundle, single-flighted) — never the shared dist file — so
          // overlapping requests can't read a half-written bundle. --no-client-build
          // serves the prebuilt dist snapshot from disk (CI).
          const isMap = url.pathname.endsWith(".map");
          const bundleName: BundleName = url.pathname.startsWith("/chain.js") ? "chain" : "app";
          const file = ENTRIES[bundleName].out + (isMap ? ".map" : "");
          try {
            let body: Buffer;
            if (noClientBuild) {
              const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client", "dist");
              body = fs.readFileSync(path.join(distDir, file));
            } else {
              const bundle = await buildClientBundleCoalesced(bundleName);
              body = isMap ? bundle.map : bundle.js;
            }
            res.writeHead(200, {
              "Content-Type": isMap ? "application/json" : "text/javascript",
              "Cache-Control": "no-store",
            });
            res.end(body);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error(`client bundle build failed: ${msg}`);
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end(`client bundle build failed:\n${msg}`);
          }
        } else if (url.pathname === "/load") {
          // POST-only: switching the served project is a state-swapping request, not a
          // plain read. (The GET tolerance existed only for the deleted legacy inline page.)
          if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" });
            res.end("POST only");
            return;
          }
          const id = query("/load", "project") ?? "";
          if (!id) {
            res.writeHead(400);
            res.end("missing project");
            return;
          }
          await writeChain.catch(() => {});
          await persistChain.catch(() => {}); // drain pending saves before switching heads
          cur = await loadProject(id, readLast().comps?.[id]); // resume this project's last-viewed comp
          await gateOnLoad(cur);
          headDivergenceReported = false; // fresh head — a LATER divergence must alarm again
          rememberLast({ projectId: cur.projectId, comps: { [cur.projectId]: cname(cur.defaultComp) } });
          const found = projectList.find((p) => p.id === id);
          if (found) found.name = cur.name;
          sendJson("/load", {
            project: cur.name,
            projectId: cur.projectId,
            comps: cur.compNames,
            srcNames: cur.srcNames,
            defaultComp: cname(cur.defaultComp),
            warnings: cur.warnings,
            notices: bannerNotices(cur),
            returnGate: cur.returnGate ?? null,
          });
          // Other connected tabs learn the head moved under them. Merge warnings on the
          // fresh load mean an external writer touched the project (source:"external");
          // otherwise this is the tab-initiated switch (source:"tab"). Proactive mid-session
          // external detection is Chunk 2.
          sseBroadcast("head-moved", {
            seq: cur.seq,
            hash: headHash(cur),
            source: cur.warnings.length > 0 ? "external" : "tab",
          });
        } else if (url.pathname === "/last-comp") {
          // Fire-and-forget pref ping from the client's comp switcher: remember the
          // last-viewed comp for the CURRENT project (boot + /load resume it). Not an
          // edit — no allow-write gate, no head movement.
          if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" });
            res.end("POST only");
            return;
          }
          const comp = query("/last-comp", "comp") ?? "";
          if (comp && cur.compNames.includes(comp)) {
            scopeTo(cur, comp); // over twins: the switched-to comp's sequence
            rememberLast({ projectId: cur.projectId, comps: { [cur.projectId]: comp } });
            sendJson("/last-comp", { ok: true });
          } else {
            sendError(400, { error: `unknown comp "${comp}"` });
          }
        } else if (url.pathname === "/reload") {
          // The client POSTs this (a state-swapping refetch), but the handler doesn't gate
          // on method — a bare GET /reload works too.
          // Re-fetch the (edited) doc for the current project and re-run lint, but carry
          // the decoded audio energy over — the edit changed, the source audio didn't.
          await writeChain.catch(() => {}); // don't race an in-flight edit's reload
          await persistChain.catch(() => {}); // ...or refetch a backend the persists haven't reached yet
          const prev = cur;
          cur = await loadProject(prev.projectId, prev.twins ? prev.scopeComp : undefined); // over twins, stay in the open one
          await gateOnLoad(cur);
          headDivergenceReported = false; // re-fetched the live head — re-arm the poll
          // Energy is NOT carried over: a sequence ref's energy is laid on the sequence clock,
          // which an external writer's spread moves. The per-file RMS is disk-cached, so the
          // rebuild is a re-lay, not a re-decode.
          // Start the findings against the fresh doc but do not hold the reply for them: the
          // page needs the document to draw, and only the problems list needs the findings.
          // /lint awaits this same single-flight run, so the list fills in when it is done
          // (9 of a 13.5 s reload on a two-hour interview was this wait).
          void ensureLint(cur).catch((e: Error) => console.warn(`   (reload: lint failed: ${e.message})`));
          sendJson("/reload", { project: cur.name, comps: cur.compNames, reloaded: true });
          // The head was re-fetched → tell other tabs it moved (external writer if the fresh
          // load surfaced merge warnings, else tab-initiated), then poke them to refetch /doc.
          sseBroadcast("head-moved", {
            seq: cur.seq,
            hash: headHash(cur),
            source: cur.warnings.length > 0 ? "external" : "tab",
          });
          sseBroadcast("reload", {});
        } else if (url.pathname === "/test/questions") {
          // Offline test hook: write a question set (lib/fst/marks.ts) into this server's own
          // state dir — what `descript questions add` does against the real one.
          if (!(backend instanceof LocalBackend) || req.method !== "POST") {
            sendError(404, { error: "test hooks exist only with --offline (POST)" });
            return;
          }
          const b = (await readJsonBody(req)) as { set?: unknown; marks?: unknown };
          try {
            writeMarkSet(cur.projectId, { ...(b as object), set: String(b.set), title: String((b as { title?: unknown }).title ?? b.set), marks: (b.marks ?? []) as Mark[] });
            readMarkSet(cur.projectId, String(b.set)); // validate as the panel will read it
            sendJson("/test/questions", { ok: true });
          } catch (e) {
            sendError(400, { ok: false, error: (e as Error).message });
          }
        } else if (url.pathname === "/test/reset" || url.pathname === "/test/inject") {
          // Offline test hooks (docs/fst-offline-plan.md). Refused on a live server: they
          // exist so each test starts from the saved fixture, and so a test can make the
          // backend fail on purpose. Neither means anything against a real project.
          if (!(backend instanceof LocalBackend)) {
            sendError(404, { error: "test hooks exist only with --offline" });
            return;
          }
          if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" });
            res.end("POST only");
            return;
          }
          const local = backend;
          if (url.pathname === "/test/inject") {
            const body = readInject(await readJsonBody(req).catch(() => ({}) as Record<string, unknown>));
            local.inject(body);
            if (body.moveHead === true) await pollHead(); // don't make the test wait a poll interval
            sendJson("/test/inject", { ok: true });
            return;
          }
          // Reset: drain, then back to the fixture as saved with empty state — a fresh server
          // without the restart. Audio energy carries over (the source audio never changes).
          const t0 = Date.now();
          await writeChain.catch(() => {});
          await persistChain.catch(() => {});
          local.reset();
          const dir = process.env.FST_STATE_DIR;
          if (dir) for (const e of fs.readdirSync(dir)) fs.rmSync(path.join(dir, e), { recursive: true, force: true });
          undoStacks.clear();
          pendingActionIds.clear();
          lastWrite = null;
          headDivergenceReported = false;
          const prev = cur;
          cur = await loadProject(prev.projectId, compArgs[0]);
          await ensureLint(cur); // energy rebuilt for the reloaded doc (sequence clock may have moved)
          sendJson("/test/reset", { ok: true, seq: cur.seq, ms: Date.now() - t0 });
          sseBroadcast("head-moved", { seq: cur.seq, hash: headHash(cur), source: "tab" });
          sseBroadcast("reload", {});
        } else if (url.pathname === "/status") {
          // Liveness + "is this process running the code that's on disk". A restart script
          // polls it to prove a restart actually happened (serverSession changes).
          sendJson("/status", {
              ok: true,
              pid: process.pid,
              port,
              serverSession,
              bootedAt,
              uptimeMs: Date.now() - bootedAt,
              projectId: cur.projectId,
              allowWrite,
              inflightWrites,
              restarting: restartPending !== null,
              stale: stale ? { since: stale.since, files: stale.files } : null,
              // Idle-restart inputs: when the last human-shaped request or
              // interaction ping landed, and how many tabs hold an SSE connection.
              lastActivityAt: lastActivity,
              idleMs: Date.now() - lastActivity,
              sseClients: sseClients.size,
              recentActivity: recentActivity.filter((r) => r !== null).sort((a, b) => a.at - b.at),
              lintCheck,
            });
        } else if (url.pathname === "/activity") {
          // Interaction heartbeat from the client (throttled to one per ~30s while a
          // human is actually mousing/typing/listening in the tab). Rendering is
          // client-side, so someone READING the page generates no other requests —
          // without this ping they would look idle and the stale-code auto-restart
          // could yank the tab mid-thought. The bump already happened above.
          if (req.method !== "POST") {
            sendError(405, { error: "POST only" });
            return;
          }
          res.writeHead(204);
          res.end();
        } else if (url.pathname === "/restart") {
          // Apply changed server code. NOT immediate: beginShutdown drains first, so an
          // edit that is mid-flight finishes and answers before this process exits. The
          // supervisor (launchd KeepAlive) starts the replacement; the page's EventSource
          // reconnects, sees a new serverSession in `hello`, and reloads itself.
          if (req.method !== "POST") {
            sendError(405, { error: "POST only" });
            return;
          }
          const by = query("/restart", "by") ?? "http";
          const inflight = inflightWrites;
          // Kick off only once the reply is on the wire — beginShutdown can reach
          // process.exit as soon as the drain clears, and that would destroy this socket.
          res.on("finish", () => void requestRestart(by));
          sendJson("/restart", {
            ok: true,
            restarting: true,
            deferred: inflight > 0,
            inflight,
            pid: process.pid,
            serverSession,
            stale: stale !== null,
          });
        } else if (url.pathname === "/doc") {
          // Whole-doc data plane: the client renders from this via the shared lib/
          // deriveViewSegments (client-side derive). send() applies gzip (~9.3MB → ~1MB).
          //
          // ensureCompSourced side effect (migration-research/12 A7/R1): the client's
          // deriveView doesn't source refs itself, so /doc must source the requested
          // comp's standalone refs (narration/overdub) — otherwise /peaks//audio//audition
          // 404 for those comps. Optional `?comp=` names it; absent, the default comp is
          // already sourced at load. Purely additive; the payload is unchanged (sourcing
          // populates server-side refSources, not the doc).
          const docComp = query("/doc", "comp");
          if (docComp) {
            scopeTo(cur, docComp); // over twins: open the sequence this comp plays
            const dc = pickComp(cur.project, docComp);
            if (dc) await ensureCompSourced(cur, dc);
          }
          // `scope` (over twins only): the client resolves the doc within it, as this server does.
          // `have` = the hash of the copy the browser's doc cache holds (client/doc-cache.ts).
          // When it is the head's hash, the doc is left out: that copy IS the head, and skipping
          // the stringify + gzip of a 15 MB doc is most of what a new tab waits on.
          const hash = headHash(cur);
          const current = query("/doc", "have") === hash;
          const docReply = (withDoc: boolean): RouteResponse<"/doc"> => ({ seq: cur.seq, hash, ...(withDoc ? { doc: cur.rawDoc } : {}), projectId: cur.projectId, ...(cur.scope ? { scope: cur.scope } : {}), ...(cur.scopeProblem ? { scopeProblem: cur.scopeProblem } : {}), ...(cur.twins ? { notices: bannerNotices(cur), returnGate: cur.returnGate ?? null } : {}) });
          if (current || !acceptsGzip()) sendJson("/doc", docReply(!current));
          else {
            // The whole head is the same bytes for every tab until the head moves: its gzip is
            // memoised per head doc (identity) and the rest of the reply (its JSON without the
            // doc), so a new tab or reload skips the ~0.8 s stringify + gzip.
            const rest = JSON.stringify(docReply(false));
            const body = cur.replies.get("doc", [cur.rawDoc], rest) ?? cur.replies.set("doc", [cur.rawDoc], rest, gzipOnly(JSON.stringify(docReply(true))));
            res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
            res.end(body.gz);
          }
        } else if (url.pathname === "/events") {
          // SSE sync channel. Must NOT go through send() (which ends the response) — this
          // socket stays open. EventSource auto-reconnects; hello re-baselines on connect.
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no", // defensive against buffering by a reverse proxy in front
          });
          sseClients.add(res);
          sseSend(res, "hello", {
            serverSession,
            engineVersion,
            seq: cur.seq,
            hash: headHash(cur),
            stackDepths: stackDepths(cur.projectId),
            // The toolbar's real gate. Sent on every connect (and reconnect), which is what
            // makes ⌘Z work on a freshly booted server: the stack is empty, the log is not.
            avail: editAvail(cur),
            health,
            // A page that connects (or reconnects) to an already-stale server has to learn
            // it here — the one-shot `server-stale` poke fired before it was listening.
            stale: stale ? { since: stale.since, files: stale.files } : null,
          });
          req.on("close", () => sseClients.delete(res));
          // A connecting tab is a NEW viewer, and the divergence latch is per-process: a tab
          // opened after some earlier divergence was reported inherits the silence and is told
          // nothing, which is exactly how a session ends up editing a fork with no warning.
          // (Opening FST after a stint in the Descript app is the common shape of this.) Re-arm
          // and check the live head now rather than waiting up to a poll interval. `pollHead`
          // is already the single decision point — it no-ops when the head is ours, when a
          // write is in flight, and when the token is unusable.
          headDivergenceReported = false;
          void pollHead();
          return; // keep the socket open — do not res.end()
        } else if (url.pathname === "/lint") {
          // Problems panel: all rules, each issue resolved to a comp-time jump target where possible.
          const compName = query("/lint", "comp") ?? cname(cur.defaultComp);
          scopeTo(cur, compName); // over twins: the sequence this comp plays
          const comp = pickComp(cur.project, compName);
          if (!comp) {
            res.writeHead(404);
            res.end("no such comp");
            return;
          }
          const segments = deriveViewSegments(comp, { threshold: 5, refName: cur.refName });
          const tauStart = new Map<string, number>();
          for (const s of segments) if (s.type === "kept") tauStart.set(s.tauId, s.outStart);
          const issues = await ensureLint(cur);
          // The reply is a pure function of the head, its lint, this query and the files read
          // below (ignores, the action log, labels for the sliver offers, mark sets): rebuilt
          // only when one of them changed (lib/fst/reply-cache.ts).
          const wantMarks = query("/lint", "marks") === "1";
          const lintRefs = [cur.project, cur.rawDoc, issues];
          const lintStamp = (): string =>
            [
              compName,
              wantMarks ? "marks" : "",
              fileStamp(path.join(ignoresDir(), `${cur.projectId}.json`)),
              fileStamp(path.join(resolvedDir(), `${cur.projectId}.json`)),
              dirStamp(labelsDirOf(cur.projectId)),
              wantMarks ? dirStamp(marksDir(cur.projectId)) : "",
            ].join("|");
          const stampAtStart = lintStamp();
          const lintSlot = `lint|${compName}|${wantMarks}`;
          const cachedLint = cur.replies.get(lintSlot, lintRefs, stampAtStart);
          if (cachedLint) {
            sendBody(cachedLint);
            return;
          }
          // Sequence-clock → comp-time mappers, shared by the global-row jump targets
          // (track-sync, alignment-suspect-gap — spans in sequence time, not tied to a
          // comp tau) and the resolved-log rows below. `seqToComp` is exact (null when
          // the point lies in cut material); `seqToCompClamped` falls back to the
          // nearest kept-tau edge so a span fully inside a cut still jumps to the
          // closest comp position, flagged outside.
          // A comp can play from several sequences, each on its own clock (e.g. an
          // interview plus a solo narration). A sequence-clock row maps through ITS sequence's clips
          // only — never sequences[0] by default (lib/fst/seq-mappers.ts). Single-sequence:
          // every lookup lands on sequences[0], so nothing changes.
          const sm = seqMappers(cur.project, comp.taus);
          /** The sequence a sequence-clock row lives on: its own combined ref (alignment-
           *  suspect-gap), else the sequence of the track it names (track-sync trackA,
           *  tau-tight-seam interloper), else sequences[0] (the old default). */
          const rowSeqRef = (d: { mediaRefId?: string; trackA?: string; interloper?: string }) =>
            sm.seqRefFor({ ref: d.mediaRefId, track: d.trackA ?? d.interloper });
          const mapperFor = sm.forRef;
          /** Comp taus a sequence's seam can be heard through: clips whose ref maps to that
           *  sequence's tracks (an unknown ref is kept, as before). */
          const tausOnSeq = (seqRef: string | undefined) => {
            const names = seqRef ? sm.namesByRef.get(seqRef) : undefined;
            if (!names) return comp.taus;
            return comp.taus.filter((t) => {
              const r = t.audioSegment?.mediaRefId;
              const rn = r ? sm.namesByRef.get(r) : undefined;
              return !rn || [...rn].some((n) => names.has(n));
            });
          };
          // A Problems-panel row (lib/fst/routes.ts LintRow), plus its raw-clock identity for
          // matching ignores and the resolved log; `raw` is deleted before the reply.
          type Row = FindingRow & { raw?: RawSpans };
          // A finding's plain numbers, labelled with the clock LintRow names for each field.
          // Runtime identity: undefined and null pass through untouched.
          const onRef = (t: number | undefined): RefT | undefined => (t === undefined ? t : asRef(t));
          const seqPair = (p: [number, number] | undefined): [SeqT, SeqT] | undefined => (p === undefined || p === null ? p : [asSeq(p[0]), asSeq(p[1])]);
          // Silence map for the absorb offer, keyed by the mediaRefId comp taus actually
          // cite. Comp clips normally reference the COMBINED sequence ref, so the honest
          // question for them is "is the combined audio silent here" — which is exactly
          // combineLabelings' silence INTERSECTION (silent only where every covering track
          // is). Per-track refs are keyed too, for the duplicate-audio-tracks case where
          // comp taus cite a track directly. Built once per /lint, and only when there is a
          // sliver to offer on — the lift is not free and most lints have none.
          const absorbTiles: Record<string, SilenceTile[]> =
            issues.some((i) => i.rule === "tau-suspect-sliver") ? await sliverTiles(cur) : {};
          const rows: Row[] = [];
          const markRows: PanelMarkRow[] = [];
          for (const i of issues) {
            const d = stamped(i);
            // tau-tight-seam is a sequence-prep warning ("a cut here would catch the other
            // speaker"). In a comp it only matters where a cut made it real, so the panel keeps
            // just those (grabs) and the edits right beside one (near-cut); a seam that plays
            // as recorded, is cut cleanly, or isn't in this comp is not something to listen for.
            // The CLI lint still reports them all — that's where spread-tight-seam pads them.
            if (i.rule === "tau-tight-seam" && typeof d.seqTime === "number" && typeof d.seam === "number") {
              const where = tightSeamInComp(tausOnSeq(rowSeqRef(d)), d.seqTime, d.seam);
              if (where !== "grabs" && where !== "near-cut") continue;
            }
            // A finding about the SEQUENCE's track scenes, not this composition. The fold
            // draws the comp, so there is nothing here to look at, and a mapped comp time
            // is at best "near where this is in the episode" (often clamped outside the
            // comp entirely). The CLI still reports them. Delete this when a sequence view
            // exists — see tau-contiguous-split's header.
            if (d.sequenceOnly) continue;
            const tauHit = typeof d.tauId === "string" && tauStart.has(d.tauId);
            // scope: this comp, a different comp (hide), or doc-global (always shown). An
            // ERROR on a tau outside this comp (a per-track scene clip — tau-text-drift on a
            // split track tau) is doc-global: Descript refuses the whole document for it, so
            // hiding it because the comp has no such clip hid 46 real errors on a real episode.
            let scope: "comp" | "other" | "global";
            if (typeof d.compName === "string") scope = d.compName === compName ? "comp" : "other";
            else if (typeof d.tauId === "string") scope = tauHit ? "comp" : i.severity === "error" ? "global" : "other";
            else scope = "global";
            if (scope === "other") continue;
            let compTime =
              typeof d.compTime === "number" ? d.compTime : tauHit ? (tauStart.get(d.tauId!) as number) : null;
            // end of the flagged range (e.g. the silence span); null for point issues
            let compTimeEnd = typeof d.compTimeEnd === "number" ? d.compTimeEnd : null;
            let message = i.message;
            // tau-tight-seam files `seqTime`: the outgoing phrase end on the SEQUENCE clock (the
            // rule never sees a comp). Map it into this comp, and the message's mm:ss with it,
            // so the row, the time column and the jump all name the same spot.
            if (i.rule === "tau-tight-seam" && typeof d.seqTime === "number") {
              const { toCompClamped } = mapperFor(rowSeqRef(d));
              const m = toCompClamped(d.seqTime);
              const me = typeof d.seam === "number" ? toCompClamped(asSeq(d.seqTime + Math.max(0, d.seam))) : null;
              compTime = m ? m.compTime : null;
              compTimeEnd = m && me && me.compTime > m.compTime ? me.compTime : null;
              if (m) message = message.replace(/^\d+:\d\d:/, `${Math.floor(m.compTime / 60)}:${String(Math.floor(m.compTime % 60)).padStart(2, "0")}:`);
            }
            // Global rows (track-sync, alignment-suspect-gap) carry a sequence-clock
            // span but no comp tau — map it into this comp so the panel can jump to it.
            if (compTime == null && scope === "global" && typeof d.seqStart === "number") {
              const { toCompClamped } = mapperFor(rowSeqRef(d));
              const m = toCompClamped(asSeq(d.seqStart));
              if (m) {
                compTime = m.compTime;
                if (typeof d.seqEnd === "number") {
                  const me = toCompClamped(asSeq(d.seqEnd));
                  if (me && me.compTime > m.compTime) compTimeEnd = me.compTime;
                }
                if (m.outside) message += " (outside comp — nearest point)";
              }
            }
            rows.push({
              rule: i.rule,
              severity: i.severity,
              message,
              compTime: compTime === null ? null : asComp(compTime),
              compTimeEnd: compTimeEnd === null ? null : asComp(compTimeEnd),
              scope,
              category: d.category,
              otherTalking: d.otherTalking, // tau-filler: someone is talking over it (silence only)
              redact: d.redact,
              // on the clock spanClock names (track or the clip's ref)
              srcStart: onRef(d.srcStart),
              srcEnd: onRef(d.srcEnd),
              spanClock: d.spanClock,
              spanSeq: seqPair(d.spanSeq),
              // raw word-run span (tau-filler) — the stable veto identity the client
              // echoes back on /ignore; srcStart/srcEnd stay the cut span (legacy key)
              runStart: onRef(d.runStart),
              runEnd: onRef(d.runEnd),
              // clip-ref-clock cut span (tau-filler) — what /edit/cut takes; srcStart
              // stays the RAW label span (the ignore key / fixture identity)
              seqStart: onRef(d.seqStart),
              seqEnd: onRef(d.seqEnd),
              speaker: d.speaker,
              text: d.text,
              conf: d.conf,
              confWhy: d.confWhy,
              // per-speaker redact offers (tau-crosstalk; tau-cut-sound's mute of the other
              // speaker's sound) — spans on each track's own source clock
              mutes: d.mutes?.map((m) => ({ ...m, seq: seqPair(m.seq) })),
              // per-direction de-overlap offers (tau-crosstalk) — d = seconds injected
              spreads: d.spreads,
              // a ready-made trim that fixes the row (tau-suspect-seam: out to the breath;
              // tau-cut-sound: to the word boundary, the quiet or the dip) — the body /edit/trim
              // takes, plus its size and reason
              moveEdge: d.moveEdge,
              // tau-cut-sound, the other speaker's sound at a cut: the spread that takes it out
              // (the client follows a clip start that sat in the turn onto the moved speaker)
              spreadOut: d.spreadOut,
              // tau-tight-seam only: what those offers were priced with; the button sends them
              // back. Narrowed on the rule — tau-suspect-seam has a `gap` that means something else.
              ...(i.rule === "tau-tight-seam" ? { overlap: i.data.overlap, gap: i.data.gap } : {}),
              // turn shape (tau-crosstalk / tau-continuer): floor-switch | yield | interjection
              turn: d.turn,
              turnSub: d.turnSub,
              // who plays first in the turn direction (holder, or the finishing speaker) —
              // the spread the batch would apply; the client marks that button
              turnFirst: d.turn && d.holder && d.interloper ? turnDirection(d.turnSub, d.holder, d.interloper).first : undefined,
              headTauId: d.headTauId,   // tau-contiguous-split's merge button payload
              durationS: d.durationS,   // tau-suspect-sliver's Remove-button label
              tauId: d.tauId,           // the finding's own clip — lets an action re-resolve its LIVE span
              refId: d.refId,           // that clip's mediaRefId — the clock seqStart/seqEnd live on (tau-filler)
              cutDb: d.cutDb,           // tau-cut-sound's level at the cut
              cutEdge: i.rule === "tau-cut-sound" ? i.data.kind : undefined, // …and which edge of the clip it is
              seamGap: d.seamGap,       // tau-cut-sound's Close-seam offer (absent = not closable)
              seamEdge: d.seamEdge,
              seamFrom: d.seamFrom,
              seamTo: d.seamTo,
              refused: d.refused,       // tau-cut-sound: why the fixes it could not offer were refused
              savedS: d.savedS,         // tau-silence: the Trim button's label + the batch total
              silenceKind: d.silenceKind,
              ...(() => {
                if (i.rule !== "tau-suspect-sliver" || !d.tauId || d.compName !== compName) return {};
                const plan = planSliver(comp.taus, d.tauId, absorbTiles, i.data);
                return { pause: i.data.pause, ...(plan ? { absorb: plan.absorb, sliverAction: plan.action, sliverWhy: plan.why } : {}) };
              })(),
              raw: d.raw,
            });
          }
          for (const r of rows) r.tier = findingTier(r);
          // Mark findings the editor dismissed (persisted per project in .fst-ignores/).
          // Marked, not dropped — the panel hides them behind an "ignored" chip so they
          // stay reviewable/un-ignorable in the UI.
          const ignores = readIgnores(cur.projectId);
          let ignoredCount = 0;
          for (const r of rows) {
            const hit =
              r.srcStart != null && r.srcEnd != null
                ? ignores.find((e) =>
                    sameFinding(e, {
                      rule: r.rule,
                      speaker: r.speaker,
                      s0: r.srcStart!,
                      s1: r.srcEnd!,
                      run: r.runStart != null && r.runEnd != null ? [r.runStart, r.runEnd] : undefined,
                      raw: r.raw,
                    }),
                  )
                : undefined;
            r.ignored = !!hit;
            if (hit?.at) r.ignoredAt = hit.at; // when the dismissal was recorded — the "by time" sort key (slice 1)
            if (r.ignored) ignoredCount++;
          }
          // The resolved log (edits that cleared findings), as jumpable greyed rows
          // behind a "resolved" chip. An entry matching a currently-OPEN finding is
          // hidden — that's an undone resolve, and the open row is the truth. Jump
          // times come from mapping the raw span through the CURRENT clocks (spread-
          // proof); a redact silences its span (raw→seq nulls), so fall back to the
          // sequence span recorded at resolve time (redact preserves length, so it
          // still points at the right place).
          {
            const clocks = sceneClocks(cur.project);
            // One greyed marker per PLACE, not one per re-resolution. Resolving the same finding
            // again (resolve → undo → resolve) writes a second row, correctly — the log is
            // append-only and both edits happened. Collapsing that is a rendering concern and
            // this is where it belongs; it used to be done by DELETING the older row inside
            // addResolved, which also deleted revert rows and 38 of 40 fixture runs' rows (see
            // the append-only note in lib/fst/resolved.ts). The loop runs newest-first, so the
            // newest row wins — the same row "latest op/date wins" used to keep.
            const shown: FindingId[] = [];
            for (const e of scopedLog(cur, readResolved(cur.projectId)).reverse()) {
              if (!isResolvedEntry(e)) continue; // manual action rows are History's (slice 2), not the resolved chip's
              if (!e.id) continue; // pre-slice-0 entries: going-forward only (owner call, 2026-07-18)
              if (e.comp && e.comp !== compName) continue; // comp-tagged rows stay in their comp
              if (rows.some((r) => r.srcStart != null && !r.resolved && sameFinding(e, { rule: r.rule, speaker: r.speaker, s0: r.srcStart, s1: r.srcEnd!, run: r.runStart != null && r.runEnd != null ? [r.runStart, r.runEnd] : undefined, raw: r.raw }))) continue;
              if (shown.some((k) => sameFinding(k, e))) continue; // an older resolve of the same finding — the newest one is already drawn
              shown.push(e);
              // Where the marker goes now. The entry's place on a track's own clock (which no
              // edit moves) mapped through today's clocks; only an entry with no such place
              // falls back to the sequence time it recorded, read on its speaker's sequence.
              const clock = spanClockOfRule(e.rule);
              let ct0: CompT | null = null;
              let ct1: CompT | null = null;
              for (const [name, [r0, r1]] of rawEntries(durableSpans(e) ?? {})) {
                // A persisted entry can name a track absent from the CURRENT clocks (renamed /
                // removed since it was recorded): skip it rather than guess.
                const segs = clocks.get(name);
                if (!segs) continue;
                const m0 = trackToSeq(segs, r0);
                const m1 = trackToSeq(segs, r1);
                if (m0 == null || m1 == null || m1 <= m0) continue;
                const { toComp } = sm.forTrack(name);
                ct0 = toComp(m0);
                ct1 = toComp(m1);
                break;
              }
              // The exact span no longer plays (a trim moved the clip edge past it, say): the
              // nearest played material on that track, the same probe History's jump uses.
              if (ct0 == null) {
                for (const [name, [r0, r1]] of rawEntries(durableSpans(e) ?? {})) {
                  ct0 = rawSpanToComp(clocks, name, sm.forTrack(name).toComp, r0, r1);
                  if (ct0 != null) break;
                }
              }
              const recorded = ct0 == null ? recordedSeqSpan(e) : null;
              if (recorded) {
                const { toComp } = sm.forTrack(e.speaker);
                ct0 = toComp(recorded[0]);
                ct1 = toComp(recorded[1]);
              }
              // Revert guard verdict (slice 3): the SAME function the /edit/revert apply
              // runs — the button greys on the returned reason, one code path (memoised
              // per head; the apply recomputes).
              const plan = cachedRevert(cur, e);
              rows.push({
                rule: e.rule,
                severity: "warn",
                message: e.message,
                compTime: ct0,
                compTimeEnd: ct0 != null && ct1 != null && ct1 > ct0 ? ct1 : null,
                scope: "comp",
                srcStart: e.s0, // as recorded, on `clock` — a place in the comp is compTime's job
                srcEnd: e.s1,
                spanClock: clock,
                speaker: e.speaker,
                resolved: true,
                resolvedOp: e.op,
                resolvedAt: e.at,
                entryId: e.id,
                revert: plan.ok ? { ok: true } : { ok: false, reason: plan.reason },
              });
            }
          }
          // Questions (lib/fst/marks.ts). An item anchored to a finding rides ON that finding's
          // row (`questions`), matched the way an ignore is (sameFinding, raw-clock aware), so
          // the owner answers where the play / audition / fix buttons already are; an open row
          // wins over a resolved one at the same place. An item with a track point and no row
          // to sit on gets a row of its own, rule `mark-<set>`, wherever the point plays in
          // this comp. Only on ?marks=1 (the viewer asks; scripts reading /lint for findings
          // never see them).
          const qSummary: QuestionSetSummary[] = [];
          if (wantMarks) {
            const mclocks = sceneClocks(cur.project);
            const probe = (r: Row) =>
              r.srcStart == null || r.srcEnd == null
                ? null
                : { rule: r.rule, speaker: r.speaker, s0: r.srcStart, s1: r.srcEnd, run: r.runStart != null && r.runEnd != null ? ([r.runStart, r.runEnd] as [number, number]) : undefined, raw: r.raw };
            const probes = rows.map((r) => ({ r, p: probe(r) }));
            for (const ms of listMarkSets(cur.projectId)) {
              const fb = readFeedback(cur.projectId, ms.set);
              const sum: QuestionSetSummary = { set: ms.set, title: ms.title, ask: ms.ask, items: ms.marks.length, answered: 0, placed: 0 };
              qSummary.push(sum);
              for (const m of ms.marks) {
                if (isAnswered(fb[m.id])) sum.answered++;
                const q = rowQuestion(ms, m, fb[m.id]);
                if (m.finding) {
                  const f = { ...m.finding, rule: m.finding.rule as RuleName };
                  const hits = probes.filter((x) => x.p && sameFinding(f, x.p));
                  const host = hits.find((x) => !x.r.resolved) ?? hits[0];
                  if (host) {
                    (host.r.questions ??= []).push(q);
                    sum.placed++;
                    continue;
                  }
                }
                if (!isPointMark(m)) continue; // its finding is gone and it has no place of its own
                const pm: PointMark = m;
                const segs = mclocks.get(pm.track);
                if (!segs) continue; // a mark on a track this project no longer has: nowhere to put it
                const toComp = sm.forTrack(pm.track).toComp;
                // a mark is in the comp if ANY of its start / middle / end plays there (a range
                // can straddle a cut); the row spans whatever part does
                const mEnd = pm.end ?? pm.start;
                const pts = [pm.start, asTrack((pm.start + mEnd) / 2), mEnd]
                  .map((t) => trackToSeq(segs, t))
                  .filter((q): q is SeqT => q != null && toComp(q) != null);
                if (!pts.length) continue;
                const q0 = pts[0];
                const q1 = pts[pts.length - 1];
                const c0 = toComp(q0)!;
                const c1 = toComp(q1);
                sum.placed++;
                markRows.push({
                  rule: `mark-${ms.set}`,
                  severity: "warn",
                  message: `${m.text} (${pm.track})${m.finding ? " — its finding is gone" : ""}`,
                  compTime: c0,
                  compTimeEnd: c1 != null && c1 > c0 ? c1 : null,
                  scope: "comp",
                  srcStart: q0,
                  srcEnd: later(q1, q0),
                  spanClock: "seq",
                  speaker: pm.track,
                  text: m.text,
                  tier: "check",
                  mark: q,
                  questions: [q],
                });
              }
            }
          }
          // comp issues by comp-time, doc-global last
          for (const r of rows) delete r.raw; // matching-only — keep the payload lean
          const all: LintRow[] = [...rows, ...markRows];
          const rank = (r: LintRow) => (r.scope === "global" ? 1 : 0);
          all.sort((a, b) => rank(a) - rank(b) || (a.compTime ?? 1e9) - (b.compTime ?? 1e9));
          const lintJson = JSON.stringify({
            comp: compName,
            count: rows.filter((r) => !r.resolved).length - ignoredCount,
            ignored: ignoredCount,
            issues: all,
            ...(wantMarks ? { questions: qSummary } : {}),
          });
          // Kept only if nothing it read moved while it was built (the awaits above yield).
          const settled = lintRefs[0] === cur.project && lintRefs[1] === cur.rawDoc && cur.lintIssues === issues && lintStamp() === stampAtStart;
          sendBody(settled ? cur.replies.set(lintSlot, lintRefs, stampAtStart, lintJson) : { json: lintJson });
        } else if (url.pathname === "/history") {
          // The History view (edit-history slice 2): ALL action-log entries (lint-driven
          // and manual) + ignore-store rows, newest first, provenance per row. A pure
          // read over the two stores — no new store, no doc access beyond jump mapping.
          const compName = query("/history", "comp") ?? cname(cur.defaultComp);
          scopeTo(cur, compName); // over twins: the sequence this comp plays
          const comp = pickComp(cur.project, compName);
          if (!comp) {
            res.writeHead(404);
            res.end("no such comp");
            return;
          }
          // One mapper per sequence (lib/fst/seq-mappers.ts): a comp playing from two
          // sequences must map a time through the clips of the sequence it was
          // taken on, never sequences[0] by default.
          const sm = seqMappers(cur.project, comp.taus);
          const clocks = sceneClocks(cur.project);
          // A recorded raw/source span → today's comp time (spread-proof, probes outward
          // from a silenced gap), via the comp clips of THAT track's sequence.
          const rawJump = (name: TrackName, r0: TrackT, r1 = r0): number | null =>
            rawSpanToComp(clocks, name, sm.forTrack(name).toComp, r0, r1);
          // A recorded sequence time with no track source: the named speaker's sequence.
          const seqJump = (t: SeqT, speaker?: string): number | null => sm.forTrack(speaker).toComp(t);
          // A recorded finding (resolved row, ignore): by its place on a track's own clock when
          // it has one; its recorded sequence time only for a sequence-clock rule without.
          const findingJump = (f: FindingId): number | null => {
            for (const [name, [r0, r1]] of rawEntries(durableSpans(f) ?? {})) {
              const ct = rawJump(name, r0, r1);
              if (ct != null) return ct;
            }
            const recorded = recordedSeqSpan(f);
            return recorded ? seqJump(recorded[0], f.speaker) : null;
          };
          // A spread inserts silence and removes nothing, so it has no `applied` lane to
          // jump from. Locate its live spacer instead (drift-proof; also covers legacy
          // rows recorded before spreads carried a jumpable s0) → today's comp time.
          const spreadJump = (e: { spread?: SpreadRecord }): number | null => {
            if (!e.spread) return null;
            const p = spreadSeqPos(cur.project, e.spread);
            return p == null ? null : (sm.forTrack(e.spread.first).toComp(p) ?? null);
          };
          const rows: HistoryRow[] = [];
          const entries = scopedLog(cur, readResolved(cur.projectId));
          // Two independent reasons a row cannot be reverted, asked of two different things:
          // the LOG (has this already been undone?) and the DOCUMENT (is the material still in
          // a state an inverse can address?). The log's answer used to be missing here, so a
          // row a live undo had already reversed still offered ↩ whenever computeRevert could
          // see a way to invert it — which for a restored cut it usually can, so the click
          // applied a second, redundant compensating edit. Log first: it is cheaper, and its
          // reason is the more useful one (redo, don't re-revert).
          const reversed = reversedIds(entries);
          for (const e of entries) {
            // Going-forward only: entries recorded before slice 0 (no id) have no
            // applied data — every affordance on them is dead weight, so they don't
            // list at all (owner call, 2026-07-18). Comp-tagged rows list only under
            // their own comp; comp-less rows (track-level ops) belong to every comp.
            if (!e.id) continue;
            if (!listedInComp(e, compName)) continue;
            let revert: { ok: boolean; reason?: string };
            if (reversed.has(e.id)) revert = { ok: false, reason: REVERSED_IN_LOG };
            else {
              const plan = cachedRevert(cur, e);
              revert = plan.ok ? { ok: true } : { ok: false, reason: plan.reason };
            }
            if (isResolvedEntry(e)) {
              let compTime = spreadJump(e); // a spread-resolved row jumps by its live spacer
              if (compTime == null) compTime = findingJump(e);
              rows.push({ at: e.at, op: e.op, kind: "resolve", rule: e.rule, speaker: e.speaker, message: e.message, compTime, entryId: e.id, revert, s0: e.s0, s1: e.s1, run: e.run });
            } else {
              const lanes = e.applied ?? [];
              const secs = lanes.reduce((s, l) => s + l.bands.reduce((x, b) => x + (b[1] - b[0]), 0), 0);
              let compTime: number | null = spreadJump(e); // legacy spread rows: jump by spacer, not lanes
              for (const l of lanes) {
                if (compTime != null) break;
                const b = l.bands[0];
                if (!b) continue;
                // A source-anchored cut jumps via its raw span (drift-proof, like a track lane);
                // otherwise a comp lane maps its sequence band, a track lane its raw band.
                const sb = l.src?.bands[0];
                compTime = sb
                  ? rawJump(l.src!.track, sb[0], sb[1])
                  : sm.asSeqRef(l.refId)
                    ? (sm.forRef(l.refId).toComp(asSeq(b[0])) ?? sm.forRef(l.refId).toComp(asSeq(b[0] - 0.25)))
                    : l.track
                      ? rawJump(l.track, asTrack(b[0]), asTrack(b[1])) // a track lane's bands are on its own clock
                      : null;
                if (compTime != null) break;
              }
              const kinds = [...new Set(lanes.map((l) => l.kind))].join("+");
              const who = lanes.find((l) => l.track)?.track;
              const desc = lanes.length > 0 ? `${e.op} — ${kinds} ${secs.toFixed(2)}s${who ? ` (${who})` : ""}` : e.op;
              rows.push({ at: e.at, op: e.op, kind: "manual", message: desc, compTime, entryId: e.id, revert, seconds: secs });
            }
          }
          for (const ig of readIgnores(cur.projectId)) {
            // Comp-stamped ignores list under their working comp; unstamped (older)
            // ones list only where their finding actually MAPS — a row that refers to
            // material this comp doesn't play, and can't jump anywhere, is pure noise.
            if (ig.comp && ig.comp !== compName) continue;
            const compTime = findingJump(ig);
            if (!ig.comp && compTime == null) continue;
            rows.push({ at: ig.at ?? "", op: "ignore", kind: "ignore", rule: ig.rule, speaker: ig.speaker, message: "ignored: " + (ig.text ?? ig.rule), compTime, s0: ig.s0, s1: ig.s1, run: ig.run });
          }
          rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)); // newest first
          sendJson("/history", { comp: compName, entries: rows });
        } else if (url.pathname === "/ack-merges") {
          // Dismiss the current server-merge alarms: the owner has verified the
          // project (track-sync, ears), so these specific merge commits stop
          // warning — in the banner AND at the CLI edit entry (shared .fst-acks/).
          // A future merge has a new commit id and alarms afresh. Local review
          // state only — never touches the project, so not gated by --allow-write.
          if (req.method !== "POST") {
            res.writeHead(405);
            res.end("POST only");
            return;
          }
          addMergeAcks(cur.projectId, cur.warnings.map((w) => w.id));
          cur.warnings = [];
          sendJson("/ack-merges", { ok: true });
        } else if (url.pathname === "/ignore" || url.pathname === "/unignore") {
          // Persist / retract a dismissal for a lint finding (rule + speaker + source
          // span → the finding's stable identity). Local review state only — never
          // touches the project, so it isn't gated by --allow-write.
          if (req.method !== "POST") {
            res.writeHead(405);
            res.end("POST only");
            return;
          }
          const ig = readIgnore(await readJsonBody(req));
          if (refused(ig)) {
            sendError(400, ig);
            return;
          }
          const { rule, s0, s1, speaker, run } = ig;
          // The span's place on the tracks, computed against the CURRENT clocks — the client's
          // s0/s1 came from the current lint, so the two are in the same frame. Stored on the
          // entry so a sequence-clock ignore survives sequence shifts (spread); a track-clock
          // rule's span needs none and gets none.
          const raw = rawForFinding(cur.project, rule, s0, s1);
          const list =
            url.pathname === "/ignore"
              ? addIgnore(cur.projectId, {
                  rule,
                  speaker,
                  s0: asRef(s0), // the client's row span, on its rule's clock
                  s1: asRef(s1),
                  run: run && [asRef(run[0]), asRef(run[1])],
                  raw,
                  text: ig.text,
                  // display scoping only (History lists it under the working comp);
                  // matching stays comp-blind — the dismissal applies in every comp
                  comp: ig.comp,
                })
              : removeIgnore(cur.projectId, { rule, speaker, s0, s1, run, raw });
          sendJson(url.pathname, { ok: true, ignored: list.length });
        } else if (url.pathname === "/marks" || url.pathname === "/marks.json") {
          // Review marks (lib/fst/marks.ts): points/ranges someone wants looked at, with the
          // reviewer's verdicts. /marks is the page, /marks.json the same rows as data.
          const compName = query(url.pathname, "comp") ?? cname(cur.defaultComp);
          scopeTo(cur, compName); // over twins: the sequence this comp plays
          const comp = pickComp(cur.project, compName);
          if (!comp) {
            res.writeHead(404);
            res.end("no such comp");
            return;
          }
          const sets = listMarkSets(cur.projectId);
          const set = readMarkSet(cur.projectId, query(url.pathname, "set") ?? sets[0]?.set ?? "") ?? null;
          const sm = seqMappers(cur.project, comp.taus);
          const clocks = sceneClocks(cur.project);
          const lanes = await ensureTrackEnergy(cur);
          const fb = set ? readFeedback(cur.projectId, set.set) : {};
          const rows: MarkRow[] = (set?.marks ?? []).filter(isPointMark).map((m) => {
            const toComp = sm.forTrack(m.track).toComp;
            const end = m.end ?? m.start;
            const mSegs = clocks.get(m.track);
            const seqMid = mSegs ? trackToSeq(mSegs, asTrack((m.start + end) / 2)) : null;
            const exact = seqMid == null ? null : toComp(seqMid);
            return {
              ...m,
              compT: exact ?? rawSpanToComp(clocks, m.track, toComp, m.start, end),
              inComp: exact != null,
              lane: lanes.findIndex((te) => te.name === m.track),
              feedback: fb[m.id],
            };
          });
          if (url.pathname === "/marks.json") {
            sendJson("/marks.json", { project: cur.projectId, comp: cname(comp), set: set?.set ?? null, rows });
          } else {
            send("text/html", renderMarksHtml({ projectId: cur.projectId, projectName: cur.name, comp: cname(comp), sets, set, rows }));
          }
        } else if (url.pathname === "/marks/feedback") {
          if (req.method !== "POST") {
            res.writeHead(405);
            res.end("POST only");
            return;
          }
          const fb = readMarkFeedback(await readJsonBody(req));
          try {
            const all = setFeedback(cur.projectId, fb.set, fb.id, { choices: fb.choices, verdict: fb.verdict, note: fb.note });
            sendJson("/marks/feedback", { ok: true, answered: Object.keys(all).length });
          } catch (e) {
            sendError(400, { ok: false, error: (e as Error).message });
          }
        } else if (url.pathname === "/marks/clear") {
          // Clear a question set (local review state, never a doc write — not gated by
          // --allow-write): set + answers move to archive/ beside it, and the rows they rode
          // on look exactly as before. `descript questions clear` is the same call.
          if (req.method !== "POST") {
            res.writeHead(405);
            res.end("POST only");
            return;
          }
          const body = readMarkClear(await readJsonBody(req));
          try {
            sendJson("/marks/clear", { ok: true, archived: archiveSet(cur.projectId, body.set) });
          } catch (e) {
            sendError(400, { ok: false, error: (e as Error).message });
          }
        } else if (url.pathname === "/vocab") {
          // Distinct open-vocab label kinds across all tracks (+ whether each carries
          // text), so the viewer can build one toggle/colour per kind without hardcoding
          // names. Source-time kinds are frame-invariant — no lifting needed.
          const tracks = await ensureTrackEnergy(cur);
          const seen = new Map<string, boolean>(); // kind -> hasText (sticky-true)
          for (const tr of tracks) {
            for (const l of loadTrackLabels(cur, tr.name) ?? []) {
              seen.set(l.kind, (seen.get(l.kind) ?? false) || l.w !== "");
            }
          }
          // review marks (lib/fst/marks.ts) ride the same lanes as one extra kind per set
          for (const ms of listMarkSets(cur.projectId)) seen.set(markKind(ms.set), true);
          const kinds = [...seen].map(([kind, hasText]) => ({ kind, hasText }));
          sendJson("/vocab", { kinds });
        } else if (url.pathname === "/labels") {
          // Per-track labeling (word|silence|noise), lifted to SEQUENCE time so it aligns
          // with /peaks?track=N. ?combined=1 rolls every track up into one labeling (word
          // union, silence INTERSECTION — see combineLabelings) for the fold lane. Whole
          // timeline, filtered to [s0,s1]. Empty if no labeling file yet.
          const s0 = parseFloat(query("/labels", "s0") ?? "0");
          const s1 = parseFloat(query("/labels", "s1") ?? "1e9");
          const allTracks = await ensureTrackEnergy(cur);
          // ?ref= scopes to that sequence's tracks, in its lane order (= /peaks' sourcesForRef,
          // so ?track=N is the same mic on both). A comp playing from two sequences
          // used to index ALL tracks — the narration ref's lane 0 drew the host's labels —
          // and the combined fold labeling intersected the narrator into the interview's
          // silence. One sequence (or an unknown / standalone ref): all tracks, as before.
          const refParam = query("/labels", "ref");
          const refSeq = refParam && cur.project.sequences.length > 1 ? cur.project.sequences.find((sq) => sq.mediaRef.id === refParam) : undefined;
          const speakerOf = (t: ResolvedProject["tracks"][number]) => t.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
          // index-aligned with the lanes: a lane with no energy track stays a hole (empty labels)
          const lanes: ((typeof allTracks)[number] | undefined)[] = refSeq
            ? refSeq.tracks
                .filter((t) => cur.trackPcmById.has(t.mediaRef.id))
                .map((t) => allTracks.find((te) => te.speakerId === speakerOf(t)))
            : allTracks;
          if (query("/labels", "combined") === "1") {
            const tracks = lanes.filter((te): te is (typeof allTracks)[number] => !!te);
            const lifted = tracks.map((tr) => labelsToSequence(cur.project, tr, loadTrackLabels(cur, tr.name) ?? []));
            // review marks are appended AFTER the roll-up (display only; they are not tiles)
            const marks = tracks.flatMap((tr) => labelsToSequence(cur.project, tr, markLabels(cur.projectId, tr.name)));
            const all = [...combineLabelings(lifted), ...marks];
            const labels = all.filter((l) => l.end >= s0 && l.start <= s1);
            sendJson("/labels", { combined: true, count: labels.length, labels });
          } else {
            const k = parseInt(query("/labels", "track") ?? "0", 10);
            const tr = lanes[k];
            const raw = tr ? loadTrackLabels(cur, tr.name) : null;
            if (!tr || !raw) {
              sendJson("/labels", { track: k, name: tr?.name ?? null, labels: [] });
            } else {
              const all = labelsToSequence(cur.project, tr, [...raw, ...markLabels(cur.projectId, tr.name)]);
              const labels = all.filter((l) => l.end >= s0 && l.start <= s1);
              sendJson("/labels", { track: k, name: tr.name, count: labels.length, labels });
            }
          }
        } else if (url.pathname === "/peaks") {
          const s0 = parseFloat(query("/peaks", "s0") ?? "0");
          const s1 = parseFloat(query("/peaks", "s1") ?? "0");
          const n = parseInt(query("/peaks", "n") ?? "800", 10);
          const mode: PeakMode = query("/peaks", "mode") === "rms" ? "rms" : "peak";
          const refTracks = sourcesForRef(cur, query("/peaks", "ref")); // segment's ref, or main sequence
          const trackStr = query("/peaks", "track"); // single source mic, for the stacked source panel
          if (trackStr != null && refTracks[+trackStr]) {
            const ts = refTracks[+trackStr];
            // &raw=1 → FILE PCM directly (label clock), skipping the scene taus — so a
            // redacted/silenced span still returns its underlying audio (the source-lane
            // "reveal" paints it under the mask while you adjust the edge). Mirrors the
            // /audition raw path; the client maps seq→raw via reality-schedule before asking.
            const win = query("/peaks", "raw")
              ? readMixWindow([ts.path], s0, s1, PEAKS_CACHE_SR)
              : readSeqWindow(ts.path, ts.taus, s0, s1, PEAKS_CACHE_SR);
            sendJson("/peaks", peaksFromArray(win, n, mode));
          } else {
            // Mixed envelope across the ref's tracks, each remapped to its own source time.
            sendJson("/peaks", peaksFromPcmRemapped(refTracks, s0, s1, n, mode));
          }
        } else if (url.pathname === "/spectro") {
          // Spectrogram cells for one source-lane tile — the /peaks sibling.
          // Same window model (source clock, same tile grid, `raw=1` for the
          // pre-edit reveal), different reduction: n x bands quantised dB bytes
          // instead of n [min,max] bins.
          //
          // Body is application/octet-stream, NOT json and NOT a png. Cells are
          // dB, so the palette and contrast live on the client and a repaint
          // needs no refetch; a png would cost a decode plus a resident RGBA
          // bitmap per tile. Measured ~1-8 ms/tile off the cached PCM
          // (scratch/spectro-bench.ts), which is why this computes per request
          // rather than pre-rendering.
          const s0 = parseFloat(query("/spectro", "s0") ?? "0");
          const s1 = parseFloat(query("/spectro", "s1") ?? "0");
          const n = parseInt(query("/spectro", "n") ?? "512", 10);
          const bands = parseInt(query("/spectro", "bands") ?? "128", 10);
          const refTracks = sourcesForRef(cur, query("/spectro", "ref"));
          const trackStr = query("/spectro", "track");
          let win: Float32Array;
          if (trackStr != null && refTracks[+trackStr]) {
            const ts = refTracks[+trackStr];
            win = query("/spectro", "raw")
              ? readMixWindow([ts.path], s0, s1, PEAKS_CACHE_SR)
              : readSeqWindow(ts.path, ts.taus, s0, s1, PEAKS_CACHE_SR);
          } else {
            win = readMixWindowRemapped(refTracks, s0, s1, PEAKS_CACHE_SR);
          }
          const cells = spectroFromArray(win, PEAKS_CACHE_SR, n, bands);
          send("application/octet-stream", Buffer.from(cells.buffer, cells.byteOffset, cells.length));
        } else if (url.pathname === "/blendpeaks") {
          const s0 = parseFloat(query("/blendpeaks", "s0") ?? "0");
          const s1 = parseFloat(query("/blendpeaks", "s1") ?? "0");
          const n = parseInt(query("/blendpeaks", "n") ?? "800", 10);
          const refTracks = sourcesForRef(cur, query("/blendpeaks", "ref"));
          // One PCM window per track, each remapped to its OWN source time, then
          // blended. Every window covers the same span [s0,s1], so sample index i
          // aligns across tracks (the blend math relies on this). Returns
          // BlendBin[] = [min, max, per-track energy fractions] — the fracs drive
          // the speaker-colour blend in the fold lane.
          const bmode: PeakMode = query("/blendpeaks", "mode") === "rms" ? "rms" : "peak";
          const windows = refTracks.map((ts) => readSeqWindow(ts.path, ts.taus, s0, s1, PEAKS_CACHE_SR));
          sendJson("/blendpeaks", blendPeaksFromArrays(windows, n, bmode));
        } else if (url.pathname === "/audio") {
          // composition-time window → assembled WAV (kept slices + silence)
          const compName = query("/audio", "comp") ?? cname(cur.defaultComp);
          const c0 = parseFloat(query("/audio", "c0") ?? "0");
          const c1 = parseFloat(query("/audio", "c1") ?? "0");
          scopeTo(cur, compName); // over twins: the sequence this comp plays
          const comp = pickComp(cur.project, compName);
          if (!comp) {
            res.writeHead(404);
            res.end("no such comp");
            return;
          }
          await ensureCompSourced(cur, comp); // ensure refs sourced before assembling audio
          const segments = deriveViewSegments(comp, { threshold: 5, refName: cur.refName });
          send("audio/wav", renderCompWindow(cur, segments, c0, c1));
        } else if (url.pathname === "/audition") {
          // raw source window → WAV (cut audition / source-lane play); s0/s1 in the ref's coordinate.
          // &track=i mixes ONE constituent track (the client preview-mixer's per-lane fetch);
          // absent → the all-tracks premix (unchanged — legacy source-lane play / cut audition).
          const s0 = parseFloat(query("/audition", "s0") ?? "0");
          const s1 = parseFloat(query("/audition", "s1") ?? "0");
          const refTracks = sourcesForRef(cur, query("/audition", "ref"));
          const trackStr = query("/audition", "track"); // single constituent lane, for client preview-mix
          if (trackStr != null && refTracks[+trackStr]) {
            // Single track → unattenuated (readSeqWindow applies no 1/√N); the client folds
            // the mix scale into its own per-lane GainNodes. Same primitive /peaks?track= uses.
            // &raw=1 skips the scene taus and reads the FILE PCM directly (label clock) — the
            // immutable page substrate of client reality playback (Handoff C): the client applies
            // the scene itself (seq→raw mapping in reality-schedule.ts), so these bytes never
            // change under any edit. readMixWindow zero-fills past EOF like the scene path.
            const ts = refTracks[+trackStr];
            let pcm: Float32Array;
            if (query("/audition", "raw")) {
              pcm = readMixWindow([ts.path], s0, s1, PEAKS_CACHE_SR);
              // Fixed-length like readSeqWindow: a page wholly past EOF must still be a
              // full zero window (a 0-sample WAV fails decodeAudioData client-side).
              const count = Math.floor(s1 * PEAKS_CACHE_SR) - Math.max(0, Math.floor(s0 * PEAKS_CACHE_SR));
              if (pcm.length < count && count > 0) {
                const padded = new Float32Array(count);
                padded.set(pcm);
                pcm = padded;
              }
            } else {
              pcm = readSeqWindow(ts.path, ts.taus, s0, s1, PEAKS_CACHE_SR);
            }
            send("audio/wav", encodeWav16(pcm, PEAKS_CACHE_SR));
          } else {
            // All-tracks premix — byte-identical to the pre-change handler.
            send("audio/wav", encodeWav16(readMixWindowRemapped(refTracks, s0, s1, PEAKS_CACHE_SR), PEAKS_CACHE_SR));
          }
        } else if (url.pathname === "/edit-state") {
          // Eventually-consistent handshake. Default: resolves once the latest write
          // is APPLIED in memory (cur is fresh — the client refreshes /doc +
          // /lint here, seconds before the Descript POST lands). ?settled=1: also
          // awaits the relint tail AND the persist chain — the durable barrier (the
          // client's late save-failure watcher, test drains, /reload).
          if (query("/edit-state", "settled")) {
            await writeChain.catch(() => {});
            await persistChain.catch(() => {});
          } else {
            await appliedFront.catch(() => {});
          }
          // `undo` here stays the SNAPSHOT depth — the Playwright drain uses it as its
          // "is the fixture pristine" oracle, and it is still a real count of a real thing
          // (one entry per in-session write). There is no `redo` counterpart: the redo stack
          // is gone, and redo's availability is a log question. `avail` is what the UI gates
          // on. Note this route awaits the APPLY barrier, not the recording tail, so on a
          // just-landed write `avail` can be one row behind; the `avail` SSE poke fired after
          // the row is written is the authoritative one.
          sendJson("/edit-state", { ...stackDepths(cur.projectId), avail: editAvail(cur), last: lastWrite, health });
        } else if (
          url.pathname === "/edit/trim" ||
          url.pathname === "/edit/redact" ||
          url.pathname === "/edit/restore" ||
          url.pathname === "/edit/cut" ||
          url.pathname === "/edit/merge" ||
          url.pathname === "/edit/remove-taus" ||
          url.pathname === "/edit/absorb" ||
          url.pathname === "/edit/resolve-slivers" ||
          url.pathname === "/edit/trim-silence" ||
          url.pathname === "/edit/remove-pool" ||
          url.pathname === "/edit/spread" ||
          url.pathname === "/edit/delete-range" ||
          url.pathname === "/edit/revert" ||
          url.pathname === "/undo" ||
          url.pathname === "/redo"
        ) {
          // ── Write endpoints — only with --allow-write, and only on the edited fixture.
          if (!allowWrite) {
            sendError(405, { error: "writes disabled — start fst-serve with --allow-write" });
            return;
          }
          // The return gate stopped this project on load: no write until it is understood.
          if (cur.returnGate) {
            sendError(409, { error: `${cur.returnGate.message.split("\n")[0]} Edits are refused until the project is reloaded with the stored text explained (or the server started with --no-return-gate).` });
            return;
          }
          // Frozen while the Descript session is unusable — an edit that can't
          // persist would only get applied and then reverted.
          checkHealth();
          if (!health.ok) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: health.reason }));
            return;
          }
          if (req.method !== "POST") {
            res.writeHead(405);
            res.end("POST only");
            return;
          }
          // Draining for a restart: refuse cleanly (retryable) rather than start a write
          // this process won't be alive to finish. The already-in-flight ones DO finish —
          // beginShutdown waits for them.
          if (quitting) {
            sendError(503, { error: "server is restarting — retry in a moment" });
            return;
          }
          // Held until this write has been ANSWERED (see inflightWrites). Released on the
          // response's own `close`, which covers every exit path uniformly — the early 400s,
          // the enqueue-time 409, the deferred optimistic reply, a client abort. By the time
          // any response goes out, writeChain already carries this write's task (it is
          // reassigned synchronously, before the reply), so the drain keeps waiting on the
          // task itself; this counter only has to cover the earlier gap.
          inflightWrites++;
          let writeReleased = false;
          res.on("close", () => {
            if (!writeReleased) {
              writeReleased = true;
              inflightWrites--;
            }
          });
          try {
            // Parse + validate first (may 400 early, off the write chain).
            let action: "undo" | "redo" | "commit";
            let e: FstEdit | null = null;
            // Optimistic-apply compare-and-set (frontend-migration Chunk 2, spec B4). A client
            // that applied the edit LOCALLY sends the confirmed head seq it applied against as
            // `{baseSeq}`. Present → this is an optimistic write: we CAS against the current head
            // (409 if it moved) and, instead of the fire-and-forget {queued} response, reply with
            // this write's post-apply {seq,hash} so the client's confirm compares against it.
            // Absent (legacy page, undo/redo, spread/remove-pool) → the unchanged Chunk 1 path.
            let baseSeq: number | null = null;
            // remove-pool: batch-apply one reviewed filler pool (FST chip) in ONE commit.
            // The edits are computed INSIDE the queued task, against the head the batch
            // will actually apply to (a prior in-flight edit may still be committing).
            let poolReq: { comp: string; pool: FillerPool; conf?: "high" | "rescued" | "low" } | null = null;
            // spread: de-overlap crosstalk (paired silence at phrase edges on both
            // tracks + comp renumber + full cascade — see lib/spread-edits.ts).
            // Like remove-pool, the edits are computed INSIDE the queued task
            // against the head the batch will actually apply to.
            let spreadReq: { first: string; second: string; s0: SeqT; s1: SeqT; overlap?: number; gap?: number } | null = null;
            // delete-range: the marquee selection. Comp form deletes a comp-time range
            // (splitting clips as needed); track form silences a sequence-time range on
            // one lane. Both compute + apply inside the task as ONE batch/undo unit.
            let rangeReq: RangeReq | null = null;
            // revert (slice 3): compensating edit for one action-log entry, by entry id.
            // Computed at APPLY time against the settled head (never precomputed — the
            // guard has to consult the live doc anyway; see lib/fst/revert.ts).
            let revertReq: { id: string } | null = null;
            // resolve-slivers: every open sliver in one comp, each by its plan (absorb / delete
            // / dismiss / leave) — computed inside the task against the settled head.
            let sliversReq: { comp: string } | null = null;
            // trim-silence: ONE planned gap (s0/s1/run name it — the tau-silence row's identity)
            // or, without a span, every un-dismissed gap in the comp as one commit. Planned
            // inside the task against the settled head, like resolve-slivers.
            let silenceReq: { comp: string; s0?: number; s1?: number; run?: [number, number] } | null = null;
            // The comp the user was WORKING IN when they made this edit (the client
            // stamps it on every /edit/ body) — every new action-log row scopes to it,
            // so History reads "what I did while working on this comp" (owner call).
            let reqComp: string | undefined;
            // a batch's write (EditCommon.defer): no finding diff, no relint in its tail
            let deferLint = false;
            // A refused body: the route's 400, before anything is queued.
            const reject400 = (r: Refusal): void => sendError(400, r);
            if (url.pathname === "/undo" || url.pathname === "/redo") {
              action = url.pathname === "/undo" ? "undo" : "redo";
              // ⌘Z is an optimistic write like any other now: the client applies the revert
              // plan `avail` shipped and sends the head seq it applied against, so this write
              // CASes and answers {seq,hash} for the confirm instead of {queued}. A body
              // without baseSeq (the old client, the CLI, a curl) still takes the round-trip
              // path — the branch below is the only thing that changes.
              const common = readEditCommon(await readJsonBody(req).catch(() => ({}) as Record<string, unknown>));
              if (common.baseSeq !== undefined) baseSeq = common.baseSeq;
              if (common.comp !== undefined) reqComp = common.comp;
              scopeTo(cur, reqComp); // over twins: undo within the sequence the comp plays
            } else {
            action = "commit";
            const body = await readJsonBody(req);
            const common = readEditCommon(body);
            if (common.baseSeq !== undefined) baseSeq = common.baseSeq;
            if (common.comp !== undefined) reqComp = common.comp;
            deferLint = common.defer === true;
            scopeTo(cur, reqComp); // over twins: the edit acts within the sequence its comp plays
            const defComp = cname(cur.defaultComp);
            if (url.pathname === "/edit/trim") {
              const { comp, tauId, edge, toSrcTime: src, toCompTime } = readTrim(body, defComp);
              // The UI sends the new edge in the clip's ref coordinate (toSrcTime); accept a
              // composition-time (toCompTime) too, mapping it through the targeted segment.
              let toSrcTime = src ?? NaN;
              if (Number.isNaN(toSrcTime) && toCompTime !== undefined) {
                const rc = pickComp(cur.project, comp);
                const seg = rc && deriveViewSegments(rc, { threshold: 5 }).find((s) => s.type === "kept" && s.tauId === tauId);
                if (seg && seg.type === "kept") {
                  toSrcTime = seg.sourceStart + (toCompTime - seg.outStart) * seg.speed;
                }
              }
              if (!tauId || Number.isNaN(toSrcTime)) {
                reject400({ error: "trim needs {comp, tauId, edge, toSrcTime|toCompTime}" });
                return;
              }
              e = { op: "trim", comp, tauId, edge, toSrcTime };
            } else if (url.pathname === "/edit/cut") {
              // excise an interior span (a free-standing filler) from a comp clip.
              // tauId is a hint only — cuts queue behind other edits, so the clip is
              // re-resolved by span at apply time (see CutSpec.tauId). refId is the span's
              // clock (the row's clip ref) — keeps the span fallback on its own sequence when
              // the comp plays from two (CutSpec.refId).
              const c = readCut(body, defComp);
              if (refused(c)) {
                reject400(c);
                return;
              }
              e = { op: "cut", comp: c.comp, tauId: c.tauId, refId: c.refId, s0: asRef(c.s0), s1: asRef(c.s1) }; // the /edit/cut contract: the clip's own clock
            } else if (url.pathname === "/edit/merge") {
              // Collapse a contiguous run to one tau (tau-contiguous-split's resolve).
              // Only the run HEAD is sent: extent is re-derived from the live comp at apply
              // time, so a row that has since widened merges the whole run, and a row whose
              // seam is gone throws rather than merging something adjacent.
              const m = readMerge(body, defComp);
              if (refused(m)) {
                reject400(m);
                return;
              }
              e = { op: "merge", comp: m.comp, headTauId: m.headTauId };
            } else if (url.pathname === "/edit/remove-taus") {
              // Batch delete whole clips by id (the tau-suspect-sliver "Remove all"). Ids
              // only: the caller has been removing rows one at a time, so any comp time it
              // could send is stale by construction. Already-gone ids are skipped by the
              // builder, so a partly-done list still applies.
              const rt = readRemoveTaus(body, defComp);
              if (refused(rt)) {
                reject400(rt);
                return;
              }
              e = { op: "remove-taus", comp: rt.comp, tauIds: rt.tauIds };
            } else if (url.pathname === "/edit/absorb") {
              // Dissolve a sliver into a neighbour (the length-PRESERVING tau-suspect-sliver
              // resolve). The client posts the offer /lint computed — the two silence gates
              // live there, next to the labeling, and are not re-run here. The builder still
              // refuses a stale offer: both taus must still be live clips, and the trim's own
              // outward bound is evaluated against the current comp.
              const a = readAbsorb(body, defComp);
              if (refused(a)) {
                reject400(a);
                return;
              }
              e = { op: "absorb", comp: a.comp, sliverTauId: a.sliverTauId, tauId: a.tauId, edge: a.edge, toSrcTime: a.toSrcTime };
            } else if (url.pathname === "/edit/redact") {
              // /edit/redact — silence one track over [s0,s1] (the bleeding-word span).
              const r = readRedact(body);
              if (refused(r)) {
                reject400(r);
                return;
              }
              // The source-panel cut-line drag sends SEQUENCE time (coord:"sequence"); the
              // lint mute row sends source time (no coord). seqCoord makes the
              // builder resolve the tau by sequence position — correct across spacers/offsets.
              const { speaker, trackMediaRefId, s0, s1, seqCoord } = r;
              e = seqCoord
                ? { op: "redact", speaker, trackMediaRefId, s0: asSeq(s0), s1: asSeq(s1), seqCoord }
                : { op: "redact", speaker, trackMediaRefId, s0: asTrack(s0), s1: asTrack(s1), seqCoord };
            } else if (url.pathname === "/edit/restore") {
              // inverse of redact — bring back part of a silenced span (SEQUENCE time always:
              // it's only ever the source-panel removed-band drag).
              const r = readRestore(body);
              if (refused(r)) {
                reject400(r);
                return;
              }
              e = { op: "restore", speaker: r.speaker, trackMediaRefId: r.trackMediaRefId, s0: asSeq(r.s0), s1: asSeq(r.s1) }; // the /edit/restore contract: sequence time
            } else if (url.pathname === "/edit/remove-pool") {
              const rp = readRemovePool(body, defComp);
              if (refused(rp)) {
                reject400(rp);
                return;
              }
              poolReq = rp;
            } else if (url.pathname === "/edit/spread") {
              const sp = readSpread(body);
              if (refused(sp)) {
                reject400(sp);
                return;
              }
              spreadReq = sp;
            } else if (url.pathname === "/edit/delete-range") {
              const dr = readDeleteRange(body, defComp);
              if (refused(dr)) {
                reject400(dr);
                return;
              }
              rangeReq = dr;
            } else if (url.pathname === "/edit/revert") {
              const rv = readRevert(body);
              if (refused(rv)) {
                reject400(rv);
                return;
              }
              revertReq = rv;
            } else if (url.pathname === "/edit/resolve-slivers") {
              sliversReq = { comp: text(body.comp, defComp) };
            } else if (url.pathname === "/edit/trim-silence") {
              silenceReq = readTrimSilence(body, defComp);
            }
            } // end commit-case parse
            // Divergence backstop for the three REVERSING writes (⌘Z, ⌘⇧Z, ↩). Each picks its
            // target from the log re-read off disk and inverts it against the in-memory project,
            // so once a foreign commit has moved the head those two describe different documents
            // — see staleHeadRefusal. Refuse up front rather than computing a revert against a
            // stale base. 409 (the same "head moved" family as the CAS reject) so the client's
            // error path reads naturally; the message says what to do. Ordinary forward edits are
            // NOT blocked here — the client's modal already stops the UI, and a forward edit
            // carries no dependency on the log.
            // Over sequence twins, a comp that can't tell which twin it edits (it plays both, or
            // neither) takes no edit: a track-level one would act on the wrong twin.
            if (cur.scopeProblem) {
              sendError(409, { error: cur.scopeProblem });
              return;
            }
            const reversal: ReversalKind | null = action !== "commit" ? action : revertReq ? "revert" : null;
            const stale = reversal ? staleHeadRefusal(reversal, headDivergenceReported) : null;
            if (stale) {
              sendError(409, { error: stale, seq: cur.seq, hash: headHash(cur) });
              return;
            }
            // Fire-and-forget: enqueue the write on the serialized chain and respond NOW.
            // The task APPLIES in memory (the slow CPU part — alignment cascade), signals
            // appliedFront so the client's /edit-state resolves and the UI refreshes,
            // queues the Descript POST on the persist chain, then relints in its tail.
            // The client refreshes seconds before the save lands; a late save failure
            // reverts the head and surfaces via /edit-state?settled=1 (see queuePersist).
            // `let`: the revert branch re-labels it `revert:<op>` once the entry is
            // looked up (below), so History reads which op was reverted.
            let op =
              action === "commit"
                ? poolReq
                  ? `remove-pool:${poolReq.pool}${poolReq.conf ? `:${poolReq.conf}` : ""}`
                  : spreadReq
                    ? `spread:${spreadReq.first}→${spreadReq.second}`
                    : rangeReq
                      ? rangeReq.kind === "comp"
                        ? "delete-range"
                        : "silence-range"
                      : revertReq
                        ? "revert"
                        : sliversReq
                          ? "resolve-slivers"
                          : silenceReq
                            ? "trim-silence"
                            : e!.op
                : action;
            // Compare-and-set for an optimistic write (B4): the client applied against
            // `baseSeq`; if the head has moved since (another tab, an external commit, or a
            // prior in-flight edit already applied), reject with 409 + the current {seq,hash}
            // and do NOT apply. The client drops its optimism, refetches /doc, and re-renders —
            // it never rebases onto a foreign head (the merge-desync class). Synchronous, before
            // the response and before queueing, so it reads the true current head.
            const optimistic = baseSeq !== null;
            if (baseSeq !== null && baseSeq !== cur.seq) {
              sendError(409, { error: "head moved", seq: cur.seq, hash: headHash(cur), baseSeq });
              return;
            }
            const prior = writeChain;
            let release!: () => void;
            writeChain = new Promise<void>((r) => (release = r));
            let releaseApplied!: () => void;
            appliedFront = new Promise<void>((r) => (releaseApplied = r));
            // Non-optimistic (Chunk 1) writes respond NOW (fire-and-forget); optimistic writes
            // defer the response to the finally below so it can carry the post-apply {seq,hash}
            // the client confirms against.
            const queued: EditReply = { ok: true, queued: true, op };
            if (!optimistic) send("application/json", JSON.stringify(queued));
            void (async () => {
              let stats: RemoveFillersStats | null = null;
              let spreadStats: SpreadStats | null = null;
              let sliverStats: ResolveSliversStats | null = null;
              let silenceStats: { applied: number; saved: number } | null = null;
              let spreadSpacers: { first: string; second: string } | null = null;
              // When this write is the REVERT of a spread, the plan that revert removed —
              // stamped onto the new row as `spreadRedo` so reverting IT re-inserts the
              // silence (redo). Its lanes describe the comp-clip shift instead, and would
              // re-cut composition spans; see computeRevert's spreadRedo branch.
              let revertedSpread: SpreadRecord | null = null;
              let revertedRowId: string | null = null;
              let revertedVia: "undo" | "redo" | null = null;
              let did = false;
              let casRejected = false;
              let before: Issue[] | null = null;
              // Slice 0 capture: the pre-edit project + the exact applied Edit[] batch —
              // the action log derives its per-lane bands from these in the tail. Undo/redo
              // fill both in too (3e3d894): each reverses one row through computeRevert and is
              // itself recorded as a row, which is what lets the next press reverse IT.
              let preProject: ResolvedProject | null = null;
              let appliedEdits: Edit[] | null = null;
              let seqAtApply = 0;
              let genAtApply = 0;
              // Set once the relint has run — the resolved-diff branch needs it BEFORE recording
              // (it diffs against it), everything else relints after, and nothing relints twice.
              let relinted = false;
              // Per-phase timings (docs/edit-latency.md): queue-wait, apply, relint.
              // One log line per edit — the ground truth for the latency work.
              const tQueued = Date.now();
              let tStart = 0;
              let tApplied = 0;
              try {
                await prior.catch(() => {});
                tStart = Date.now();
                did = true;
                // A read for another comp may have re-scoped while this write queued: back to its own.
                scopeTo(cur, reqComp);
                // Atomic compare-and-set (B4). The enqueue-time check at :1973 read the head
                // BEFORE this write queued behind `prior`; a prior queued-but-unapplied write may
                // have advanced it since (advanceHead runs at apply time, inside this serialized
                // task — cur.seq only moves here). Re-check now that all prior applies have settled:
                // this is the true CAS the optimistic design rests on. If the head moved, 409 with
                // the current {seq,hash} and do NOT apply (same reject shape as the enqueue check);
                // the client drops optimism + refetches, never rebasing onto a foreign head. Without
                // this, an optimistic edit admitted while a prior write was queued would apply on the
                // advanced head, and its post-apply hash would falsely mismatch the client's local
                // prediction — firing the permanent tripwire and disabling a working op (cry-wolf).
                if (optimistic && baseSeq !== cur.seq) {
                  casRejected = true;
                  did = false;
                } else preProject = cur.project; // pre-edit state the applied batch was built against
                if (casRejected) {
                  /* rejected — nothing applies */
                } else if (action === "undo" || action === "redo") {
                  // Undo/redo are NOT a second mechanism any more: each reverses one row of the
                  // action log through the same computeRevert the ↩ button uses, and records
                  // itself as a row (`reverts` + `via`). That is what makes the log a complete
                  // record — before this, undo wrote a zero-lane row that said something
                  // happened without saying what, so it could never be reversed in turn.
                  //
                  // The in-memory undo stack survives as a FALLBACK, not a peer, and only in
                  // the undo direction: it can reverse a write predating the log's slice-0
                  // coverage, which carries no bands to invert. It no longer owns the
                  // zero-lane class — setSceneEffects and addComposition carry a stored
                  // `inverse` on their row now (blocker 2), so the log describes them too.
                  // Redo has no fallback at all: nothing predating the log can be redone,
                  // since redo means reversing an undo the log itself recorded.
                  // Log first, snapshot when the log has nothing to offer.
                  const log = scopedLog(cur, readResolved(cur.projectId)); // over twins, this twin's rows only
                  const target = action === "undo" ? newestUndoable(log) : newestRedoable(log);
                  // computeEditorRevert = computeRevert + the re-join of the clips an undone
                  // track silence had split; the row is recorded from the revert alone
                  // (laneEdits) — lib/fst/editor-revert.ts says why.
                  const plan = target ? editorRevert(cur.project, target, log) : null;
                  if (target && plan?.ok) {
                    op = `revert:${target.op}`;
                    revertedRowId = target.id ?? null;
                    revertedVia = action === "undo" ? "undo" : "redo";
                    revertedSpread = target.spread ?? null;
                    applyBatchEdits(cur, plan.edits);
                    appliedEdits = plan.laneEdits;
                    did = true;
                  } else if (!target) {
                    // Nothing in the log to reverse. For undo that can still mean a write
                    // predating the log's coverage (rows recorded before slice 0 carry no
                    // `applied`) — snapshot. For redo it means exactly nothing: a redoable row
                    // is by definition one the log recorded, so an empty answer is a no-op.
                    // Not over twins: the snapshot's top may be a write made in the other twin.
                    did = action === "undo" && !cur.twins ? applyUndo(cur) : false;
                  } else {
                    // The log HAS a target and computeRevert refused it. Do NOT quietly fall
                    // back to the snapshot: the snapshot's top is whatever the last write was,
                    // which is not necessarily this target, so using it silently reverses
                    // something else. Observed 2026-07-29 — the fallback popped the snapshot
                    // pushed by the PREVIOUS undo, so a second ⌘Z redid the first instead of
                    // undoing the next edit, with no diagnostic. Surface the reason instead —
                    // WITH the target row's identity, since undo picks its own target and a
                    // bare code-path reason gets read against whatever History was showing.
                    throw new Error(reversalRefusal(action, target, plan && !plan.ok ? plan.reason : undefined));
                  }
                }
                else if (poolReq) {
                  // Compute against the settled head; ignores from .fst-ignores/ apply here,
                  // so "Ignore the keepers, Remove all the rest" is exact.
                  const { edits, stats: s } = computeRemoveFillerEdits(cur.project, {
                    compositionName: poolReq.comp,
                    projectId: cur.projectId,
                    pool: poolReq.pool,
                    conf: poolReq.conf,
                  });
                  stats = s;
                  if (edits.length > 0) {
                    applyBatchEdits(cur, edits);
                    appliedEdits = edits;
                  } else did = false; // nothing left in the pool — no snapshot, no commit
                } else if (spreadReq) {
                  // Expensive by design: every downstream word shifts by d, so the apply's
                  // alignment cascade and the persist's diff cover the whole tail.
                  const { edits, stats: s } = computeSpreadEdits(cur.project, spreadReq);
                  spreadStats = s;
                  applyBatchEdits(cur, edits);
                  appliedEdits = edits;
                  // Capture the two injected spacer taus NOW (post-apply) — the drift-proof
                  // revert locator (composition/other-spread edits can't move a track tau id).
                  spreadSpacers = findSpreadSpacers(cur.project, s.plan);
                } else if (rangeReq) {
                  // Computed against the settled head (like remove-pool/spread) so the
                  // range lands on exactly the timeline the user saw after prior edits.
                  const edits =
                    rangeReq.kind === "comp"
                      ? buildCompRangeDeleteEdits(cur.project, rangeReq)
                      : buildTrackRedactRangeEdits(cur.project, rangeReq).edits;
                  applyBatchEdits(cur, edits);
                  appliedEdits = edits;
                } else if (sliversReq) {
                  const tiles = await sliverTiles(cur);
                  const ignores = readIgnores(cur.projectId);
                  const { edits, stats: s, keeps } = computeResolveSliverEdits(cur.project, {
                    compositionName: sliversReq.comp,
                    tiles,
                    // same identity /lint marks rows ignored by
                    isIgnored: (s0, s1) => ignores.some((e) => sameFinding(e, { rule: "tau-suspect-sliver", s0, s1 })),
                    // the rule's pause verdict, from the labels /lint reads: a piece of a pause is
                    // info already, so it gets no dismissal
                    labelsFor: (name) => loadTrackLabels(cur, name),
                  });
                  sliverStats = s;
                  // Harmless silences become dismissals — local review state, recorded the same
                  // way the panel's own Ignore does, so they sit behind the "ignored" chip.
                  for (const k of keeps) addIgnore(cur.projectId, { ...k, raw: rawForFinding(cur.project, k.rule, k.s0, k.s1), comp: sliversReq.comp });
                  if (edits.length > 0) {
                    applyBatchEdits(cur, edits);
                    appliedEdits = edits;
                  } else did = false; // nothing to edit (keeps alone are not a commit)
                } else if (silenceReq) {
                  const mix = await ensureEnergy(cur);
                  if (!mix) throw new Error("trim-silence: no energy for this project");
                  const rc = pickComp(cur.project, silenceReq.comp);
                  if (!rc) throw new Error(`trim-silence: no composition "${silenceReq.comp}"`);
                  const ignores = readIgnores(cur.projectId);
                  const plan = planSilence(rc.taus, mix, buildWordTimingMap(cur.project), {
                    // same identity /lint marks rows ignored by
                    isIgnored: (s0, s1, run) => ignores.some((e) => sameFinding(e, { rule: "tau-silence", s0, s1, run })),
                  });
                  let edits: Edit[];
                  if (silenceReq.s0 != null && silenceReq.s1 != null) {
                    const want = { rule: "tau-silence" as const, s0: silenceReq.s0, s1: silenceReq.s1, run: silenceReq.run };
                    const item = plan.items.find((it) => sameFinding({ rule: "tau-silence", s0: it.srcStart, s1: it.srcEnd, run: it.run }, want));
                    if (!item) throw new Error("that gap is no longer in the plan — relint and try again");
                    edits = item.edits;
                    silenceStats = { applied: 1, saved: item.saved };
                  } else {
                    edits = plan.edits;
                    silenceStats = { applied: plan.items.filter((it) => !it.ignored).length, saved: plan.saved };
                  }
                  if (edits.length > 0) {
                    applyBatchEdits(cur, edits);
                    appliedEdits = edits;
                  } else did = false;
                } else if (revertReq) {
                  // Compensating edit (slice 3): recompute against the settled head — the
                  // /lint verdict was advisory; THIS is the authoritative guard+apply, one
                  // code path (computeRevert). A failed guard throws → did:false, no apply.
                  const log = scopedLog(cur, readResolved(cur.projectId)); // over twins, this twin's rows only
                  const entry = log.find((x) => x.id === revertReq.id);
                  if (!entry) {
                    if (readResolved(cur.projectId).some((x) => x.id === revertReq.id))
                      throw new Error("revert: that row was made in the other sequence over these recordings — open a composition that plays it to revert it");
                    throw new Error("revert: entry not found (log rotated since?)");
                  }
                  op = `revert:${entry.op}`; // before persist/lastWrite/record — they all read op
                  revertedRowId = entry.id ?? null; // which row this reverses (ActionCommon.reverts)
                  revertedSpread = entry.spread ?? null;
                  const plan = editorRevert(cur.project, entry, log);
                  if (!plan.ok) throw new Error(reversalRefusal("revert", entry, plan.reason));
                  applyBatchEdits(cur, plan.edits);
                  appliedEdits = plan.laneEdits; // the row: the revert, not the re-join
                } else appliedEdits = applyFstEdit(cur, e!);
                // Skip all bookkeeping on a CAS reject — the doc is untouched, so leave lastWrite
                // and the persist chain exactly as the prior write left them.
                if (!casRejected) {
                  // Pre-edit findings (raw-stamped at their own detection time) for the
                  // resolved diff — invalidateDerived nulls the field, so capture first.
                  before = deferLint ? null : cur.lintIssues;
                  seqAtApply = cur.seq;
                  genAtApply = cur.persistGen;
                  if (did) {
                    invalidateDerived(cur);
                    queuePersist(cur, cur.rawDoc, op);
                  }
                  lastWrite = {
                    ok: true,
                    op,
                    did,
                    ...(stats ? { removed: stats.covered, seconds: stats.timeSaved } : {}),
                    ...(spreadStats ? { seconds: spreadStats.plan.d, spread: { pFirst: spreadStats.plan.pFirst as number, pSecond: spreadStats.plan.pSecond as number, d: spreadStats.plan.d } } : {}),
                    ...(sliverStats ? { slivers: { absorbed: sliverStats.absorbed, deleted: sliverStats.deleted, kept: sliverStats.kept, listen: sliverStats.listen } } : {}),
                    ...(silenceStats ? { silence: silenceStats } : {}),
                    ...stackDepths(cur.projectId),
                  };
                }
              } catch (err) {
                did = false;
                lastWrite = { ok: false, op, error: String((err as Error).message) };
                console.error(`[edit] ${url.pathname}`, err);
              } finally {
                tApplied = Date.now();
                releaseApplied(); // the head is final for this write — UI can refresh
                // Single tail poke for edit/undo/redo/batch — only when the head actually
                // advanced (did:false → no mirror change, per 09 §4). seq is already bumped
                // by advanceHead; lastWrite is the object just built above. Gate on a live
                // subscriber: advanceHead nulled headHash, so building this payload forces a
                // full-doc sha1 (~64ms on a ~9MB doc) — pure waste with no /events client
                // (headless --allow-write runs never open one).
                if (did && sseClients.size > 0) {
                  sseBroadcast("applied", {
                    seq: cur.seq,
                    hash: headHash(cur),
                    op,
                    stackDepths: stackDepths(cur.projectId),
                    lastWrite,
                  });
                }
                // Optimistic write: the deferred response, now carrying this write's post-apply
                // {seq,hash} (B4). The client compares hash against its local prediction — match
                // is a zero-repaint confirm; mismatch fires the tripwire. `did:false` means the
                // apply threw (the client's local apply had succeeded, so this IS a divergence):
                // 422 so the client rolls back + refetches server truth. headHash(cur) reuses the
                // hash the applied broadcast above just cached (advanceHead had nulled it).
                if (optimistic) {
                  if (did) {
                    const confirmed: EditReply = { ok: true, op, seq: cur.seq, hash: headHash(cur), ...stackDepths(cur.projectId) };
                    send("application/json", JSON.stringify(confirmed));
                  } else if (casRejected) {
                    // Lost the atomic CAS — the head advanced while this write waited behind a prior
                    // one. Same 409 reply the enqueue-time check sends: the client drops optimism +
                    // refetches (never rebases). Nothing was applied, so the doc is server-truth.
                    sendError(409, { error: "head moved", seq: cur.seq, hash: headHash(cur), baseSeq: baseSeq ?? undefined }); // never null here: a CAS reject is an optimistic write
                  } else {
                    sendError(422, { error: lastWrite?.error ?? "edit did not apply", seq: cur.seq, hash: headHash(cur) });
                  }
                }
              }
              // Tail: record this write's row, then relint. Still inside writeChain, so the next
              // write (and its recordResolved attribution) waits for a coherent lint state.
              //
              // RECORDING COMES FIRST. The row is the ground truth — the only record that this
              // write happened and the only thing that can reverse it — while the lint is state
              // derived from the document, recomputable at any time. Recording used to sit behind
              // an unconditional `await ensureLint`, which reaches the network (downloadMediaAudio
              // on a ~4-min JWT), inside a try whose catch logged one line and continued: a
              // transient failure there changed the document and wrote no row, which is the one
              // outcome an append-only log cannot absorb, and the leading explanation for the
              // `b3e24aed`→`9a42f8b5` revert that recorded nothing. The relint is now behind the
              // row, and the only thing recording still waits on is the lint a RESOLVED-diff row
              // genuinely needs (see below) — a reverting write waits on nothing at all.
              try {
                // Skip recording when a persist failure reverted this write's lineage
                // (persistGen moved) — the write no longer exists.
                if (did && cur.persistGen === genAtApply) {
                  const lanes = preProject && appliedEdits ? computeAppliedLanes(preProject, appliedEdits) : [];
                  // Ground comp cuts to track-source time (drift-proof revert; see AppliedLane.src).
                  if (preProject) attachSourceAnchors(preProject, lanes);
                  // No lanes does not mean nothing happened. The ops that replace no tau
                  // (setSceneEffects, addComposition — and now the reverts of those, which
                  // FST can reach since blocker 2) carry a stored inverse instead; a batch
                  // with neither is a hole and says so out loud rather than writing a row
                  // that records THAT something happened without recording WHAT.
                  const inverse =
                    lanes.length === 0 && preProject && appliedEdits ? computeInverseEdits(preProject, appliedEdits) : [];
                  let uninvertible: string | null = null;
                  // A spread carries its plan (SpreadRecord below) and reverts through it — its
                  // single stretchCompReferences edit yields no lanes by design, which is not a hole.
                  if (lanes.length === 0 && inverse.length === 0 && appliedEdits && appliedEdits.length > 0 && !spreadStats) {
                    warnUninvertible(op, appliedEdits);
                    uninvertible = uninvertibleReason(appliedEdits);
                  }
                  // One SpreadRecord, built once, so the resolved path and the manual path
                  // below cannot disagree about what a spread row carries.
                  const spreadRec: SpreadRecord | undefined =
                    spreadStats && spreadReq
                      ? {
                          first: spreadReq.first,
                          second: spreadReq.second,
                          pFirst: spreadStats.plan.pFirst,
                          pSecond: spreadStats.plan.pSecond,
                          d: spreadStats.plan.d,
                          ...(spreadSpacers ? { spacerIds: spreadSpacers } : {}),
                        }
                      : undefined;
                  let ids: string[] = [];
                  // A REVERTING write is never decomposed per re-opened finding — it reverses
                  // exactly ONE row, so it is exactly one row, carrying that row's COMPLETE
                  // lane set. Sending it through recordResolved instead was the multi-band redo
                  // bug: undoing a 2-band `apply-strikes` re-opened one `tau-strike` finding, so
                  // the row was written as a ResolvedEntry and `lanesForFinding` attributed only
                  // the band overlapping that finding's span — the other band, 2.3s away, was
                  // dropped from the record. Redo then inverted the truncated record and
                  // re-removed one band of two (measured 2026-07-29 on clone 4cd40fe7: 0.1701s
                  // of audio left in draft1 that the original edit had cut). Per-finding
                  // attribution is only sound for a FORWARD op, where one row = one finding's
                  // worth of edit and each is meant to be individually revertible.
                  //
                  // It is also the ONLY row shape that needs the relint: recordResolved diffs the
                  // pre-edit findings against the post-edit ones, so this branch — and only this
                  // branch — has to wait for `after`. A failure there is non-fatal by design: the
                  // write falls through to the manual row below, which carries the write's
                  // complete lane set and is therefore revertible, rather than nothing at all.
                  if (before && !revertedRowId) {
                    let after: Issue[] | null = null;
                    try {
                      after = await ensureLint(cur);
                      relinted = true;
                    } catch (err) {
                      console.error(`[relint] ${op}:`, err);
                    }
                    // The await above is a window in which a persist failure can revert this
                    // write's lineage — re-check before writing anything.
                    if (after && cur.persistGen === genAtApply) {
                      ids = recordResolved(cur, before, after, op, lanes, reqComp, { spread: spreadRec, sequence: preProject?.scope?.sequenceRefIds });
                    }
                  }
                  // A write that resolved no finding is a MANUAL action (trim, drag-redact,
                  // spread, range delete) — one row, no finding attached (slice 0). Undo/redo
                  // land here too, and always: the branch above is skipped for them
                  // (`!revertedRowId`), so this writes their row, carrying `reverts` + `via`.
                  if (ids.length === 0 && appliedEdits && cur.persistGen === genAtApply) {
                    // The lane's own comp when comp-level, else the comp the user was
                    // working in — one model: History rows belong to the working comp.
                    const mcomp = lanes.find((l) => l.comp)?.comp ?? reqComp;
                    // Same builder as the resolved branch above, with no finding attached —
                    // the `if` between them is now only about WHICH row this write is, not
                    // about how a row is shaped. `spread` carries the plan so revert can
                    // recompute the inverse (its applied lanes can't reconstruct an insert —
                    // see SpreadRecord); the reversal markers are the finding-less half of
                    // the builder's signature, unreachable from the resolved branch.
                    const entry = buildActionRow(
                      { op, at: new Date().toISOString(), lanes, comp: mcomp, sequence: preProject?.scope?.sequenceRefIds, spread: spreadRec },
                      null,
                      {
                        inverse,
                        ...(uninvertible ? { uninvertible } : {}),
                        ...(revertedSpread ? { spreadRedo: revertedSpread } : {}),
                        ...(revertedRowId ? { reverts: revertedRowId } : {}),
                        ...(revertedVia ? { via: revertedVia } : {}),
                      },
                    );
                    const logNow = addResolved(cur.projectId, [entry]);
                    ids = [entry.id!];
                    // The undo self-check (lib/fst/run-check.ts): when this undo leaves a whole
                    // CLI run undone, is the text back as it was before the run? Log only.
                    const runId = revertedRowId ? logNow.find((e) => e.id === revertedRowId)?.runStamp?.id : undefined;
                    if (runId) {
                      const check = selfCheckRun(cur.project, logNow, runId);
                      if (check.status === "mismatch") console.error(`[self-check-failed] ${op}: ${describeSelfCheck(check)} (expected if the sequence text was rewritten since the run)`);
                      else if (check.status === "ok") console.log(`[self-check] ${op}: ${describeSelfCheck(check)}`);
                    }
                  }
                  trackPendingActions(seqAtApply, ids);
                }
              } catch (err) {
                // RECORDING failed: the document changed and the log does not know it. This is
                // the one failure in the tail that is not recoverable by recomputation — a
                // relint can be re-run, a missing row cannot be reconstructed — so it does not
                // get to be a console line. Distinctive tag for the log, and a banner in the
                // client, because the correct response is human (check History, re-read the
                // doc), not automatic.
                console.error(`[record-failed] ${op}: document changed but NO History row was written —`, err);
                if (sseClients.size > 0)
                  sseBroadcast("record-failed", { op, seq: cur.seq, error: String((err as Error).message) });
              }
              // Availability moved: this write appended a row (a forward edit becomes undoable; an
              // undo becomes redoable and retires its target). Broadcast as soon as the ROW EXISTS
              // — never on the `applied` poke, which fires in the apply finally, before the row,
              // and so would report the pre-write answer and leave ⌘⇧Z dark right after the ⌘Z
              // that enabled it. It used to sit in the relint's finally instead, one network round
              // of transcription later; the payload now carries the undo/redo PLANS, and a client
              // holding no fresh plan round-trips ⌘Z, so every millisecond of that delay was a
              // window in which undo was slow. A reverting write (⌘Z itself) records without
              // waiting for anything, so consecutive ⌘Z presses stay on the fast path.
              if (did && sseClients.size > 0) sseBroadcast("avail", editAvail(cur));
              // Relint AFTER the row has landed. Derived state: a failure is a console line and a
              // stale lint cache the next /lint recomputes. Reverting writes reach the network
              // here for the first time, which is exactly the point — the row is already durable.
              try {
                if (did && !relinted && !deferLint) await ensureLint(cur);
              } catch (err) {
                console.error(`[relint] ${op}:`, err);
              } finally {
                console.log(
                  `   ⏱ ${op}: wait ${tStart - tQueued}ms · apply ${tApplied - tStart}ms · tail ${Date.now() - tApplied}ms (record+relint; see the lint line above)`,
                );
                release();
              }
            })();
          } catch (err) {
            console.error(`[edit] ${url.pathname}`, err);
            sendError(400, { error: String((err as Error).message) });
          }
        } else {
          res.writeHead(404);
          res.end("not found");
        }
      } catch (err) {
        console.error(`[500] ${url.pathname}`, err);
        res.writeHead(500);
        res.end(String((err as Error).message));
      }
    })();
  });

  // Node's default 5s keepAliveTimeout races clients that reuse connections after a
  // quiet spell (the playwright request context idles >5s between tests while a write
  // settles, then reuses the socket the server just closed → ECONNRESET). Long timeout
  // instead of keep-alive off: the viewer fires bursts of /peaks requests per redraw.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000; // must exceed keepAliveTimeout (node guards with it)

  // Edits apply in memory and persist in the background — a Ctrl-C right after an
  // edit would drop the pending Descript POST. Drain both chains, then exit; a second
  // signal force-quits. Nothing is handed to the next run: the undo stack is in-session
  // by design (the cross-run handoff it used to write is what made undo LOOK durable —
  // see the comment above undoStacks), and the durable record is the action log on disk. NOTE: this drain only runs if the
  // stop is a SIGNAL — Playwright's webServer teardown defaulted to SIGKILL, which
  // bypasses it entirely and killed in-flight persists; playwright.config.ts now sends
  // SIGTERM (gracefulShutdown) so test shutdowns reach this barrier too.
  //
  // Two things the old one-shot `Promise.allSettled([writeChain, persistChain])` missed,
  // both of which showed up as a killed edit under `tsx watch`:
  //   1. it SAMPLED the chains once. A write that arrived (or was still parsing its body)
  //      after that sample was never awaited — `inflightWrites` + the re-check loop below
  //      close that window.
  //   2. it exited as soon as the chains settled, without letting the deferred optimistic
  //      RESPONSE flush — process.exit destroys the socket, which is exactly the
  //      "502 + ERR_INCOMPLETE_CHUNKED_ENCODING" a mid-edit restart produced. The write
  //      counter is only released after the response has been written.
  // The listener stays open through the drain (reads keep working); new writes are refused
  // with a retryable 503 rather than started and abandoned.
  let quitting = false;
  let restartPending: string | null = null;
  /** Resolves only when nothing is applying, persisting, or waiting to respond. Re-checks
   *  after each settle: the chains are reassigned synchronously per write, so a chain that
   *  CHANGED while we awaited means more work arrived and the sample is stale. */
  async function waitQuiescent(): Promise<void> {
    for (;;) {
      const w = writeChain;
      const p = persistChain;
      await Promise.allSettled([w, p]);
      if (writeChain === w && persistChain === p && inflightWrites === 0) return;
      if (inflightWrites > 0) await new Promise((r) => setTimeout(r, 50)); // a write is mid-parse; don't spin
    }
  }
  function beginShutdown(reason: string): void {
    if (quitting) process.exit(1); // second signal — the operator asked twice
    quitting = true;
    console.log(`\n   ${reason} — finishing background saves… (again to force quit)`);
    const t0 = Date.now();
    // No deadline, on purpose: the hard requirement is that a restart never kills an
    // in-flight write, so a slow drain WAITS and says so instead of force-quitting.
    const nag = setInterval(() => {
      console.warn(`   still draining after ${Math.round((Date.now() - t0) / 1000)}s (${inflightWrites} write(s) in flight) — not exiting until they finish`);
    }, 10_000);
    nag.unref();
    void waitQuiescent().then(() => {
      clearInterval(nag);
      server.close();
      process.exit(0);
    });
  }
  /** POST /restart: exit once quiescent so the supervisor (launchd KeepAlive) respawns us
   *  on the new code. Deferred, never immediate, when a write is still in flight. */
  function requestRestart(by: string): { deferred: boolean; inflight: number } {
    const inflight = inflightWrites;
    if (restartPending) return { deferred: true, inflight };
    restartPending = by;
    sseBroadcast("restarting", { by, inflight });
    beginShutdown(`restart requested by ${by}`);
    return { deferred: inflight > 0, inflight };
  }
  // ── idle auto-restart ────────────────────────────────────────────────────────
  // A pending stale-code restart applies itself once nobody has used FST for a
  // while, instead of waiting for a human to pick the moment. Event-driven, not a
  // poll: markStale arms one timer, and each firing either restarts (through the
  // same requestRestart drain path — never under an in-flight write) or re-arms
  // for when the idle window could next be satisfied. Activity does not touch the
  // timer at all (the firing re-reads lastActivity), so the request hot path pays
  // nothing and an idle process holds one unref'd timer, no wakeups.
  //
  // "Idle" = no requests except /edit-state + /status (see the lastActivity bump)
  // AND no client interaction pings (POST /activity — a tab where someone is
  // reading or listening makes no other requests). No connected tabs at all needs
  // only a short grace: nobody can be interrupted.
  const IDLE_RESTART_MS = 3 * 60_000;
  const IDLE_RESTART_NO_TABS_MS = 30_000;
  let idleRestartTimer: NodeJS.Timeout | null = null;
  const idleRestartCheck = (): void => {
    idleRestartTimer = null;
    if (stale === null || quitting || restartPending !== null) return;
    const idle = Date.now() - lastActivity;
    const target = sseClients.size === 0 ? IDLE_RESTART_NO_TABS_MS : IDLE_RESTART_MS;
    if (idle >= target && inflightWrites === 0) {
      console.log(`   stale code + idle ${Math.round(idle / 1000)}s (${sseClients.size} tab(s)) — applying pending restart`);
      requestRestart("idle-auto");
      return;
    }
    // Not idle enough (or a write mid-flight) — sleep until the window could close.
    idleRestartTimer = setTimeout(idleRestartCheck, Math.max(target - idle, 5_000));
    idleRestartTimer.unref();
  };
  idleRestartPoke = () => {
    if (idleRestartTimer !== null) return; // already armed; firings self-correct
    idleRestartTimer = setTimeout(idleRestartCheck, 1_000);
    idleRestartTimer.unref();
  };
  if (stale !== null) idleRestartPoke(); // code changed during boot/load — don't miss it
  const gracefulExit = (): void => beginShutdown("stopping");
  process.on("SIGINT", gracefulExit);
  process.on("SIGTERM", gracefulExit);

  server.listen(port, LISTEN_HOST, () => {
    const u = `http://127.0.0.1:${port}/`;
    console.log(`\n   Folded Source Timeline (TS) → ${u}`);
    console.log(`   comp: "${cname(cur.defaultComp)}"  ·  ${projectList.length} projects in picker  ·  Ctrl-C to stop`);
    console.log(
      allowWrite
        ? `   ✎ EDITING ENABLED (--allow-write) — drag clip edges to trim / redact; all edits hit project ${cur.projectId}`
        : `   read-only (pass --allow-write to enable inline trim / redact editing)`,
    );
    console.log(`   code changes: apply at the next idle moment, or now with \`curl -X POST ${u}restart\` (never under an in-flight edit)`);
    // Collect the audio cache once per boot. Peaks/preview reads keep the current episode's
    // entries warm, so what goes is last project's residue. Cheap (one readdir+stat
    // pass) and safe mid-session — a dropped .f32 just re-decodes on next touch.
    try {
      const t = trimAudioCache();
      if (t.bytesFreed > 0) {
        console.log(
          `   audio cache: freed ${(t.bytesFreed / 1e9).toFixed(2)} GB ` +
            `(${t.victims.length} files) → ${(t.bytesAfter / 1e9).toFixed(2)} GB`,
        );
      }
      if (t.capHeldByLiveSet) console.log(`   audio cache: over cap, but everything left is in active use`);
    } catch {
      /* never block boot on GC */
    }
    // Open the browser ONCE per session, not on every restart. We can't rely
    // on pids (a restart means a new process), so a predecessor leaves a HEARTBEAT
    // file it touches every few seconds while alive. If that file was touched within the
    // last few seconds, a restart just happened → reuse the open tab (hit ↻ refresh, or it
    // auto-retries through the bounce). If it's stale/absent, this is a genuine cold start
    // → open a tab. Then we start our own heartbeat so the NEXT reload sees us as alive.
    const beatFile = path.join(os.tmpdir(), `fst-serve-${port}.alive`);
    const BEAT_MS = 3000;
    const RESTART_WINDOW_MS = 12000; // > a few heartbeats, comfortably > a tsx restart gap
    let lastBeat = 0;
    try {
      lastBeat = fs.statSync(beatFile).mtimeMs;
    } catch {
      /* no predecessor */
    }
    const isReload = noOpen || Date.now() - lastBeat < RESTART_WINDOW_MS;
    const beat = () => {
      try {
        fs.writeFileSync(beatFile, String(process.pid));
      } catch {
        /* ignore */
      }
    };
    beat();
    setInterval(beat, BEAT_MS).unref(); // keep the heartbeat fresh; don't hold the process open
    if (isReload) {
      console.log(`   (reloaded — keeping the open tab; hit ↻ refresh if it didn't auto-update)`);
    } else {
      try {
        execSync(`open ${JSON.stringify(u)}`);
      } catch {
        /* headless */
      }
    }
  });
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
