#!/usr/bin/env python3
"""quality-bench.py --fixture DIR [--sizes 1080,4k] [--variants raw,q65,q80,q95,x264] [--work DIR] [--fresh]

How much picture does the pipeline lose? Renders a quality-test project (--fixture, or $STUDIO_QUALITY_FIXTURE:
about 30 s of a 4K desk take with four cases: full frame, a held punch-in, a slow zoom, the head as a
picture-in-picture; the frames compared are CASES below) and compares frames with a
REFERENCE that is the same render with the lossy stages taken out:

  measured    recording -> [prep] -> Remotion (a full-quality render, which reads the recording) -> encoded output
  reference   recording -> [the same grade, near-lossless] -> near-lossless copy at source size -> Remotion -> PNG

Same script, same face boxes, same renderer, so zooms and layouts line up exactly and every difference is a
lossy stage. What the reference cannot see is anything the renderer does to both (a level or colour shift, how
it scales): for that the full-frame case is also compared with the recording scaled once by ffmpeg ("direct").

Variants (the head recording as it reaches Studio):
  raw     the recording itself, no prep
  qNN     prep (grade + whiten, scripts/grade-whiten.py) with hevc_videotoolbox at -q NN (65 is the default)
  x264    prep with --x264 (libx264 crf 16)

Per case, the mean over three frames of:
  detail   fine detail kept: energy above ~3 px in the measured frame as a share of the reference's
  psnr     dB against the reference (above ~40 is hard to see)
  level    mean brightness difference, 8-bit levels
Run in the studio venv: .venv/bin/python scripts/quality-bench.py   (about 5 min per variant at 1080, more at 4k)
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import cv2
import numpy as np

STUDIO = Path(__file__).resolve().parent.parent
# the quality-test project: quality-test.md, studio.yaml, media/{head,main}.mp4 and their words/faces sidecars.
# Studio ships none (the footage it was tuned on is not public); main() sets this from --fixture.
FIX = Path(os.environ.get("STUDIO_QUALITY_FIXTURE", "")).expanduser()
SCRIPT = "quality-test"
# case -> the three frames compared (30 fps), and the part of the frame that is the recording (x0, y0, x1, y1)
CASES = {
    "full frame": ((150, 165, 180), None),
    "punch-in": ((405, 414, 423), None),
    "slow zoom": ((495, 510, 525), None),
    "pip": ((705, 720, 735), (0.757, 0.762, 0.978, 0.943)),
}
# a real take's prep (its head.mp4.keeps.json), so the grade is a real one
GRADE = ("lutrgb=r=clip((val*1.0029-9.25)*1.0253+6\\,0\\,255):g=clip((val*1.0605-9.25)*1.0253+6\\,0\\,255)"
         ":b=clip((val*0.9435-9.25)*1.0253+6\\,0\\,255)")
PREP = ["--strength", "0.6", "--lift", "12.0", "--detect-width", "960", "--grade-filter", GRADE]


def run(cmd, cwd=None, env=None, quiet=True):
    t = time.time()
    r = subprocess.run([str(c) for c in cmd], cwd=cwd, env={**os.environ, **(env or {})},
                       stdout=subprocess.PIPE if quiet else None, stderr=subprocess.STDOUT if quiet else None, text=True)
    if r.returncode:
        sys.exit(f"failed: {' '.join(str(c) for c in cmd)}\n{(r.stdout or '')[-3000:]}")
    return time.time() - t


def prep(variant: str, work: Path) -> tuple[Path, float]:
    """The head recording for a variant, and the seconds its prep took."""
    raw = FIX / "media/head.mp4"
    if variant in ("raw", "ref-raw"):
        return raw, 0.0
    out = work / "src" / f"{variant}.mp4"
    stamp = out.with_suffix(".seconds")
    if out.exists() and stamp.exists():
        return out, float(stamp.read_text())
    out.parent.mkdir(parents=True, exist_ok=True)
    enc = (["--x264", "--crf", "4"] if variant == "ref-graded" else ["--x264"] if variant == "x264"
           else ["--q", variant[1:]])
    secs = run([sys.executable, STUDIO / "scripts/grade-whiten.py", raw, out, *PREP, *enc])
    stamp.write_text(f"{secs:.1f}")
    return out, secs


def studio(project: Path, size: str, *args) -> float:
    # STUDIO_DEV: measure this checkout, whatever commit the fixture's studio.yaml pins
    env = {"STUDIO_SCRIPT": SCRIPT, "STUDIO_DESCRIPT_SYNC": "0", "STUDIO_DEV": "1"}
    if size == "4k":
        env["STUDIO_OUTPUT"] = "4k"
    return run([STUDIO / "bin/studio", *args], cwd=project, env=env)


def project(name: str, head: Path, size: str, work: Path) -> tuple[Path, float]:
    """A copy of the fixture around `head`, compiled with the fixture's own words and face boxes."""
    p = work / f"{name}-{size}"
    done = p / "out/timeline.json"
    if done.exists():
        return p, 0.0
    shutil.rmtree(p, ignore_errors=True)
    (p / "media").mkdir(parents=True)
    (p / "out").mkdir()
    shutil.copy(FIX / "studio.yaml", p)
    shutil.copy(FIX / f"{SCRIPT}.md", p)
    # copies (APFS clones: instant, no space), not links: Remotion serves the public dir's files and answers 404 for
    # one that is itself a symlink, and the full render reads the recordings
    for src, name in ((head, "head.mp4"), (FIX / "media/main.mp4", "main.mp4")):
        run(["cp", "-c", src.resolve(), p / "media" / name])
    words = json.loads((FIX / "media/head.words.json").read_text())["data"]
    (p / "out/source-transcript.json").write_text(json.dumps(words, indent=2))
    secs = studio(p, size, "compile", SCRIPT)
    # the fixture's face boxes, whatever this variant's picture would have detected: crops and zooms follow them,
    # and a box that moved a pixel would read as a quality difference
    for v in ("head", "main"):
        boxes = json.loads((FIX / f"media/{v}.faces.json").read_text())["data"]
        (p / f"out/face-bounds-{v}.json").write_text(json.dumps(boxes))
    studio(p, size, "compile", SCRIPT)
    return p, secs


def head_proxy_bytes(p: Path) -> int:
    """The head's proxy, which the stills, clips and --fast renders read (none if the full render was all that ran)."""
    manifest = p / "out/proxies/manifest.json"
    entry = json.loads(manifest.read_text()).get("media/head.mp4") if manifest.exists() else None
    proxy = p / "out/proxies" / entry["proxy"] if entry else None
    return proxy.stat().st_size if proxy and proxy.exists() else 0


def luma(png: Path) -> np.ndarray:
    return cv2.cvtColor(cv2.imread(str(png)), cv2.COLOR_BGR2GRAY).astype(np.float32)


def reference(name: str, head: Path, size: str, work: Path) -> dict[int, Path]:
    p, _ = project(name, head, size, work)
    lossless = p / "media/head-lossless.mp4"
    if not lossless.exists():  # the recording, as a near-lossless copy at source size with every frame at its time
        run(["ffmpeg", "-v", "error", "-y", "-i", head, "-fps_mode", "passthrough", "-c:v", "libx264", "-preset",
             "veryfast", "-crf", "4", "-g", "6", "-c:a", "copy", "-f", "mp4", str(lossless) + ".tmp"])
        os.replace(str(lossless) + ".tmp", lossless)
    # the composition with the recording swapped for that copy, as a proxy is swapped in (commands/pipeline.ts)
    props = p / "out/composition.reference.json"
    props.write_text((p / "out/composition.json").read_text().replace('"media/head.mp4"', '"media/head-lossless.mp4"'))
    out = {f: p / f"out/screenshots/frame-{f}.png" for frames, _ in CASES.values() for f in frames}
    missing = [f for f, png in out.items() if not png.exists()]
    if missing:  # one Remotion start for all of them, at the output's size (`motion still` is always 1080)
        run([STUDIO / "node_modules/.bin/tsx", STUDIO / "scripts/quality-stills.ts", p, props,
             "2" if size == "4k" else "1", *missing], cwd=STUDIO, env={"STUDIO_SCRIPT": SCRIPT})
    return out


def measured(name: str, head: Path, size: str, work: Path) -> tuple[dict[int, Path], float, float, int]:
    p, compile_s = project(name, head, size, work)
    out, render_s = {}, 0.0
    # the whole fixture, rendered as a delivery is: the full-quality render reads the recordings
    output = p / "out/output.mp4"
    if not output.exists():
        render_s = studio(p, size, "render", SCRIPT)
    for frames, _ in CASES.values():
        for f in frames:
            png = p / f"out/screenshots/render-f{f}.png"
            if not png.exists():
                png.parent.mkdir(parents=True, exist_ok=True)
                run(["ffmpeg", "-v", "error", "-y", "-i", output, "-vf", f"select=eq(n\\,{f})", "-frames:v", "1", png])
            out[f] = png
    return out, compile_s, render_s, head_proxy_bytes(p)


def compare(a: np.ndarray, b: np.ndarray, box) -> tuple[float, float, float]:
    """(detail kept %, psnr dB, level shift) of a against b."""
    if box:
        h, w = a.shape
        sl = (slice(int(box[1] * h), int(box[3] * h)), slice(int(box[0] * w), int(box[2] * w)))
        a, b = a[sl], b[sl]
    fine = lambda z: float((z - cv2.GaussianBlur(z, (0, 0), 1.5)).var())
    psnr = 10 * np.log10(65025 / max(float(np.mean((a - b) ** 2)), 1e-9))
    return 100 * fine(a) / fine(b), psnr, float(a.mean() - b.mean())


def direct(frame: int, size: str, work: Path) -> np.ndarray:
    """The recording's own frame, scaled once: the full-frame case with no Studio in it."""
    h = 2160 if size == "4k" else 1080
    png = work / f"direct-{size}-{frame}.png"
    if not png.exists():
        run(["ffmpeg", "-v", "error", "-y", "-ss", f"{frame / 30:.4f}", "-i", FIX / "media/head.mp4", "-frames:v", "1",
             "-vf", f"scale=-2:{h}:flags=lanczos", png])
    return luma(png)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sizes", default="1080")
    ap.add_argument("--variants", default="raw,q65,x264")
    cache = Path(os.environ.get("STUDIO_CACHE") or Path.home() / ".studio-cache")
    ap.add_argument("--work", default=str(cache / "quality-bench"))
    ap.add_argument("--fresh", action="store_true", help="discard earlier runs' renders")
    ap.add_argument("--json", help="also write the numbers here")
    ap.add_argument("--fixture", help="the quality-test project folder (default: $STUDIO_QUALITY_FIXTURE)")
    args = ap.parse_args()
    global FIX
    if args.fixture:
        FIX = Path(args.fixture).expanduser()
    if not (FIX / f"{SCRIPT}.md").is_file():
        sys.exit(f"quality-bench: no {SCRIPT}.md in '{FIX}': pass --fixture <project> or set STUDIO_QUALITY_FIXTURE")
    work = Path(args.work)
    if args.fresh:
        shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)
    rows = []
    for size in args.sizes.split(","):
        refs = {}
        for variant in args.variants.split(","):
            kind = "ref-raw" if variant == "raw" else "ref-graded"
            if kind not in refs:
                refs[kind] = reference(kind, prep(kind, work)[0], size, work)
            head, prep_s = prep(variant, work)
            got, compile_s, render_s, proxy_bytes = measured(variant, head, size, work)
            row = {"size": size, "variant": variant, "prepSeconds": round(prep_s, 1), "headMB": round(head.stat().st_size / 1e6, 1),
                   "compileSeconds": round(compile_s, 1), "renderSeconds": round(render_s, 1),
                   "proxyMB": round(proxy_bytes / 1e6, 1), "cases": {}}
            for case, (frames, box) in CASES.items():
                m = np.mean([compare(luma(got[f]), luma(refs[kind][f]), box) for f in frames], axis=0)
                row["cases"][case] = {"detail": round(float(m[0]), 1), "psnr": round(float(m[1]), 2), "level": round(float(m[2]), 2)}
            if variant == "raw":  # the renderer itself, against the recording scaled once
                frames = CASES["full frame"][0]
                for label, src in (("reference", refs[kind]), ("measured", got)):
                    m = np.mean([compare(luma(src[f]), direct(f, size, work), None) for f in frames], axis=0)
                    row[f"direct:{label}"] = {"detail": round(float(m[0]), 1), "psnr": round(float(m[1]), 2), "level": round(float(m[2]), 2)}
            rows.append(row)
            print(f"\n{size}  {variant:6s} head {row['headMB']:.0f} MB, prep {prep_s:.0f} s, proxy {row['proxyMB']:.0f} MB "
                  f"(compile {compile_s:.0f} s), render {render_s:.0f} s")
            for case, m in row["cases"].items():
                print(f"    {case:11s} detail {m['detail']:5.1f}%   psnr {m['psnr']:5.2f} dB   level {m['level']:+.2f}")
            for label in ("reference", "measured"):
                if f"direct:{label}" in row:
                    m = row[f"direct:{label}"]
                    print(f"    full frame, {label} vs the recording scaled once: detail {m['detail']:.1f}%  psnr {m['psnr']:.2f} dB  level {m['level']:+.2f}")
    if args.json:
        Path(args.json).write_text(json.dumps(rows, indent=2) + "\n")


if __name__ == "__main__":
    main()
