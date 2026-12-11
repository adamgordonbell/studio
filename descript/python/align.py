"""align.py — forced-alignment spike: refine word boxes, then CLAMP with VAD and
flag low-confidence spans. Demonstrates that a plain CTC aligner mis-assigns
silence/unmatched audio to words, and that VAD-clamp + confidence recovers it —
the answer to "what if the transcription is slightly off".

  python/.venv/bin/python python/align.py --audio ... --words ... --out DIR \
      [--corrupt none|drop|wrong|extra]

corrupt modes simulate a transcript that disagrees with the audio:
  drop  = an "uh" he said is missing from the transcript
  wrong = a word is mis-transcribed ("has" -> "dog")
  extra = a word in the transcript he never said ("really" inserted)"""
import argparse, json, os, re, sys
import numpy as np, torch, torchaudio
import torchaudio.functional as F
import soundfile as sf
from scipy.signal import resample_poly
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle
sys.path.insert(0, os.path.dirname(__file__))
from label import vad_probs, frame_rms, load_mono, HZ

SR16 = 16000
norm = lambda w: re.sub(r"[^a-z]", "", w.lower())


def corrupt(words, mode):
    ws = [dict(w) for w in words]
    if mode == "drop":   return [w for w in ws if norm(w["w"]) != "uh"]
    if mode == "wrong":
        for w in ws:
            if norm(w["w"]) == "has": w["w"] = "dog"
        return ws
    if mode == "extra":
        out = ws[:2] + [{"w": "really", "t": ws[1]["e"], "e": ws[2]["t"]}] + ws[2:]
        return out
    return ws


def unflat(spans, lens):
    out, i = [], 0
    for L in lens:
        out.append(spans[i:i + L]); i += L
    return out


def setup_aligner(name):
    """name='mms' (multilingual, char) | 'en' (WAV2VEC2_ASR_BASE_960H, English)."""
    if name == "en":
        b = torchaudio.pipelines.WAV2VEC2_ASR_BASE_960H
        labels = b.get_labels()
        return b.get_model(), {c: i for i, c in enumerate(labels)}, (lambda w: re.sub(r"[^A-Z]", "", w.upper())), True
    b = torchaudio.pipelines.MMS_FA
    return b.get_model(with_star=False), b.get_dict(star=None), (lambda w: re.sub(r"[^a-z]", "", w.lower())), False


def align(model, DICT, normfn, logsm, wav, words):
    nrm = [normfn(w) for w in words]
    toks = [DICT[c] for w in nrm for c in w]
    with torch.inference_mode():
        emission, _ = model(wav)
    if logsm:                      # ASR model emits logits; FA wants log-probs
        emission = torch.log_softmax(emission, dim=-1)
    targets = torch.tensor([toks], dtype=torch.int32)
    aln, sc = F.forced_align(emission, targets, blank=0)
    spans = unflat(F.merge_tokens(aln[0], sc[0].exp()), [len(w) for w in nrm])
    ratio = wav.size(1) / emission.size(1) / SR16
    res = []
    for w, sp in zip(words, spans):
        if not sp:  # word had no alignable chars (e.g. a number "100") → zero-width placeholder
            t = res[-1]["e"] if res else 0.0
            res.append({"w": w, "t": t, "e": t, "conf": 0.0})
            continue
        res.append({"w": w, "t": float(sp[0].start * ratio), "e": float(sp[-1].end * ratio),
                    "conf": float(np.mean([s.score for s in sp]))})
    return res


def vad_clamp(aligned, vad, hz=HZ, thr=0.5):
    """clamp each aligned span to the speech frames inside it; flag if a span
    has little/no speech (the silence-smear case) or low alignment confidence."""
    sp = vad >= thr
    out = []
    for a in aligned:
        f0, f1 = int(round(a["t"] * hz)), int(round(a["e"] * hz))
        f1 = max(f1, f0 + 1)
        seg = sp[f0:f1]
        idx = np.where(seg)[0]
        speech_frac = float(np.mean(seg)) if len(seg) else 0.0
        if len(idx):
            ct0, ct1 = (f0 + idx[0]) / hz, (f0 + idx[-1] + 1) / hz
        else:
            ct0, ct1 = a["t"], a["e"]
        flag = []
        if speech_frac < 0.5: flag.append("smeared")     # span is mostly silence
        if a["conf"] < 0.5:   flag.append("lowconf")
        out.append({**a, "ct": ct0, "ce": ct1, "speech_frac": round(speech_frac, 2), "flag": flag})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--words", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--corrupt", default="none")
    ap.add_argument("--model", default="mms", choices=["mms", "en"])
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)

    x, sr = load_mono(args.audio)
    raw = json.load(open(args.words))["words"]
    used = corrupt(raw, args.corrupt)
    words = [w["w"] for w in used]

    model, DICT, normfn, logsm = setup_aligner(args.model)
    x16 = resample_poly(x, SR16, sr).astype("float32")
    wav = torch.from_numpy(x16).unsqueeze(0)

    aligned = align(model, DICT, normfn, logsm, wav, words)
    rms = frame_rms(x, sr)
    vad, _, _ = vad_probs(x, sr, len(rms))
    clamped = vad_clamp(aligned, vad)

    tag = f"{args.model}-{args.corrupt}"
    print(f"\n=== model={args.model} corrupt={args.corrupt} ===")
    print(f"  {'word':8} {'aln_t':>6} {'aln_e':>6} {'conf':>5} | {'clamp_t':>7} {'clamp_e':>7} {'sp%':>4}  flags")
    for c in clamped:
        print(f"  {c['w']:8} {c['t']:6.3f} {c['e']:6.3f} {c['conf']:5.2f} | {c['ct']:7.3f} {c['ce']:7.3f} {c['speech_frac']:4.2f}  {','.join(c['flag'])}")
    json.dump({"corrupt": args.corrupt, "words": clamped}, open(os.path.join(args.out, f"align-{tag}.json"), "w"), indent=2)

    # plot: waveform + raw boxes (grey) vs aligned (red) vs vad-clamped (green) + vad curve
    t = np.arange(len(rms)) / HZ
    tw = np.arange(len(x)) / sr
    fig, ax = plt.subplots(2, 1, figsize=(14, 6), sharex=True, gridspec_kw={"height_ratios": [3, 1]})
    ax[0].plot(tw, x, lw=0.4, color="#aaa")
    rawmap = {norm(w["w"]): w for w in raw}
    for c in clamped:
        n = norm(c["w"])
        if n in rawmap:  # raw box (grey)
            r = rawmap[n]
            ax[0].add_patch(Rectangle((r["t"], 0.55), r["e"] - r["t"], 0.4, color="#777", alpha=0.5))
        ax[0].add_patch(Rectangle((c["t"], 0.05), c["e"] - c["t"], 0.4, color="#d04ec0", alpha=0.35))  # aligned
        col = "#e0913b" if c["flag"] else "#3bd07f"
        ax[0].add_patch(Rectangle((c["ct"], -0.45), c["ce"] - c["ct"], 0.4, color=col, alpha=0.55))   # clamped
        ax[0].text((c["ct"] + c["ce"]) / 2, -0.7, c["w"] + ("!" if c["flag"] else ""), ha="center", fontsize=8)
    ax[0].set_ylim(-0.85, 1.0); ax[0].set_yticks([0.75, 0.25, -0.25], ["raw", "aligned", "clamp"])
    ax[0].set_title(f"{os.path.basename(args.audio)}  model={args.model}  (grey=transcript  pink=aligned  green=VAD-clamped  orange=flagged)")
    ax[1].plot(t, vad, color="#3bd07f"); ax[1].axhline(0.5, ls=":", color="#888"); ax[1].set_ylabel("vad"); ax[1].set_ylim(-.05, 1.05)
    ax[1].set_xlabel("seconds")
    fig.tight_layout(); fig.savefig(os.path.join(args.out, f"align-{tag}.png"), dpi=110)


if __name__ == "__main__":
    main()
