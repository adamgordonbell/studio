# ep122 — "Reward Is Enough" — clean-into-descript test fixture

The **gold** historical fixture: a real `/transcript-clean` run reconstructed from per-pass git
commits, plus the live descript sequence it came from. Used to validate cell classification (T2)
and the lift on real data, and as the basis for a live end-to-end run.

## What's here

| Path | In git? | What |
|---|---|---|
| `clean/before.md` | yes (text) | Pre-clean baseline — gated-audio re-dump. writing-tools `> speaker:` format. |
| `clean/after-inscope.md` | yes (text) | After passes 1–3 (sentence-fix + paragraph-resize + transcript-corrector). **Discourse-repair NOT applied.** The in-scope clean target. |
| `clean/after-discourse.md` | yes (text) | After pass 4 (discourse-repair). −263 words = filler/restart/fragment deletions. The **reject** fixture. |
| `sequence/combined.jsonl` | **DVC** | The live rolled-up combined sequence, one word per line (`bare/formatted/trailing/start/end/speaker`), **real times**. `dvc pull` to fetch. |
| `sequence/track-adam.jsonl`, `track-don.jsonl` | **DVC** | Per-track STT, real times. |
| `sequence/meta.json` | yes (text) | UUIDs (sequence/track), speakerIds, per-track taus, word counts. |

## Provenance

- **Clean stages** — the episode's `transcript.md` in the writing repo, per-pass commits:
  `b4a119d25` (before) → `4ed53a7ed` sentence-fix → `4f8bf3031` paragraph-resize →
  `534a3b176` (after-inscope) → `b73213051` (after-discourse). The skill commits each pass, so the
  in/out-of-scope boundary is a git boundary — nothing hand-stripped.
- **Sequence** — dumped from the episode's Descript project with `cli/dump-fixture.ts`:
  combined sequence `6eb10029-149c-4c67-887d-1b013d7c82e5` (27753 words), tracks
  `adam` `c4166bc1…` (spk `9e49d336…`), `don` `3c5b535d…` (spk `5f18af7b…`). See `sequence/meta.json`.

## Findings (from the real lift — see real-episodes.test.ts)

- **Anchors 99.99%** lifting the baseline onto the live combined (27643/27646 equal). The clean is
  densely anchored → liftable transcript-to-transcript in markdown.
- **Accept/reject is clear** by deletion count: in-scope ≈ 6 deletions (drift-free before→after),
  discourse ≈ 179 deletions. The discriminator the pre-flight gate keys on.
- **Real corrections detected**: e.g. `Tom Verhaeghe → Thom Verhave` (glossary), as correction cells.
- **Resolved edge (was "complex")**: the corrector's multi-word substitutions (`my knee → in air`,
  `Tom Verhaeghe → Thom Verhave`) are all **equal-length** anchor-less runs, so the lift now zips them
  positionally into corrections — **text-only, no timing**. Drift-free `before → after-inscope` lifts back
  **100%** (`redistribute=0, inserts=0, deletions=1`). This is the Tier-1 proof that plain text suffices.
- **Baseline drift**: the writing-tools `before.md` and the live combined diverge by ~33 cells (banter
  present in descript, trimmed in writing-tools). So drift-free cell classification diffs
  `before → after`; the real-time lift diffs `combined → after` and tolerates the drift.

## Live end-to-end (the acceptance bar)

Needs a Descript account holding a project of this episode. Clone it, run
`replace-sequence-transcript` on the CLONE with `clean/after-inscope.md`, and verify drift 0 + no
underlines:

```bash
just descript clone <project-id> --name "122 clean-e2e"
```
Never edit the source project. Use a clone.
