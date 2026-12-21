/**
 * Rule: tau-overhang (assertion; autoFix:false)
 *
 * RMS BY DESIGN — the optional overshoot audit (loud = corruption, silent =
 * benign trailing breath) reads raw RMS on purpose and does NOT consult the
 * labeling file (.labels/): it checks the AUDIO directly so it catches a
 * mislabeled tail. An independent safety net, not pending conversion.
 *
 * A composition tau whose audio duration extends well past its last text
 * word's clamped endTime *because that last word is itself malformed* — an
 * `alignment-word-overlong` (raw duration far exceeding any real word) was the
 * last matched word at build time. The text is correct (just a few words) but
 * the tau plays tens of seconds of unrelated audio carried by the bogus word.
 * This is the comp-tau-layer mirror of `alignment-word-overlong`: same
 * deterministic defect (a word that cannot be that long), observed on the
 * built composition — hence an assertion, not a suspicion.
 *
 * This is the ONLY case we flag. A healthy last word (raw duration within
 * MAX_WORD_DURATION) followed by trailing silence — e.g. a breath/pause the
 * build deliberately carries to a silence trough — overshoots the clamped end
 * too, but it is benign dead air, not corruption. The discriminator is the
 * raw, unclamped last-word duration: only a malformed word trips the rule.
 *
 * PER-TRACK GATE — an overhang is only ours to flag when muting one track won't
 * fix it. The overshoot plays [sane, end] of the tau's source. When per-track
 * energy is available we identify the KEPT speaker (voiced in the tail just
 * before the overshoot) and measure that track across the overshoot:
 *   - kept track LOUD in the overshoot → this speaker's OWN bogus audio is
 *     playing; no mute removes it → genuine overhang, flag (and `fix()`, which
 *     trims the tau, is the right remedy).
 *   - kept track QUIET → either dead air (benign) OR the loudness is the OTHER
 *     speaker bleeding through. Both are fixable WITHOUT trimming this tau —
 *     silence is benign, and a bleed is a `tau-cut-sound` other-speaker row (the
 *     more specific, better diagnosis: spread or mute the offending track, keep
 *     the audio). Suppress here so overhang and that row don't double-flag the
 *     same seam, and so overhang never recommends a lossy trim that would
 *     discard the other speaker's real speech. (Combined-RMS, the old
 *     `overshootDb`, can see loud-vs-silent but NOT whose voice it is — hence
 *     the per-track read. Falls back to the combined annotation when no
 *     per-track WAVs are resolved.)
 *
 * autoFix is OFF: a fix() exists (shrink audioSegment.duration to the last
 * word's clamped endTime) but the correct remediation is upstream — rebuild
 * the mediaRef's alignment so the bogus word is gone — not shrinking the tau,
 * which would discard real recorded audio. The fix() stays for an explicit,
 * operator-invoked path; `--fix` will not apply it.
 */

import { defineRule, type Issue } from "../types.js";
import type { Edit } from "../../store/types.js";
import type { Tau, MediaRef, AlignmentWord } from "../../types.js";
import { seqToTrack, requireClock, trackNamesByRef } from "../../audio/track-clock.js";
import type { Seg } from "../../coordinate-clock.js";
import type { TrackName } from "../../id-types.js";
import { asSeq, asTrack } from "../../clock-types.js";
import type { TrackEnergy } from "../../audio/resolve-energy.js";

const MAX_WORD_DURATION = 2.0;
const SLACK = 0.5;     // tolerated overshoot before flagging
const TAIL_PAD = 0.05; // tiny buffer kept after the last word's clamped endTime
const OVERSHOOT_LOUD = -45; // dB — kept track at/above this in the overshoot ⇒ genuine (its own audio plays)
const BODY_WIN = 0.3;  // s — tail window before the overshoot, used to pick the kept speaker

export interface TauOverhangPayload {
  tauId: string;
  compName: string;
  offset: number;
  oldDuration: number;
  newDuration: number;
  textSnippet: string;
}

function clampedEnd(w: AlignmentWord): number {
  return Math.min(w.endTime, w.startTime + MAX_WORD_DURATION);
}

function findLastWordInRange(
  alignment: AlignmentWord[],
  offset: number,
  end: number,
): AlignmentWord | null {
  let last: AlignmentWord | null = null;
  for (const w of alignment) {
    if (w.startTime >= offset && w.startTime < end) last = w;
    else if (w.startTime >= end) break;
  }
  return last;
}

export const tauOverhangRule = defineRule({
  name: "tau-overhang",
  description: "Composition tau whose audioSegment.duration extends past its last alignment word's clamped endTime *because that word is itself overlong* — the comp-layer mirror of alignment-word-overlong. Real fix is upstream alignment rebuild, so autoFix is off.",
  class: "assertion",
  autoFix: false,

  needs: ["project", "clocks"],
  wants: ["mix", "tracks"],
  check(inp) {
    const { doc, mix: audio, tracks } = inp;
    const issues: Issue<"tau-overhang">[] = [];
    const refs = doc.mediaLibrary?.mediaRefs ?? [];
    const refById = new Map<string, MediaRef>();
    for (const r of refs) refById.set(r.id, r);

    // A sequence-referenced tau's offsets are SEQUENCE times; the per-track rms
    // arrays index each track's RAW source clock (see lib/audio/track-clock.ts).
    // Both level reads walk the window on the tau's clock and map every sample
    // through the track's scene — a sample where the scene plays nothing
    // (spacer / cut / gain 0) is silence, NOT the raw WAV's bleed.
    //
    // resolveProject is LAZY here on purpose: it clamps degenerate alignment
    // endTimes in place — the very overlong-word signal this rule detects — so
    // it must not run before the raw-duration reads below.
    let lazy: { seqIds: Set<string>; clocks: Map<TrackName, Seg[]>; namesByRef: Map<string, Set<TrackName>> } | null = null;
    const sceneInfo = () => {
      if (!lazy) {
        const project = inp.project;
        lazy = {
          seqIds: new Set<string>(project.sequences.map((s) => s.mediaRef.id)),
          clocks: inp.clocks,
          namesByRef: trackNamesByRef(project),
        };
      }
      return lazy;
    };
    const rmsAt = (tr: TrackEnergy, t: number, segs: Seg[] | undefined): number => {
      const st = segs ? seqToTrack(segs, asSeq(t)) : asTrack(t); // no scene clock: the clip cites the track itself
      if (st == null) return 0;
      const i = Math.round(st * tr.hz);
      return i >= 0 && i < tr.rms.length ? tr.rms[i] : 0;
    };
    // peak = "is anything loud here"; mean = "how voiced is this stretch"
    // (picks the kept speaker).
    const trackPeakDb = (tr: TrackEnergy, t0: number, t1: number, segs: Seg[] | undefined): number => {
      let mx = 0;
      for (let t = t0; t <= t1; t += 1 / tr.hz) {
        const v = rmsAt(tr, t, segs);
        if (v > mx) mx = v;
      }
      return 20 * Math.log10(mx + 1e-12);
    };
    const trackMeanDb = (tr: TrackEnergy, t0: number, t1: number, segs: Seg[] | undefined): number => {
      let s = 0, n = 0;
      for (let t = t0; t <= t1; t += 1 / tr.hz) {
        const v = rmsAt(tr, t, segs);
        s += v * v;
        n++;
      }
      return 20 * Math.log10((n ? Math.sqrt(s / n) : 0) + 1e-12);
    };

    // When source energy is available (a full lint run resolves it for the
    // seam rule), classify the overshoot region as loud (truly playing bogus
    // audio) vs silent (dead tail). The raw-word-duration guard already gates
    // detection; this is a confidence annotation, not the gate.
    const overshootDb = (refId: string, from: number, to: number): number | null => {
      const e = audio?.get(refId);
      if (!e || to <= from) return null;
      let peak = 0;
      for (let i = Math.round(from * e.hz); i < Math.round(to * e.hz) && i < e.rms.length; i++) {
        if (e.rms[i] > peak) peak = e.rms[i];
      }
      return 20 * Math.log10(peak + 1e-12);
    };

    // TWO PASSES: gather all corruption candidates from the RAW alignment
    // first, then gate — the gate's sceneInfo() clamps the alignment in place,
    // which would destroy later candidates' raw-duration signal.
    type Candidate = { comp: (typeof comps)[number]; tau: Tau; seg: NonNullable<Tau["audioSegment"]>; refId: string; end: number; sane: number };
    const comps = doc.compositions ?? [];
    const candidates: Candidate[] = [];
    for (const comp of comps) {
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      for (const tau of taus) {
        const seg = tau.audioSegment;
        if (!seg?.mediaRefId || seg.duration <= 0) continue;

        const ref = refById.get(seg.mediaRefId);
        const alignment = ref?.voiceover?.metadata?.alignment;
        if (!alignment || alignment.length === 0) continue;

        const end = seg.offset + seg.duration;
        const last = findLastWordInRange(alignment, seg.offset, end);
        if (!last) continue;

        // Only the corruption lineage: the last matched word is itself malformed
        // (raw duration far past any real word), so clamping it leaves the tau
        // playing the word's bogus tail. A healthy last word followed by mere
        // trailing silence (a deliberately carried breath) is benign — skip it.
        const rawWordDuration = last.endTime - last.startTime;
        if (rawWordDuration <= MAX_WORD_DURATION) continue;

        const sane = clampedEnd(last) + TAIL_PAD;
        const overshoot = end - sane;
        if (overshoot <= SLACK) continue;
        candidates.push({ comp, tau, seg, refId: seg.mediaRefId, end, sane });
      }
    }

    for (const { comp, tau, seg, refId, end, sane } of candidates) {
      {
        // Per-track gate: flag only when muting one track won't fix it — i.e.
        // the KEPT speaker (loudest track in the tail just before the overshoot)
        // is itself loud across the overshoot. A quiet kept track means the
        // overshoot is benign dead air OR the other speaker bleeding through (a
        // tau-cut-sound other-speaker row), neither of which this lossy trim should
        // own. Falls back to the combined-RMS annotation when no per-track WAVs.
        let keptNote = "";
        if (tracks && tracks.length > 0) {
          // per-track-referenced taus (duplicate-audio exception) are already on
          // the raw clock — no scene translation for those
          const { seqIds, clocks, namesByRef } = sceneInfo();
          const seqClock = seqIds.has(refId);
          const segsFor = (tr: TrackEnergy) => (seqClock ? requireClock(clocks, tr.name, "tau-overhang") : undefined);
          const bodyLo = Math.max(seg.offset, sane - BODY_WIN);
          // The kept speaker comes from the tracks of the clip's OWN sequence — another
          // sequence's track at these seconds is unrelated audio on its own clock (e.g.
          // narration vs interview). Unknown ref → all tracks (the old behaviour).
          const own = namesByRef.get(refId);
          const kept = (own ? tracks.filter((tr) => own.has(tr.name)) : tracks)
            .map((tr) => ({ tr, body: trackMeanDb(tr, bodyLo, sane, segsFor(tr)) }))
            .sort((a, b) => b.body - a.body)[0];
          if (!kept) continue; // no energy for this sequence's tracks — can't tell genuine from mute-fixable
          const keptOvershootDb = trackPeakDb(kept.tr, sane, end, segsFor(kept.tr));
          if (keptOvershootDb < OVERSHOOT_LOUD) continue; // mute-fixable or benign — not an overhang
          keptNote = ` [kept ${kept.tr.name} ${keptOvershootDb.toFixed(0)}dB in overshoot — genuine, mute won't fix]`;
        }

        const newDuration = Math.max(0, sane - seg.offset);
        const snippet = (tau.text?.string ?? "").replace(/\s+/g, " ").trim().substring(0, 60);
        const compName = comp.name ?? "?";
        const payload: TauOverhangPayload = {
          tauId: tau.id,
          compName,
          offset: seg.offset,
          oldDuration: seg.duration,
          newDuration,
          textSnippet: snippet,
        };
        const odb = overshootDb(refId, sane, end);
        const energyNote =
          keptNote ||
          (odb == null ? "" : odb > -45 ? ` [overshoot LOUD ${odb.toFixed(0)}dB — confirms bogus audio]` : ` [overshoot silent ${odb.toFixed(0)}dB]`);
        issues.push({
          rule: "tau-overhang",
          severity: "warn",
          message: `tau ${tau.id.substring(0, 8)} plays ${seg.duration.toFixed(1)}s but text ends at ${sane.toFixed(2)}s — shrink to ${newDuration.toFixed(2)}s ("${snippet}")${energyNote}`,
          location: `composition "${compName}"`,
          fixable: false, // assertion, but autoFix:false — remediate upstream, not via --fix
          data: payload,
        });
      }
    }
    return issues;
  },

  fix(project, issues) {
    const edits: Edit[] = [];
    for (const issue of issues) {
      const p = issue.data;
      const tau = project.compositions
        .flatMap((c) => c.taus)
        .find((t) => t.id === p.tauId);
      if (!tau?.audioSegment) continue;

      const seg = tau.audioSegment;
      edits.push({
        type: "replaceTau",
        tauId: tau.id,
        newTaus: [
          {
            mediaRefId: seg.mediaRefId,
            offset: seg.offset,
            duration: p.newDuration,
            text: tau.text?.string,
            gain: seg.gain,
            speed: seg.speed,
            suppressAutoMerge: seg.suppressAutoMerge,
            effects: seg.effects,
          },
        ],
      });
    }
    return edits;
  },
});
