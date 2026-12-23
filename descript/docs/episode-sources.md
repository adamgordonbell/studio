# An episode's sources, and what "in step" means

An episode lives in three layers: recordings with words, a draft, and a composition. `descript check`, `sync`, `pull` and `apply` all rest on the four statements below. The types are in `lib/episode/sources.ts`.

1. **An episode has sources.** A source is a sequence (a recording with words) and its transcript file. There are one or more interviews and at most one narration.
2. **A draft line is a cut of one source.** `> Name: …` is a cut of an interview. A bare paragraph is a cut of the narration, once it is recorded. Until then it is text waiting to be recorded, and no tape is asked for it.
3. **A composition plays a stream of (source, word)** in playing order (`lib/episode/plays.ts`).
4. **In step** is one relation between a draft and that stream (`inStep` in `lib/episode/comp-plays.ts`).

## Naming them: `data.toml`

One interview:

```toml
[descript.sequence]
name = "adam and don"          # optional: default is the multi-track sequence
transcript = "transcript.md"
```

With a narration, list the sequences:

```toml
[[descript.sequence]]
name = "Adam and Gwyn"
transcript = "transcript.md"

[[descript.sequence]]
name = "Narration"
transcript = "narration.md"
narration = true
```

**A narration's transcript is written bare**, with no `> Name:` labels. It has one voice, so a label says nothing, and the draft writes the same words bare: a paragraph can be copied from one file to the other. A label left in such a file is read past. `sync` writes it that way, and so does `dump --sequence` when an episode names the project.

## In step

A draft and a composition are in step when all four hold:

- **Words.** The composition plays the words the draft keeps, in the draft's order. Only a hesitation ("um", "uh") may be in the draft and not be played.
- **Places.** Each line plays the place on the tape the line means (below), whichever source it is cut from.
- **Nothing waits.** No narration that is on tape is still a text clip.
- **Headings.** The composition's markers are the draft's headings: the same text, at the same place, in the same order (below).

`check` fails when it does not hold, `pull` changes nothing when it does, and `apply` plans nothing when it does.

Said, but no part of the relation:

- **Clips of no source**: an AI voice's patch, a stray recording, a clip that plays a raw file and not its sequence. `check`, `pull` and `apply` list each with its words. None is written into a draft, and `apply` never moves or removes one. A draft line that such a clip is heard saying stays, and is not asked for on a transcript.
- **The level of a heading.** A marker has none, so `#` against `###` is no difference. A pull writes a new heading as `##` and leaves the level of one that stays.

## Headings

`build` makes a marker of each heading. After that they go both ways: `pull` writes the composition's into the draft, `apply` gives the composition the draft's, and either one adds, takes out, moves and rewords. `check` fails when they differ and names each.

**Where a heading stands** is asked of the words the two sides share (`lib/episode/headings.ts`). The draft's words are paired with the composition's, and a heading's place is how many pairs come before it. What only one side has moves no heading: a clip the draft does not say, a paragraph not recorded yet, a hesitation that was cut.

**A marker in the middle of a draft line** splits the line at that word, into two lines of the same speaker with the heading between. A ` ... ` at that spot goes. A `{@t}` says where the line starts, so it stays with the first half, and the second half gets its own if its words alone mean another place. Every other line and comment stays byte for byte.

**A heading with nothing after it** has no word to stand on, so its marker is on the last clip, as `build` puts it. A marker at the start of the last clip agrees with either: the heading at the end of the draft, or the heading before the last line. A pull that has to write one puts it before the line.

Only markers follow. `build` also starts a card at each heading; `apply` neither adds a card nor takes one out.

## Which place a line means

A line's words can be on the tape more than once: a narration is full of retakes, and people say a thing twice. A line means what `build` would do with it (`lib/build/place-lines.ts` and `settle-lines.ts`, asked by `lib/episode/takes.ts`): there is no second rule, and it is the same for an interview line and a narration line.

- Words said in one place mean that place.
- **Words said in several places mean the one closest on the tape to the lines around it.** How far a place is: the seconds between it and the line before it, or between it and the line after it, whichever is less. A line that was said right after the one before it, or right before the one after it, is no distance at all, so a "Yeah." between two lines needs nothing. The lines around are the nearest ones in the same recording, whoever speaks; a line of another recording says nothing.
- A line ending in `{@<source seconds>}` means the place nearest that time.
- ` ... ` inside a line leaves out what is between. The pieces of a line are taken from the places closest together. A `{@t}` names the first piece, and the later ones follow on.

Two answers are weak, and are said:

- **No place is within a minute of a line around it.** The line means none of them. The build leaves it as text and `apply` refuses it, each with the times.
- **The line is said again at once** (three words or more, the next take within 6 s), as a script read aloud is, and the lines around do not say which take: the line before runs into the first and the last runs into the line after, or neither line is within 6 s. The closest take plays. `build`, `check` and `apply` name the line and its takes, and `descript pins <episode>` writes a `{@t}` on each such line naming the last take.

`descript pins` reads the draft and the tape and changes only the draft. It lists each line it pins, with the takes. A `{@t}` with no take near it, because the line was recorded again, is chosen anew by the same rule, and said. A second run writes nothing. For the other take, `descript pin <draft> <line> <time>`.

**Out of a composition** (`pull`, and `comp-pull` when the episode has a narration), a line that would mean another place than the clip plays, or either of two, gets a `{@t}`. No other line does, and a `{@t}` that is right stays as it is written. If one piece of a line plays from two places, it is cut there with ` ... `, or made two lines when the second is from earlier on the tape. A line the build would find nowhere, because the tape breaks off inside it (words cut out of it, or a long silence), is cut there with ` ... ` too.

**A pull writes only what changed.** A line whose clips are as they were stays as it is written, comma for comma: a line that is played whole is paired whole (`diffLines` in `lib/text/word-diff.ts`), so a cut beside it takes no word of it.

**Into a composition** (`apply`), the edits are of the clips the draft's change is about, and no other. A line worded anew has its clips cut; a new line has a clip put in where it goes; and when lines are in another order, the fewest clips are moved that can be. (Words brought back that run on from a clip beside them on the tape become one clip with it, though it may be another line's. What is heard is the same.) A draft with no line to play is refused, for a composition cannot be empty. A line whose `{@t}` names another place than its clip plays is moved there. A new line, of any source, goes in at the place it means, and is refused with the times when it means none.

## Narration recorded after the cut is finished

For a composition with work in it that a build would throw away:

```bash
descript add-media <project> "Narration" --speakers "Adam narration" narration.wav
# data.toml: name the sequence, narration = true
descript dump  <project> --sequence Narration --output narration.md   # written bare; `sync` keeps it after this
descript pull  <episode>            # BEFORE writing: a pull takes out lines the composition does not play yet
# now write the bare paragraphs into the draft
descript pins  <episode>            # a {@t} on each that is said again at once: the last take
descript apply <episode>            # dry run: names each new line and its take
descript apply <episode> --apply
descript check <episode>
```

`apply` treats a bare paragraph none of whose words play as **new narration**: it goes in with no flag, from the narration's recording, and every other clip stays as it is. Words missing from a line that otherwise plays, and any missing interview words, are a **restore**. They may be a cut made by ear that the draft was not told of, so they need `--restore`. A whole narration paragraph cut by ear looks the same as a new one: that is why a pull comes first.

## What cannot be written back

| Edit | What the tools do |
|---|---|
| an interview clip copied to another place, or words from elsewhere put inside a line | they join the line before them with ` ... `, which has to run forward on the tape. `pull` refuses to write it and says so. (A clip moved, in either source, and a narration clip copied, are written.) |
| a clip extended over a gap into the next sentence, with retakes near | the line gets a `{@t}`, but no `{@t}` can name what it plays. `check` fails, and it and `pull` say which line |
| a line moved in the draft to where its words mean two places | `apply` keeps the place it plays and says that `pull` will write a `{@t}` |
| a clip dragged out over words a clip near it plays too, so they are heard twice | in step: both lines say them. But a build plays the same audio once in lines this near each other (`lib/build/overlap.ts`), so `check`, `pull` and `apply` name the line |
| a clip of someone who talks in two of the episode's interviews, dragged to another place with the same words | not noticed: a build looks for them in one of the two only, so what the line means is not asked |
| with no narration recorded, a bare paragraph added, cut or moved in the draft | not noticed: it is text in both, and has no place on the tape to compare. `apply` leaves the text clips where they are, unless everything around one moves together |
| the draft's headings replaced by published ones (`descript markers --set-from`) | the composition's headings are then the published ones: `check` fails until a `pull` writes them into the draft, or an `apply` puts the draft's back |

## Walking it for real

`test/episode-walk.test.ts` takes an episode through its life in memory. `descript live-walk` does the same against Descript, with the commands themselves:

```bash
descript live-walk --source <project id> --draft <draft.md> \
  --recordings adam_enhanced.auph.wav,gwyn_enhanced.auph.wav --speakers Adam,Gwyn \
  --narration narration_enhanced.auph.wav --narrator "Adam narration"
```

It makes a project from the source project's recordings, spreads it, dumps and corrects the transcripts, labels, builds the draft, and asks `check`, `pull` and `apply` whether they agree. Then it edits the finished composition through the draft, a stage for each kind of edit, and asks `check` and `pull` again after each:

| Stage | The edit |
|---|---|
| `cut-narration`, `add-narration` | the first and last narration paragraphs taken out, and put back |
| `headings` | the first heading reworded, one added, one taken out |
| `pick-take` | a paragraph the narration says more than once: `apply` refuses it and offers the takes, and the last one is pinned |
| `pin-interview` | an interview line that is said more than once, not near the lines around it: `apply` refuses it and names the places; it is pinned to one, then to another |
| `reorder` | the first interview line moved to the end |

All but the last must move no clip. `reorder` only tells how many moves it took. `pick-take` and `pin-interview` are skipped, with the reason, when the recordings have nothing said twice that would do. All the stages, and what each one asserts, are the table in `lib/episode/live-walk.ts`.

On Descript it writes only to the project it makes. The source project is read. The project is deleted at the end, after a failure or a Ctrl-C too, if its title still says "sandbox". The episode's files and each stage's output stay in a folder in the temp folder, whose path is printed first. Labels, backups and downloaded audio stay in this package's own caches, as after any command.

`--until <stage>` stops after a stage and keeps the project. It prints what to add to the command to go on from there (`--from-stage`, `--project`, `--dir`). A stage that edits the draft and is gone on with first takes back what it had done: the draft as it found it, applied. `--keep` keeps the project after a whole run.
