/**
 * level-text.ts — a LevelResponse as lines to read: for each speaker, the track as recorded over the track
 * as edited, a character a step, its words by what became of them, and a line that sums it up.
 *
 * Pure. Every difference is in the characters: none is in a colour.
 */
import type { LaneWordState } from "./fst/lane-words.js";
import type { LevelResponse, TrackLevel } from "./fst/routes.js";
import { formatTimeHundredths as at } from "./utils.js";

const BARS = "▁▂▃▄▅▆▇█";
/** dBFS: at and under FLOOR is the lowest bar, and each bar after it is DB_A_BAR more. */
const FLOOR = -54, DB_A_BAR = 6;
/** Steps on one line. */
const WIDE = 60;

export function bar(level: number | null): string {
  if (level === null) return "-";
  if (level === 0) return "·";
  const i = Math.ceil((20 * Math.log10(level) - FLOOR) / DB_A_BAR);
  return BARS[Math.min(BARS.length - 1, Math.max(0, i))];
}
const KEY = `${BARS[0]} under ${FLOOR} dB … ${BARS[BARS.length - 1]} over ${FLOOR + DB_A_BAR * (BARS.length - 2)} dB   · silent   - nothing recorded there`.replace(/-(?=\d)/g, "−");

const STATE: Record<LaneWordState, string> = { played: "played", dominated: "under the other speaker", cut: "cut into by a clip edge", silenced: "under a silence" };

const num = (n: number | null): string => (n === null ? "?" : String(Number(n.toPrecision(2))));

/** What a speaker's track comes to over the stretch. */
export function summary({ speaker, noAudio, peak, silences }: TrackLevel): string {
  const parts = silences.map((s) => {
    const span = `${at(s.from)}–${at(s.to)}`;
    if (s.kind === "empty") return `silence put in ${span} (nothing recorded there)`;
    if (s.kind === "unknown") return `silent ${span} (what was recorded there cannot be told, edited ${num(s.edited)})`;
    return `muted ${span} (recorded peak ${num(s.recorded)}, edited ${num(s.edited)})`;
  });
  return `${speaker}: ${parts.join("; ") || `not muted (recorded peak ${num(peak.recorded)}, edited ${num(peak.edited)})`}${noAudio ? "; its audio could not be read" : ""}`;
}

/** The words, those next to each other in one state on one line. */
function wordLines(words: TrackLevel["words"]): string[] {
  const runs: { from: number; state: LaneWordState; words: string[] }[] = [];
  for (const { from, word, state } of words) {
    const last = runs.at(-1);
    if (last?.state === state) last.words.push(word);
    else runs.push({ from, state, words: [word] });
  }
  return runs.map((r) => `  ${at(r.from)}  ${STATE[r.state]}: ${r.words.join(" ")}`);
}

export function levelLines(r: LevelResponse): string[] {
  const steps = r.speakers[0]?.edited.length ?? 0;
  const out = [`"${r.sequence}" ${at(r.from)}–${at(r.to)}, ${steps} steps of ${r.step} s`, KEY];
  for (const s of r.speakers) {
    out.push("", summary(s));
    for (let i = 0; i < steps; i += WIDE) {
      const row = (levels: TrackLevel["edited"]): string => levels.slice(i, i + WIDE).map(bar).join("");
      out.push(`  ${at(r.from + i * r.step)}  recorded ${row(s.recorded)}`, `  ${" ".repeat(at(r.from + i * r.step).length)}  edited   ${row(s.edited)}`);
    }
    out.push(...wordLines(s.words));
  }
  return out;
}
