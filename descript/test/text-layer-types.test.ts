/**
 * The text layers (lib/text-layer.ts) do not pass for each other. Each `@ts-expect-error` line
 * is a mix that must stay a compile error: `npx tsc --noEmit` fails if one starts compiling.
 * The runtime assertions only keep vitest from reporting an empty file.
 */
import { describe, it, expect } from "vitest";
import type { AlignmentWord, FormattedWord } from "../lib/types.js";
import type { CompWord, RawWord, RefWords, SeqWord, TrackWord } from "../lib/text-layer.js";
import { formattedWordsForTrack } from "../lib/resolve-formatted-words.js";
import { formattedWordsForComposition } from "../lib/comp-words.js";

declare const raw: RawWord[];
declare const combined: AlignmentWord[];
declare const track: TrackWord[];
declare const seq: SeqWord[];
declare const comp: CompWord[];
declare const loose: FormattedWord[];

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
  // @ts-expect-error sequence words are not composition words (refWordsStandIn says so)
  const f: CompWord[] = seq;
  // @ts-expect-error track words are not composition words
  const g: CompWord[] = track;
  // @ts-expect-error composition words are not the words a ref serves
  const r: RefWords = comp;
  // @ts-expect-error a composition pairs against layered ref words, not loose ones
  formattedWordsForComposition([], new Map([["ref", loose]]));
  // @ts-expect-error loose words are not composition words
  const l: CompWord[] = loose;
  // composition words still read as plain formatted words
  const ok: FormattedWord[] = comp;
  void [a, b, c, d, e, f, g, r, l, ok];
}

describe("text layers", () => {
  it("are distinct types (checked by tsc, see the @ts-expect-error lines)", () => {
    expect(typeof mixes).toBe("function");
  });
});
