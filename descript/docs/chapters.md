# Chapters from heading markers

`descript chapters` turns a composition's heading markers into podcast chapters. It reads the
project and never writes to it.

```bash
just descript chapters <project> --comp <name> --out chapters.json     # Podcasting 2.0 chapters JSON
just descript chapters <project> --comp <name> --format toc            # heading TOC for a Hugo page
just descript chapters <project> --comp <name> --mp3 episode.mp3       # ID3v2 CHAP/CTOC into the MP3
just descript chapters --from chapters.json --mp3 episode.mp3          # no project: from a saved file
```

Code: `lib/chapters.ts` (pure: markers → chapters → formats), `lib/chapters-mp3.ts` (the ffmpeg
step), `cli/chapters.ts`. Marker positions come from `listMarkers` in `lib/markers.ts`, the same
listing `descript markers` prints.

## Why marker times can be used as they are

`build` writes one marker per draft heading, anchored to a clip, and the anchors follow every
edit. A marker's composition time is the summed rendered length of the clips before it. The
export renders that same clock, and encoding to MP3 does not move audio. So a marker's time is
its time in the published file.

Measured on two published episodes (50+ minutes each, mastered and encoded outside Descript,
nothing added after the export): each marker was compared with the start of its section's
first word in a word-level transcription of the final MP3.

| | Markers checked | Marker − word start | Drift start to end |
|---|---|---|---|
| Episode A | 17 | −0.5 s … +0.5 s | none |
| Episode B | 4 | −0.1 s … +0.5 s | none |

Episode B's markers were still the draft's section names, so only the four whose marker sat on
the published heading's first word are counted; a fifth sat one clip later than its heading.

Half a second is the transcription's own word-boundary error. The file lengths agreed with the
compositions to within 0.1 s and 0.9 s.

The older route, transcribing the finished audio and text-matching each heading's following
words into the word stream, placed the same chapters 3–8 s **early** on both episodes: its
matcher accepts the first window that contains most of the words, which starts before them.

## When the times are not the file's times

| What happened after export | Effect | What to do |
|---|---|---|
| Nothing; loudness, de-click, MP3 encode | none | use as is |
| Audio added in front (intro sting, pre-roll) | every chapter late by its length | `--offset <seconds>` |
| Audio added at the end | only the last chapter's end, taken from the file | nothing (`--force` past the length check) |
| Audio inserted or removed in the middle (mid-roll, a late cut on the file) | chapters after it are off | make the change in the composition and re-export, or align against the final audio |
| The composition was edited after the export | markers moved, the file did not | re-export, then run this |
| Music beds added as layers in the composition | none: layers do not change the clip clock | use as is |
| Dynamic ad insertion by the host | chapters in the file and in the JSON go stale per download | a host problem; not solvable here |

With `--mp3` the command compares the file's length with the composition's (plus `--offset`)
and refuses a difference over one second, because that is the cheap signal for most rows above.
A matching length does not prove the middle is untouched.

## Which markers become chapters

All of them, in playback order. Two cases need care:

- **Draft section names.** A composition straight out of `build` carries the draft's working
  names, often several per published section. Replace the set with the published headings first:
  `descript markers <project> --comp <name> --set-from transcript.md`. Markers that share a
  start time are reported and only the first is kept, but markers at different times all
  become chapters, wanted or not.
- **A marker inside a clip.** A contiguous merge can leave a marker anchored partway into a
  clip. Its time is then estimated from the anchor's character position in the clip's text,
  and the listing says so. `descript markers` still reports the clip's start.

## Formats

- **`podcast`** (default): `{ "version": "1.2.0", "chapters": [{ "startTime", "title" }] }`, the
  file a feed's `<podcast:chapters type="application/json+chapters">` points at. Times are
  seconds with millisecond precision.
- **`toc`**: `[{ id, title, time, seconds, level }]`, one entry per chapter, for a page that
  links each heading and seeks a player. `id` is the anchor Hugo's Goldmark gives a heading
  with that title; `seconds` is floored; `level` is the heading level the marker carried, 2
  when it carried none.
- **`ffmetadata`**: an FFMETADATA1 file, for running ffmpeg yourself.
- **`--mp3`**: ID3v2.3 `CHAP` frames and a `CTOC`, written by ffmpeg with the audio
  stream-copied (the audio packets are byte-identical) and existing tags and cover art kept.
  The tagged copy is read back and checked before it replaces the file; `--mp3-out` writes it
  elsewhere. Needs `ffmpeg` and `ffprobe` on the PATH.
