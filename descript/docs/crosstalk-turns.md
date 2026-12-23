# Crosstalk turns

How the `tau-crosstalk` lint rule sorts its rows into crosstalk and continuers, and how the `spread-crosstalk` batch acts on them. The class comes from what happens to the floor around an overlap, not from how many words the interloper said. Code: `lib/lint/rules/tau-crosstalk.ts` (detection, turn shape) and `lib/spread-crosstalk-edits.ts` (the batch).

## Detection

An overlap is both tracks above the loud floor at once, spans merged across small holes. A span becomes a row when it lasts at least `MIN_REPORT` (0.25 s), or between `CONTINUER_MIN_REPORT` (0.10 s) and that when the interloper says a real word inside it (`admitSpan`). The holder is the speaker with more bleed-guarded word mass in ±1 s; the other is the interloper.

## Turn classes

Each admitted span gets four features, all measured on the sequence clock (what the listener hears): the interloper's **lead** (how long before the overlap their utterance run began; words ≤ `RUN_GAP` 0.3 s apart are one run), their **extension** past the overlap (words chained across gaps ≤ `TURN_CHAIN_GAP` 0.7 s), the holder's next **pause** (≥ `HOLDER_PAUSE` 0.4 s), and how much the holder is voiced during the extension. `classifyTurn` reads them in order:

- **Floor switch**, three kinds:
  - *takeover*: the interloper carries on at least `TAKEOVER_EXT` (0.7 s) past the overlap and the holder gives way.
  - *both-continue*: the same extension, but the holder keeps talking too.
  - *finishing-speaker*: the interloper's run began at least `FINISHING_LEAD` (1.0 s) before the overlap. They are the outgoing speaker finishing while the other came in early, so the rule's holder and interloper labels read backwards here.
- **Yield**: not a floor switch, and the holder pauses within `YIELD_WITHIN` (0.6 s) of the overlap end. Space was given.
- **Interjection**: anything else. The interloper stops and the holder talks straight on.

Floor switches and yields get the category `crosstalk` (tier Fix). Interjections get `continuer` (tier Check), whatever their words: a reaction, a laugh, or an aborted fragment. A one-word "Now" that starts "Now okay so the paper has…" is a takeover, not a continuer. Both carry `turn`, `turnSub`, `holder` and the four features in `Issue.data`, and the label is in the message.

The category is not part of which finding a row is. An edit beside an overlap can turn an interjection into a yield, or back; the row's identity is its span on the two recordings, so an ignore holds and the row keeps its id in `descript problems`. `tau-continuer` is an old name. What was stored under it is read as a `tau-crosstalk` continuer (`lib/lint/rule-names.ts`), and `lint --rule tau-continuer` and `problems --rule continuer` list only those. `--rule tau-crosstalk` lists both kinds; `problems --rule crosstalk` lists crosstalk without the continuers.

## The spread batch

`spread-crosstalk` plans only the `crosstalk` rows. Interjections stay in FST for a listen-through.

**Direction.** The speaker who holds or finishes the floor plays first, and the one coming in is moved after: holder first for takeover, both-continue and yield, and the interloper first for finishing-speaker (`turnDirection`). The other direction is a fallback, used only when the turn direction has no plan (the planner threw) or fails at apply time. The row then records `fallback`, and the CLI lists those rows to listen to. FST marks the turn-direction spread button with ★.

**Cost cap.** `--max-spread <s>` is off by default. With it set, a row whose turn-direction spread would inject more than that is left for manual. The cap never swaps to the cheaper reverse direction, and it is checked again on the cost actually paid at apply time.

**Skips.** A row is never auto-spread when the interloper's run has no words (a laugh or other nonverbal sound, with no phrase edge to move), when neither direction has an offer, or when the words are **doubled**: at least two of the interloper's run words, and at least half of them, match the holder's words within ±0.35 s. That is the two of them saying it together, or bleed that got past the guard, so which side is the holder is arbitrary there and a spread would play the words twice.

**Dedupe and covered rows.** The lint emits one row per composition that plays a span, so rows are first deduped per sequence span. Rows then apply latest-first. A spread's lowest insert point can sit below the next row's span, so a row starting inside an already-applied spread's window is marked *covered* and not re-planned, and a row straddling that point is planned on its still-valid part only (`applySpreadRows`).

## Tight seams

The other end of the scale: the outgoing voice has hardly stopped before the other starts, so no cut fits between them ("take the host, and you get the guest"). `tau-tight-seam` (`lib/lint/rules/tau-tight-seam.ts`) measures from the end of one speaker's phrase to the start of the other's, not word to word, because a spread can add room only at the edge of a phrase. It reports a seam under 0.3 s, down to an overlap of 0.1 s; a deeper overlap is crosstalk. Tight turns are how two people talk and not a fault in themselves, so the tier is Info.

`descript edit spread-tight-seam` opens each to 0.3 s. It shares the apply path with `spread-crosstalk`, but its rows carry no turn, so it takes the cheaper direction. A row that would cost more than 0.2 s over that target is in the middle of fast back-and-forth, and is left for a person. One pass can leave a new tight seam beside one it opened; run it again.

## remove-continuers

`remove-continuers` does not act on the lint's continuer rows. It has its own energy-burst detector (short bursts under a dominant floor holder), so the classes above do not change what it removes. The one link: it keeps any burst that is part of a real turn (`isTurnBurst`), measured with the lint's own turn shape (`turnReach`: the same run gap, chain gap and bleed guard), so a word is never cut off the start or end of a turn.

## Evidence

The thresholds come from one long two-speaker interview, whose 432 overlaps bunch into three corners of a table of extension by holder's pause. Taking the turn direction there cost 179 s of silence over 156 spreads, against 238 s for the cheapest direction each time, and no row needed the fallback. No other recording has been measured.

## Limitations

- **Rows from different sequences.** Dedupe and the covered-window check compare raw `s0`/`s1` values across all rows. Two sequences with crosstalk in one project (two interviews, say) each have their own clock, so rows from the two could be wrongly merged or marked covered. Give `--sequence` there.
- **Long phrase walks.** A cheap spread can still move a long stretch of the moved speaker's track. The cost cap does not catch it.
- **No offer on short overlaps.** Short overlaps with no labelled word inside the span on one track have no phrase-edge anchor in either direction and need a manual spread.
