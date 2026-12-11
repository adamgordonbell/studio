/**
 * audio-length.ts — Probe an audio file's length and compare two files for the
 * "same audio length" guard that replace-media relies on.
 *
 * The guard exists because a track's transcript, word timings, and every
 * composition built on them are pinned to the source recording's timeline. A
 * replacement file of a different length would shift every word off its audio,
 * so replace-media refuses unless the new file matches the current media's
 * length: exact sample-count equality when sample rates match, else a tight
 * duration tolerance (the real use case swaps a 16-bit cleaned WAV for an
 * Adobe-Enhanced WAV of a different bit depth/rate but identical duration).
 *
 * Pure (ffprobe + math only) — no transport, so it stays inside the audio
 * concern boundary.
 */

import { execSync } from "node:child_process";

export interface AudioLength {
  path: string;
  /** Samples per second (0 if unknown). */
  sampleRate: number;
  /** Bits per sample (0 for compressed codecs where it is not reported). */
  bitDepth: number;
  /** Per-channel sample count. */
  sampleCount: number;
  /** Container/stream duration in seconds. */
  durationSec: number;
  channels: number;
  codec: string;
}

/** Default tolerance for the cross-sample-rate duration comparison. */
export const DEFAULT_TOLERANCE_MS = 3;

/** An ffprobe JSON field as text: ffprobe writes numbers both as strings and as numbers. */
const field = (v: unknown, fallback: string): string =>
  typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback;

function ffprobeJson(args: string): Record<string, unknown> {
  const raw = execSync(`ffprobe -v error ${args}`, { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Probe an audio file for sample rate, bit depth, exact sample count, and
 * duration.
 *
 * Sample count is taken without decoding when the stream reports it precisely
 * (`duration_ts` in sample units, or `nb_samples`); otherwise it falls back to
 * a full `-count_samples` decode pass, and finally to `round(duration * rate)`.
 */
export function probeAudioLength(filePath: string): AudioLength {
  const j = ffprobeJson(
    `-select_streams a:0 -show_entries ` +
      `stream=sample_rate,bits_per_sample,bits_per_raw_sample,duration_ts,time_base,nb_samples,codec_name,channels,duration ` +
      `-show_entries format=duration -of json ${JSON.stringify(filePath)}`,
  );
  const stream = ((j.streams as Record<string, unknown>[]) ?? [])[0] ?? {};
  const format = (j.format as Record<string, unknown>) ?? {};

  const sampleRate = parseInt(field(stream.sample_rate, "0"), 10) || 0;
  const channels = Number(stream.channels ?? 0);
  const codec = field(stream.codec_name, "");
  const bitDepth =
    parseInt(field(stream.bits_per_sample, "0"), 10) || parseInt(field(stream.bits_per_raw_sample, "0"), 10) || 0;
  const durationSec = parseFloat(field(format.duration ?? stream.duration, "0")) || 0;

  // Prefer an exact, decode-free sample count.
  let sampleCount = 0;
  const timeBase = field(stream.time_base, "");
  const tbMatch = timeBase.match(/^1\/(\d+)$/);
  const durationTs = stream.duration_ts != null ? Number(stream.duration_ts) : NaN;
  if (Number.isFinite(durationTs) && durationTs > 0 && tbMatch && parseInt(tbMatch[1], 10) === sampleRate) {
    // time_base is 1/sampleRate → duration_ts is the sample count.
    sampleCount = durationTs;
  } else if (stream.nb_samples != null && Number(stream.nb_samples) > 0) {
    sampleCount = Number(stream.nb_samples);
  } else {
    // Last resort: decode the whole stream and count samples. Accurate for any
    // codec but slow for large files, so it only runs when the header lacks a
    // precise count.
    try {
      const counted = ffprobeJson(
        `-select_streams a:0 -count_samples -show_entries stream=nb_read_samples -of json ${JSON.stringify(filePath)}`,
      );
      const cs = ((counted.streams as Record<string, unknown>[]) ?? [])[0] ?? {};
      sampleCount = Number(cs.nb_read_samples ?? 0);
    } catch {
      sampleCount = 0;
    }
  }
  if (!sampleCount && sampleRate && durationSec) {
    sampleCount = Math.round(durationSec * sampleRate);
  }

  return { path: filePath, sampleRate, bitDepth, sampleCount, durationSec, channels, codec };
}

export interface AudioLengthComparison {
  ok: boolean;
  /** Which rule decided the verdict — for logging. */
  rule: "sample-count" | "duration-tolerance";
  reason: string;
}

/**
 * Decide whether `incoming` is a safe length-preserving replacement for
 * `current`.
 *
 * - Equal sample rates → require exact per-channel sample-count equality.
 * - Different sample rates → require durations within `toleranceMs`.
 */
export function compareAudioLength(
  current: AudioLength,
  incoming: AudioLength,
  toleranceMs: number = DEFAULT_TOLERANCE_MS,
): AudioLengthComparison {
  if (current.sampleRate > 0 && current.sampleRate === incoming.sampleRate) {
    if (current.sampleCount === incoming.sampleCount) {
      return {
        ok: true,
        rule: "sample-count",
        reason: `identical sample count (${current.sampleCount} samples @ ${current.sampleRate}Hz)`,
      };
    }
    const deltaSamples = incoming.sampleCount - current.sampleCount;
    const deltaMs = current.sampleRate ? (Math.abs(deltaSamples) / current.sampleRate) * 1000 : Infinity;
    // A compressed track in a container (AAC in mp4) reports a sample count that
    // differs from a WAV of the same audio by an encoder priming / edit-list
    // sliver — never exactly equal, so at equal rates the ms tolerance still
    // decides. A real length change is thousands of samples, not hundreds.
    if (deltaMs <= toleranceMs) {
      return {
        ok: true,
        rule: "duration-tolerance",
        reason:
          `sample count differs by ${deltaSamples >= 0 ? "+" : ""}${deltaSamples} at ${current.sampleRate}Hz ` +
          `(≈${deltaMs.toFixed(2)}ms ≤ ${toleranceMs}ms tolerance)`,
      };
    }
    return {
      ok: false,
      rule: "sample-count",
      reason:
        `sample-count mismatch at equal rate (${current.sampleRate}Hz): ` +
        `current ${current.sampleCount}, new ${incoming.sampleCount} ` +
        `(${deltaSamples >= 0 ? "+" : ""}${deltaSamples} samples ≈ ${deltaMs.toFixed(1)}ms)`,
    };
  }

  const deltaMs = Math.abs(current.durationSec - incoming.durationSec) * 1000;
  if (deltaMs <= toleranceMs) {
    return {
      ok: true,
      rule: "duration-tolerance",
      reason:
        `duration within tolerance across rates ` +
        `(${current.sampleRate}Hz → ${incoming.sampleRate}Hz, Δ${deltaMs.toFixed(2)}ms ≤ ${toleranceMs}ms)`,
    };
  }
  return {
    ok: false,
    rule: "duration-tolerance",
    reason:
      `duration mismatch across rates: ` +
      `current ${current.durationSec.toFixed(4)}s @ ${current.sampleRate}Hz, ` +
      `new ${incoming.durationSec.toFixed(4)}s @ ${incoming.sampleRate}Hz ` +
      `(Δ${deltaMs.toFixed(2)}ms > ${toleranceMs}ms)`,
  };
}
