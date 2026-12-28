# Composition round trip — edit a frozen cut through markdown

Status: in use. One episode's listen notes went through it in five rounds on a clone
(2026-10-24/25): every join judged, HEALTHY after each push. The ear check of that cut is the open
item.

## Why

After a cut is frozen, a composition holds work the draft can't rebuild:
auto-ops filler cuts, FST micro-edits, seam nudges, redactions. Rebuilding from the draft throws
all of it away. This path keeps the composition and edits it in place:

```
comp-pull  → <dir>/draft.md + draft.map.json     (the comp as pair-format markdown + word map)
edit draft.md                                     (by hand, /pair-rework, the judges)
comp-push  → plan + in-memory replay + save gate (dry run) → --apply saves one commit
```

When an episode's `data.toml` names the project and several sequences, `comp-pull` writes the
unlabelled one's lines bare, as the draft does, and ends a line in `{@t}` where it plays another take than its words
would get. `comp-push` reads both back.

The pulled markdown is the "transcript" of the cut: every word in it is audio in the comp.
Editing it is the post-freeze draft.

## From the episode's own draft: `descript apply`

When an episode's `data.toml` pairs the composition with a draft (`descript check` holds the
two word for word, fillers apart), there is no need for a second markdown and a map file:

```
edit the draft
descript apply <episode> [--composition <name>]            (dry run: plan, replay, verify, gate)
descript apply <episode> --apply                           (saves one commit)
```

`apply` pulls the composition in memory, writes the draft's differences onto that pull
(`lib/comp-roundtrip/from-draft.ts`), and runs the same push. An unchanged draft of a
composition plans nothing. A new line goes in from its speaker's sequence (a bare one from the
sequence `data.toml` marks `unlabelled`), and which take it means is in
[episode-sources.md](episode-sources.md), with the whole of what "in step" is. A clip of a
recording `data.toml` does not name is left alone.
Fillers the draft keeps and the composition has cut stay cut. When the composition was edited by hand
since the two were last in step, `apply` refuses and names the edits ("Whose change it is" in the same
file): a `descript pull` takes them into the draft first. Afterwards the composition is
frozen (`lib/episode/stage.ts`), which it already was if anything but a build and its passes
had touched it. The other direction is `descript pull`.

The round trip compares the result with the markdown the plan was made from. `apply` also asks the draft itself
(`notPlayed` in `lib/episode/comp-plays.ts`): a result whose words are not the draft's, fillers apart, is not saved.

The dry run of `apply` and `comp-push` also lists the new joins that would land on a sound, loud at the
edge or the other speaker's (`lib/lint/rough-joins.ts`): `tau-cut-sound` run on the composition as it is and as
it would be. It is a warning and stops nothing. It goes by the audio already on this machine, and says when
there is none.

## What a push can do

| change in the md | compiled to |
|---|---|
| words / a line deleted | replaceTau: the kept pieces of each touched clip (cut point = gap midpoint) |
| lines reordered | split at the line boundary (same piece mechanism), then `moveTaus` for the fewest clips that can move |
| a line (or a ` ... ` piece) restored from the recording | a new clip for that source span, inserted after its predecessor; said in several places, the one closest to the lines around it ([episode-sources.md](episode-sources.md), "Which place a line means") |
| a word in a line restored (auto-ops cut it) | searched in the source gap between its matched neighbours |
| words added at a line's edge that the recording has right against its clip | that clip extended over them (no search) |
| a heading added, deleted, reworded or moved | its marker the same (`lib/comp-roundtrip/headings.ts`). Only the marker: a new heading gets no card, and a deleted one leaves its card |
| text that is not on tape | **refused** and reported — never guessed |
| every line deleted | **refused**: a composition cannot be empty |

Clips the diff doesn't reach are untouched: same id, span, gain, effects, blocked state. That is
what keeps FST work in place.

## The standard (acceptance)

A push is correct when all of these hold, checked in memory on every dry run and again live:

1. **Identity.** Pull → push with no edit = an empty plan.
2. **Round trip.** After the push, a re-pull's (speaker, word) stream equals the edited md's.
3. **Preservation.** Every clip outside the touched set is byte-identical to before.
4. **Gate.** The save gate is clean (no structural errors, no new tau-text-drift).
5. **Live.** On a clone: the save is accepted, `validate` is HEALTHY, a fresh re-pull still
   matches (2), and lint shows no new errors.
6. **Ear.** The seams the push made play clean (human check; the plan lists them with comp times).
7. **No doubled audio.** No two clips next to each other play the same stretch of the recording
   unless they already did: a restored span over audio the clip beside it plays is never saved.
   An overlap that was there before, by as much or more, is told by its audio, whatever ids the
   clips have now; it is listed, and stops nothing.

**Edge words.** Before any search, a restored stretch is checked against the clip it touches on
its line: if its words, verbatim (`tokenKey`) and by the same speaker, are the recording's words
immediately before the next kept word's clip (that word opening the clip) or immediately after
the previous one's (closing it), with no other word between, the span is taken from there and
ends (or starts) exactly at the clip, which the merge then extends. Between two such clips the
span fills the gap, unless the line has a ` ... ` there (the draft's cut). Otherwise the search
below runs as before. `apply` writes a draft's added edge words onto the line of the same
speaker's word they touch (a word on a draft line of its own joins the line it leads into), so
they keep that neighbour; on a line of their own they were placed as free text and could land
on another sentence's take.

Test cases (each on a throwaway clone, never the real project): delete a word, delete a line,
trim a line's head/tail, reorder two same-speaker lines, reorder across speakers, move a line
across a section heading, split a line and move half, restore a dropped line from the
recording, restore a filler auto-ops cut, an unsupported word change (must refuse), and a
combined multi-edit.

## Judging the joins (smoothness)

Every cut a push makes is an audible seam, so a rework is judged before `--apply`:

- `comp-push … --seams <dir> --seams-base <original.map.json>` writes the would-be cut as a
  splice-ledger draft (`<dir>/draft.md` + `transcript.md`; `seamView` in `lib/comp-roundtrip/across.ts`),
  only when nothing blocks the push — the ledger never describes a cut that can't be saved.
  The original pull is the transcript, so only cuts made since the freeze show; each one — a
  word-level trim inside a turn included — is its own block seam. `comp-seams <older> <newer> <dir>`
  does the same offline for two pulls.
- A join-scoring pass over `<dir>/draft.md` (an external skill; not in this repo) scores every pending join. Verdicts are keyed by the
  join's text, so they carry across rounds: only a round's new joins go pending.
- The dry run also names **twin copies** (`twinCopies`, same file): a kept 2–3-word run whose
  identical twin sits right before where the tape resumes ("they have. They have") prints a ⚠ to
  check by ear.

`lib/comp-roundtrip/across.ts` holds everything that compares two pulls — `matchAcross` (words by
speaker + track time; a moment played twice, like a cold-open teaser, matched in order),
`timesAcross` (`comp-times`), `seamView` and `twinCopies`.

## Undo

There is no FST History row for a push (moves, inserts and marker anchors have no inverse there).
The undo is the round trip itself: pull the pushed comp, push the pre-edit markdown back. Deleted
words come back from the recording, moves go back, markers re-anchor. Proven exact on a full episode (below).
Restored clips carry their natural pauses, not the old silence-trimmed ones (+0.9 s over 12
restored spans in the case below) — re-run the `silence` op if that matters.

## After a push

New seams can land where the other speaker's track has sound. Re-run the bleed op, which is
idempotent and catches them:

```bash
just descript edit redact-bleeds <project> --composition <comp> --dry-run   # then without --dry-run
```

In the big case below, the push made 4 bleed seams; the dry run found all 4.

## Results — one full episode draft, 2026-10-24

Cases (kept outside this repo): `base.md` (the pull, byte-identical to a live pull of a fresh
clone) and 13 edited copies written by a separate agent before the push existed. They ran through
an offline, in-memory runner against the project's backup; the committed coverage is the unit
tests.

| case | result |
|---|---|
| 01 delete word · 02 delete line · 03 trim head · 04 trim tail | PASS — one clip re-cut each |
| 05 reorder same speaker · 06 reorder cross speaker | PASS — 1 move (06 also splits a clip) |
| 07 move across heading | PASS — audio unchanged, 1 marker re-anchored |
| 08 split and move | PASS — 3 moves, 1 split |
| 09 restore line · 10 restore filler | PASS — 1 new clip, inserted in place (no moves) |
| 11 illegal word change | PASS — refused, original word kept, nothing changed |
| 12 identity | PASS — empty plan |
| big (5 notes, 11 edits) | PASS — 108 words cut, 2 restores, 3 moves, 2 markers, e11 refused |

Every PASS = round trip (my stream) + the independent `toScript` dump path + the edited file itself
(or, for refusals, the file with the illegal edit hand-reverted) + preservation + headings + save gate.

Live (on a clone): big pushed with `--allow-refused` → saved, fresh
fetch reads back as the edited md, `validate` HEALTHY, no new lint errors, a fresh pull equals the
expected file in words, speakers and heading positions. Then the undo (push `base.md` back): saved,
fresh pull **byte-identical to the original base.md**, HEALTHY. Unit tests:
`test/comp-roundtrip.test.ts`.

Bugs the fixtures caught that the mechanical bar missed: markers not following a moved line
(applyEdits' batch re-place undid explicit anchors); a refused change deleting the word it replaced;
mid-clip markers mis-placed by the pull; the fuzzy matcher stealing single words from a
neighbouring line (would splice audio from the wrong place — now density-guarded); restores failing
on lines the auto-ops had filler-cut (search now skips up to 3 source words).

Open: the ear check (seams list per push); `--allow-refused` policy for real use (default refuses to
save with refusals); restores in two stretches of one push can interfere (push them
separately). `lint --fix` leaves `seq-stored-vs-rebuilt` warnings alone.
