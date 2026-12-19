/**
 * What our roll-up's energy layout is for (docs/app-rollup.md "Energy"): a track silence
 * changes the sequence text only near the silence.
 *
 * Track silences are laid exactly where asked (no 0.1 s snap: the cut edges are the words' own,
 * off the grid), each as the batch builder lays one: the clip split into audio · spacer · audio,
 * the length kept. Then the whole sequence is rolled up again and compared with the roll-up
 * before. A word whose pick changed more than 2 s from every silence is a change the silence
 * did not cause locally: under the app's truncating layout every off-grid cut pulls all later
 * energy on the track early, and picks flip anywhere after it. Under ours there are none.
 * Changes near a silence are allowed (silencing a filler can hand the floor to the other
 * speaker's overlapped word) and counted.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { appRollupForSequence, appRollupInputs, type EnergyLayout } from "../lib/resolve-formatted-words.js";
import type { Edit, TauSpec } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const CANDIDATES = new Set(["um", "uh", "uhm", "mm", "mmm", "hmm", "mhm", "yeah", "right", "okay", "yep"]);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
const FAR = 2;

async function load(file: string): Promise<ResolvedProject> {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures", file)));
  return resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
}

type Seq = ResolvedProject["sequences"][number];
const inputs = (seq: Seq) => seq.tracks.map((t) => ({ taus: t.scene.timeline.superTau.taus, alignment: t.alignment, energies: t.mediaRef.audio?.energies }));
const key = (w: { speaker?: { speakerId: string }; bare: string; startTime: number }) => `${w.speaker?.speakerId}|${w.bare}|${w.startTime.toFixed(3)}`;

/** N filler/continuer words spread over the sequence, each well inside one audio clip. */
function pickSilences(seq: Seq, n: number) {
  const all: { ti: number; tau: Tau; s0: number; s1: number }[] = [];
  seq.tracks.forEach((t, ti) => {
    const taus = t.scene.timeline.superTau.taus;
    for (const w of t.formattedWords) {
      if (!CANDIDATES.has(norm(w.bare)) || w.endTime - w.startTime < 0.06) continue;
      const tau = taus.find((x) => x.audioSegment?.mediaRefId && !x.isBlocked && x.audioSegment.offset + 0.05 < w.startTime && x.audioSegment.offset + x.audioSegment.duration - 0.05 > w.endTime);
      if (tau) all.push({ ti, tau, s0: w.startTime, s1: w.endTime });
    }
  });
  all.sort((x, y) => x.s0 - y.s0);
  return Array.from({ length: Math.min(n, all.length) }, (_, i) => all[Math.floor((i * all.length) / Math.min(n, all.length))]);
}

/** The silences as clip edits, exactly where asked: per clip, audio · spacer · audio …, length kept. */
function silenceEdits(picks: ReturnType<typeof pickSilences>): Edit[] {
  const byTau = new Map<Tau, { s0: number; s1: number }[]>();
  for (const p of picks) byTau.set(p.tau, [...(byTau.get(p.tau) ?? []), { s0: p.s0, s1: p.s1 }]);
  return [...byTau].map(([tau, cuts]) => {
    const a = tau.audioSegment!;
    const audio = (off: number, dur: number): TauSpec => ({ mediaRefId: a.mediaRefId, offset: off, duration: dur, gain: a.gain ?? 1, speed: a.speed ?? 1, suppressAutoMerge: true });
    const newTaus: TauSpec[] = [];
    let at: number = a.offset;
    for (const c of cuts.sort((x, y) => x.s0 - y.s0)) {
      if (c.s0 < at) continue;
      newTaus.push(audio(at, c.s0 - at), { mediaRefId: undefined, offset: 0, duration: c.s1 - c.s0, gain: 0, suppressAutoMerge: true });
      at = c.s1;
    }
    newTaus.push(audio(at, a.offset + a.duration - at));
    return { type: "replaceTau", tauId: tau.id, newTaus } as Edit;
  });
}

async function measure(file: string, n: number) {
  const p = await load(file);
  const si = p.sequences.findIndex((s) => s.tracks.length > 1);
  const seq = p.sequences[si];
  const picks = pickSilences(seq, n);
  // where each silenced word sits in the sequence, and its key there
  const before = inputs(seq);
  const silenced = picks.map((pk) => {
    const w = appRollupInputs(before)[pk.ti].alignment.find((x) => x.fw && x.fw.startTime === pk.s0)!;
    return { at: w.startTime, key: key({ speaker: w.fw!.speaker, bare: w.fw!.bare, startTime: w.startTime }) };
  });
  const q = applyEdits(p, silenceEdits(picks), { share: true });
  const after = inputs(q.sequences[si]);
  const offGrid = q.sequences[si].tracks.flatMap((t) => t.scene.timeline.superTau.taus).filter((t) => {
    const d = (t.audioSegment?.duration ?? 0) * 10;
    return d - Math.trunc(d) > 1e-6;
  }).length;
  const changes = (layout: EnergyLayout) => {
    const a = appRollupForSequence(before, undefined, layout), b = appRollupForSequence(after, undefined, layout);
    const ka = new Set(a.map(key)), kb = new Set(b.map(key)), gone = new Set(silenced.map((s) => s.key));
    const changed = [...a.filter((w) => !kb.has(key(w))), ...b.filter((w) => !ka.has(key(w)))].filter((w) => !gone.has(key(w)));
    const far = changed.filter((w) => silenced.every((s) => Math.abs(w.startTime - s.at) > FAR));
    return { near: changed.length - far.length, far: far.length };
  };
  return { silences: picks.length, offGrid, ours: changes("true-time"), app: changes("app-truncating") };
}

describe("track silences off the grid change the roll-up only near them", () => {
  it("120-full, 30 silences: nothing farther than 2 s changes under ours; the app's layout changes 108 words farther away", async () => {
    const r = await measure("120/120-full.debackup", 30);
    expect(r.silences).toBe(30);
    expect(r.offGrid).toBeGreaterThan(30);
    expect(r.ours).toEqual({ near: 3, far: 0 }); // measured; near changes are the silences' own effect
    expect(r.app.far).toBe(108);
  }, 240_000);

  it("116, 30 silences on top of 81 off-grid clips: nothing changes under ours; 54 words farther away under the app's", async () => {
    const r = await measure("116/116.debackup", 30);
    expect(r.silences).toBe(30);
    expect(r.ours).toEqual({ near: 0, far: 0 });
    expect(r.app.far).toBe(54);
  }, 240_000);
});
