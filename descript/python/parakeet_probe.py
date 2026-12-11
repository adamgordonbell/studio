"""parakeet_probe.py — word timestamps from Parakeet TDT v3 (local, Apple Silicon).

Probe for the ASR-alternatives question: does a second
ASR hear/time words the tiler+Descript miss? On one episode's diagnostic clips it
heard both clipped soft 'like's (~300ms/~80ms earlier than Descript's marks),
emitted nothing for Descript's hallucinated 10ms 'to', and gave per-word times
across '3.644'. Times are 80ms-quantized (TDT frames) — treat as word prior +
coarse anchor; energy refine_edges keeps precision.

NOT wired into the shared venv: parakeet-mlx conflicts with its pins (needs
numba>=0.59 or uv resolves py<3.10-only numba 0.53). Run from a separate venv:

  uv venv /tmp/pk-venv -p 3.12
  VIRTUAL_ENV=/tmp/pk-venv uv pip install parakeet-mlx 'numba>=0.59'
  /tmp/pk-venv/bin/python python/parakeet_probe.py clip.wav [...]

Next step: add a 'parakeet' text-matched column to
eval_bounds.py and score EDGE cal_MAD/gross vs the other tools on golden.
"""
import json, os, sys, time
from parakeet_mlx import from_pretrained


def words_of(model, clip):
    result = model.transcribe(clip)
    toks = [(t.text, round(t.start, 3), round(t.end, 3)) for s in result.sentences for t in s.tokens]
    merged = []
    for txt, a, b in toks:  # merge subword tokens: a word starts at a leading-space token
        if merged and not txt.startswith(" "):
            w, s, _ = merged[-1]
            merged[-1] = (w + txt, s, b)
        else:
            merged.append((txt.strip(), a, b))
    return merged


def main():
    args = sys.argv[1:]
    dump = None
    if args and args[0] == "--dump":  # --dump out.json clip.wav [...] → {stem: [{w,start,end}]}
        dump, args = args[1], args[2:]
    model = from_pretrained("mlx-community/parakeet-tdt-0.6b-v3")
    out = {}
    for clip in args:
        t0 = time.time()
        merged = words_of(model, clip)
        stem = os.path.basename(clip).rsplit(".", 1)[0]
        out[stem] = [{"w": w, "start": a, "end": b} for w, a, b in merged]
        if dump:
            print(f"== {stem}  ({time.time() - t0:.1f}s, {len(merged)} words)")
        else:
            print(f"== {clip}  ({time.time() - t0:.1f}s)")
            for w, a, b in merged:
                print(f"   {w!r:16s} {a:7.3f}-{b:7.3f}")
    if dump:
        json.dump(out, open(dump, "w"), indent=1)
        print(f"wrote {dump} ({len(out)} clips)")


if __name__ == "__main__":
    main()
