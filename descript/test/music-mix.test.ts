/** music-mix.test.ts — what `export-wav` lays under the speech is what Music mode says is there: the same gain at every
 *  instant. And the two ways to say which piece of a composition is exported. */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { editorsWith } from "../cli/any-editor.js";
import { placeRange, readRange } from "../cli/export-wav.js";
import { takeName, takesOf } from "../cli/music-add.js";
import { renderMix, wavHeader } from "../lib/audio/mixdown-render.js";
import { parseBarScore } from "../lib/bar-score.js";
import { asComp } from "../lib/clock-types.js";
import { musicMediaRefEdit } from "../lib/media-ref.js";
import { gainAt, musicLayers } from "../lib/fst/music-view.js";
import { placeNamed } from "../lib/fst/music-ops.js";
import { must } from "../lib/maps.js";
import { compWords } from "../lib/music-beds.js";
import { buildMusicTimeline } from "../lib/music-mix.js";
import { requireComposition } from "../lib/pick-comp.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

const project = withMusic(readUiEdit()), rc = requireComposition(project.compositions, MUSIC_COMP);

it("each layer sounds at the level it has in Music mode, fades and volume line and all", async () => {
  const sr = 1000, tl = buildMusicTimeline(project.doc, rc), layers = musicLayers(project.doc, rc), f1 = 60 * sr;
  const out = new Float32Array(f1);
  await renderMix(tl, { chunks: () => [{ start: 0, duration: 1000 }], readChunk: async (_, __, ___, n) => new Float32Array(n).fill(0.5) }, { sr, f1, onWindow: (pcm, a) => { pcm.forEach((v, i) => { out[a + i] = v / 16384; }); } });
  for (let i = 5; i < f1; i += 37) {
    const t = asComp(i / sr), near = (d: number) => layers.reduce((s, l) => s + gainAt(l, asComp(t + d)), 0);
    // a 5 ms edge is steep: a sample to either side
    expect(out[i], `at ${t}`).toBeGreaterThan(Math.min(near(-0.001), near(0), near(0.001)) - 0.004);
    expect(out[i], `at ${t}`).toBeLessThan(Math.max(near(-0.001), near(0), near(0.001)) + 0.004);
  }
  expect(Math.max(...out)).toBeGreaterThan(0.4);
});
it("a pinned layer that is speech is refused, and one with no sound is not", () => {
  const doc = structuredClone(project.doc), [scene] = must(doc.pinScenes, "scenes"), [tau] = scene.timeline.superTau.taus;
  tau.text.string = "said here";
  expect(() => buildMusicTimeline(doc, rc)).toThrow("not music and has sound");
  scene.isMuted = true;
  expect(buildMusicTimeline(doc, rc).tracks).toHaveLength(buildMusicTimeline(project.doc, rc).tracks.length - 1);
});
it("a range is two times, or words, which it reaches a little past", () => {
  expect([readRange("0:30-1:00"), readRange("word:co-op#2-end:tea#1"), readRange("word:tea-1:05")]).toEqual([[30, 60], ["word:co-op#2", "end:tea#1"], ["word:tea", 65]]);
  expect(() => readRange("word:tea")).toThrow("wants <a>-<b>");
  const words = compWords(project, rc), name = `word:${words[3].word.bare}`, at = placeNamed(project, rc, name), [from, to] = placeRange(project, rc, [name, 50]);
  expect(at - from).toBeGreaterThanOrEqual(0);
  expect(at - from).toBeLessThanOrEqual(0.35);
  expect(to).toBe(50);
  expect(() => placeRange(project, rc, [50, name])).toThrow("is not after");
});
it("a recording is named for its tempo and landing once", () => {
  const beds = parseBarScore({ take: "/a/riff.wav", bpm: 100, firstBeat: 0.1, in: 0, pieces: [{ bar: 0, bars: 2 }, { bar: 4, bars: 1, toEnd: true }] });
  expect(takeName("riff.wav", beds, () => true)).toBe("riff 100bpm lands 12.1s.wav");
  expect(takeName("riff 100bpm lands 12.1s.wav", beds, () => true)).toBe("riff 100bpm lands 12.1s.wav");
});
it("every recording a score names is found, a lead over the bed too, and one that lands elsewhere now is another", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "takes-")), at = (n: string) => path.join(dir, `${n}.wav`), sr = 48000;
  for (const [n, seconds] of [["riff", 5], ["lead", 3]] as const) fs.writeFileSync(at(n), Buffer.concat([wavHeader(seconds * sr * 2, n), Buffer.alloc(seconds * sr * 2, n)]));
  const score = (bars: number) => parseBarScore({ take: at("riff"), bpm: 120, in: 0, pieces: [{ bar: 0, bars, toEnd: true }], over: [{ take: at("lead"), on: 0, bars: 1 }] });
  const doc = structuredClone(project.doc), first = await takesOf(score(2), doc);
  expect(first.map((t) => [t.file.filename, t.had])).toEqual([["riff 120bpm lands 4s.wav", undefined], ["lead 120bpm.wav", undefined]]);
  for (const [i, t] of first.entries()) doc.mediaLibrary.mediaRefs.push(musicMediaRefEdit({ displayName: t.file.filename, duration: t.file.duration, channelCount: 1, assetGuid: `g${i}`, mintId: () => `r${i}` }).mediaRef);
  expect((await takesOf(score(2), doc)).map((t) => t.had?.displayName)).toEqual(["riff 120bpm lands 4s.wav", "lead 120bpm.wav"]);
  const [riff] = await takesOf(score(1), doc);
  expect([riff.file.filename, riff.had, riff.also.length > 0]).toEqual(["riff 120bpm lands 2s.wav", undefined, true]);
  fs.rmSync(dir, { recursive: true });
});
it("an editor on any port is found by the project it has open; another server is not one", async () => {
  const serve = async (body: string): Promise<{ port: number; close: () => void }> => {
    const s = http.createServer((_, r) => r.end(body));
    await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
    return { port: (s.address() as AddressInfo).port, close: () => s.close() };
  };
  const all = await Promise.all([serve('{"serverSession":"s","projectId":"mine"}'), serve('{"serverSession":"s","projectId":"other"}'), serve("hello"), serve('{"projectId":"mine"}')]);
  expect(await editorsWith("mine", async () => [...all.map((s) => s.port), 1])).toEqual([`http://127.0.0.1:${all[0].port}`]);
  for (const s of all) s.close();
  vi.restoreAllMocks();
});
