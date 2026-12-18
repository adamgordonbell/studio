/**
 * remove-continuers-edits.ts — Compute store-layer Edit[] for remove-continuers.
 *
 * Returns edits for sequence scenes only — the track→composition cascade
 * in applyEdits handles composition text refresh automatically.
 * This is the key win: we no longer need separate composition editing.
 */

import { detectContinuers } from "./remove-continuers.js";
import type { TrackAlignment } from "./remove-continuers.js";
import { buildHighResEnergyMap, sceneSegsForTrack, type AudioFetcher } from "./audio/audio-energy.js";
import { rmsAsPlayedOn } from "./audio/track-clock.js";
import type { Seg } from "./coordinate-clock.js";
import { onGrid, snapCutsOutward } from "./track-grid.js";
import type { Edit, TauSpec } from "./store/types.js";
import type { ResolvedProject, Continuer, RemoveContinuersStats, ContinuerSpeakerStats } from "./types.js";

// Threshold below which audio is considered silent — lower than FLOAT_ENERGY_TAIL
// so widening extends past the tail into true silence
const SILENCE_BOUNDARY_THRESHOLD = 0.0008;
const SILENCE_PAD_SAMPLES = 8; // ~80ms at 100hz — enough to avoid audible edge artifacts

/**
 * Widen a continuer's time boundaries outward to the nearest silence on each side.
 * Walks backward from startTime and forward from endTime while energy stays above
 * the silence threshold, then adds a small pad. Clamps to [minTime, maxTime].
 */
function widenToSilenceBoundary(
  startTime: number,
  endTime: number,
  energy: { rms: Float64Array; hz: number },
  minTime: number,
  maxTime: number,
): { startTime: number; endTime: number } {
  const { rms, hz } = energy;
  let startSample = Math.round(startTime * hz);
  let endSample = Math.round(endTime * hz);
  const minSample = Math.round(minTime * hz);
  const maxSample = Math.min(Math.round(maxTime * hz), rms.length);

  // Walk backward to silence
  while (startSample > minSample && rms[startSample - 1] >= SILENCE_BOUNDARY_THRESHOLD) {
    startSample--;
  }
  startSample = Math.max(minSample, startSample - SILENCE_PAD_SAMPLES);

  // Walk forward to silence
  while (endSample < maxSample && rms[endSample] >= SILENCE_BOUNDARY_THRESHOLD) {
    endSample++;
  }
  endSample = Math.min(maxSample, endSample + SILENCE_PAD_SAMPLES);

  return { startTime: startSample / hz, endTime: endSample / hz };
}

export async function computeContinuerEdits(
  project: ResolvedProject,
  fetchAudio: AudioFetcher,
): Promise<{ edits: Edit[]; stats: RemoveContinuersStats; continuers: Continuer[] }> {
  const voiceNames = project.voiceMap.byId;

  // Build track alignments from pre-computed formattedWords (source time)
  const trackAlignments: TrackAlignment[] = project.tracks.map((track) => {
    const speakerId = track.formattedWords[0]?.speaker?.speakerId || "";
    return {
      mediaRefId: track.mediaRef.id,
      speakerId,
      words: track.formattedWords.map(fw => ({
        startTime: fw.startTime,
        endTime: fw.endTime,
        text: fw.bare,
      })),
    };
  });

  // Build high-res energy map (needed for both paths)
  console.log("  Downloading audio for high-res energy analysis (100hz)...");
  const trackEnergies = new Map<string, { rms: Float64Array; hz: number }>();
  for (const track of project.tracks) {
    const taus = track.scene.timeline.superTau.taus;
    const energyMap = await buildHighResEnergyMap(project, taus, fetchAudio);
    const energy = energyMap.get(track.mediaRef.id);
    if (energy) trackEnergies.set(track.mediaRef.id, energy);
  }

  // Each track's view of the others: their level at the moment THIS track plays each of
  // its samples. A spread offsets the speakers, so the same index in two recordings is
  // not the same moment of the episode.
  const clockOf = new Map<string, Seg[]>();
  for (const t of project.tracks) {
    const e = trackEnergies.get(t.mediaRef.id);
    if (e) clockOf.set(t.mediaRef.id, sceneSegsForTrack(t, e.rms.length).segs);
  }
  const views = new Map<string, Map<string, { rms: Float64Array; hz: number }>>();
  const energiesOn = (refId: string) => {
    let v = views.get(refId);
    if (v) return v;
    v = new Map();
    const mine = trackEnergies.get(refId);
    const to = clockOf.get(refId);
    for (const [id, e] of trackEnergies) {
      const from = clockOf.get(id);
      v.set(id, id === refId || !mine || !to || !from ? e : { rms: rmsAsPlayedOn(from, to, e.rms, e.hz, mine.rms.length), hz: e.hz });
    }
    views.set(refId, v);
    return v;
  };

  const turnSkipped: Continuer[] = [];
  const continuers = detectContinuers(trackAlignments, trackEnergies, (c) => turnSkipped.push(c), energiesOn);

  // Build stats by speaker
  const bySpeaker = new Map<string, Continuer[]>();
  for (const c of continuers) {
    const name = voiceNames.get(c.speakerId) || c.speakerId?.substring(0, 8);
    if (!bySpeaker.has(name)) bySpeaker.set(name, []);
    bySpeaker.get(name)!.push(c);
  }

  const totalDuration = continuers.reduce((sum, c) => sum + (c.endTime - c.startTime), 0);

  const stats: RemoveContinuersStats = {
    trackCount: project.tracks.length,
    hasCombined: project.sequences.length > 0,
    continuerCount: continuers.length,
    transcribedCount: 0,
    untranscribedCount: continuers.length,
    totalDuration,
    bySpeaker: Object.fromEntries(
      [...bySpeaker].map(([name, cs]) => [name, {
        count: cs.length,
        duration: cs.reduce((sum, c) => sum + (c.endTime - c.startTime), 0),
        samples: cs.slice(0, 15).map((c) => ({
          time: `${Math.floor(c.startTime / 60)}:${String(Math.floor(c.startTime % 60)).padStart(2, "0")}`,
          timeRaw: `${c.startTime.toFixed(2)}s-${c.endTime.toFixed(2)}s`,
          text: c.text || "(untranscribed)",
        })),
      } satisfies ContinuerSpeakerStats]),
    ),
    seqEdits: 0,
    compEdits: 0,
    turnSkipped: turnSkipped.map((c) => ({
      time: `${Math.floor(c.startTime / 60)}:${String(Math.floor(c.startTime % 60)).padStart(2, "0")}`,
      speaker: voiceNames.get(c.speakerId) || c.speakerId?.substring(0, 8),
      text: c.text || "(untranscribed)",
    })),
  };

  if (continuers.length === 0) {
    return { edits: [], stats, continuers };
  }

  // Build edits for sequence scenes
  const trackBySceneId = new Map(project.tracks.map((t) => [t.scene.id, t]));
  const edits: Edit[] = [];

  // Merge tunables — used per-tau when building spacer runs.
  const DOMINANCE_MERGE_RATIO = 2.5;
  const MAX_MERGE_GAP = 4.0; // seconds — don't merge across huge gaps
  const MIN_MERGE_GAP = 0.5; // seconds — always merge very close spacers

  for (const scene of project.doc.sequenceScenes || []) {
    const track = trackBySceneId.get(scene.id);
    if (!track) continue;

    const trackCs = continuers.filter((c) => c.mediaRefId === track.mediaRef.id);
    if (trackCs.length === 0) continue;

    const energy = trackEnergies.get(track.mediaRef.id);
    const otherEnergies = [...energiesOn(track.mediaRef.id).entries()].filter(([id]) => id !== track.mediaRef.id);

    // A track scene may have multiple audio-bearing taus (e.g., from a prior
    // Descript-side silence trim split). Edit each one independently so each
    // replaceTau stays inside its containing tau's [offset, offset+duration]
    // range — `carveText` only sees the original tau's containerWords slice,
    // so a new tau spec whose offset/duration extends past the original tau's
    // range will get text shorter than the validator's per-track alignment
    // slice and trip layer-1 drift. See docs/validity-and-drift.md
    // ("A track scene can have many audio-bearing taus").
    const sceneTaus = scene.timeline.superTau.taus;
    for (const tau of sceneTaus) {
      const mediaRefId = tau.audioSegment?.mediaRefId;
      if (!mediaRefId) continue; // skip existing spacers

      const tauStart = tau.audioSegment!.offset;
      const tauEnd = tauStart + tau.audioSegment!.duration;

      // Only continuers that fully fall within this tau's range
      const inTau = trackCs.filter((c) => c.startTime >= tauStart && c.endTime <= tauEnd);
      if (inTau.length === 0) continue;

      // Widen each continuer to silence boundaries (clamped to this tau's range)
      let widenedCs = inTau.map((c) =>
        energy
          ? { ...c, ...widenToSilenceBoundary(c.startTime, c.endTime, energy, tauStart, tauEnd) }
          : c
      );

      // Merge widened spacers when the other speaker clearly dominates the gap.
      // A single smooth mute is better than choppy in/out transitions.
      const merged: typeof widenedCs = [];
      for (const c of widenedCs) {
        const last = merged[merged.length - 1];
        if (!last) { merged.push({ ...c }); continue; }

        const gapDur = c.startTime - last.endTime;
        if (gapDur <= MIN_MERGE_GAP) {
          merged[merged.length - 1] = { ...last, endTime: c.endTime };
          continue;
        }
        if (gapDur > MAX_MERGE_GAP) {
          merged.push({ ...c });
          continue;
        }

        let shouldMerge = false;
        if (energy) {
          const { rms, hz } = energy;
          const gapStart = Math.round(last.endTime * hz);
          const gapEnd = Math.round(c.startTime * hz);
          let thisSum = 0;
          for (let i = gapStart; i < gapEnd && i < rms.length; i++) thisSum += rms[i];
          const thisAvg = thisSum / Math.max(1, gapEnd - gapStart);

          let otherAvg = 0;
          for (const [, otherE] of otherEnergies) {
            const oStart = Math.round(last.endTime * otherE.hz);
            const oEnd = Math.round(c.startTime * otherE.hz);
            let oSum = 0;
            for (let i = oStart; i < oEnd && i < otherE.rms.length; i++) oSum += otherE.rms[i];
            otherAvg = Math.max(otherAvg, oSum / Math.max(1, oEnd - oStart));
          }

          if (thisAvg < SILENCE_BOUNDARY_THRESHOLD || (otherAvg > 0 && otherAvg / Math.max(thisAvg, 0.0001) >= DOMINANCE_MERGE_RATIO)) {
            shouldMerge = true;
          }
        }

        if (shouldMerge) {
          merged[merged.length - 1] = { ...last, endTime: c.endTime };
        } else {
          merged.push({ ...c });
        }
      }
      widenedCs = merged;

      // Clamp any remaining overlaps
      for (let i = 1; i < widenedCs.length; i++) {
        if (widenedCs[i].startTime < widenedCs[i - 1].endTime) {
          const mid = (widenedCs[i - 1].endTime + widenedCs[i].startTime) / 2;
          widenedCs[i - 1] = { ...widenedCs[i - 1], endTime: mid };
          widenedCs[i] = { ...widenedCs[i], startTime: mid };
        }
      }

      // onto the track grid where silence allows, so the roll-up's energy stays in step (track-grid.ts)
      const cuts = widenedCs.map((c) => ({ s0: c.startTime, s1: c.endTime }));
      snapCutsOutward(cuts, tauStart, tauEnd, track.alignment);
      widenedCs = widenedCs.map((c, i) => ({ ...c, startTime: cuts[i].s0, endTime: cuts[i].s1 }));

      // Build segments by splitting around (widened) continuers, all inside this tau
      const segments: { type: "audio" | "spacer"; startTime: number; endTime: number }[] = [];
      let cursor: number = tauStart;
      for (const c of widenedCs) {
        if (c.startTime > cursor) {
          segments.push({ type: "audio", startTime: cursor, endTime: c.startTime });
        }
        segments.push({ type: "spacer", startTime: c.startTime, endTime: c.endTime });
        cursor = c.endTime;
      }
      if (cursor < tauEnd) {
        segments.push({ type: "audio", startTime: cursor, endTime: tauEnd });
      }

      const newTaus: TauSpec[] = segments.map((seg) => {
        if (seg.type === "spacer") {
          return {
            mediaRefId: undefined,
            offset: 0,
            duration: onGrid(seg.endTime - seg.startTime),
            gain: 0,
            suppressAutoMerge: true,
          };
        }
        return {
          mediaRefId,
          offset: seg.startTime,
          duration: onGrid(seg.endTime - seg.startTime),
          gain: tau.audioSegment?.gain ?? 1,
          speed: tau.audioSegment?.speed ?? 1,
          suppressAutoMerge: true,
        };
      });

      edits.push({
        type: "replaceTau",
        tauId: tau.id,
        newTaus,
      });

      stats.seqEdits++;
    }
  }

  // Rebuild combined sequence alignment for every sequence that touches the
  // edited tracks. Track-level replaceTau cascade refreshes comp text from
  // *resolved* alignment (active words), but the raw `combinedRef.voiceover.
  // metadata.alignment` array still contains the silenced continuer words.
  // Descript's lJ slices comp tau text vs raw alignment, so silenced regions
  // produce comp-tau drift (text < alignment) — see validity-and-drift.md
  // and the cascade-gap class in project_descript_slice_rule_drift memory.
  // Rebuilding rewrites all four parallel structures (combined alignment,
  // alignmentSource, combined transcript text, comp tau text) from current
  // active per-track words, dropping silenced ones consistently.
  const editedTrackRefs = new Set<string>();
  for (const c of continuers) editedTrackRefs.add(c.mediaRefId);
  for (const seq of project.sequences) {
    const touches = seq.tracks.some((t) => editedTrackRefs.has(t.mediaRef.id));
    if (touches) {
      // Rebuild rewrites comp tau text from `merged` so it pairs cleanly with
      // the new combined alignment slice. Per-track replaceTau cascade can
      // produce comp text that's a strict subset of `merged` (resolved via
      // (startTime,endTime) key intersection misses words whose per-track and
      // combined timestamps differ slightly), which would re-introduce drift.
      // Trade-off: comp-level paragraph breaks (\n) inside a tau don't survive
      // the FormattedWord round-trip — re-rendering uses the trailing-space
      // default. Acceptable for now; preserving paragraphs across rebuild is
      // a future enhancement (carry tau-internal whitespace from existing text).
      edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
    }
  }

  return { edits, stats, continuers };
}
