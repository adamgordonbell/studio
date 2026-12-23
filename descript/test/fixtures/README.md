# Test fixtures

Real material from published CoRecursive episodes, plus a little synthetic data. Everything
the default test run needs is in git. The heavier per-word dumps and audio are DVC-tracked, and
the tests that read them skip when they are absent.

`manifest.json` indexes the clean-into-descript fixtures by role; the tables here are the
narrative.

## What each fixture is for

| Path | What it is | Read by |
|---|---|---|
| `120/` | The reference episode (host + one guest). Five project backups of the same episode at different sizes (`120-blank`, `-simple`, `-sequence-small`, `-sequence`, `-full`), two energy clips, a resolved-composition golden. | Most edit, spread, continuer, score and music-bed suites |
| `ui-edit/` | A two-speaker project document (`document.json.gz`) with one composition, its labels (`labels/`) and trimmed audio (`audio/`, DVC). | The FST suites: `fst-edit-roundtrip`, `revert-roundtrip`, `seams`, `hash-doc`, the offline Playwright suite and the live smoke |
| `112/`, `116/` | Project backups with a narrated draft (`draft4.md`). `116` pairs with `../build-composition/alignment-116.json`. | `apply-edits-roundtrip` (112); the build-composition cascade and verbatim suites (116) |
| `125/` | A part of a narrated episode: six sections of the published cut, the interview sequence (1,272 words) and the narration sequence (1,267 words, about 500 played, the unused takes around them kept), composition `draft6`, one AI-voice recording. `draft6.md` is the draft that composition plays, with two `{@t}` pins and two lines joined by ` ... `. Cut from the episode's backup by dropping every word, clip, recording and composition outside those stretches; times are the recording's own. Energies and asset links were taken out. | `episode-sources`, `episode-walk`, `episode-apply-narration` |
| `<episode>/clean/`, `<episode>/sequence/` | Eleven episodes' cleaned transcripts (git) and per-word STT dumps (DVC). | `clean-into-descript/real-episodes.test.ts`, tiers 2 and 3 |
| `clean-runs/` | Drift-free before/after transcript pairs from real cleaning runs. Markdown only. See its README. | `real-episodes.test.ts`, tiers 1 and 3 |
| `wav-export/` | Two small slices of a real composition export. | `wav-export.test.ts` |
| `music-layer/` | A slimmed app-made music layer. Synthetic. | `music-beds.test.ts`, `score.test.ts` |
| `snap/` | One sample-exact clip and its words. | `tile-word-order.test.ts` (needs `python/.venv`) |

## DVC-backed tiers and how they skip

A clean checkout has the `.dvc` pointer files but not the media. `dvc pull` fetches it from
the repo's public remote (no keys needed). Nothing fails without it:

| Media | Missing means |
|---|---|
| `<episode>/sequence/*.jsonl` | `real-episodes.test.ts` skips the per-episode anchor-density tests and the dump-based merge test, and prints which episodes it skipped. Tier 1 (markdown only) still runs. |
| `ui-edit/audio/` | The offline Playwright FST suite (`playwright.config.ts`) has no audio to serve; pull it before running that suite. The vitest suites on the same document don't use it. |

Two more gates are environment, not DVC:

- **Live Descript.** The live smoke (`playwright.live.config.ts`, `test/live/*`) and
  `cli/reset-fixture.ts` need a Descript account and a fixture project you import yourself from
  `ui-edit/document.json.gz`. Name it with `DESCRIPT_FIXTURE_PROJECT=<project id>`; unset, they
  skip. The lint-oracle cases in `fst-edit-roundtrip.test.ts` also read that variable, to find
  the source-audio manifest fst-serve wrote for the project.
- **Python.** `tile-word-order.test.ts` skips without `python/.venv`.

## The clean-into-descript corpus

**The question under test** (`docs/clean-into-descript.md`): can a Myers diff over *plain text*
lift an in-scope transcript clean back onto the recording, or is timing data needed to
disambiguate? `real-episodes.test.ts` runs the lift (`liftCleanToSTT`) on real data in three
tiers, kept separate because they fail for different reasons:

| Tier | Pair | Asserts | Why it's honest |
|---|---|---|---|
| **1 · cell classification** | drift-free `before → after-inscope` (`clean-runs/`) | the timing fallback never fires (`redistribute=0`) and >99% of cleaned words map from plain text | only the in-scope edits differ: no drift, no discourse repair. The real hypothesis. |
| **2 · anchor density** | `sequence/combined.jsonl → clean/after-*` | anchor > 85% | the dump and the cleaned transcript have drifted apart and `after-final` carries discourse repair, so cell counts mean nothing here. Only anchoring does. |
| **3 · reject** | drift-free `after-inscope → after-discourse` | deletions flood (>100, far above in-scope) | discourse repair is the out-of-scope pass; the gate rejects on deletion count. |

Per episode (`test/fixtures/<ep>/`):

| Path | In git? | What |
|---|---|---|
| `clean/*.md` | git | Cleaned transcript stages. `after-inscope.md` is post-corrector, pre-discourse. `after-discourse.md` is the reject stage. `after-final.md` is the published transcript, which for older episodes includes discourse repair (tier 2 only). |
| `sequence/combined.jsonl` | DVC | The rolled-up combined sequence, one word per line, real times. |
| `sequence/track-*.jsonl` | DVC | Per-track STT, real times. |
| `sequence/meta.json` | git | Sequence and track ids, speaker ids, per-track taus, word counts. |

anchor = % of combined words the clean leaves unchanged. A real clean is densely anchored
(94–99.7%); a rewrite is not.

| Ep | Speakers | combined words | anchor | notes |
|---|---|---|---|---|
| **122** | host + 1 | 27753 | 99.5% | Full pass-by-pass stages, including the reject stage. |
| **121** | host + 1 | 29321 | 97.2% | A small corrector edit; a light second case. |
| **120** | host + 1 | 19017 | 98.7% | The reference episode. Its `clean-runs/120` pair starts from this dump. |
| **117** | host + 1 | 17708 | 99.4% | |
| **116** | host + 1 | 26415 | 98.6% | |
| **115** | host + 1 | 7227 | 98.6% | Short. |
| **112** | host + 1 | 39244 | 96.4% | Longest. |
| **111** | host + 1 | 26094 | 95.4% | `after-final` has heavy discourse repair. |
| **109** | host + 2 | 19942 | 98.9% | Three tracks. |
| **108** | host + 1 | 23426 | 99.7% | Near-raw: a punctuation-only clean. |
| **107** | host + 1 | 19062 | 94.2% | `after-final` has heavy discourse repair. |

Narration episodes are left out on purpose: their "cleaned" text is a rewritten essay (anchor
around 19%), which is a rewrite, not a clean.

### The live round-trip

These dumps test the word-to-word lift and nothing else. The write-back (distribute →
`setTrackWords` → rollup → verify) is not reconstructed offline: a dump omits the full document
and the per-track energies the rollup needs, so the round-trip is only meaningful against a
real Descript project. To run it, clone your own project of an episode, lift the clean onto a
fresh dump of the clone, write it back, and check in the Descript app that the changed tracks
load with no drift. Never run it on the source project.

### Adding an episode

```bash
# 1. dump a project's sequence STT (real times) into the fixture
cd descript && npx tsx cli/dump-fixture.ts <project> --out test/fixtures/<ep>
# 2. add the cleaned transcript
cp <your cleaned transcript.md> test/fixtures/<ep>/clean/after-final.md
# 3. track the heavy JSONL with DVC; commit the pointers, the markdown and meta.json
cd .. && dvc add descript/test/fixtures/<ep>/sequence/*.jsonl
```

Tier 2 discovers every `test/fixtures/<ep>/` with a `clean/` directory. Tier 1 discovers every
`clean-runs/<run>/` holding `before.md` and `after-inscope.md`; the cleanest way to make one is
to dump a project and run the cleaning passes up to, but not including, discourse repair.

Use only material that is already published and yours to share.
