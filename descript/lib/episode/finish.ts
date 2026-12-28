/**
 * finish.ts — `finish.json`: what an episode's composition was when it was last settled, so that a program that cannot
 * read Descript can say what has changed since a step was done.
 *
 *   in      a resolved project, a composition, the count of open Fix rows
 *   out     a fingerprint of its words, one of its sound, one for each heading's words; the file, read and written whole
 *   owns    what counts as a change of the words, and what as one of the sound
 *   not     whether the episode is in step (`descript check`), or when to write the file (cli/settle.ts)
 *
 * Fingerprints are only ever compared. A change in how one is made reads as "everything changed": raise VERSION with it.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { findComp } from "../comp-edits.js";
import { pullComp } from "../comp-roundtrip/pull.js";
import { DEFAULT_FILLERS } from "../filler-detect.js";
import { isHeard } from "../heard.js";
import type { ResolvedProject, Tau } from "../types.js";

export const VERSION = 1;
export interface Prints { words: string; sound: string; sections: Record<string, string> }
export interface Finish extends Prints {
  version: typeof VERSION;
  /** when the project was read */
  at: string;
  project: string;
  composition: string;
  /** when this `sound` was first seen */
  sound_at?: string;
  /** null: they could not be counted */
  open_fix: number | null;
}

const print = (v: unknown): string => `sha256:${createHash("sha256").update(JSON.stringify(v)).digest("hex")}`;
/** to a tenth of a millisecond: what is left of a float after a save and a load */
const s4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** A muted um goes from the text too, and a mute is no change of the words: so the words a mute is for are never counted. */
const counted = (word: string): boolean => !DEFAULT_FILLERS.has(word);

/** The words under each heading, in the order heard. */
function sectionsOf(project: ResolvedProject, comp: string): Map<string, string[]> {
  const { map: { lines, words } } = pullComp(project, comp);
  let into: string[] = [];
  const out = new Map([["(opening)", into]]);
  for (const l of lines) {
    if ("h" in l) {
      let name = l.h;
      for (let n = 2; out.has(name); n++) name = `${l.h} (${n})`;
      out.set(name, (into = []));
    } else into.push(...words.slice(...l.w).flatMap((w) => (counted(w.n) ? [w.n] : [])));
  }
  if (!out.get("(opening)")?.length) out.delete("(opening)");
  return out;
}

const COUNTS = ["gain", "pan", "isMuted", "isSoloed", "effects", "suppressRoomtone"] as const;
const levels = (x: object): unknown[] => COUNTS.map((k) => (x as Record<string, unknown>)[k] ?? null);

/** What a composition plays, clip by clip: for a clip of a sequence, what each of its tracks plays there, silences included. */
function playedBy(project: ResolvedProject, comp: string): unknown {
  const { taus, composition } = findComp(project, comp), scenes = new Map(project.sequences.map((s) => [s.mediaRef.id as string, s.tracks]));
  /** the recording's own file: an enhanced one is another */
  const file = (ref: string): string => project.mediaRefById.get(ref)?.assetGuid ?? ref;
  const how = ({ gain = 1, speed = 1, effects = [], audioFades, channels }: NonNullable<Tau["audioSegment"]>) => [gain, speed, effects, audioFades ?? null, channels ?? null];
  /** a track from s0 to s1: runs of [seconds in, to, file, from, how], with what is silent left out */
  const track = (t: ResolvedProject["tracks"][number], s0: number, s1: number): unknown[] => {
    let at = 0;
    return t.scene.timeline.superTau.taus.flatMap((tau) => {
      const a = tau.audioSegment, from = at;
      if (!a) return [];
      at += a.duration / (a.speed ?? 1);
      const b0 = Math.max(from, s0), b1 = Math.min(at, s1);
      return isHeard(tau) && b1 - b0 > 1e-4 ? [[s4(b0 - s0), s4(b1 - s0), file(tau.audioSegment.mediaRefId), s4(a.offset + (b0 - from) * (a.speed ?? 1)), how(a)]] : [];
    });
  };
  const clips = taus.flatMap((tau) => {
    const a = tau.audioSegment;
    if (!a || tau.isBlocked) return [];
    if (!isHeard(tau)) return [[s4(a.duration)]];
    const ref = tau.audioSegment.mediaRefId, tracks = scenes.get(ref);
    return [[s4(a.duration), how(a), tracks ? tracks.map((t) => [levels(t.scene), track(t, a.offset, a.offset + a.duration)]) : [file(ref), s4(a.offset)]]];
  });
  // music and pictures lie on the timeline beside the clips, held to them by id
  const nth = new Map<string, number>(taus.map((t, i) => [t.id, i]));
  const beside = Object.entries(composition.timeline).flatMap(([name, part]) => {
    const { components } = (part ?? {}) as { components?: unknown };
    if (name === "superTau" || !Array.isArray(components)) return [];
    return components.map((c) => JSON.stringify(c, (k, v: unknown) => (k === "id" || k === "sortTiebreaker" ? undefined : typeof v === "string" ? nth.get(v) ?? v : v))).filter((c) => c.includes('"mediaRefId"'));
  });
  return { levels: [levels(composition), levels(composition.timeline.superTau)], clips, beside };
}

export function printsOf(project: ResolvedProject, comp: string): Prints {
  const sections = [...sectionsOf(project, comp)], said = sections.flatMap(([, w]) => w);
  // the words are in the sound's: where they have changed, so has it
  return { words: print(said), sound: print([said, playedBy(project, comp)]), sections: Object.fromEntries(sections.map(([h, w]) => [h, print(w)])) };
}

export const finishFile = (episodeDir: string): string => path.join(episodeDir, "finish.json");

/** The record as it stands; undefined when there is none that can be used. */
export function readFinish(episodeDir: string): Finish | undefined {
  try {
    const f = JSON.parse(fs.readFileSync(finishFile(episodeDir), "utf8")) as Partial<Finish> | null;
    return f?.version === VERSION && f.words && f.sound && f.sections ? (f as Finish) : undefined;
  } catch {
    return undefined;
  }
}

const about = (was: Finish | undefined, now: Pick<Finish, "project" | "composition">): Finish | undefined =>
  was?.project === now.project && was.composition === now.composition ? was : undefined;
const alike = (a: object, b: object): boolean => JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b));

/** What to write now: the record there is, where nothing it says has changed. */
export function nextFinish(before: Finish | undefined, now: Omit<Finish, "version" | "sound_at">): Finish {
  const was = about(before, now), { at, project, composition, words, sound, open_fix, sections } = now;
  if (was && was.words === words && was.sound === sound && was.open_fix === open_fix && alike(was.sections, sections)) return was;
  return { version: VERSION, at, project, composition, words, sound, sound_at: was?.sound === sound ? was.sound_at ?? was.at : at, open_fix, sections };
}

/** What changed since, in a few words each. */
export function changesSince(before: Finish | undefined, now: Prints & Pick<Finish, "composition" | "project">): string[] {
  const was = about(before, now);
  if (!was) return ["settled for the first time"];
  if (was.words !== now.words) {
    const changed = Object.keys(now.sections).filter((h) => was.sections[h] !== now.sections[h]);
    return [`the words changed${changed.length ? ` in ${changed.map((h) => `“${h}”`).join(", ")}` : ""}`];
  }
  return [...(was.sound !== now.sound ? ["the sound changed, the words did not"] : []), ...(alike(was.sections, now.sections) ? [] : ["the headings changed"])];
}

/** Written whole: whoever reads it finds the old one or the new one. */
export function writeFinish(episodeDir: string, finish: Finish): void {
  const file = finishFile(episodeDir), part = `${file}.${process.pid}.part`;
  fs.writeFileSync(part, `${JSON.stringify(finish, null, 2)}\n`);
  fs.renameSync(part, file);
}

/** A time with the offset of this machine's clock. */
export function localIso(d = new Date()): string {
  const off = -d.getTimezoneOffset(), two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19)}${off < 0 ? "-" : "+"}${two(Math.abs(off) / 60)}:${two(Math.abs(off) % 60)}`;
}
