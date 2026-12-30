/** ui-edit-music.ts — the ui-edit fixture with music under it: a bed that opens in a space of its own, one that
 *  goes round twice, and one that rings out past the last word. The sound is made here: a riff at 120 bpm (a bar
 *  is 2 s) with a click on each beat, and a ring out whose last note lands a bar in. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { encodeWav16 } from "../lib/audio/wav-peaks.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { musicMediaRefEdit } from "../lib/media-ref.js";
import { applyBedsPlan, parseBedsPlan, planBeds, type BedAsset } from "../lib/music-beds.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { UI_EDIT_FIXTURE } from "./ui-edit-bleed.js";

export const MUSIC_COMP = "ui-edit-fixture";
export const BAR = 2;
const SR = 16_000;
const FILES = {
  riff: { name: "test riff 120bpm.wav", guid: "00000000-0000-4000-9000-000000000001", seconds: 8 * BAR },
  ring: { name: "test ring out 120bpm.wav", guid: "00000000-0000-4000-9000-000000000002", seconds: 6 },
} as const;
/** Hz — nothing in the speech is this steady, so what is heard of it is the music. */
export const RIFF_HZ = 1_000, RING_HZ = 1_500;

const PLAN = {
  assets: { riff: "/riff.wav", ring: "/ring.wav" },
  beds: [
    { at: "6", anchor: "bed", gapBefore: 3, keyframes: [{ offset: 0, value: 1 }, { offset: 2.7, value: 1 }, { offset: 3.5, value: 0.4 }, { offset: 9.7, value: 0.4 }, { offset: 10, value: 1 }, { offset: 14, value: 1 }],
      clips: [{ asset: "riff", duration: 4 * BAR, gain: 0.6, fadeIn: 0.005, fadeOut: 0.005 }, { asset: "ring", gain: 0.6, fadeIn: 0.005, fadeOut: 0.3 }] },
    { at: "35", anchor: "bed", clips: [{ asset: "riff", gain: 0.3, fadeIn: 0.005, fadeOut: 0.005 }, { asset: "riff", duration: 2 * BAR, gain: 0.3, fadeIn: 0.005, fadeOut: 0.005 }, { asset: "ring", gain: 0.3, fadeIn: 0.005, fadeOut: 0.3 }] },
    { at: "82", anchor: "bed", clips: [{ asset: "riff", duration: 2 * BAR, gain: 0.5, fadeIn: 0.005, fadeOut: 0.005 }, { asset: "ring", gain: 0.5, fadeIn: 0.005, fadeOut: 0.3 }] },
  ],
};

const counter = (): (() => string) => { let n = 0; return () => `00000000-0000-4000-a000-${String(++n).padStart(12, "0")}`; };

/** Pure: the input is not changed. */
export function withMusic(input: DescriptDocument): ResolvedProject {
  const mintId = counter(), assets = new Map<string, BedAsset>();
  let project = resolveProject(input);
  for (const [key, f] of Object.entries(FILES)) {
    const edit = musicMediaRefEdit({ displayName: f.name, duration: f.seconds, channelCount: 1, assetGuid: f.guid, mintId });
    project = applyEdits(project, [edit], { share: true });
    assets.set(key, { mediaRefId: edit.mediaRef.id, duration: f.seconds, label: f.name });
  }
  return applyBedsPlan(project, planBeds(project, MUSIC_COMP, parseBedsPlan(PLAN), assets), { share: true }).project;
}
export const readUiEdit = (): DescriptDocument => JSON.parse(gunzipSync(fs.readFileSync(UI_EDIT_FIXTURE)).toString()) as DescriptDocument;

const tone = (seconds: number, at: (t: number) => number): Float32Array => Float32Array.from({ length: seconds * SR }, (_, i) => at(i / SR));
const sine = (hz: number, t: number): number => Math.sin(2 * Math.PI * hz * t);
const riff = (): Float32Array => tone(FILES.riff.seconds, (t) => 0.5 * Math.exp(-(t % 0.5) * 5) * sine(RIFF_HZ, t));
const ring = (): Float32Array => tone(FILES.ring.seconds, (t) => (t < BAR ? 0.4 * Math.exp(-(t % 0.5) * 5) * sine(RIFF_HZ, t) : 0.7 * Math.exp(-(t - BAR) * 0.8) * sine(RING_HZ, t)));

/** The fixture with the music, and its sound beside it, in a directory of its own. Returns the document's path. */
export function writeMusicFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-music-")), audio = path.join(dir, "audio"), had = path.resolve(path.dirname(UI_EDIT_FIXTURE), "audio");
  fs.mkdirSync(audio);
  for (const f of fs.readdirSync(had)) fs.symlinkSync(path.join(had, f), path.join(audio, f));
  fs.writeFileSync(path.join(audio, `${FILES.riff.guid}.wav`), encodeWav16(riff(), SR));
  fs.writeFileSync(path.join(audio, `${FILES.ring.guid}.wav`), encodeWav16(ring(), SR));
  const out = path.join(dir, "document.json.gz");
  fs.writeFileSync(out, gzipSync(JSON.stringify(withMusic(readUiEdit()).doc)));
  return out;
}
