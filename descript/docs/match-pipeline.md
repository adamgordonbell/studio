# Match pipeline — quote-to-audio resolution

When `descript build <project> --draft <path>` runs, every quote in the draft has to find its place in the audio recording. This doc traces what happens between "draft segment text" and a placed tau with `(startTime, endTime)`.

The pipeline is data-driven: a cascade of `(strategy × scope)` Steps, walked in order by `locateOne`. Every Step compares words with words and costs nothing; an LLM tier behind them, for lines that paraphrase the tape, is off unless `--llm-match` asks for it. A post-pass reconciles overlaps. Each successful match is tagged with which Step produced it, surfaced in the build output's `Match paths:` table.

> Companion doc: [`match-pipeline-design-axes.md`](match-pipeline-design-axes.md) is the lens that motivates the (Strategy × Scope × Step[]) factoring. Read it before adding or removing a Step.

## Cascade flow

```
draft segment text
   ↓ build MatchQuery (text, speakerId, preferredTime hint, anchor from {@t})
   ↓ build MatchContext (alignment = the route's own words, priorEnd, compositionText)
   ↓
locateOne(query, ctx, cascadeWith(findPassages?)):
   for each Step in cascade:
     slice = step.scope.slice(ctx, query)        # null/empty → skip
     out   = step.strategy.match(query, slice, ctx)
     if out.kind === "matched" and (no acceptIf | acceptIf(top)):
        return { kind: "matched", match: top, path: step.path }
     if out.reason === "ambiguous": skip every later Step but one with settlesTies (the LLM)
   return { kind: "no-match", reason: <last reported; "ambiguous" stands> }

Today's cascade (Step 0 only fires on anchored lines):
   ┌───────────────────────────────────────────────────────────────────────┐
   │ Step 0 — nearest-to-anchor  on anchored-window (anchor ±120s)         │
   │   every place that says the line; the one nearest the anchor          │
   ├───────────────────────────────────────────────────────────────────────┤
   │ Tier 0 — fuzzy-substring    on forward-from-priorEnd (60s)            │
   │   substring → SW fuzzy; acceptIf confidence ≥ 0.95                    │
   ├───────────────────────────────────────────────────────────────────────┤
   │ Tier 2a — unique-substring  on speaker-filtered                       │
   │   verbatim, must be globally unique                                   │
   ├───────────────────────────────────────────────────────────────────────┤
   │ extra-words, whole-recording, glued-words                             │
   │   near-verbatim, in one place only: two is "ambiguous", not placed    │
   ├───────────────────────────────────────────────────────────────────────┤
   │ Tier 2c+d — llm-extract     on speaker-filtered, ONLY --llm-match     │
   │   embedding pre-filter + Claude Sonnet (bundled)                      │
   └───────────────────────────────────────────────────────────────────────┘
   ↓
Step A2 — a line in several places → the one closest to the lines around it
   ↓
Step B — reconcileOverlaps (post-pass)
   cross-talk nested  → drop inner
   cross-talk partial → trim later's start
   same-speaker partial → trim later's start
   same-speaker nested → flag for review
   ↓
one LineOutcome per line → report, counts, composition assembly
```

> The 2026-05 deletion (`wide-context` Tier 1 + `short-phrase` Tier 2b) was justified by `--cascade-debug` evidence across four corpora (a long interview, two variants of a short one, and a solo video recording). Both deleted Steps had **0 unique wins** on every corpus — every match was subsumed by another Step at the same timestamp, except for one beneficial case where `wide-context` picked an outlier on `"9:20."` that the consensus tiers correctly resolved to a different time. See `--cascade-debug` flag in the build CLI for the counterfactual instrument.

## Strategy × Scope × Step contract

`lib/build/match-cascade.ts` defines the primitives:

| Type | Shape | Notes |
|---|---|---|
| `MatchQuery` | `{ text, speakerId?, preferredTime?, anchor? }` | All info *about the segment*. Snapshot. |
| `MatchContext` | `{ alignment, alignmentBySpeaker?, priorEnd?, compositionText? }` | All info *about the surroundings*. Read-only snapshot. |
| `Strategy` | `(query, slice, ctx) => Promise<StrategyResult>` | Pure: no I/O dependent on outer state, no mutation of inputs. |
| `StrategyResult` | `{ kind: "matched", results } \| { kind: "no-match", reason? }` | Discriminated. `reason` is non-match telemetry, not part of `MatchPath`. |
| `Scope` | `(ctx, query) => AlignmentWord[] \| null` | `null` means scope unavailable for this query. |
| `Step` | `{ strategy, scope, acceptIf?, settlesTies?, path }` | One cascade entry. `path` is the static `MatchPath` tag. |

`locateOne` returns `{ kind: "matched", match, path }` on success or `{ kind: "no-match", reason? }` if every Step fell through.

### A line no step places

Every line without audio, whatever the reason, is in the composition as a **text-only clip** (`isTextClip`), and in the report with `unplaced`: why. The build ends with one list of them: speaker, text, reason (`lib/build/unplaced.ts`).

| `unplaced.kind` | From | Log line |
|---|---|---|
| `not-found` | no free step found the words, and the LLM tier was off (the default) | `[MISS]` |
| `ambiguous` | the words fit more than one place (`at`: where). Step A2 then places the line, so a finished build has none | `[MISS]` |
| `joined` | the line's words are on tape in 2-4 separate stretches: the reason says where each is and after which words to add `...` (`joined-line.ts`; never placed as one) | `[MISS]` / `[SCRIPT]` |
| `no-mapping` | the speaker has no recording | `[MISS]` |
| `unlocatable` | the LLM's passages are not in the alignment (`reason: "miss"`) | `[MISS]` |
| `low-confidence` | a match below `LOW_CONFIDENCE` | `[MISS]` |
| `filtered-out` | on the tape, in a part the retake windows left out (a struck clip in any composition turns them on) | in the closing list, with the time and the composition |
| `covered` | cross-talk that already plays inside the lines around it (gap bridge) | `[COVERED]` |
| `embedding-none`, `llm-none` | the LLM tier judged it not in the audio | `[SCRIPT]` |

A line `--skip-narration` leaves as text is not in the list: it was asked for.

## Tier-by-tier

### Step 0: time-anchor (opt-in, per line)

A draft line may end in `{@t}` — seconds (`{@754.3}`), `m:ss` (`{@12:34.5}`) or `h:mm:ss` — naming *where in the source* its take is. `parseDraft` lifts it into `segment.anchor` and strips it from the text; only the first piece of an ellipsis split keeps it. The time is on the **source clock** (the mediaRef alignment the matcher searches), not sequence or composition time.

Scope `anchoredWindow` slices the speaker's words to `[anchor − 120s, anchor + 120s]` (`ANCHOR_WINDOW_SECONDS`); strategy `nearestToAnchor` lists every place there that says the line and takes the one that starts **nearest the anchor**. A place is anything a free step below would accept: word for word, other word breaks, a misheard word, a few extra words (`allPlaces` in `near-verbatim.ts`). So the pin decides between takes, and how closely each matches does not. With no such place in the window the line falls through to the normal cascade. Anchored lines skip the LLM prewarm. Unanchored lines never enter this Step.

**On a line split by ` ... ` the pin names the first piece**, and the later pieces follow on from it: each is the first place after the piece before it. A later piece that has to come from another take is made a line of its own, with its own pin.

`descript pin <draft> <line> <time|take<N>>` writes the anchor without hand-editing (takes = the places Step 0 chooses from, over the whole recording, in time order); `descript swap <project> <comp> --draft <draft> <line>` then re-runs the build's plan and replaces only that line's clips in an existing comp (`lib/build/swap-line.ts`).

The intended writer is a take picker: transcript → choose takes → a verbatim draft whose lines carry `{@t}`. Evidence (`test/build-composition/verbatim.test.ts`): verbatim drafts already place lines with distinct wordings on the right take without anchors (different wordings disambiguate themselves); anchors are what gets the word-identical lines right.

### `--one-speaker`

`routeAlignment(route, true)` keeps the route's whole alignment instead of filtering to its `speakerId`. For solo recordings: diarization still tags stray words as a phantom second speaker (29 of 5,934 words on one solo recording), and filtering drops them, so any verbatim line containing one can't place (7 misses on that recording's verbatim draft without the flag, 0 with).

### Tier 0: fuzzy-substring on forward window

**Strategy**: `fuzzySubstring()` in `lib/build/match-cascade.ts`.
**Scope**: `forwardFromPriorEnd` — `[priorEnd, priorEnd + NEXT_LINE_WINDOW_SECONDS]`, over the route's own words (Stage 1b). Returns null when `priorEnd` is unset.
**Step**: `acceptIf: r => r.confidence >= NEXT_LINE_FUZZY_THRESHOLD`.
**Constants**: `NEXT_LINE_WINDOW_SECONDS = 60`, `NEXT_LINE_FUZZY_THRESHOLD = 0.95` (in `match-quote.ts`).

**Premise**: after matching segment N, segment N+1 most often appears in audio just past N's endpoint. Slice the alignment to a forward window from `priorEnd` and look for the draft text there.

**Algorithm**:
1. Scope slices alignment to `[priorEnd, priorEnd + 60s]`. Window starts strictly at `priorEnd` — no backward slop. Backward content is what made fuzzy SW lock onto an earlier local optimum (Mode A wrong-occurrence, seen three times in one long interview). Excluding it makes that mode structurally impossible.
2. Strategy runs `passageToTimestamps` over the slice — the draft's words in one run (case + punctuation insensitive, apostrophes preserved). Whole words: "experiment" is not in "experiments" (`wordRuns` in `match-quote.ts`, shared with Tier 2a).
3. Exact substring hit → confidence 1.0 (always above 0.95 acceptIf).
4. Smith-Waterman fuzzy fallback returns confidence — `acceptIf` filters to ≥ 0.95 (lets minor STT noise / contractions / extra fillers through). SW boundaries come from full pointer-matrix traceback.
5. Below 0.95 → cascade falls through to next Step.

The Strategy intentionally does NOT pass `query.preferredTime` to `passageToTimestamps`: the slice itself is the disambiguation, and within a forward window the legacy behavior was first-occurrence wins.

**Fires when**: well-structured drafts where draft order roughly tracks audio order. Empirically catches 40–65% of all matches.

**Doesn't fire**: the first line of a recording (no `priorEnd`; a heading resets nothing), paraphrased text, reordered/callback scripts, large gaps between consecutive draft segments.

### Tier 2: text-search Steps

Both use the `speakerFiltered` Scope: all of the route's own words (`ctx.alignment`, Stage 1b). Each builds its search transcript via `ctx.compositionText ?? slice.map(w => w.word).join(" ")` — `compositionText` (cleaned non-blocked tau text) wins when present.

#### Tier 2a — unique-substring

**Strategy**: `uniqueSubstring()`. Wraps `findUniqueSubstringMatch`. If the draft's words appear in one run *exactly once* in the speaker's transcript (whole words, punctuation ignored), locate that run with `findExactSubstring`; a run stitched across a real-time gap is no match. Catches pull-quotes copied verbatim.

#### Near-verbatim — extra-words, whole-recording, glued-words

A line the exact steps miss is mostly one the tape says almost word for word. Three rules, each for one way a transcript differs from a draft that quotes it (`lib/build/near-verbatim.ts`):

| Path | Places a line when | Searched |
|---|---|---|
| `extra-words` | every draft word is on tape in order, with at most 20% extra tape words among them (one is always allowed): "so it's [like] this double layer thing". Lines of 4 words or more | the next-line window, then the recording |
| `whole-recording` | Tier 0's fuzzy score and coverage gate pass: a misheard word in a long line | the recording |
| `glued-words` | the letters are the same and only the word breaks differ: `tictactoe`, `stand up` | the next-line window, then (4 words or more) the recording |

None of them chooses. A line that fits two places in the scope is `ambiguous`: no later free step may place it, and Step A2 chooses. Over 2,788 lines of eight real drafts that the exact steps place and the tape says once, each rule on its own found the same place or none (`cascade-no-llm.test.ts` holds them to it on one of the recordings).

#### Tier 2c+d — embedding pre-filter + LLM (bundled)

**Off by default.** `build --llm-match` (and `swap --llm-match`) turns it on. Without it nothing is asked of a model, the pre-warm included, and a line only it could place is unplaced as `not-found`.

**The seam**: `FindPassages` in `match-cascade.ts`, one function: a draft line and a transcript window in, its passages or a typed reason (`embedding-none`, `llm-none`) out. `locateSegments` takes it as `opts.findPassages` and `cascadeWith` puts it last in the cascade. The real one is `findPassagesByLlm` in `lib/build/llm-match.ts`, which owns the API client and key, prompt, pre-filter, cache and debug log; `planBuild` loads that file only when the flag is given. Tests pass a stand-in.

**Strategy**: `llmExtract(find)`. Embedding chunks the transcript (30/80/300-word windows sized to draft length), scores against the draft embedding, narrows to top chunks. If top score is below the per-store threshold → `{ kind: "no-match", reason: "embedding-none" }`. Otherwise sends the narrowed transcript to Claude Sonnet, parses passages from the response.

The pre-filter and LLM stay bundled because the LLM's narrowed transcript is *built from the embedding scores*. Splitting into separate Steps would either re-run the embedding API per-segment (10–100× slowdown) or thread embedding scratch state through `MatchContext` as scratch space used by exactly one downstream Step — hidden coupling.

LLM cache is content-addressable SQLite, keyed on `(prompt, model, input)`. Hit/miss is operational telemetry only — counted via `flushLLMCacheStats()` and printed by the build after matching (`LLM cache: N/M hits`, with `--llm-match` only). Not part of `MatchPath`.

## Step A2: a line in several places (`lib/build/near-lines.ts`)

The cascade reads a line with what is before it only. When every line has been through it, a line whose words are on the tape in several places, with no `{@t}`, is put at **the place closest to the lines around it**. The rule is in [episode-sources.md](episode-sources.md), "Which place a line means"; it is the same for every line of every source. A place is asked for its seconds from the end of the line before to its start, and from its end to the start of the line after; the less of the two counts. Over `NEXT_LINE_WINDOW_SECONDS` from both, the line is a **guess**: it keeps the place the cascade gave it, else gets the nearest one however far, on either side (the first, when nothing around it is placed), and of a run of takes the last. The outcome then has every place (`guess`), and the build lists it (`LocateResult.guesses`).

- **What stands still**: a line in one place, a pinned one, and the pieces of a ` ... ` line (the closest-takes pass puts those). The others are placed closest first, each then standing still for the rest, so a row of short lines follows on.
- **Not word for word**: such a line is chosen between the places within a minute of its neighbours, when there are two or more. One the cascade found in several places, none of them chosen so, is placed at the end by the same rule, guess and all.
- **Runs last** in `settleLines`, after the anchor rescue, the gap bridge (which knows words the sequence dropped) and the closest takes. It logs `[NEAR]` for each line it moves, `[GUESS]` for a guess. `lib/episode/takes.ts` asks the same passes, so `pull`, `apply` and `pins` agree with the build.

Measured on 13,287 sentences cut out of four interviews with holes between them, where the true place is known: of the 1,439 of one or two words, 1,393 are right, 38 wrong and 8 not placed. By the cascade alone it is 1,269, 121 and 49. Choosing past a minute added 4 right and 2 wrong, which is why such a line is named.

A run of retakes is where this answer is weak. `lib/build/repeats.ts` lists those lines (`LocateResult.repeats`), and the build prints them at its end.

## `MatchPath` enum

The cascade tags each match with a `MatchPath`:

| Tag | Source |
|---|---|
| `time-anchor` | Step 0 hit (draft `{@t}`) |
| `next-line` | Tier 0 fuzzy-substring hit |
| `unique-substring` | Tier 2a hit |
| `extra-words`, `whole-recording`, `glued-words` | near-verbatim hits, one place only |
| `llm` | Tier 2c+d hit (cache-transparent — same tag for hit and miss) |
| `anchor-rescue` | placed or moved by the lines around it (rescue, Step A2) |
| `skip-narration` | `--skip-narration` mode → script clip, no matching attempted |
| `no-mapping` | speaker has no route → text-only clip |

`embedding-none` and `llm-none` are *not* in `MatchPath` — they're non-match reasons surfaced via `[SCRIPT]` log lines and `StrategyResult.no-match.reason`, not counters.

## Stage 1b: each route's own words

`routeAlignment(route, oneSpeaker)` in `route-words.ts` is the word list a speaker's lines are matched against: the route's alignment filtered to its `speakerId` (whole with `--one-speaker`), hyphens split. `locateSegments` computes it once per route and passes it as `ctx.alignment`; `pin` and `swap` list takes from the same function.

Two routes can share a `speakerId`: one voice in two recordings, say an interview and narration recorded on its own. Each is matched against its own recording, whose times its clips cite. When both are one draft speaker's, `recordingOfLines` (`lib/build/line-recording.ts`) says which of the two each line is of, before the cascade: the one that has its words, else the one where they are closest to the lines around it. (`MatchContext.alignmentBySpeaker`, a map by speakerId, can hold only the first of the two, so the build leaves it unset; the cascade tests use it.)

## Step B: overlap reconciliation

**Location**: `lib/build/overlap.ts` (`reconcileOverlaps`, and `resolveOverlaps`, which applies it to the outcomes). Called from `locateSegments` as its last pass.

**Why it exists**: compositions are 1D timelines. When two matched taus reference overlapping audio time ranges, the overlap REPLAYS in the comp output — each tau plays its slice of the combined audio mix in sequence, regardless of who was speaking. So overlapping matches need to be reconciled before composition assembly.

**One recording at a time**: a time means nothing in another recording, so intervals with different `recording`s (mediaRef ids) never overlap. The same holds everywhere `locateSegments` compares times: the next-line hint borrowed from another speaker, gap occupancy, the anchor rescue, the gap bridge and the closest-takes window all read lines and words of the line's own recording only.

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

Cascade resolution:
- Host's quote → Tier 0 hits Host's per-track alignment, returns `10.0 – 12.0`.
- Guest's quote → Tier 0 hits Guest's per-track alignment, returns `11.0 – 11.3`.

The lines' outcomes have both placed. They overlap.

Step B reconcile:
- Host (10.0–12.0) contains Guest (11.0–11.3); different speakers → **drop Guest's match**.
- Only Host's line is `placed`; Guest's is `dropped-nested`.

Composition assembly:
- One tau referencing combined audio `10.0 – 12.0`.
- Plays Host's full sentence; Guest's "yeah" is heard as natural cross-talk in the mix.
- One tau, one playback, no double audio.

## Output and stats

```
Match paths:
  Next-line         332   Tier 0 — localized verbatim, free
  Unique substring   35   Tier 2a — verbatim pull-quote, free
  LLM                81   Tier 2c+d — embedding pre-filter + LLM extract
LLM cache: 253/253 hits          (--llm-match only)

[ELLIPSIS-WARN] 2 ellipsis piece(s) under 3 words — Tier 0 may pick wrong audio occurrence:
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
| `Match paths:` rows | how many quotes resolved at each tier; lower-numbered tiers should dominate in healthy builds |
| `LLM cache: N/M hits` | with `--llm-match`: operational telemetry — fully cached steady-state builds make zero API calls |
| `[ELLIPSIS-WARN] …` lines | ellipsis-split pieces too short to anchor uniquely (`<3` words). Each piece may match a wrong occurrence — verify or rework the split |
| `[CLOSEST] …` lines | an ellipsis piece moved to the take closest to its line's other pieces (was: the first occurrence after the previous line) |
| `[CLOSEST-AMBIGUOUS/TIE/FAR/NO-PATH] …` lines | an ellipsis line the closest-takes pass couldn't choose for (no anchor piece, too many occurrences: per-piece matches kept — lengthen a piece or `{@t}`-pin one), chose between equally close takes (earliest), placed a short piece > 20 s from its anchor, or couldn't order. Also in `stats.closestTakeWarnings` |
| `[SCRIPT] …` / `[MISS] …` lines | a line with no audio, as the loop reaches it (a later pass may still place it). Reason in parens |
| `N line(s) not placed` | the last thing a build prints: every line that ended with no audio, and why |
| `[RECONCILE] dropped/trimmed/flagged` | Step B's cleanup numbers; non-zero is normal |
| `[FLAG …]` lines | same-speaker nested overlaps Step B couldn't auto-fix; need a human decision |

## Where each piece lives

| Component | File |
|---|---|
| Cascade primitives (Strategy/Scope/Step/MatchQuery/MatchContext) | `lib/build/match-cascade.ts` |
| `locateOne` orchestrator | `lib/build/match-cascade.ts` |
| The near-verbatim searches | `lib/build/near-verbatim.ts` |
| Strategies (`fuzzySubstring`, `uniqueSubstring`, `extraTapeWords`, `fuzzyAnywhere`, `gluedWords`, `llmExtract`) | `lib/build/match-cascade.ts` |
| Scopes (`forwardFromPriorEnd`, `speakerFiltered`) | `lib/build/match-cascade.ts` |
| `TODAY_CASCADE: Step[]` (the free Steps), `cascadeWith(find?)`, the `FindPassages` seam | `lib/build/match-cascade.ts` |
| Which recording a speaker's lines are in (`discoverSpeakerMapping`) | `lib/build/speaker-route.ts` |
| Retake windows (`getActiveWindows`); a line they kept from the search (`filtered-out`) | `lib/build/active-windows.ts`; `lib/build/filtered-out.ts` |
| The words a route's lines are searched in, and who talks in a gap (`routeWords`, `routeAlignment`) | `lib/build/route-words.ts` |
| The walk down the draft (`placeLines`), its confidence cutoffs | `lib/build/place-lines.ts` |
| Asking the LLM tier ahead (`prewarmPassages`) | `lib/build/llm-prewarm.ts` |
| A line in several places: the closest to its neighbours; which of those are said again at once | `lib/build/near-lines.ts`; `lib/build/repeats.ts` |
| Anchor rescue; gap bridge | `lib/build/rescue-fragment.ts`; `lib/build/gap-bridge.ts`; run in order, with the closest takes and `near-lines.ts`, by `lib/build/settle-lines.ts` |
| Counterfactual debug (`locateOneWithTrace`) + `--cascade-debug` summary | `lib/build/match-cascade.ts`, `lib/build/cascade-debug.ts` |
| Tier helpers (`passageToTimestamps`, `findUniqueSubstringMatch`) | `lib/build/match-quote.ts` |
| The LLM tier (`findPassagesByLlm`), its cache + `flushLLMCacheStats` | `lib/build/llm-match.ts` |
| `MatchPath` enum + `MATCH_PATHS` table | `lib/build/match-quote.ts` |
| Step B reconcile | `lib/build/overlap.ts` |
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
| Ellipsis line → closest takes (`[CLOSEST]`) | `lib/build/closest-take.ts`; tests `test/build-composition/closest-take.test.ts` |
| Stats fields (`BuildCompositionStats`) | `lib/types.ts` |
| Cascade unit tests (Strategy/Scope/`locateOne`/`buildAlignmentBySpeaker`) | `test/build-composition/match-cascade.test.ts` |
| Pure-function tier tests | `test/build-composition/unit.test.ts` |
| Apply-side tests | `test/build-composition-edits.test.ts` |
| Real-LLM tests (`npm run test:evals`, gated on `ANTHROPIC_API_KEY`) | `test/build-composition/match-quote.test.ts` |
| Take selection on verbatim drafts: anchors, `--one-speaker` (no LLM) | `test/build-composition/verbatim.test.ts`; breakdown via `test/build-composition/verbatim/eval.ts` |

## Tuning knobs

- **`ANCHOR_WINDOW_SECONDS` (120s)** — Step 0's reach either side of a `{@t}` anchor. Width barely matters because Step 0 takes the nearest occurrence; it only has to cover the take plus some anchor slop.
- **`NEXT_LINE_WINDOW_SECONDS` (60s)** — how far past `priorEnd` the Tier 0 scope looks, and how far from its neighbours a line in several places may be put. 60s on one long interview's draft captured 95% of theoretical max localized matches; further widening has diminishing returns.
- **`NEXT_LINE_FUZZY_THRESHOLD` (0.95)** — Tier 0's `acceptIf` cutoff. `1.0` = verbatim only. Window-from-priorEnd makes the old "backward-wrap" wrong-occurrence mode impossible, so 0.95 is safe; lower thresholds risk fuzzy locking onto unrelated repeated phrasings inside the window.
- **`MIN_ELLIPSIS_PIECE_WORDS` (3)** — at parse time, any piece in an ellipsis-split group with fewer words gets surfaced via `[ELLIPSIS-WARN]`. Short pieces (e.g. `"Yeah"` in `"Yeah ... so the burger thing"`) anchor independently in the priorEnd window and may pick the wrong occurrence. After matching, each line of two or more matched pieces re-chooses its takes together (`[CLOSEST]`, `lib/build/closest-take.ts`): candidates are every verbatim occurrence of each piece's words by its speaker inside the line's window (after the previous line's match, before the next one's, within 60 s of the line's own matches); a Viterbi pass picks one per piece in draft order minimising Σ√gap between consecutive pieces, plus 2 for a gap another speaker talks in — concave, so a piece goes to the take said in one run with its neighbour rather than splitting a jump; ties → earliest. The cascade still decides how a piece matches at all: a `{@t}`-pinned, fuzzy (< 1.0) or LLM-matched piece is a fixed point. A line needs an anchor (fixed, unique in the window, or ≥ 4 words); one without ("But ... the"), or with a piece of > 40 occurrences, keeps its per-piece matches and is reported.
- **`EXTRA_WORDS_SHARE` (0.2) / `PLACE_MIN_WORDS` (4)** — extra tape words `extra-words` allows, as a share of the line, and the shortest line a near-verbatim rule places away from the line before it.
- **`HIGH_CONFIDENCE` (0.55, `line-outcome.ts`) / `LOW_CONFIDENCE` (0.4, `place-lines.ts`)** — match confidence cutoffs (after `locateOne` returns). Below LOW = miss; between LOW and HIGH = matched-but-flagged.

## Validation

Layered tests, all offline but the real-LLM ones:
- **`locateSegments` whole** (`locate-segments.test.ts`): small made-up recordings through the real free steps and post-passes; the LLM tier is a stand-in.
- **Cascade machinery** (`match-cascade.test.ts`): each Scope's slice rules, `locateOne` order/fallthrough/`acceptIf`/non-match-reason propagation, `buildAlignmentBySpeaker` precompute.
- **Tier helpers** (`unit.test.ts`): pure helpers in isolation (`passageToTimestamps`, `findUniqueSubstringMatch`, `reconcileOverlaps`).
- **Real-LLM** (`match-quote*.test.ts`, `npm run test:evals`): exercise `findPassagesByLlm` on cleaned transcripts; gated on `ANTHROPIC_API_KEY`.
- **Take selection** (`verbatim.test.ts`): verbatim and anchored drafts through `parseDraft` + the cascade, exact ground truth per line.

Integration validation today is manual `descript build … --dry-run` against a known project. The dry-run prints the full `Match paths:` table, `LLM cache: …`, `[SCRIPT]`/`[MISS]` lines, reconcile stats and `[FLAG]` lines, so a human can verify before committing the live edit. It exits 1 where the save would be refused (the name is in use, or the composition is frozen). Bit-identicality of the pipeline is also validated by diffing dry-run output across branches.
