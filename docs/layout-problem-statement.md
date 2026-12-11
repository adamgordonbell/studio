# Overlay Layout: Problem and Design Direction

> **Status: problem statement and proposed design. The layout solver in sections 6 and 9 is not built.** Section 1 describes how overlays are placed today. A deck as the frame ([building-a-video.md](building-a-video.md)) avoids much of this, since the slide owns the layout.

Motion Script overlays — lists, titles, captions, images, gauges — each position themselves independently with hardcoded offsets. This works at 1920×1080 but breaks at other aspect ratios, requires manual per-component fixes for vertical video, and can't coordinate placement across overlays.

## 1. The problem

### How overlays position themselves today

The planner makes five kinds of spatial/temporal decision today. Everything else is left to each renderer component independently.

**What the planner controls:**

1. **Video splits (layoutClaim).** When a list panel or gauge run is active, it claims part of the screen and the video reshapes to fill the remainder. A list with `side=right` produces `{ side: "left", widthFrac: 0.4 }` — the video gets 40% on the left, the list occupies the right 60%. Only two overlay types produce claims: lists and gauges.

2. **Caption suppression.** Overlays that occupy the "text" channel (titles, lists, sequences, compare cards) automatically suppress captions during their time range. This is collision avoidance — if a text-heavy overlay is showing, captions would compete for attention.

3. **Layout handoff.** When two layout-claiming overlays appear within 3 seconds of each other, the first extends to meet the second so the video doesn't briefly flash back to full-screen. Temporal gap-bridging that makes transitions feel intentional.

4. **PIP suppression.** Fullscreen overlays, list-section-intros, and any active layout split suppress the picture-in-picture head cam. The PIP would overlap or distract.

5. **Face sampling.** The planner samples face bounds at each video interval's midpoint and passes them to the renderer. The renderer uses these to compute `object-position` CSS, shifting the video crop so the face stays visible when the video is squeezed into a split.

**What the planner doesn't control:**

- **Where overlays sit on screen.** The list panel knows it goes left or right. The title pill sits at `bottom: 120`. The name card goes bottom-left. Captions sit at `bottom: 275`. Each component has its own pixel offsets.
- **How overlays adapt to frame size.** Some components read `useVideoConfig()` and switch behavior below 800px. Others don't. GaugeRun uses `740×440px` regardless. PanelOverlay uses `top: 200, edge: 40` always.
- **Whether overlays collide with each other.** Two overlays on the same layer at the same time both render — no avoidance. The script author prevents this by not writing overlapping directives.
- **Whether overlays collide with the face.** Captions at `bottom: 275` work when the face is in the upper half of a 1080p frame. In vertical, the face fills most of the frame and captions land on the forehead.

### The dimension-awareness gap

| Component | Adapts to frame size | Method |
|-----------|---------------------|--------|
| TitleCardOverlay | Yes | `fitText(width * 0.85)` |
| DefinitionRun | Yes | All sizes relative to width/height |
| Speedometer | Partially | Size from height, labels hardcoded |
| ListPanel (Full/Top) | Partially | Reads width/height, font/padding hardcoded |
| TitlePill | Partially | `width < 800` branch with different constants |
| NameCardOverlay | Partially | `width < 800` branch, different layout |
| ImageStack | Partially | Card from `min(w, h)`, offsets hardcoded |
| ListPanel (Compact) | No | Fixed 540px |
| GaugeRun | No | Fixed 740×440 chart |
| LowerThirdBanner | No | Fixed 48px font, 56px logo |
| PanelOverlay | No | Fixed top=200, edge=40 |
| CaptionPhrase | Partially | Font scales with width, position uses height ratio |

The "partially" cases are the most telling. Each required manual intervention to work in vertical — `width < 800` checks added component by component. Each new aspect ratio would require another round of per-component fixes.

### What goes wrong

**Horizontal to vertical conversion** requires:
1. Manually changing `side=right` to `side=top` on every LIST directive
2. Adding `width < 800` code paths to every renderer component that overflows
3. Adjusting caption position with a height ratio that's a rough guess
4. Hoping overlays don't land on the face — no mechanism to check

Each fix uses its own magic numbers. The list panel's `side=top` is a script-level decision. The pill's font reduction is a renderer-level `width < 800` check. The caption's position is a `height * 0.12` heuristic. No unified model.

**Overlays don't coordinate in space.** The planner coordinates overlays in time (handoff, caption suppression) but not in space. Two title pills active simultaneously stack on top of each other because they both use `bottom: 120`. A list panel on the right and a title pill at bottom-center may or may not collide depending on the list's width.

**The face is invisible infrastructure.** Face bounds influence video cropping but nothing else. Captions, pills, name cards all position themselves without knowing what they'll obscure.

**Variety requires manual work.** Lists alternate left and right by explicit script authoring (`side=left` then `side=right`). Title pills always appear at bottom-center. The planner doesn't contribute variety; it executes what's written. For vertical, where there's only one sensible option (`side=top`), variety within the current model is impossible.

## 2. What the planner already does well

These examples show the pattern a layout system would generalize — the planner making multiple coordinated decisions from a single piece of script intent.

**Layout handoff bridging.** Two list panels 2 seconds apart — the planner extends the first to meet the second so the video doesn't flicker back to full-screen. Nobody writes that in the script.

**Caption suppression during lists.** When a list is showing text items, captions automatically turn off. The script author doesn't think about this. Occupancy-based collision avoidance, already working.

**PIP suppression during splits.** When a list claims the right 60% and the video shrinks to 40%, the PIP disappears. The planner makes that call based on what's spatially active, not explicit script instructions.

**List panel ↔ video split coordination.** A list with `side=right` triggers: video reshapes to 40%, face-tracking crop keeps the speaker visible, the split releases 500ms early so the video expands under the exit animation. Three coordinated decisions from one directive.

**Zoom suppression during splits.** Camera zoom only applies at full-screen. During a split, the planner switches to face-based crop. The script says `camera slowZoom` globally; the planner knows when to apply it vs when something else is more appropriate.

**Window boundaries as guardrails.** The handoff system bridges gaps between overlays but not across camera cuts or source changes. The planner balances "make it smooth" against "respect editorial intent."

**List section intros as full-screen interrupts.** Transitioning between rounds, the `list-section-intro` takes over the full screen, suppresses PIP and captions. One verb triggers a coordinated spatial takeover.

The common thread: the planner's best work is when the script says "show a list on the right" and the planner handles video reshape, face crop, PIP removal, caption suppression, zoom switching, and transition timing.

## 3. What a layout-aware planner could do

**Image placement avoiding the face.** The planner sees the face position and docks the image to the opposite side. Today the script author makes that call manually.

**PIP scaling by aspect ratio.** The PIP is 21% of output width. At 1920px that's a tasteful corner thumbnail. At 604px the face reads differently. The planner could decide "in vertical, skip PIP and use a top/bottom split because the face deserves real estate."

**Automatic list side alternation.** Two consecutive lists get opposite sides without the script author writing `side=left` then `side=right`. The planner alternates automatically, or picks the side opposite the face.

**Title pill position cycling.** Three title pills rotate through bottom-center, bottom-left, bottom-right instead of all landing at the same spot.

**Badge placement around active overlays.** A badge logo goes on the side opposite the active list panel — near the video, not buried under the list.

**Face-aware caption zones.** In vertical, captions sit below the face's chin. In horizontal with PIP, captions use the entire lower third. Same caption, different placement, from the same constraint: "don't cover the face."

**Speech-paced image stacks.** Image cycling paced to speech rhythm rather than a fixed clock — hold an image during a long sentence, cycle faster during rapid phrases.

**Transition variety.** Overlays enter from different directions based on context — if the last overlay slid from the left, the next slides from the right. Same component, different entrance, for visual interest.

## 4. Design constraints

Drawn from the project's design principles, editorial workflow requirements, and lessons from exploring alternative approaches.

**Deterministic.** Same script + same face data + same frame dimensions = same composition. No randomness, no LLM in the pipeline, no temperature-dependent output. Every layout decision must be a reproducible function of its inputs.

**The video layer is special.** The video is the temporal backbone — it carries audio sync, source-time mapping, continuous playback, face-based cropping. It cannot be demoted to "just another rectangle." The spatial allocation pass assigns positions to overlays; the video fills whatever space remains after layout claims.

**Existing scripts work unchanged.** A script with explicit `side=right` must produce the same output as before. The planner only adds intelligence when spatial params are absent.

**Explicit author intent always wins.** When the author specifies a position, the planner respects it without question. No "soft overrides" where the planner second-guesses the script. The absence of a spatial param is the signal that the planner should decide.

**The composition is the API boundary.** Spatial data in the composition must be consumable by any frontend — not just the current Remotion renderer. If the spatial allocator is tightly coupled to the planner, a different frontend would have to duplicate its logic.

**Incremental adoptability.** Components can be migrated one at a time. The system works in a mixed state where some overlays read planner-assigned positions and others use hardcoded fallbacks. No big bang migration.

**Feedback speed matters.** The allocation pass must be fast enough that compile → filmstrip → adjust is a tight loop. Layout decisions that require a full render to evaluate are too slow.

**Animation is a component concern.** The planner assigns positions, but entrance/exit animation style (slide direction, spring physics, fade) remains the component's domain. The planner may need to provide hints (enter-from direction), but it doesn't choreograph the motion.

## 5. The override model

One clear precedence rule, no ambiguity:

1. **Explicit params** (`side=right`, `pos=bottom-left`) — hard override, planner obeys without question. This is how these params work today; the behavior doesn't change.

2. **Constraint modifiers** (`avoid=face`, `prefer=opposite-face`) — author-specified constraints that the planner resolves. Stronger than defaults, weaker than explicit params. If `avoid=face` conflicts with an explicit `side=right`, the explicit param wins and the planner may emit a warning.

3. **Verb defaults** — each verb type declares its preferred region, size range, avoidance set. These are the planner's starting point when no script-level spatial params are present.

4. **Planner heuristics** — variety cycling, consecutive-alternation, occupancy-based fallbacks. The lowest priority. Applied after defaults, overridden by everything above.

**The absence signal.** Omitting `side=` means "planner decides." Writing `side=right` means "I decided." Today, LIST defaults `side` to `"left"` inside `toAction`, collapsing absence into a default. This needs to change — the planner must be able to distinguish "author wrote left" from "no side specified."

**When constraints conflict.** `side=right avoid=face` where the face is on the right: `side=right` wins (level 1 beats level 2). The planner can warn but doesn't override. `avoid=face prefer=opposite-face` where those point to different regions: `avoid=` is a hard constraint (don't overlap the face), `prefer=` is a soft goal (try the opposite side). The allocator satisfies `avoid=` first, then optimizes toward `prefer=` within the remaining valid space.

## 6. Proposed model

### Verb placement declarations

Each verb type declares its spatial preferences in the verb registry — not coordinates, but constraints:

- **Preferred region** — where this overlay naturally lives (bottom-center, beside-video, full-width-strip)
- **Size range** — minimum and maximum as frame fractions, not pixels
- **Avoidance set** — what to stay away from (face, text channel, other overlays)
- **Claims layout** — whether this overlay reshapes the video (lists and gauges do; pills and badges don't)
- **Priority** — for conflict resolution when two overlays want the same space

The overlay type implies its placement. Title pills prefer bottom-center and avoid the face. Name cards prefer the bottom and want to be near the face. Lists prefer beside the video. The verb already knows where it wants to go — the registry makes that explicit and machine-readable.

### The spatial allocation pass

A new planner pass, running after overlay emission and layout handoff, before caption emission and video state computation. For each time interval where the active overlay set changes:

1. Collect all active overlay entries
2. Read their placement declarations from the verb registry
3. Read any script-level constraint modifiers (`avoid=`, `prefer=`)
4. Check for explicit spatial params — those entries get their specified position, no allocation needed
5. Read face bounds at this interval
6. Read frame dimensions
7. Resolve remaining entries against each other and the face: higher-priority claims get first pick, lower-priority claims shift to fallback regions
8. Apply variety policy (alternate sides, cycle positions) for entries with no explicit or constraint-based preference
9. Stamp results onto overlay entries

The output is concrete spatial data on each entry — position, size, and an animation-direction hint (enter-from-left, enter-from-right, enter-from-top, etc.) so components can animate appropriately.

This pass is deterministic. It is a flat priority-ordered allocation against an occupancy map, not a recursive tree or physics simulation. For the 1-3 overlays typically active at any moment, it is trivially fast.

### Two populations of overlays

**Space-claiming overlays** (lists, gauges) reshape the video. They continue using `layoutClaim` to drive video splits. The allocation pass assigns their position and the video layer fills the remainder.

**Floating overlays** (pills, captions, badges, images, name cards) sit on top of the video without reshaping it. The allocation pass assigns their position. They don't affect the video layer.

The distinction is declared in the verb registry (`claimsLayout: true/false`). Most overlays are floating. Only lists and gauges claim space today.

### Variety as planner policy

Not emergence, not LLM taste, not author choreography. Deterministic rules:

- **Alternate sides** for consecutive same-type overlays within a time window. The allocator tracks what side the last list used and picks the opposite.
- **Cycle positions** for repeated small overlays. Title pills rotate through a position sequence.
- **Avoid repeating** the same placement as the previous entry on the same layer.

These rules live alongside existing policy constants. They're tunable, testable, and debuggable. When the planner picks an unexpected side, you can read the policy and understand why.

Variety policies are the lowest priority in the override model — any script-level param or constraint modifier overrides them.

## 7. Approaches explored and rejected

Each alternative was developed in depth and subjected to critique. The fatal flaw and the extracted insight for each:

**Region Tree (recursive frame subdivision).** Generalize layoutClaim into a binary tree where the video is just another leaf node. *Fatal flaw:* the video isn't a rectangle — it's the temporal backbone with crop physics, continuous playback, and source-time mapping. Demoting it to a leaf breaks the architecture. *Insight:* layoutClaim is already a spatial constraint. Generalize it from "lists and gauges" to all overlays without changing the data structure.

**Layout Tracks (temporal lanes for spatial regions).** Fixed spatial lanes scheduled like audio tracks, reusing the planner's temporal scheduling machinery. *Fatal flaw:* conflates temporal lanes with spatial regions. A fixed catalog of tracks is too rigid for overlays that need context-dependent placement. *Insight:* occupancy should be a first-class planner concept. The planner already tracks temporal occupancy (text channel, PIP suppression). Extend to spatial occupancy.

**Gravity Wells (physics-inspired placement).** Each overlay has a preferred position with repulsion from the face and other overlays. Variety emerges from force equilibrium. *Fatal flaw:* few heterogeneous components with strong positional identity aren't a particle system. Equilibria are unpredictable and undebuggable. *Insight:* the vocabulary maps to real concepts — gravity wells are preferred anchors, repulsion is avoidance constraints, attraction strength is priority levels. Strip the physics, keep the constraint model.

**Semantic Placement vocabulary** (`place=beside`, `place=opposite-face`). Named spatial relationships resolved by the planner. *Fatal flaw:* named macros whose expansion depends on runtime context — not a real constraint language. The vocabulary would grow without principle, and the overlay type already implies its placement. *Insight:* don't invent a vocabulary of named positions. Let absence mean "planner decides" and let the verb type itself carry the placement preferences.

**LLM Layout Advisor.** An LLM reads the timeline and face data, writes spatial annotations into the script. *Fatal flaw:* adds non-determinism to a deterministic pipeline. Every "taste" decision cited (alternate sides, opposite face, variety cycling) is actually a deterministic rule that belongs in planner policy. *Insight:* save LLM-assisted layout for initial script generation during `just init`, where non-determinism is expected and the output is human-reviewed before entering the pipeline.

## 8. Open questions

**Face sampling granularity.** The planner samples face bounds at interval midpoints. For most overlays this is fine — the face doesn't move dramatically during a 2-second title pill. For captions spanning longer phrases, the face might shift enough to matter. Entry-level sampling is probably sufficient to start; per-frame tracking could be added later for specific cases.

**Animation direction from spatial data.** A position rect says *where* but not *which direction to enter from*. ListPanelOverlay has four sub-layouts with different slide animations deeply entangled with the position. The allocation pass may need to output an `enterFrom` hint alongside the rect. The boundary between "planner assigns position" and "component owns animation" needs precise definition per component.

**Caption font sizing.** CaptionPhrase currently derives font size from frame width via `fitText`. If the planner assigns a rect, the component should size text from the rect's width, not the frame width. This coupling runs deeper than just replacing position values.

**Testing strategy.** The allocation pass is deterministic, but its output is visual. Snapshot tests of allocation results (input overlays + face data → output rects) can verify determinism. Golden-file comparisons of rendered stills can catch visual regressions. Both are needed.

**Composition API boundary.** Spatial data on overlay entries must be consumable by frontends other than the current Remotion renderer. If the spatial allocator is factored as a standalone module (not planner-internal), any frontend can use it. This argues for the allocator being a library, not embedded in `plan-composition.ts`.

**The materialization question.** `normalize` works for timing because anchor positions are stable across recompiles — the words don't move. Spatial positions depend on face bounds and frame dimensions, which change across aspect ratios. A materialized `side=right` that was correct at 1920×1080 is wrong at 604×1080. Materialization for layout may not have the same stability properties as for timing. It might be better to let authors write explicit overrides by hand when they want to lock something down, rather than offering a `materialize-layout` command that produces brittle snapshots.

## 9. Possible design: interval-based constraint solver

An alternative to the priority-ordered greedy allocation in §6. Instead of placing overlays one at a time in priority order, solve all placements at each interval together using a small constraint solver.

### Why constraints over greedy allocation

Greedy allocation places overlays independently in priority order — highest priority picks first, the rest get what's left. This works for 1-2 overlays but breaks down when placements are interdependent. A badge that wants to be opposite the active list, a caption that needs to avoid the face, and a title pill cycling positions — with greedy, whichever runs first wins. The solver considers all three together and finds the globally best assignment.

More importantly, constraints unify the planner's existing coordination mechanisms under one model. The planner already makes constraint-like decisions — layout claims, caption suppression, PIP suppression, zoom suppression — but each is a separate imperative pass that reimplements "find what's active at this moment and decide something." Constraints make the shared structure explicit.

### Existing planner mechanisms as constraints

The planner's current coordination decisions all follow the same shape: **when X is active, Y can't be (or must change)**. They differ in what they constrain:

| Mechanism | What it constrains | Constraint type | Currently lives in |
|---|---|---|---|
| layoutClaim | video shape | exclusive spatial claim | groups.ts → video.ts |
| text channel | caption visibility | temporal exclusion | plan-composition.ts |
| PIP suppression | PIP visibility | conditional visibility | plan-composition.ts, video.ts |
| zoom suppression | camera zoom | conditional disable | video.ts |

These don't all need to move into the spatial solver. They operate on different axes — temporal exclusion (text channel) is different from spatial placement (where a pill goes). But they share a declaration language. Each verb declares what it does:

```typescript
"title-card": {
  layer: 8,
  occupies: ["text", "layout"],   // suppresses captions (existing)
  claimsLayout: false,             // doesn't reshape video (existing)
  suppressesPip: true,             // kills PIP (existing)
  preferredRegion: "full",         // spatial solver input (new)
  avoidance: ["face"],             // spatial solver input (new)
}
```

One place to read, multiple systems that consume it. The verb registry becomes the single source of truth for all overlay behavior.

### Intervals as the unit of evaluation

The planner operates on **intervals where the active overlay set is stable**. At each change point (overlay enters or exits), the active set changes and all derived state needs recomputation.

```
Timeline:  ──[video]──────────────────────────────────
              ──[list right]────────  ──[list]────────
                  ──[title pill]──
                         ──[caption]──────────────

Change points:  │    │    │    │    │    │    │    │
Intervals:       A    B    C    D    E    F    G    H
```

At each interval, the system derives the full state:
- **Channel rules** — text channel occupancy → caption visibility
- **Spatial solver** — overlay placements, considering face bounds and each other
- **Derived state** — video shape (from layout claims), PIP visible, zoom active
- **Transitions** — diff with previous interval → enter/exit direction hints

### The solver

The search space is tiny. With ~8 named regions and 1-3 free overlays per interval, brute force enumeration is practical:

```typescript
function solve(
  overlays: OverlayRequest[],
  constraints: Constraint[],
  ctx: LayoutContext
): Assignment[] {
  // pin explicit params — not variables
  const fixed = overlays.filter(o => o.explicitRegion)
  const free = overlays.filter(o => !o.explicitRegion)

  // enumerate all region assignments for free overlays
  const candidates = cartesian(free.map(() => ALL_REGIONS))

  let best: Assignment[] | null = null
  let bestScore = -Infinity

  for (const combo of candidates) {
    const trial = [
      ...fixed.map(o => ({ id: o.id, region: o.explicitRegion })),
      ...combo.map((r, i) => ({ id: free[i].id, region: r }))
    ]

    // all hard constraints must pass
    const hard = constraints.filter(c => c.kind === "hard")
    if (!hard.every(c => c.check(trial, ctx))) continue

    // score soft constraints
    const score = constraints
      .filter(c => c.kind === "soft")
      .reduce((sum, c) => sum + c.weight * c.score(trial, ctx), 0)

    if (score > bestScore) { bestScore = score; best = trial }
  }

  return best ?? fixed
}
```

8^3 = 512 candidates for three simultaneous free overlays. Filter hard constraints, score soft ones, pick the best. Sub-millisecond.

### Constraint types

**Hard constraints** — must hold, no exceptions:
- No two floating overlays in the same region
- Overlay region must not overlap face bounds (when avoidance declared)
- Explicit params are pinned (not variables at all)
- At most one layout-claiming overlay active (already enforced by handoff)

**Soft constraints** — weighted preferences, solver maximizes total score:
- Prefer verb's default region (weight 3)
- Prefer opposite side from previous same-type overlay (weight 2) — variety
- Prefer away from face even when not required (weight 1)
- Prefer different enter direction from last same-type overlay (weight 1)

### Variety and transitions need memory

Variety ("alternate list sides") and transitions ("enter from a different direction than last time") require the solver to know what happened in previous intervals. This is a small piece of state that flows forward:

```typescript
interface SolverMemory {
  lastRegionByVerb: Map<string, Region>
  lastEnterFrom: Map<string, Direction>
}
```

Soft constraints read memory. After each interval, the planner updates memory from the solver's output. The memory is deterministic — derived from the sequence of intervals, not random state. Same script always produces the same variety pattern.

Transitions are computed by diffing consecutive intervals — who entered, who exited, who stayed. Enter/exit directions come from the region (right-strip → enter from right) modulated by memory (last one entered from right → this one enters from left).

### Composition output

The solver stamps results onto composition entries. Two output shapes depending on overlay type:

**Floating overlays** (pills, captions, badges, images) — position as frame fractions:

```json
{
  "component": "caption",
  "props": {
    "text": "and that's why we refactored",
    "placement": {
      "anchor": "bottom-center",
      "bottomFrac": 0.25,
      "maxWidthFrac": 0.85
    }
  }
}
```

**Layout-claiming overlays** (lists, gauges) — semantic params that select the component's sub-layout:

```json
{
  "component": "list-panel",
  "props": {
    "panelSide": "right",
    "panelSize": "full"
  },
  "layoutClaim": { "side": "left", "widthFrac": 0.4 }
}
```

The renderer reads `placement` if present, falls back to hardcoded behavior if absent. Components migrate incrementally — each gains a `placement` prop with a fallback to its current hardcoded behavior.

### Sampling granularity

Face bounds are sampled once per interval at the midpoint — the same approach the planner already uses for video crop. A caption phrase lasts 1-3 seconds; the face doesn't move significantly in that window. And since each new caption phrase is a new entry with a new solve, the granularity of face sampling matches the granularity of caption lifetime naturally.

The video crop continues to track face per-frame at render time. These are separate concerns: the solver decides *where on screen* the caption goes (compile time, per-entry), the renderer decides *how to crop the video* around the face (render time, per-frame).

### The hard parts

**Defining regions.** The solver assigns overlays to named regions. Those regions need to be specific enough to mean something ("bottom-center" vs "bottom-left") but abstract enough to work across aspect ratios. The region-to-pixel mapping changes with frame dimensions — that's the feature — but the mapping needs to produce good-looking results at every size. This is design work.

**List panel sub-layouts.** Lists don't get a position rect. They get `panelSide` + `panelSize`, which selects an entire sub-layout with its own DOM structure and animation. The solver outputs semantic params for layout-claiming overlays and position rects for floating ones — two output types from one system.

**Transition coupling.** `enterFrom: "left"` means a CSS transform for a title pill but a completely different component variant for a list panel. The hint means different things to different components. Some components may not be able to use a generic direction hint.

**Visual testing.** The solver is deterministic and unit-testable, but "does this look right" is visual. Golden-file filmstrip comparisons across aspect ratios are needed. The infrastructure exists; building the test suite is the work.

### Proof of concept: face-aware captions

The smallest end-to-end validation:

1. Add `regionOverlapsFace()` — map named regions to frame rects, test intersection (~20 lines)
2. Two hard constraints (avoid face, stay in bottom half), two soft constraints (prefer below chin, prefer bottom-center) (~30 lines)
3. The solver (~50 lines)
4. Wire into `plan-composition.ts` — sample face, solve, stamp `placement` onto caption entries
5. `CaptionPhrase` reads `placement.bottomFrac` with fallback to current `bottom: 275` (~5 lines)
6. Validate: `filmstrip 0 60` on both horizontal and vertical — captions avoid the face

After that: title pills (adds variety cycling), then lists (the hard one — layout claims + semantic params).
