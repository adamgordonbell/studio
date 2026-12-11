/**
 * "Which words does a span show?" — the one definition of span↔word membership
 * that both build verifies must agree on.
 *
 * Alignment word times (from the speech recognizer) and span cut times (from the
 * build) are computed independently, so a word that conceptually sits exactly on a
 * span edge can land a few milliseconds to either side. Every word-in-span test in
 * the build absorbs that with EDGE_EPS of slack.
 *
 * The subtle part — and the reason this is named rather than inlined — is that the
 * END of a span is rounded STRICTLY (`t1 - EPS`), while attribution elsewhere
 * rounds the SAME edge the opposite way (tolerantly, `t1 + EPS`). Those aren't
 * inconsistent; they answer different questions:
 *
 *   - "is this word SHOWN by the span?"  → strict end (here). A word clinging to
 *     the last few ms of a span reads as clipped, so it belongs to the NEXT span,
 *     not this one. This is exactly the rule Descript uses to decide which words a
 *     span contributes to the transcript, so a span's shown-word set stays honest.
 *   - "did a pass CLAIM this word?"      → tolerant end (see assembly-verify
 *     `claims`). Attribution is generous on purpose: a word grazing a recorded
 *     pass boundary should be labeled that pass's intentional re-add, not flagged
 *     an unattributed defect.
 *
 * Because "shown" is the strict one and it's used by TWO verifies — the
 * pre-assembly matching verify (`roundtrip-verify` `spanTokens`) and the
 * post-assembly coverage verify (`assembly-verify` `plays`) — it lived as two
 * independent copies of the same comparison and could silently drift. One place now.
 */

/** Edge slack (s) that absorbs alignment-vs-cut rounding at every word-in-span
 *  test. 10 ms — well under a word, well over float/rounding noise. */
export const EDGE_EPS = 0.01;

/** True when a word whose onset is `onset` is SHOWN by the span `[t0, t1]`: onset
 *  falls in the half-open interval, EDGE_EPS-tolerant at the start and STRICT at
 *  the end (see the module header for why the end is strict). The canonical
 *  span↔word membership rule — `spanTokens` and `plays` both call it. */
export const spanShowsWord = (t0: number, t1: number, onset: number): boolean =>
  onset >= t0 - EDGE_EPS && onset < t1 - EDGE_EPS;
