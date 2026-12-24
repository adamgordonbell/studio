#!/usr/bin/env python3
"""Compare a candidate render with a reference, frame by frame. renderer/tools/native-parity.ts calls it on two folders of frames.

  ./compare.py <reference> <candidate> [--out DIR] [--ref-start N] [--cand-start N] [--frames N]
               [--worst 10] [--sheets 3] [--gain 8] [--yuv]

<reference> and <candidate> are each a video file (mp4, mov, webm, …) or a folder of frames (PNG/JPEG, compared in
sorted name order, e.g. Remotion's --sequence output). Needs only ffmpeg and python3 (no packages).

It reports, per frame, SSIM and PSNR from ffmpeg's `ssim` and `psnr` filters, on RGB (both sides are converted to
gbrp with the matrix and range their own tags name, so a mismatched tag shows up as a colour error, which is the
point). --yuv compares in yuv420p instead (what an encoder sees; chroma differences count for less).

Writes into --out (default compare-out/<candidate name>/):
  frames.csv     frame, ssim (All), ssim R/G/B, psnr_avg (dB), mse_avg
  summary.json   mean / min / 5th percentile, the worst frames
  worst-<k>-f<frame>.png  for the worst --sheets frames by SSIM: reference | candidate | |difference| × --gain

--ref-start / --cand-start skip frames at the head of either side (compare a slice against a longer render);
--frames limits how many are compared. Frame numbers in the report count from the first compared frame.
Exit status 0 always; read the numbers.
"""
import argparse
import csv
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

IMG = {".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp"}


def input_args(p: Path, fps: float) -> list[str]:
    """ffmpeg input arguments for a video file or a folder of frames."""
    if p.is_dir():
        files = sorted(f for f in p.iterdir() if f.suffix.lower() in IMG)
        if not files:
            sys.exit(f"no frames in {p}")
        lst = Path(tempfile.mkstemp(suffix=".txt")[1])
        lst.write_text("".join(f"file '{f.resolve()}'\nduration {1 / fps}\n" for f in files))
        return ["-f", "concat", "-safe", "0", "-r", str(fps), "-i", str(lst)]
    if not p.exists():
        sys.exit(f"missing {p}")
    return ["-i", str(p)]


def probe(p: Path) -> dict:
    target = p
    if p.is_dir():
        target = sorted(f for f in p.iterdir() if f.suffix.lower() in IMG)[0]
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,pix_fmt,color_range,color_space,color_transfer,color_primaries,codec_name,r_frame_rate",
         "-of", "json", str(target)], capture_output=True, text=True).stdout
    return json.loads(out)["streams"][0]


def chain(label_in: str, label_out: str, start: int, frames: int | None, size: tuple[int, int] | None, fmt: str) -> str:
    f = []
    if start or frames:
        end = f":end_frame={start + frames}" if frames else ""
        f.append(f"trim=start_frame={start}{end}")
    f.append("setpts=N/TB")  # frame index as time: pair frames by count, whatever their timestamps
    if size:
        f.append(f"scale={size[0]}:{size[1]}:flags=bicubic")
    f.append(f"format={fmt}")
    return f"[{label_in}]{','.join(f)}[{label_out}]"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("reference", type=Path)
    ap.add_argument("candidate", type=Path)
    ap.add_argument("--out", type=Path)
    ap.add_argument("--ref-start", type=int, default=0)
    ap.add_argument("--cand-start", type=int, default=0)
    ap.add_argument("--frames", type=int)
    ap.add_argument("--fps", type=float, default=30)
    ap.add_argument("--worst", type=int, default=10)
    ap.add_argument("--sheets", type=int, default=3)
    ap.add_argument("--gain", type=float, default=8)
    ap.add_argument("--yuv", action="store_true")
    a = ap.parse_args()

    out = a.out or Path("compare-out") / a.candidate.name
    out.mkdir(parents=True, exist_ok=True)
    rp, cp = probe(a.reference), probe(a.candidate)
    size = (rp["width"], rp["height"])
    resized = (cp["width"], cp["height"]) != size
    fmt = "yuv420p" if a.yuv else "gbrp"
    ssim_log, psnr_log = out / "ssim.log", out / "psnr.log"
    graph = ";".join([
        chain("0:v", "r", a.ref_start, a.frames, None, fmt),
        chain("1:v", "c", a.cand_start, a.frames, size if resized else None, fmt),
        "[r]split[r1][r2]",
        f"[c][r1]ssim=stats_file={ssim_log}[s]", f"[s][r2]psnr=stats_file={psnr_log}[o]",
    ])
    cmd = ["ffmpeg", "-hide_banner", "-v", "error", "-nostdin", *input_args(a.reference, a.fps),
           *input_args(a.candidate, a.fps), "-filter_complex", graph, "-map", "[o]", "-f", "null", "-"]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"ffmpeg failed:\n{r.stderr[-2000:]}")

    rows = {}
    for line in ssim_log.read_text().splitlines():
        m = re.match(r"n:(\d+) (.*)", line)
        if not m:
            continue
        kv = dict(x.split(":") for x in m.group(2).split() if ":" in x)
        parts = [float(v) for k, v in kv.items() if k != "All"]
        rows[int(m.group(1)) - 1] = {"ssim": float(kv["All"]), "ssim_parts": parts}
    for line in psnr_log.read_text().splitlines():
        m = re.match(r"n:(\d+) (.*)", line)
        if not m:
            continue
        kv = dict(x.split(":") for x in m.group(2).split() if ":" in x)
        n = int(m.group(1)) - 1
        if n in rows:
            rows[n]["psnr"] = float("inf") if kv["psnr_avg"] == "inf" else float(kv["psnr_avg"])
            rows[n]["mse"] = float(kv["mse_avg"])
    frames = sorted(rows)
    if not frames:
        sys.exit("no frames compared")
    names = "YUV" if a.yuv else "GBR"  # gbrp's plane order; ffmpeg labels them R G B in that order regardless
    with open(out / "frames.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["frame", "ssim", *[f"ssim_{c}" for c in names], "psnr_db", "mse"])
        for n in frames:
            x = rows[n]
            w.writerow([n, f"{x['ssim']:.6f}", *[f"{v:.6f}" for v in x["ssim_parts"][:3]], f"{x.get('psnr', 0):.3f}", f"{x.get('mse', 0):.4f}"])

    ss = sorted(rows[n]["ssim"] for n in frames)
    ps = sorted(min(rows[n].get("psnr", 0), 100) for n in frames)
    pct = lambda v, q: v[min(len(v) - 1, int(len(v) * q))]
    worst = sorted(frames, key=lambda n: rows[n]["ssim"])[: a.worst]
    summary = {
        "reference": str(a.reference), "candidate": str(a.candidate), "frames": len(frames),
        "space": "yuv420p" if a.yuv else "rgb",
        "referenceStream": rp, "candidateStream": cp, "candidateResized": resized,
        "ssim": {"mean": round(sum(ss) / len(ss), 6), "min": ss[0], "p05": pct(ss, 0.05), "median": pct(ss, 0.5)},
        "psnrDb": {"mean": round(sum(ps) / len(ps), 3), "min": ps[0], "p05": pct(ps, 0.05), "median": pct(ps, 0.5)},
        "worst": [{"frame": n, "ssim": rows[n]["ssim"], "psnrDb": rows[n].get("psnr")} for n in worst],
        "sheets": [],
    }

    # side by side for the worst few: reference | candidate | difference × gain
    for k, n in enumerate(worst[: a.sheets]):
        sheet = out / f"worst-{k + 1}-f{n:05d}.png"
        g = ";".join([
            chain("0:v", "r", a.ref_start + n, 1, None, "gbrp"),
            chain("1:v", "c", a.cand_start + n, 1, size if resized else None, "gbrp"),
            "[r]split[r1][r2]", "[c]split[c1][c2]",
            f"[r1][c1]blend=all_mode=difference,lutrgb=r='clip(val*{a.gain},0,255)':g='clip(val*{a.gain},0,255)':b='clip(val*{a.gain},0,255)'[d]",
            "[r2][c2][d]hstack=inputs=3,scale=iw/2:-1:flags=bicubic[o]",
        ])
        rr = subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-nostdin", "-y", *input_args(a.reference, a.fps),
                             *input_args(a.candidate, a.fps), "-filter_complex", g, "-map", "[o]", "-frames:v", "1",
                             "-update", "1", str(sheet)], capture_output=True, text=True)
        if rr.returncode == 0:
            summary["sheets"].append(str(sheet))
        else:
            print(f"sheet for frame {n} failed: {rr.stderr[-300:]}", file=sys.stderr)
    (out / "summary.json").write_text(json.dumps(summary, indent=2))

    print(f"{len(frames)} frames, {summary['space']}" + ("  (candidate resized to the reference's size)" if resized else ""))
    print(f"SSIM  mean {summary['ssim']['mean']:.5f}  median {summary['ssim']['median']:.5f}  p05 {summary['ssim']['p05']:.5f}  min {summary['ssim']['min']:.5f}")
    print(f"PSNR  mean {summary['psnrDb']['mean']:.2f} dB  median {summary['psnrDb']['median']:.2f}  p05 {summary['psnrDb']['p05']:.2f}  min {summary['psnrDb']['min']:.2f}")
    print(f"worst {len(worst)} frames by SSIM:")
    for w_ in summary["worst"]:
        print(f"  frame {w_['frame']:5d}  ssim {w_['ssim']:.5f}  psnr {w_['psnrDb']:.2f} dB")
    for s in summary["sheets"]:
        print(f"sheet {s}")
    print(f"per-frame: {out / 'frames.csv'}")


if __name__ == "__main__":
    main()
