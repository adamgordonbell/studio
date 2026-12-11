# ep121 — clean-into-descript test fixture (second, drift-heavier case)

A real ep121 (Adam + Don, the $850B OpenAI-valuation episode), used as a second in-scope case.
**Noisier than ep122** — include it for robustness-to-drift, not as a pristine reference.

## What's here

| Path | In git? | What |
|---|---|---|
| `clean/pre-corrector.md` | yes (text) | The paragraph-resize output (commit `401050d81`, the parent of the corrector commit) — the **drift-free Tier-1 `before`** (same source text as after-inscope; only the corrector pass differs). |
| `clean/after-inscope.md` | yes (text) | The cleaned transcript after passes 1–3 (commit `a05f10d01`). Fillers intact (discourse-repair never ran on the real ep121). The in-scope clean target. |
| `sequence/combined.jsonl` | **DVC** | Live rolled-up combined sequence, real times, one word/line. `dvc pull` to fetch. |
| `sequence/track-adam.jsonl`, `track-don.jsonl` | **DVC** | Per-track STT, real times. |
| `sequence/meta.json` | yes (text) | UUIDs, speakerIds, taus, counts. |

There is **no `before.md`** and **no `after-discourse.md`** — see caveats.

## Caveats (why ep121 is messier than ep122)

- **No clean PRE-SKILL baseline** (for Tier 2). The episode's `transcript.md` in the writing repo was reused as pipeline-test
  scratch and seeded with **ep117** data; the "pre-clean baseline" commit (`ccfbd1832`) is a *different
  recording* (speaker "Burke", 18745 words). So for the **anchor-density** (Tier 2) lift, the "before" is
  the live descript dump (`sequence/combined.jsonl`) — and it carries baseline drift vs the transcript.
  **For Tier 1, drift doesn't matter:** `pre-corrector.md` (the corrector commit's parent) and
  `after-inscope.md` are the *same* source text one pass apart, so the cell test is clean regardless.
- **No discourse-repair fixture** — discourse-repair never ran on the real ep121, so there's no
  out-of-scope reject case here. ep122 provides the reject contrast.

## Provenance

- **Cleaned md** — the episode's `transcript.md` in the writing repo @ `a05f10d01` (final
  transcript-corrector pass; Adam/Don; 30674 words incl. scaffolding).
- **Sequence** — dumped from the episode's Descript project with `cli/dump-fixture.ts`: combined
  `4894fd2c-a390-4277-b351-863ae61fef60` (29321 words), tracks `Adam` `88e76779…` (spk `18f9aafc…`),
  `Don` `b9d40ad9…` (spk `287d6dcd…`). See `sequence/meta.json`.

## Findings (from the real lift)

- **Anchors 97.2%** (28500/29321 equal). Real edits detected: 16 merge, 11 split, 11 correction.
- **~145 deletions + 48 inserts of baseline drift** between the live combined and the cleaned md (the
  descript project and the writing-tools transcript diverged — different cut / ASR). Not the clean —
  so ep121's deletion count is NOT a clean accept/reject signal (use ep122 for that).

## Live end-to-end

```bash
just descript clone <project-id> --name "121 clean-e2e"
# run replace-sequence-transcript on the CLONE with clean/after-inscope.md.
```
