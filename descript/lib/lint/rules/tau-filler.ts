/**
 * Rule: tau-filler (needs per-track audio for the track→labeling map)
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
 * Embedded fillers (an edge ≥candDb) are not surfaced for a cut — removing them clicks.
 *
 * Beside the tier, which is about a CUT, each row says if the filler is free to MUTE: `quiet`, from the quiet
 * just before it to the quiet just after, or to the dip before the next word where only the start is quiet
 * (lib/filler-quiet.ts); and `noQuiet`, the side that has none. One with quiet on both sides is a row whatever its tier. A run ("right, um") that is no row as a whole, its edge loud or a
 * cut through it, is looked at word by word; what that finds, and a word whose edge a clip's end trims, is
 * filed as `embedded`: for a mute only, so what may be cut stays what the cut pools take.
 *
 * This is the cut-side mirror of tau-cut-sound (which flags edges on sound). A
 * suspicion, never auto-fixed: WHICH free-standing fillers to drop is editorial
 * (the editor keeps ~90% of them), so this lists candidates for review, not a
 * verdict. Listen first.
 */

import { clipOut } from "../../coordinate-clock.js";
import { asComp, asRef, asTrack, type RefT, earlier, later, type SeqT } from "../../clock-types.js";
import { trackSpan, type TrackSpan } from "../finding-span.js";
import { atComp } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import { compClip } from "../subject.js";
import { staged } from "../inputs.js";
import type { TrackName } from "../../id-types.js";
import { detectFillers, othersAsPlayed, type FillerHit, type SttWord, type TrackLabeling } from "../../filler-detect.js";
import { quietAround, type FillerQuiet, type QuietSpan, type Side } from "../../filler-quiet.js";
import { WORD_OCCUPANCY } from "../../word-slice.js";
import { labelsToDecide, type Tilings } from "../../labels.js";
import { trackToSeq, srcSpanToSeq, requireClock, DIRECT_CLOCK } from "../../audio/track-clock.js";
import { citedRefs } from "../../audio/cited-ref.js";

export type TauFillerPayload = {
  tauId: string;
  refId: string;
  compTime: number;
  compTimeEnd: number;
  runStart: number;
  runEnd: number;
  seqStart: RefT;
  seqEnd: RefT;
  speaker: string;
  category: string;
  otherTalking: boolean;
  text: string;
  conf: string;
  confWhy: string | undefined;
  /** where a mute of it would run, on its speaker's track: from the quiet before it to the quiet after it, or to the
   *  dip before the next word */
  quiet?: QuietSpan;
  /** where there is no quiet beside it; "after" with a `quiet` that ends at the dip */
  noQuiet?: Side;
  /** where the quiet is too brief to call it free */
  shortQuiet?: Side;
} & TrackSpan;

/** A run, whether there is quiet to mute it between, and its words each looked at alone (none for a run of one). */
type Rated = FillerHit & { beside: FillerQuiet; alone: Rated[] };

/** The row's words for whether it is free to mute. */
const quietSaid = ({ span, short, none }: FillerQuiet): string => [
  ...(span && !short ? ["free to mute"] : []),
  ...(short ? [`short quiet ${short === "both sides" ? "on both sides" : `${short} it`}`] : []),
  ...(none ? [`no quiet ${none === "both sides" ? "on either side" : `${none} it`}`] : []),
].map((x) => `, ${x}`).join("");

export const tauFillerRule = defineRule({
  name: "tau-filler",
  description:
    "Free-standing filler/stop word (um, uh, like, 'you know') whose edges dip to the noise floor — a clean removal candidate, reported with its cut range and per-edge floor margin. Edge freedom is read from the per-track labeling file (descript/.labels/, tile.py v5). WHICH to drop is editorial; never auto-fix.",

  needs: ["tracks", "labels", "project", "clocks"],
  check(inp) {
    const { comps } = inp;
    const issues: Issue<"tau-filler">[] = [];
    // The detection reads the tracks, their labels and clocks, never a composition: a relint
    // after a composition edit takes it from the last one (lint/inputs.ts staged).
    const { read, stt } = staged(inp, "tau-filler:labels", () => {
      const { tracks, labels: trackLabels } = inp;
      // Read the per-track labeling file (the same file FST/build read) for each track's
      // edge freedom; map the track's speaker identity onto it. No labeling ⇒ no candidates.
      const read: { speakerId: string; name: TrackName; tilings: Tilings }[] = [];
      const stt = new Map<TrackName, SttWord[]>();
      for (const tr of tracks) {
        const { tilings } = labelsToDecide(trackLabels.forTrack(tr.name));
        if (!tilings) continue; // the run says which tracks had none (lint/inputs.ts lacking)
        read.push({ speakerId: tr.speakerId, name: tr.name, tilings });
        // the track's STT alignment words — the independent opinion behind conf
        stt.set(
          tr.name,
          tr.words.map((w) => ({ text: w.w, start: w.t, end: w.e })),
        );
      }
      return { read, stt };
    });
    if (read.length === 0) return issues;
    const { project, clocks } = inp; // resolved here, after the labeling reads

    // Label hits live on each track's RAW source clock; comp clips carry
    // SEQUENCE-timeline offsets (see lib/audio/track-clock.ts). Map each hit's
    // word run + cut span into sequence time once — a hit whose run has no
    // contiguous sequence image (removed/split at the track level) can't be in
    // any kept clip. Raw spans are KEPT alongside: the ignore keys and fixture
    // locators are label-space identities and must survive scene edits.
    const cited = citedRefs(project, clocks, "tau-filler");
    // Only a sequence-clock comp needs the mapped spans (the per-track-ref branch
    // below reads raw label spans directly). Map through the clock only when one
    // exists, and REQUIRE the clock there — a missing one would silently identity-map
    // a hit and place it in the wrong kept clip (see lib/audio/track-clock.ts).
    const seqComp = comps.some((c) =>
      c.taus.some(
        (t) => t.audioSegment?.mediaRefId && cited(t.audioSegment.mediaRefId).kind === "sequence",
      ),
    );
    // A project whose clips all cite recordings plays them as recorded: no track's mute is in their path.
    const hits = staged(inp, `tau-filler:hits ${seqComp ? "edited" : "recorded"}`, () => {
      const labelings = read.map(({ tilings, ...of }): TrackLabeling => ({ ...of, tiling: seqComp ? tilings.edited : tilings.recorded }));
      // "Someone else is talking over it" is judged on what plays together now (through the
      // scene clocks), not on the two recordings at the same instant.
      const opts = { stt, othersOn: othersAsPlayed(labelings, clocks) };
      const wordsOf = new Map(labelings.map((l) => [l.name, l.tiling.words])), levelOf = new Map(inp.tracks.map((t) => [t.name, t]));
      const rated = (h: FillerHit): Rated => {
        const words = wordsOf.get(h.name), level = levelOf.get(h.name);
        return { ...h, beside: words && level ? quietAround(level, words, ...h.tiles) : { none: "both sides" }, alone: [] };
      };
      const runs = detectFillers(labelings, opts).map(rated);
      const several = runs.filter((h) => h.tiles[0] !== h.tiles[1]);
      if (several.length > 0) {
        const single = new Map(detectFillers(labelings, { ...opts, maxRunWords: 1 }).map((h) => [`${h.name} ${h.tiles[0]}`, h]));
        for (const run of several) {
          for (let k = run.tiles[0]; k <= run.tiles[1]; k++) {
            const h = single.get(`${run.name} ${k}`);
            if (h) run.alone.push(rated(h));
          }
        }
      }
      return runs;
    });
    if (hits.length === 0) return issues;
    type Mapped = { h: Rated; parts: Mapped[]; run: { s0: SeqT; s1: SeqT }; cut0: SeqT; cut1: SeqT };
    const place = (h: Rated): Mapped[] => {
      const segs = seqComp ? requireClock(clocks, h.name, "tau-filler") : DIRECT_CLOCK;
      const parts = h.alone.flatMap(place);
      const run = srcSpanToSeq(segs, h.start, h.end);
      if (!run) return parts;
      // The tail is silence and may cross a scene boundary — clamp to the run's image.
      const cut0 = trackToSeq(segs, h.cutStart) ?? run.s0;
      const cut1 = trackToSeq(segs, h.cutEnd) ?? run.s1;
      return [{ h, parts, run, cut0, cut1 }];
    };
    const mapped = hits.flatMap(place);

    for (const { id: compId, isCut, heard } of comps) {
      if (!isCut) continue;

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
        beside: FillerQuiet;
      };
      const found: Found[] = [];
      for (const { tau, a, start: compStart, end: renderedEnd } of heard) {
        // Sequence-referenced clips carry sequence-clock offsets (the normal
        // case) — compare against the hits' mapped spans. A per-track-referenced
        // clip (duplicate-audio exception) is already on the raw label clock.
        const ref = cited(a.mediaRefId);
        const srcStart = a.offset,
          srcEnd = a.offset + a.duration;
        const take = (m: Mapped, whole = true): void => {
          const h = m.h;
          // A hit belongs only to clips playing from its OWN track's sequence (or the track's
          // own ref). Without this an interview filler's seconds also fell inside some narration
          // clip, and the row named — and the Remove button cut — the narration clip.
          if (!ref.mayRead(h.name)) return;
          const { run, cut0, cut1 } = ref.kind === "sequence" ? m : { run: { s0: h.start, s1: h.end }, cut0: h.cutStart, cut1: h.cutEnd };
          // EPS: the clock mapping is float arithmetic; a run flush against a clip
          // boundary must still count as inside.
          const inside = run.s0 >= srcStart - 1e-6 && run.s1 <= srcEnd + 1e-6;
          if (run.s1 <= srcStart || run.s0 >= srcEnd) return;
          const cat = inside && whole ? h.category : "embedded"; // no cut pool takes part of a run, or a word a clip's end trims
          // Quiet on both sides: with none after it, an embedded one runs on into the next word at speech level: a mute would stop in sound.
          const mute = h.beside.span !== undefined && h.beside.none === undefined && Math.min(run.s1, srcEnd) - Math.max(run.s0, srcStart) >= (run.s1 - run.s0) * WORD_OCCUPANCY;
          // run-together, and nothing to mute it between: not a candidate. A run's words may be, each alone.
          if (cat === "embedded" && !(mute && (inside || m.parts.length === 0))) {
            for (const part of m.parts) take(part, false);
            return;
          }
          // the trough-snapped cut range in comp time; clamp to this tau's comp span (a
          // trough can snap just outside it)
          found.push({
            tauId: tau.id,
            refId: a.mediaRefId,
            ct0: later(compStart, clipOut(a, compStart, cut0)),
            ct1: earlier(renderedEnd, clipOut(a, compStart, cut1)),
            ctWordEnd: earlier(renderedEnd, clipOut(a, compStart, run.s1)), // word↔tail split, display only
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
            beside: h.beside,
          });
        };
        for (const m of mapped) take(m);
      }

      found.sort((a, b) => a.ct0 - b.ct0);
      // Surface every candidate — the viewer reviews them all (no cap/summary).
      for (const f of found) {
        issues.push({
          rule: "tau-filler",
          severity: "warn",
          at: atComp(asComp(f.ct0)),
          message: `filler "${f.text}" (${f.name}, edge ${f.sdb.toFixed(0)}/${f.edb.toFixed(0)}dB) — ${f.cat === "embedded" ? "no clean cut" : f.cat}${quietSaid(f.beside)}${f.other ? ", under the other speaker (silence only)" : ""}, cut ${(f.ctWordEnd - f.ct0).toFixed(2)}s${f.ct1 - f.ctWordEnd > 0.005 ? ` +${(f.ct1 - f.ctWordEnd).toFixed(2)}s tail` : ""}${f.conf === "low" ? ` \u26a0 low-conf: ${f.confWhy}` : f.conf === "rescued" ? ` \u2691 rescued: ${f.confWhy}` : ""}`,
          subject: compClip(f.tauId, compId),
          fixable: false,
          data: {
            tauId: f.tauId, // live positioning on the board (problems.ts liveCompTime)
            refId: f.refId, // the Remove button's ref filter (CutSpec.refId)
            compTime: f.ct0,
            compTimeEnd: f.ct1,
            ...trackSpan(asTrack(f.s0), asTrack(f.s1)), // the label cut span on f.name's own track
            runStart: f.rs0, // raw word-run span — recorded as the ignore's stable identity
            runEnd: f.rs1,
            seqStart: asRef(f.seq0), // clip-ref-clock cut span — the FST Remove button's edit coords
            seqEnd: asRef(f.seq1),
            speaker: f.name,
            category: f.cat,
            otherTalking: f.other, // someone is talking over it: no cut, silence only
            text: f.text,
            conf: f.conf,
            confWhy: f.confWhy,
            ...(f.beside.span ? { quiet: f.beside.span } : {}),
            ...(f.beside.none ? { noQuiet: f.beside.none } : {}),
            ...(f.beside.short ? { shortQuiet: f.beside.short } : {}),
          },
        });
      }
    }
    return issues;
  },
});
