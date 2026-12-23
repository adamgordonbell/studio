import { identitySeg } from "../lib/coordinate-clock.js";
import { asSeq, asTrack, plus } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import {
  detectContinuers,
  findEnergyBursts,
  getFloorHolderByEnergy,
  computeSpeechLevels,
  type TrackAlignment,
} from "../lib/remove-continuers.js";
import { rmsAsPlayedOn } from "../lib/audio/track-clock.js";
import type { TrackSeg } from "../lib/coordinate-clock.js";

/**
 * Energy-based continuer detection using a 3-minute clip from ep120 (30:00-33:00).
 *
 * Kate (a517748e) is the main speaker. Adam (77b3518b) has a few
 * short interjections that should be detected as continuers.
 */

interface ClipFixture {
  mediaRefId: string;
  speakerId: string;
  hz: number;
  rangeStart: number;
  rangeEnd: number;
  rms: number[];
  words: { startTime: number; endTime: number; word: string; text?: string; speaker: unknown }[];
}

const kate: ClipFixture = JSON.parse(
  readFileSync(join(__dirname, "fixtures/120/energy-clip-a517748e.json"), "utf-8"),
);
const adam: ClipFixture = JSON.parse(
  readFileSync(join(__dirname, "fixtures/120/energy-clip-77b3518b.json"), "utf-8"),
);

function buildTrackAlignments(): TrackAlignment[] {
  return [kate, adam].map((clip) => ({
    mediaRefId: clip.mediaRefId,
    speakerId: clip.speakerId,
    words: clip.words.map(w => ({ startTime: asTrack(w.startTime), endTime: asTrack(w.endTime), text: w.word })),
  }));
}

function buildEnergyMap(): Map<string, { rms: Float64Array; hz: number }> {
  const map = new Map<string, { rms: Float64Array; hz: number }>();
  for (const clip of [kate, adam]) {
    const startSample = Math.floor(clip.rangeStart * clip.hz);
    const endSample = startSample + clip.rms.length;
    const rms = new Float64Array(endSample);
    for (let i = 0; i < clip.rms.length; i++) {
      rms[startSample + i] = clip.rms[i];
    }
    map.set(clip.mediaRefId, { rms, hz: clip.hz });
  }
  return map;
}

describe("continuer detection: energy-based (ep120 30:00-33:00)", () => {
  const trackAlignments = buildTrackAlignments();
  const trackEnergies = buildEnergyMap();

  it("detects continuers", () => {
    const continuers = detectContinuers(trackAlignments, trackEnergies);
    console.log(`\nEnergy-based: ${continuers.length} continuers`);
    for (const c of continuers) {
      const dur = ((c.endTime - c.startTime) * 1000).toFixed(0);
      const track = c.mediaRefId === kate.mediaRefId ? "Kate" : "Adam";
      console.log(`  ${c.startTime.toFixed(2)}s-${c.endTime.toFixed(2)}s (${dur}ms) [${track}] "${c.text || "(no text)"}"`);
    }
    expect(continuers.length).toBeGreaterThan(0);
  });

  it("energy bursts are wider than transcript word boundaries", () => {
    const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}.${((s % 1) * 10).toFixed(0)}`;

    const continuers = detectContinuers(trackAlignments, trackEnergies);
    const knownWords = [
      { word: "Yeah", time: 1819.55, endTime: 1819.93 },
      { word: "Mm-hmm", time: 1900.19, endTime: 1900.61 },
      { word: "Uh", time: 1968.87, endTime: 1969.09 },
    ];

    console.log("\nTranscript vs energy boundaries:");
    for (const kw of knownWords) {
      const match = continuers.find(
        (c) => c.startTime < kw.endTime + 0.5 && c.endTime > kw.time - 0.5,
      );
      if (match) {
        const startDiff = ((kw.time - match.startTime) * 1000).toFixed(0);
        const endDiff = ((match.endTime - kw.endTime) * 1000).toFixed(0);
        console.log(`  "${kw.word}": transcript ${fmtTime(kw.time)}-${fmtTime(kw.endTime)}, energy ${fmtTime(match.startTime)}-${fmtTime(match.endTime)} (${startDiff}ms earlier, ${endDiff}ms later)`);
      } else {
        console.log(`  "${kw.word}": no matching energy burst`);
      }
    }
  });

  it("shows energy bursts on both tracks for visual inspection", () => {
    const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}.${((s % 1) * 10).toFixed(0)}`;
    const speechLevels = computeSpeechLevels(trackAlignments, trackEnergies);

    for (const clip of [
      { name: "Kate", data: kate },
      { name: "Adam", data: adam },
    ]) {
      const energy = trackEnergies.get(clip.data.mediaRefId)!;
      const bursts = findEnergyBursts(energy);
      const inRange = bursts.filter(
        (b) => b.startTime >= clip.data.rangeStart && b.endTime <= clip.data.rangeEnd,
      );
      console.log(`\n${clip.name} energy bursts in range: ${inRange.length}`);
      for (const b of inRange) {
        const dur = ((b.endTime - b.startTime) * 1000).toFixed(0);
        const words = clip.data.words
          .filter((w) => w.startTime < b.endTime + 0.1 && w.endTime > b.startTime - 0.1)
          .map((w) => w.word)
          .join(" ");
        const floorHolder = getFloorHolderByEnergy(trackAlignments, trackEnergies, speechLevels, (b.startTime + b.endTime) / 2);
        const floorSpeaker = floorHolder === kate.speakerId ? "Kate" : floorHolder === adam.speakerId ? "Adam" : "none";
        console.log(`  ${fmtTime(b.startTime)}-${fmtTime(b.endTime)} (${dur}ms) floor=${floorSpeaker} ${words ? `"${words}"` : "(untranscribed)"}`);
      }
    }
  });
});

// The floor holder is judged on what plays together. Move one speaker's recording 30 s
// later behind a matching spacer-free shift of its clock and the result must not change.
describe("continuer detection across offset tracks", () => {
  const trackAlignments = buildTrackAlignments();
  const trackEnergies = buildEnergyMap();
  const SHIFT = 30;
  const hz = kate.hz;
  const len = (id: string) => trackEnergies.get(id)!.rms.length / hz;
  // kate's audio sits SHIFT later in her file, and her scene skips that lead-in, so the
  // episode plays exactly as before
  const shiftedEnergies = new Map(trackEnergies);
  const kRms = trackEnergies.get(kate.mediaRefId)!.rms;
  const moved = new Float64Array(kRms.length + SHIFT * hz);
  moved.set(kRms, SHIFT * hz);
  shiftedEnergies.set(kate.mediaRefId, { rms: moved, hz });
  const shiftedAlignments = trackAlignments.map((t) =>
    t.mediaRefId === kate.mediaRefId ? { ...t, words: t.words.map((w) => ({ ...w, startTime: plus(w.startTime, SHIFT), endTime: plus(w.endTime, SHIFT) })) } : t,
  );
  const clocks = new Map<string, TrackSeg[]>([
    [kate.mediaRefId, [{ outStart: asSeq(0), refId: kate.mediaRefId, srcStart: asTrack(SHIFT), srcEnd: asTrack(SHIFT + len(kate.mediaRefId)), speed: 1 }]],
    [adam.mediaRefId, [identitySeg(adam.mediaRefId, len(adam.mediaRefId))]],
  ]);
  const energiesOn = (refId: string) =>
    new Map([...shiftedEnergies].map(([id, e]) => [id, id === refId ? e : { rms: rmsAsPlayedOn(clocks.get(id)!, clocks.get(refId)!, e.rms, e.hz, shiftedEnergies.get(refId)!.rms.length), hz: e.hz }]));

  const adamOnly = (cs: { mediaRefId: string; startTime: number; endTime: number }[]) =>
    cs.filter((c) => c.mediaRefId === adam.mediaRefId).map((c) => [c.startTime, c.endTime]);
  const base = adamOnly(detectContinuers(trackAlignments, trackEnergies));

  it("with the clocks, adam's continuers are unchanged by the offset", () => {
    expect(base.length).toBeGreaterThan(0);
    expect(adamOnly(detectContinuers(shiftedAlignments, shiftedEnergies, undefined, energiesOn))).toEqual(base);
  });

  it("without them the same-instant comparison gives a different answer", () => {
    expect(adamOnly(detectContinuers(shiftedAlignments, shiftedEnergies))).not.toEqual(base);
  });

  it("rmsAsPlayedOn is the identity between two tracks on the same clock", () => {
    const a = clocks.get(adam.mediaRefId)!;
    const r = trackEnergies.get(adam.mediaRefId)!.rms;
    expect(Array.from(rmsAsPlayedOn(a, a, r, hz, r.length))).toEqual(Array.from(r));
  });
});

