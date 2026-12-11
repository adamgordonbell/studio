import subprocess

import numpy as np
import pytest
import soundfile as sf
from conftest import needs_ffmpeg

import master

SUMMARY = """
[Parsed_ebur128_0 @ 0x7f] t: 4.99998    TARGET:-23 LUFS    M: -20.1 S: -19.8     I: -19.9 LUFS       LRA:   1.0 LU  FTPK:  -2.0 dBFS  TPK:  -1.1 dBFS
[Parsed_ebur128_0 @ 0x7f] Summary:

  Integrated loudness:
    I:         -18.4 LUFS
    Threshold: -28.9 LUFS

  Loudness range:
    LRA:         3.2 LU
    Threshold: -38.9 LUFS
    LRA low:   -20.6 LUFS
    LRA high:  -17.4 LUFS

  True peak:
    Peak:       -1.4 dBFS
"""


def test_reads_the_summary_not_the_running_lines():
    assert master.parse_ebur128(SUMMARY) == (-18.4, -1.4)
    with pytest.raises(master.MasterError):
        master.parse_ebur128("no summary here")


def test_gain_is_target_minus_measured():
    assert master.gain_for(-20.6) == 2.6
    assert master.gain_for(-16.5) == -1.5
    assert master.gain_for(-20.6, target=-16) == 4.6
    with pytest.raises(master.MasterError, match="silent"):
        master.gain_for(-70.0)


def test_the_encode_is_the_recipe():
    cmd = master.encode_command("in.wav", "out.mp3", 2.6)
    af = cmd[cmd.index("-af") + 1]
    assert af == "volume=2.6dB,alimiter=limit=0.861:attack=2:release=40:level=disabled"
    assert "loudnorm" not in " ".join(cmd)
    tail = " ".join(cmd[cmd.index("-af") + 2 :])
    assert tail.startswith("-ac 1 -ar 48000 -c:a libmp3lame -b:a 128k")
    assert "-n" in cmd and "-y" not in cmd  # never replaces a file unless asked
    tagged = master.encode_command("in.wav", "out.mp3", 2.6, title="A title", artist="A show", force=True)
    assert "title=A title" in tagged and "artist=A show" in tagged and "-y" in tagged


def test_the_gate():
    assert master.check(-18.4, -1.4) == []
    assert master.check(-18.5, -1.0) == []
    assert master.check(-18.9, -1.4) == []  # the edge of the tolerance
    assert len(master.check(-19.1, -1.4)) == 1  # too quiet: the limiter was doing a compressor's job
    assert len(master.check(-17.8, -1.4)) == 1  # too loud
    assert len(master.check(-18.4, -0.8)) == 1  # over the peak ceiling
    assert len(master.check(-17.0, 0.0)) == 2
    assert master.check(-16.4, -1.4, target=-16) == []


def export(tmp_path, speech, clicked):
    """A stand-in for an episode export: the levelled speech with clicks, twice over, 16-bit WAV."""
    _, sr = speech
    src = tmp_path / "episode.wav"
    sf.write(src, np.tile(clicked, 2), sr, subtype="PCM_16")
    return src


def probe(path):
    show = "stream=codec_name,sample_rate,channels,bit_rate:format_tags=title,artist"
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", show, "-of", "default=nw=1", str(path)],
        capture_output=True,
        text=True,
        check=True,
    )
    return dict(line.split("=", 1) for line in r.stdout.strip().splitlines())


@needs_ffmpeg
def test_wav_to_mp3_passes_the_gate(tmp_path, speech, clicked, capsys):
    src = export(tmp_path, speech, clicked)
    assert master.main([str(src), "--title", "A title", "--artist", "A show"]) == 0
    out = tmp_path / "episode.mp3"
    said = capsys.readouterr().out
    assert "declick:" in said and "gain +" in said and f"ok: {out}" in said
    p = probe(out)
    assert (p["codec_name"], p["sample_rate"], p["channels"], p["bit_rate"]) == ("mp3", "48000", "1", "128000")
    assert (p["TAG:title"], p["TAG:artist"]) == ("A title", "A show")
    loud, peak = master.measure(out)
    assert abs(loud - -18.4) <= 0.5
    assert peak <= -1.0
    # an existing MP3 is not replaced unless asked
    assert master.main([str(src)]) == 2
    assert master.main([str(src), "--force"]) == 0
    assert sorted(f.name for f in tmp_path.iterdir()) == ["episode.mp3", "episode.wav"]  # the declicked WAV is gone


@needs_ffmpeg
def test_a_miss_exits_1_and_says_why(tmp_path, speech, clicked, capsys):
    src = export(tmp_path, speech, clicked)
    out = tmp_path / "strict.mp3"
    assert master.main([str(src), str(out), "--max-true-peak", "-6"]) == 1
    io = capsys.readouterr()
    assert "MISSED" in io.out and "true peak" in io.err
    assert out.exists()  # kept, to listen to


@needs_ffmpeg
def test_dry_run_writes_nothing(tmp_path, speech, clicked, capsys):
    src = export(tmp_path, speech, clicked)
    assert master.main([str(src), "--dry-run"]) == 0
    said = capsys.readouterr().out
    assert "dry run" in said and "alimiter=limit=0.861" in said
    assert [f.name for f in tmp_path.iterdir()] == ["episode.wav"]


@needs_ffmpeg
def test_other_targets(tmp_path, speech, clicked):
    src = export(tmp_path, speech, clicked)
    out = tmp_path / "quiet.mp3"
    assert master.main([str(src), str(out), "--target", "-23", "--ceiling", "-3", "--bitrate", "96k"]) == 0
    loud, peak = master.measure(out)
    assert abs(loud - -23.4) <= 0.5 and peak <= -1.0
    assert probe(out)["bit_rate"] == "96000"


@needs_ffmpeg
def test_silence_is_refused(tmp_path):
    src = tmp_path / "silence.wav"
    sf.write(src, np.zeros(48000 * 3), 48000, subtype="PCM_16")
    assert master.main([str(src)]) == 2
    assert not (tmp_path / "silence.mp3").exists()
