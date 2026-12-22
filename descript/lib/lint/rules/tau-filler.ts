/**
 * Rule: tau-filler (suspicion; needs per-track audio for the track→labeling map)
 *
 * Flags the speaker's own FREE-STANDING filler / stop words (um, uh, like, "you
 * know", …) — the removal candidates for a `remove-fillers` tool. Shares the
 * detector in `lib/filler-detect.ts`, which reads EDGE FREEDOM from the per-track
 * labeling file (`.labels/`, tile.py v5): a filler is surfaced only when both its
 * edges dip toward the noise floor, because removing it makes one seam and that
 * seam is clean only if both faces sit near silence (and the other speaker isn't
 * talking under them). Each issue reports the CUT RANGE + the per-edge floor margin.
 *
 * Tiers (category), by the floor-margin (dB above floor) of the worst edge:
 *   - free: BOTH edges under freeDb (≈10) → removing makes a clean seam.
 *   - near: both under candDb (≈30) but one is in [freeDb, candDb) → close; listen.
 * Embedded fillers (an edge ≥candDb, or the other speaker voiced under it) are not
 * surfaced — removing them clicks.
 *
 * This is the cut-side mirror of tau-cut-sound (which flags edges on sound). A
 * suspicion, never auto-fixed: WHICH free-standing fillers to drop is editorial
 * (the editor keeps ~90% of them), so this lists candidates for review, not a
 * verdict. Listen first.
 */

import { asTrack } from "../../clock-types.js";
import { trackSpan, type TrackSpan } from "../finding-span.js";
import { defineRule, type Issue } from "../types.js";
import { staged } from "../inputs.js";
import type { Composition, Tau } from "../../types.js";
import type { TrackName } from "../../id-types.js";
import { renderedDuration, tauCompStarts } from "../../coordinate-clock.js";
import { detectFillers, othersAsPlayed, type FillerHit, type SttWord, type TrackLabeling } from "../../filler-detect.js";
import { labelCoverage, RELABEL_HINT } from "../../labels.js";
import { trackToSeq, srcSpanToSeq, requireClock, DIRECT_CLOCK, trackNamesByRef } from "../../audio/track-clock.js";

const MIN_AUDIO_TAUS = 4; // skip seed/import comps
const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

export type TauFillerPayload = {
  compName: string;
  tauId: string;
  refId: string;
  compTime: number;
  compTimeEnd: number;
  runStart: number;
  runEnd: number;
  seqStart: number;
  seqEnd: number;
  speaker: string;
  category: string;
  otherTalking: boolean;
  text: string;
  conf: string;
  confWhy: string | undefined;
} & TrackSpan;

export const tauFillerRule = defineRule({
  name: "tau-filler",
  description:
    "Free-standing filler/stop word (um, uh, like, 'you know') whose edges dip to the noise floor — a clean removal candidate, reported with its cut range and per-edge floor margin. Edge freedom is read from the per-track labeling file (descript/.labels/, tile.py v5). WHICH to drop is editorial; never auto-fix.",
  class: "suspicion",

  needs: ["tracks", "labels", "project", "clocks"],
  check(inp) {
    const { doc } = inp;
    const issues: Issue<"tau-filler">[] = [];
    // The detection reads the tracks, their labels and clocks, never a composition: a relint
    // after a composition edit takes it from the last one (lint/inputs.ts staged).
    const { truncated, labelings, hits } = staged(inp, "tau-filler:hits", () => {
      const { tracks, labels: trackLabels } = inp;
      // Read the per-track labeling file (the same file FST/build read) for each track's
      // edge freedom; map the track's speaker identity onto it. No labeling ⇒ no candidates.
      const labelings: TrackLabeling[] = [];
      const stt = new Map<TrackName, SttWord[]>();
      const truncated: string[] = [];
      for (const tr of tracks) {
        const labels = trackLabels.forTrack(tr.name);
        if (!labels) continue;
        // A truncated labeling yields findings for the covered head and silence for the
        // rest, which reads as "this track is clean" — worse than reporting nothing,
        // because it looks complete. Drop the track and say so.
        const cov = labelCoverage(labels, tr.rms.length / tr.hz);
        if (cov?.short) {
          truncated.push(`${tr.name} (${cov.message})`);
          continue;
        }
        labelings.push({ speakerId: tr.speakerId, name: tr.name, labels });
        // the track's STT alignment words — the independent opinion behind conf
        stt.set(
          tr.name,
          tr.words.map((w) => ({ text: w.w, start: w.t, end: w.e })),
        );
      }
      if (labelings.length === 0) return { truncated, labelings, hits: [] as FillerHit[] };
      const { clocks } = inp; // resolved here, after the labeling reads, as before
      // "Someone else is talking over it" is judged on what plays together now (through the
      // scene clocks), not on the two recordings at the same instant.
      return { truncated, labelings, hits: detectFillers(labelings, { stt, othersOn: othersAsPlayed(labelings, clocks) }) };
    });
    // Surface the dropped tracks as a finding of their own. The Problems panel is where
    // an editor already looks, and "no filler candidates" is indistinguishable from a
    // clean episode unless the missing data says so out loud.
    if (truncated.length > 0) {
      issues.push({
        rule: "tau-filler",
        severity: "warn",
        message: `filler detection skipped — truncated labeling on ${truncated.join(", ")}; ${RELABEL_HINT}`,
        location: ".labels/",
        fixable: false,
      });
    }
    if (labelings.length === 0) return issues;
    const { project, clocks } = inp;
    if (hits.length === 0) return issues;

    // Label hits live on each track's RAW source clock; comp clips carry
    // SEQUENCE-timeline offsets (see lib/audio/track-clock.ts). Map each hit's
    // word run + cut span into sequence time once — a hit whose run has no
    // contiguous sequence image (removed/split at the track level) can't be in
    // any kept clip. Raw spans are KEPT alongside: the ignore keys and fixture
    // locators are label-space identities and must survive scene edits.
    const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id));
    // A hit belongs only to clips playing from its OWN track's sequence (or the track's own
    // ref). Each sequence has its own clock: on a comp that plays from two (e.g. an
    // interview plus a solo narration) an interview filler's seconds also fall inside some narration
    // clip, and without this the row named — and the Remove button cut — the narration clip.
    // Unknown ref → every hit (the old behaviour); single-sequence projects are unchanged.
    const namesByRef = trackNamesByRef(project);
    // Only a sequence-clock comp needs the mapped spans (the per-track-ref branch
    // below reads raw label spans directly). Map through the clock only when one
    // exists, and REQUIRE the clock there — a missing one would silently identity-map
    // a hit and place it in the wrong kept clip (see lib/audio/track-clock.ts).
    const seqComp = (doc.compositions ?? []).some((c) =>
      (c.timeline?.superTau?.taus ?? []).some(
        (t) => t.audioSegment?.mediaRefId && seqIds.has(t.audioSegment.mediaRefId),
      ),
    );
    type Mapped = { h: FillerHit; run: { s0: number; s1: number }; cut0: number; cut1: number };
    const mapped: Mapped[] = [];
    for (const h of hits) {
      const segs = seqComp ? requireClock(clocks, h.name, "tau-filler") : DIRECT_CLOCK;
      const run = srcSpanToSeq(segs, h.start, h.end);
      if (!run) continue;
      // The tail is silence and may cross a scene boundary — clamp to the run's image.
      const cut0 = trackToSeq(segs, h.cutStart) ?? run.s0;
      const cut1 = trackToSeq(segs, h.cutEnd) ?? run.s1;
      mapped.push({ h, run, cut0, cut1 });
    }

    const comps: Composition[] = doc.compositions ?? [];
    for (const comp of comps) {
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      const audioTaus = taus.filter((t) => t.audioSegment?.mediaRefId);
      if (audioTaus.length < MIN_AUDIO_TAUS) continue;
      const compName = comp.name ?? "?";

      type Found = {
        tauId: string; // the containing clip — the board re-resolves the row's LIVE comp time from it
        refId: string; // that clip's mediaRefId — the clock seq0/seq1 live on (the cut's ref filter)
        ct0: number;
        ct1: number;
        ctWordEnd: number; // where the word run ends inside [ct0,ct1] — the rest is tail
        s0: number;
        s1: number;
        rs0: number; // stable word-run span (raw label clock) — the veto identity
        rs1: number;
        seq0: number; // cut span in the containing clip's ref clock (edit coordinates)
        seq1: number;
        text: string;
        name: string;
        sdb: number;
        edb: number;
        cat: string;
        other: boolean; // another speaker is talking over it: silence only, never a cut
        conf: string;
        confWhy?: string;
      };
      const found: Found[] = [];
      const starts = tauCompStarts(taus);
      taus.forEach((tau, i) => {
        const a = tau.audioSegment;
        if (!a?.mediaRefId || a.offset == null || a.duration == null) return;
        // Sequence-referenced clips carry sequence-clock offsets (the normal
        // case) — compare against the hits' mapped spans. A per-track-referenced
        // clip (duplicate-audio exception) is already on the raw label clock.
        const seqClock = seqIds.has(a.mediaRefId);
        const srcStart = a.offset,
          srcEnd = a.offset + a.duration,
          compStart = starts[i],
          speed = a.speed || 1,
          renderedEnd = compStart + renderedDuration(a);
        const ownNames = namesByRef.get(a.mediaRefId);
        for (const m of mapped) {
          const h = m.h;
          if (ownNames && !ownNames.has(h.name)) continue; // another sequence's clock
          const run = seqClock ? m.run : { s0: h.start, s1: h.end };
          const cut0 = seqClock ? m.cut0 : h.cutStart;
          const cut1 = seqClock ? m.cut1 : h.cutEnd;
          // EPS: the clock mapping is float arithmetic; a run flush against a clip
          // boundary must still count as inside.
          if (run.s0 < srcStart - 1e-6 || run.s1 > srcEnd + 1e-6) continue; // filler not inside this kept tau
          if (h.category === "embedded") continue; // run-together — not a clean candidate
          const cat = h.category;
          // map the trough-snapped cut range into comp time via the clock's up-map
          // (compStart + (ref − offset)/speed); clamp to this tau's comp span (a
          // trough can snap just outside it)
          found.push({
            tauId: tau.id,
            refId: a.mediaRefId,
            ct0: Math.max(compStart, compStart + (cut0 - srcStart) / speed),
            ct1: Math.min(renderedEnd, compStart + (cut1 - srcStart) / speed),
            ctWordEnd: Math.min(renderedEnd, compStart + (run.s1 - srcStart) / speed), // word↔tail split, display only
            s0: h.cutStart, // RAW label-space cut range — legacy ignore-key + fixture identity
            s1: h.cutEnd,
            rs0: h.start, // RAW word-run span — the drift-proof veto identity (finding-id.ts)
            rs1: h.end,
            seq0: Math.max(srcStart, cut0), // cut range in the CLIP'S REF clock — what an edit needs
            seq1: Math.min(srcEnd, cut1),
            text: h.text,
            name: h.name,
            sdb: h.startDb,
            edb: h.endDb,
            cat,
            other: h.otherTalking,
            conf: h.conf,
            confWhy: h.confWhy,
          });
        }
      });

      found.sort((a, b) => a.ct0 - b.ct0);
      // Surface every candidate — the viewer reviews them all (no cap/summary).
      for (const f of found) {
        issues.push({
          rule: "tau-filler",
          severity: "warn",
          message: `${mss(f.ct0)}: filler "${f.text}" (${f.name}, edge ${f.sdb.toFixed(0)}/${f.edb.toFixed(0)}dB) — ${f.cat}${f.other ? ", under the other speaker (silence only)" : ""}, cut ${(f.ctWordEnd - f.ct0).toFixed(2)}s${f.ct1 - f.ctWordEnd > 0.005 ? ` +${(f.ct1 - f.ctWordEnd).toFixed(2)}s tail` : ""}${f.conf === "low" ? ` \u26a0 low-conf: ${f.confWhy}` : f.conf === "rescued" ? ` \u2691 rescued: ${f.confWhy}` : ""}`,
          location: `composition "${compName}"`,
          fixable: false,
          data: {
            compName,
            tauId: f.tauId, // live positioning on the board (problems.ts liveCompTime)
            refId: f.refId, // the Remove button's ref filter (CutSpec.refId)
            compTime: f.ct0,
            compTimeEnd: f.ct1,
            ...trackSpan(asTrack(f.s0), asTrack(f.s1)), // the label cut span on f.name's own track
            runStart: f.rs0, // raw word-run span — recorded as the ignore's stable identity
            runEnd: f.rs1,
            seqStart: f.seq0, // clip-ref-clock cut span — the FST Remove button's edit coords
            seqEnd: f.seq1,
            speaker: f.name,
            category: f.cat,
            otherTalking: f.other, // someone is talking over it: no cut, silence only
            text: f.text,
            conf: f.conf,
            confWhy: f.confWhy,
          },
        });
      }
    }
    return issues;
  },
});
