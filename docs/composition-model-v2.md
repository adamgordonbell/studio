# Composition Model

## Guiding principle

Model the data like After Effects — layers, time windows, z-order, entries with props. Render with React/CSS strengths — components own their own animation, theme via CSS variables, spring physics via Remotion hooks.

The planner is the compositor. The renderer is the playback engine. The composition is the project file.

## The pipeline

```text
script.md + transcript + video files + face data
  → [compile]     → timeline.json
  → [materialize] → deck videos (only when a VIDEO is a deck)
  → [plan]        → composition
  → [render]      → frames
```

Each stage lowers the representation and drops upstream concepts. The compiler merges script structure with transcript timing. The planner resolves all visual decisions. The renderer just plays.

## 1. Inputs

Four inputs feed the pipeline: script.md ([msm-spec](msm-spec.md)), transcript.json (word-level timing from audio), video file(s), and face detection data (per-frame bounding boxes from the video).

The script format and transcript format don't change. One input change:

- **`> bg` directive is removed.** Background color is a static theme property on the composition (`composition.theme.bg`). Components that need a background (list panels, title-cards) read it from the theme via CSS variable (`var(--bg)`). No per-section color changes — one background color for the whole video, set by the theme.

## 2. Compiler output: timeline.json

The compiler merges the script with the transcript into timed facts. It does parsing, word-level sync, and timing resolution. No visual decisions, no defaults, no layout logic.

The output is flat lists, all ordered by time:

```typescript
interface Timeline {
  durationMs: number;
  videos: Record<string, string>; // named video sources (name → path)
  mask?: string;
  tokens: Token[];
  actions: FlatAction[];
  phraseBreakMs: number[]; // end-of-phrase timestamps — captions must not span these
}

interface Token {
  text: string;
  startMs: number;
  endMs: number;
  displayText?: string;
}

interface ActionTiming {
  startMs: number;
  endMs?: number;
  dur?: number;
  padStart?: number;
  padEnd?: number;
}

/** Flat action — timing resolved inline, no anchor indirection. */
type FlatAction = ActionTiming & {
  verb: string;
  [key: string]: unknown;
};
```

Actions carry their timing inline — the compiler resolves anchor references to concrete timestamps. No indirection for the planner to chase.

All actions use a single generic shape (`FlatAction`): a verb string, resolved timing, and a bag of verb-specific fields. Typed `Action` variants exist in the compiler's internal representation but are flattened into the generic shape by the flatten pass. Directive changes (camera, captions, theme, etc.) are emitted as verb actions in the same array — e.g., `{ verb: "camera", startMs: 5000, preset: "slowZoom" }`. No separate `DirectiveChange[]` exists.

The compiler resolves `> [1]: verb` (first bold word on this line) to the word's `startMs`. Range anchors resolve to `startMs`/`endMs`. The anchor indirection is consumed during compilation — no anchor array survives into the output.

Adding a new verb means: register it in `src/verb-registry.ts`, add a React component, write the planner mapping. No type changes needed — it flows through generically.

### What the compiler does NOT do

- **No implied directives** — `title-card` doesn't mean "hide the video." That's a planner decision.
- **No defaults** — no `captionStyle: "tiktok"` on every phrase. If the script doesn't say it, it's `undefined`.
- **No theme resolution** — emits the theme name (`"corporate"`), not resolved colors.
- **No layout decisions** — `hideVideo` and `videoLayout` don't exist in `ScriptDirectives`. Those are planner concerns.

### Phrases dissolve completely

Phrases are a parsing artifact — the compiler uses them internally because sequential word matching naturally works line-by-line. But no phrase concept survives into the output. Tokens and actions are all globally timed. Directive changes are emitted as verb actions in the actions array. If something downstream ever needs "where did the script have line breaks," that's a debug/inspector concern, not a pipeline concern.

## 3. Compiler internals

The compiler's internal representation stays phrase-shaped — it's a natural consequence of how the parser emits rows and how transcript sync works (sequential word matching with a cursor). A flatten pass at the end converts `Phrase[]` → `Timeline`.

### What the compiler does

1. **Parse** `script.md` via PEG grammar → AST (blocks, rows, cues, directives)
2. **Sync** words to transcript tokens (word-level timing from audio)
3. **Resolve anchors** — `> [1]: verb` means "first bold word on this line." The compiler finds that word's timing and stamps `startMs` directly on the action. A range anchor (a multi-word bold phrase) resolves to `startMs`/`endMs`. No anchor array survives — indirection is consumed here.
4. **Resolve directives** — accumulate `> camera`, `> captions`, `> theme`, `> logo`, `> active` as they appear. Track changes per phrase.
5. **Flatten** — concatenate per-phrase tokens into one flat list, resolve anchors to timestamps, diff directives against previous phrase and emit changed values as verb actions (e.g., `{ verb: "camera", startMs, ... }`). Output: `Timeline`.

### The flatten pass

`flatten()` at `src/compiler/flatten.ts` takes the resolver's internal `Phrase[]` and produces the flat `Timeline`:

- **Tokens**: concatenate all phrase tokens. Already globally timed, no reindexing.
- **Actions**: resolve anchors to get `startMs`/`endMs`, strip anchor references, copy verb-specific fields. Collect into flat array.
- **Directive changes**: diff each phrase's directives against the previous phrase's. Emit a typed verb action (e.g., `{ verb: "camera", startMs, ... }`) only for keys that changed. Tracked keys: `camera`, `captions`, `captionStyle`, `logo`, `themeName`, `active`, `switch`.

### What stays

- `> offset` handling (timing shift during word matching)
- `> camera`, `> captions on/off`, `> theme name`, `> logo`, `> caption-style`, `> active`, `> switch` — emitted as verb actions in the actions array
- The `fullscreen` alias's `captions: off` — that's explicit script intent, not verb-implied
- All verb/action parsing and anchor resolution
- Word-to-transcript matching

### Gotcha: the `fullscreen` alias

`fullscreen` is a compiler alias for `img pos=full` + `captions: off`. The `captions: off` is explicit intent (the author chose fullscreen knowing it covers captions), so it stays as a verb action emitted by the compiler. This is different from verb-implied `captions: off` on title-card (which is a planner/z-order concern).

## 4. Planner output: composition.json

The planner reads `timeline.json` plus video metadata (face samples, dimensions) and produces a composition — a self-contained description of the final video as a stack of timed layers.

```typescript
interface PlanInput {
  timeline: Timeline;
  faceSamples?: FaceBoundsSample[];
  width: number;
  height: number;
}

planComposition(input: PlanInput): Composition
```

The composition:

```text
composition
  theme: { fg: "#fff", bg: "#3D2B5F", accent: "#7c3aed", font: "Inter" }
  layers:
    ├── audio:    host audio    [host.mp4 0s–30s]
    ├── layer 0:  video         [full 0s–15s] [left:50% 15s–19s] [full 19s–30s]
    ├── layer 2:  shots         [shot demo.mp4 5s–8s]
    ├── layer 3:  images        [img chart.png 10s–13s]
    ├── layer 4:  overlays      [overlay effect.webm 12s–15s]
    ├── layer 5:  list panels   [list-panel 15s–19s] [gauge 20s–25s]
    ├── layer 6:  titles/misc   [title "CFR" 20s–23s] [confetti 25s–27s]
    ├── layer 7:  captions      [pages 0s–3s] [pages 3s–7s] ... [pages 55s–60s]
    ├── layer 8:  full-screen   [title-card "DORA" 3s–7s] [sequence 40s–45s]
    ├── layer 9:  pip, transitions [pip 30s–40s] [iris 19s–20s]
    └── layer 10: mask          [mask 0s–30s]
```

### Types

```typescript
interface Composition {
  durationMs: number;
  width: number;
  height: number;
  theme: ResolvedTheme;
  layers: Layer[];
}

interface Layer {
  name: string;
  zIndex: number;
  entries: LayerEntry[];
}

interface EntryTiming {
  startMs: number;
  endMs: number;
}
```

### Two-tier entries

Same idea as compiler actions. Structural entries are typed because the renderer or other layers depend on them. Overlay entries are generic and self-contained.

```typescript
// Structural entries — typed because cross-layer implications
type StructuralEntry =
  | EntryTiming & { component: "video";   props: VideoProps }
  | EntryTiming & { component: "audio";   props: AudioProps }
  | EntryTiming & { component: "caption"; props: CaptionProps }
  | EntryTiming & { component: "mask";    props: MaskProps };

// Overlay entries — generic, self-contained
interface OverlayEntry extends EntryTiming {
  component: string;
  props: Record<string, unknown>;
}

type LayerEntry = StructuralEntry | OverlayEntry;
```

**Structural entries** (video, audio, captions, mask) are typed because they have cross-layer implications — video layout depends on what overlays are active, audio and video can have independent timing, captions have suppression windows. The type checker catches misuse.

**Overlay entries** (title-card, list-panel, gauge, confetti, speedometer, etc.) are generic. Adding a new overlay means: add a React component, register it, write the planner mapping. No type changes to the composition.

### Entry props

Entry props are static — they don't change over the entry's lifetime. But they can describe dynamic behavior: `{ enter: { type: "slide", durationMs: 500 } }` tells the component how to animate its entrance. The composition says *what* transition to use; the component knows *how* to perform it.

Per-frame animation (spring physics, word-by-word caption reveals, zoom breathing) happens inside components using `useCurrentFrame()` and the entry's static props. The composition doesn't contain keyframes — React/Remotion handles animation natively.

### Transitions

Components own their default transitions. A list-panel slides in, the video component animates between layouts, a title-card fades in — all built into the component with sensible defaults, no props required.

The planner doesn't need to reason about transitions in the common case. When the video state track emits adjacent entries with different layouts (full → split → full), each entry's component handles its own enter/exit animation by default.

Entry props *can* override the default: `{ enter: { type: "slide", durationMs: 300 } }` replaces the component's built-in transition. But this is the exception — most entries just use the component's default.

### Source time vs composition time

Every entry has `startMs`/`endMs` — when it appears in the output. Video and audio entries also carry an optional `sourceStartMs` — where in the source file to start playing.

For our script-driven pipeline with one uncut recording, source time and composition time are the same (or offset by a global constant — the current `> offset` directive). For cut-down editing (removing ums, cutting dead air), each entry references a different section of the source:

```typescript
// Cut-down interview: removed 5s–8s from source
video layer: [
  { startMs: 0,    endMs: 5000,  component: "video", props: { src: "a.mp4", sourceStartMs: 0 } },
  { startMs: 5000, endMs: 12000, component: "video", props: { src: "a.mp4", sourceStartMs: 8000 } },
]
```

The renderer doesn't know anything was cut. It plays source frames starting at `sourceStartMs` for each entry's duration.

That is how a Descript cut plays: its video, PiP and mask entries are split at the keeps, each piece pointing into the recording. Its sound is not split: one audio entry plays the cut's pre-cut file (`audio/cut-<hash>.wav`), joined exact to the sample, from its start ([architecture § Compile](architecture.md#compile)).

### Video and audio

Video and audio are separate layers. They usually come from the same source file and share timing, but their timing is independent — this is what makes J-cuts, L-cuts, and multi-camera audio routing possible.

```typescript
// Simple case: one recording, video and audio in sync
{ name: "host-video", zIndex: 1, entries: [
  { startMs: 0, endMs: 30000, component: "video",
    props: { src: "host.mp4", layout: "full", zoom: { type: "breathe", periodMs: 12000, amount: 0.10 } } }
]},
{ name: "host-audio", zIndex: -1, entries: [
  { startMs: 0, endMs: 30000, component: "audio", props: { src: "host.mp4" } }
]},
```

Multi-camera: two video layers, choose whose audio plays by which audio layer has entries.

```typescript
// Multi-camera: showing cam B but playing cam A's audio (better mic)
{ name: "cam-a-audio", zIndex: -1, entries: [
  { startMs: 0, endMs: 30000, component: "audio", props: { src: "a.mp4" } }
]},
{ name: "cam-b-video", zIndex: 1, entries: [
  { startMs: 0, endMs: 30000, component: "video", props: { src: "b.mp4", layout: "full" } }
]},
```

### Z-order

Layers are z-ordered. The renderer paints them in order — no runtime z-order logic. Z-indices are static per layer, assigned by the planner. Overlays on higher layers visually cover lower layers (video, captions) without any hide/suppress mechanism.

### Theme

Theme is static metadata on the composition — resolved color/font values, not a theme name. The renderer provides these via CSS variables or React context. Components use `var(--accent)` naturally. Background color is a theme property.

```typescript
composition.theme: {
  fg: "#fff", bg: "#3D2B5F", accent: "#7c3aed", secondary: "#...",
  primary: "#...", panelBg: "rgba(...)", titleBg: "#...", titleText: "#...",
  font: "Inter"
}
```

### Zoom

Zoom is a property of video layer entries. Each entry carries zoom state for its time window (breathing params, static zoom). The component evaluates breathing math per-frame from static props — local computation, no external lookups.

### Captions

Captions are a layer. Each entry carries pre-paginated pages with token timing. The component handles word-by-word reveals internally using `useCurrentFrame()`. Explicit `> captions off` directives produce gaps in the caption layer.

## 5. Planner internals

The planner transforms `timeline.json` (flat lists, anchor-referenced) into `composition.json` (timed layers, self-contained). After planning, no script-level concept survives.

### Processing order

The planner works in passes. Order matters — later passes depend on earlier ones.

1. **Resolve action end times.** Actions already carry `startMs` from the compiler. Apply `dur`/`padStart`/`padEnd` offsets to compute `endMs` for actions that don't have one. All actions get both start and end — no "start-only" concept in the output.

2. **Emit overlay layers.** Each resolved action becomes an entry on the appropriate layer (z-index from verb registry).

3. **Group list segments.** `LIST` + `list` actions in the same scope are collected into a single list-panel entry. Panel lifetime is derived from item reveal times (lead before first item, trail after last), or from a range anchor if provided. Also groups `list-section-intro` entries.

4. **Group verb runs.** Consecutive `definition` actions are collected into a single `definition-run` entry. Consecutive `gauge` actions become a `gauge-run` entry. The run spans from first to last action in the group.

5. **Group sequences.** Consecutive `sequence` and `compare` actions are collected into composite entries spanning their time windows.

6. **Paginate captions.** Walk tokens chronologically, group into visual pages. Emit caption layer entries. Gap the caption layer where `> captions off` is set or where text-channel overlays are active (auto-suppression via `occupies` channels).

7. **Compute video state (the derived pass).** This is the key step. The planner has all overlay layers resolved, so it knows what's on screen at every moment. It walks time and emits video layer entries:
   - Default state: full-frame with zoom breathing
   - When a split-layout overlay is active (list panel, gauge): emit a split video entry for that window
   - When `> active` changes: switch to the named video source
   - Face bounds are aggregated from face samples over each video entry's time window

8. **Compute zoom.** Breathing segments with phase continuity, jump events that interrupt breathing. Zoom state is stamped as props on video entries from step 7.

9. **Resolve theme.** Look up the theme name from `theme` verb actions, resolve to concrete color/font values, set as `composition.theme`.

10. **Emit audio.** One audio entry per video source spanning its duration. Simple — audio just plays.

11. **Emit mask.** If a foreground mask video exists and any overlay uses `bg=blur`, emit scoped mask entries for blur intervals only (not full-duration).

### The video state track in detail

This is the hardest part of the planner. The video layer is derived from everything else.

```text
Overlays resolved (from steps 2–3):
  title-card 3s–7s       (covers video via z-order, no layout change)
  definition 8s–14s      (covers video via z-order, no layout change)
  list-panel 15s–21s     (needs split: video left 50%)
  image 22s–26s          (covers video via z-order, no layout change)

Video layer output:
  [0s–15s:  full, zoom breathing]
  [15s–21s: left:50%, face-centered]
  [21s–30s: full, zoom breathing]
```

The video plays continuously. Overlays cover it via z-order — the planner doesn't need to create gaps or hide the video. It only emits new video entries when the **layout** changes (split for list/gauge, back to full when they end).

Today this logic happens per-frame in `getEffectiveDirectives()`, scanning all phrases and actions every frame. The composition model pre-computes it once.

### List segments

A `LIST` action opens a panel. Subsequent `list` actions add items with reveal times. The planner collects these into one list-panel entry:

- **Panel start**: first item's `revealMs` minus lead time, or range anchor start
- **Panel end**: last item's `revealMs` plus trail time, or range anchor end
- **Video layout**: the list's `side` prop determines the split — planner emits a corresponding split video entry for the panel's time window

### How directives dissolve

Directives are a script-level concept. The planner consumes them and produces layer entries — after planning, no directive survives.

| Script directive           | Becomes                                    |
| -------------------------- | ------------------------------------------ |
| `> camera slowZoom`        | Video layer entry with zoom props          |
| `> captions off`           | Gap in caption layer (explicit suppression) |
| `> theme corporate`        | Resolved theme values on the composition   |
| `> logo path.png`          | Mask layer entry props                     |

`hideVideo` and `videoLayout` don't exist as directives in the timeline — they're planner-derived from overlay analysis.

### Z-index assignment

The planner assigns z-indices using a base stacking order:

```
z  0: video               host video (full, split, multi-camera), or the deck
z  2: shots               b-roll video clips (shot verb)
z2.5: region PiP          the camera in a slide's hole, in the slide's plane
z  3: images/stacks       static images, image stacks (img, stack verbs)
z  4: overlays            transparent video overlays (overlay verb)
z  5: split-layout panels list panels, gauge, name-card, lower-third
z  6: inline overlays     title pills, confetti, speedometer; a deck's over pass (<Over> content)
z  7: captions            paginated caption pages
z  8: full-screen         title-card, definition-run, sequence, compare, list-section-intro
z  9: pip, transitions    the corner PiP; iris, gradient wipes
z 10: mask                foreground person cutout (VP9+alpha, during bg=blur)
```

Full-screen overlays sit above captions, so they occlude them naturally — no `captions: off` logic needed for verb-implied suppression. Captions sit above split-layout panels, so they're readable during lists and gauges. The video plays underneath everything.

When overlays overlap in time (title + confetti both active), they're on separate z-indices so the right thing is on top — same as arranging layers in After Effects.

### Occlusion and claims

Two mechanisms keep overlays from fighting:

- **Z-order** handles visual occlusion — full-screen overlays on layer 8 naturally cover captions on layer 7 and video on layer 0. No hide/suppress logic needed.
- **`occupies` channels** handle semantic conflicts — verbs declare which channels they claim (e.g. `["text"]` for title-card, `["text", "layout"]` for list panels). The planner uses channel occupancy to auto-suppress captions during text-heavy overlays and to derive video layout from layout-channel occupancy.

The only verb-implied behavior beyond z-order is **split layout**: list and gauge verbs need the video to physically resize, which the planner resolves by emitting split video entries for that time window.

## 6. Renderer end state

The renderer receives `composition.json` and produces frames. It is a generic playback engine — no knowledge of scripts, phrases, verbs, or directives.

### What it does

1. **Set theme.** Read `composition.theme`, set CSS variables (or React context). Done once.
2. **Loop layers.** Iterate `composition.layers` in z-order.
3. **Find active entries.** For each layer, find entries where `startMs <= currentTimeMs < endMs`.
4. **Render as Sequences.** Wrap each active entry in a Remotion `<Sequence>` with the correct `from` and `durationInFrames`. Look up the component by `entry.component` in the registry. Pass `entry.props`.

That's it. The renderer is ~50 lines of orchestration.

### What it does NOT do

- Know about phrases, anchors, or script structure
- Scan arrays to find "current phrase" or resolve directives per-frame
- Decide timing, layout, or visibility — those are all in the composition
- Have special cases for specific verbs in the orchestrator
- Compute z-order — layers are already ordered

### Components

Each component receives its props and `useCurrentFrame()` for animation. Components own their own enter/exit transitions, spring physics, and internal timing. The orchestrator never tells a component how to animate — it just says "you exist from here to here with these props."

The component registry maps `entry.component` strings to React components. For structural entries, TypeScript narrows props automatically. For overlay entries, the component validates its own props at the React level.

## Verification

- `just typecheck` — types pass
- `npx vitest run` — tests pass
- `just motion compile <example>` — inspect timeline.json
- `just motion filmstrip <start> <end> <example>` — visual comparison against reference
- `just motion render <example>` — full render
