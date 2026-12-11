#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "soundfile"]
# ///
"""Level a pair of mono tracks to the same speech loudness, as input for the crosstalk gate's detector.

For each track by itself:
  1. RMS in dB per 10 ms frame.
  2. The median over the "active" frames (RMS above --active-floor-db). Silence does not pull
     it down the way it pulls a plain RMS.
  3. One gain so that the active median lands on --target-db.

The outputs are float WAVs and are detector input only. Their peaks can pass full scale (a quiet
mic can need +15 dB), which float carries intact and 16-bit would clip, so they sound clipped
when played and must not be rendered: give the gate the originals as --a-render / --b-render.
A manifest records what was measured and the gain applied to each track.

    studio normalize-pair --in-a host.wav --in-b guest.wav \\
        --out-a host.norm.wav --out-b guest.norm.wav --label-a host --label-b guest

Whether to use this at all: the gate measures the mic balance from the audio on each run, so the
raw pair is the default detector input. See CROSSTALK.md.

Defaults:
    --target-db        -20    (active-median RMS target)
    --active-floor-db  -45    (RMS above this = "active speech")
    --peak-headroom-db   3    (note when a peak passes -3 dBFS)
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

import numpy as np
import soundfile as sf

FRAME_MS = 10


def to_frames(x: np.ndarray, frame_len: int) -> np.ndarray:
    nf = len(x) // frame_len
    return x[: nf * frame_len].reshape(-1, frame_len)


def measure_active_median_db(audio: np.ndarray, sr: int, active_floor_db: float) -> dict:
    frame_len = int(sr * FRAME_MS / 1000)
    f = to_frames(audio, frame_len)
    rms = np.sqrt(np.mean(f.astype(np.float64) ** 2, axis=1) + 1e-20)
    db = 20.0 * np.log10(np.maximum(rms, 1e-10))
    active_mask = db > active_floor_db
    n_active = int(active_mask.sum())
    if n_active < 100:
        sys.exit(f"too few active frames ({n_active}): input too quiet, or the wrong floor?")
    active_db = float(np.median(db[active_mask]))
    overall_db = float(np.median(db))
    return {
        "active_floor_db": active_floor_db,
        "active_median_db": active_db,
        "overall_median_db": overall_db,
        "active_seconds": n_active * FRAME_MS / 1000,
        "total_seconds": len(audio) / sr,
    }


def normalize_track(in_path: Path, out_path: Path, target_db: float,
                    active_floor_db: float, peak_headroom_db: float, label: str) -> dict:
    print(f"[{label}] reading {in_path}", flush=True)
    audio, sr = sf.read(str(in_path), always_2d=False)
    in_subtype = sf.info(str(in_path)).subtype
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    audio = audio.astype(np.float32)

    stats = measure_active_median_db(audio, sr, active_floor_db)
    gain_db = target_db - stats["active_median_db"]
    gain_linear = 10.0 ** (gain_db / 20.0)
    print(f"[{label}]   active median: {stats['active_median_db']:+6.2f} dB"
          f"  → target {target_db:+.0f} dB  → applying {gain_db:+.2f} dB gain"
          f"  ({stats['active_seconds']:.0f}s active)")

    out = audio * gain_linear
    peak = float(np.max(np.abs(out)))
    peak_db = 20.0 * np.log10(max(peak, 1e-10))

    # Always a float WAV: integer PCM would clip the peaks that pass 0 dBFS, and the detector
    # needs the true signal.
    out_subtype = "FLOAT"
    if peak_db > -peak_headroom_db:
        print(f"[{label}]   note: post-gain peak {peak_db:+.2f} dBFS exceeds -{peak_headroom_db} dB headroom"
              f", kept intact in the float WAV", flush=True)
    else:
        print(f"[{label}]   post-gain peak: {peak_db:+.2f} dBFS (ok)")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_path), out, sr, subtype=out_subtype)
    print(f"[{label}]   wrote {out_path} ({out_subtype})")
    return {
        "in": str(in_path),
        "out": str(out_path),
        "sr": sr,
        "in_subtype": in_subtype,
        "out_subtype": out_subtype,
        "stats_pre": stats,
        "gain_db_applied": gain_db,
        "post_gain_peak_dbfs": peak_db,
    }


def main() -> int:
    p = argparse.ArgumentParser(
        prog="normalize-pair",
        description="Bring each mic's speech to one level (detector input for crosstalk-gate) and write a manifest of the gains.",
    )
    p.add_argument("--in-a", required=True, type=Path)
    p.add_argument("--in-b", required=True, type=Path)
    p.add_argument("--out-a", required=True, type=Path)
    p.add_argument("--out-b", required=True, type=Path)
    p.add_argument("--manifest", type=Path, default=None,
                   help="JSON manifest of gains applied (default: alongside out-a)")
    p.add_argument("--target-db", type=float, default=-20.0)
    p.add_argument("--active-floor-db", type=float, default=-45.0)
    p.add_argument("--peak-headroom-db", type=float, default=3.0)
    p.add_argument("--label-a", default="A")
    p.add_argument("--label-b", default="B")
    args = p.parse_args()

    a_info = normalize_track(args.in_a.expanduser(), args.out_a.expanduser(),
                             args.target_db, args.active_floor_db,
                             args.peak_headroom_db, args.label_a)
    b_info = normalize_track(args.in_b.expanduser(), args.out_b.expanduser(),
                             args.target_db, args.active_floor_db,
                             args.peak_headroom_db, args.label_b)

    manifest = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "params": {
            "target_db": args.target_db,
            "active_floor_db": args.active_floor_db,
            "peak_headroom_db": args.peak_headroom_db,
        },
        "tracks": {args.label_a: a_info, args.label_b: b_info},
    }
    manifest_path = args.manifest or (args.out_a.parent / "normalize-manifest.json")
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2))
    print(f"\nmanifest → {manifest_path}")

    da = a_info["gain_db_applied"]
    db = b_info["gain_db_applied"]
    print(f"\nsummary: {args.label_a} {da:+.2f} dB · {args.label_b} {db:+.2f} dB"
          f" (delta {abs(da-db):.2f} dB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
