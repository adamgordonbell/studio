# Logical segments — coarse thought-groups

An **optional** coarse labeling tier above words. Where a *breath-group* is a
run of words split at any real silence (~0.3s), a *logical segment* is a whole
**thought** — one idea, held together across the small internal breaths, split
only where the idea actually turns. It's a candidate unit for future
naturalness passes — a continuous thought shouldn't be clipped mid-idea.
(Note: the audio-gate reachable-seam fix shipped WITHOUT this tier, as the
energy-based `refine-loud-cuts` notch slide; nothing consumes segments yet.)

Segments are **not** derivable from silence alone: a thought often ends without a
pause, and a pause often falls mid-thought. So this tier needs an LLM to read the
words. It is therefore opt-in and slow, and kept out of the deterministic tiler.

## Data shape

Merged into the track's labeling file (`~/.cache/studio/descript/labels/<projectId>/<slug>.<rec>-<words>.labels.json`):

```json
"logicalSegments": [
  { "start": 0.093, "end": 1.354, "n": 5, "endGap": 4.651, "endKind": "breath" },
  { "start": 18.445, "end": 21.205, "n": 8, "endGap": 0.141, "endKind": "zero" },
  ...
],
"logicalSegmentsVersion": "seg-v1"
```

`endKind` tells a consumer what the segment boundary IS:
- **`breath`** — the thought ended on real silence (`endGap` ≥ ~0.25s). A safe
  cut point; the audio-gate can snap a seam here.
- **`zero`** — the thought ended but the speaker ran straight on with no silence.
  A semantic-only boundary; **not** a cuttable seam.
- **`null`** — the last segment (ends at track end; no trailing gap).

## Pipeline

Two markers in a "dots-transcript" (words with each inter-word silence rendered
as a run of dots ∝ pause) drive it: `/` = breath boundary, `|` = zero-pause
boundary. An agent inserts markers; a deterministic checker keeps it honest.

```
tile.py  ──►  <slug>.labels.json          (words + silences)
                     │
        segment_fill.py <labels.json>
                     │
   1. segment_stats.py export   → <slug>.segments.dots   (dots-transcript, wrapped ~1 phrase/line)
   2. claude -p (Read/Edit/Bash only) walks the .dots in ~100-line chunks,
      inserting / and | — the SAME agent flow the logical-segment SKILL runs
   3. segment_stats.py check    → loops the agent until ✓
   4. segment_stats.py finalize → <slug>.segments.json, merged into the labels
                     │
                     ▼
   labeler.html draws the amber "segments" bracket lane (breath solid, zero dashed)
```

### The checker (`segment_stats.py`) — four gates

The agent's judgment is trusted only for *where the thoughts are*; everything
mechanical is gated. Run `check` after any marking; it loops to `✓`:

1. **Word integrity** — strip markers + dots; the remaining words must equal the
   source word-for-word. No drop, add, reorder, or paraphrase. Hard fail.
2. **Boundary ↔ tape** (both directions) — a `/` on a sub-`FLOOR` gap is
   `MISPLACED` (make it `|`); a `|` on a ≥ `HIGH` gap `SHOULD BE /`.
3. **Segment sanity** — `OVER-LONG` (> `MAX_WORDS`, a missed boundary) and
   `OVER-SPLIT` (a run of tiny segments).
4. **Zero-pause ratio** — soft-flag if `|` markers dominate.

Knobs: `FLOOR=0.25`, `HIGH=0.50`, `MAX_WORDS=60` in `segment_stats.py`.

## Running it

Opt-in flag on the same producer that runs the tiler (`ensureLabels`):

```bash
just descript label <project> --segments   # tile + segment pass → the label store
just descript build <project> --segments   # same, as a build pre-step
```

Or directly on an existing labels file (no project resolution needed):

```bash
python3 python/segment_fill.py ~/.cache/studio/descript/labels/<projectId>/<slug>.<rec>-<words>.labels.json
```

### Caching / freshness (mirrors the tiler)

- **Skip** the LLM pass when the labels already carry `logicalSegments` at the
  current `SEGMENT_VERSION` and the track wasn't just re-tiled.
- **Re-tile invalidates** segments (words moved) → `segment_fill` re-runs with a
  fresh `.dots`.
- **Bump `SEGMENT_VERSION`** (in `ensure-labels.ts`) to force a re-run on every
  track after a prompt/skill change — same role as `tile.py`'s `ALGO_VERSION`.

### Checkpoint / resume

The colocated `<slug>.segments.dots` work file **is** the checkpoint — the agent
edits it in place. If a long run dies (API drop), just re-invoke: the partially
marked file persists and the agent resumes from it. `segment_fill` retries up to
4 agent passes before giving up and leaving the `.dots` for inspection.

## Tuning notes

- The agent is prompted to prefer **coarse** groups (~20–45 words); a sub-8-word
  segment is only for a genuine standalone reaction. The failure mode to watch is
  *over-splitting* (breaking at every pause), not over-long — real thoughts top
  out near the `MAX_WORDS` cap, so that cap rarely binds.
- The `FLOOR`/`HIGH` dead-band (0.25–0.50s) is where either marker is accepted;
  tune against `|`-labeled goldens if boundaries drift.

## Dev harness vs. production

- **`.claude/skills/logical-segment/`** — the skill is the hand-run **dev
  harness**: iterate the prompt on a 55s clip, build goldens, eyeball boundaries.
- **`segment_fill.py`** — the **production** path: the frozen prompt run headless
  via `claude -p`, gated by the checker, wired into `ensureLabels`.
