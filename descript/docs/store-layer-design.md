# Store Layer

The edits-as-data pattern for all Descript project mutations. Operations return `Edit[]`, a pure function applies them, and the store handles I/O.

## Related docs

| Doc | Purpose |
|-----|---------|
| **[document-format.md](document-format.md)** | [The four layers](document-format.md) — the canonical model (raw file → track → sequence → composition) these edits operate on |
| **[architecture.md](architecture.md)** | Concern areas, import boundaries, how to add operations |
| **[coordinate-system.md](coordinate-system.md)** | Three clocks, FormattedWord, how text derivation and cascade work |

---

## Design

### The three layers

```
Operations                        pure functions returning Edit[]
    ↓
applyEdits()                      pure function — all domain logic
    ↓                             (alignment, markers, text, cascading)
ProjectStore                      I/O only — load/save
    ↓
Descript API                      CRDTs, auth, diffing
```

**Operations are pure functions.** `computeTrimSilenceEdits(project, opts) → Edit[]`. Testable with a project fixture, no mocking, no store. Composable — merge edit arrays from multiple operations, apply once.

**`applyEdits` is a pure function with real complexity.** It's deterministic and side-effect-free, but it does significant work: text derivation via FormattedWords, marker re-anchoring, cascade refresh after track changes. This complexity is inherent — concentrating it in one function means it's tested once, used everywhere.

**The store is trivially simple.** Load fetches and snapshots. Save diffs and commits. No domain knowledge.

### Usage

```typescript
const project = await store.load(projectId);
const { edits } = await computeContinuerEdits(project, fetchAudio);
const updated = applyEdits(project, edits);
await store.save(projectId, updated);
```

No hidden state. No mutation queue. The project is immutable from the caller's perspective.

---

## Location

```
lib/store/
  types.ts                  # TauSpec, Edit, and related types
  apply-edits.ts            # applyEdits() — pure function, all domain logic
  project-store.ts          # ProjectStore — just I/O (load/save)
```

---

## Edit types

All mutations are expressed as `Edit` values. No direct mutation of the project. `lib/store/types.ts` is the full list, each type with what it does; the ones below are the first few, and show the shape.

### `replaceTau`

Replace a single tau (by ID) with zero or more new taus.

```typescript
{
  type: "replaceTau";
  tauId: string;
  newTaus: TauSpec[];  // 0 = remove, 1 = update, 2+ = split
}
```

`TauSpec` describes new tau geometry:

```typescript
interface TauSpec {
  mediaRefId?: string;          // undefined for spacer taus / text-only taus
  offset?: number;              // omit for text-only taus (no audioSegment)
  duration?: number;            // omit for text-only taus (no audioSegment)
  isBlocked?: boolean;
  speed?: number;
  gain?: number;
  text?: string;                // if omitted, applyEdits carves from formattedWords
                                // if provided, applyEdits validates against alignment
  suppressAutoMerge?: boolean;  // prevent Descript from auto-merging adjacent taus
  effects?: Effect[];           // compressor, limiter, EQ, etc.
  isScriptClip?: boolean;       // text-only tau (no audioSegment)
}
```

### `addComposition`

Create a new composition with the given taus.

```typescript
{
  type: "addComposition";
  name: string;
  specs: TauSpec[];
  registerInFolder?: boolean;          // add to rootCompositionFolder.items
  addCardBoundary?: boolean;           // card boundary at first tau
  markers?: MarkerSpec[];              // heading markers on noAudioTrack
  cardBoundaries?: CardBoundarySpec[]; // card boundaries at specific taus
  videoMetadata?: { width; height; framerateNumerator; framerateDenominator };
}
```

### `setSceneEffects`

Set effects (compressor, limiter) on a sequence scene.

```typescript
{
  type: "setSceneEffects";
  sceneId: string;
  effects: Effect[];
}
```

### `copyComposition`

Deep-clone a composition with ID remapping.

```typescript
{
  type: "copyComposition";
  sourceCompositionName: string;
  newName?: string;
}
```

---

## How `applyEdits` works

### `replaceTau`

Since tau offsets are absolute positions in the source media, replacing a tau is local — no other taus are affected.

For each `replaceTau` edit:

1. Find the tau by ID anywhere in the project (compositions or tracks)
2. **Text derivation**: for each `TauSpec`:
   - If `text` is omitted: `carveText` slices the container's pre-computed `formattedWords` to the spec's time range and renders via `renderFormattedWords`
   - If `text` is provided: validate normalized words match the formattedWords in that range
3. Create new taus. First new tau reuses original ID for marker stability.
4. Splice into the tau array at the original position.
5. **Marker re-anchoring**: save anchor positions before, reanchor after, clean dangling anchors.

If the replaced tau was on a **track** (not a composition):

6. **Cascade**: recompute resolved alignment for the sequence (active words only). Refresh text on all compositions referencing that sequence via `cascadeTrackEdit` (preferred: set-intersection on formattedWords; fallback: text-walk against alignment).

### `addComposition`

1. Create taus from specs. Audio taus must include `text`. Text-only taus (script clips) get default text.
2. Build card boundary and marker components anchored to the new taus.
3. Add to the project's composition list and folder.

### `setSceneEffects`

Direct property set on the scene. No re-resolve needed.

### `copyComposition`

Deep clone, remap all IDs (taus, tracks, components), remap tauAnchor references, register in folder.

---

## Multi-sequence compositions

Compositions can reference multiple sequences with different `mediaRefId`s. The edits-as-data approach handles this naturally:

- Each `Edit` references a tau by ID. The tau already carries its `mediaRefId`. The caller provides `mediaRefId` on each `TauSpec`, preserving the per-tau association.
- Spacer taus are preserved — `applyEdits` only touches taus named in the edits.
- This was a critical motivator for the store layer: the old `fromScript` approach stamped one `mediaRefId` on all rebuilt taus, destroying multi-sequence compositions.
