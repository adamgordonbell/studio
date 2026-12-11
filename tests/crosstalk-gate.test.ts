/**
 * The crosstalk gate on a real pair: 24 s of two mics in one room, from a published episode, where speaker A talks
 * for the first half and speaker B for the second. Each cleaned track must be silent where the other speaker has
 * the floor (their bleed, clearly audible in the input) and sample-for-sample the input where its own speaker
 * talks. The windows below sit inside turns that are plain to hear and to see in the levels.
 *
 * The tools are uv scripts, so the suite is skipped where uv is not installed.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const GATE = path.join(ROOT, "audio/crosstalk_gate.py");
const NORMALIZE = path.join(ROOT, "audio/normalize_pair.py");
const MIC_A = path.join(ROOT, "audio/fixtures/crosstalk/mic-a.flac");
const MIC_B = path.join(ROOT, "audio/fixtures/crosstalk/mic-b.flac");
const RATE = 16_000;

const hasUv = spawnSync("uv", ["--version"]).status === 0;

/** Seconds: stretches where only A talks, and where only B talks. */
const A_TALKS: [number, number][] = [
  [0.8, 2.6],
  [6.2, 9.4],
];
const B_TALKS: [number, number][] = [
  [12.9, 14.8],
  [17.2, 19.0],
  [20.0, 23.3],
];

function pcm(file: string): Int16Array {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-ac", "1", "-f", "s16le", "-"], {
    maxBuffer: 1 << 28,
  });
  return new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
}

function window(x: Int16Array, [t0, t1]: [number, number]): Int16Array {
  return x.subarray(Math.round(t0 * RATE), Math.round(t1 * RATE));
}

/** RMS level in dB re full scale; digital silence reads -120. */
function db(x: Int16Array): number {
  let sum = 0;
  for (const v of x) sum += (v / 32768) ** 2;
  return 10 * Math.log10(sum / x.length + 1e-12);
}

function maxDiff(x: Int16Array, y: Int16Array): number {
  let worst = Math.abs(x.length - y.length) > 0 ? Infinity : 0;
  for (let i = 0; i < x.length && worst !== Infinity; i++) worst = Math.max(worst, Math.abs(x[i] - y[i]));
  return worst;
}

function run(script: string, args: string[]): string {
  return execFileSync("uv", ["run", "--script", script, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe.skipIf(!hasUv)("crosstalk gate", () => {
  let dir: string;
  let log: string;
  let inA: Int16Array, inB: Int16Array, outA: Int16Array, outB: Int16Array;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "crosstalk-gate-"));
    log = run(GATE, [
      ...["--a", MIC_A, "--b", MIC_B, "--a-label", "host", "--b-label", "guest"],
      ...["--out-dir", path.join(dir, "cleaned"), "--workers", "1", "--save-states", path.join(dir, "states.npy")],
    ]);
    inA = pcm(MIC_A);
    inB = pcm(MIC_B);
    outA = pcm(path.join(dir, "cleaned/host_cleaned.wav"));
    outB = pcm(path.join(dir, "cleaned/guest_cleaned.wav"));
  }, 300_000);

  it("writes <label>_cleaned.wav for each speaker, 16-bit, as long as the input and at its rate", () => {
    for (const name of ["host_cleaned.wav", "guest_cleaned.wav"]) {
      const probe = execFileSync(
        "ffprobe",
        [
          ...["-v", "error", "-show_entries", "stream=codec_name,sample_rate,channels", "-of", "csv=p=0"],
          path.join(dir, "cleaned", name),
        ],
        { encoding: "utf8" },
      );
      expect(probe.trim()).toBe(`pcm_s16le,${RATE},1`);
    }
    expect(outA.length).toBe(inA.length);
    expect(outB.length).toBe(inB.length);
    expect(log).toMatch(/host: \d+\.\d% kept/);
    expect(log).toMatch(/guest: \d+\.\d% kept/);
  });

  it("mutes the other speaker's bleed", () => {
    // the bleed is real sound in the input, well above the mic's noise; in the output it is digital silence
    for (const w of A_TALKS) {
      expect(db(window(inB, w))).toBeGreaterThan(-50);
      expect(db(window(outB, w))).toBeLessThan(-100);
    }
    for (const w of B_TALKS) {
      expect(db(window(inA, w))).toBeGreaterThan(-45);
      expect(db(window(outA, w))).toBeLessThan(-100);
    }
  });

  it("leaves the speaker who has the floor untouched", () => {
    for (const w of A_TALKS) expect(maxDiff(window(outA, w), window(inA, w))).toBe(0);
    for (const w of B_TALKS) expect(maxDiff(window(outB, w), window(inB, w))).toBe(0);
  });

  it("gates the same way from a saved state track, and renders the track it is told to", () => {
    // --load-states skips detection; --b-render mutes and writes another copy of B (here the same audio, 6 dB down)
    const quiet = path.join(dir, "mic-b-quiet.wav");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", MIC_B, "-af", "volume=0.5", "-c:a", "pcm_s24le", quiet]);
    const again = run(GATE, [
      ...["--a", MIC_A, "--b", MIC_B, "--b-render", quiet, "--load-states", path.join(dir, "states.npy")],
      ...["--a-out", path.join(dir, "a2.wav"), "--b-out", path.join(dir, "b2.wav")],
    ]);
    expect(again).not.toMatch(/detect:/);
    expect(maxDiff(pcm(path.join(dir, "a2.wav")), outA)).toBe(0);
    const b2 = pcm(path.join(dir, "b2.wav"));
    for (const w of B_TALKS) expect(db(window(b2, w))).toBeCloseTo(db(window(outB, w)) - 6.02, 1);
    expect(db(window(b2, A_TALKS[0]))).toBeLessThan(-100);
  }, 120_000);

  it("refuses to run without an output and with tracks at different rates", () => {
    const noOut = spawnSync("uv", ["run", "--script", GATE, "--a", MIC_A, "--b", MIC_B], { encoding: "utf8" });
    expect(noOut.status).not.toBe(0);
    expect(noOut.stderr).toMatch(/--out-dir/);
    const other = path.join(dir, "mic-b-8k.wav");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", MIC_B, "-ar", "8000", other]);
    const rates = spawnSync("uv", ["run", "--script", GATE, "--a", MIC_A, "--b", other, "--out-dir", dir], {
      encoding: "utf8",
    });
    expect(rates.status).not.toBe(0);
    expect(rates.stderr).toMatch(/sample rate/);
  }, 120_000);

  it("normalize_pair levels both mics to the target and records the gains", () => {
    const out = (name: string) => path.join(dir, "norm", name);
    run(NORMALIZE, [
      ...["--in-a", MIC_A, "--in-b", MIC_B, "--out-a", out("host.norm.wav"), "--out-b", out("guest.norm.wav")],
      ...["--label-a", "host", "--label-b", "guest"],
    ]);
    expect(existsSync(out("host.norm.wav")) && existsSync(out("guest.norm.wav"))).toBe(true);
    const manifest = JSON.parse(readFileSync(out("normalize-manifest.json"), "utf8")) as {
      tracks: Record<string, { out_subtype: string; gain_db_applied: number; stats_pre: { active_median_db: number } }>;
    };
    for (const label of ["host", "guest"]) {
      const t = manifest.tracks[label];
      expect(t.out_subtype).toBe("FLOAT");
      expect(t.stats_pre.active_median_db + t.gain_db_applied).toBeCloseTo(-20, 6);
    }
    // the guest's mic is the quieter one in this recording, so it takes more gain
    expect(manifest.tracks.guest.gain_db_applied).toBeGreaterThan(manifest.tracks.host.gain_db_applied);
  }, 120_000);

  it("runs as `studio crosstalk-gate` and `studio normalize-pair`, outside a project, with relative paths", () => {
    // the launcher maps the verb to audio/<verb with underscores>.py and keeps the directory the command was typed in
    const studio = path.join(ROOT, "bin/studio");
    const args = ["--a", MIC_A, "--b", MIC_B, "--load-states", "states.npy", "--out-dir", "via-studio"];
    execFileSync(studio, ["crosstalk-gate", ...args], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    expect(maxDiff(pcm(path.join(dir, "via-studio/a_cleaned.wav")), outA)).toBe(0);
    expect(maxDiff(pcm(path.join(dir, "via-studio/b_cleaned.wav")), outB)).toBe(0);
    const help = execFileSync(studio, ["normalize-pair", "--help"], { cwd: dir, encoding: "utf8" });
    expect(help).toMatch(/usage: normalize-pair/);
  }, 120_000);
});
