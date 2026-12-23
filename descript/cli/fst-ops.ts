#!/usr/bin/env tsx
/**
 * fst-ops.ts — plain edits by time, through the running FST server.
 *
 *   descript edge   --comp <name> --at <comp time> [--edge start|end] --to <seq time | +s | -s>
 *   descript edge   --comp <name> --at <comp time> [--edge start|end] --to-word "<words>" [--before|--after] [--word-at <seq time>] [--speaker <name>]
 *                   (--clip <id> --edge start|end in place of --at: a clip's id outlives an edit, its times do not)
 *   descript mute   --at <seq time> --span <seconds> --speaker <name> [--comp <name>]
 *   descript cut    --comp <name> --from <comp time> --to <comp time>
 *   descript spread --at <seq time> --first <speaker> [--span <seconds>] [--comp <name>]
 *
 * Each posts to the route the editor's own gesture uses (`/edit/trim` for an edge drag,
 * `/edit/redact` for a lane selection's silence, `/edit/delete-range` for a fold selection,
 * `/edit/spread`), so it lands in History, is undone the same way, the server relints, and an open
 * tab follows. They act on the project the server has loaded ($FST_URL, default port 8772). None is
 * tied to a Problems row; `descript problems show <id>` prints them filled in for a row.
 *
 * `--comp` may be left out of `mute` and `spread` only when the project has one composition.
 *
 * Times: seconds, m:ss.s or h:mm:ss.s. A composition time (`--at` of edge, `cut`) is where it plays in the
 * composition, as `problems list` shows it; a sequence time is where it is in the recording, as
 * `problems show`'s timeline shows it.
 *
 * edge    moves one clip edge. `--at` is where the edge plays; where two clips meet there,
 *         `--edge end` is the clip ending, `--edge start` the clip starting. `--to` is the new edge
 *         in sequence time, or a shift (`+0.3` later, `-0.3` earlier).
 *         `--to seam` moves it out onto the neighbouring clip of the same recording, so the two
 *         play contiguously and the cut is gone (a close seam; 0.5 s at most). `--to-word` names words on
 *         the clip's own track (or `--speaker`'s) near the edge: `--after` (the default for an end)
 *         keeps through them, `--before` (the default for a start) stops at or starts on them; the
 *         edge lands in the pause there, else the dip between the words. Moving out N words keeps a
 *         phrase, moving in drops one. Words said more than once near the edge are refused and listed;
 *         `--word-at` names the one meant. When the clip's words change, the draft no longer says what
 *         the composition plays: `descript pull <episode> --composition <name>`.
 * mute    silences one speaker's track over a stretch of sequence time (the picture keeps
 *         playing; every composition using the sequence hears it). Then `descript sync <episode>`
 *         if the sequence's words changed.
 * cut     removes a stretch of composition time (clips split as needed).
 * spread  parts two speakers who talk over each other near `--at`: `--first` keeps their place,
 *         the other's phrase moves after it. The server plans the phrase edges and refuses what it
 *         cannot place. Then `descript sync <episode>`.
 */
import { fileURLToPath } from "node:url";
import { commandFlags, readNumber, type FlagSpec } from "./flags.js";
import { seamToClose } from "../lib/close-seam.js";
import { found } from "../lib/address.js";
import { clipName, clipNamed } from "../lib/clip-name.js";
import { requireComposition } from "../lib/pick-comp.js";
import { clipSpeaker, findEdge, parseTo, wordTarget, WORD_REACH, type Edge } from "../lib/edit-points.js";
import { compClips, compToEdit, trackLabels, trackLevel, trackNames, write, UNKNOWN, type Clip } from "./fst-client.js";
import { WRITES, type WriteBody } from "../lib/fst/write-path.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import type { WriteName } from "../lib/fst/write-request.js";
import type { LastWrite } from "../lib/fst/routes.js";
import { formatTimeHundredths, parseTime } from "../lib/utils.js";

const flat = (t: string) => t.replace(/\s+/g, " ").trim();
const clip60 = (t: string) => (t.length > 60 ? `${t.slice(0, 28)} … ${t.slice(-28)}` : t);

/** Which edge: a clip's by its id (a row's), or the one that plays at a comp time. */
type EdgeAt = { at: number; edge?: Edge };
type EdgeOf = { clip: string; edge: Edge } | ({ clip?: never } & EdgeAt);
/** Where to: a time, or words on a speaker's track (the clip's own unless named). */
type EdgeTo = { toWord?: never; to: string | number } | { toWord: string; side?: "before" | "after"; speaker?: string; wordAt?: number };
export type EdgeMove = { comp: string } & EdgeOf & EdgeTo;

/** Post one edit and wait for it. Throws with the server's reason when THIS edit was refused. */
export async function make<O extends WriteName>(name: O, body: WriteBody<O>, what: string): Promise<Partial<LastWrite>> {
  const last = await write(WRITES[name].path, body);
  if (!last) console.log(`  (${what}: ${UNKNOWN})`);
  if (last?.ok === false) throw new Error(`${what} refused: ${last.error || "no reason given"}`);
  return last ?? {};
}

/** Move one clip edge; prints what moved and whether the clip's words changed. */
export async function moveEdge(m: EdgeMove): Promise<{ textChanged: boolean }> {
  const cc = await compClips(m.comp);
  let clip: Clip, edge: Edge;
  if (m.clip !== undefined) {
    [clip, edge] = [cc.clips[found(`no edge to move in "${cc.comp}"`, clipNamed(m.clip, cc.clips.map((c) => ({ id: c.tauId })))).index], m.edge];
  } else {
    ({ clip, edge } = findEdge(cc.clips, m.at, m.edge));
  }
  const x = edge === "start" ? clip.sourceStart : clip.sourceEnd;
  let to: number, how = "";
  if (m.toWord !== undefined) {
    if (!cc.project.sequences.some((s) => s.mediaRef.id === clip.sourceId)) throw new Error("this clip plays a track's own clock, not the sequence: give --to");
    const tracks = await trackLabels(x - WORD_REACH - 2, x + WORD_REACH + 2);
    const name = m.speaker ?? clipSpeaker(clip, edge, tracks);
    const t = tracks.find((x) => x.name === name);
    if (!t) throw new Error(`no track ${m.speaker ?? "with words in this clip"} (tracks: ${tracks.map((x) => x.name).join(", ")})`);
    const level = await trackLevel(t.k, x - WORD_REACH - 2, x + WORD_REACH + 2);
    const w = wordTarget(t.labels, x, edge, m.toWord, m.side, level, m.wordAt);
    to = w.to;
    how = ` (${m.side ?? (edge === "end" ? "after" : "before")} “${m.toWord}” on ${name}'s track, ${w.at === "pause" ? `in the ${w.pause.toFixed(2)} s pause` : w.at === "dip" ? `in the dip (${(w.levelDb ?? 0).toFixed(0)} dB, ${(w.dipDb ?? 0).toFixed(0)} dB under the words)` : `at the quietest point by the word boundary (${(w.levelDb ?? 0).toFixed(0)} dB): no pause or clean dip there, listen`})`;
  } else if (m.to === "seam") {
    // out to where the neighbour of the same recording begins playing: the two become contiguous, the cut is gone
    // (by the composition's whole list: a silence between two clips is not in cc.clips)
    const taus = requireComposition(cc.project.compositions, cc.comp).taus;
    to = seamToClose(taus, taus.findIndex((t) => t.id === clip.tauId), edge).to;
    how = ` (onto the neighbouring clip: the seam is closed, ${Math.abs(x - to).toFixed(2)} s plays again)`;
  } else to = typeof m.to === "number" ? m.to : parseTo(m.to, x);
  if (edge === "start" ? to >= clip.sourceEnd - 0.05 : to <= clip.sourceStart + 0.05) throw new Error(`that would leave nothing of the clip (it plays seq ${formatTimeHundredths(clip.sourceStart)}–${formatTimeHundredths(clip.sourceEnd)})`);
  if (Math.abs(to - x) < 0.005) {
    console.log(`the ${edge} is already at seq ${formatTimeHundredths(x)}`);
    return { textChanged: false };
  }
  const before = flat(clip.text);
  await make("trim", { tauId: clip.tauId, edge, toSrcTime: to, comp: m.comp }, "edge move");
  console.log(`moved the ${edge} of clip ${clipName(clip.tauId)} (comp ${formatTimeHundredths(edge === "start" ? clip.outStart : clip.outEnd)}) from seq ${formatTimeHundredths(x)} to ${formatTimeHundredths(to)} (${to > x ? "+" : "−"}${Math.abs(to - x).toFixed(2)} s)${how}`);
  const after = (await compClips(m.comp)).clips.find((c) => c.tauId === clip.tauId);
  const now = after ? flat(after.text) : "";
  if (after && now !== before) {
    console.log(`  the clip's words changed:\n    was “${clip60(before)}”\n    now “${clip60(now)}”`);
    console.log(`  the draft no longer says this: \`descript pull <episode> --composition "${m.comp}"\` carries it in`);
    return { textChanged: true };
  }
  return { textChanged: false };
}

/** Silence one speaker's track over a span: sequence time, or (a row's mute) that track's own time. */
export async function muteSpan(o: { speaker: string; s0: number; s1: number; comp: string; clock: "seq" | "track" }): Promise<void> {
  if (!(o.s1 > o.s0)) throw new Error("mute: the span must be longer than 0");
  const names = await trackNames();
  if (!names.includes(o.speaker)) throw new Error(`mute: --speaker must be one of ${names.join(", ")}`);
  await make("redact", { track: trackByName(asTrackName(o.speaker)), s0: o.s0, s1: o.s1, clock: o.clock, comp: o.comp }, "mute");
  console.log(`muted ${o.speaker} for ${(o.s1 - o.s0).toFixed(2)} s (${o.clock === "track" ? "track" : "seq"} ${formatTimeHundredths(o.s0)}–${formatTimeHundredths(o.s1)})`);
  console.log("  if that silenced words the sequence's text has, `descript sync <episode>` carries the change into the transcript and drafts");
}

/** Remove a stretch of composition time. */
export async function cutRange(o: { comp: string; t0: number; t1: number }): Promise<void> {
  if (!(o.t1 > o.t0)) throw new Error("cut: --to must be after --from");
  await make("delete-range", { kind: "comp", comp: o.comp, t0: o.t0, t1: o.t1 }, "cut");
  console.log(`cut comp ${formatTimeHundredths(o.t0)}–${formatTimeHundredths(o.t1)} (−${(o.t1 - o.t0).toFixed(2)} s) from "${o.comp}"`);
  console.log(`  the draft no longer says this: \`descript pull <episode> --composition "${o.comp}"\` carries it in`);
}

/** A spread where no row offers one: the stretch and who goes first are the caller's; the server
 *  plans it (phrase edges from the labels) and refuses what it cannot place. */
export async function spreadAt(o: { at: number; first: string; span: number; comp: string }): Promise<void> {
  const names = await trackNames();
  const second = names.find((n) => n !== o.first);
  if (!names.includes(o.first) || !second || names.length !== 2) throw new Error(`spread: --first must be one of ${names.join(", ")} (two tracks)`);
  const did = await make("spread", { first: o.first, second, s0: o.at, s1: o.at + o.span, comp: o.comp }, "spread");
  console.log(`spread at seq ${formatTimeHundredths(o.at)}: ${o.first} first, ${second} +${(did.seconds ?? 0).toFixed(1)} s`);
  console.log("  the sequence's words moved: `descript sync <episode>` carries it into the transcript and drafts");
}

const VERBS = ["edge", "mute", "cut", "spread"] as const;
export type OpVerb = (typeof VERBS)[number];
const isVerb = (v: string): v is OpVerb => (VERBS as readonly string[]).includes(v);

/** Each verb's flags. */
const FLAGS: Record<OpVerb, FlagSpec> = {
  edge: { values: ["comp", "at", "clip", "edge", "to", "to-word", "word-at", "speaker"], booleans: ["before", "after"] },
  mute: { values: ["comp", "at", "span", "speaker"] },
  cut: { values: ["comp", "from", "to"] },
  spread: { values: ["comp", "at", "first", "span"] },
};

/** A flag that is a number of seconds. */
export function secondsOf(name: string, typed: string): number {
  try {
    return readNumber(typed, { min: 0 });
  } catch {
    throw new Error(`--${name} is a number of seconds, not "${typed}"`);
  }
}

/** A verb with what its flags ask for; the composition is named apart (`compToEdit`). */
type OpCall =
  | { verb: "edge"; args: EdgeOf & EdgeTo }
  | { verb: "mute"; args: Omit<Parameters<typeof muteSpan>[0], "comp"> }
  | { verb: "cut"; args: Omit<Parameters<typeof cutRange>[0], "comp"> }
  | { verb: "spread"; args: Omit<Parameters<typeof spreadAt>[0], "comp"> };

/** Where an edge goes, from the two flags that say it and the ones beside `--to-word`. */
export function edgeToOf(to: string | undefined, toWord: string | undefined, options: Record<string, string | undefined>): EdgeTo {
  if ("before" in options && "after" in options) throw new Error("edge: --before or --after, not both");
  if (toWord) return { toWord, side: "before" in options ? "before" : "after" in options ? "after" : undefined, speaker: options.speaker, ...(options["word-at"] ? { wordAt: parseTime(options["word-at"]) } : {}) };
  if (!to) throw new Error("edge: give --to <seq time|+s|-s> or --to-word \"<words>\"");
  return { to };
}

/** The flags as a call; throws naming what is missing. Exported for the tests. */
export function opFromArgs(verb: string, options: Record<string, string | undefined>): OpCall {
  const need = (k: string, what: string) => {
    const v = options[k];
    if (v == null) throw new Error(`${verb}: give --${k} ${what}`);
    return v;
  };
  const edge = options.edge === "start" || options.edge === "end" ? options.edge : options.edge ? (() => { throw new Error("--edge is start or end"); })() : undefined;
  switch (verb) {
    case "edge": {
      const to = edgeToOf(options.to, options["to-word"], options);
      need("comp", "<name>");
      if (options.clip != null) {
        if (options.at != null) throw new Error("edge: --clip or --at, not both");
        if (!edge) throw new Error("edge: --clip needs --edge start|end");
        return { verb, args: { clip: options.clip, edge, ...to } };
      }
      return { verb, args: { at: parseTime(need("at", "<comp time of the edge>")), edge, ...to } };
    }
    case "mute": {
      const at = parseTime(need("at", "<seq time>"));
      return { verb, args: { speaker: need("speaker", "<name>"), s0: at, s1: at + secondsOf("span", need("span", "<seconds>")), clock: "seq" } };
    }
    case "cut":
      need("comp", "<name>");
      return { verb, args: { t0: parseTime(need("from", "<comp time>")), t1: parseTime(need("to", "<comp time>")) } };
    case "spread":
      return { verb, args: { at: parseTime(need("at", "<seq time>")), first: need("first", "<speaker>"), span: options.span != null ? secondsOf("span", options.span) : 1 } };
  }
  throw new Error(`unknown verb ${verb} (${VERBS.join(", ")})`);
}

export async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const verb = argv.shift() ?? "";
  if (!isVerb(verb)) throw new Error(`unknown verb ${verb} (${VERBS.join(", ")})`);
  const { options } = commandFlags(FLAGS[verb], argv);
  const call = opFromArgs(verb, options);
  // by its own name from here on; one the project does not have, or none with several to choose from, stops here, exit 2
  const comp = await compToEdit(options.comp);
  switch (call.verb) {
    case "edge":
      await moveEdge({ comp, ...call.args });
      return;
    case "mute":
      return muteSpan({ comp, ...call.args });
    case "cut":
      return cutRange({ comp, ...call.args });
    case "spread":
      return spreadAt({ comp, ...call.args });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(2);
  });
}
