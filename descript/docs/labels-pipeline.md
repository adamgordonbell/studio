# How word labels are made

Short answer: **Descript transcribes. We don't re-transcribe.** Everything after that is our
own signal processing on the track's audio, refining Descript's word timings. The only AI
model is the optional Claude phrase-grouping pass, which is off unless you pass `--segments`.

```mermaid
flowchart TD
    A["Track audio uploaded to Descript<br/>(gated + enhanced WAV per speaker)"] --> B["<b>Descript transcription</b><br/>Descript's own speech-to-text + aligner<br/>→ words + start/end per word"]
    B -->|"word list + rough timings<br/>(can sit well off the speech)"| T
    A -->|"audio: local file via --source,<br/>else downloaded + decoded<br/>(.labels/.audio-cache, shared)"| T

    subgraph L["just descript label  ·  cli/ensure-labels.ts  →  .labels/&lt;projectId&gt;/"]
        T["<b>tile.py</b> — fix the word edges<br/>100 frames/s: loudness (RMS) · Silero VAD (small local neural model)<br/>· spectral flatness → speech / silence / noise per frame<br/>Each word snapped onto the actual speech;<br/>gaps split into silence vs 'noise' (breath, bleed, uncaptured word)<br/>Also: does Descript's mark agree with the snapped word? (sttOk)"]
        T --> C[("python/.cache/tile<br/>keyed by audio + words + algo version")]
        T --> I["<b>imprint_fill.py</b> — filler check (default on, local)<br/>for um/uh/like…: compare each instance's sound (log-mel, DTW)<br/>to this episode's own clear examples → imprintOk"]
        I --> S{"--segments?"}
        S -->|yes| G["<b>segment_fill.py</b> — phrase grouping<br/><b>Claude Sonnet</b> via claude -p<br/>marks thought-group boundaries → logicalSegments<br/>(nothing reads these yet)"]
        S -->|no| O
        G --> O["&lt;speaker&gt;.labels.json<br/>every instant = word | silence | noise"]
    end

    O --> U1["<b>build</b>: where each cut lands"]
    O --> U2["<b>FST</b>: word/silence overlays, label coverage"]
    O --> U3["<b>lints</b>: tau-filler, tau-cut-sound (what a cut slices)"]
    O --> U4["<b>remove-fillers / spread</b>: which fillers are safe to cut, cut placement"]

    A -.->|"read directly"| X["sound-at-the-cut + no-breath checks<br/>(tau-cut-sound: the level decides, labels only describe it;<br/>tau-suspect-seam: labels NOT used)<br/>measure the audio itself as a cross-check"]
```

## Notes

- **Only one step is Descript's:** the transcription itself (words and first-guess timings).
  `tile.py` treats those timings as hints. They drift, so each word's start and end is
  re-found in the audio.
- **Models used:** Silero VAD (a small neural voice detector, runs locally, free) in
  `tile.py`, and Claude Sonnet only for the opt-in phrase-grouping pass. The filler check is
  plain sound matching against the episode's own examples, with no trained model.
- **Not in the pipeline:** `python/groq_transcribe.py` (Whisper via Groq) and
  `python/align.py` (forced alignment) are experiment and eval tools. Nothing in the label
  step calls them.
- **Caching:** the decoded audio is cached by Descript file ID, and the `tile.py` result by
  audio + words + algorithm version. The filler and phrase passes rerun only when the words
  moved or their version changed. Since 2026-12-03 each project has its own folder, so
  switching projects no longer overwrites another project's labels.
