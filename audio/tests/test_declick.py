import numpy as np
import pytest
import soundfile as sf
from conftest import CLICK_TIMES
from scipy.signal import butter, filtfilt

import declick


def run(x, sr, **over):
    return declick.declick_channel(x, sr, **{**declick.DEFAULTS, **over})


def db(ratio):
    return 10 * np.log10(max(ratio, 1e-30))


def test_added_clicks_are_reduced(speech, clicked):
    x, sr = speech
    base, base_repairs, _ = run(x, sr)
    out, repairs, _ = run(clicked, sr)
    assert repairs > base_repairs
    for t in CLICK_TIMES:
        i = int(t * sr)
        w = slice(i - int(0.002 * sr), i + int(0.006 * sr))
        # what is left of the click (against the same speech declicked without it), over what was added
        left = db(np.sum((out[w] - base[w]) ** 2) / np.sum((clicked[w] - x[w]) ** 2))
        assert left < -3, f"the click at {t}s lost only {-left:.1f} dB"


def test_only_the_click_band_changes(speech, clicked):
    x, sr = speech
    out, _, _ = run(clicked, sr)
    change = out - clicked
    lb, la = butter(4, 300 / (sr / 2), btype="low")
    hb, ha = butter(4, 14000 / (sr / 2), btype="high")
    total = np.sum(change**2)
    assert total > 0
    assert db(np.sum(filtfilt(lb, la, change) ** 2) / total) < -30
    assert db(np.sum(filtfilt(hb, ha, change) ** 2) / total) < -30


def test_a_repair_only_ever_turns_the_band_down(speech, clicked):
    x, sr = speech
    out, _, _ = run(clicked, sr)
    bb, ba = butter(4, [800 / (sr / 2), 8000 / (sr / 2)], btype="band")
    band_in = filtfilt(bb, ba, clicked)
    band_out = out - (clicked - band_in)
    assert np.all(np.abs(band_out) <= np.abs(band_in) + 1e-12)
    # and never below the floor --atten sets
    assert np.all(np.abs(band_out) >= declick.DEFAULTS["atten"] * np.abs(band_in) - 1e-12)


def test_nothing_to_repair_in_silence_or_a_steady_tone():
    sr = 48000
    silence = np.zeros(sr)
    out, repairs, dropped = run(silence, sr)
    assert (repairs, dropped) == (0, 0)
    assert np.array_equal(out, silence)
    tone = 0.3 * np.sin(2 * np.pi * 2000 * np.arange(sr) / sr)
    out, repairs, _ = run(tone, sr)
    assert repairs == 0
    assert np.allclose(out, tone, atol=1e-9)


def test_atten_one_is_a_no_op(speech, clicked):
    _, sr = speech
    out, repairs, _ = run(clicked, sr, atten=1.0)
    assert repairs > 0
    assert np.allclose(out, clicked, atol=1e-9)


def test_file_in_file_out_keeps_rate_and_channels(tmp_path, speech, clicked, capsys):
    x, sr = speech
    src, dst = tmp_path / "in.wav", tmp_path / "out.wav"
    sf.write(src, np.column_stack([clicked, x]), sr, subtype="PCM_16")
    declick.main([str(src), str(dst)])
    assert "repairs" in capsys.readouterr().out
    info = sf.info(dst)
    assert (info.samplerate, info.channels, info.frames, info.subtype) == (sr, 2, len(x), "PCM_16")
    out, _ = sf.read(dst, dtype="float64")
    assert not np.allclose(out[:, 0], clicked, atol=1e-3)  # the clicked channel was repaired


def test_a_file_too_short_to_analyse_is_an_error_not_a_crash(tmp_path):
    src = tmp_path / "blip.wav"
    sf.write(src, np.zeros(100), 48000, subtype="PCM_16")
    with pytest.raises(SystemExit) as e:
        declick.main([str(src), str(tmp_path / "out.wav")])
    assert "too short" in str(e.value)
