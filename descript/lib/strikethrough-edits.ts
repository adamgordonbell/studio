/**
 * strikethrough-edits.ts — Struck-through Script segments → blocked-tau edits.
 *
 * Pure diff, no LLM. Takes mapped segments (toMappedSegments), an edited copy
 * whose text carries ~~strikethrough~~ markers, and the composition's
 * formattedWords; emits replaceTau edits that split each affected tau into
 * unblocked + blocked + unblocked spans at word boundaries.
 *
 * This is the apply path for externally-produced strikes (a cleaned/struck
 * markdown coming back from outside the program) — see
 * reference/remove-retakes/.
 */

import { extractWords, normalizeWord } from "./text/formatted-word.js";
import { pairSlice, sliceFormattedWords } from "./text/resolve-formatted-words.js";
import type { Edit, TauSpec } from "./store/types.js";
import type { FormattedWord } from "./types.js";
import { plus, type RefT } from "./clock-types.js";
import { MIN_TRIM_DUR } from "./fst/edits.js";

/**
 * Diff struck-through Script segments against original mapped segments.
 *
 * For each original tau with a corresponding edited segment:
 * 1. Parse ~~ blocked regions from the edited text
 * 2. If no blocked regions, skip (no edit needed)
 * 3. Use pre-computed formattedWords for word boundaries + timing
 * 4. Split the tau into multiple TauSpecs: unblocked + blocked + unblocked
 * 5. Emit a replaceTau edit
 */
/** A struck tau the diff could not safely apply (word drift, no alignment). */
export interface StrikeSkip {
  tauId: string;
  text: string;
  reason: string;
}

export function diffStrikethrough(
  mapped: { segment: { type: string; text: string; speaker?: string }; tau: import("./types.js").Tau | null }[],
  editedSegments: { type: string; text: string; speaker?: string }[],
  sequenceWordsById: Pick<ReadonlyMap<string, FormattedWord<RefT>[]>, "get">,
  skips?: StrikeSkip[],
): Edit[] {
  const speechMapped = mapped.filter(
    (m) => m.segment.type === "speech" && m.tau !== null,
  ) as { segment: { type: string; text: string }; tau: import("./types.js").Tau }[];

  const editedSpeech = editedSegments.filter((s) => s.type === "speech");

  // Group consecutive mapped segments that share a tau into one unit. A single
  // combined multi-voice tau is split into multiple per-speaker mapped segments
  // (see toMappedSegments); they arrive contiguously and all reference the same
  // tau. We diff once per tau against its full word range, so the collected
  // edited text must cover ALL of that tau's segments (not just the first).
  // Single-segment taus (the common case) form groups of size one and behave
  // exactly as before.
  const tauGroups: { tau: import("./types.js").Tau; origWordCount: number }[] = [];
  for (const { segment: origSeg, tau } of speechMapped) {
    const wordCount = extractWords(origSeg.text).length;
    const last = tauGroups[tauGroups.length - 1];
    if (last && last.tau.id === tau.id) {
      last.origWordCount += wordCount;
    } else {
      tauGroups.push({ tau, origWordCount: wordCount });
    }
  }

  // Match edited segments back to original taus by word count. Consumption is
  // per GROUP (linear through editedSpeech), but a tau overlap-split by
  // chronological ordering yields NON-consecutive groups for the same tau —
  // its pieces interleave with the other speaker. Aggregate a tau's collected
  // texts across all its groups first (pieces arrive in source-time order, the
  // same order its sliced words come back in), then diff once per tau.
  const edits: Edit[] = [];
  let editedIdx = 0;
  const byTau = new Map<string, { tau: import("./types.js").Tau; texts: string[] }>();

  for (const { tau, origWordCount } of tauGroups) {
    // Consume edited segments matching this group's words
    let consumedWords = 0;
    while (editedIdx < editedSpeech.length && consumedWords < origWordCount) {
      const editSeg = editedSpeech[editedIdx];
      // Count words ignoring ~~ markers
      const stripped = editSeg.text.replace(/~~/g, "");
      const segWords = extractWords(stripped);
      let entry = byTau.get(tau.id);
      if (!entry) byTau.set(tau.id, (entry = { tau, texts: [] }));
      entry.texts.push(editSeg.text);
      consumedWords += segWords.length;
      editedIdx++;
    }
  }

  for (const { tau, texts } of byTau.values()) {
    const editedText = texts.join("\n\n");

    // Parse blocked regions
    const { stripped, regions } = parseBlockedRegions(editedText);
    if (regions.length === 0) continue;

    // Get formattedWords for this tau's time range
    const seg = tau.audioSegment;
    if (!seg?.mediaRefId) {
      // Text-only tau (e.g. an unmatched-quote placeholder from build) — there
      // is no audio to block; a strike here can only be dropped.
      skips?.push({ tauId: tau.id, text: editedText.replace(/~~/g, "").slice(0, 60), reason: "text-only tau (no audio) — strike dropped" });
      continue;
    }

    // Slice THIS ref's source words by the tau's range. Slicing a flat
    // composition-level word list is wrong twice over: comps referencing
    // several recordings interleave source clocks (a time-range grabs words
    // from every ref), and trim-silence's outward word-snap makes adjacent
    // taus both carry the boundary word (duplicate entries in the concat).
    // The per-ref source alignment has each word exactly once.
    const seqWords = sequenceWordsById.get(seg.mediaRefId);
    if (!seqWords) {
      skips?.push({ tauId: tau.id, text: editedText.replace(/~~/g, "").slice(0, 60), reason: `no words for mediaRef ${seg.mediaRefId}` });
      continue;
    }
    const tauWords = sliceFormattedWords(seqWords, seg.offset, seg.duration);
    if (tauWords.length === 0) {
      skips?.push({ tauId: tau.id, text: editedText.replace(/~~/g, "").slice(0, 60), reason: "no aligned words for tau" });
      continue;
    }

    // the clip's own spelling and breaks, which need not be the sequence's
    const said = pairSlice(tau, tauWords) ?? tauWords;

    // Determine blocked status for each word by walking the stripped text.
    // The stripped text's normalized words correspond 1:1 to formattedWords.
    const wordBlocked: boolean[] = [];
    const tokenRe = /(\S+)(\s*)/g;
    let charPos = 0;
    let m;
    while ((m = tokenRe.exec(stripped)) !== null) {
      const norm = normalizeWord(m[1]);
      if (!norm) {
        // Punctuation-only token — advance position but don't add to wordBlocked
        charPos += m[1].length + m[2].length;
        continue;
      }
      wordBlocked.push(isCharBlocked(charPos, regions));
      charPos += m[1].length + m[2].length;
    }

    // Mismatch between stripped text words and formattedWords — skip (drift)
    if (wordBlocked.length !== tauWords.length) {
      skips?.push({
        tauId: tau.id,
        text: stripped.slice(0, 60),
        reason: `word drift: ${wordBlocked.length} words in struck text vs ${tauWords.length} aligned`,
      });
      continue;
    }

    // Group consecutive words by blocked status → spans → TauSpecs
    const newTaus: TauSpec[] = [];
    let spanStart = 0;
    for (let i = 1; i <= tauWords.length; i++) {
      if (i === tauWords.length || wordBlocked[i] !== wordBlocked[spanStart]) {
        const spanWords = tauWords.slice(spanStart, i);
        const firstWord = spanWords[0];
        const lastWord = spanWords[spanWords.length - 1];

        const spanOffset = firstWord.startTime;
        const spanEnd = lastWord.endTime;
        const spanDuration = spanEnd - spanOffset;

        // Build text from formatted words, preserving original whitespace.
        const isLastSpan = i === tauWords.length;
        const text = said.slice(spanStart, i).map((w) => w.formatted + w.trailing).join("")
          || (isLastSpan ? "\n" : " ");

        const spec: TauSpec = {
          mediaRefId: seg.mediaRefId,
          offset: spanOffset,
          duration: spanDuration,
          text,
          suppressAutoMerge: true,
        };
        if (wordBlocked[spanStart]) spec.isBlocked = true;
        if (seg.speed !== undefined && seg.speed !== 1) spec.speed = seg.speed;
        if (seg.gain !== undefined && seg.gain !== 1) spec.gain = seg.gain;

        newTaus.push(spec);
        spanStart = i;
      }
    }

    edits.push({
      type: "replaceTau",
      tauId: tau.id,
      newTaus: withoutSlivers(newTaus, seg),
      trim: true, // the pieces run from first word to last: the silence at the clip's edges was not cut by hand
    });
  }

  return edits;
}

/** The pieces of a clip, each reaching the next, or the clip's edge, where less than a frame lies between:
 *  that is no pause to take out, and no edit is so short that a row records it. */
function withoutSlivers(pieces: TauSpec[], clip: { offset: RefT; duration: number }): TauSpec[] {
  const sliver = (from: number, to: number) => to > from && to - from < MIN_TRIM_DUR;
  const [first, end] = [pieces[0]?.offset, plus(clip.offset, clip.duration)];
  return pieces.map((p, i) => {
    if (p.offset === undefined || p.duration === undefined || first === undefined) return p;
    const from = i === 0 && sliver(clip.offset, first) ? clip.offset : p.offset, was = plus(p.offset, p.duration);
    const next = pieces[i + 1]?.offset ?? end;
    return { ...p, offset: from, duration: (sliver(was, next) ? next : was) - from };
  });
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Parse ~~ blocked regions in text. Returns the stripped text
 * (markers removed) and character ranges that were inside ~~ markers.
 * (Same logic as fromScript's parseBlockedRegions.)
 */
function parseBlockedRegions(text: string): { stripped: string; regions: { start: number; end: number }[] } {
  let stripped = "";
  const regions: { start: number; end: number }[] = [];
  let inStrike = false;
  let strikeStart = 0;
  let pos = 0;

  while (pos < text.length) {
    if (pos + 1 < text.length && text[pos] === "~" && text[pos + 1] === "~") {
      if (!inStrike) {
        strikeStart = stripped.length;
      } else {
        regions.push({ start: strikeStart, end: stripped.length });
      }
      inStrike = !inStrike;
      pos += 2;
    } else {
      stripped += text[pos];
      pos++;
    }
  }

  return { stripped, regions };
}

/** Check if a character position falls inside a blocked region. */
function isCharBlocked(pos: number, regions: { start: number; end: number }[]): boolean {
  return regions.some((r) => pos >= r.start && pos < r.end);
}
