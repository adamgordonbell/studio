"""elevenlabs_fetch.py — Scribe STT + Forced Alignment word times for golden clips.

Two eval_bounds columns from one vendor:
  scribe — Scribe v2 verbatim STT: its OWN words + times (text-matched, like groq).
           Verbatim is the default (no_verbatim=false): fillers/false starts kept.
  elfa   — ElevenLabs Forced Alignment: OUR transcript words (from the clip seed
           JSON) timed against the audio. Index-aligned word list, vendor times.

Writes golden/.scribe-dump.json and golden/.elfa-dump.json ({stem: [{w,start,end}]}),
loaded by eval_bounds.py like the parakeet dump. Needs ELEVENLABS_API_KEY
(in the environment or ~/.config/studio/.env). Uses curl — no python deps. Costs ~cents for the clip set.

Usage:
  python3 python/elevenlabs_fetch.py [--only scribe|elfa] [clip stems...]
  (default: every <eval dir>/*.wav that has a golden/*.json; the eval dir is
  --dir or $SNAP_EVAL_DIR — see python/README.md)

Standalone mode (THE chosen STT path — replaces groq/whisper, 2026-07-06):
  python3 python/elevenlabs_fetch.py --transcribe audio.wav [-o out.json]
  → {"words": [{"w","t","e"}]}, directly consumable by tile.py:
  python3 python/tile.py audio.wav out.json
  Scribe v2, verbatim (fillers/false starts kept — it hears the soft
  'like's Whisper drops). ~$0.22/hr, 5GB / no duration cap per request.
"""
import argparse, glob, json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import snap_eval
SNAP = GOLD = None                                  # the eval set — set in main() (--dir / $SNAP_EVAL_DIR)
API = "https://api.elevenlabs.io/v1"


def curl_json(url, forms):
    key = os.environ.get("ELEVENLABS_API_KEY")
    if not key:
        sys.exit("ELEVENLABS_API_KEY not set (export it, or put it in ~/.config/studio/.env)")
    cmd = ["curl", "-sS", "--fail-with-body", "-X", "POST", url, "-H", f"xi-api-key: {key}"]
    for f in forms:
        cmd += ["-F", f]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(f"curl failed: {p.stdout[:400]} {p.stderr[:200]}")
    return json.loads(p.stdout)


def scribe(wav):
    r = curl_json(f"{API}/speech-to-text", [
        f"file=@{wav}", "model_id=scribe_v2", "language_code=en",
        "tag_audio_events=false", "timestamps_granularity=word",
    ])
    return [{"w": w["text"], "start": w["start"], "end": w["end"]}
            for w in r["words"] if w.get("type") == "word"]


def forced_align(wav, text):
    r = curl_json(f"{API}/forced-alignment", [f"file=@{wav}", f"text={text}"])
    return [{"w": w["text"], "start": w["start"], "end": w["end"], "loss": w.get("loss")}
            for w in r["words"] if w["text"].strip()]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", choices=["scribe", "elfa"])
    ap.add_argument("--transcribe", metavar="WAV",
                    help="standalone: Scribe one audio file to a tile.py-ready transcript")
    ap.add_argument("-o", "--out", help="--transcribe output path (default: <wav>.transcript.json)")
    ap.add_argument("stems", nargs="*")
    snap_eval.add_dir_arg(ap)
    args = ap.parse_args()
    if args.transcribe:
        words = scribe(args.transcribe)
        dst = args.out or os.path.splitext(args.transcribe)[0] + ".transcript.json"
        json.dump({"words": [{"w": w["w"], "t": w["start"], "e": w["end"]} for w in words]},
                  open(dst, "w"), indent=1)
        print(f"wrote {dst} ({len(words)} words)")
        return
    global SNAP, GOLD
    SNAP, GOLD = snap_eval.resolve(args.dir)
    stems = args.stems or sorted(
        os.path.basename(p)[:-5] for p in glob.glob(os.path.join(GOLD, "*.json"))
        if not os.path.basename(p).startswith("."))
    jobs = [j for j in ("scribe", "elfa") if not args.only or args.only == j]
    dumps = {j: (lambda p: json.load(open(p)) if os.path.isfile(p) else {})(
        os.path.join(GOLD, f".{j}-dump.json")) for j in jobs}
    for stem in stems:
        wav = os.path.join(SNAP, stem + ".wav")
        seed = os.path.join(SNAP, stem + ".json")
        if not os.path.isfile(wav):
            print(f"-- {stem}: no wav, skipped")
            continue
        for j in jobs:
            try:
                if j == "scribe":
                    dumps[j][stem] = scribe(wav)
                else:
                    if not os.path.isfile(seed):
                        print(f"   {stem}: no seed json, elfa skipped")
                        continue
                    text = " ".join(w["w"] for w in json.load(open(seed))["words"])
                    dumps[j][stem] = forced_align(wav, text)
                print(f"== {stem} {j}: {len(dumps[j][stem])} words")
            except Exception as e:
                print(f"!! {stem} {j}: {e}")
    for j in jobs:
        out = os.path.join(GOLD, f".{j}-dump.json")
        json.dump(dumps[j], open(out, "w"), indent=1)
        print(f"wrote {out} ({len(dumps[j])} clips)")


if __name__ == "__main__":
    main()
