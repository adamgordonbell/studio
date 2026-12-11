# Multi-Speaker Support

> **Status: Design doc — partially implemented.** Named video sources (`VIDEO name path`) and the `active` directive are implemented and working. Speaker labels, the `reaction` verb, and split-screen mode directives (`split-h`, `split-v`) are not yet built.

Design for scripts with two or more speakers — podcasts, interviews, panel discussions. Adds named video sources, speaker labels, manual camera switching, and split-screen modes.

## Markup changes

### Named video sources

Today there's one anonymous `VIDEO` declaration. Multi-speaker adds named sources:

```
VIDEO alex alex.mp4
VIDEO sam sam.mp4
```

First listed is the default active source.

Single-speaker scripts stay unchanged — `VIDEO host.mp4` (no name) still works.

### Speaker labels

Speaker labels prefix phrase lines. They're part of the script text, not the visual layer:

```
Alex: So the question I always get asked is,
what does **deployment frequency** actually mean?
> [1]: pop deployment frequency

Sam: That's a great question. The way I think about it
is **how often** you're shipping to production.
> [1]: pop how often
```

Speaker labels are:

- **Stripped before caption rendering** — "Alex:" doesn't show up in subtitles
- **Used for transcript matching** — the compiler knows which speaker's words to search in, avoiding false matches when both say similar things
- **Available to modes for styling** — a mode could color captions per speaker, but that's a mode decision, not a compiler one

Speaker labels don't imply camera switches. A label says who's talking. A directive says what to show. These are independent.

### The `active` directive

A new directive that sets which named video source is the base layer:

```
> active alex

Alex: So the question I always get asked is,
what does **deployment frequency** actually mean?
> [1]: pop deployment frequency

Sam: That's a great question. The way I think about it
is **how often** you're shipping to production.
> [1]: pop how often

> active sam

Sam: And I've seen teams that deploy **once a month**.
> [1]: pop once a month
```

`active` is a directive — it sets state and persists until changed. Same pattern as `camera` or `bg`.

Notice Sam's first line plays over Alex's video. The editor chose to keep the camera on Alex while Sam starts talking — a reaction shot. This is deliberate. The editor controls every cut.

### Split-screen modes

New modes for multi-up layouts:

```
> panel split-h

Alex: And both of us have seen teams that deploy
**once a month** versus **ten times a day**.
> [1]: pop once a month
> [2]: pop ten times a day
```

Possible modes:
- `split-h` — side-by-side (horizontal split)
- `split-v` — top-and-bottom (vertical split)

The `active` directive still matters in split modes — it could control which speaker is primary (slightly larger, highlighted border, whose captions are shown).

### Reaction verb

A verb for brief cutaways to another speaker's video:

```
> active alex

Alex: This is a really **important** point about
how teams actually ship software in practice.
> [1]: reaction sam dur=3
```

At anchor `[1]`, cut to Sam's video for 3 seconds, then back to Alex. Like `shot` but pulling from a named source instead of a file path.

## Full example

```
VIDEO alex alex.mp4
VIDEO sam sam.mp4

> panel tiktok
> active alex

Alex: So the question I always get asked is,
what does **deployment frequency** actually mean?
> [1]: pop deployment frequency

Sam: That's a great question. The way I think about it
is **how often** you're shipping to production.
> [1]: pop how often
> [1]: reaction sam dur=2

> active sam

Sam: And I've seen teams that deploy **once a month**.
> [1]: pop once a month

> panel split-h

Alex: Right, versus **ten times a day**.
> [1]: pop ten times a day

Sam: That's a **hundred X** difference.
> [1]: pop hundred X

> panel big
> active alex

Alex: And nobody talks about it.
```

## Transcript handling

Start simple: one diarized transcript (Whisper + speaker diarization). The transcript has speaker labels per segment. The compiler matches phrase lines against the right speaker's segments using the script's speaker labels.

Future option: separate transcript files per speaker, for cases where each person was recorded independently. But that's a second-video-needs-it problem — don't build it until there's a real project that requires it.

## Type changes

In `src/types/timeline.ts`:

```ts
// Timeline gains a map of named sources (replaces single video string)
interface Timeline {
  videos: Record<string, string>;  // name → path
  // ...existing fields
}

// Directives gains active source
interface Directives {
  active?: string;  // name of the active video source
  // ...existing fields
}

// Phrase gains speaker identity
interface Phrase {
  speaker?: string;  // who's talking (from script label)
  // ...existing fields
}
```

The `reaction` verb becomes a new Action variant:

```ts
interface ReactionAction extends TimingOffsets {
  anchor: number;
  verb: "reaction";
  source: string;  // named video source
  dur?: number;
}
```

## What stays the same

- **Thin compiler, smart renderer** — compiler parses speaker labels and resolves `active` directives. Modes decide how to use them visually.
- **Timeline.tsx is a dumb dispatcher** — it resolves which video source to render per-phrase by looking up `active` in the videos map. No special-casing.
- **Modes own their visuals** — `split-h` is a mode, not orchestrator logic. It decides layout, sizing, highlighting.
- **Everything explicit in the script** — speaker labels don't auto-switch cameras. The editor makes every cut.
