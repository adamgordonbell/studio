# clean-run corpus — real before/after pairs from previous `/transcript-clean` runs

> These runs are the offline **lift** fixtures — `../manifest.json` tags them `cell-classify` (+ `reject`
> where an `after-discourse` stage exists). The run named `120` doubles as the dump-aligned source that
> makes episode 120 `liveE2E: ready`. The round-trip itself is live — see `../README.md`.

Drift-free `before → after` markdown pairs pulled straight from the `writing-tools`
`transcript.md` git lineages (each run committed its passes). Because `before` and `after` are
the **same source text** one or more passes apart, there is **no baseline drift** — the diff is
purely the skill's own edits. This is the historical-run data for testing the lift (T2); see
`../README.md` for how it fits the tiers.

| Path | What |
|---|---|
| `before.md` | the pre-corrector stage (paragraph-resize output — sentence-fix/paragraph-resize change no words, so this holds all the in-scope word edits' starting point) |
| `after-inscope.md` | after the transcript-corrector pass — **discourse-repair NOT applied**. The in-scope clean. |
| `after-discourse.md` | after the discourse-repair pass (where that run did one) — the out-of-scope reject stage. |

## Provenance (commits in the writing repo that holds each episode's `transcript.md`)

| Run | Speakers | before (pre-corrector) | after-inscope (corrector) | after-discourse | Notes |
|---|---|---|---|---|---|
| **122** | Adam+Don | `4f8bf3031` | `534a3b176` | `b73213051` | ep122, 2026-06-02 run. |
| **121** | Adam+Don | `401050d81` | `a05f10d01` | — | real ep121, 2026-05-01 run (small corrector edit). No discourse run. |
| **117a** | Adam+Burke | `8685c4c8f` | `3d9a0ed35` | `4f41944e4` | ep117 content, cleaned 2026-04-09 (seeded into ep121's dir as "ep117 raw transcript" pipeline-test data). **One edit trimmed:** the corrector had turned `body Keeps the Score` → `The Body Keeps the Score`, *adding* "The" — illegal under the never-add-words rule (`a52e9dec4`, postdates this run). Reverted to `Body Keeps the Score` (keeps the legal `body→Body` cap fix, drops the added word) so the pair is a valid in-scope clean. |
| **117b** | Adam+Burke | `7f4da4959` | `dffb543f6` | — | ep117 content, 2026-04-10 run. **`before` re-cut to the post-swap commit** (`7f4da4959`, "fix speaker order swap") so the swap sits *inside* `before` and the diff is the corrector pass alone — no move. (Original `before` `e6572d0b6` was the pre-swap paragraph-resize; that boundary straddled the swap and injected a reordered block.) |
| **120** | Adam+Kate | — (dump) | — | — | `before` = raw Descript dump (ep120 combined STT, `> Speaker:` rendered); `after-inscope` = the dump run through `transcript-corrector` (glossary/tech fixes only). Corrector-only — sentence-fix/paragraph-resize deltas not yet exercised. |

ep117's content lives in ep121's git history because it was used as pipeline-test data; it is
genuinely ep117 (Adam + Burke), a *different* transcription than the live ep117 descript dump in
`../117/`, so the two are independent — this corpus is self-contained markdown, no dump needed.

## What's not here yet

ep107/108/109/111/112/115/116/120 were bulk-committed in final form (2026-02-11) with **no pass
lineage in git**, so a drift-free `before` can't be cut from history. To add them, export the live
descript project and run `/transcript-clean` passes 1–3 on that export (the production path —
drift-free + discourse-free by construction).
