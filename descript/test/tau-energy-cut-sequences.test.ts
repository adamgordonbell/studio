/**
 * tau-energy-cut-sequences.test.ts — a clip is judged only against the tracks of the
 * sequence it plays from (trackNamesByRef, lib/audio/track-clock.ts).
 *
 * The bug (ep125 draft6): the comp plays from TWO sequences — interview "Adam and Gwyn"
 * and solo "Narration" — each on its own clock. The rule read EVERY track at a clip's
 * face, so at a narration clip's seconds it read the interview tracks too: Gwyn's
 * unrelated speech there was "dirty" and the clean narrator was the "kept speaker" →
 * "redact gwyn" over a narration clip (42 of them), and the reverse on interview clips
 * ("redact adam narration" over Fermilab, "my colleague", …). Same family as the
 * remove-fillers fix (1c5eaf6, planFillerCutSpans refsFor).
 *
 * The project is a hand-built ResolvedProject (resolveProject mocked) with identity
 * track clocks, so sequence seconds = source seconds on every track: the worst case,
 * where the two sequences' clocks overlap exactly.
 */

import { describe, it, expect, vi } from "vitest";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { trackWords } from "../lib/audio/resolve-energy.js";
import { trackNamesByRef } from "../lib/audio/track-clock.js";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs.js";

const HZ = 100;
const LEN = 30; // s
const QUIET = 0.0001; // -80 dB
const LOUD = 0.3; // ≈ -10 dB

/** A track's scene: one identity audio tau over the whole source. */
const mkTrack = (ref: string, speakerId: string): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus: [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: LEN } }] } } },
    mediaRef: { id: ref, name: ref },
    formattedWords: [{ bare: "x", startTime: 0, endTime: 1, speaker: { speakerId } }],
  }) as unknown as ResolvedProject["tracks"][number];

const adamT = mkTrack("srcA", "sA");
const gwynT = mkTrack("srcG", "sG");
const narrT = mkTrack("srcN", "sN");

const clip = (ref: string, offset: number, duration: number): Tau =>
  ({ id: `${ref}@${offset}`, audioSegment: { mediaRefId: ref, offset, duration } }) as unknown as Tau;

// Comp: narration clips [2,4) [8,10), interview clips [12,14) [16,18) [22,24).
const COMP_TAUS = [clip("NAR", 2, 2), clip("NAR", 8, 2), clip("INT", 12, 2), clip("INT", 16, 2), clip("INT", 22, 2)];

const PROJECT = {
  tracks: [adamT, gwynT, narrT],
  sequences: [
    { mediaRef: { id: "INT" }, tracks: [adamT, gwynT] },
    { mediaRef: { id: "NAR" }, tracks: [narrT] },
  ],
  voiceMap: { byId: new Map([["sA", "adam"], ["sG", "gwyn"], ["sN", "adam narration"]]) },
} as unknown as ResolvedProject;

vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
const { tauEnergyCutRule } = await import("../lib/lint/rules/tau-energy-cut.js");

/** A track: LOUD over `loud` spans with one word per span, QUIET elsewhere. A word
 *  boundary sits in a QUIET trough, so a cut there is clean; a cut inside a span is dirty. */
function energy(name: string, loud: [number, number][]): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(QUIET);
  for (const [a, b] of loud) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = LOUD;
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(loud.map(([t, e]) => ({ t, e, w: name }))) };
}
// Narrator: talking 0–11 with word gaps exactly at the narration clips' faces (clean),
// and talking straight through 11–19 (where the interview clips sit).
const narr = energy("adam narration", [[0.5, 1.95], [2.05, 3.95], [4.05, 7.95], [8.05, 9.95], [10.05, 19]]);
// Gwyn: talking straight through 1–11 (the narration clips' seconds, on HER clock — unrelated
// audio), clean gaps at her own clips' faces 12/14/16/18, and talking straight through 21–25.
const gwyn = energy("gwyn", [[1, 11], [11.2, 11.95], [12.05, 13.95], [14.05, 15.95], [16.05, 17.95], [18.05, 19]]
  .concat([[21, 25]]) as [number, number][]);
// Adam: silent except 21–25, with clean gaps at the in-sequence bleed clip's faces 22/24.
const adam = energy("adam", [[21, 21.95], [22.05, 23.95], [24.05, 25]]);

const DOC = { compositions: [{ name: "draft6", timeline: { superTau: { taus: COMP_TAUS } } }] } as unknown as DescriptDocument;
const run = () =>
  runRule(tauEnergyCutRule, DOC, { tracks: [adam, gwyn, narr] }).map((i) => {
    const d = i.data as { compTime: number; speaker: string; redact: boolean; tauId: string };
    return { clip: d.tauId, speaker: d.speaker, redact: d.redact };
  });

describe("tau-energy-cut — ep125: two sequences, same seconds", () => {
  it("trackNamesByRef: each sequence ref (and each track's own ref) maps to that sequence's tracks only", () => {
    const m = trackNamesByRef(PROJECT);
    expect([...m.get("INT")!].sort()).toEqual(["adam", "gwyn"]);
    expect([...m.get("NAR")!]).toEqual(["adam narration"]);
    expect([...m.get("srcA")!].sort()).toEqual(["adam", "gwyn"]); // duplicate-audio exception: its sequence's tracks
    expect([...m.get("srcN")!]).toEqual(["adam narration"]);
  });

  it("a narration clip is never judged against interview tracks (no 'redact gwyn' over the narrator)", () => {
    const rows = run();
    expect(rows.filter((r) => r.clip.startsWith("NAR"))).toEqual([]);
  });

  it("an interview clip is never judged against the narration track (no 'redact adam narration')", () => {
    expect(run().filter((r) => r.speaker === "adam narration")).toEqual([]);
  });

  it("a real bleed inside one sequence is still found: gwyn over adam's clean cut → redact gwyn, both faces", () => {
    expect(run()).toEqual([
      { clip: "INT@22", speaker: "gwyn", redact: true },
      { clip: "INT@22", speaker: "gwyn", redact: true },
    ]);
  });
});

// ─── a gated track's digital-zero floor (ep122 draft4 5:51, 2026-12-03) ─────────────────
describe("tau-energy-cut — a cut in near-silence on a gated track is clean", () => {
  it("does not flag an end cut at −85 dB just because the word span reaches digital zero", () => {
    // adam: a word [21, 22.5] — loud to 22.0, near-silent (−85 dB) to 22.2, then digital zero
    // (the gate). Descript's word mark runs past the speech, as it did for "it" at 14:17.
    const rms = new Float64Array(LEN * HZ).fill(0);
    for (let i = 21 * HZ; i < 22 * HZ; i++) rms[i] = LOUD;
    for (let i = 22 * HZ; i < 22.2 * HZ; i++) rms[i] = 0.000056;
    const gated: TrackEnergy = { speakerId: "adam", name: asTrackName("adam"), rms, hz: HZ, threshold: 0.01, words: trackWords([{ t: 21, e: 22.5, w: "it" }]) };
    const silentG = energy("gwyn", []);
    // interview clip ending at 22.1 — inside the mark's last third, in −85 dB audio
    const doc = { compositions: [{ name: "d", timeline: { superTau: { taus: [clip("INT", 2, 2), clip("INT", 6, 2), clip("INT", 10, 2), clip("INT", 20.5, 1.6)] } } }] } as unknown as DescriptDocument;
    expect(runRule(tauEnergyCutRule, doc, { tracks: [gated, silentG, narr] })).toEqual([]);
  });
});

// ─── the sliced word is the clip's own (ep122 rebuild, 2026-12-05) ───────────────────────
describe("tau-energy-cut — a sliced word the clip's text keeps is a loud cut, not a bleed", () => {
  // Same audio as the real-bleed case above: gwyn is sliced at both faces of INT@22 while adam
  // cuts clean and is voiced inside. Energy alone says "redact gwyn". (Fixture words are named
  // after their track, so gwyn's sliced word is "gwyn".)
  const withText = (text: string) => {
    const taus = COMP_TAUS.map((t) => (t.id === "INT@22" ? ({ ...t, text: { string: text, attributes: [] } } as unknown as Tau) : t));
    const doc = { compositions: [{ name: "draft6", timeline: { superTau: { taus } } }] } as unknown as DescriptDocument;
    return runRule(tauEnergyCutRule, doc, { tracks: [adam, gwyn, narr] }).map((i) => (i.data as { redact: boolean }).redact);
  };
  it("the clip's text starts and ends on that word: not offered for redaction", () => {
    expect(withText("Gwyn, and then more, gwyn.")).toEqual([false, false]);
  });
  it("the clip's text has other words at its edges: still a bleed", () => {
    expect(withText("So adam said gwyn was right")).toEqual([true, true]);
  });
});

describe("tau-energy-cut — a sliced word another clip of the edit plays whole is not redacted", () => {
  // gwyn's word [21, 25] is sliced at both faces of INT@22. A second clip of the same
  // composition plays that whole word and names it: a redact would silence it there too.
  const rows = (extra: Tau[], compName = "draft6") => {
    const doc = { compositions: [{ name: compName, timeline: { superTau: { taus: [...COMP_TAUS, ...extra] } } }] } as unknown as DescriptDocument;
    return runRule(tauEnergyCutRule, doc, { tracks: [adam, gwyn, narr] })
      .map((i) => i.data as { tauId: string; redact: boolean })
      .filter((d) => d.tauId === "INT@22")
      .map((d) => d.redact);
  };
  const whole = (text: string) => ({ ...clip("INT", 20.9, 4.2), id: "whole", text: { string: text, attributes: [] } }) as unknown as Tau;
  it("played whole and named in that clip's text: a loud cut", () => {
    expect(rows([whole("and gwyn said so")])).toEqual([false, false]);
  });
  it("played whole by a clip whose text does not have the word: still a bleed", () => {
    expect(rows([whole("adam said so")])).toEqual([true, true]);
  });
});

describe("tau-energy-cut — a sliced word the sequence's text carries is speech, not a bleed", () => {
  // The real-bleed audio again: gwyn's word [21, 25] is sliced at both faces of INT@22 while
  // adam cuts clean and is voiced. If the sequence's own text has that word as gwyn's, the
  // sequence plays it, and a redact (track-wide) would take it out of the sequence: a cut that
  // stops on the next speaker's first word looks exactly like this.
  const seq = PROJECT.sequences[0] as unknown as { formattedWords?: unknown[] };
  const rows = (tracks: TrackEnergy[]) => {
    seq.formattedWords = [{ bare: "gwyn", formatted: "Gwyn", startTime: 21, endTime: 25, speaker: { speakerId: "gwyn" } }];
    try {
      return runRule(tauEnergyCutRule, DOC, { tracks }).map((i) => (i.data as { redact: boolean }).redact);
    } finally {
      delete seq.formattedWords;
    }
  };
  it("carried by the sequence as that speaker's word: not offered for redaction", () => {
    expect(rows([adam, gwyn, narr])).toEqual([false, false]);
  });
  it("the other track has the same word at the same time: this copy is a duplicate, still a bleed", () => {
    const twin: TrackEnergy = { ...adam, words: [...trackWords([{ t: 21.1, e: 21.5, w: "gwyn" }]), ...adam.words].sort((a, b) => a.t - b.t) };
    expect(rows([twin, gwyn, narr])).toEqual([true, true]);
  });
});
