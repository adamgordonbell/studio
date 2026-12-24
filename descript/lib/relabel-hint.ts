/** What puts labels right that are missing, short or of other words: the end of every complaint about them.
 *  Written out, not made by lib/command-line.ts: most of lib reaches this file, and the command table would
 *  be an input of most tests. test/check-rows.test.ts holds it to the line the table makes. */
export const RELABEL_HINT = "run `descript label <project>`";

/** In brackets after it, how long that takes for one track `seconds` long, when that is known: what
 *  python/tile.py keeps of a recording's sound for 30
 *  days saves most of it. Measured on 170 min of audio: 1.1 min with the sound kept, 6.8 min without. */
export function relabelTime(seconds: number | undefined): string {
  if (!seconds) return "";
  const minutes = (perHour: number) => Math.max(1, Math.round((seconds / 3600) * perHour));
  const kept = minutes(0.4), whole = minutes(2.4);
  return ` (about ${kept} min${whole > kept ? `, or ${whole} if it was not labelled on this machine in the last 30 days` : ""})`;
}
