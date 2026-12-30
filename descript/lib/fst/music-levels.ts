/**
 * music-levels.ts — what is said of how loud the music of a bed is beside the voice.
 *
 *   in      the levels of a bed as they were measured (lib/audio/music-levels.ts)
 *   out     what of them is out of range, each with its place; and the line `music list` prints
 *   owns    how a level out of range is told
 *   not     the limits (music-limits.ts), the measuring
 */
import type { CompT } from "../clock-types.js";
import { formatTimeHundredths } from "../utils.js";
import { MUSIC_LEVELS, STEP_MOST, type MusicKind } from "./music-limits.js";
import type { MusicBed } from "./music-view.js";

/** dB beside the voice. */
export interface Stretch { from: CompT; to: CompT; db: number }
export interface BedLevels {
  /** dB of the talk near the bed, full scale being 0 */
  voice: number;
  kind: MusicKind;
  /** where the talk is silent, and under it, together: null where there is too little of it */
  alone: number | null;
  under: number | null;
  /** those long enough to be judged */
  stretches: { alone: Stretch[]; under: Stretch[] };
  /** where one recording, or part of one, follows another: how much louder it is, at the gains they have */
  steps: { at: CompT; by: number; file: string }[];
  /** where voice and music go furthest over full scale together, and by how many dB */
  over: { at: CompT; by: number } | null;
}
/** `failed`: it may be had another time. */
export interface Unmeasured { not: string; failed?: true }
/** By `levelKey`. */
export type MusicLevels = ReadonlyMap<string, BedLevels | Unmeasured>;
export const levelKey = (comp: string, bed: Pick<MusicBed, "id">): string => `${comp}/${bed.id}`;
export const unmeasured = (x: BedLevels | Unmeasured): x is Unmeasured => "not" in x;

export interface LevelFault {
  kind: "alone" | "under" | "step" | "clipping";
  start: CompT;
  end: CompT;
  /** tells it from the bed's others of its kind, whatever the numbers */
  which: string;
  says: string;
}

const beside = (db: number): string => `${Math.abs(db).toFixed(1)} dB ${db > 0 ? "over" : "under"} the voice`;
const range = (a: number, b: number): string => `${-b} to ${-a} under`;

/** What is out of range in a bed. Of several stretches off in the same way the first is given, and how many there are. */
export function levelFaults(x: BedLevels): LevelFault[] {
  const out: LevelFault[] = [], limits = MUSIC_LEVELS[x.kind];
  for (const kind of ["alone", "under"] as const) {
    const { least, most } = limits[kind], where = kind === "alone" ? "alone" : "under the talk";
    for (const [how, off] of [["loud", x.stretches[kind].filter((s) => s.db > most)], ["quiet", x.stretches[kind].filter((s) => s.db < least)]] as const) {
      if (!off.length) continue;
      const worst = off.reduce((a, b) => (how === "loud" === b.db > a.db ? b : a));
      const more = off.length > 1 ? `, in ${off.length} stretches from here on` : "";
      out.push({ kind, start: off[0].from, end: off[0].to, which: `${kind} ${how}`, says: `too ${how} ${where}: ${beside(worst.db)}${off.length > 1 ? " at worst" : ""}${more} (${range(least, most)} is usual)` });
    }
  }
  for (const [i, s] of x.steps.entries()) if (Math.abs(s.by) > STEP_MOST) {
    out.push({ kind: "step", start: s.at, end: s.at, which: `step ${i + 1}`, says: `${Math.abs(s.by).toFixed(1)} dB ${s.by > 0 ? "louder" : "quieter"} from one piece to the next, where ${s.file} comes in, and the volume line has no change there` });
  }
  if (x.over) out.push({ kind: "clipping", start: x.over.at, end: x.over.at, which: "clipping", says: `voice and music together go ${x.over.by.toFixed(1)} dB over full scale here, and will distort` });
  return out;
}

const signed = (db: number): string => `${db < 0 ? "−" : "+"}${Math.abs(db).toFixed(1)}`;
/** The lines under a bed in `music list`. */
export function levelLines(x: BedLevels | Unmeasured): string[] {
  if (unmeasured(x)) return [`levels  not known: ${x.not}`];
  const parts = [x.alone === null ? "never alone for long" : `alone ${signed(x.alone)}`, x.under === null ? "never under talk for long" : `under talk ${signed(x.under)}`];
  const biggest = x.steps.reduce((m, s) => (Math.abs(s.by) > Math.abs(m) ? s.by : m), 0);
  return [
    `levels  ${parts.join(", ")} dB beside the voice${x.steps.length ? `; biggest step between pieces ${signed(biggest)} dB` : ""}; ${x.over ? "over full scale" : "no clipping"}`,
    ...levelFaults(x).map((f) => `        ${formatTimeHundredths(f.start)}  ${f.says}`),
  ];
}
