# Folded Source Timeline — spec

A web view for **seeing the edits** in a Descript composition: you hear the composition exactly as it plays, but the view *folds the removed material back in* as grey waveform so the eye gets a strong indication of how chopped-up the edit is. A provenance/context view, **not** a DAW.

Companion: [coordinate-system.md](coordinate-system.md) (the three clocks — read first), [ui-data-mapping.md](ui-data-mapping.md), [resolved-project-diagram.md](resolved-project-diagram.md). Model reference: [the four layers](document-format.md). Built on the existing `cli/view-waveform.ts` (`descript view`) which already resolves a project, fetches audio via `downloadMediaAudio`/`AudioFetcher`, and renders RMS waveforms.

## The idea in one line

**Audio = composition time** (plays the edit, skipping cuts). **Visual = a folded axis** that re-inserts the cuts as grey waveform inline. The ear hears the edit; the eye sees what it threw away.

## Clocks (and why the view-x is a 4th, derived axis)

Per `coordinate-system.md` there are three clocks:

| Clock | Where | Role here |
|---|---|---|
| **Source time** | `AlignmentWord.startTime`, track `audioSegment.offset` | ground truth; bottom Source-Context lane |
| **Sequence time** | combined-ref `audioSegment.offset` | for our bounced-combined episodes, sequence == source (1:1) |
| **Composition time** | walking comp taus, accumulating `duration` | what playback follows |

The folded timeline introduces a **fourth, derived axis — view-x** — which is *neither* composition time nor the source lane's clock (the clip's ref clock: sequence time in an ordinary project): kept segments and visible-cuts take **duration-proportional** width, while collapsed-skips / source-changes / jumps take **fixed** marker width. All four are kept explicit and mapped by functions (below); we never assume one global axis.

## Data: derive segments from resolved taus (no `Clip` shim)

We do **not** introduce a separate `Clip` type — it's a lossy re-encoding of a tau. We derive segments directly from the resolved composition's `superTau.taus`, preserving `mediaRefId / gain / speed / text / flags`.

### Step 0 — filter (critical)

Drop non-audio structural taus before deriving segments:
- empty/whitespace text (`text.string.trim() === ""`) with `offset ≈ 0` and no meaningful audio — one long interview has **52** of these; unfiltered, each fakes a backward `jump`.
- taus with no `audioSegment` / no `mediaRefId` (~54 in the same project) unless `gain === 0` (those are real silence spacers — see below).

After filtering, genuine backward jumps in a normal edited episode are ~0.

### Segment types

```ts
type ViewSegment =
  | { type: "kept";          tauId; sourceId; sourceStart; sourceEnd; outStart; outEnd; gain; speed; text; playable: true }
  | { type: "struck";        tauId; at; drawn; text; playable: false }           // struck clip: no composition time; `drawn` is only its room on screen
  | { type: "silence";       outStart; outEnd; playable: true }                 // gain===0 spacer: plays as silence, no waveform
  | { type: "visible-cut";   sourceId; sourceStart; sourceEnd; playable: false } // small removed gap, shown as grey waveform
  | { type: "collapsed-skip";sourceId; sourceStart; sourceEnd; duration; playable: false }
  | { type: "source-change"; fromSourceId; toSourceId; playable: false }
  | { type: "jump";          sourceId; fromSourceTime; toSourceTime; playable: false }
```

### Derivation rules (adjacent real taus A → B)

1. Every real tau → **kept** (or **silence** if `gain === 0`).
2. Same `sourceId`, source gap `g = B.sourceStart − A.sourceEnd`:
   - `0 < g ≤ threshold` → **visible-cut** over `[A.sourceEnd, B.sourceStart]`.
   - `g > threshold` → **collapsed-skip**.
   - `g < −ε` (backward, post-filter) → **jump**.
3. Different `sourceId` → **source-change**. (Real for us: that project uses **2** sourceIds — the combined sequence plus a per-track ref.)

`threshold` (an option of `deriveViewSegments`, `lib/fst/derive-segments.ts`), UI control: **1s / 3s / 5s / 10s / 30s**. Raising it reveals more grey cut waveform; lowering it collapses more gaps into skip markers.

> **speed detail to confirm against `build-composition-edits.ts`:** whether `audioSegment.duration` is output- or source-duration when `speed ≠ 1`. For `speed === 1` (the overwhelming majority) source-span == output-span; handle the `≠1` case explicitly once confirmed.

## Mapping functions (`lib/fst/layout.ts`, unit-tested)

```ts
layoutSegments(segs, { pxps, collapse }): { layout, totalPx }   // one { x, w } per segment
compToX(view, t): number                  // playable seg → x, -1 on a miss; discontinuous across cuts (playhead hops)
compToXClamped(view, t): number           // a miss takes the nearest playable edge
xToComp(view, px): number | null          // null over removed material
xToCompHeld(view, px): number             // every x maps; holds over removed material (drags)
segAtX(layout, px): number                // which segment, or -1
```

`view` is anything with `segs` and `layout`; the editor passes its view slice. Kept / silence / visible-cut are `durationSeconds * pxps` wide, and a struck clip `drawn * pxps`, in either view. A collapsed-skip scales with zoom between 22 and 150 px; source-change / jump are 44 px. With collapse on, everything removed has no width. Accumulate left→right.

## Rendering

**Top — Folded Source View** (composition, with cuts re-inserted):
- `kept`: normal waveform, full opacity (tinted by speaker, like the crosstalk viz).
- `silence`: flat lane, faint, duration-width.
- `struck`: as `silence`, labelled so, as wide as the clip would be if it played. The playhead steps over it.
- `visible-cut`: waveform of the *removed* source region, greyed/muted — **selectable, not a blank gap**.
- `collapsed-skip`: fixed-width marker `⋯ 2m41s skipped ⋯`.
- `source-change`: fixed-width marker labeled with the target source (e.g. `narration.wav`).
- `jump`: fixed-width `↩ jump` marker.
- Composition-time labels at **kept-segment boundaries** (non-uniform ticks) — *not* a uniform global ruler (view-x ≠ comp time).

**Bottom — Source Context** (the selected/current segment's origin):
- source filename / `sourceId`, a window on the clip's ref clock (or full source) with the selected `[sourceStart, sourceEnd]` highlighted, and a live source playhead during playback.
- Works for both `kept` and `visible-cut` selections (a grey cut shows where the omitted audio lived).

## Playback

- Playhead advances in **composition time**, through `kept` + `silence` only.
- Crossing a cut: the playhead **instant-hops** across the grey visible-cut / marker width (it didn't play — truthful over a fake sweep).
- Interactions:
  - click `kept` → select + show source context below.
  - click `visible-cut` → select the omitted audio + show its source context.
  - double-click `visible-cut` → audition just that removed region.
  - normal play skips cuts; a scrub/inspect mode may let the cursor enter cuts.

## Navigation

- **Endless horizontal scroll**, **virtualized**: lay out all segment x-positions once, render only segments intersecting the viewport (an hour scrolls off-screen without dying). Fixed viewport canvas + `scrollX` offset — *never* one giant canvas (browsers cap width ~32k px).
- **Zoom is continuous** (revised 2026-06-23): `pxps` (px-per-second) is a free float driven by **modifier+scroll, anchored at the cursor**; plain scroll pans — the two are deliberately separate gestures. The 3 discrete presets remain as quick jumps. Continuous zoom turned out cheap and is what prototype users reach for; the earlier "skip it" call was wrong.
- **Audio + peaks fetched per window** (as `viz.py` does), not the whole hour at once → live compositions work, memory bounded.
- **Amplitude autoscale**: waveforms normalize to the loudest peak *in the visible window* (per-window, not per-clip — preserves Host-vs-Guest relative loudness). The fold lane and the source-context lane share the scale.
- **Auto-scroll follows the playhead** during playback, with a toggle to detach for inspection.

## Loading a composition

Entry point (the spec proposed extending `descript view`; it became its own command):

```
descript fst <project> [--comp <name>] [--port 8772]
```

- Resolve the project (live via `ProjectStore` + `downloadMediaAudio`, exactly the `loadLiveProject()` path already in `view-waveform.ts`).
- Select the composition by name (substring match); list compositions if ambiguous.
- Its taus reference the combined sequence mediaRef(s); source audio for both kept waveform and visible-cut waveform comes from those refs via the `AudioFetcher`.
- Offline, for tests: `--offline <doc.json.gz>` serves a saved document instead of a live project ([fst-offline-plan.md](fst-offline-plan.md)).

## Non-goals (for the read-only port; later milestones)

- Trim handles on cut boundaries (drag to adjust adjacent clip source start/end, regenerate segments).
- Any mutation of the live document. (Since built; see "Status" below.)
- VAD / multi-coarseness energy as a shared artifact (the bigger layer this port sets up but does not build — see "Where this is going").

## Acceptance criteria

- Single source, small cuts → top shows kept waveform + grey waveform for removed cuts.
- Raising the reveal threshold exposes more grey; lowering collapses more into skip markers.
- Normal playback skips grey cuts; audio matches the composition.
- Selecting a kept clip *or* a grey cut updates the lower Source Context to the right source range.
- Large gaps render as compact skip markers, not huge empty timelines.
- A clip from another source renders a `source-change` marker.
- Source / composition / view-x mapping is explicit and unit-tested; whitespace taus are filtered at step 0.
- The view loads a named composition live via `descript fst <project> --comp <name>`.

## Status

Built. `descript fst <project> [--comp <name>]` runs `cli/fst-serve.ts`, which loads the project live through `ProjectStore` and serves the UI itself; the browser client is `client/`, and the pure segment derivation and layout are `lib/fst/` (unit-tested). The design started as a standalone Python prototype outside this repo; the sections above are its spec, and a few places still name the prototype's scripts (`fst.py`, `viz.py`, `cutviz.py`).

What differs from the read-only spec above:

- **The waveform is peaks, not RMS.** The lane draws min/max per bin from raw samples (`lib/audio/wav-peaks.ts`), which shows clicks and edge artifacts at seams. RMS from `lib/audio` is still what cut decisions (snap, seams, lint) read.
- **Kept clips are coloured by speaker.** `/blendpeaks` returns per-bin min/max plus each track's energy fraction, and the line blends each mic's colour by who is louder.
- **Gaps can collapse.** A toggle shrinks removed gaps to zero width, which is how Descript plays the cut.
- **It edits.** The view is no longer read-only: trims, cuts, redacts, restores and spreads go through `lib/fst/edits.ts` → `applyEdits` → `ProjectStore`, with a problems panel driven by the lint rules ([fst-triage-design.md](fst-triage-design.md)), an audition range ([audition-design.md](audition-design.md)), edit history and revert ([edit-history-design.md](edit-history-design.md)) and an offline mode for tests ([fst-offline-plan.md](fst-offline-plan.md)).

Not built: the shared analysis artifact below.

## Where this is going (the architecture, so we stop rebuilding)

The recurring pain — every viewer recomputes loudness/speech from WAVs in its own language (peaks in `fst.py`, RMS in `view-waveform.ts`, keep-floor in `cutviz.py`/`viz.py`, snap-RMS in the build) — is fixed by **one versioned analysis artifact per source, computed once, read everywhere**, *not* by picking a language. Producers stay where the math is pleasant (**Python**: multi-coarseness RMS, VAD, attribution, the crosstalk FIR gate — crosstalk does **not** move); consumers read the artifact (**TS**: build, lint, seams, and these viewers). Coarse RMS finds phrase edges, fine finds word edges (one fine array + pooling, not N stored levels). VAD segments + word alignment together enable speech-vs-non-lexical (laughs, an "uh" the STT missed) and "is this token in the clear" (movable/removable). That's M2; this port is M1 and deliberately sets it up without blocking on it.

### The envelope — planned, not started

> **Nothing here is built yet.** The point is to converge what already exists rather than grow a third cache.

**What exists today — two parallel caches, both per-source, one redundant:**

1. **RMS cache** (`lib/audio/audio-energy.ts`, the canonical decision signal). `.rms` file = 8-byte header (`hz`, =100) + a `Float64Array` of RMS, **one value per 10 ms window (100 Hz)**, sum-of-squares→sqrt, ffmpeg-decoded once. Keyed two ways: by Descript `assetGuid` (`<guid>.rms`, ~5-min chunks) and by local-file identity (`file-<path+size+mtime>.rms`). **Read by** `remove-continuers`, the `tau-overhang` lint rule, `seam-analysis`, `compute-speed-edits`, `compute-trim-edits` — i.e. it is *the signal the edit pipeline already cuts on*.
2. **Raw-peaks cache** (`lib/audio/wav-peaks.ts`). `peaks-<key>.16000.f32` = **the entire source re-decoded to mono 16 kHz f32 (~654 MB/source)**, kept only so `/peaks` and `/blendpeaks` can recompute min/max per request via byte-range reads. Heavy and redundant.

**The move: one per-frame envelope, extending #1, retiring #2.** Per 10 ms frame store `[min, max, rms]` (or `[min, max, sumsq]`; ideally **f32**, halving today's Float64). From the single envelope:
- **viewer waveform peaks** = pool min/max (coarser bin: min-of-mins, max-of-maxes — exact);
- **build/lint RMS** = pool sumsq (`sqrt(Σsumsq/Σcount)` — exact). Same physical signal the pipeline already cuts on, so the "draw one signal, decide on the same one" worry dissolves — it *is* `audio-energy`'s output;
- **multi-coarseness / "bucketed"** = pooling from the one fine array, **not** N stored levels;
- **per-track speaker blend** = define the envelope per-track (per-file `.rms` already is), combine on read.
- Size: a 2.8 hr source as `[min,max,rms]` f32 @ 100 Hz ≈ **12 MB** vs 654 MB.

**Costs to go in eyes-open:**
- **Format migration.** Current `.rms` is RMS-only Float64; adding min/max (and going f32) invalidates existing `.rms` files and touches `audio-energy.ts`'s reader/writer **and every consumer's indexing**. Version the header.
- **Playback is separate.** The envelope can't reconstruct audio — `/audio` + `/audition` read the **WAV directly** (random-access, the soundfile approach), so the envelope is purely analysis/visual; the WAV stays the audio store. (This also kills the first-load ffmpeg pre-decode stall — see the "internal vs ffmpeg" note: sources are already `pcm_s16le`, so a small WAV reader random-accesses them with no pre-decode.)
- **Resolution floor.** 100 Hz (10 ms) ≈ 1 px at the 90 px/s max zoom — fine for now; if it looks blocky go 5 ms (~24 MB) or let ultra-zoom windows read raw WAV directly (hybrid).
- **Producer language.** Min/max+RMS envelope is trivial in TS (one pass) and keeps the viewer self-contained; heavier VAD/attribution stays Python. The envelope format must be writable/readable from both. Crosstalk FIR gate does **not** move.
