#!/usr/bin/env python3
"""label_ui.py — tiny web UI to hand-label GOLDEN word boundaries.

Serves a WaveSurfer labeler over an eval set of short clips (your own: --dir or
$SNAP_EVAL_DIR, see python/README.md). You drag each word onto the audio
(start/end handles), mark silence spans, skip the undetermined ones, and save.
Golden truth lands in <dir>/golden/<clip>.json and becomes the eval target for
the alignment/VAD experiments.

  python/.venv/bin/python python/label_ui.py --dir DIR [--port 8799] [--source NAME=track.wav ...]
  open http://localhost:8799/

Routes:
  GET  /                 -> labeler.html
  GET  /clips            -> ["clip-a.wav", ...]   (every *.wav in the eval dir)
  GET  /wav/<clip>       -> raw wav bytes
  GET  /seed/<clip>      -> {words:[{w,t,e}], golden:<existing golden|null>}
  POST /save/<clip>      -> writes golden/<clip>.json
"""
import argparse, json, os, glob, sys, urllib.parse, subprocess, wave, tempfile
import numpy as np
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import snap_eval
# The eval set — set in main() (--dir / $SNAP_EVAL_DIR).
FIX = GOLD = None
DRAFTS = None                                      # <dir>/golden/.drafts — valley-tiling drafts (draft_tiling.py)


ENV_HZ = 1000                                       # envelope frame rate (1ms steps)


def env_peaks(clip, hz=ENV_HZ):
    """dB-compressed RMS envelope of a clip as wavesurfer `peaks` (0..1, hz frames/s).
    Quiet gaps sit near 0, loud words near 1, so the VALLEYS the edges should snap to
    are visible — the linear waveform hides them. Floor-relative (per-clip), matching
    draft_tiling.py. Pure numpy (no torch) so the labeler stays light. 1kHz frames
    with a 3ms moving average: fine enough to see plosive onsets at high zoom
    without per-millisecond RMS jitter."""
    fp = os.path.join(FIX, clip)
    with wave.open(fp) as w:
        sr, n = w.getframerate(), w.getnframes()
        x = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float32) / 32768.0
        if w.getnchannels() > 1:
            x = x.reshape(-1, w.getnchannels()).mean(1)
    hop = max(1, sr // hz)
    nf = len(x) // hop
    if nf == 0:
        return [], 0.0
    fr = x[:nf * hop].reshape(nf, hop)
    rms = np.sqrt(np.maximum((fr ** 2).mean(1), 1e-12))
    if hz >= 500:                                   # tame single-frame jitter
        rms = np.convolve(rms, np.ones(3) / 3, mode="same")
    floor = max(float(np.percentile(rms, 20)) * 1.5, 1e-4)
    db = 20.0 * np.log10(np.maximum(rms, 1e-6) / floor)
    env = np.clip(db / 60.0, 0.0, 1.0)             # floor→0, +60dB→1
    return [round(float(v), 3) for v in env], floor

# Full source tracks — used to serve WIDER audio context around a clip so you can hear the
# lead-in/out. Optional: `--source NAME=path.wav` (repeatable) or $SNAP_EVAL_SOURCES
# ("NAME=path.wav:NAME2=path2.wav"). A clip whose filename contains NAME gets its context from
# that track; with none given (or the file missing) the labeler serves the tight clip.
SRC = {}


def parse_sources(pairs):
    out = {}
    for pair in pairs:
        name, sep, path = pair.partition("=")
        if not sep or not name or not path:
            sys.exit(f"bad source {pair!r} — expected NAME=path.wav")
        out[name.lower()] = os.path.expanduser(path)
    return out


PAD_DEFAULT = 10.0                                  # seconds of context each side (lane 2)
CACHE = os.path.join(tempfile.gettempdir(), "label_ctx")


def stem(clip):
    return clip[:-4] if clip.lower().endswith(".wav") else clip


def source_wav(clip):
    for k, p in SRC.items():
        if k in clip.lower() and os.path.isfile(p):
            return p
    return None


def clip_meta(clip):
    """tight-clip duration (s) + the fixture's absolute source position (s).
    Older seeds call it windowStart; the taxonomy/disagreement batches call it
    source_offset — missing either meant the context lane sliced from 0:00 of
    the episode (wrong audio, looked like 'not loading')."""
    sp = os.path.join(FIX, stem(clip) + ".json")
    ws = 0.0
    if os.path.isfile(sp):
        j = json.load(open(sp))
        ws = j.get("windowStart") or j.get("source_offset") or 0.0
    fp = os.path.join(FIX, clip)
    with wave.open(fp) as w:
        dur = w.getnframes() / w.getframerate()
    return dur, ws


def left_pad(clip, pad):
    """seconds of real context available before the clip (clamped at file start)."""
    _, ws = clip_meta(clip)
    return min(pad, ws)


def context_clip(clip, pad):
    """ffmpeg-slice [windowStart-leftPad, dur + leftPad + pad] from the source
    track → a wide context clip. Returns path, or None if source not mounted."""
    src = source_wav(clip)
    if not src or pad <= 0:
        return None
    dur, ws = clip_meta(clip)
    left = min(pad, ws)
    start, total = ws - left, left + dur + pad
    os.makedirs(CACHE, exist_ok=True)
    out = os.path.join(CACHE, f"{stem(clip)}.pad{pad:g}.wav")
    if not os.path.isfile(out):
        subprocess.run(["ffmpeg", "-y", "-ss", f"{start:.3f}", "-t", f"{total:.3f}",
                        "-i", src, "-ac", "1", "-ar", "44100", out],
                       check=True, capture_output=True)
    return out


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_audio(self, data):
        """Serve wav bytes with HTTP Range support. Without ranges Chrome marks
        the media non-seekable (seekable=[0,0]) and every setTime snaps to 0 —
        the playhead silently never moved."""
        rng = self.headers.get("Range")
        start, end = 0, len(data) - 1
        if rng and rng.startswith("bytes="):
            a, _, b = rng[6:].partition("-")
            start = int(a) if a else max(0, len(data) - int(b))
            end = min(int(b), end) if (a and b) else end
        chunk = data[start:end + 1]
        self.send_response(206 if rng else 200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Accept-Ranges", "bytes")
        if rng:
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(data)}")
        self.send_header("Content-Length", str(len(chunk)))
        self.end_headers()
        self.wfile.write(chunk)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        path, q = u.path, urllib.parse.parse_qs(u.query)
        pad = float(q.get("pad", [PAD_DEFAULT])[0])
        if path == "/":
            return self._send(200, open(os.path.join(HERE, "labeler.html")).read(), "text/html")
        if path == "/review":
            return self._send(200, open(os.path.join(HERE, "review.html")).read(), "text/html")
        if path == "/oracle":
            return self._send(200, open(os.path.join(HERE, "oracle.html")).read(), "text/html")
        if path == "/points":
            pp = os.path.join(HERE, ".cache", "review-points.json")
            if not os.path.isfile(pp):
                return self._send(404, {"error": "run: python/.venv/bin/python python/eval_bounds.py --points python/.cache/review-points.json"})
            return self._send(200, open(pp).read(), "application/json")
        if path == "/clips":
            clips = sorted(os.path.basename(p) for p in glob.glob(os.path.join(FIX, "*.wav")))
            return self._send(200, clips)
        if path.startswith("/wav/"):                  # lane 1: the tight sample clip
            clip = urllib.parse.unquote(path[len("/wav/"):])
            fp = os.path.join(FIX, clip)
            if not (os.path.isfile(fp) and os.path.dirname(os.path.abspath(fp)) == FIX):
                return self._send(404, {"error": "no clip"})
            return self._send_audio(open(fp, "rb").read())
        if path.startswith("/wav05/"):                # 0.5x WSOLA-stretched clip (oracle probes:
            clip = urllib.parse.unquote(path[len("/wav05/"):])   # pitch-matched slow listening)
            fp = os.path.join(FIX, clip)
            if not (os.path.isfile(fp) and os.path.dirname(os.path.abspath(fp)) == FIX):
                return self._send(404, {"error": "no clip"})
            os.makedirs(CACHE, exist_ok=True)
            out = os.path.join(CACHE, f"{stem(clip)}.x05.wav")
            if not os.path.isfile(out):
                subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", fp,
                                "-af", "atempo=0.5", out], check=True, capture_output=True)
            return self._send_audio(open(out, "rb").read())
        if path.startswith("/context/"):              # lane 2: wide window from source
            clip = urllib.parse.unquote(path[len("/context/"):])
            cpath = context_clip(clip, pad)
            if not cpath:
                return self._send(404, {"error": "no source"})
            return self._send_audio(open(cpath, "rb").read())
        if path.startswith("/seed/"):
            clip = urllib.parse.unquote(path[len("/seed/"):])
            sp = os.path.join(FIX, stem(clip) + ".json")
            words = json.load(open(sp))["words"] if os.path.isfile(sp) else []
            gp = os.path.join(GOLD, stem(clip) + ".json")
            golden = json.load(open(gp)) if os.path.isfile(gp) else None
            dp = os.path.join(DRAFTS, stem(clip) + ".json")
            draft = json.load(open(dp)) if os.path.isfile(dp) else None
            # optional LLM logical-segment lane: coarse thought-groups produced by
            # segment_stats.py finalize (agent step), colocated as <stem>.segments.json
            sgp = os.path.join(FIX, stem(clip) + ".segments.json")
            segments = json.load(open(sgp)) if os.path.isfile(sgp) else None
            # alternate word/time sources (eval_bounds dump files): scribe/elfa/parakeet
            # + tilescribe (tile.py on Scribe words — the wholesale-API variant)
            alts = {}
            for name in ("scribe", "elfa", "elfa05", "parakeet", "tilescribe"):
                ap_ = os.path.join(GOLD, f".{name}-dump.json")
                if os.path.isfile(ap_):
                    alts[name] = json.load(open(ap_)).get(stem(clip))
            env, floor = env_peaks(clip)
            dur, _ = clip_meta(clip)
            avail = source_wav(clip) is not None
            return self._send(200, {"words": words, "golden": golden, "draft": draft,
                                    "segments": segments,
                                    "alts": alts,
                                    "env": env, "envHz": ENV_HZ, "floor": floor, "clipDur": dur,
                                    "contextAvailable": avail,
                                    "clipOffset": left_pad(clip, pad) if avail else 0.0})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/save/"):
            clip = urllib.parse.unquote(path[len("/save/"):])
            n = int(self.headers.get("Content-Length", 0))
            data = json.loads(self.rfile.read(n) or b"{}")
            os.makedirs(GOLD, exist_ok=True)
            gp = os.path.join(GOLD, stem(clip) + ".json")
            json.dump(data, open(gp, "w"), indent=2)
            return self._send(200, {"ok": True, "path": gp})
        return self._send(404, {"error": "not found"})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8799)
    snap_eval.add_dir_arg(ap)
    ap.add_argument("--source", action="append", default=[], metavar="NAME=WAV",
                    help="full source track for wider context on clips named *NAME* (repeatable; default: $SNAP_EVAL_SOURCES)")
    args = ap.parse_args()
    global FIX, GOLD, DRAFTS
    FIX, GOLD = snap_eval.resolve(args.dir)
    DRAFTS = os.path.join(GOLD, ".drafts")
    env_sources = [p for p in os.environ.get("SNAP_EVAL_SOURCES", "").split(os.pathsep) if p]
    SRC.update(parse_sources(args.source or env_sources))
    os.makedirs(GOLD, exist_ok=True)
    print(f"labeler: http://localhost:{args.port}/  (clips {FIX}, golden -> {GOLD})")
    HTTPServer(("127.0.0.1", args.port), H).serve_forever()


if __name__ == "__main__":
    main()
