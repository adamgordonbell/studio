/**
 * lib/filler-mutes.ts — `descript problems list --rule filler --mutes`: the fillers that are free to mute.
 *
 * In: the words a composition plays and its open filler rows. Out: what to print: the ums and uhs with real quiet around
 * them as one command, and each "like" and "right" in its sentence, with why it may be one to keep. Those are never in
 * the command: only a reader can say which are doing work, so they go by the ids the reader names. It writes nothing.
 */
import { isUm, mayBeKept } from "./filler-keep.js";
import type { HeardWord } from "./plays.js";
import type { IdRow } from "./problem-loop.js";
import { formatTimeTenths } from "./utils.js";

export interface ToMute { id: string; at: number; speaker: string; text: string; sentence: string; under: boolean; keep?: string }
export interface Mutes { batch: ToMute[]; read: ToMute[]; short: ToMute[]; doubtful: ToMute[] }

/** Words of it to show each side. */
const SIDE = 9;

/** The word a row is of, among those played; -1 when its word is not in the transcript there. */
function wordOf(words: readonly HeardWord[], r: IdRow): number {
  const from = (r.compTime ?? 0) - 0.3, to = (r.compTimeEnd ?? 0) + 0.1, said = (r.text ?? "").toLowerCase().split(/\s+/);
  return words.findIndex((w) => w.start >= from && w.start <= to && w.speaker.toLowerCase() === r.speaker && said.includes(w.key));
}

export function mutesOf(words: readonly HeardWord[], rows: readonly IdRow[]): Mutes {
  const out: Mutes = { batch: [], read: [], short: [], doubtful: [] };
  for (const r of rows) {
    if (r.rule !== "tau-filler" || !r.quiet || r.compTime == null) continue;
    const i = wordOf(words, r), n = (r.text ?? "").split(/\s+/).length, um = isUm(r.text);
    const near = (a: number, b: number) => words.slice(Math.max(0, a), b).map((w) => w.text).join(" ");
    const keep = i < 0 || um ? undefined : Array.from({ length: n }, (_, k) => mayBeKept(words, i + k)).find(Boolean);
    const m: ToMute = {
      id: r.id, at: r.compTime, speaker: r.speaker ?? "?", text: r.text ?? "", under: !!r.otherTalking,
      sentence: i < 0 ? `[${r.text}] (not in the transcript there)` : `${near(i - SIDE, i)} [${near(i, i + n)}] ${near(i + n, i + n + SIDE)}`.trim(), ...(keep ? { keep } : {}),
    };
    (r.conf === "low" || i < 0 ? out.doubtful : r.shortQuiet ? out.short : um ? out.batch : out.read).push(m);
  }
  return out;
}

export function mutesLines({ batch, read, short, doubtful }: Mutes, mute: (ids: string[]) => string): string[] {
  const line = (m: ToMute) => `  ${m.id}  ${formatTimeTenths(m.at).padStart(8)}  ${m.speaker}: ${m.sentence}${m.under ? "  (someone else is talking: they are not touched)" : ""}${m.keep ? `  KEEP? ${m.keep}` : ""}`;
  const out = [`${batch.length} um / uh with quiet on both sides, free to mute together:`, ...batch.map(line)];
  if (batch.length > 0) out.push("", `  ${mute(batch.map((m) => m.id))}`);
  out.push("", `${read.length} like / right with quiet on both sides. Read each sentence, and mute the ones that do no work by id. KEEP? is a hint, not a decision:`, ...read.map(line));
  if (short.length > 0) out.push("", `${short.length} not free: the quiet beside them is very short, the next word almost runs in. Listen, then mute by id:`, ...short.map(line));
  if (doubtful.length > 0) out.push("", `${doubtful.length} whose label is in doubt (another word may be under it, or the transcript has no such word there): listen first:`, ...doubtful.map(line));
  return out;
}
