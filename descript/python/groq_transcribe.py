"""groq_transcribe.py — transcribe a clip via the Groq Whisper API and return
WORD-level timestamps. Mirrors src/compiler/init.ts (whisper-large-v3-turbo,
verbose_json, timestamp_granularities=word, language=en, temperature=0, mono 16k
32kbps mp3), so this matches what the studio pipeline actually ships. Adds a model
arg so we can compare turbo (shipped) vs large-v3 (most accurate), and a local
per-(clip,model) cache so re-runs are free.

  from groq_transcribe import transcribe
  words = transcribe("/path/clip.wav", model="whisper-large-v3")
  # -> [{"word": "no", "start": 0.58, "end": 0.71}, ...]   (clip-relative seconds)
"""
import os, json, hashlib, subprocess, tempfile, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, ".cache", "groq")
ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions"


def _mp3(wav):
    """mono 16k 32kbps mp3 — same as init.ts (smaller upload, Groq re-decodes anyway)."""
    out = os.path.join(tempfile.gettempdir(), "groq_" + hashlib.md5(wav.encode()).hexdigest()[:10] + ".mp3")
    subprocess.run(["ffmpeg", "-y", "-i", wav, "-ar", "16000", "-ac", "1", "-b:a", "32k", out],
                   check=True, capture_output=True)
    return out


def _multipart(fields, filepath, fname="audio.mp3"):
    """build a multipart/form-data body (stdlib only)."""
    boundary = "----groqform" + hashlib.md5(filepath.encode()).hexdigest()[:12]
    ctype_file = "audio/wav" if fname.endswith(".wav") else "audio/mpeg"
    nl = b"\r\n"
    body = b""
    for k, v in fields.items():
        body += b"--" + boundary.encode() + nl
        body += f'Content-Disposition: form-data; name="{k}"'.encode() + nl + nl
        body += str(v).encode() + nl
    body += b"--" + boundary.encode() + nl
    body += f'Content-Disposition: form-data; name="file"; filename="{fname}"'.encode() + nl
    body += f"Content-Type: {ctype_file}".encode() + nl + nl
    body += open(filepath, "rb").read() + nl
    body += b"--" + boundary.encode() + b"--" + nl
    return body, f"multipart/form-data; boundary={boundary}"


def transcribe(wav, model="whisper-large-v3-turbo", use_cache=True, fmt="mp3"):
    stem = os.path.splitext(os.path.basename(wav))[0]
    suffix = f"{model}" if fmt == "mp3" else f"{model}.{fmt}"
    cp = os.path.join(CACHE, f"{stem}.{suffix}.json")
    if use_cache and os.path.isfile(cp):
        return json.load(open(cp))["words"]
    key = os.environ.get("GROQ_API_KEY")
    if not key:
        raise RuntimeError("GROQ_API_KEY not set")
    upload, fname = (_mp3(wav), "audio.mp3") if fmt == "mp3" else (wav, "audio.wav")
    body, ctype = _multipart({"model": model, "response_format": "verbose_json",
                              "timestamp_granularities[]": "word", "language": "en",
                              "temperature": "0"}, upload, fname)
    req = urllib.request.Request(ENDPOINT, data=body,
                                 headers={"Authorization": f"Bearer {key}", "Content-Type": ctype,
                                          # default urllib UA gets Cloudflare-1010-banned; any normal UA passes
                                          "User-Agent": "studio-eval/1.0"})
    try:
        resp = json.load(urllib.request.urlopen(req))
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Groq {e.code}: {e.read().decode()[:300]}")
    words = [{"word": w["word"], "start": w["start"], "end": w["end"]} for w in resp.get("words", [])]
    os.makedirs(CACHE, exist_ok=True)
    json.dump({"model": model, "text": resp.get("text", ""), "words": words}, open(cp, "w"), indent=2)
    return words


if __name__ == "__main__":
    import sys
    FIX = os.path.join(os.path.dirname(HERE), "test", "fixtures", "snap")
    clips = sys.argv[1:] or ["don-uh-free", "don-oh-okay-subsume", "don-clean-6"]
    for clip in clips:
        descript = " ".join(w["w"] for w in json.load(open(f"{FIX}/{clip}.json"))["words"])
        print(f"\n== {clip}\n  descript : {descript}")
        for model in ["whisper-large-v3-turbo", "whisper-large-v3"]:
            try:
                ws = transcribe(f"{FIX}/{clip}.wav", model=model)
                txt = " ".join(w["word"] for w in ws)
                stamps = ", ".join(f"{w['word']}[{w['start']:.2f}-{w['end']:.2f}]" for w in ws)
                print(f"  {model:24}: {txt}\n  {'':24}  {stamps}")
            except Exception as e:
                print(f"  {model:24}: ERROR {e}")
