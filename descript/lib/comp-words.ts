/**
 * comp-words.ts — composition words (layer 4, lib/text-layer.ts → CompWord).
 *
 * A composition clip's words are its OWN text (composition formatting: the case, punctuation and
 * corrections made in the edit) paired with the words its media ref serves (RefWords: sequence
 * words for a sequence ref, track words for a track ref), on the clip's clock (RefT). That
 * pairing is the crossing into this layer: compClipWords.
 *
 * When a clip's text has drifted from the words under it, the ref's words stand in for the
 * clip's — plainly typed as such by refWordsStandIn, so the stand-in is visible where it
 * happens rather than looking like the clip's own text.
 */
import type { Tau } from "./types.js";
import { asCompWords, refWordsStandIn, type CompWord, type RefWords } from "./text-layer.js";
import { formattedWordsForTau, sliceFormattedWords, pairSlice } from "./text/resolve-formatted-words.js";
import { wordSliceIndex } from "./word-slice.js";

/** A composition clip's words: its text paired with the slice of `refWords` it plays.
 *  undefined for a spacer, script or blocked clip, an empty slice, or text that does not pair. */
export function compClipWords(tau: Tau, refWords: RefWords): CompWord[] | undefined {
  const paired = formattedWordsForTau(tau, refWords);
  return paired && asCompWords(paired);
}

/** A composition clip's words, or — when its text does not pair — the ref's words for its span
 *  standing in. Callers check the clip has an audio segment. */
export function compClipWordsOrStandIn(tau: Tau, refWords: RefWords): CompWord[] {
  const a = tau.audioSegment!;
  return compClipWords(tau, refWords) ?? refWordsStandIn(sliceFormattedWords(refWords, a.offset, a.duration));
}

/**
 * Every composition clip's words, concatenated (`ResolvedComposition.formattedWords`).
 *
 * For each tau: skip spacers, blocked and script clips; look up its ref's words in
 * `wordsById`; slice them to the clip's span; pair the clip's text against the slice.
 *
 * `wordsById` holds the combined sequence ref's words and, for duplicate-audio tracks (same
 * recording, different cameras) whose clips cite per-track refs, those tracks' words too.
 *
 * Drift: the clip's text does not pair with the words in its span. This is not an edge case,
 * and the dominant cause is one-directional. Comp tau text is SUBTRACTIVE-ONLY: `carveText`
 * (lib/store/apply-edits.ts) distributes the ORIGINAL tau's words across the new specs, so
 * widening a clip — sliding a trim handle back open — never re-adds the words the clip now
 * covers. `pairTextWithAlignment` is strict 1:1 lockstep and throws in BOTH directions (extra
 * text words, and unmatched alignment words left over), so a widened clip lands here every time.
 *
 * Skipping the clip then threw away EVERY word of it, not just the uncovered tail — so widening
 * a clip made it show FEWER words than before, and the FST fold went silent on exactly the clips
 * just edited while the source lane kept showing them (it reads TRACK words, and a fold trim
 * never touches track taus).
 *
 * The slice is the ref's words for this clip's span, already filtered to the active set: it IS
 * what the clip plays. Standing it in is the additive refresh path `subtractTauTextByAlignment`
 * documents ("render directly from the new sliced sequence words"). The cost is composition-level
 * formatting — punctuation and caps live in the comp text, so a recovered clip renders bare.
 * That is the same tradeoff that function's own fallback takes: correct-but-plain beats silently
 * absent.
 */
export function formattedWordsForComposition(taus: Tau[], wordsById: Map<string, RefWords>): CompWord[] {
  const result: CompWord[] = [];
  // compClipWordsOrStandIn per clip, with each ref's words sliced through one index (a scan
  // of the whole ref per clip made this clips × words on every resolve).
  const slicers = new Map<string, (start: number, end: number) => RefWords>();
  for (const tau of taus) {
    if (!tau.audioSegment?.mediaRefId) continue;
    if (tau.isScriptClip) continue;
    if (tau.isBlocked) continue;
    const refId = tau.audioSegment.mediaRefId;
    const refWords = wordsById.get(refId);
    if (!refWords) continue;
    let slice = slicers.get(refId);
    if (!slice) slicers.set(refId, (slice = wordSliceIndex(refWords)));
    const a = tau.audioSegment;
    const sliced = slice(a.offset, a.offset + a.duration);
    const paired = pairSlice(tau, sliced);
    result.push(...(paired ? asCompWords(paired) : refWordsStandIn(sliced)));
  }
  return result;
}
