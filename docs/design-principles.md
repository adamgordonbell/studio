# Design Principles

## Philosophy

Video post-production is a compilation problem. You take a recording, decide what should appear on screen and when, and produce a final artifact. The industry solves this with timeline GUIs — drag clips, nudge keyframes, click through menus. That works for film. But for the exploding category of talking-head content — marketing explainers, tech demos, code walkthroughs, YouTube videos — the decisions are structural, not painterly. You're not color grading a sunset. You're saying "show the screenshot when I say this word, put a list panel next to me when I explain these three things, and caption everything."

Those decisions belong in a text file. A source file you can read, diff, version, and compile deterministically. The spoken words *are* the timeline — bold a word and you've created a timing anchor, precise to the millisecond, derived from the audio transcript. The author never thinks in frames or timecodes. They think in words.

The pipeline exists to lower that human-readable script into pixels through a series of representations, each more concrete and less expressive than the last. Three stages, strict boundaries, no backflow.

```
script.md + transcript → [compile] → timeline → [plan] → composition.json → [render] → frames
```

Each stage consumes the abstractions of the one before it and produces something the next stage can process without understanding where it came from. A deck adds one step between compile and plan, `materialize`, which turns the timed slide and click cues into a video track; to the planner it is footage like any other ([deck-spec.md](deck-spec.md)).

## Drawn things in the deck, the camera in the script

What is *drawn* (lists, titles, cards, diagrams, code, mock UI, and the layout itself: where the camera and the screen capture sit) is a Slidev slide. What needs the video's pixels, words or timing (the cut, which source is live, the camera's framing and zoom, screen-capture zooms and sync, captions) is the script's. The script says *when*, on words; the slide says *what it looks like*. How a video is built this way: [building-a-video.md](building-a-video.md).

## Upstream of the script: the layers

The three-stage pipeline above starts at a recording and its cut. Getting there is its own sequence, and the same rule holds: each layer reads only the one before it, and nothing reaches back.

```
recording → Descript (the cut) → studio pull (recording + keep ranges + words) → repeatable fixes → Studio (render)
```

- **Edits happen in Descript, never on a video file.** Anything that changes what is kept (cuts, word swaps, re-timing) goes into the Descript composition, so it stays the one true edit. Studio reads the cut as keep ranges (`<Track>.edits.msm`, pulled again on each compile when it changed in Descript) and plays the recording through them. It never writes the cut.
- **Fixes to the recording are repeatable and recorded.** Enhanced sound (`studio audio`) and a completed head (`prep headroom`) replace the recording's sound or picture, and the take record (`take:` in the cut's `project.yaml`) says what was done, so nothing is done twice and a new recording can be treated the same way. The colour grade and teeth whitening are not fixes to the file: the renderer applies them ([architecture § Grade](architecture.md#grade)).
- **The render reads the recording.** No intermediate copy is cut, shifted or graded ([architecture § Proxies](architecture.md#proxies)).

Practical consequence: a re-cut in Descript costs one compile; the script and deck cues are carried across by reconciling words (`motion reconcile`), not by re-editing video.

## The compiler: facts, not decisions

The compiler's job is to merge structure with timing. It takes the script (what the author wrote) and the transcript (word-level timestamps from audio) and produces a flat timeline of timed facts: here are the words and when they're spoken, here are the visual actions and when they fire, here are the directive changes and when they take effect.

The compiler resolves *references* into *values*. An anchor like `> [1]: shot demo.mp4` means "when the first bold word on this line is spoken." The compiler finds that word in the transcript, reads its timestamp, and stamps `startMs: 4230` directly on the action. The indirection is consumed. Downstream stages never chase references.

**What the compiler does not do** is make visual decisions. It doesn't know what a "title card" looks like. It doesn't decide whether captions should be on or off during a particular overlay. It doesn't resolve theme names to colors. It doesn't compute video layout. If the script says `> theme corporate`, the compiler emits `{ atMs: 5000, set: { theme: "corporate" } }` — the name, not the resolved values. If the script says `> [1]: gauge`, the compiler emits the action with its timing. What a gauge *is* visually is not the compiler's concern.

This boundary is the reason the visual vocabulary can grow without bound. A new panel type — a chart, a diagram, a split-screen comparison — requires zero compiler changes. The compiler parses the verb name, resolves the timing, passes through the payload. It doesn't need to understand what it's passing through.

The compiler's output is two flat arrays sorted by time: tokens (words with timestamps) and actions (visual events and directive changes with timestamps). Directives (camera, captions, theme, etc.) are emitted as verb actions in the same actions array — no separate directive structure. No hierarchical structure survives. The script has paragraphs and line breaks because humans write that way, but the timeline is flat because time is flat. Downstream stages walk arrays, not trees.

## The planner: the compositor

The planner is where every visual decision gets made. It takes the flat timeline and produces a composition — a self-contained description of the final video as a stack of z-ordered layers with timed entries. Think of it as generating an After Effects project file programmatically.

```
composition
  theme: { fg: "#fff", bg: "#3D2B5F", accent: "#7c3aed", font: "Montserrat" }
  layers:
    ├── audio:    host audio
    ├── layer 0:  video        [full 0–15s] [left:50% 15–19s] [full 19–30s]
    ├── layer 2:  shots        [demo.mp4 5–8s]
    ├── layer 3:  images       [chart.png 10–13s]
    ├── layer 5:  list panels  [list-panel 15–19s] [gauge 20–25s]
    ├── layer 7:  captions     [page 0–3s] [page 3–7s] ...
    ├── layer 8:  full-frame   [title-card 3–7s]
    ├── layer 9:  pip
    └── layer 10: mask
```

The planner works in passes, and the ordering is the design. First it resolves all the overlays — every action becomes an entry on the appropriate layer. Then it paginates captions from the token stream. Then — and this is the crux — it computes the video state track.

**The video layer is derived, not authored.** The planner has already resolved every overlay, so it knows what's on screen at every moment. It walks time and asks: given what's visible right now, what should the host video be doing? If a list panel needs a split layout, emit a split video entry. If a title card covers the full frame, the video keeps playing underneath but is simply occluded by z-order. If nothing special is happening, continue full-frame with zoom breathing.

This is the key architectural idea: **z-order replaces visibility logic.** The system never "hides the video" or "turns off captions." Overlays sit on higher layers and visually cover what's beneath them. A title card on layer 8 naturally occludes captions on layer 7 and the video on layer 0. No suppress/restore state machine. No imperative show/hide toggles. Just the painter's algorithm — later layers paint over earlier ones.

After planning, no script-level concept survives. No directives, no action references, no anchors. The composition is fully resolved — theme is concrete colors, not a name; video layout is explicit entries, not inferred from context; captions are pre-paginated pages, not a token stream. The planner consumes all upstream abstraction and leaves behind a document that can be rendered with zero interpretation.

The type system reflects the two kinds of entries. **Structural entries** (video, audio, captions, mask) are fully typed because they have cross-layer implications — video layout depends on active overlays, audio timing is independent of video, captions have pagination contracts. **Overlay entries** (title cards, list panels, gauges, confetti, speedometers) are generic — a component name and a bag of props. Adding a new overlay means writing a React component, registering it, and writing the planner mapping. No type changes to the composition schema. The structural core is stable; the visual vocabulary is open-ended.

### The planner as constraint solver

The script format is intentionally sparse. `> [1]: title-card "Automated Quality Gates"` says *what* to show and *when* (anchored to a word). It says nothing about how it enters, how long the entrance takes, what spring tension to use, whether it slides or fades or scales. The author shouldn't have to say any of that. They're writing a script, not programming an animation.

The composition, on the other hand, must be fully specified — every entry needs concrete props that a component can render without guessing. The gap between what the author wrote and what the renderer needs is the planner's entire problem space. The script is a constraint specification. The planner is a constraint solver that produces a complete, visually polished composition satisfying those constraints while making choices a human editor would approve of.

That gap has layers to it:

**Structural resolution** — computing things that have one right answer given the inputs. Video layout from active overlays. Caption pagination from a token stream. Theme names to colors. End times from durations and padding. This is deterministic: given these inputs, there's one correct output.

**Default filling** — choosing sensible values for everything the author didn't specify. A title card needs an entrance animation, a duration for that animation, a font size, padding. A list panel needs lead time before the first item, trail time after the last, item spacing, reveal style. These defaults should be *good* — not just "something works," but the thing a skilled editor would choose in the common case. Concrete defaults, parameterize when needed.

**Variety and anti-repetition** *(not built)* — the decision layer that makes output feel crafted rather than generated. If a video has three title cards and they all fade in identically, it looks mechanical. A human editor would vary them — first one slides up, second irises in, third scales from center. Not randomly, but with awareness of what came before. The planner has the global view to do this. It sees all the entries it's about to emit, and it can distribute styles across them.

This last category is something *only* the planner can do. A component can't — it only sees its own props for a single time window. The compiler can't — it doesn't know what a title card looks like. The author *could* spell it out (`> [1]: title-card "Text" enter=iris`), but they shouldn't have to for the common case. The planner sits at the right level of abstraction: it has all the actions, all the timing, all the context, and it's producing the final visual spec.

The variety rules would form a policy layer in the planner. Not built: the planner uses static defaults, and the author specifies variation explicitly when needed. (A deck gives variety another way: each slide is designed, not parameterised.)

- **Transition cycling** — rotate through entrance/exit styles so adjacent same-type entries don't repeat. Title cards cycle through slide/iris/scale. List panels alternate reveal direction.
- **Timing variation** — slightly vary entrance durations so things don't feel metronomic. Not random — proportional to content length or distance from the previous instance.
- **Layout awareness** — if two images appear close together in time, alternate their positions rather than stacking them in the same spot.
- **Density response** — in a dense section with many overlays, tighten transitions and reduce flourishes. In a sparse section, let things breathe with longer entrances.

The escape hatch is always explicit props. If the author writes `> [1]: title-card "Text" enter=iris dur=0.8`, the planner respects that and doesn't override it. Heuristics fill gaps; explicit instructions take precedence. The author has full control when they want it and good defaults when they don't.

## The composition: the API boundary

The composition is the critical seam in the system. Everything above it — the script format, the compiler, the planner — is one way to *produce* a composition. Everything below it — the renderer, the component library — is one way to *consume* a composition. Neither side knows about the other.

This means the renderer is a **frontend-agnostic video engine**. The markdown script pipeline is the first frontend. It shouldn't be the last. A Descript-style cut editor could produce compositions by letting users drag clips on a timeline — each cut emits a video entry with a different `sourceStartMs`. A template system could produce compositions by filling in theme colors and text from a form. A programmatic API could produce compositions from data — generate a video for every customer, every quarter, every metric. All of them target the same composition format and get the same renderer, the same component library, the same output quality.

This is the design test for every feature: **if it only makes sense for the script pipeline, it doesn't belong in the renderer or the composition format.** Script-specific concepts (anchors, directives, bold markers, phrase structure) must be fully consumed by the compiler and planner. Nothing script-shaped leaks into the composition. If you find yourself adding a field to the composition that only the script planner would ever set, that's a sign the abstraction is wrong — either the field belongs in the planner's internal state, or the composition format needs a more general concept that other frontends would also use.

The composition format describes video structure: layers, timed entries, component names, props, theme values. These are concepts any video editor understands. That's the point.

## The renderer: dumb playback

The renderer receives a composition and produces frames. That's it. Loop layers in z-order. Find active entries at the current time. Wrap each in a Remotion `<Sequence>` with the correct from/duration. Look up the component by name in a registry. Pass props. The orchestrator is small and should stay that way.

The renderer doesn't know about scripts, transcripts, verbs, directives, or anchors. It doesn't scan anything to determine "what should be on screen right now" — that question was fully answered upstream and baked into the layer structure. The renderer's only job is to iterate a pre-computed schedule and dispatch to components.

Components own everything about their own presentation. Enter/exit transitions, spring physics, word-by-word caption reveals, zoom breathing — all internal to the component, driven by `useCurrentFrame()` and the static props the composition gave them. The orchestrator never tells a component *how* to animate. It says "you exist from 3000ms to 7000ms with these props" and the component handles the rest.

This is the React component model applied honestly. Components are self-contained, independently testable, and composable. The composition describes *what* and *when*. Components decide *how*.

The native engine keeps the same split with different parts: `evaluate()` asks each component's TypeScript for its draw ops at a time, and the Rust renderer draws the ops without knowing what a component is.

## Why three stages

The pipeline is a lowering sequence. Each stage drops the abstractions of the one before it and produces a more concrete representation:

- **Script → Timeline**: drops parsing structure, keeps timing. References become values.
- **Timeline → Composition**: drops directives and actions, keeps layers. Decisions become entries.
- **Composition → Frames**: drops structure entirely, keeps pixels.

This is the same pattern as a programming language compiler (source → IR → machine code), and for the same reasons:

**Inspectability.** Each intermediate representation is a JSON file you can read. When a caption appears at the wrong time, you look at `timeline.json` to see if the compiler got the timing right, then `composition.json` to see if the planner paginated it correctly. You don't debug pixels.

**Bounded blast radius.** A new visual effect touches the planner (mapping) and a component (rendering). Not the compiler. A change to how word timing works touches the compiler. Not the renderer. The stages are isolated by their contracts.

**Extensibility without accretion.** The compiler doesn't grow as visual effects are added. The renderer doesn't grow as the script language gains features. Each stage's complexity is proportional to its own concerns, not the system's total complexity.

**Frontend portability.** The composition is frontend-agnostic. The script pipeline is one producer; a GUI editor, a template system, or a programmatic API could be others. The renderer doesn't care who produced the composition.

**Renderer portability.** The composition is also renderer-agnostic. It's a data structure describing layers, timing, and props. Two engines render it: the native renderer (`evaluate()` lowers it to a draw list that Rust + Skia draws) and Remotion (React components). That works because the composition doesn't encode React concepts — it encodes video structure.

The alternative — a monolith that reads the script and directly produces frames — is what every "simple" video tool starts with. It works for one video style. Then you add a second style and the conditionals start. Then a third and the interaction bugs start. The pipeline exists to make the 15th visual effect as easy to add as the first.
