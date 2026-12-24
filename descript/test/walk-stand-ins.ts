/**
 * walk-stand-ins.ts — what the offline walk has in place of the world. A test file names each to `vi.mock`.
 *
 * What stands in for what, and nothing else does:
 *   the network    memory-descript.ts, behind `fetch`
 *   the sign-in    `jwt`, a token that says it is good for a day
 *   the sound      of a recording: a text saying when its words are said (`soundOf`). ffmpeg "decodes" it
 *                  by copying it, and it is loud where a word is said (`loudness`)
 *   the tiler      python/tile.py: one tile a word, and silence between (`tiles`)
 *
 * The commands the walk runs neither upload nor transcribe, live or here: `--from` takes the recordings, and
 * the words they have, from the source project.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DescriptDocument } from "../lib/types.js";

/** Put all a command keeps on this machine in a folder of the test's own, and return it. For `vi.hoisted`:
 *  some of these are read when a module loads. */
export function ownState(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "walk-state-")), at = (name: string) => path.join(root, name);
  Object.assign(process.env, {
    STUDIO_LABELS_DIR: at("labels"), STUDIO_CHECKOUT_LABELS_DIR: at("no-labels"), STUDIO_AUDIO_CACHE: at("audio"), STUDIO_BACKUPS_DIR: at("backups"), FST_STATE_DIR: at("state"),
    DESCRIPT_DRIVE_ID: "drive", FST_CHAIN_DIR: "",
  });
  return root;
}

export const jwt = (): string => ["", Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400 })).toString("base64url"), ""].join(".");

// ─── the sound ───────────────────────────────────────────────────────────────

interface Sound { duration: number; said: [number, number][] }
const HEAD = "a stand-in for a recording\n";
const soundIn = (file: string): Sound => JSON.parse(fs.readFileSync(file, "utf8").slice(HEAD.length)) as Sound;

/** The file of each recording of a project, by guid. */
export function soundOf(doc: DescriptDocument): (guid: string) => string {
  return (guid) => {
    const audio = doc.mediaLibrary.mediaRefs.find((r) => r.assetGuid === guid && r.audio && !r.audio.trackSceneIds?.length);
    if (!audio) throw new Error(`no recording ${guid}`);
    const words = (audio.voiceover?.metadata?.alignment ?? []) as { startTime: number; endTime: number }[];
    return HEAD + JSON.stringify({ duration: audio.audio?.duration ?? 0, said: words.map((w) => [w.startTime, w.endTime]) } satisfies Sound);
  };
}

/** In place of `computeRMS` (lib/audio/decode-rms.ts): a value each hundredth of a second. */
export function loudness(file: string): Float64Array {
  const { duration, said } = soundIn(file), rms = new Float64Array(Math.ceil(duration * 100)).fill(0.0005);
  for (const [from, to] of said) rms.fill(0.1, Math.round(from * 100), Math.round(to * 100));
  return rms;
}

/** In place of python/tile.py. */
function tiles(wav: string, transcript: string): string {
  const { words, wordsHash } = JSON.parse(fs.readFileSync(transcript, "utf8")) as { wordsHash: string; words: { w: string; t: number; e: number }[] };
  const labels: { kind: string; w: string; start: number; end: number }[] = [];
  let at = 0;
  const silence = (to: number) => { if (to > at) labels.push({ kind: "silence", w: "", start: at, end: to }); };
  for (const { w, t, e } of words) {
    if (e <= at) continue;
    silence(t);
    labels.push({ kind: "word", w, start: Math.max(at, t), end: e });
    at = e;
  }
  silence(Math.max(at, soundIn(wav).duration));
  return JSON.stringify({ tiler: "stand-in", contract: "stand-in", wordsHash, labels });
}

/** In place of node:child_process: the two programs a build and `label` start. Any other is an error, so that
 *  nothing here can start one of our commands as a program, which would reach the real Descript. */
export function programs(real: typeof import("node:child_process")): typeof import("node:child_process") {
  const no = (program: string) => (...args: unknown[]): never => { throw new Error(`no program is started in this test: ${program} ${JSON.stringify(args[0])} ${JSON.stringify(args[1] ?? "")}`); };
  const execFileSync = (cmd: string, args: string[] = []): Buffer => {
    if (cmd === "uv" && args[0] === "--version") return Buffer.from("uv 0.0.0");
    const out = args.indexOf("-o");
    if (cmd === "ffmpeg" && args.includes("-i")) fs.copyFileSync(args[args.indexOf("-i") + 1], args[args.length - 1]);
    else if (cmd === "uv" && out > 1 && args[out - 3].endsWith("tile.py")) fs.writeFileSync(args[out + 1], tiles(args[out - 2], args[out - 1]));
    else no("execFileSync")(cmd, args);
    return Buffer.from("");
  };
  return { ...real, execFileSync: execFileSync as typeof real.execFileSync, execSync: no("execSync"), execFile: no("execFile") as never, exec: no("exec") as never, spawn: no("spawn"), spawnSync: no("spawnSync"), fork: no("fork") };
}
