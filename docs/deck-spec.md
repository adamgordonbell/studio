# Decks in Studio: word-anchored slide clicks

How a Slidev deck becomes a track: the notation, the materialize stage, capture on a virtual clock, caching and range renders. How to build a video with a deck as the frame: [building-a-video.md](building-a-video.md).

## Why

Everything in a Studio script is anchored to a spoken word, so it survives cuts and re-takes. A deck is too: every slide change and click sits on the word the speaker says as it happens, the way a deck's speaker notes do (`[click] And it was a one-time job`). Move a sentence and its clicks move with it; fix one click and only that click is captured again. Slide clicks, overlays and camera moves are anchors in the same text, so a click, a pop-up and a zoom on the same word land on the same frame.

The deck is an input Studio knows how to run. Studio compiles the anchors to times, renders the deck frame by frame on a virtual clock, and uses the result as a track like any other. Nothing upstream (Descript, the cut, the transcript) is involved.

## Capture on a virtual clock

`src/deck/render.ts` builds the deck (`slidev build`, cached by a hash of the deck's sources), serves it, and drives headless Chrome on a clock it controls: a page init script replaces timers, `requestAnimationFrame`, `Date` and `performance.now`, and every animation in `document.getAnimations()` is paused and seeked. Frame k is exactly what the deck shows k/fps seconds after a click, however slow the capture was. CSS transitions, the Web Animations API, magic-move morphs and timers all run on it.

After each click the renderer captures frames until the page is idle (no running animations, no pending timers or rAF callbacks), then holds that frame until the next click. A slide that sits still costs one frame. An infinite CSS animation never goes idle, so it is captured to the next click and never freezes. At a slide change, the animations inside the slide going out stop where they are (the slide's own transition, on Slidev's `.slidev-page`, runs on): a long CSS push across a slide's clicks would otherwise keep running under the transition, and the next slide's first click would be captured frame by frame to the click after it instead of going idle. Two captures of the same deck give the same frames, but for a few glow-edge pixels (GPU rasterization).

Cost, measured on a 567 s video with 101 clicks: 1,435 of 17,016 frames captured (8%), 23 ms a frame, 61 s cold including build and encode. `just deck <slides.md> <clicks.json> <out.mp4>` runs the renderer on its own.

## Inputs and outputs

Per video, the author provides:

| Input                   | What it is                                                    | Where it comes from                               |
| ----------------------- | ------------------------------------------------------------- | ------------------------------------------------- |
| `head.mp4` (or several) | the footage                                                   | Descript (`studio pull`) or any editor            |
| `<video>.words.json`    | word timings for that footage                                 | Descript's transcript (`studio pull`), or Whisper |
| a Slidev deck           | `deck/<name>.md` (or `slides.md`), `components/`, `style.css` | the project's `deck/` folder                      |
| the script              | spoken words with anchors, including slide anchors            | the author                                        |

Studio produces, per deck:

| Output                                             | What it is                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `out/deck-<name>/clicks.json`                      | the resolved click list: `[{atMs, slide, click, face?}]`, in timeline time                              |
| `out/deck-<name>/<name>.mp4`                       | the slides video on the composition timeline, assembled from segments and holds                         |
| `out/deck-<name>/state.json`                       | the deck hashes and click list the video was assembled from                                             |
| `out/deck-<name>/<name>.over.webm`, `.behind.webm` | the `<Over>` and `<Behind>` passes, with alpha, for a deck that has them                                |
| `out/deck-<name>/face-vars.json`                   | the face box per click a deck that uses `--face-*` was last captured with                               |
| `<cache>/decks/`                                   | the built decks and the captured frames after each click, shared by the project's scripts (see Caching) |

Then the usual `timeline.json`, `composition.json`, `output.mp4`.

## Notation

Everything here reuses notation Studio already has, plus the deck verbs `slide`, `click` and `step`.

### Declaration

```
VIDEO head launch/head.mp4 edits=launch/Host.edits.msm
VIDEO deck deck/launch.md query=nocap
```

A deck is a `VIDEO` whose source is a Slidev entry file (`.md`) instead of a video file: a track whose footage Studio makes rather than finds. The directory holding the entry is the Slidev project. Decks use Studio's shared Slidev install (`deck/` in this repo: Slidev, the `studio` add-on and the brand themes); Studio links the deck's `node_modules` to it at build time, and the deck names the add-on in its headmatter (`addons: [studio]`). No timing options: frame rate and size come from the output settings, and how long a transition runs is the deck's business.

The track is then addressed like any video: `> active deck`, `> active deck pip=head pos=br`, `> active head`, and `pos=region:<id>` puts a video in a hole the slide leaves ([msm-spec § Slide decks](msm-spec.md#slide-decks)).

### Slide anchors

Two verbs, both timing-only like `jump` (they draw nothing):

```
The problem is uh **plus one** is an action ... We **change it from a action to a fact** right
Instead of sending plus one we **store a row** in our database
> [1]: slide 7
> [2]: click
> [3]: click
```

- `slide N` goes to slide N, click 0. `slide N:K` goes to slide N at click K. A slide named in its frontmatter (`name: pile`) is `slide pile`, and its named steps (`steps: [merge, dev, …]`) are `slide release:dev` and `step dev`. Step k is click k, the first step click 0, so a slide with n steps needs `clicks: n − 1` (Slidev stops at `clicks:`): with fewer, compile and `motion lint` warn (`deck-steps-past-clicks`), and compile stops before the capture when the script steps past the last click.
- `click` advances one click from wherever the deck is. `click 2` advances two.
- With more than one deck, both take `deck=<name>` (the same way `active` takes `pip=<name>`); with one deck it is implied.

The compiler stamps each with its anchor's time and passes it through as an action. The deck's state at any time is the fold of these actions in order, so the state is a pure function of the script and the transcript.

### What the existing notation already covers

- **Anchors.** Bold, italic and underline all work, and forward-only matching makes a repeated word deterministic. A multi-word (range) anchor fires at its first word; `slide` and `click` are start-only, so the range end is ignored. A range is still the natural way to mark "click as he starts saying this phrase".
- **Italic is a click with no cue line.** In a scene (after a `slide` cue in the paragraph, or under a standalone `> slide`), each `_italic_` phrase is the next click, the speaker-notes `[click]` written into the words: `So _Alice_ is on the site and _she_ increments it`. `**Bold**` never clicks by itself; a written `click` on it does, and written and italic clicks merge in time order. The rules are in [msm-spec.md § Slide decks](msm-spec.md#slide-decks) and `src/deck/scene-defaults.ts`.
- **Start of a paragraph.** A bare `> click` or `> slide 7` under a phrase line (no `[n]:`) is the existing implicit `[^]` cue: a non-persistent verb written that way fires at the first word of the next phrase. No deck-specific rule.
- **Firing early or late.** `pad=` (seconds, either direction) already shifts any action from its anchor: `> [2]: click pad=-0.3`. `slide` and `click` default to `pad=-0.15` inside their registry entry, so the script only says it when it wants something else; `pad=0` turns it off.
- **Shifting everything.** `> offset <ms>` already shifts every anchor after it, for a transcript that is out of sync by a constant.
- **Zooms and pop-ups on the same word.** `jump`, `jump-hold`, `camera`, `title`, `definition` and the rest attach to the same anchors, so `> [2]: click` and `> [2]: jump` on one word land on one frame. That is the point of the goal above: one text, every event on its word.

### Rules the compiler enforces

- Deck cues apply in time order (after `pad`), not script order; cues on the same instant apply in script order. A `click` is relative, so two clicks commute; only a `slide` next to a `click` depends on order. A `slide` may go backwards in the deck.
- A `click` past the slide's last click is an error naming the slide and its click count (read from the built deck).
- Two cues of one deck that fire under 0.15 s apart (`COLLAPSE_MS`, `src/deck/cue-lint.ts`), after pad and the settle before a cut, are a warning in compile and `motion lint` (`deck-cue-collapsed`): at 30 fps the first state is on screen for four frames or fewer. 0.22 s between clicks is the shortest measured that reads as two builds. Cues on the same instant are not warned about (they fold into one state on purpose), nor is a click just after its own slide arrives: it builds while the slide is still coming in.
- An anchor whose word was cut fails compile the way every anchor does today. This is the property the whole design exists for.

### The deck advances whether or not it is showing

The deck video covers the whole timeline. `slide` and `click` fire at their words regardless of which track `active` shows, so the deck is always on the right state when the script cuts back to it. The script must contain every click, including the ones nobody sees.

## Where it sits in the pipeline

```
sync → compile → materialize → plan → render
```

`materialize` is the stage between compile and plan. The pre-steps (face detection, foreground mask, cuts and edit maps) all run _before_ compile because they only need the inputs. This one needs the timeline, because the click times come from anchors. That is the only reason it is a separate stage rather than another pre-step, and it is the one place the pipeline writes something that plan later reads as an input.

What materialize does, per deck track:

1. Collects that deck's `slide` / `click` actions from `timeline.json` into `clicks.json`.

2. Hashes the deck (`src/deck/hash.ts`): one hash over all the deck's sources, and one per slide: its text plus the contents of the files it imports, from the import graph the add-on's Vite plugin writes into the build (`studio-deps.json`). Speaker notes, dotfiles, `node_modules` and `dist` are left out, so a tool that writes timings into the notes doesn't invalidate anything. If nothing changed and the clicks are the same, stop here.

3. For each click, takes the segment from the cache, or (on the first miss, building the deck with `slidev build` if needed) renders the motion from the previous state into the new one on the virtual clock until the page is idle or the next click arrives, whichever is first.

4. Assembles the video: each segment at its click time, its last frame held until the next click.

5. Writes the video and `state.json`, plus the region boxes of every frame (where each `<Region>`, `<Hole>` and `<Clip>` is) and, for a deck with `<Over>` content, a second pass with alpha (`<name>.over.webm`) that Studio lays over the region videos.

Plan and render then see `<name>.mp4` under `out/deck-<name>/` as the track's source. Face detection is skipped for deck tracks (it would find nothing in a deck). A deck video gets no proxy: it is rendered with a keyframe every 6 frames already.

`materialize` is idempotent and cached, so `compile`, `still`, `preview` and `render` all run it. The lint rule that checks whether an overlay masks a face jump treats `slide` and `click` as markers, not content.

### The over pass

`<Over>…</Over>` in a slide (an add-on component, `display: contents`, so it doesn't change layout) marks what draws over the videos Studio plays into the slide's regions. A deck that uses it is captured on two pages driven by one loop. The base page leaves the `<Over>` content out. The over page hides everything else (`visibility: hidden`, which keeps the layout) and clears the page background, and is encoded VP9 with alpha: `<name>.over.webm` beside `<name>.mp4`, the same instants, for little extra capture time. A frame where no slide on screen has `<Over>` content (Slidev keeps neighbouring slides mounted but hidden) is written as a blank PNG instead of grabbed, so the slides without it cost one screenshot a frame, as in a deck without an over pass; the behind pass below does the same. Studio lays it at z 6 (`src/deck/over.ts`) wherever the deck is the base video, fading with the deck's switches; region videos (z 2, a camera in a hole 2.5) sit between the two passes.

Limits:

- Over content sits under captions (z 7) and the corner PiP (z 9), so an arrow can't point at a corner PiP.
- It shows only while the deck is the base video. A deck shown as a `shot` or in a PiP loses it.
- A camera move on the deck (`camera slowZoom` with the deck active) doesn't move the over layer, nor does a push away from the deck, nor a capture's `zoom=auto` inside a region.

### Layers in a hole: `<Behind>` and `<Hole cutout>`

With the camera in a hole, a frame is drawn bottom to top as:

1. the slide (the deck's video, z 0);
2. the camera's picture in its hole (z 2.5): the room behind the person; only decoded, not drawn, where the hole is
   cut out (below);
3. the slide's **behind pass** (z 2.6);
4. the person again, through their matte (the occluder, [layers.md](layers.md#how-it-draws));
5. the over pass (z 6), then captions.

```
<Hole class="band" cutout="26%" />
<Behind><div class="word">ACTION</div></Behind>
```

- `<Behind>…</Behind>` (an add-on component, `display: contents` like `<Over>`) marks what sits behind the person
  but over the room: a word behind the head, a card the head overlaps. A deck that uses it is captured on a third page
  that shows only that content (`<name>.behind.webm`, VP9 with alpha; its chunks are `chunk-….behind.webm`, apart from
  the over pass's). Studio lays it at z 2.6, just above the camera in its hole (2.5), marked `behind: ["person"]`, so
  the occluder pass draws the camera's person over it. Outside the hole it is simply over the slide, so a word can
  straddle the hole's edge.
- `<Hole cutout>` draws the camera in the hole through its person matte only: the slide shows around the person
  (a green screen). `<Hole cutout="20%">` cuts out only above that line (a share of the hole's height from its top):
  below it the whole picture, its top edge faded over ~28 px, above it the person alone, so the head breaks out of a
  band whose top is the line. Make the hole taller than the band by that much. The line rides the hole's morph
  (`--studio-cut`, a registered CSS number), so a slide change into or out of a cut-out sweeps it. The region box
  carries it per frame as `cut`, and `cutHoles` (`src/compositor/cutout.ts`) trims the camera's picture after the
  occluders are placed, reading the box on the entry's own clock.
- **A slide change that sweeps the line fades the leaving slide out where the room will be.** Above the line only
  the person is drawn, so mid-sweep the slide shows there, and with the deck's `transition: fade` that is the leaving
  slide fading out for the length of the fade: going from a full cut-out (`<Hole cutout>`) to a band
  (`cutout="26%"`), the leaving slide's text ghosts over the room for about half a second. That is the slide's own
  transition, which Studio draws as captured. Give both slides `transition: none` in their frontmatter: going
  forward the add-on plays the arriving slide's own transition, the deck's headmatter `transition:` counting as
  every slide's own, and the leaving slide's only when the arriving one's is `none` (`deck/addon/setup/root.ts`), so
  `none` on one of the two leaves the other's fade. The leaving slide is then gone at once, and the hole still
  morphs and sweeps the line, which is the add-on's (`holeMorph`), not the slide's. Or keep the leaving slide's
  content out of the next slide's hole.
- Both need the person matte of the camera in the hole. Compile asks for it over the deck's stretches with a behind
  pass and the stretches where a hole is cut out (`holeCutWindows`), after the deck is materialized. A deck's own
  video is never matted (`isDeckVideo`).
- **Native engine only.** Remotion has no person matte: it draws the behind pass over the person and a cut-out hole
  as the camera's whole picture. A render, still or clip that ends up on Remotion (`--engine=remotion`, or the
  fallback for a component only Remotion draws) says so, as does `motion preview` (Remotion Studio);
  `preview --engine=native` draws them.

Limits:

- The behind pass covers every stretch where the deck is the base video, so the matte is made for all of it, not
  only where `<Behind>` content shows.
- One matte (`person`), so a mic is in or out with the person; one cut line per hole.
- The over and behind passes don't follow a camera move on the deck (`camera slowZoom` with the deck active).

### Where the face is: `--face-x`, `--face-y`, `--face-w`, `--face-h`

The deck is captured blind; only Studio knows where the head is. A slide that uses any of the four variables gets
the face box of each of its clicks, in % of the canvas, set on the slide (`[data-slidev-no="N"]`), so it can place
a `<Behind>` card by the head rather than by eye against a still:

```
<Behind><div class="card">…</div></Behind>

<style>
/* the card on the head: its bottom edge on the cap, above the face box, kept under the captions */
.card { position: absolute; left: 5%; width: 90%; height: 30%;
  top: max(14%, calc(var(--face-y, 52%) - var(--face-h, 24%) / 2 - 30%)); transition: top .5s; }
</style>
```

- **What the box is.** The biggest face in the picture that shows a recording with face samples (the camera in its
  hole), sampled at the click's start (in composition time, through the cut), and mapped through that picture's crop
  and box once the click's layout is at rest (1 s after the click, or the frame before the next click or before the
  deck leaves the screen if sooner, so an `active head` 0.7 s after a click measures the hole, not the full-frame
  camera; at the click itself if the camera is gone by then): what the native render draws. `x`/`y` are the box's top left.
  Rounded to a quarter point.
- **Per click.** Each click on the slide has its own box, so a head that moves between clicks moves what is placed
  by it: give that element a `transition` to glide rather than jump. Within one click it holds; content that must
  follow the head through a long hold belongs to Studio (photo cards, masked type).
- **No face, no value.** A click with no camera on screen, or no face sample near it, sets nothing: write a fallback,
  `var(--face-y, 48%)`.
- **Which slides.** Those whose own text (frontmatter, content, `<style>`) mentions a face variable. A shared file
  that does (`style.css`, a component, a layout) gives every slide a box. Keep the `calc()` in the slide so a re-cut
  recaptures only its clicks.
- **Captured with the box.** The box is part of the click (`clicks.json`) and of its segment's key, and of the next
  segment's (it starts from that state); a re-cut that moves the face recaptures those clicks and nothing else, and
  `render --changed` re-renders their stretch. Compile captures with the boxes of the last compile
  (`out/deck-<name>/face-vars.json`, by state and occurrence, so a retimed click keeps its box), plans, measures
  again, and captures once more only when a box moved: the first compile of such a deck captures its slides twice.
- **Don't place the hole by the face.** The box is measured through the hole; a `<Hole>` placed with the variables
  would chase its own measurement.

### Caching

A segment depends on the deck, the state it starts from, the state it goes to, and how the page entered it. The key is `(global hash, size, fps, query, fromState + its slide's hash, toState + its slide's hash, entry)`; a state that carries a face box (§ Where the face is) has the box in it. `entry` is `settled` when the previous segment went idle; when the previous segment was cut short by this click (the page is mid-motion), it is the previous key and its length, so a chain of cut-short segments keys on its whole history. A cached segment records its frame count and whether it went idle: an idle one fits any gap at least as long, a cut-short one fits any gap no longer (its frames are a prefix of the longer one).

- **A timing change** (a re-anchored click, a re-cut, a re-take) moves holds, not segments. Nothing is captured unless the move cuts a segment short, and then only the segment after it; the video is reassembled, which is one ffmpeg pass (~22 s for a 9½-minute video). A fully cached run never opens the browser or builds the deck.
- **A slide edit** re-captures that slide's segments and the entry into the slide after it. A component edit re-captures the slides that import it; a global style or headmatter edit re-captures everything (~60 s cold for a 101-click deck).
- **Continuous motion** never goes idle, so its segments run to the next click and their length depends on timing. Moving a click on such a slide re-renders that slide's segments; everything else is reused.
- Correctness check: a cold render matches the previous renderer's output (no frame below SSIM 0.98); a warm render is byte-identical to the cold one; after a timing edit that cut one segment short, the cached result matches a `--no-cache` render as closely as two cold renders match each other (min SSIM 0.998; the byte-level differences are capture noise).
- A large capture is split into runs captured by several browsers at once. Each run assumes it starts from a settled slide, and an in-order pass afterwards re-captures the few segments where that was wrong.

### Range renders

`render --changed` re-renders what changed since the last render and splices it in (`src/changed.ts`). Every render records what it was built from next to the output (`output.built.json`: the composition, and each deck's hashes and clicks); `--changed` diffs that against the current build:

- a new duration, size or theme, a layer whose own settings changed, or another engine (`--engine`) → a full render;
- an entry added, removed or edited → its old and new spans;
- a deck's clicks or slides → the stretches where it shows a different state, entered it at a different moment or from a different state, or either slide changed, intersected with where an entry shows the deck;
- a component or style change in a deck → everywhere the deck shows.

Windows closer than 3 s merge. Each window widens to the old output's keyframes (x264's default GOP, ~8 s, with either engine), so the rest of the video is stream-copied and only the audio re-encoded. The old output is cut into pieces by packet count and whole files are concatenated, each with its duration stated; the result's frame count and timestamp cadence are checked, and anything off falls back to a full encode. Measured on a 9½-minute video (2026-09-25): re-anchoring one click takes 67 s end to end (deck reassembly ~22 s, Remotion for the widened window ~20 s, splice ~10 s); `--changed` with nothing to do takes 1.3 s. Frames outside the window are byte-identical to the previous output. Stream copy needs the new pieces encoded like the old output, which means rendered by the same engine: a `--range` or `--changed` uses the engine the output was rendered with unless `--engine` names the other, `--changed` with the other engine renders in full, and any other stream mismatch falls back to re-encoding the whole video once. `--range s-e` still takes a hand-picked range; its record isn't updated, so a later `--changed` redoes that range too. A file edited in place under the same path (an image) isn't seen by the diff. A full render before shipping remains the rule.

## Non-goals

- Running Slidev inside Remotion. Remotion renders React components by seeking frames; the deck is Vue with its own router and click state. The deck is rendered by its own browser on a clock Studio drives, then used as footage.
- Scrubbing the live deck in the Remotion preview. With cached segments, a timing change reassembles the deck video in seconds, and the preview scrubs that.
- Descript inside Studio. Studio's input is a video file and its word timings, however they were made.
- Slidev transitions between slides owned by Studio. The deck renders its own; if Studio should own them, the deck runs with `transition: none`.

## Open questions

- Idle detection's edge cases: a slide that polls with `setInterval` but paints nothing never looks idle. The renderer caps every segment at the next click and warns when one ran to the cap with only timers or rAF (no animation) keeping it busy; nothing in the decks made so far triggers it. Whether such a slide should count as idle is open until a deck needs it.
