# Match pipeline — quote-to-audio resolution

When `descript build <project> --draft <path>` runs, every quote in the draft has to find its place in the audio recording. This doc traces what happens between "draft segment text" and a placed tau with `(startTime, endTime)`.

It is done in two steps that know nothing of each other's business. **Finding** lists every place on the speaker's tape that says the line. **Choosing** gives every line of the draft one of its places, all at once. Finding compares words with words and costs nothing; a model behind it, for lines that paraphrase the tape, is off unless `--llm-match` asks for it. Later passes put cross-talk in the gap it was said in and reconcile overlaps. Each placed line is tagged with how its place was found, which the build prints as its `Match paths:` table.

```
draft lines
   ↓
find      every copy of each line in its speaker's words       lib/build/find-copies.ts
   ↓
choose    one copy for every line, over the whole draft        lib/build/choose-places.ts
   ↓        (--llm-match: ask about the lines left without one, and choose again)
bridge    words the sequence gave to the other speaker:        lib/build/gap-bridge.ts
          the gap between the lines around them
   ↓
overlaps  cross-talk nested    → drop inner                    lib/build/overlap.ts
          cross-talk partial   → trim later's start
          same speaker partial → trim later's start
          same speaker nested  → flag for review
   ↓
one LineOutcome per line → report, counts, composition assembly
```

`placeLines` (`lib/build/place-lines.ts`) runs the first three. `pull`, `apply`, `check` and `pins` call it too (through `lib/episode/takes.ts`), so they mean what the build means.

## A line that is not placed

Every line without audio, whatever the reason, is in the composition as a **text-only clip** (`isTextClip`), and in the report with `unplaced`: why. The build ends with one list of them: speaker, text, reason (`lib/build/unplaced.ts`).

| `unplaced.kind` | From | Log line |
|---|---|---|
| `not-found` | the words were not found, and the LLM tier was off (the default) | `[MISS]` |
| `joined` | the line's words are on tape in 2-4 separate stretches, with other words of its speaker between them: the reason says where each is and after which words to add `...` (`joined-line.ts`; never placed as one) | `[MISS]` / `[SCRIPT]` |
| `no-mapping` | the speaker has no recording | `[MISS]` |
| `unlocatable` | the LLM's passages are not in the alignment (`reason: "miss"`) | `[MISS]` |
| `low-confidence` | a match below `LOW_CONFIDENCE` | `[MISS]` |
| `filtered-out` | on the tape, in a part the retake windows left out (a struck clip in any composition turns them on) | in the closing list, with the time and the composition |
| `under` | said at a time (`at`) in words the sequence gave to the other speaker, and not between two lines that are placed there | `[MISS]` |
| `covered` | cross-talk that already plays inside the lines around it (gap bridge) | `[COVERED]` |
| `embedding-none`, `llm-none` | the LLM tier judged it not in the audio | `[SCRIPT]` |

A line `--skip-narration` leaves as text is not in the list: it was asked for.

## Finding the copies

`copiesOf` (`lib/build/find-copies.ts`) asks the searches of `lib/build/near-verbatim.ts`. Nothing here prefers one place to another.

| How it was found (`MatchPath`) | A copy when | What may be made of it |
|---|---|---|
| `exact` | every word as written, in one run (case and punctuation aside; whole words: "experiment" is not in "experiments") | as good as any |
| `exact`, of several passages | every word as written and in a row for its speaker, with the other speaker's turn over 3 s or a silence over 15 s among them (`brokenPlaces`), when the line is said nowhere in one go. A clip each side, and nothing between them plays | as good as any |
| `glued-words` | the letters are the same and only the word breaks differ: `tictactoe`, `stand up` | as good as any |
| `extra-words` | every draft word is on tape in order, with at most 20% extra tape words among them (one is always allowed): "so it's [like] this double layer thing" | costs more (`loose`) |
| `fuzzy` | a word or so differs, in a line long enough for that to leave `FUZZY_THRESHOLD` of its score | costs more (`loose`) |
| `gap-bridge` | word for word among the words the sequence gave to the other speaker, when both talked at once | only beside a neighbour |

In a line under `PLACE_MIN_WORDS`, anything but `exact` counts only beside a neighbour (`onlyNear`): two words nearly right say nothing by themselves.

A place that says the line in two of these ways is listed once, the first way in the table.

### `--one-speaker`

`routeAlignment(route, true)` keeps the route's whole alignment instead of filtering to its `speakerId`. For solo recordings: diarization still tags stray words as a phantom second speaker (29 of 5,934 words on one solo recording), and filtering drops them, so any verbatim line containing one can't place (7 misses on that recording's verbatim draft without the flag, 0 with).

### The LLM tier: embedding pre-filter + LLM

**Off by default.** `build --llm-match` (and `swap --llm-match`) turns it on. Without it nothing is asked of a model, the pre-warm included, and a line only it could place is unplaced as `not-found`.

**The seam**: `FindPassages` in `lib/build/by-meaning.ts`, one function: a draft line and a transcript window in, its passages or a typed reason (`embedding-none`, `llm-none`) out. `locateSegments` takes it as `opts.findPassages`. It is asked about a line that has no place, or only near-verbatim ones with none near; what it finds is that line's copy, and the lines are chosen again. The real one is `findPassagesByLlm` in `lib/build/llm-match.ts`, which owns the API client and key, prompt, pre-filter, cache and debug log; `planBuild` loads that file only when the flag is given. Tests pass a stand-in.

Embedding chunks the transcript (30/80/300-word windows sized to draft length), scores against the draft embedding and narrows to the top chunks. A top score below the per-store threshold is `embedding-none`. Otherwise the narrowed transcript goes to Claude Sonnet, and the passages are parsed from the response. The two are one tier because the narrowed transcript is built from the embedding scores.

The LLM cache is content-addressable SQLite, keyed on `(prompt, model, input)`. Its hits are printed by the build after matching (`LLM cache: N/M hits`, with `--llm-match` only).

## Choosing the places

`choosePlaces` (`lib/build/choose-places.ts`) is the one place where it is decided which copy a line means. It is pure: lines with their copies and `{@t}` in, one copy each and why out. The rule, for the person who writes the draft, is in [episode-sources.md](episode-sources.md), "Which place a line means".

**The cost.** Of every way to give each line one of its copies, the one that costs least: *going from a line to the next one costs the square root of the time between them, up to a minute, which costs 1; anything further, and going back, costs 1 as well.*

- **Neighbours are lines of the same recording**, whoever speaks. A time says nothing in another one.
- **The root, not the time itself.** By the time itself, every place between two fixed neighbours costs the same. By the root, a place that runs on from one of them costs least.
- **A line far from both sides is passed over** for 1.9 (`PASSED_OVER`), a little less than going there and back, and the lines around it are then each other's neighbours. One line from elsewhere does not pull the next one after it.
- **Exactness against nearness**: a `loose` copy costs 1 more (`LOOSE`), as much as going anywhere. So it is taken when it is beside a neighbour and the word-for-word one is not.
- **A `{@t}` is fixed**: the line has one copy, the nearest within `PIN_SECONDS` of that time, however it was found.
- **The pieces of a ` ... ` line are lines like any other**, in one recording. A `{@t}` is the first piece's, and the later ones follow on by the cost.

| `why` | The line | Said to the user |
|---|---|---|
| `only`, `pin`, `near` | is in one place; at its `{@t}`; within a minute of a line around it | no |
| `nothing-near` | is at the nearest copy, however far, or at the nearest to a `{@t}` that is near none | `guesses` |
| `tie` | is said again at once, and the lines around do not say it is the last take: at the last take all the same | `repeats` |
| `none` | is not on the tape | the list of unplaced lines |

Measured on 13,287 sentences cut out of four interviews with holes between them, where the true place is known: of the 1,439 of one or two words, 1,403 are right and 36 wrong; of the rest, all but a handful are right, and those are said twice within seconds.

`lib/build/repeats.ts` words the two warnings. The build prints them at its end.

## `MatchPath` enum

| Tag | Source |
|---|---|
| `time-anchor` | the line's `{@t}` |
| `exact`, `glued-words`, `extra-words`, `fuzzy` | how the copy was found (above) |
| `gap-bridge` | the gap between the lines around it, for words the sequence gave to the other speaker |
| `llm` | the LLM tier (same tag for a cache hit and a miss) |
| `skip-narration` | `--skip-narration` mode → script clip, no matching attempted |
| `no-mapping` | speaker has no route → text-only clip |

`embedding-none` and `llm-none` are *not* in `MatchPath` — they're reasons a line is not placed, surfaced via `[SCRIPT]` log lines, not counters.

## Each route's own words

`routeAlignment(route, oneSpeaker)` in `route-words.ts` is the word list a speaker's lines are matched against: the route's alignment filtered to its `speakerId` (whole with `--one-speaker`), hyphens split. `routeWords` works it out once per route; `pin` and `swap` list takes from the same function.

Two routes can share a `speakerId`: one voice in two recordings, say an interview and narration recorded on its own. Each is matched against its own recording, whose times its clips cite. When both are one draft speaker's, a line has copies in both. The pieces of one line are looked for in the recordings that say the most of them, word for word if any does; between those the choosing decides.

## Overlap reconciliation

**Location**: `lib/build/overlap.ts` (`reconcileOverlaps`, and `resolveOverlaps`, which applies it to the outcomes). Called from `locateSegments` as its last pass.

**Why it exists**: compositions are 1D timelines. When two matched taus reference overlapping audio time ranges, the overlap REPLAYS in the comp output — each tau plays its slice of the combined audio mix in sequence, regardless of who was speaking. So overlapping matches need to be reconciled before composition assembly.

**One recording at a time**: a time means nothing in another recording, so intervals with different `recording`s (mediaRef ids) never overlap. The same holds everywhere `locateSegments` compares times: the choosing, gap occupancy and the gap bridge all read lines and words of the line's own recording only.

**Pure function**: takes `OverlapInterval[]`, returns `OverlapAction[]` plus stats. Caller applies actions to its own data structures (the `locateSegments` orchestrator replaces the lines' outcomes based on the returned actions).

**Rules**:

| Pattern | Action | Rationale |
|---|---|---|
| Cross-talk nested (e.g. Guest's "yeah" inside Host's longer turn) | drop inner | Inner speaker's voice is already in the outer tau's audio mix; the separate tau just causes audio replay |
| Cross-talk partial | trim later's start to earlier's end | Earlier segment (sorted) is the dominant turn-holder; later's overlap region was already mixed in |
| Same-speaker partial (boundary slop on continuous turn split mid-phrase) | trim later's start | Both halves belong to the same speaker; trimming gives a clean seam without losing words |
| Same-speaker nested (echo: script asks for "X" twice, tape only has it once) | flag for human review, do nothing | The matcher can't know which occurrence the script intended; surface for a script-level decision |

### Worked example

Audio (ground truth):
```
time:    10.0    10.5    11.0    11.3    11.6    12.0
         |       |       |       |       |       |
Host:    I────── think── this──  is────  great──
Guest:                     yeah──
```

Combined alignment after cross-talk dedup keeps Host's 5 words; Guest's "yeah" is removed from the word *list* but still present in the audio *mix* (combined audio is both mics layered).

Draft:
```
> Host: I think this is great
> Guest: Yeah
```

Placed:
- Host's quote at `10.0 – 12.0`, among Host's words.
- Guest's quote at `11.0 – 11.3`, among Guest's words.

The lines' outcomes have both placed. They overlap.

Reconciled:
- Host (10.0–12.0) contains Guest (11.0–11.3); different speakers → **drop Guest's match**.
- Only Host's line is `placed`; Guest's is `dropped-nested`.

Composition assembly:
- One tau referencing combined audio `10.0 – 12.0`.
- Plays Host's full sentence; Guest's "yeah" is heard as natural cross-talk in the mix.
- One tau, one playback, no double audio.

## Output and stats

```
Match paths:
  Word for word     351   every word as written
  Extra words        16   every draft word in order, a few extra on tape
  LLM                81   a paraphrase, found by a model (--llm-match)
LLM cache: 253/253 hits          (--llm-match only)

[ELLIPSIS-WARN] 2 ellipsis piece(s) under 3 words — may match the wrong audio occurrence:
  [Host] piece 1/2 (1 word): "Yeah"
  [Guest] piece 2/3 (2 words): "... two words"

[SCRIPT] ---       Host: "Some scripted line not in the recording" (nothing like it in the recording (embedding pre-filter))

[RECONCILE] dropped 13 cross-talk-nested, trimmed 14 partial, flagged 2 same-speaker-nested
  [FLAG Host/Host] "Yeah, and that's like the tweet I sent you where i…" ⊃ "that's our secret sauce."…"

1 line(s) not placed: each is in the composition as text with no audio
  Host: "Some scripted line not in the recording" — nothing like it in the recording (embedding pre-filter)
```

| Output | Read it as |
|---|---|
| `Match paths:` rows | how many lines were found each way; word for word should be most of them in a healthy build |
| `LLM cache: N/M hits` | with `--llm-match`: operational telemetry — fully cached steady-state builds make zero API calls |
| `[ELLIPSIS-WARN] …` lines | ellipsis-split pieces too short to anchor uniquely (`<3` words). Each piece may match a wrong occurrence — verify or rework the split |
| `[GUESS]` on a line | said in several places, none near the lines around it: the nearest was taken. Listed again at the end of the build |
| `[SCRIPT] …` / `[MISS] …` lines | a line with no audio (the gap bridge may still place it). Reason in parens |
| `N line(s) not placed` | the last thing a build prints: every line that ended with no audio, and why |
| `[RECONCILE] dropped/trimmed/flagged` | the overlap pass's cleanup numbers; non-zero is normal |
| `[FLAG …]` lines | same-speaker nested overlaps the pass couldn't auto-fix; need a human decision |

## Where each piece lives

| Component | File |
|---|---|
| Every copy of a line (`copiesOf`) | `lib/build/find-copies.ts` |
| Which copy every line means (`choosePlaces`) | `lib/build/choose-places.ts`; tests `test/build-composition/choose-places.test.ts` |
| Find, choose, bridge (`placeLines`); the log's row for each line | `lib/build/place-lines.ts` |
| The near-verbatim searches | `lib/build/near-verbatim.ts` |
| Which recording a speaker's lines are in (`discoverSpeakerMapping`) | `lib/build/speaker-route.ts` |
| Retake windows (`getActiveWindows`); a line they kept from the search (`filtered-out`) | `lib/build/active-windows.ts`; `lib/build/filtered-out.ts` |
| The words a route's lines are searched in, and who talks in a gap (`routeWords`, `routeAlignment`) | `lib/build/route-words.ts` |
| The LLM seam (`FindPassages`), a copy by meaning, asking ahead (`prewarmPassages`) | `lib/build/by-meaning.ts` |
| The words of the two warnings: said again at once, none near | `lib/build/repeats.ts` |
| Cross-talk in the gap it was said in | `lib/build/gap-bridge.ts` |
| Text → times (`passageToTimestamps`, `findUniqueSubstringMatch`) | `lib/build/match-quote.ts` |
| The LLM tier (`findPassagesByLlm`), its cache + `flushLLMCacheStats` | `lib/build/llm-match.ts` |
| `MatchPath` enum + `MATCH_PATHS` table | `lib/build/match-quote.ts` |
| Overlaps | `lib/build/overlap.ts` |
| What became of each line (`LineOutcome`: placed, script, unplaced, dropped-nested), and the report and counts read off it | `lib/build/line-outcome.ts` |
| Orchestrator (`locateSegments`: the order of the passes) | `lib/build/build-composition.ts` |
| One clip and all that is its own: span, lines, headings, edge words (`BuildClip`, `joinClips`) | `lib/build/build-clip.ts` |
| Outcomes → the edit: raw clips, merge, edges | `lib/build/build-composition-edits.ts`; `raw-clips.ts`, `merge-clips.ts`, `place-edges.ts` |
| Reading, then the plan (`gatherBuild`, `planBuild`); may it be saved | `cli/plan-build.ts`; `lib/build/build-verdict.ts` |
| Matcher to clips, ten lines | `test/build-composition/locate-to-edits.test.ts` |
| An edge's stages, in order and why | `lib/build/end-edge.ts`, `start-edge.ts`; what they ask of the sound: `edge-sound.ts` |
| Whole builds held to stored output (`UPDATE_GOLDEN=1` rewrites it) | `test/build-composition/golden-build.test.ts` |
| Ellipsis short-piece warn | `lib/build/short-pieces.ts` |
| Line that joins separate stretches | `lib/build/joined-line.ts` |
| Stats fields (`BuildCompositionStats`) | `lib/types.ts` |
| Pure-function tests | `test/build-composition/unit.test.ts` |
| Apply-side tests | `test/build-composition-edits.test.ts` |
| Real-LLM tests (`npm run test:evals`, gated on `ANTHROPIC_API_KEY`) | `test/build-composition/match-quote.test.ts` |
| Take selection on verbatim drafts: anchors, `--one-speaker` (no LLM) | `test/build-composition/verbatim.test.ts`; breakdown via `test/build-composition/verbatim/eval.ts` |

## Tuning knobs

- **`NEAR_SECONDS` (60)**: how near a line has to be to one around it to have been said with it, and where the cost stops growing.
- **`PIN_SECONDS` (120)**: how far from a copy a `{@t}` may be and still name it. The nearest one is taken, so the width only has to cover a loosely written time.
- **`RETAKE_SECONDS` (6)**: how soon a line is said again to be a take of the same reading.
- **`PASSED_OVER` (1.9), `LOOSE` (1)**: above, "The cost".
- **`FUZZY_THRESHOLD` (0.95)**: the score a misheard line needs. `1.0` is word for word only.
- **`MIN_ELLIPSIS_PIECE_WORDS` (3)**: a piece of a ` ... ` line with fewer words is named by `[ELLIPSIS-WARN]`.
- **`EXTRA_WORDS_SHARE` (0.2) / `PLACE_MIN_WORDS` (4)** — extra tape words `extra-words` allows, as a share of the line, and the shortest line that a copy not word for word places away from the lines around it.
- **`HIGH_CONFIDENCE` (0.55, `line-outcome.ts`) / `LOW_CONFIDENCE` (0.4, `by-meaning.ts`)** — match confidence cutoffs. Below LOW = miss; between LOW and HIGH = matched-but-flagged.

## Validation

Layered tests, all offline but the real-LLM ones:
- **`locateSegments` whole** (`locate-segments.test.ts`): small made-up recordings through every step; the LLM tier is a stand-in.
- **The choice** (`choose-places.test.ts`): made-up copies, no words: near, far, retakes, pins, two recordings, pieces.
- **Text → times** (`unit.test.ts`): pure helpers in isolation (`passageToTimestamps`, `findUniqueSubstringMatch`, `reconcileOverlaps`).
- **Real-LLM** (`match-quote*.test.ts`, `npm run test:evals`): exercise `findPassagesByLlm` on cleaned transcripts; gated on `ANTHROPIC_API_KEY`.
- **Take selection** (`verbatim.test.ts`): verbatim and anchored drafts through `parseDraft` + `placeLines`, exact ground truth per line.

Integration validation today is manual `descript build … --dry-run` against a known project. The dry-run prints the full `Match paths:` table, `LLM cache: …`, `[SCRIPT]`/`[MISS]` lines, reconcile stats and `[FLAG]` lines, so a human can verify before committing the live edit. It exits 1 where the save would be refused (the name is in use, or the composition is frozen). Bit-identicality of the pipeline is also validated by diffing dry-run output across branches.
