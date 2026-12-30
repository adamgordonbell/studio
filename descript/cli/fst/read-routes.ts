/**
 * read-routes.ts — the routes that read the open project: its document, its problems and history, its audio.
 *
 * In: the open session (bound once per request), the lint plane, the labels. Out: replies. Owns nothing.
 * Must not know writes or saves. A request works in the view of the composition it names, and moves no
 * other request's: only `/doc?comp=`, which a page opens a composition with, also makes it the one that
 * requests naming neither a composition nor a ref are about.
 */
import type { FstBackend } from "../fst-backend.js";
import { peaksFromPcmRemapped, readMixWindowRemapped, readSeqWindow, renderCompWindow } from "./audio-windows.js";
import type { Labels } from "./labels.js";
import { levelsOf } from "./levels.js";
import type { LintPlane } from "./lint-plane.js";
import { bannerNotices, damageNotice } from "./notices.js";
import type { Exchange, RouteTable } from "./router.js";
import { pcmOf, type Place, type Session } from "./session.js";
import path from "node:path";
import { spectroFromArray } from "../../lib/audio/spectro.js";
import { compClocks } from "../../lib/audio/track-clock.js";
import { quietDb } from "../../lib/energy-db.js";
import { blendPeaksFromArrays, encodeWav16, PEAKS_CACHE_SR as SR, peaksFromArray, readMixWindow, type PeakMode } from "../../lib/audio/wav-peaks.js";
import { asRef, asSeq, type RefT, type SeqT } from "../../lib/clock-types.js";
import { deriveViewSegments } from "../../lib/fst/derive-segments.js";
import { ignoresDir, type IgnoreEntry } from "../../lib/fst/ignores.js";
import { isPointMark, listMarkSets, markKind, markLabels, marksDir, readFeedback, readMarkSet, renderMarksHtml, type MarkRow } from "../../lib/fst/marks.js";
import { historyRows, lintRows, type PanelInput } from "../../lib/fst/panel-rows.js";
import { dirStamp, fileStamp, gzipOnly } from "../../lib/fst/reply-cache.js";
import { resolvedDir } from "../../lib/fst/resolved.js";
import { revertPlanOf } from "../../lib/fst/revert-memo.js";
import type { LintResponse, RouteResponse } from "../../lib/fst/routes.js";
import { missingFor, notRunText, type Missing } from "../../lib/lint/inputs.js";
import type { LiveRule } from "../../lib/lint/rule-names.js";
import { goTo, heard, type Place as TapePlace } from "../../lib/place.js";
import type { TrackName } from "../../lib/id-types.js";
import { labelsToSequence, marksToSequence, type LabeledTrack } from "../../lib/label-lift.js";
import { Tiling } from "../../lib/tiling.js";
import { cname, CompositionNameError, requireComposition } from "../../lib/pick-comp.js";
import type { ResolvedComposition, ResolvedProject } from "../../lib/types.js";

type ReadPath = "/doc" | "/lint" | "/history" | "/marks" | "/marks.json" | "/vocab" | "/labels" | "/peaks" | "/level" | "/spectro" | "/blendpeaks" | "/audio" | "/audition";

/** What a composition's panel says of a rule that lacked something: another composition's draft, or its music, is not its business. */
function notRunHere(rule: LiveRule, missing: readonly Missing[], comp: string): string[] {
  const here = missing.flatMap((m) => (m.layer === "drafts" ? missingFor([m], comp) : m.layer === "music" || m.layer === "levels" ? missingFor([m], comp).filter((x) => x.of.length) : [m]));
  return here.length ? [notRunText(rule, here)] : [];
}

/** Why there is no composition by a name: none has it, or several do. */
export function noSuchComp(project: ResolvedProject, name: string): string {
  try {
    requireComposition(project.compositions, name);
    return "";
  } catch (e) {
    if (e instanceof CompositionNameError) return e.message;
    throw e;
  }
}

export function readRoutes(o: { session: () => Session; ignores: () => IgnoreEntry[]; backend: Pick<FstBackend, "audio">; lint: LintPlane; labels: Labels }): Pick<RouteTable, ReadPath> {
  const { lint, labels } = o;

  /** The composition the request names, else the one shown; null when the 404 has been sent. */
  const compOf = (x: Exchange, asked: string | null): { s: Session; place: Place; comp: ResolvedComposition } | null => {
    const s = o.session();
    const place = s.at(asked);
    const comp = place.view.comp(place.name);
    if (comp) return { s, place, comp };
    x.sendError(404, { error: noSuchComp(place.view.project, place.name) });
    return null;
  };

  const panel = (s: Session, { view, name }: Place, comp: ResolvedComposition): PanelInput => {
    const { project } = view;
    return { project, comp, compName: name, log: view.log(), ignores: o.ignores(), revertPlan: (row) => revertPlanOf(project, row) };
  };

  const doc = async (x: Exchange): Promise<void> => {
    const s = o.session();
    const asked = x.query("/doc", "comp");
    const place = asked && x.query("/doc", "look") !== "1" ? s.show(asked) : s.at(asked);
    const { view } = place;
    // The page draws the composition itself, so nothing else would have its narration's files decoded.
    const comp = asked ? view.comp(asked) : null;
    if (comp) await s.sourceRefs(view, comp, pcmOf(o.backend, s.projectId));
    const hash = s.hash();
    // `have`: the copy the browser kept (client/doc-cache.ts). The same hash is the same document.
    const current = x.query("/doc", "have") === hash;
    const twins = view.scope !== undefined || place.problem !== null;
    const reply = (withDoc: boolean): RouteResponse<"/doc"> => ({
      seq: s.seq,
      hash,
      ...(withDoc ? { doc: s.doc } : {}),
      projectId: s.projectId,
      ...(view.scope ? { scope: view.scope } : {}),
      ...(place.problem ? { scopeProblem: place.problem } : {}),
      damage: damageNotice(view.project, s.projectId),
      ...(twins ? { notices: bannerNotices(labels, s, place), returnGate: view.gate.block } : {}),
    });
    if (current || !x.acceptsGzip()) return x.sendJson("/doc", reply(!current));
    // ~15 MB, ~0.8 s to write out and gzip: kept until the head moves.
    const rest = JSON.stringify(reply(false));
    x.sendBody(view.replies.get("doc", [s.doc], rest) ?? view.replies.set("doc", [s.doc], rest, gzipOnly(JSON.stringify(reply(true)))));
  };

  const lintList = async (x: Exchange): Promise<void> => {
    const at = compOf(x, x.query("/lint", "comp"));
    if (!at) return;
    const { s, place, comp } = at;
    const { view, name } = place;
    const { issues, notRun } = await lint.found(view);
    const head = s.head();
    // The reply is made from these and nothing else, so it is kept until one of them changes.
    const withMarks = x.query("/lint", "marks") === "1";
    const made = [view.project, issues];
    const stamp = (): string =>
      [
        fileStamp(path.join(ignoresDir(), `${s.projectId}.json`)),
        o.ignores().length, // some wait for a save, and are in no file yet
        fileStamp(path.join(resolvedDir(), `${s.projectId}.json`)),
        dirStamp(labels.dir(s.projectId)),
        withMarks ? dirStamp(marksDir(s.projectId)) : "",
      ].join("|");
    const slot = `lint|${name}|${withMarks}`;
    const files = stamp();
    const kept = view.replies.get(slot, made, files);
    if (kept) return x.sendBody(kept);
    const absorbTiles = issues.some((i) => i.rule === "tau-suspect-sliver") ? await lint.tiles(view) : {}; // not free, and most lints have no sliver
    const rows = lintRows({
      ...panel(s, place, view.comp(name) ?? comp),
      issues,
      absorbTiles,
      questions: withMarks ? listMarkSets(s.projectId).map((set) => ({ set, answers: readFeedback(s.projectId, set.set) })) : null,
    });
    const json = JSON.stringify({ ...rows, head, notRun: notRun.flatMap(([rule, missing]) => notRunHere(rule, missing, name)) } satisfies LintResponse);
    const still = view.project === made[0] && lint.cached(view) === issues && stamp() === files; // nothing moved in the waits above
    x.sendBody(still ? view.replies.set(slot, made, files, json) : { json });
  };

  /** Review marks (lib/fst/marks.ts): points and stretches somebody wants looked at, with the answers. */
  const marks = (route: "/marks" | "/marks.json") => async (x: Exchange): Promise<void> => {
    const at = compOf(x, x.query(route, "comp"));
    if (!at) return;
    const { s, place, comp } = at;
    const sets = listMarkSets(s.projectId);
    const set = readMarkSet(s.projectId, x.query(route, "set") ?? sets[0]?.set ?? "") ?? null;
    const lanes = await lint.tracks(place.view);
    const { project } = place.view;
    const clocks = compClocks(project, place.view.comp(place.name) ?? comp);
    const answers = set ? readFeedback(s.projectId, set.set) : {};
    const rows: MarkRow[] = (set?.marks ?? []).filter(isPointMark).map((m) => {
      const at: TapePlace = { [m.track]: [m.start, m.end ?? m.start] };
      return {
        ...m,
        compT: goTo(clocks, at)?.start ?? null,
        inComp: heard(clocks, at).length > 0,
        lane: lanes.findIndex((t) => t.name === m.track),
        feedback: answers[m.id],
      };
    });
    if (route === "/marks.json") x.sendJson(route, { project: s.projectId, comp: cname(comp), set: set?.set ?? null, rows });
    else x.send("text/html", renderMarksHtml({ projectId: s.projectId, projectName: s.name, comp: cname(comp), sets, set, rows }));
  };

  /** Every kind of label the tracks have, and whether it carries text: the page has a toggle for each. */
  const vocab = async (x: Exchange): Promise<void> => {
    const s = o.session();
    const { view } = s.at(x.query("/vocab", "comp"));
    const kinds = new Map<string, boolean>();
    for (const tr of await lint.tracks(view)) {
      for (const l of labels.of(view.project, s.projectId, tr.name)?.tilings?.recorded.tiles ?? []) kinds.set(l.kind, (kinds.get(l.kind) ?? false) || l.w !== "");
    }
    for (const set of listMarkSets(s.projectId)) kinds.set(markKind(set.set), true); // review marks ride the same lanes
    x.sendJson("/vocab", { kinds: [...kinds].map(([kind, hasText]) => ({ kind, hasText })) });
  };

  /** Labels on the sequence's clock, for a lane (`track`, numbered as in `/peaks`) or, `combined`, for all of
   *  them at once: any word, and silence where every track is silent. */
  const labelList = async (x: Exchange): Promise<void> => {
    const s = o.session();
    const ref = x.query("/labels", "ref");
    const view = s.viewOf(ref, x.query("/labels", "comp"));
    const s0 = x.number("/labels", "s0", 0);
    const s1 = x.number("/labels", "s1", 1e9);
    const energies = await lint.tracks(view);
    const { project } = view;
    // The lanes are `ref`'s own, as in `/peaks`: over all tracks, a narration's first lane drew the host's
    // labels, and so did an overdub's. A lane without energy stays, empty, so that the numbers hold.
    const own = project.sequences.find((q) => q.mediaRef.id === ref)?.tracks ?? [];
    const speakerOf = (t: ResolvedProject["tracks"][number]) => t.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
    const lanes = ref ? own.filter((t) => s.pcmByTrack.has(t.mediaRef.id)).map((t) => energies.find((e) => e.speakerId === speakerOf(t))) : energies;
    const shown = <L extends { start: number; end: number }>(all: L[]) => all.filter((l) => l.end >= s0 && l.start <= s1);
    const tilingOf = (name: TrackName) => labels.of(project, s.projectId, name)?.tilings?.edited ?? null;
    const tilesShown = (t: Tiling<SeqT>) => shown(t.tiles.filter((l) => l.kind !== "unlabelled"));
    const marksShown = (t: LabeledTrack & { name: TrackName }) => shown(marksToSequence(project, t, markLabels(s.projectId, t.name)));
    if (x.query("/labels", "combined") === "1") {
      const tracks = lanes.filter((t) => t !== undefined);
      const list = tilesShown(Tiling.combine(tracks.map((t) => labelsToSequence(project, t, tilingOf(t.name)))));
      return x.sendJson("/labels", { combined: true, count: list.length, labels: list, marks: tracks.flatMap(marksShown) });
    }
    const track = x.number("/labels", "track", 0, "index");
    const lane = lanes[track];
    const tiling = lane && tilingOf(lane.name);
    const list = tiling ? tilesShown(labelsToSequence(project, lane, tiling)) : [];
    x.sendJson("/labels", { track, name: lane?.name ?? null, ...(lane ? { quiet: quietDb(lane) } : {}), count: list.length, labels: list, marks: lane ? marksShown(lane) : [] });
  };

  // ── audio: a window on the clock of the ref it names ──

  type Windowed = "/peaks" | "/spectro" | "/blendpeaks" | "/audition";
  const windowOf = (x: Exchange, route: Windowed): [RefT, RefT] => [asRef(x.number(route, "s0", 0)), asRef(x.number(route, "s1", 0))];
  const tracksOf = (x: Exchange, route: Windowed) => {
    const s = o.session();
    const ref = x.query(route, "ref");
    return s.sourcesFor(ref, s.viewOf(ref, x.query(route, "comp")));
  };
  /** One track's samples, when the request names a track there is. `raw`: the recording itself, whatever the
   *  edits did to it (the page shows it under a mute, and lays the edits on it itself). */
  const oneTrack = (x: Exchange, route: Exclude<Windowed, "/blendpeaks">, s0: RefT, s1: RefT): Float32Array | null => {
    const track = x.query(route, "track") === null ? undefined : x.number(route, "track", 0, "index");
    const source = track === undefined ? undefined : tracksOf(x, route)[track];
    if (!source) return null;
    return x.query(route, "raw") ? readMixWindow([source.path], s0, s1, SR) : readSeqWindow(source.path, source.taus, s0, s1, SR);
  };
  const modeOf = (x: Exchange, route: "/peaks" | "/blendpeaks"): PeakMode => (x.query(route, "mode") === "rms" ? "rms" : "peak");

  return {
    "/doc": doc,
    "/lint": lintList,
    "/history": (x) => {
      const at = compOf(x, x.query("/history", "comp"));
      if (at) x.sendJson("/history", { comp: at.place.name, entries: historyRows(panel(at.s, at.place, at.comp)) });
    },
    "/marks": marks("/marks"),
    "/marks.json": marks("/marks.json"),
    "/vocab": vocab,
    "/labels": labelList,
    "/peaks": (x) => {
      const [s0, s1] = windowOf(x, "/peaks");
      const n = x.number("/peaks", "n", 800, "count");
      const mode = modeOf(x, "/peaks");
      const one = oneTrack(x, "/peaks", s0, s1);
      x.sendJson("/peaks", one ? peaksFromArray(one, n, mode) : peaksFromPcmRemapped(tracksOf(x, "/peaks"), s0, s1, n, mode));
    },
    "/level": (x) => {
      const at = compOf(x, x.query("/level", "comp"));
      if (!at) return;
      const { project } = at.place.view;
      const got = levelsOf({
        project,
        comp: x.query("/level", "comp") === null ? null : at.comp,
        files: at.s.pcmByTrack,
        from: asSeq(x.number("/level", "s0", 0)),
        to: asSeq(x.number("/level", "s1", 0)),
        step: x.number("/level", "step", 0.1),
        speaker: x.query("/level", "speaker"),
      });
      if ("error" in got) x.sendError(400, got);
      else x.sendJson("/level", got);
    },
    // Decibels, not a picture: the page colours them, and recolours without asking again (docs/spectro-lane.md).
    "/spectro": (x) => {
      const [s0, s1] = windowOf(x, "/spectro");
      const n = x.number("/spectro", "n", 512, "count");
      const bands = x.number("/spectro", "bands", 128, "count");
      const samples = oneTrack(x, "/spectro", s0, s1) ?? readMixWindowRemapped(tracksOf(x, "/spectro"), s0, s1, SR);
      const cells = spectroFromArray(samples, SR, n, bands);
      x.send("application/octet-stream", Buffer.from(cells.buffer, cells.byteOffset, cells.length));
    },
    // Each bin with every track's share of it, for the fold's speaker colours. The windows are of one length.
    "/blendpeaks": (x) => {
      const [s0, s1] = windowOf(x, "/blendpeaks");
      const n = x.number("/blendpeaks", "n", 800, "count");
      const windows = tracksOf(x, "/blendpeaks").map((t) => readSeqWindow(t.path, t.taus, s0, s1, SR));
      x.sendJson("/blendpeaks", blendPeaksFromArrays(windows, n, modeOf(x, "/blendpeaks")));
    },
    "/audio": async (x) => {
      const at = compOf(x, x.query("/audio", "comp"));
      if (!at) return;
      const { s, place, comp } = at;
      const { view } = place;
      await s.sourceRefs(view, comp, pcmOf(o.backend, s.projectId));
      const { project } = view;
      const segments = deriveViewSegments(comp, { threshold: 5, refName: (id) => project.mediaRefById.get(id)?.displayName ?? id.slice(0, 8) });
      const c0 = x.number("/audio", "c0", 0);
      const c1 = x.number("/audio", "c1", 0);
      x.send("audio/wav", renderCompWindow((ref) => s.sourcesFor(ref, view), segments, c0, c1));
    },
    // One track as recorded or as edited, unattenuated: the page mixes them. No track: the mix of all.
    "/audition": (x) => {
      const [s0, s1] = windowOf(x, "/audition");
      const one = oneTrack(x, "/audition", s0, s1);
      const samples = one ? padded(one, Math.floor(s1 * SR) - Math.max(0, Math.floor(s0 * SR))) : readMixWindowRemapped(tracksOf(x, "/audition"), s0, s1, SR);
      x.send("audio/wav", encodeWav16(samples, SR), { gzip: x.query("/audition", "raw") !== null });
    },
  };
}

/** At least `count` samples: past the end of the file is silence, and a browser will not decode an empty WAV. */
function padded(samples: Float32Array, count: number): Float32Array {
  if (samples.length >= count) return samples;
  const out = new Float32Array(count);
  out.set(samples);
  return out;
}
