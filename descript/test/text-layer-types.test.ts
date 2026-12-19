/**
 * The text layers (lib/text-layer.ts) do not pass for each other. Each `@ts-expect-error` line
 * is a mix that must stay a compile error: `npx tsc --noEmit` fails if one starts compiling.
 * The runtime assertions only keep vitest from reporting an empty file.
 */
import { describe, it, expect } from "vitest";
import type { AlignmentWord, FormattedWord } from "../lib/types.js";
import type { RawWord, SeqWord, TrackWord } from "../lib/text-layer.js";
import { formattedWordsForTrack } from "../lib/resolve-formatted-words.js";

declare const raw: RawWord[];
declare const combined: AlignmentWord[];
declare const track: TrackWord[];
declare const seq: SeqWord[];

function mixes(): void {
  // @ts-expect-error a recording's raw words are not track words
  const a: TrackWord[] = raw;
  // @ts-expect-error track words are not raw words
  const b: RawWord[] = track;
  // @ts-expect-error a sequence's combined alignment is not a recording's
  formattedWordsForTrack([], combined);
  // @ts-expect-error raw words are not formatted words of any layer
  const c: FormattedWord[] = raw;
  // @ts-expect-error track words are not sequence words
  const d: SeqWord[] = track;
  // @ts-expect-error sequence words are not track words
  const e: TrackWord[] = seq;
  void [a, b, c, d, e];
}

describe("text layers", () => {
  it("are distinct types (checked by tsc, see the @ts-expect-error lines)", () => {
    expect(typeof mixes).toBe("function");
  });
});
