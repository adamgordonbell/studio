// Sound effects cued by graphics (docs/sfx.md): compile's step after the plan. Collects the cues (the graphic
// events' defaults, the blocks' `sfx=` and the script's explicit `sfx <name>` that name a library sound), places
// them, mixes them into one bus under the voice (out/sfx/sfx-<hash>.wav) and adds that as one audio entry on its
// own layer. Off unless studio.yaml says `sfx: auto` or a cue asks for a sound; a project that never mentions sfx
// gets back the composition it gave.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STUDIO_YAML, isNewLayout } from "../project";
import { measureLoudness, TARGET_LUFS } from "../tools/loudness";
import type { Composition } from "../types/composition";
import { type Cue, type DeckCue, graphicCues, MIN_GAP_MS, type PlacedCue, placeCues } from "./cues";
import { hitLufs, library, LIBRARY_DIR, wavWindows, writeWav } from "./library";
import { clearSpeech, cueGainDb, DEFAULT_LEVEL_DB, mixBus, SPEECH_AROUND_MS } from "./mix";

export interface SfxConfig {
  /** `sfx: auto` in studio.yaml: every graphic event gets its default sound. Off when absent. */
  auto: boolean;
  /** `sfx-level:` in studio.yaml, dB: each sound's short-term loudness against the voice's integrated */
  levelDb: number;
}

/** studio.yaml's `sfx:` and `sfx-level:`. */
export function readSfxConfig(projectDir: string): SfxConfig {
  const file = path.join(projectDir, STUDIO_YAML);
  const yaml = isNewLayout(projectDir) && existsSync(file) ? readFileSync(file, "utf-8") : "";
  return parseSfxConfig(yaml);
}

export function parseSfxConfig(yaml: string): SfxConfig {
  const mode = /^sfx:\s*["']?(\w+)/m.exec(yaml)?.[1];
  if (mode && mode !== "auto" && mode !== "off")
    throw new Error(`studio.yaml sfx: is "${mode}"; it is auto or off (docs/sfx.md)`);
  const level = /^sfx-level:\s*(-?\d+(?:\.\d+)?)/m.exec(yaml)?.[1];
  if (/^sfx-level:/m.test(yaml) && level === undefined)
    throw new Error("studio.yaml sfx-level: needs a number of dB, like -18 (docs/sfx.md)");
  return { auto: mode === "auto", levelDb: level !== undefined ? Number(level) : DEFAULT_LEVEL_DB };
}

/** The voice's integrated loudness, measured once per file (by size and mtime) and kept in out/sfx/. */
function voiceLoudness(file: string | undefined, outDir: string): { lufs: number; measured: boolean } {
  if (!file || !existsSync(file)) return { lufs: TARGET_LUFS, measured: false };
  const st = statSync(file);
  const key = `${path.resolve(file)}:${st.size}:${Math.round(st.mtimeMs)}`;
  const memo = path.join(outDir, "sfx", "voice-loudness.json");
  const known = existsSync(memo) ? (JSON.parse(readFileSync(memo, "utf-8")) as Record<string, number | null>) : {};
  if (!(key in known)) {
    known[key] = measureLoudness(file);
    writeFileSync(memo, JSON.stringify(known, null, 1));
  }
  const l = known[key];
  return l == null ? { lufs: TARGET_LUFS, measured: false } : { lufs: l, measured: true };
}

/**
 * The loudest 100 ms of the voice within SPEECH_AROUND_MS of a time, in LUFS as the render plays it: the voice is
 * read from a mono 48 kHz copy kept in out/sfx/ (ffmpeg, once per file), and a two-channel voice, played in both,
 * reads 3 dB louder than its mono copy. Null for every time when there is no voice or ffmpeg cannot read it.
 */
function speechPeaks(
  file: string | undefined,
  outDir: string,
  channels: number | undefined,
): (t: number) => number | null {
  if (!file || !existsSync(file)) return () => null;
  const st = statSync(file);
  const key = createHash("sha1")
    .update(`${path.resolve(file)}:${st.size}:${Math.round(st.mtimeMs)}`)
    .digest("hex")
    .slice(0, 16);
  const mono = path.join(outDir, "sfx", `voice-${key}.wav`);
  if (!existsSync(mono)) {
    const run = spawnSync("ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-i",
      file,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-c:a",
      "pcm_s16le",
      mono,
    ]);
    if (run.status !== 0) return () => null;
  }
  const wav = wavWindows(mono);
  const stereo = channels === 1 ? 0 : 10 * Math.log10(2);
  return (t) => {
    const x = wav.read(t - SPEECH_AROUND_MS - 50, t + SPEECH_AROUND_MS + 50);
    return x.length < 0.1 * wav.sampleRate ? null : hitLufs(x) + stereo;
  };
}

export interface SfxReport {
  placed: PlacedCue[];
  dropped: PlacedCue[];
  voiceLufs: number;
  levelDb: number;
  file?: string;
}

/**
 * Add the sound-effect bus to a planned composition. `explicit`: the script's `sfx <name>` cues on library sounds
 * (their times with pad applied); `deck`: the timeline's slide, click and step cues. Unknown sound names are an
 * error naming the library's.
 */
export function applySfx(
  composition: Composition,
  opts: {
    projectDir: string;
    outDir: string;
    config: SfxConfig;
    explicit: { startMs: number; sound: string; vol?: number }[];
    deck: DeckCue[];
    /** times of the sounds played outside the bus (the project's own files): defaults keep clear of them */
    reservedMs?: number[];
    toPublicPath: (abs: string) => string;
    fps?: number;
  },
): { composition: Composition; report?: SfxReport } {
  const sounds = library();
  const explicit: Cue[] = opts.explicit.map((e) => ({
    atMs: e.startMs,
    sound: e.sound,
    kind: "sfx",
    source: "explicit",
    align: "onset",
    trimDb: e.vol !== undefined && e.vol > 0 ? 20 * Math.log10(e.vol) : 0,
  }));
  const cues = [
    ...explicit,
    ...graphicCues(composition, { defaultOn: opts.config.auto, deck: opts.deck, fps: opts.fps }),
  ];
  if (cues.length === 0) return { composition };
  const unknown = [...new Set(cues.map((c) => c.sound).filter((s) => !sounds.has(s)))];
  if (unknown.length)
    throw new Error(`sfx: no sound named ${unknown.join(", ")} (the library has ${[...sounds.keys()].join(", ")})`);

  const { placed, dropped } = placeCues(cues, sounds, {
    fps: opts.fps,
    durationMs: composition.durationMs,
    reservedMs: opts.reservedMs,
  });
  const voiceEntry = composition.layers.flatMap((l) => l.entries).find((e) => e.component === "audio");
  const voiceSrc = (voiceEntry?.props as { src?: string } | undefined)?.src;
  mkdirSync(path.join(opts.outDir, "sfx"), { recursive: true });
  const voice = voiceLoudness(voiceSrc ? path.resolve(opts.projectDir, voiceSrc) : undefined, opts.outDir);
  const levelDb = opts.config.levelDb;

  // the voice as one mono 48 kHz file, read a window at a time round each cue (made once per voice file)
  const voicePeak = speechPeaks(
    voiceSrc ? path.resolve(opts.projectDir, voiceSrc) : undefined,
    opts.outDir,
    (voiceEntry?.props as { channels?: number } | undefined)?.channels,
  );
  const cleared = clearSpeech(placed, sounds, { voiceLufs: voice.lufs, levelDb, voicePeak });
  placed.splice(0, placed.length, ...cleared);

  const libStamp = readFileSync(path.join(LIBRARY_DIR, "library.json"), "utf-8");
  const hash = createHash("sha1")
    .update(JSON.stringify({ placed, voice: voice.lufs, levelDb, d: composition.durationMs, libStamp }))
    .digest("hex")
    .slice(0, 16);
  const file = path.join(opts.outDir, "sfx", `sfx-${hash}.wav`);
  if (!existsSync(file)) {
    const { samples, limitedDb } = mixBus(placed, sounds, {
      durationMs: composition.durationMs,
      voiceLufs: voice.lufs,
      levelDb,
    });
    writeWav(file, samples);
    // a tick's first millisecond grazing the ceiling is nothing; a sound squashed by more is worth saying
    if (limitedDb > 1)
      console.warn(
        `  sfx: the bus went over -1 dBFS and was limited by up to ${limitedDb.toFixed(1)} dB (sfx-level: lower?)`,
      );
  }
  const table = placed.map((c) => ({
    hitMs: Math.round(c.hitMs),
    startMs: Math.round(c.startMs),
    atMs: Math.round(c.atMs),
    sound: c.sound,
    kind: c.kind,
    source: c.source,
    rate: Number(c.rate.toFixed(4)),
    gainDb: Number(cueGainDb(c, sounds.get(c.sound)!, voice.lufs, levelDb).toFixed(2)),
    targetDb: Number((levelDb + c.trimDb + c.jitterDb + (c.clearDb ?? 0)).toFixed(2)),
    ...(c.clearDb ? { clearDb: Number(c.clearDb.toFixed(2)) } : {}),
  }));
  writeFileSync(
    path.join(opts.outDir, "sfx", "cues.json"),
    JSON.stringify(
      {
        file,
        voiceLufs: voice.lufs,
        voiceMeasured: voice.measured,
        levelDb,
        minGapMs: MIN_GAP_MS,
        cues: table,
        dropped: dropped.map((c) => ({ hitMs: Math.round(c.hitMs), sound: c.sound, kind: c.kind })),
      },
      null,
      1,
    ),
  );
  const auto = placed.filter((c) => c.source === "auto").length;
  const turnedDown = placed.filter((c) => c.clearDb).length;
  console.log(
    `  sfx: ${placed.length} sounds (${auto} from graphics, ${placed.length - auto} cued)` +
      (dropped.length ? `, ${dropped.length} left out (too close to another, or too many in 5 s)` : "") +
      (turnedDown ? `, ${turnedDown} turned down to clear the speech` : "") +
      `; ${-levelDb} dB under the voice (${voice.lufs.toFixed(1)} LUFS${voice.measured ? "" : ", assumed"})`,
  );

  const layer = {
    name: "sfx",
    zIndex: -1,
    entries: [
      {
        startMs: 0,
        endMs: composition.durationMs,
        component: "audio" as const,
        props: { src: opts.toPublicPath(file), channels: 1 },
      },
    ],
  };
  return {
    composition: { ...composition, layers: [...composition.layers, layer] },
    report: { placed, dropped, voiceLufs: voice.lufs, levelDb, file },
  };
}
