/** music-tones.ts — a take of music made here, each bar named by a letter: bars of one letter sound the same. */
import { noteFrames, NOTE_SR, type NoteFrames } from "../lib/audio/note-frames.js";

/** s — a bar, and where the first one starts */
export const BAR = 1, FIRST = 0.13;
const LETTERS = "ABCDEFGHIJKLMNOP";
/** A bar for each letter: four notes, others in each; and after them a last note that rings. */
export function take(bars: string): Float32Array {
  const out = new Float32Array(Math.ceil((FIRST + bars.length * BAR + 2) * NOTE_SR));
  const note = (at: number, midi: number, long: number) => {
    const from = Math.round(at * NOTE_SR), hz = 440 * 2 ** ((midi - 69) / 12);
    for (let i = 0; i < long * NOTE_SR && from + i < out.length; i++) out[from + i] += 0.4 * Math.exp((-4 * i) / NOTE_SR) * Math.sin((2 * Math.PI * hz * i) / NOTE_SR);
  };
  [...bars].forEach((b, k) => { for (let n = 0; n < 4; n++) note(FIRST + k * BAR + n / 4, 36 + ((LETTERS.indexOf(b) * 7 + n * 5 * (1 + (LETTERS.indexOf(b) % 3))) % 30), 0.25); });
  note(FIRST + bars.length * BAR, 40, 2);
  return out;
}
export const sound = (bars: string): Promise<NoteFrames> => noteFrames(take(bars), bars);
