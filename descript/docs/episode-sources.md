# An episode's sequences, and what "in step" means

An episode lives in three layers: recordings with words, a draft, and a composition. `descript check`, `sync`, `pull` and `apply` all rest on the four statements below. The types are in `lib/episode/sources.ts`.

1. **An episode has sequences.** Each has a transcript file and its speakers. None is special: two people can talk in one, one person alone in another, and one person can be in several.
2. **A draft line is a cut of its speaker's words** in one of the sequences that speaker is in. The label says who: `> Name: …`. A bare paragraph has no label; `data.toml` says which sequence such lines are of.
3. **A composition plays a stream of (sequence, word)** in playing order (`lib/episode/plays.ts`).
4. **In step** is one relation between a draft and that stream (`inStep` in `lib/episode/comp-plays.ts`).

## Naming them: `data.toml`

One sequence:

```toml
[descript.sequence]
name = "adam and don"          # optional: default is the multi-track sequence
transcript = "transcript.md"
```

Several:

```toml
[[descript.sequence]]
name = "Adam and Gwyn"
transcript = "transcript.md"

[[descript.sequence]]
name = "Narration"
transcript = "narration.md"
unlabelled = true
```

| Key | What it says |
|---|---|
| `name` | the sequence's name in the project |
| `transcript` | the file that must equal the sequence's text |
| `unlabelled = true` | the draft's bare paragraphs are cut from this sequence. One sequence at most. `narration = true` is the older spelling, and means exactly this |
| `speakers = ["Adam"]` | who is in it. Default: the labels in its transcript. Needed only for a transcript with no labels in a sequence that is not the unlabelled one |

**A transcript may be labelled or bare.** With one voice in it, a label says nothing, and a bare paragraph can be copied into the draft. Which it is, is read from the file, and `sync` keeps it. `dump --sequence` writes the unlabelled sequence bare, and any other as its file is.

**With no sequence unlabelled**, bare paragraphs are text only, and are never compared with the composition. `check`, `pull` and `apply` say so when the draft has any.

**A legal line** is words in a row from its speaker's transcript, in one of their sequences, with ` ... ` where something is left out. It is one rule for every line. Words other people say in between do not count: a short interjection plays with the line ("What a build adds", below), and a longer turn, or a long silence, is left out, a clip each side. A comma or a capital that is not the transcript's is a warning (`draft as transcribed`) and fails nothing, for a build does not read them.

**A speaker in two sequences** needs nothing written. A line said in one of them is of that one. A line said in both goes to the place closest to the lines around it, in either. A `{@t}` is a time in seconds, and names the place nearest it in any of the speaker's sequences. The two have their own clocks, so a `{@t}` can fit both to a fiftieth of a second. The build then takes the first and prints `[TIE]`; more words tell them apart.

## In step

A draft and a composition are in step when all four hold:

- **Words.** The composition plays the words the draft keeps, in the draft's order. Only a hesitation ("um", "uh") may be in the draft and not be played.
- **Places.** Each line plays the place on the tape the line means (below), whichever sequence it is cut from.
- **Nothing waits.** No line that is on tape is still a text clip.
- **Headings.** The composition's markers are the draft's headings: the same text, at the same place, in the same order (below).

`check` fails when it does not hold, `pull` changes nothing when it does, and `apply` plans nothing when it does.

Said, but no part of the relation:

- **Clips of no sequence of the episode**: an AI voice's patch, a stray recording, a clip that plays a raw file and not its sequence. `check`, `pull` and `apply` list each with its words. None is written into a draft, and `apply` never takes one out. A draft line that such a clip is heard saying stays, and is not asked for on a transcript. Which line that is: one that says the whole of the clip's words, by its speaker where the clip plays a source's own recording, with the words around it that are heard around the clip (`lib/episode/apart-lines.ts`). Where that names no line, or two, the clip has none. `apply` then refuses and names the clip, when it plays a source's own recording or when the draft said it the last time the two were in step: cut the clip with `edit-comp`, or give the draft its line.
- **The level of a heading.** A marker has none, so `#` against `###` is no difference. A pull writes a new heading as `##` and leaves the level of one that stays.

## What a build adds

A clip plays all that is said in its stretch of the recording, so right after a `build` the two can differ by a few words:

- **The other speaker's**, said inside a line: "Mm-hmm", "Nice". A legal line runs on past them, and its clip plays them. The build does not cut around them: a cut each side of every "yeah" is a jump each time, where the draft asked for one line.
- **A word between two lines** that are half a second or less apart. The lines become one clip, and the word is heard.
- **A line it could not follow**: placed by nearly its words, or played as part of another line's clip.

The build lists them when it is done, a line each, with the number of words of each kind. `check` then fails, with the same number, until the draft and the composition say the same:

- `descript pull` writes what plays into the draft. It needs no `--force`: the draft on record is the one that was built, so the difference is the build's. An interjection becomes a line of its speaker's, and the line around it two.
- Or word the line so that a cut is there (` ... `, or two lines), and build again.

`apply` refuses until one or the other is done. Two people talking over each other are not judged: the sequence's text has one word after another, and what is under them is not in it. A clip that plays such a sound passes.

## Whose change it is

A draft and a composition that differ do not say which of them was edited. So the last time they were in step is kept, in `.in-step/<composition>.json` beside `data.toml`: a draft that said just what the composition played then.

- `build`, `pull` and `apply --apply` write it when they are done. (After a `build` it is the draft that was built, though the composition may play a few other words: "What a build adds", below.) Any command that finds the two in step writes it too, `check` among them. `sync` carries it along with the draft. A command that finds a difference and settles nothing leaves it as it is.
- What the draft has against it, you wrote. What the composition plays against it was done to the composition: a cut by ear, a clip dragged out or moved, a marker. A level, an effect, a silence trim or a filler cut is no change here.

So most edits need no flag:

| Edited since | `apply` | `pull` | `check` names |
|---|---|---|---|
| the draft | puts it in | takes nothing, and names the edits that wait for an `apply` | `apply` |
| the composition | refuses, and names what was cut or added | takes it into the draft | `pull` |
| both, in different places | refuses, and names both | takes the composition's edits and keeps yours; then `apply` puts yours in | `pull`, then `apply` |
| both, and the two cannot be put side by side | refuses, and shows both | refuses, and shows both | `pull`, which lists them |

All three ask one function (`movedOf`, `lib/episode/three-way.ts`). With no record `check` cannot say, and names both ways round.

The last row is the same words changed on both sides, a line that one side cut and the other moved or reworded, or a paragraph put in by both at one spot. Two trims of one line, one at each end, are no such case: both are kept. To settle one, give the draft's line the composition's words, pull, and edit it again. Or take one side whole: `descript pull --force` makes the draft say what the composition plays, `descript apply --restore` makes the composition play the draft.

A filler ("um") the draft had then and the composition had cut stays cut, also when you edit the words beside it.

The record may be deleted, or be old, with no harm. An old one only makes the list of edits longer: an edit both sides have is nobody's. With none (an episode from before there were records, a composition not yet in step), `apply` asks for `--restore` before it brings back words the composition does not play, and says so. A `pull` into a draft edited since the build is refused. Run `descript check` once when the two are in step, and there is one.

## Settling a batch of edits

```bash
descript settle <episode> --dry-run    # what sync and pull would write, what changed, which files would be committed
descript settle <episode>              # sync, pull, check, finish.json, commit, push (--no-push leaves the last out)
```

Run it when a batch of edits is done, wherever they were made. It stops before the commit when anything but a clean `check` comes back, refuses while the editor has edits that are not saved, and ends when the project was edited under it. Run again with nothing new, it commits nothing. The commit holds the episode's own files and no others: `data.toml`, the transcripts and drafts it names, `.in-step/`, `finish.json`. Anything else changed in the repository stays as it is, staged or not.

**`finish.json`** says what the composition was then, for a program that cannot read Descript (`lib/episode/finish.ts`). It is about the composition named in `data.toml`:

```toml
[release]
composition = "draft6"
```

| Field | Changes with | Does not change with |
|---|---|---|
| `words`, and one for each heading in `sections` | a word heard that was not, or no longer, or elsewhere | a heading, a pause, a level, a comma, and the fillers a mute is for (um, uh, like, right …), which leave the text when they are muted |
| `sound` | all of the above that is heard: clips, their edges and order, pauses, mutes, levels, effects, music. And whenever `words` does | a heading |
| `open_fix` | the Fix rows open in Problems; `null` when a rule could not look | |

`sound_at` is when this `sound` was first seen, so a WAV exported after it is still good.

## Headings

`build` makes a marker of each heading. After that they go both ways: `pull` writes the composition's into the draft, `apply` gives the composition the draft's, and either one adds, takes out, moves and rewords. `check` fails when they differ and names each.

**Where a heading stands** is asked of the words the two sides share (`lib/episode/headings.ts`). The draft's words are paired with the composition's, and a heading's place is how many pairs come before it. What only one side has moves no heading: a clip the draft does not say, a paragraph not recorded yet, a hesitation that was cut.

**A marker in the middle of a draft line** splits the line at that word, into two lines of the same speaker with the heading between. A ` ... ` at that spot goes. A `{@t}` says where the line starts, so it stays with the first half, and the second half gets its own if its words alone mean another place. Every other line and comment stays byte for byte.

**A heading with nothing after it** has no word to stand on, so its marker is on the last clip, as `build` puts it. A marker at the start of the last clip agrees with either: the heading at the end of the draft, or the heading before the last line. A pull that has to write one puts it before the line.

Only markers follow. `build` also starts a card at each heading; `apply` neither adds a card nor takes one out.

## Which place a line means

A line's words can be on the tape more than once: a script read aloud is full of retakes, and people say a thing twice. A line means what `build` would do with it (`lib/build/choose-places.ts`): there is no second rule, and it is the same for every line.

- Words said in one place mean that place.
- **Words said in several places mean the one closest on the tape to the lines around it.** The whole draft is laid out at once, so as to stay closest to the recordings: going from a line to the next one costs the square root of the time between them, up to a minute, which costs 1; anything further, and going back, costs 1 as well. The layout that costs least is taken. A line that was said right after the one before it, or right before the one after it, costs next to nothing, so a "Yeah." between two lines needs nothing. The lines around are the nearest ones in the same recording, whoever speaks; a line of another recording says nothing. A place that has the line not quite word for word costs 1 more, so it counts when it is beside a line around it.
- A line ending in `{@<source seconds>}` means the place nearest that time.
- ` ... ` inside a line leaves out what is between. Its pieces are lines like any other, of one recording. A `{@t}` names the first piece.

Two answers are weak. The line is placed all the same, and is named:

- **No place is within a minute of a line around it.** The line goes to the nearest of them, however far (the first, when no line around it is placed), and of takes one right after another, to the last. `build`, `check`, `pull` and `apply` name the line, the place it has and the others. Write the `{@t}` of another to choose it. A `{@t}` that is near none of the places is the same: the line goes to the one nearest that time, and is named.
- **The line is said again at once** (three words or more, the next take within 6 s), as a script read aloud is, unless a line around it is within 6 s of the last take and none is within 6 s of another one. A line before that runs into the first take says nothing: a retake is read from the same spot. The last take plays. `build`, `check` and `apply` name the line and its takes, and `descript pins <episode>` writes a `{@t}` on each such line naming the last take.

`descript pins` reads the draft and the tape and changes only the draft. It lists each line it pins, with the takes. A `{@t}` with no take near it, because the line was recorded again, is chosen anew by the same rule, and said. A second run writes nothing. For the other take, `descript pin <draft> <line> <time>`.

**Out of a composition** (`pull`, and `comp-pull` when the episode has several sequences), a line that would mean another place than the clip plays gets a `{@t}`. No other line does, and a `{@t}` that is right stays as it is written. If one piece of a line plays from two places, it is cut there with ` ... `, or made two lines when the second is from earlier on the tape. A line the build would find nowhere, because words were cut out of it, is cut there with ` ... ` too.

**A pull writes only what changed.** A line whose clips are as they were stays as it is written, comma for comma: a line that is played whole is paired whole (`diffLines` in `lib/text/word-diff.ts`), so a cut beside it takes no word of it.

**Into a composition** (`apply`), the edits are of the clips the draft's change is about, and no other. A line worded anew has its clips cut; a new line has a clip put in where it goes; and when lines are in another order, the fewest clips are moved that can be. (Words brought back that run on from a clip beside them on the tape become one clip with it, though it may be another line's. What is heard is the same.) A draft with no line to play is refused, for a composition cannot be empty. A line whose `{@t}` names another place than its clip plays is moved there. A new line goes in at the place it means. One whose words are not on its speaker's tape is refused.

## A sequence recorded after the cut is finished

For a composition with work in it that a build would throw away:

```bash
descript add-media <project> "Narration" --speakers "Adam narration" narration.wav
# data.toml: name the sequence, unlabelled = true
descript dump  <project> --sequence Narration --output narration.md   # written bare; `sync` keeps it after this
descript pull  <episode>            # the two in step, and on record as such: what you write next is yours
# now write the bare paragraphs into the draft
descript pins  <episode>            # a {@t} on each that is said again at once: the last take
descript apply <episode>            # dry run: names each new line, and any whose place is a guess
descript apply <episode> --apply
descript check <episode>
```

`apply` lists a line none of whose words play as **new**, and words missing from a line that otherwise plays as a **restore**. Neither needs a flag, unless there is no record of the two in step (above): then either may be a cut made by ear that the draft was not told of, and both need `--restore`. A line that is still a text clip in the composition needs no flag: nobody cut it. Every other clip stays as it is.

## What cannot be written back

| Edit | What the tools do |
|---|---|
| a clip copied to right after another line of its speaker, or words from elsewhere put inside a line | they join the line before them with ` ... `, which has to run forward on the tape. `pull` refuses to write it and says so. (A clip moved, and a copy that stands on its own, are written.) |
| a clip extended over a gap into the next sentence, with retakes near | the line gets a `{@t}`, but no `{@t}` can name what it plays. `check` fails, and it and `pull` say which line |
| a line moved in the draft to where its words mean two places | `apply` keeps the place it plays and says that `pull` will write a `{@t}` |
| a clip dragged out over words a clip near it plays too, so they are heard twice | in step: both lines say them. But a build plays the same audio once in lines this near each other (`lib/build/overlap.ts`), so `check`, `pull` and `apply` name the line |
| a clip dragged out from one sequence into another | the line is made two, for a line is of one recording |
| with no sequence unlabelled, a bare paragraph added, cut or moved in the draft | nothing: it is text in both, and has no place on the tape to compare. Each command says so |
| the draft's headings replaced by published ones (`descript markers --set-from`) | the composition's headings are then the published ones: `check` fails until a `pull` writes them into the draft, or an `apply --restore` puts the draft's back |

## Typing in the script

What typing in the script of a composition does, by what the app writes for it:

| Typed | What the app writes | What follows |
|---|---|---|
| new words, between clips or inside one | a clip of text with no audio; inside a clip, the clip is cut in two around it | nothing. They are not heard, so they are no part of the draft: `check`, `pull` and `apply` list them, and `apply` leaves them where they are |
| a bare paragraph of the draft, in place of the clip that said it | the same | the line waits for its recording: `check` names `apply`, which puts it back in |
| an interview line of the draft, in place of its clip | the same; a build's text clip starts with `[Name]`, and typed words do not | it is not heard: `check` names `pull`, which takes the line out of the draft |
| a line of the draft that also plays | the same | nothing: a line that is heard waits for no recording |
| a comma, a capital or a paragraph break | the text of the one clip | nothing: the draft keeps the transcript's |
| a word corrected, while the app aligns it | the word's clip on its own, let off the recording's words (`ignoreAlignment`) | nothing: the recording still has the old word, and so do the transcript and the draft |
| a word corrected, two made one, one made two, or words given to another speaker, once aligned | the words of the recording and its sequence, and every clip that plays them | `check` names `sync`, which carries them into the transcript and the draft. Until then `pull` and `apply` stop |
| words deleted | the clip cut in two around them | `check` names `pull` |

`check` cannot tell a word corrected in Descript from one corrected in the transcript file, and says what to run for each: `sync` would undo the second. New words as a clip of text are as a stored project has them. The other shapes are read from the app's code (`UPDATE_ALIGNMENT` and the correct-text mode), and no stored project is known to hold one the app made.

## Walking it for real

`test/episode-walk.test.ts` takes an episode through its life in memory, `test/episode-walk-random.test.ts` through edits drawn at random, and `test/episode-heard-laws.test.ts` builds legal drafts drawn at random. The last two are judged by what the clips are heard to say (`lib/episode/heard-oracle.ts`), which shares no code with `check`; each file says how to run it over more seeds. `descript live-walk` does the same against Descript, with the commands themselves:

```bash
descript live-walk --source <project id> --draft <draft.md> \
  --recordings adam_enhanced.auph.wav,gwyn_enhanced.auph.wav --speakers Adam,Gwyn \
  --narration narration_enhanced.auph.wav --narrator "Adam narration"
```

It makes a project from the source project's recordings, spreads it, dumps and corrects the transcripts, labels, builds the draft, and asks `check`, `pull` and `apply` whether they agree. Then it edits the finished composition through the draft, a stage for each kind of edit, and asks `check` and `pull` again after each:

| Stage | The edit |
|---|---|
| `cut-narration`, `add-narration` | the first and last bare paragraphs taken out, and put back |
| `headings` | the first heading reworded, one added, one taken out |
| `pick-take` | a paragraph the narration says more than once: `apply` names the take it chose and the others, and the last one is pinned |
| `pin-interview` | an interview line that is said more than once, not near the lines around it: `apply` names the place it chose and the others; it is pinned to one, then to another |
| `hand-cut` | the clip of one interview line removed with `edit-comp`, as by ear: `apply` refuses and names it, and `pull` takes it out of the draft |
| `reorder` | the first interview line moved to the end |
| `typed-text` | typing in the script, each kind saved as the app writes it ("Typing in the script", above): what is not heard leaves the draft as it was, and the rest is put right by the command `check` names |

All but `reorder` must move no clip, and `typed-text` asks nothing of the plan. `reorder` only tells how many moves it took. `pick-take` and `pin-interview` are skipped, with the reason, when the recordings have nothing said twice that would do, and `hand-cut` when no clip is one whole interview line. All the stages, and what each one asserts, are the table in `lib/episode/live-walk.ts`; what each does is in `scripts/live-walk-stages.ts`.

`--fuzz <seed> [--steps N]` goes from `in-step` to N edits drawn at random (10 when not said), of the draft or of the composition, in place of the stages above. After each it runs `apply` or `pull`, and then the command `check` names (`sync` too), until `check` holds; then a `pull` and a dry `apply` have nothing to do; and what is heard has to be what the draft says by `lib/episode/heard-oracle.ts` too. An edit may be refused, with a reason, if nothing was changed. Each step prints its seed, its number and the edit, and keeps what it started from in `fuzz/<step>/` of the episode folder.

The same stages and the same steps run with no Descript, on episode 125, against a Descript in memory:

```bash
RUN_EXACT=1 npx vitest run test/live-walk-offline.test.ts                             # every stage
FUZZ_SEEDS=0-40 FUZZ_STEPS=4 RUN_FUZZ=1 npx vitest run test/live-walk-fuzz.test.ts    # more seeds
FUZZ_KEPT=<episode>/fuzz/<step> RUN_FUZZ=1 npx vitest run test/live-walk-fuzz.test.ts # a step of a live walk again
```

There the sound and the label tiles are made from the transcripts' own words (`test/walk-stand-ins.ts`), so what Descript's server, its sound and the labeller do is seen only live.

On Descript it writes only to the project it makes. The source project is read. The project is deleted at the end, after a failure or a Ctrl-C too, if its title still says "sandbox". The episode's files and each stage's output stay in a folder in the temp folder, whose path is printed first. Labels, backups and downloaded audio stay in this package's own caches, as after any command.

`--until <stage>` stops after a stage and keeps the project. It prints what to add to the command to go on from there (`--from-stage`, `--project`, `--dir`). A stage that edits the draft and is gone on with first takes back what it had done: the draft as it found it, applied. `--keep` keeps the project after a whole run.
