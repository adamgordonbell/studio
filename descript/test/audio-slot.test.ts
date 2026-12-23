import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { audioSlotPath, seedAudioSlot, trimAudioCache, noteCacheUse, resetCacheUseThrottle } from "../lib/audio-cache-dir";
import { seedSourceAudio, type AssetIdentity } from "../lib/audio/resolve-energy";
import { computeRMSCachedByFile, HIGH_RES_HZ } from "../lib/audio/audio-energy";
import type { ResolvedProject } from "../lib/types";

// An asset's audio has one place on a machine, its slot in the audio cache. A local copy of the
// uploaded file goes INTO that slot as a link, so no consumer has a second, local-file path.
// These tests hold the three things that makes safe: the link never costs the user's file
// anything, a dead link reads as an empty slot, and only the file that was uploaded gets in.

let dir: string;
let outside: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "audio-slot-cache-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "audio-slot-files-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const local = (name: string, bytes: Buffer | string): string => {
  const f = path.join(outside, name);
  fs.writeFileSync(f, bytes);
  return f;
};

describe("seedAudioSlot", () => {
  it("links both quality slots to the local file, and a fetch-style existence check hits", () => {
    const wav = local("adam.wav", "audio-bytes");
    const linked = seedAudioSlot("guid-a", wav, dir);
    expect(linked.map((l) => path.basename(l)).sort()).toEqual(["guid-a.audio", "guid-a.original.audio"]);
    for (const q of ["transcribable", "original"] as const) {
      const slot = audioSlotPath("guid-a", q, dir);
      expect(fs.lstatSync(slot).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(slot)).toBe(true);
      expect(fs.readFileSync(slot, "utf-8")).toBe("audio-bytes");
    }
    expect(seedAudioSlot("guid-a", wav, dir)).toEqual([]); // already in place
  });

  it("leaves a slot that holds a real download alone", () => {
    const slot = audioSlotPath("guid-a", "transcribable", dir);
    fs.writeFileSync(slot, "downloaded");
    seedAudioSlot("guid-a", local("adam.wav", "local"), dir);
    expect(fs.lstatSync(slot).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(slot, "utf-8")).toBe("downloaded");
  });

  it("a moved file leaves a dead link that reads as an empty slot, and a download replaces it", () => {
    const wav = local("adam.wav", "local");
    seedAudioSlot("guid-a", wav, dir);
    fs.rmSync(wav);
    const slot = audioSlotPath("guid-a", "transcribable", dir);
    expect(fs.existsSync(slot)).toBe(false); // what downloadMediaArtifact checks
    // the download's last step: rename its tmp file over the slot
    fs.writeFileSync(slot + ".tmp", "downloaded");
    fs.renameSync(slot + ".tmp", slot);
    expect(fs.lstatSync(slot).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(slot, "utf-8")).toBe("downloaded");
  });

  it("repoints a link at a different file", () => {
    seedAudioSlot("guid-a", local("old.wav", "old"), dir);
    seedAudioSlot("guid-a", local("new.wav", "new"), dir);
    expect(fs.readFileSync(audioSlotPath("guid-a", "original", dir), "utf-8")).toBe("new");
  });
});

describe("the cache's upkeep around a linked slot", () => {
  it("the trim never evicts through a link, and removes only dead links", () => {
    const wav = local("adam.wav", Buffer.alloc(5000));
    const old = new Date(Date.now() - 90 * 86_400_000);
    fs.utimesSync(wav, old, old); // far past the TTL, and over the cap below
    seedAudioSlot("guid-live", wav, dir);
    const gone = local("gone.wav", "x");
    seedAudioSlot("guid-dead", gone, dir);
    fs.rmSync(gone);

    const res = trimAudioCache({ dir, ttlDays: 21, capBytes: 10 });
    expect(res.victims).toEqual([]);
    expect(fs.existsSync(wav)).toBe(true);
    expect(fs.existsSync(audioSlotPath("guid-live", "transcribable", dir))).toBe(true);
    expect(() => fs.lstatSync(audioSlotPath("guid-dead", "transcribable", dir))).toThrow();
  });

  it("a cache hit does not stamp the user's file", () => {
    const wav = local("adam.wav", "local");
    const old = new Date(Date.now() - 5 * 86_400_000);
    fs.utimesSync(wav, old, old);
    seedAudioSlot("guid-a", wav, dir);
    resetCacheUseThrottle();
    noteCacheUse(audioSlotPath("guid-a", "transcribable", dir));
    expect(Math.round(fs.statSync(wav).atimeMs)).toBe(old.getTime());
  });
});

describe("seedSourceAudio", () => {
  const md5 = (b: string): string => crypto.createHash("md5").update(b).digest("hex");
  const project = {
    doc: {
      mediaLibrary: {
        mediaRefs: [
          { id: "r1", assetGuid: "guid-adam", displayName: "adam.wav", audio: { duration: 10 } },
          { id: "r2", assetGuid: "guid-don", displayName: "don.wav", audio: { duration: 10 } },
          { id: "r3", assetGuid: "guid-adam", displayName: "adam.wav", audio: { duration: 10 } }, // a second sequence over the same file
          { id: "seq", displayName: "sequence", audio: { duration: 10, trackSceneIds: ["a", "b"] } },
        ],
      },
    },
  } as unknown as ResolvedProject;
  const uploaded: Record<string, AssetIdentity> = {
    "guid-adam": { size: 10, md5: md5("adam-audio") },
    "guid-don": { size: 10, md5: md5("don--audio") },
  };
  const identify = async (g: string): Promise<AssetIdentity | null> => uploaded[g] ?? null;
  const quiet = (): void => {};

  it("links each file to the asset whose recorded size and MD5 it has, whatever it is called", async () => {
    const a = local("take-7-left.wav", "adam-audio");
    const d = local("take-7-right.wav", "don--audio");
    expect(await seedSourceAudio(project, `${a},${d}`, identify, { log: quiet, cacheDir: dir })).toBe(2);
    expect(fs.realpathSync(audioSlotPath("guid-adam", "original", dir))).toBe(fs.realpathSync(a));
    expect(fs.realpathSync(audioSlotPath("guid-don", "transcribable", dir))).toBe(fs.realpathSync(d));
  });

  it("takes a folder, linking the files in it that match and passing over the rest", async () => {
    local("adam.wav", "adam-audio");
    local("don.wav", "don--audio");
    local("adam-gated.wav", "adam-GATED"); // another processing: same size, other content
    local("notes.txt", "not audio");
    expect(await seedSourceAudio(project, outside, identify, { log: quiet, cacheDir: dir })).toBe(2);
  });

  it("refuses a folder in which nothing matches", async () => {
    local("adam-gated.wav", "adam-GATED");
    await expect(seedSourceAudio(project, outside, identify, { log: quiet, cacheDir: dir })).rejects.toThrow(/none of the 1 file/);
  });

  it("refuses a re-processed file of the same size, and links nothing for it", async () => {
    const reprocessed = local("adam.wav", "adam-AUDIO"); // right name, right size, other content
    await expect(seedSourceAudio(project, reprocessed, identify, { log: quiet, cacheDir: dir })).rejects.toThrow(/different content/);
    expect(() => fs.lstatSync(audioSlotPath("guid-adam", "transcribable", dir))).toThrow();
  });

  it("refuses a file of no asset's size", async () => {
    await expect(seedSourceAudio(project, local("other.wav", "something else entirely"), identify, { log: quiet, cacheDir: dir })).rejects.toThrow(/no media of its size/);
  });

  it("with every slot already filled it reads no file and looks nothing up", async () => {
    fs.writeFileSync(audioSlotPath("guid-adam", "transcribable", dir), "downloaded");
    fs.writeFileSync(audioSlotPath("guid-don", "transcribable", dir), "downloaded");
    let asked = 0;
    const counting = async (g: string): Promise<AssetIdentity | null> => (asked++, identify(g));
    expect(await seedSourceAudio(project, [local("adam.wav", "adam-AUDIO")], counting, { log: quiet, cacheDir: dir })).toBe(0);
    expect(asked).toBe(0);
  });

  it("lenient (a standing pointer, not this command line): a stale file is reported, not fatal", async () => {
    const said: string[] = [];
    const n = await seedSourceAudio(project, [local("adam.wav", "adam-AUDIO"), local("don.wav", "don--audio")], identify, { log: (m) => said.push(m), cacheDir: dir, lenient: true });
    expect(n).toBe(1);
    expect(said.join("\n")).toMatch(/adam\.wav is not a file this project was made from/);
    expect(fs.existsSync(audioSlotPath("guid-don", "transcribable", dir))).toBe(true);
    expect(fs.existsSync(audioSlotPath("guid-adam", "transcribable", dir))).toBe(false);
  });

  it("a cloud-mount file is copied into the slot, and the copy is ordinary cache", async () => {
    const a = local("adam.wav", "adam-audio");
    expect(await seedSourceAudio(project, [a], identify, { log: quiet, cacheDir: dir, mode: "copy" })).toBe(1);
    const slot = audioSlotPath("guid-adam", "transcribable", dir);
    expect(fs.lstatSync(slot).isFile()).toBe(true);
    expect(fs.readFileSync(slot, "utf-8")).toBe("adam-audio");
    expect(fs.readFileSync(audioSlotPath("guid-adam", "original", dir), "utf-8")).toBe("adam-audio");
    fs.rmSync(a); // the cloud file going away costs nothing
    expect(fs.existsSync(slot)).toBe(true);
    // unused past the TTL the copy is evicted, and the slot that pointed at it is cleared
    const old = new Date(Date.now() - 90 * 86_400_000);
    fs.utimesSync(slot, old, old);
    trimAudioCache({ dir, ttlDays: 21, capBytes: 0 });
    trimAudioCache({ dir, ttlDays: 21, capBytes: 0 });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("no flag: nothing happens and nothing is looked up", async () => {
    let asked = 0;
    const counting = async (g: string): Promise<AssetIdentity | null> => (asked++, identify(g));
    expect(await seedSourceAudio(project, undefined, counting, { log: quiet, cacheDir: dir })).toBe(0);
    expect(asked).toBe(0);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!hasFfmpeg)("loudness decode [needs ffmpeg]", () => {
  it("reads in blocks and gives the same windows as the whole file at once", () => {
    // 50 s is longer than one read block (441 × 4096 samples ≈ 41 s) and not a whole number of them.
    const wav = path.join(outside, "noise.wav");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "anoisesrc=d=50.003:c=pink:r=44100:a=0.3:s=7", "-ac", "1", wav]);
    const rms = computeRMSCachedByFile(wav);

    const pcm = path.join(outside, "noise.pcm");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", wav, "-ac", "1", "-f", "f32le", "-ar", "44100", pcm]);
    const buf = fs.readFileSync(pcm);
    const samples = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    const win = Math.floor(44100 / HIGH_RES_HZ);
    expect(rms.length).toBe(Math.ceil(samples.length / win));
    let worst = 0;
    for (let w = 0; w < rms.length; w++) {
      const end = Math.min((w + 1) * win, samples.length);
      let sum = 0;
      for (let i = w * win; i < end; i++) sum += samples[i] * samples[i];
      worst = Math.max(worst, Math.abs(rms[w] - Math.sqrt(sum / (end - w * win))));
    }
    expect(worst).toBe(0);
  });
});
