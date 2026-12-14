# Motion Script Markup

Motion Script Markup is a format for describing video post-production. Timing is derived from the audio transcript. Bolded phrases create timing anchors. Quoted lines are visual instructions bound to those anchors.

A script has two interleaved parts:

- **Audio** (unquoted lines): the spoken script. This is the timeline.
- **Visual** (quoted `>` lines): directives and actions that control what appears on screen.

## Script structure

A script file has this overall shape:

```
VIDEO <name> <source> [key=value…]     one line per video source; the first is the primary
OUTPUT <size>                          optional: the rendered size
FRAME <W:H>                            optional: the frame's shape, when it is not the first VIDEO's
KIT <path>                             optional: the Remotion kit for `graphic` cues

> [optional directives]

Phrase lines and visual cues...
```

The header lines come first, in any order. Everything after them is a sequence of directives, phrase lines, and visual cues, read top-to-bottom. A `//` line anywhere is a comment.

## VIDEO directive

```
VIDEO host.mp4
```

Declares a video source. The first `VIDEO` is the primary one: the video that plays by default, the "base layer" that `shot` cuts away from and returns to. The path follows the same rules as [asset paths](#asset-paths).

A script with more than one video source names them (`VIDEO head launch/head.mp4`); `> active` picks between them. A `VIDEO` whose source is a Slidev entry file is a [slide deck](#slide-decks). In a project with `studio.yaml`, a `deck/slides.md` is the deck track `deck` without a `VIDEO` line, unless a `VIDEO` already names a deck.

Parameters on the line:

| Parameter                | Does                                                                                                                                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edits=<file>.edits.msm` | the Descript cut: the keep ranges of the recording. The recording plays in recording time, piece by piece, with its sound from one pre-cut file ([architecture § Compile](architecture.md#compile)) |
| `cuts=<file>`            | the older form: ranges to drop                                                                                                                                                                      |
| `mask=<file>`            | a foreground mask (`.webm`) or PiP bounds (`.json`) for this video                                                                                                                                  |
| `grade=off`              | play the recording ungraded                                                                                                                                                                         |
| `query=<string>`         | deck only: appended to the deck's URL, for switches the deck reads itself                                                                                                                           |
| `pad=<s>`                | deck only: how far from its word an italic phrase's click fires                                                                                                                                     |

A recording with a grade beside it (`<video>.grade.json`, from `just motion grade`) plays through that colour grade; `grade=off` on its line plays it as recorded ([architecture § Grade](architecture.md#grade)).

## OUTPUT directive

```
VIDEO host.mp4
OUTPUT 4k
```

The rendered size: `4k` (3840 long edge), `1440p`, `1080p`, `720p` or an exact `WxH`. Without it, renders are 1080p. It sits in the header with the `VIDEO` lines, in either order, because it holds for the whole video.

The layout stays 1920-wide whatever the output: overlays, cards and captions are placed exactly as at 1080p, and the renderer draws that layout at the larger size (`renderScale`), so text and shapes are sharp and nothing moves. The full render reads each recording at its own size, whatever the output; a source smaller than the output gets a warning that it will be upscaled. Preview, stills and `--fast` read a 1080p proxy where one exists ([architecture § Proxies](architecture.md#proxies)). Images in overlays are only as sharp as their own resolution. `--fast` halves whatever the output is. A 4k render takes roughly 3–4× as long as 1080p.

## FRAME directive

```
VIDEO head delivery-short/head.mp4
FRAME 9:16
```

The frame's shape, as `W:H`. Without it the frame is the first `VIDEO`'s shape. The long edge stays what it was (1920, or the recording's if smaller), so `FRAME 9:16` over a 16:9 camera lays out at 1080×1920; `OUTPUT` still sets the rendered size. A recording fills the frame and is cropped around the face.

## Slide decks

A `VIDEO` whose source is a Slidev entry file is a deck: Studio renders it to a video track on the composition timeline, driven by `slide` and `click` cues on the script's words.

```
VIDEO head head.mp4
VIDEO main ../slides/slides.md query=nocap

**Okay** so I built this social network and **Alice** is on the site
> [1]: slide 6
> [2]: click
```

| Cue            | Does                                                        |
| -------------- | ----------------------------------------------------------- |
| `slide 7`      | go to slide 7, click 0                                      |
| `slide 8:1`    | go to slide 8, click 1                                      |
| `click`        | advance one click                                           |
| `click 2`      | advance two clicks at once                                  |
| `step approve` | go to the named step on the current slide (forward or back) |

A slide can be named in its frontmatter (`name: agenda`), and its clicks too (`steps: [start, rounds, verdict]`); the script then says `slide agenda` or `slide agenda:verdict`, and survives slides being added or reordered.

**Italic is the click.** Once a paragraph names its slide, each `_italic_` phrase advances it at its first word, so the `click` cues are not written. `**Bold**` only marks a time: it never clicks by itself.

```
**So** the problem is there's _two_ different systems, _our_ database and _the_ notification service
> [1]: slide two-systems
```

- `> [n]: slide <name>` on a phrase shows the slide there; each later italic phrase **in that paragraph** is the next click, timed exactly as a written `click`, up to the slide's click count (`clicks:` or `steps:` in its frontmatter). Another `slide` cue in the paragraph starts over on that slide.
- `> slide <name>` on a line of its own, above the paragraph, also brings the deck on screen with the camera in the slide's region, clicks on every italic phrase until the slide runs out of clicks, and plays the slide's `exit:` step half a second before it does.
- A slide's sounds are declared in its frontmatter, not in the script: `sfx: whoosh` plays when a cue goes to the slide; `sfx: { in: whoosh, i1: pop, "*": click }` gives a sound per step name (`*` is any other step). The sound follows the cue's word and pad. Names are files under the project's `sfx/` or `media/sfx/`, else the brand's (`deck/themes/<brand>/public/sfx/`: `whoosh`, `pop`, `pop-low`, `click`). Adding or changing `sfx:` does not re-render the slide (`src/deck/sfx.ts`).
- **Written and italic clicks add up.** A written `> [n]: click` or `step` (on a bold phrase, say) clicks as well, and the two kinds merge in time order: a written click moves the slide on, so the italic phrases after it count from there. An italic phrase with its own `click`, `step` or `slide` cue clicks only as that cue says (`> [2]: click 2` clicks twice); one with any other cue (`jump`, `sfx`) still clicks too.
- An italic phrase that can't click (outside any scene, or past the slide's last click) is a compile warning (`italic-no-click`). So is a bold phrase that does nothing: no cue uses it and captions are off where it is said (`unused-anchor`; with captions on, the underline is its effect). More than five in a script are one summary line.
- A script written when bold clicked (an older Studio pin) is moved over by `just motion migrate-clicks <project/script>`: each bold phrase that clicked becomes italic, and it writes (`--write`) only when the deck's clicks come out at the same times.

- **Timing is the anchor's.** A deck cue fires 0.15 s before its word (the default `pad=-0.15`, so the slide has changed by the time the word is heard); `pad=` overrides it like any verb's. A bare `> click` or `> slide 7` under a phrase (no `[n]:`) fires at the next phrase's first word. `> offset` moves deck cues with everything else.
- **Order is time order.** Cues apply in the order they fire, after pad, so a `pad` that pulls a click in front of an earlier one moves it there. Cues that fire in the same instant collapse into the state they end in. Two cues that fire less than 0.15 s apart but not together are a compile warning (`deck-cue-collapsed`): the first build would show for a frame or two. It is usually a written `[n]: click` landing on the word next to an italic click (`**run** _more_`); merge them (`_run more_`) or move the cue to its word.
- **On the cut to the deck**, a deck cue on the same word fires just before the cut, so the deck opens already on that state. `settle=no` fires it on its word instead.
- **More than one deck** needs `deck=<name>` on every cue.
- **`query=`** is appended to the deck URL, for switches a deck reads itself (e.g. `nocap`, for a deck that draws its own caption bar and can hide it).
- The deck shows wherever it is the `active` source, like any other video: `> active deck pip=head pos=br` puts the deck full-frame with the host in a corner.
- **The camera in a hole the slide leaves:** `> active deck pip=head pos=region:host` puts the `head` video in the slide's `<Hole>` or `<Region id="host">`, wherever the slide puts it. `pos=region:*` is whatever hole the current slide has, a `<Hole>` or a `<Region id="host">` (the usual corner when it has none); `pos=region:*?` is the same with no PiP when there is no hole. Another `<Region>` (`captions`, `screen`) is never a hole: the camera goes there only when the cue names it. A `shot … pos=region:screen` plays a clip in the `screen` hole. How a video is built this way: [building-a-video.md](building-a-video.md).
- **Behind the person, in the hole:** a slide's `<Behind>…</Behind>` content sits over the room but under the person, `<Hole cutout>` shows the slide around the person instead of the room (`cutout="26%"`: only above that line, so the head breaks out of a band), and a slide that uses `--face-x`, `--face-y`, `--face-w`, `--face-h` gets the face box of each click in canvas %, to place things by the head with `calc()`. Nothing in the script: the deck says it. Native engine only ([deck-spec.md § Layers in a hole](deck-spec.md#layers-in-a-hole-behind-and-hole-cutout)).

The deck renders on a virtual clock, so every frame is exact however long capture takes, and each click's frames are cached: moving a cue re-captures nothing (or just the clicks it cuts short), and editing one slide re-captures only that slide's clicks. Speaker notes and tooling in the deck folder are ignored. Design and internals: [deck-spec.md](deck-spec.md).

## Word-timed graphics (`KIT`, `graphic`, `beat`)

A `KIT <path>` header names a Remotion kit: a project whose graphics name their moments as beats. A `graphic` cue plays one of them, and `beat` cues put its moments on the script's words, so a new recording re-times the graphic on the next compile.

```
VIDEO main main.mp4
VIDEO head head.mp4
KIT ../launch-kit

**Getting** a **merged** change to production takes a few steps. **Deploy** to dev, and run a **smoke** test. … But it's a **messy CI script**.
> [1]: graphic panel-stages pos=full
> [2]: beat source
> [3]: beat stages
> [4]: beat smoke
> [5]: beat end pad=0
> [5]: shot release-sh.mp4
```

| Cue                    | Does                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `graphic <id>`         | render the kit's graphic `<id>` and play it as an overlay (alpha; `pos=full` covers the frame) |
| `graphic <id> as=shot` | the same, as an opaque shot (code walkthroughs and other full-frame scenes)                    |
| `beat <name>`          | the graphic's moment `<name>` happens on this word                                             |
| `beat end`             | the graphic ends on this word (or give the graphic `dur=`)                                     |

- **A beat belongs to the most recent `graphic` above it**, in any paragraph. Beats it doesn't cue keep the kit's default time; every beat has to land inside the graphic, so a short `dur=` that cuts one off is a compile error, as is a beat name the graphic doesn't have (the error lists the ones it has).
- **Timing is like a deck click.** A beat fires 0.15 s before its word (`pad=-0.15` default); give `beat end` `pad=0` when the next shot starts on the same word, so nothing shows between them. A beat on the graphic's own word lands at its first frame.
- **Rendering** happens at compile: Studio calls the kit's `scripts/render-graphic.mjs` with each graphic's length and beat times, and caches the result in `out/graphics/` by kit contents, graphic and times. Only a graphic whose times or code changed renders again. Without `beat end` or `dur=`, a graphic runs the kit's default length.
- The kit's side: a graphic's props use `beat("<name>")` where they'd have a number of seconds, and its asset lists the default `beats`. `node scripts/render-graphic.mjs --list` prints every graphic with its beats.

## Terminology

A **phrase line** is a contiguous block of spoken transcript text in the audio column. It is the primary timing unit for text rendering. Words in a phrase line appear according to transcript word timings. Line breaks used for formatting do not create phrase boundaries. A phrase line ends at a blank line.

A **script row** is a phrase line together with any visual cue lines that immediately follow it. Visual cues always attach to the phrase line above them. A script row ends when the next phrase line begins.

## Comments

Comments are non-rendering notes for readability or documentation.

```
// This is an audio-column comment
> // This is a visual-column comment
```

Comments have no effect on timing or rendering.

A comment takes a line of its own. A cue line has no trailing comment: text after a cue's arguments is a compile error naming the cue and the stray text, so put the note on a `> //` line above it.

Every verb declares how many positional (not `key=value`) arguments it takes, a quoted argument with spaces counting as one (`title "Rolling Back"`; `title Rolling Back` refuses `Back`): `switch`, `list`, `focus`, `chart` and `photo-card` take 2, `collage` up to 8, `info-card`, `confetti`, `speedometer`, `compare`, `transition`, `jump`, `jump-hold` and `gauge` none, and every other verb 1. The counts are the `positional:` line of each `VERB_REGISTRY` entry (`src/verb-registry.ts`); an alias counts as the verb it resolves to.

## Example 1: TikTok captions + b-roll shots

```
VIDEO host.mp4

The other day, I was watching this video from Dan Toumey about whether
money could buy happiness, and I noticed this **button**.
I click on it, and within **seconds**, I have an entire **summary**.

> [1]: shot ./resources/youtube_ui_button.mp4 pad=-0.2
> [2]: title "Seconds" dur=1
> [3]: img ./resources/summary_screenshot.png dur=1.5
```

- The unquoted lines are the spoken script. That's the timeline.
- Any `**bold phrase**` creates a timing anchor. Anchors are numbered implicitly by appearance order: first bold = `[1]`, second = `[2]`, third = `[3]`.
- Bold only marks a point in time (and, with captions on, underlines the word). All visual treatment is explicit in the quoted lines; a bold phrase no cue uses, said with captions off, does nothing and is a compile warning (`unused-anchor`).
- Without a verb, anchoring a word doesn't change how it looks.
- Backtick markers (`` `word` ``) toggle code-style rendering on caption words (monospace, distinct styling). Like bold/italic, they don't create anchors — they're a display hint.

## Example 2: Multiple actions on one anchor

```
And it's not just **YouTube** doing this.

> [1]: shot ./resources/mkbhd_summary.mp4
> [1]: img ./resources/youtube_button.png dur=1.0
> [1]: sfx whoosh
```

- Any number of actions can attach to the same anchor.
- Actions at the same anchor execute in written order.
- You don't specify timestamps. The compiler uses word-level timings from the transcript to schedule them.

## Anchors

### What anchors do

`**bold**` creates a timing anchor derived from the transcript. Anchors have no visual effect on their own. All visual treatment (`shot`, `img`, `title`, etc.) is explicit in the visual section.

### Anchor types

Three marker types create anchors. They are numbered together and all behave identically for timing; italic also clicks a deck:

| Marker    | Syntax     | Use for                                                                                                                                                            |
| --------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bold      | `**word**` | A time for a cue. With captions on, the word is underlined (caption emphasis)                                                                                      |
| Italic    | `_word_`   | A deck click: in a scene it advances the slide at its first word, with no cue ([Slide decks](#slide-decks)). Cues may attach to it too. Not underlined in captions |
| Underline | `__word__` | A second anchor where a bold range already covers the word (`add-cue` uses it there)                                                                               |

All three support single-word (point) and multi-word (range) anchors. They can be mixed freely and even overlap (see below).

### Point vs. range anchors

Single-word bold like `**button**` creates a **point anchor** — a single timestamp at that word's start.

Multi-word bold like `**roll it back**` creates a **range anchor** — a time range from the first word's startMs to the last word's endMs. Actions bound to a range anchor use the range as their natural duration (instead of the `smartDuration` fallback), unless an explicit `dur=` is provided.

```
**roll it back**
> [1]: title "Rolling Back"
```

The title appears when "roll" is spoken and disappears when "back" ends. No `dur=` needed.

### Overlapping ranges

Anchor markers are independent toggle pairs — they can overlap freely. This is useful when two visual effects need different timing windows that share some words:

```
**here __are some** words__
> [1]: title "Bold Range"
> [2]: img highlight.png
```

Bold covers "here are some" (anchor `[1]`). Underline covers "are some words" (anchor `[2]`). The overlapping region ("are some") belongs to both ranges simultaneously. Each range creates its own anchor numbered in marker-open order.

A single word can even be the first word of multiple ranges:

```
**__word__** rest of the phrase
> [1]: title "word" dur=1
> [2]: img highlight.png
```

Here "word" is anchor `[1]` (bold) and anchor `[2]` (underline).

### Numbering scope

Anchors are numbered per phrase line. Numbering resets at the start of every phrase line. The first bold (or inline rewrite) in a phrase line is `[1]`, the second is `[2]`, and so on. Anchors are numbered by appearance order in the phrase line, regardless of whether they originate from bold markers or inline rewrites. Visual cues under a phrase line refer only to anchors in that line.

```
I clicked the **button**.
> [1]: shot ./resources/click.mp4

Then I saw the **summary**.
> [1]: title "Summary"
```

Both are `[1]` because they belong to different phrase lines.

Bold markers and inline rewrites can be mixed. Numbering follows appearance order:

```
I clicked the **button** and saw [money|💰].

> [1]: shot ./resources/click.mp4
> [2]: title "💰" dur=1
```

`button` is `[1]` (bold), `money` is `[2]` (inline rewrite).

You may optionally write explicit numbers in the audio text for readability:

```
… within **seconds**[1], … **summary**[2].
```

This must match the implied order. It's only for humans.

### Matching anchors to the transcript

Each bold phrase is matched against the word-timed transcript (from Whisper or similar) to find its exact time. Matching rules:

- **Forward-only**: each anchor searches for its phrase starting after the previous anchor's resolved time. This makes repeated phrases deterministic.
- **Case-insensitive**: "Summary" matches "summary".
- **Ignore punctuation**: "button" matches "button." or "button,"
- **Tolerate whitespace differences**: minor spacing differences are ignored.

### Same word anchored twice

Within a single phrase line, the same word can appear as multiple anchors:

```
I have an entire **summary**. Later, I mention the **summary** again.

> [1]: title "Summary" dur=1
> [2]: title "Summary" dur=1
```

Anchor `[1]` binds to the first occurrence of "summary" in the transcript within this phrase line. Anchor `[2]` searches forward from `[1]`'s position and binds to the next occurrence. No disambiguators needed — the forward-only rule makes it deterministic.

### When matching fails

If a bold phrase can't be found in the transcript, the compiler should error (or hard-warn) and report the unmatched phrase with surrounding transcript context.

## Visual verbs

Verbs attach to anchors with the syntax `[n]: verb target key=value...`. The canonical list of verbs and their parameters is the `Action` union type in [`src/types/timeline.ts`](../src/types/timeline.ts) and the verb registry in [`src/verb-registry.ts`](../src/verb-registry.ts).

Available verbs, by what they do:

- footage: `shot`, `sync`, `focus`, `img`, `overlay`, `stack`
- text: `title`, `type` ([editorial type](editorial-type.md)), `stat`, `tag`, `title … style=` ([stat counters, title cards, lower thirds](titles-stats.md)), `name-card`, `lower-third`, `title-card`, `sequence`, `info-card`
- graphics: `photo-card` ([photo cards](photo-cards.md)), `collage` ([image collage](image-collage.md)), `screenshot`, `mark` ([callouts](callouts.md)), `chart` ([charts](charts.md))
- lists: `list`, `LIST`, `list-section-intro`, `definition`, `gauge`, `compare`
- effects and sound: `sfx` ([sound effects](sfx.md)), `jump`, `jump-hold`, `transition`, `confetti`, `speedometer`, `badge`
- the deck verbs `slide`, `step` and `click` ([Slide decks](#slide-decks)), and the kit verbs `graphic` and `beat` ([Word-timed graphics](#word-timed-graphics-kit-graphic-beat))

Four verbs are compiler aliases: `fullscreen` (rewrites to `img pos=full` + `captions off`, or `shot pos=full` for a video file), `card` (rewrites to `img pos=center anim=slide-down`), `lower-third` with `role=` (the native lower third, `tag`) or with `name=` or `title=` (rewrites to `name-card`), and `title` with `style=` (a typed title, [titles-stats.md](titles-stats.md)). The compiler expands them before verb lookup (`VERB_ALIASES` in `src/verb-registry.ts`).

Common timing parameters across verbs: `pad` (shift timing), `dur` (explicit duration). The compiler applies them, not the verb: each verb declares which it takes (`timing` in the registry), the compiler stamps those onto the action after the verb has built it, and a `pad=` or `dur=` on a verb that doesn't take it is a compile warning (`Warning: LIST takes no dur= (ignored)`), never a silent drop.

| Takes       | Verbs                                                                                                                                                                                                                                                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pad`+`dur` | the overlays the planner gives a duration: `shot`, `graphic`, `img`, `overlay`, `name-card`, `lower-third`, `info-card`, `title`, `type`, `chart`, `screenshot`, `mark`, `collage`, `photo-card`, `confetti`, `speedometer`, `title-card`, `sequence`, `compare`, `transition`, `stack`, `jump-hold` (and the aliases `fullscreen`, `card`)          |
| `pad` only  | verbs whose end is someone else's: `LIST`, `list`, `list-section-intro`, `definition`, `gauge`, `sfx`, `sync`, `focus`, `beat`, `jump` (its pop length is the planner's), the deck verbs `slide`, `step` and `click`, and every persistent directive as an anchored cue (`camera`, `active`, `switch`, `captions`, `caption-style`, `theme`, `logo`) |
| neither     | `badge` — it marks a word in the captions and has no time of its own                                                                                                                                                                                                                                                                                 |

Without a `dur=`, a `pad`+`dur` verb runs until the next cue, capped at its own maximum (`title` 3 s, `img` 5 s, …). `name-card`, `lower-third` and `info-card` are the exception: a card holds a fixed 3 s whatever the next cue's timing — the next anchored word is usually under a second away, which is too short for a card to be read, and a long gap would leave it up for the whole cap. Give `dur=` to change it.

A persistent directive takes `pad=` the same way in both of its forms: `> active main pad=-0.2` at block level and `> [1]: active main pad=-0.2` on an anchor both move the cut 0.2 s ahead of the word.

Other `key=value` arguments are the verb's own. A numeric one (`zoom=`, `amount=`, `value=`, `vol=`, `intensity=`, `fade=`) must be a plain number: `zoom=1.5x` or `value=50%` is a compile error naming the verb and key, not a guess.

### `pad` — timing offset

The `pad` parameter shifts an action's timing relative to its anchor. Values are in seconds.

| Syntax         | Meaning                                            |
| -------------- | -------------------------------------------------- |
| `pad=-0.2`     | Start 0.2s earlier                                 |
| `pad=1.5`      | Start 1.5s later                                   |
| `pad=-0.2,0.3` | Start 0.2s earlier, end 0.3s later (range anchors) |

Single-value `pad` applies to both start and end. Comma-separated values set start and end independently (useful for range anchors). Without a `pad=`, an action carries none, except the deck verbs, which fire 0.15 s early by default ([Slide decks](#slide-decks)).

### shot

```
> [1]: shot captures/c10-approve.preview zoom=auto dur=next
> [2]: sync 11.2
> [1]: shot delivery/clips/r12-approve dur=next zoom=2 origin="88% 73%" zoomAt=10.2 pos=region:screen
```

| Argument                           | Does                                                                                                                                                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pos=`                             | where it plays: full frame by default; `region:<id>` puts it in that hole of the deck's slide                                                                                                                        |
| `dur=next`                         | holds until the next shot or camera switch, so nothing else shows between shots. With neither after it, it runs to the end of the video, and the compile warns (`next-runs-to-end`)                                  |
| `zoom=auto`                        | zooms planned from a screen capture's cursor log (`<id>.events.json`; `<id>.zoom.json` overrides)                                                                                                                    |
| `zoom=2 origin="x% y%" zoomAt=<s>` | a fixed push in on that point at the clip's own second `zoomAt`                                                                                                                                                      |
| `focus="x% y%"`                    | which part of the clip a narrower hole keeps (CSS object-position: `0%` keeps the left or top edge, `100%` the right or bottom, default the middle). A 16:9 capture in a 9:16 frame shows about a third of its width |
| `in=slide`                         | pushes the shot before it off to the left instead of crossfading (a pan along the same page)                                                                                                                         |
| `clock=live`                       | the clip runs on the composition's clock (a second camera of the same conversation), cropped to the face unless `focus="x% y%"`                                                                                      |
| `slide=<name>`                     | for a shot of a deck: go to that slide as the shot starts                                                                                                                                                            |

`> [n]: sync <seconds>` on a later word makes the shot above it reach its own second `<seconds>` on that word: `sync 11.2` puts the Approve press in the clip on "approve". Before its first `sync` the shot plays at 1x into it, so it starts that far into the clip (or holds the clip's first frame, when the word comes later than that); between two it holds or speeds up to land on the next; after the last it plays on at 1x. A shot whose start moves (a seam snap, a `pad=`) still lands on its word.

`> [n]: focus x% y%` on a later word slides the shot above it to that crop position over 0.7 s: the frame moves across a capture wider than its hole (`focus 80% 50%` on "the release stopped" pans from a failed stage to the held one). It is `sync`'s twin, for place instead of time.

### Shot return behavior

A `shot` temporarily replaces the primary video. When the clip ends (or `dur` elapses), the renderer cuts back to the primary video at the correct timeline position. Shots do not affect audio — the primary audio track continues throughout.

If multiple shots overlap at the same anchor, they layer in written order (last one on top).

### fullscreen (compiler alias)

Compiler alias for fullscreen b-roll that covers the host video. Expands to `img pos=full` + `captions off`. The fullscreen overlay occludes the video and captions via z-order.

```
> [1]: fullscreen resources/img/screenshot.jpg dur=4
```

The compiler detects the file extension to choose the right action type:

- Image sources (`.jpg`, `.png`, `.gif`, `.webp`) → `img` action
- Video sources (`.mp4`, `.mov`, `.webm`) → `shot` action

Explicit `pos` overrides the default:

```
> [1]: fullscreen resources/img/screenshot.jpg dur=6 pos=center
```

### card (compiler alias)

Compiler alias for overlaying an image beside the host. Expands to `img pos=center anim=slide-down`. The host video stays visible and captions stay on.

```
> [1]: card resources/img/diagram.png dur=3
```

Explicit `pos` and `anim` override the defaults:

```
> [1]: card resources/img/diagram.png pos=right anim=fade
```

### info-card

A themed side card beside the host, in the slot `img pos=left|right` uses: a big icon over a bold title and a muted sub line, or a photo with the icon and title as its caption. It replaces cards that one video hand-built as HTML, screenshotted to PNG and placed with `img`.

```
Like a **queue** ends up retrying something, a **worker** dies and needs to get restarted
> [1]: info-card icon=📬 title="Queues redeliver" sub="*↻* no ack? deliver it again" pos=left dur=5.2
> [2]: info-card icon=⚙️ title="Workers restart" sub="*↻* crashed? start it again" pos=right dur=3.5

I have to catch a plane back to **Toronto**
> [1]: info-card photo=resources/trip/plane.jpg icon=✈️ title="back to Toronto" pos=right dur=1.3
```

- Every field is a `key=value`; there is no positional target (a bare word after the verb is an error). One of `title=`, `photo=` or `icon=` is required.
- `icon=` is an emoji, one of the `title` pill's icon names (`check`, `cross`, `shield`, `lightning`, `warning`, `rocket`) or an image path.
- `sub=` is the small line under the title. `*text*` in it is coloured with the theme's secondary colour (an orange, say, for a `↻`), `_text_` with its accent (blue, for a `→` or `✓`).
- `photo=` makes the card the image, cover-cropped, with the icon and title as a caption over a gradient at the bottom; without a title it's a plain framed photo.
- `pos=` is `left`, `right` (the default) or `center`; `anim=` is `fade` (the default), `slide-down` or `slide-up`, as on `img`.
- Colours come from the theme (`panelBg` for the card, `fg` for the text, `font` for the face), so the same cue matches whatever theme the script sets. The card is 480×330 on a 1920-wide frame and scales with the composition width.
- Holds a fixed 3 s without `dur=`, like `name-card` ([common timing parameters](#visual-verbs)).

### The other verbs

| Verb                                 | Arguments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `img <file>`                         | `pos=` (`full`, `contain`, `center`, `top`, `bottom`, `left`, `right`, `pip-tl`, `pip-tr`, `pip-bl`, `pip-br`), `anim=` (`fade`, `slide-down`, `slide-up`), `zoom=`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `overlay <file>`                     | a video with alpha over the frame; `pos=`. A camera switch ends it, as it ends any graphic over the frame, unless it has `dur=N`: then it lasts its length through the switch (a label laid over a cut). A slide change still ends it |
| `stack <folder>`                     | the folder's images piled up one by one; `bg=`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sfx <name>`                         | a sound effect at the word; `vol=`. A project file, or a built-in library sound mixed under the voice ([sfx.md](sfx.md)); any verb takes `sfx=auto\|off\|<name>`                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `jump`                               | a quick punch-in on the camera (a jump cut's cover); `amount=`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `jump-hold`                          | a punch-in that holds for its `dur=`; `amount=`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `type "<LINE / LINE>"`               | word-timed big type ([editorial-type.md](editorial-type.md)): `style=front` is recommended (all in front, small lines round a big one); without it, the experimental masked layout (`place=`, `in=`, `contrast=`, `glow=navy\|auto\|#hex\|off`, …); its colours and a video-wide glow are the theme's look ([themes.md § Look](themes.md#look))                                                                                                                                                                                                                                                                       |
| `screenshot <image>`                 | an image card over the frame, beside the face ([callouts.md](callouts.md)): `id=`, `place=`, `in=`, `out=`, `size=` (or `auto`), `crop=`, `push=`, `focus=`, `tilt=`, `dim=`, `zoom=off`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `mark <kind>`                        | a hand-drawn `arrow`, `circle`, `underline`, `box` or `highlight` ([callouts.md](callouts.md)): `on=<id>`, `text="…"` (OCR), `rect=`, `to=`, `from=`, `color=`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `stat "<NUMBER>"`                    | a number that counts up beside the person, then its `label=` ([titles-stats.md](titles-stats.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `title "<TEXT>" style=…`             | `chapter`, `terminal`, `stamp` or `later`: the typed-title family ([titles-stats.md](titles-stats.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tag "<TAG / TAG>"`                  | callout chips beside the person; `name=` and `role=` make a lower third ([titles-stats.md](titles-stats.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `photo-card <image> "<LINE / LINE>"` | a still cut into layers by its person matte, the lines marked `behind=` (line numbers) between the photo and the person, under one camera move ([photo-cards.md](photo-cards.md)): `zoom=a..b`, `in=`/`out=` (`zoom`, `whip`, `focus`, `cut`), `depth=` (per-layer parallax), `big=`, `frame=`, `fg=`, `occlude=bold`, `plate=`, `subject=any`, `matte=`, `color=`, `ramp=on\|off\|#hex`, `reveal=depth`; its colours are the theme's look ([themes.md § Look](themes.md#look)). `photo-card @freeze "…"`: the camera's own frame at the cue (`at=` seconds later), frozen and unfrozen (`in=freeze`, `out=unfreeze`) |
| `title "<text>"`                     | a text pill; `pos=` (`left`, `right`, `center`, `top`), `icon=` (`check`, `cross`, `shield`, `lightning`, `warning`, `rocket`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `name-card name="…" title="…"`       | the speaker's name card; `logo=`, `pos=top`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `lower-third "<text>"`               | a one-line lower third; `logo=`, `pos=top`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `confetti`                           | `intensity=`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `speedometer`                        | `value=`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `collage <img> <img> …`              | images popping in round the speaker, behind them, each on the word that names it ([image-collage.md](image-collage.md)): `at=`, `look=flat\|card\|cutout`, `grade=match\|off`, `in=`, `out=`, `place=wide`, `stack=yes`                                                                                                                                                                                                                                                                                                                                                                                               |
| `transition`                         | over a jump cut inside one shot: `type=` (`iris`, the default; `dip`; `gradient`), `colors=`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `list-section-intro "<title>"`       | a full-frame section heading before a list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `chart bar "<A=1 / B=2>"`            | an animated bar or line chart (`chart line`), beside the head or `place=full`; `highlight=` a row on a spoken word (`at=`), data inline or a CSV ([charts.md](charts.md))                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Global directives

A quoted line that does not start with `[n]:` is a directive. Directives set state for the current block and all subsequent phrases until changed.

```
> camera slowZoom amount=0.10
> captions off

The other day, I noticed this **button**.

> [1]: shot ./resources/youtube_ui_button.mp4 pad=-0.2
```

Directives are defined in the `Directives` interface in [`src/types/timeline.ts`](../src/types/timeline.ts). Available directives: `camera`, `captions`, `captionStyle` (via `caption-style`), `theme`, `logo`, `active` (video source for multi-camera), `switch` (camera-switch transition), and `offset` (below). Background color is a theme property (`composition.theme.bg`), not a directive.

### Captions: `captions` and `caption-style`

`> captions off` / `on` turns the word-by-word captions off and on. `> caption-style <tiktok|clean|subtitle>` picks the look, and takes where and how big:

```
> caption-style clean y=72 font=64 width=70 combine=400
> caption-style tiktok plate=dark
> [3]: caption-style clean y=20 font=64 width=70 combine=400
```

| Argument            | Does                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `y=`                | centre of the captions, percent of the frame's height from the top (default: the style's own place near the bottom)                                                                                                                                                                                                                                                                                                   |
| `font=`             | largest type size in px (default: the style's, 56–120)                                                                                                                                                                                                                                                                                                                                                                |
| `width=`            | widest a caption may run, percent of the frame's width (default 85, `subtitle` 70)                                                                                                                                                                                                                                                                                                                                    |
| `combine=`          | the longest a page may span, in ms (default 800): words are added to a page until it would span more than this from its first word, so smaller puts fewer words up at once (400 is one or two)                                                                                                                                                                                                                        |
| `plate=dark\|light` | a rounded box behind each page, sized to its text, so captions stay readable over a slide or recording running under them. `dark` is near-black at 80% with white type; `light` is white at 88% with dark type. The spoken word keeps the accent, darkened on `light` until it reads against white (4.5:1); `clean`'s white active word goes black there. The stroke and shadow are dropped under a plate             |
| `keywords=`         | which words besides `*star*` ones are keywords (below): `bold` (**bold** words), `numbers` (words with a digit), comma-separated, or `off` (default)                                                                                                                                                                                                                                                                  |
| `pop=off`           | keywords keep their colour but don't pop when spoken                                                                                                                                                                                                                                                                                                                                                                  |
| `pos=region:<id>`   | while the deck's slide shows a `<Region id="<id>">`, the captions sit in it: centred in the box, no wider than it, type no taller than two lines fit. On a slide without that region, or while the script has cut away from the deck (`> active head`), they go back to `y=` or the style's place: the captions follow the picture, so one `caption-style` line serves both layouts. A page that starts in the 0.3 s before the region moves (a slide's fade) starts where it moves to. A region no deck has is an error |

**Keywords.** A word or phrase in single stars, `*Kubernetes*` or `*Salt Lake City*`, is a keyword in the captions: it is drawn in the accent from the moment its page shows and pops (up to 1.14×, settling at 1.06×) while it is spoken. Stars make no anchor and don't change the numbering, and a keyword gets no underline. Where captions have keywords and the style's spoken-word highlight is the same accent (`tiktok`, `subtitle`), the other words leave the highlight off, so the accent marks only the keywords. The accent is the theme's, or the project's own with `accent: "#FFC21A"` in `studio.yaml`.

The numbers are plain numbers. Each `caption-style` line is the whole state, like `camera`: an argument it leaves out goes back to the style's default, not to the line before. As a cue on a word it moves or resizes the captions from the next page on, so captions can step out of the way of a layout. `motion frame-use <script> --place captions=67,12@…` says where there is room ([architecture.md § Frame use](architecture.md#frame-use)).

### Camera: `static`, `slowZoom` and the moves

```
> // breathe in and out; the planner picks the cycle and depth from the window's length
> camera slowZoom
> // breathe on a fixed 20 s cycle at exactly 12%
> camera slowZoom amount=0.12 period=20
> // one push in from 1× to 1.15× across the whole window
> camera slowZoom amount=0.15 breathe=off
> // hold still from this word; after a push, this is the pop back out
> [1]: camera static
```

- `amount=` is the zoom depth (0.10 = 10% in). Without `period=` or `breathe=off`, long windows shrink it toward 6% and short ones speed the cycle up; with either, it is used as given.
- `period=` is the breathing cycle in seconds (zoom in and back out once).
- `breathe=off` fits one push to the window: it eases in over the first fifth, then moves at a constant speed until the next camera change, so it is still moving when that change cuts it. A `jump` inside the window punches in on top without restarting the push.
- `just motion zoom-graph <example>` draws the resulting scale over time.

#### Camera moves: `camera push`, `punch`, `vertigo`, `arc`, `pullout`

```
> // a dolly in: the person comes in 15%, the room holds, aimed at the eyes
> camera push
> // on a word: 35% in 8 frames, eased out, motion blurred
> [3]: camera punch
> // a dolly zoom: the person holds, the room comes from 1.6 to 1 over 8 s (start it on a cut)
> camera vertigo over=8
> // the person drifts right and comes in, the room drifts left (start it on a cut)
> camera arc
> // back out from where the move before it ended, eased in and out
> camera pullout over=3
```

Each is a push (`slowZoom breathe=off`) with a 2.5D preset: the person (the recording through its person matte) and the room behind (the recording, with a clean plate of the room where the person is) move as two planes, so a locked-off desk shot reads as a camera moving through the room. Native engine only; Remotion and the native preview draw them as a plain zoom. How it works, what it costs and what it cannot do: [parallax.md](parallax.md).

| Move      | Preset                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| `push`    | `amount=0.15 parallax=1`, eased in, across the window                                                        |
| `punch`   | `amount=0.35 parallax=1.5 over=0.27 ease=out mblur=1`; the room starts at 1.21 so it ends covering the frame |
| `vertigo` | `amount=0 room=1.6,1 ease=inout`                                                                             |
| `arc`     | `amount=0.1 parallax=1 room=1.15,1.15 drift=0.12 roomdrift=-0.06 free=on ease=inout`                         |
| `pullout` | from where the move before it ended (or `amount=` in, 0.2 by default, either sign) to rest, `ease=inout`     |

Every move aims at the eyes (from the face bounds) unless `origin=` says, and moves its origin up as far as it must for the top of the head to stay in frame. A move the mic-arm layer cannot follow (more than 8% further than the person, a parallax over 1, or a room set by hand) leaves it in the room unless `near=auto` says otherwise.

**The way out** ([parallax.md § Exits](parallax.md#exits)). A move holds its framing past its window until the picture changes anyway: a seam, a camera change, a cutaway or a full-frame card, or one in the pause just before the window ends (up to 1 s). The next camera starts there. With no such change within 15 s (`hold=` seconds), it eases back to rest over 1.5 s from the pause the window ends in. A `pullout` after a move is the written way out: `push`, `pullout`, `push` in three paragraphs breathes in and out with no reset. A move that starts magnified (`vertigo`, `arc`, a `pullout` with nothing to continue) off a cut gets a compile warning: the frame jumps there.

| Argument           | Does                                                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `amount=`          | the person's push (a negative one on `slowZoom breathe=off` pulls back; give it a `zoom=` so the frame stays covered)                                                                                          |
| `parallax=`        | 0–2: how much less the room moves than the person. 1 holds the room still; over 1 it recedes as the person comes in; 0 is one plane (a flat move)                                                              |
| `room=a,b`         | the room's own scale at the start and the end, in place of the parallax's (each ≥ 1)                                                                                                                           |
| `drift=x[,y]`      | the person travels this fraction of the frame across the move, the room `1 − parallax` as far; held so neither uncovers the frame's edge                                                                       |
| `roomdrift=x[,y]`  | the room's own travel, in place of `1 − parallax` of the person's                                                                                                                                              |
| `free=on`          | the person's drift is not held to the frame's edge (the plate fills the strip they leave)                                                                                                                      |
| `ease=`            | `in` (ease in, then constant speed: still moving when the window ends), `out` (fast, then settles), `inout`, `linear`                                                                                          |
| `over=<s>`         | the move takes this long from its start, then holds                                                                                                                                                            |
| `hold=<s>`         | how long a move waits past its window for a cut before it eases back out (15)                                                                                                                                  |
| `mblur=<n>`        | motion blur on each plane from its travel in one frame (1 ≈ a 180° shutter): a zoom blur about the eyes for its change of scale, a directional blur for its drift                                              |
| `dof=on\|off\|<n>` | the room out of focus: `on` is a Gaussian sigma of 5 px on a 1080-tall frame, a number sets it (0–40)                                                                                                          |
| `rack=<s>`         | the room starts sharp and goes out of focus over this many seconds from the start of the camera window (needs `dof=`)                                                                                          |
| `near=auto\|off`   | a static object nearer than the person (a mic arm), found on the plate, moves `1 + parallax` as far as the person, in front of them; `auto` when one over 1% of the frame is found, `off` keeps it in the room |
| `origin="x% y%"`   | the point the move scales about (quoted, or `x%,y%`), in place of the eyes                                                                                                                                     |

The depth arguments also go on `camera slowZoom` (breathing or `breathe=off`, which keeps its old 6% push and resets wherever its window ends), as a directive or as a cue; `camera push amount=0 dof=on` blurs the room with no move. A camera window with depth asks compile for the person matte over the stretches it plays and for a clean plate of the room (both cached per recording; the first compile per recording builds the plate, 2–5 min). A recording whose camera moved during the take is drawn flat, with a warning. A block directive and a cue read their arguments the same way (`src/camera-moves.ts`); a move Studio does not know stops the compile.

### Camera switches: `active` and `switch`

```
> // every camera switch after this crossfades over 300 ms
> switch fade 300
> // uses the standing default
> active main pip=head pos=br
> // this cut only
> active main pip=head pos=br anim=push
> // this cut only: hard cut
> active head anim=cut
> // this PiP's entrance and exit only
> active main pip=head pip-anim=none
> // push/slide switches, PiP moves and panel slide-ins after this: no motion blur
> switch push blur=off
> // this cut only: a whip pan, the picture smearing to the left
> active broll anim=whip-left
> // this cut only: a zoom-blur punch through to the slides
> active slides anim=zoom
```

- `> switch <type> [ms] [pip=<anim>] [dir=mirror|vary] [blur=on|off] [flash=<0..1>|off]` is a persistent directive, like `> camera`. `type` is `cut | fade | push | slide | whip | zoom`; `ms` defaults to 300 (`whip` 270, `zoom` 300). Without a `> switch` line every switch is a `cut`, so scripts that never mention it render as before. `pip=` sets the standing PiP animation. `dir=` sets how a bare `push`/`slide` picks its direction: `mirror` (the default) leaves the host one way and comes back the other every time; `vary` turns each round trip a quarter (left, up, right, down, …), the way back still mirroring the way out.
- `whip` and `zoom` smear the cut instead of moving one shot across the other: the outgoing shot speeds up toward the cut (a whip slides a little in its direction, a zoom grows about the face), the incoming one arrives moving and settles, and every frame between is motion-blurred by sub-frame accumulation, with a brief lift toward white early on. `whip-<dir>` names the way the picture moves; a bare `whip` picks it as `push` does. `zoom` takes no direction. `flash=` on `> switch` sets the lift's peak (default 0.3 for a whip, 0.15 for a zoom; `off` is none). `blur=off` leaves only the flash. Drawn by the native renderer; Remotion approximates them. Details and the reference measurements: [transitions.md § Whip and zoom](transitions.md#whip-and-zoom).
- `anim=<type>[-<dir>][:<ms>]` on `> active` overrides that one switch. `dir` is the direction the incoming shot moves: `push-left` pushes the old shot out to the left, the new one entering from the right. A bare `push` or `slide` picks its direction so going and coming back mirror each other: a switch away from the first `VIDEO` (the host) moves left (enters from the right), a switch back to it moves right. `anim=` belongs to its own line: a switch a `LIST … active=` makes uses the standing default.
- **An anchored switch lasts only as long as its anchor.** `> [1]: active head` holds from the bold word (or bold run) to its end, and then the standing source comes back: the last block-level `> active`. That return is a switch of its own, even when it returns to the same video, so a camera move restarts there and a `type` or overlay held past the anchor spans a cut (lint: `transition-sync-early`). To keep a source through the rest of the block and beyond, use the block-level form, `> active head anim=cut`.
- `pip-anim=<scale | fade | slide | none>` on `> active` overrides that PiP's entrance and exit. The default is `scale`: the PiP grows from 0.85 to 1 about its corner while fading in over 300 ms, and does the reverse over 250 ms on exit. The PiP animates only when it really appears or disappears: an entry boundary it carries across (a camera or layout change under it) doesn't re-trigger it, and a list or panel that suppresses it makes it leave and come back.
- A transition is centred on the cut, from `cut − ms/2` to `cut + ms/2`, so the cut stays on its anchor word. `fade` crossfades; `push` moves both shots together, the new one pushing the old one out; `slide` brings the new shot in over the old one, which stays put. A switch into or out of a split layout still uses the split's own ease; the transition applies to the source change only. A deck change on the cut to the deck fires 800 ms before it ([slide decks](#slide-decks)), which covers a transition of up to about 1.2 s; longer ones land on an unsettled slide.
- The PiP stays out of a non-cut switch: it leaves before the switch starts and arrives after it ends, so the person is never on screen twice. `> switch … pip-ms=200` sets the PiP's entrance/exit length (default 300 in, 250 out); `pip-gap=100` adds space between the PiP and the switch (default 0; negative overlaps them).
- A jump cut inside one shot (baked into the source video, so there are no frames past it to crossfade) takes the `transition` verb instead: `> [n]: transition type=dip dur=0.4` fades to black and back, darkest at its midpoint, so pad it to centre on the cut. `colors=` sets the colour; the other types are `iris` and `gradient`.
- **Motion blur** is on by default for everything that moves: a `push` or `slide` switch, the PiP's entrance and exit (`scale`, `slide`), and a list panel's slide-in. Each moving frame is blurred along its direction of travel by an amount set by how far it moves that frame, so a 300 ms push (ten frames, up to a third of the frame each) reads as motion rather than steps; still frames, fades, and the frames before and after a move are untouched. `blur=off` on `> switch` turns it off for everything after that line (`> switch push blur=off` … `> switch push` to turn it back on); there is no per-cut override.

`> offset <ms>` shifts every anchor after it by that many milliseconds (either direction, `> offset 0` to reset), for a stretch where the transcript's timing runs early or late.

A non-persistent verb written as a bare cue (`> title "Chapter 2"`, no `[n]:`) fires at the first word of the next phrase.

The flatten pass emits directive changes as verb actions in the actions array (e.g., `{ verb: "camera", startMs: 5000, preset: "slowZoom" }`). No separate directive structure survives into the timeline.

## Example 3: List panel via `LIST` verb

```
This creates possibilities for **internal platforms**,
**self-service portals**, and **custom deployment workflows**
that simply aren't possible **any other way**.

> [1]: LIST "Checklist" side=right style=check
> [1]: list "Internal Developer Platforms"
> [2]: list "Self-Service Portals"
> [3]: list "Custom Workflows"
> [4]: list "Endless Possibilities"
```

- `LIST` is a verb on an anchor. It opens a list panel for its phrase.
- Parameters: `side=` (`left`, `right`, `center`, `top`), `size=` (`compact`, a floating card, the default; `full`, a flat panel with the video split off beside it; `gradient` or `gradient-light`, the video moved to the other side with a gradient over its edge), `style=` (`bullet`, `blur`, `check`, `cross`), `layout=` (`vertical`, `grid`).
- The planner auto-derives the video layout (split) from the `side` parameter.
- Each `list` action defines an item that appears when its anchor is spoken.
- List items persist after appearing.
- `pad=` on `LIST` moves the panel's opening (the planner takes the earlier of it and the first item's lead); `pad=` on a `list` item moves that item's reveal. `LIST` takes no `dur=` — the panel ends with its range anchor, its `LIST end` marker, or its last item — so a `dur=` on it warns.
- Lists are scoped to a single phrase — no cross-phrase state, no cleanup needed.

## Example 4: Definition verb

```
You've heard of this **blameless** postmortems.
> [1]: definition "Blameless Postmortem" source="Google SRE"

Every failure is a chance to make the next deploy **safer**.
> [1]: definition
```

- The `definition` verb renders a definition card with heading, body text (word-by-word reveal), and optional source attribution.
- Full-screen overlay — occludes video and captions via z-order.
- The first phrase carries parameters (heading as target, `source=`). Subsequent phrases repeat bare `definition` to continue the run.
- The planner groups consecutive definition actions into a single definition-run entry.

## Example 5: Gauge verb

```
If you're aiming for **high** or **elite** status in **deployment** rates...
> [1]: gauge
```

- The `gauge` verb renders a deployment frequency chart with animated line and speedometer.
- Split-layout overlay — the planner emits a split video entry (host video on right) for the gauge's time window.

## Example 6: Title-card verb

```
**Automated Quality Gates**
> [1]: title-card "Automated Quality Gates"
```

- The `title-card` verb renders fullscreen text centered on the background with a spring entrance animation and decorative rings.
- Full-screen overlay — occludes video and captions via z-order.
- Duration comes from the range anchor (the bold text span).
- Background color comes from the theme (`composition.theme.bg`).
- Useful for section title cards between content segments.

## Example 7: Sequence verb

```
And together, they can make your code **safer**, less **stressed**, move **faster**.
> [1]: sequence "Safer Code"
> [2]: sequence "Less-Stressed Team"
> [3]: sequence "Move Faster"
```

- The `sequence` verb renders chain items with arrows on a dark panel, revealing one at a time.
- Full-screen overlay — occludes video and captions via z-order.
- Multiple sequence actions on the same phrase group into a single overlay — items build up as a chain with arrow separators.
- Duration comes from anchors (bold words). Each item reveals when its anchor word is spoken.
- Background color comes from the theme (`composition.theme.bg`).

## Example 8: Compare verb

```
**You want it to run in minutes and not in hours.**
> [1]: compare left="Minutes ✅" right="Hours ❌"
```

- The `compare` verb renders two side-by-side cards with a "VS" badge.
- Full-screen overlay — occludes video and captions via z-order.
- Left and right card content comes from the `left=` and `right=` parameters.
- Duration comes from the anchor (bold text span).

## Example 9: Badge verb

```
And together they form the **DORA** metrics.
> [1]: badge resources/img/dora-logo.png
```

- The `badge` verb attaches a small inline image to the anchored word in captions.
- The image appears anchored next to the word when it's spoken.
- Useful for logos, icons, or small graphics that should appear inline with caption text.

## Example 10: List parameters

List items support additional parameters:

```
> [1]: LIST "Checklist" side=right style=check active=head
> [1]: list "First Item"
> [2]: list "Second Item" reveal
```

- `active=` on `LIST` sets which video source plays during the list panel (multi-camera).
- `reveal` on a `list` item marks it to animate in at its anchor timestamp (default: items appear with the panel).
- `logo=` on `name-card` and `lower-third` adds a small logo image.

## Inline text rewrites

Inline rewrites modify what text is displayed on screen while preserving timing from the spoken transcript.

### Syntax

```
[spoken|shown]
```

This is equivalent to bolding `spoken` (creating an anchor) and replacing its display text with `shown`. The compiler handles this directly — no separate verb needed.

- `spoken` is aligned to the transcript for timing.
- `shown` is what appears in captions, big text, list panels, etc.
- Timing always comes from the original spoken transcript, never from the replacement text.

### Rewrites create anchors

An inline rewrite creates an anchor just like `**bold**` does. You can stack additional actions on it:

```
And the thing about [money|💰] is that you don't own it.

> [1]: title "💰" dur=1
> [1]: sfx cha-ching
```

Anchor `[1]` gets the `text.replace`, the `title`, and the `sfx` — all at the timestamp of "money" in the transcript.

### Example: word to emoji

```
And the thing about [money|💰] is that you don't own it.
```

Spoken word: "money". Displayed: 💰. Timing: exact timestamp of "money" in the transcript.

### Example: dropping filler

```
The thing is, [you know|] I was convinced we could make AI safe.
```

Empty replacement. The spoken words still exist for timing alignment, but nothing is displayed for them. Captions appear cleaner without breaking timing.

### Example: multiple rewrites in one line

```
And the thing about [money|💰] is that [you know|] you don't own it.
```

The compiler creates two anchors: `money` → anchor `[1]` with display text `💰`, `you know` → anchor `[2]` with empty display text. Each rewrite is positional — tied to that occurrence in the transcript.

### Positional guarantee

Inline rewrites are not global search/replace. They apply only to that occurrence at that position in the transcript.

```
[money|💰] is not the same as money.
```

Only the first "money" becomes 💰. The second "money" is unaffected.

### Interaction with verbs

Rewrites operate on the display text stream, so they work with every verb and caption style:

- Caption styles (`tiktok`, `clean`) — caption text is rewritten
- List panels (`LIST` verb) — list item text is rewritten (if sourced from the line)
- Definition verb — body text is rewritten

## Complete example

A full script using shots, rewrites, and a list section:

```
VIDEO ./host.mp4

The other day, I was watching this video about whether
[you know|] **money** could buy happiness,
and I noticed this **button**.
> [1]: sfx whoosh
> [2]: shot ./resources/youtube_ui_button.mp4 pad=-0.2

I click on it, and within **seconds**,
I have an entire **summary**.
> [2]: img ./resources/summary_screenshot.png dur=1.5

Isn't this really bad for creators?
That was my first thought. Why would a platform want to
cannibalize their own creators?

The platform is [actually|] **helping** creators reach
people who would never click.
> [1]: title "Helping" dur=1

// Feature list

This creates possibilities for **internal platforms**,
**self-service portals**, and **custom workflows**
that simply aren't possible **any other way**.

> [1]: LIST "Checklist" side=right style=check
> [1]: list "Internal Developer Platforms"
> [2]: list "Self-Service Portals"
> [3]: list "Custom Workflows"
> [4]: list "Endless Possibilities"

So yeah, check out the **link** in the description.
```

## Asset paths

In a project with `studio.yaml`, a media name resolves from the project root: as written, else under `media/`, with the extension optional (`shot captures/c08-pr-fix.merge` is `media/captures/c08-pr-fix.merge.mp4`). A folder with `script.md` (the older layout) resolves paths relative to the script file, like Markdown image links.

```
> [1]: shot ./resources/youtube_ui_button.mp4
> [1]: img ./resources/ui/button.png dur=1.2
```

- Use `./` and `../` relative prefixes.
- Use forward slashes.
- Quote paths containing spaces: `"./resources/my file.mp4"`.

## Open questions

Design questions about what specific inputs should produce. These are unresolved — current behavior is noted where applicable.

### Explicit caption control under full-screen overlays

Full-screen overlays (title-card, definition, sequence, compare) occlude captions via z-order — no explicit suppression needed. But what if the author wants captions visible on top of a full-screen overlay?

**Question:** Should `> captions on` force captions above a full-screen overlay? That would require the planner to emit caption entries at a higher z-index for that window. Current behavior: captions are simply occluded by higher layers.
