/**
 * Rule: seq-stored-vs-rebuilt (assertion)
 *
 * A combined sequence's STORED alignment must match what re-deriving it from
 * the per-track transcripts produces. There is one derivation
 * (`rebuildSequenceFromTracks`); `create-project` writes L3 through it and
 * every edit path re-runs it, so stored and rebuilt are supposed to be equal.
 * Where they aren't, the stored L3 is carrying words the tracks don't support
 * or missing words they do.
 *
 * Why this rule has to exist: the stored combined alignment is what `build`
 * matches a draft against and what a composition reads, but nothing used to
 * show it. `dump --sequence` silently rebuilt in memory before printing, so a
 * project whose stored L3 had drifted still dumped a clean transcript. On
 * one episode that hid a 4.5% gap for four days — draft lines placed against words
 * that were in the transcript, in the tracks, and absent from the alignment,
 * which surfaced only as ~20 mystery SILENT lines at build time. `dump` now
 * reports what is stored, and this rule is where the divergence gets named.
 *
 * The re-derivation is our roll-up (the app's merge, lib/text/app-rollup.ts, on our inputs:
 * ROLLUP_VERSION 3, docs/app-rollup.md "Energy"). Where every track clip is on the 0.1 s grid it
 * is the app's to the byte, so an app-written sequence rebuilds to what is stored; off the grid
 * the app's truncated energy picks some crosstalk words differently from ours, and so does a
 * project last rolled up by our older merge (before 2026-10-25). Those choices are normal and
 * not checked. What must hold for ANY valid merge:
 *   - every stored word is a word one of the tracks plays there (no invented words);
 *   - every track word missing from the stored alignment overlaps another speaker's
 *     stored word (it was dominated), never a gap with nobody else talking — the
 *     same failure mode. Below the threshold this one stays quiet: an older roll-up's
 *     choices can leave a few (the app's own merge swallows a solo word now and then, and
 *     the rebuild reproduces that, so it no longer shows here).
 *
 * Threshold: reported as a word-count delta plus a first-divergence sample
 * rather than an exact-equality assertion. `reconcilePreservingEnds` reuses
 * value-equal entries, so equality is the expectation, but timing-derived
 * values can differ in the last decimal; the comparison is on the word
 * sequence, not on times.
 *
 * Fix: a partial rebuildSequenceAlignment seeded with a span around each missing or
 * invented word — re-merges only those spots and refreshes the comp text over them.
 * NOT a full re-merge: on a sequence last rolled up by our older merge, a full re-merge
 * also flips every crosstalk choice elsewhere (observed 2026-12-03: ~100 comp clips per
 * composition changed words, "110 that compresses" dropped from shipped draft2), and the
 * earlier full + preserveCompText form left ~470 comp clips drifted.
 */

import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import { trackWordsInSeqTime } from "../../store/partial-rebuild.js";
import { rebuildSequenceFromTracks } from "../../store/sequence-alignment.js";
import { trackReads } from "../../store/track-reads.js";
import { resolveProject } from "../../doc-helpers.js";
import { formatTimeTenths } from "../../utils.js";
import type { DescriptDocument, FormattedWord } from "../../types.js";
import type { SeqRefId } from "../../id-types.js";

/** How many diverging words to name in the message. */
const SAMPLE = 3;
/** Padding around each missing/invented word for the repair splice (seconds). */
const REPAIR_PAD = 0.5;

export interface SeqStoredVsRebuiltPayload {
  sequenceMediaRefId: SeqRefId;
  /** Padded spans of the missing and unsupported words (sequence clock). */
  spans: [number, number][];
}

export const seqStoredVsRebuiltRule = defineRule({
  name: "seq-stored-vs-rebuilt",
  description:
    "A sequence's stored combined alignment must equal a fresh roll-up from its tracks — a gap is words build can never match.",
  class: "assertion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)

  needs: ["project"],
  check(inp) {
    const { doc } = inp;
    const issues: Issue<"seq-stored-vs-rebuilt">[] = [];

    // The rebuild mutates the document it is handed, so it runs against a
    // throwaway copy — a lint check must never alter what it is inspecting.
    let scratch: DescriptDocument;
    try {
      scratch = structuredClone(doc);
    } catch {
      return issues; // non-cloneable doc (proxied draft) — nothing safe to do
    }

    const stored = inp.project; // read AFTER the scratch clone above: resolving clamps doc in place
    const rebuiltProject = resolveProject(scratch);

    for (const seq of stored.sequences) {
      const twin = rebuiltProject.sequences.find((s) => s.mediaRef.id === seq.mediaRef.id);
      if (!twin) continue;

      let rebuilt: FormattedWord[];
      let tracks: FormattedWord[][];
      try {
        tracks = trackWordsInSeqTime(trackReads(twin));
        rebuilt = rebuildSequenceFromTracks(rebuiltProject, twin);
      } catch (e) {
        issues.push({
          rule: "seq-stored-vs-rebuilt",
          severity: "warn",
          message: `could not re-derive sequence from tracks: ${(e as Error).message}`,
          location: `sequence ${seq.mediaRef.id.slice(0, 8)}`,
          fixable: false,
        });
        continue;
      }
      const stored = seq.alignment ?? [];
      // Same word: same text within T s (stored and track timings differ in the last decimals,
      // more where the app re-aligned). Dominated: another speaker's stored word within NEAR s.
      const T = 0.3, NEAR = 0.3;
      const bucket = <W extends { startTime: number }>(ws: W[]) => {
        const m = new Map<number, W[]>();
        for (const w of ws) { const k = Math.floor(w.startTime); (m.get(k) ?? m.set(k, []).get(k)!).push(w); }
        return m;
      };
      const around = <W extends { startTime: number }>(m: Map<number, W[]>, t: number) => [...(m.get(Math.floor(t) - 1) ?? []), ...(m.get(Math.floor(t)) ?? []), ...(m.get(Math.floor(t) + 1) ?? [])];
      const trackAll = bucket(tracks.flat());
      const storedB = bucket(stored);
      const norm = (x: string | undefined) => (x ?? "").toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
      const sameTime = (a: { startTime: number }, b: { startTime: number }) => Math.abs(a.startTime - b.startTime) < T;
      const invented = stored.filter((w) => !around(trackAll, w.startTime).some((x) => sameTime(x, w) && norm(x.bare) === norm(w.word)));
      // A track word our own merge also drops was dominated by energy (the other mic louder,
      // with or without a transcribed word) — any valid merge may drop it.
      const rebuiltB = bucket(rebuilt);
      const lost: FormattedWord[] = [];
      for (const w of tracks.flat()) {
        if (!around(rebuiltB, w.startTime).some((x) => sameTime(x, w) && norm(x.bare) === norm(w.bare))) continue;
        const near = around(storedB, w.startTime);
        if (near.some((x) => sameTime(x, w) && norm(x.word) === norm(w.bare))) continue;
        const sp = w.speaker?.speakerId;
        const dominated = near.some((x) => x.speaker?.speakerId !== sp && x.startTime < w.endTime + NEAR && x.endTime > w.startTime - NEAR);
        if (!dominated) lost.push(w);
      }
      const bad = lost.length + invented.length > 0.005 * tracks.flat().length;
      // A handful of missing words and nothing invented is the app's own roll-up: it drops a
      // few words the tracks still have (observed 2026-10-23: 36 solo words — "We have not
      // seen" lost "We"). The audio plays them; only the script is a word short. Not a problem.
      if (invented.length === 0 && !bad) continue;
      const sample = [
        ...lost.slice(0, SAMPLE).map((w) => `missing "${w.bare}" @seq ${formatTimeTenths(w.startTime)}`),
        ...invented.slice(0, SAMPLE).map((w) => `unsupported "${w.word}" @seq ${formatTimeTenths(w.startTime)}`),
      ].join(", ");
      issues.push({
        rule: "seq-stored-vs-rebuilt",
        // one episode's gap was 4.5% of words; a handful is a merge or re-alignment difference.
        // Only a real gap is auto-fixable: the fix is a full re-merge, which replaces every
        // stored crosstalk choice (with our rule, but a warn is no reason to touch them).
        severity: bad ? "error" : "warn",
        message:
          `stored alignment (${stored.length} words) is not a valid merge of its tracks: ` +
          `${lost.length} track word(s) missing with no other speaker over them, ${invented.length} word(s) no track plays ` +
          `(our full re-merge: ${rebuilt.length}); ${sample}`,
        location: `sequence ${seq.mediaRef.id.slice(0, 8)}`,
        fixable: bad,
        data: {
          sequenceMediaRefId: seq.mediaRef.id,
          spans: [...lost, ...invented].map((w) => [w.startTime - REPAIR_PAD, w.endTime + REPAIR_PAD] as [number, number]),
        },
      });
    }

    return issues;
  },

  fix(_project, issues) {
    const edits: Edit[] = [];
    for (const issue of issues) {
      // a warn-level gap is a few words of an older roll-up — not worth re-merging the sequence
      if (!issue.fixable) continue;
      const d = issue.data;
      if (!d?.sequenceMediaRefId || !d.spans?.length) continue;
      edits.push({
        type: "rebuildSequenceAlignment",
        sequenceMediaRefId: d.sequenceMediaRefId,
        spans: d.spans,
      });
    }
    return edits;
  },
});
