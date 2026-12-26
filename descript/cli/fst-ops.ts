#!/usr/bin/env tsx
/**
 * fst-ops.ts — plain edits by time, through the running FST server.
 *
 *   descript edge   --project <id> --comp <name> --at <comp time> [--edge start|end] --to <seq time | +s | -s>
 *   descript edge   --project <id> --comp <name> --at <comp time> [--edge start|end] --to-word "<words>" [--before|--after] [--word-at <seq time>] [--speaker <name>]
 *                   (--clip <id> --edge start|end in place of --at: a clip's id outlives an edit, its times do not)
 *   descript mute   --project <id> --at <seq time> --span <seconds> --speaker <name> --comp <name>
 *   descript cut    --project <id> --comp <name> --from <comp time> --to <comp time>
 *   descript spread --project <id> --at <seq time> --first <speaker> [--span <seconds>] --comp <name>
 *
 * Each posts to the route the editor's own gesture uses (`/edit/trim` for an edge drag,
 * `/edit/redact` for a lane selection's silence, `/edit/delete-range` for a fold selection,
 * `/edit/spread`), so it lands in History, is undone the same way, the server relints, and an open
 * tab follows. None is tied to a Problems row; `descript problems show <id>` prints them filled in for a row.
 *
 * `--project <id>` is the project meant. The server ($FST_URL, default port 8772) has one
 * loaded, `descript open` says which, and an edit that names another is refused there.
 *
 * Each ends in a receipt (lib/receipt.ts): what is heard differently, by clip; the Problems rows it
 * cleared and made; what is to be carried into the episode's files; and the command that undoes it.
 * `--json` prints that as one value on stdout. `--if-head <head>` (the `after` of the last receipt)
 * refuses when the project has moved since. Exit codes: cli/exit.ts.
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
 *         `--word-at` names the one meant.
 * mute    silences one speaker's track over a stretch of sequence time (the picture keeps
 *         playing; every composition using the sequence hears it).
 * cut     removes a stretch of composition time (clips split as needed).
 * spread  parts two speakers who talk over each other near `--at`: `--first` keeps their place,
 *         the other's phrase moves after it. The server plans the phrase edges and refuses what it
 *         cannot place.
 */
import { fileURLToPath } from "node:url";
import { acting, RECEIPT_FLAGS } from "./acting.js";
import { runMain } from "./exit.js";
import { commandFlags, readNumber } from "./flags.js";
import { orRefused, Refused } from "../lib/refused.js";
import { seamToClose, wordsBack } from "../lib/close-seam.js";
import { found } from "../lib/address.js";
import { clipName, clipNamed } from "../lib/clip-name.js";
import { requireComposition } from "../lib/pick-comp.js";
import { clipSpeaker, findEdge, parseTo, wordTarget, WORD_REACH, type Edge } from "../lib/edit-points.js";
import { compClips, compNamed, onProject, trackLabels, trackLevel, trackNames, write, UNKNOWN, type Clip, whyLost } from "./fst-client.js";
import { WRITES, type WriteBody } from "../lib/fst/write-path.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { plus, refAsSeq } from "../lib/clock-types.js";
import type { WriteName } from "../lib/fst/write-request.js";
import type { LastWrite } from "../lib/fst/routes.js";
import { formatTimeHundredths, parseTime } from "../lib/utils.js";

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
  if (last?.ok === false) throw new Refused(`${what} refused: ${whyLost(last)}`);
  return last ?? {};
}

/** Move one clip edge, and say what moved. */
export async function moveEdge(m: EdgeMove): Promise<void> {
  const cc = await compClips(m.comp);
  let clip: Clip, edge: Edge;
  if (m.clip !== undefined) {
    [clip, edge] = [cc.clips[found(`no edge to move in "${cc.comp}"`, clipNamed(m.clip, cc.clips.map((c) => ({ id: c.tauId })))).index], m.edge];
  } else {
    ({ clip, edge } = orRefused(() => findEdge(cc.clips, m.at, m.edge)));
  }
  const x = edge === "start" ? clip.sourceStart : clip.sourceEnd;
  let to: number, how = "";
  if (m.toWord !== undefined) {
    if (!cc.project.sequences.some((s) => s.mediaRef.id === clip.sourceId)) throw new Refused("this clip plays a track's own clock, not the sequence: give --to");
    const tracks = await trackLabels(m.comp, x - WORD_REACH - 2, x + WORD_REACH + 2);
    const name = m.speaker ?? clipSpeaker(clip, edge, tracks);
    const t = tracks.find((x) => x.name === name);
    if (!t) throw new Refused(`no track ${m.speaker ?? "with words in this clip"} (tracks: ${tracks.map((x) => x.name).join(", ")})`);
    const level = await trackLevel(m.comp, t.k, x - WORD_REACH - 2, x + WORD_REACH + 2);
    const { toWord, side, wordAt } = m;
    const w = orRefused(() => wordTarget(t.labels, x, edge, toWord, side, level, wordAt));
    to = w.to;
    how = ` (${m.side ?? (edge === "end" ? "after" : "before")} “${m.toWord}” on ${name}'s track, ${w.at === "pause" ? `in the ${w.pause.toFixed(2)} s pause` : w.at === "dip" ? `in the dip (${(w.levelDb ?? 0).toFixed(0)} dB, ${(w.dipDb ?? 0).toFixed(0)} dB under the words)` : `at the quietest point by the word boundary (${(w.levelDb ?? 0).toFixed(0)} dB): no pause or clean dip there, listen`})`;
  } else if (m.to === "seam") {
    // out to where the neighbour of the same recording begins playing: the two become contiguous, the cut is gone
    // (by the composition's whole list: a silence between two clips is not in cc.clips)
    const taus = requireComposition(cc.project.compositions, cc.comp).taus;
    const i = taus.findIndex((t) => t.id === clip.tauId), seam = orRefused(() => seamToClose(taus, i, edge)), a = taus[i].audioSegment;
    ({ to } = seam);
    const back = a ? wordsBack(cc.project.sequenceWordsById.get(clip.sourceId) ?? [], [refAsSeq(a.offset), refAsSeq(plus(a.offset, a.duration))], edge, refAsSeq(seam.to)) : "";
    how = ` (onto the neighbouring clip: the seam is closed, ${Math.abs(x - to).toFixed(2)} s plays again${back ? `, and with it “${back}”` : ""})`;
  } else to = typeof m.to === "number" ? m.to : parseTo(m.to, x);
  if (edge === "start" ? to >= clip.sourceEnd - 0.05 : to <= clip.sourceStart + 0.05) throw new Refused(`that would leave nothing of the clip (it plays seq ${formatTimeHundredths(clip.sourceStart)}–${formatTimeHundredths(clip.sourceEnd)})`);
  if (Math.abs(to - x) < 0.005) {
    console.log(`the ${edge} is already at seq ${formatTimeHundredths(x)}`);
    return;
  }
  await make("trim", { tauId: clip.tauId, edge, toSrcTime: to, comp: m.comp }, "edge move");
  console.log(`moved the ${edge} of clip ${clipName(clip.tauId)} (comp ${formatTimeHundredths(edge === "start" ? clip.outStart : clip.outEnd)}) from seq ${formatTimeHundredths(x)} to ${formatTimeHundredths(to)} (${to > x ? "+" : "−"}${Math.abs(to - x).toFixed(2)} s)${how}`);
}

/** Silence one speaker's track over a span: sequence time, or (a row's mute) that track's own time. */
export async function muteSpan(o: { speaker: string; s0: number; s1: number; comp: string; clock: "seq" | "track" }): Promise<void> {
  if (!(o.s1 > o.s0)) throw new Error("mute: the span must be longer than 0");
  const names = await trackNames(o.comp);
  if (!names.includes(o.speaker)) throw new Refused(`mute: --speaker must be one of ${names.join(", ")}`);
  await make("redact", { track: trackByName(asTrackName(o.speaker)), s0: o.s0, s1: o.s1, clock: o.clock, comp: o.comp }, "mute");
  console.log(`muted ${o.speaker} for ${(o.s1 - o.s0).toFixed(2)} s (${o.clock === "track" ? "track" : "seq"} ${formatTimeHundredths(o.s0)}–${formatTimeHundredths(o.s1)})`);
}

/** Remove a stretch of composition time. */
export async function cutRange(o: { comp: string; t0: number; t1: number }): Promise<void> {
  if (!(o.t1 > o.t0)) throw new Error("cut: --to must be after --from");
  await make("delete-range", { kind: "comp", comp: o.comp, t0: o.t0, t1: o.t1 }, "cut");
  console.log(`cut comp ${formatTimeHundredths(o.t0)}–${formatTimeHundredths(o.t1)} (−${(o.t1 - o.t0).toFixed(2)} s) from "${o.comp}"`);
}

/** A spread where no row offers one: the stretch and who goes first are the caller's; the server
 *  plans it (phrase edges from the labels) and refuses what it cannot place. */
export async function spreadAt(o: { at: number; first: string; span: number; comp: string }): Promise<void> {
  const names = await trackNames(o.comp);
  const second = names.find((n) => n !== o.first);
  if (!names.includes(o.first) || !second || names.length !== 2) throw new Refused(`spread: --first must be one of ${names.join(", ")} (two tracks)`);
  const did = await make("spread", { first: o.first, second, s0: o.at, s1: o.at + o.span, comp: o.comp }, "spread");
  console.log(`spread at seq ${formatTimeHundredths(o.at)}: ${o.first} first, ${second} +${(did.seconds ?? 0).toFixed(1)} s`);
}

const VERBS = ["edge", "mute", "cut", "spread"] as const;
export type OpVerb = (typeof VERBS)[number];
const isVerb = (v: string): v is OpVerb => (VERBS as readonly string[]).includes(v);

/** Each verb's flags. */
const FLAGS: Record<OpVerb, { values: ["project", "comp", ...string[]]; booleans?: string[] }> = {
  edge: { values: ["project", "comp", "at", "clip", "edge", "to", "to-word", "word-at", "speaker"], booleans: ["before", "after"] },
  mute: { values: ["project", "comp", "at", "span", "speaker"] },
  cut: { values: ["project", "comp", "from", "to"] },
  spread: { values: ["project", "comp", "at", "first", "span"] },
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
  const { values, booleans = [] } = FLAGS[verb];
  const { options } = commandFlags(verb, { values: [...values, ...RECEIPT_FLAGS.values], booleans: [...booleans, ...RECEIPT_FLAGS.booleans] }, argv);
  const call = opFromArgs(verb, options);
  await onProject(verb, options, { comp: true });
  const comp = await compNamed(options.comp); // by its own name from here on
  await acting(comp, options, () => {
    switch (call.verb) {
      case "edge": return moveEdge({ comp, ...call.args });
      case "mute": return muteSpan({ comp, ...call.args });
      case "cut": return cutRange({ comp, ...call.args });
      case "spread": return spreadAt({ comp, ...call.args });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
