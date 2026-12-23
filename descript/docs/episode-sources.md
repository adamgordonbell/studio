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

A draft and a composition are in step when all three hold:

- **Words.** The composition plays the words the draft keeps, in the draft's order. Only a hesitation ("um", "uh") may be in the draft and not be played.
- **Takes.** Each narration line plays the take the line means (below).
- **Nothing waits.** No narration that is on tape is still a text clip.

`check` fails when it does not hold, `pull` changes nothing when it does, and `apply` plans nothing when it does and the headings agree too.

Said, but no part of the relation:

- **Clips of no source**: an AI voice's patch, a stray recording, a clip that plays a raw file and not its sequence. `check`, `pull` and `apply` list each with its words. None is written into a draft, and `apply` never moves or removes one. A draft line that such a clip is heard saying stays, and is not asked for on a transcript.
- **Headings** that are worded or placed otherwise. A pull does not write headings. `apply` moves and rewords the composition's markers; it does not add or delete one.

## Which take a line means

The narration is full of retakes. A line means what `build` would do with it (`lib/build/place-lines.ts`, asked by `lib/episode/takes.ts`): there is no second rule.

- On from the last narration line, within a minute of tape, the first place that says the words. If they are said again right after, the later one.
- Otherwise the only place that says them. **If there are two, the line means neither.** The build leaves it as text, and `apply` refuses it with both times.
- A line ending in `{@<source seconds>}` means the take nearest that time.
- ` ... ` inside a line leaves out what is between.

So the first narration line of a draft needs a `{@t}` if it was recorded twice, and so does a line recorded out of the draft's order if it was recorded twice.

When text comes out of a composition (`pull`, `comp-pull`), a line that would mean another take than the clip plays, or none, gets a `{@t}`. No other line does.

## Narration recorded after the cut is finished

For a composition with work in it that a build would throw away:

```bash
descript add-media <project> "Narration" --speakers "Adam narration" narration.wav
# data.toml: name the sequence, narration = true
descript dump  <project> --sequence Narration --output narration.md   # written bare; `sync` keeps it after this
descript pull  <episode>            # BEFORE writing: a pull takes out lines the composition does not play yet
# now write the bare paragraphs into the draft
descript apply <episode>            # dry run: names each new line and its take
descript apply <episode> --apply
descript check <episode>
```

`apply` treats a bare paragraph none of whose words play as **new narration**: it goes in with no flag, from the narration's recording, and every other clip stays as it is. Words missing from a line that otherwise plays, and any missing interview words, are a **restore**. They may be a cut made by ear that the draft was not told of, so they need `--restore`. A whole narration paragraph cut by ear looks the same as a new one: that is why a pull comes first.

## What cannot be written back

| Edit | What the tools do |
|---|---|
| a clip moved with the heading on it | the words move in the draft; the heading does not, and is listed. `apply` puts it back over its old section, or move it in the draft |
| an interview clip copied to another place, or words from elsewhere put inside a line | they join the line before them with ` ... `, which has to run forward on the tape. `pull` refuses to write it and says so. (A clip moved, in either source, and a narration clip copied, are written.) |
| a clip extended over a gap into the next sentence, with retakes near | the line gets a `{@t}`, but no `{@t}` can name what it plays. `check` fails, and it and `pull` say which line |
| a narration line moved in the draft to where its words mean two takes | `apply` keeps the take it plays and says that `pull` will write a `{@t}` |
| an interview clip dragged to another take of the very same words | not noticed: the relation asks for takes of the narration only |
| a new heading in the draft | not added: `apply` says so. Add it in Descript, or rebuild |

## Walking it for real

`test/episode-walk.test.ts` takes an episode through its life in memory. `descript live-walk` does the same against Descript, with the commands themselves:

```bash
descript live-walk --source <project id> --draft <draft.md> \
  --recordings adam_enhanced.auph.wav,gwyn_enhanced.auph.wav --speakers Adam,Gwyn \
  --narration narration_enhanced.auph.wav --narrator "Adam narration"
```

It makes a project from the source project's recordings, spreads it, dumps and corrects the transcripts, labels, builds the draft, and asks `check`, `pull` and `apply` whether they agree. Then it takes the first and last narration paragraphs out of the finished composition and puts them back. The stages, and what each one asserts, are the table in `lib/episode/live-walk.ts`.

On Descript it writes only to the project it makes. The source project is read. The project is deleted at the end, after a failure or a Ctrl-C too, if its title still says "sandbox". The episode's files and each stage's output stay in a folder in the temp folder, whose path is printed first. Labels, backups and downloaded audio stay in this package's own caches, as after any command.

`--until <stage>` stops after a stage and keeps the project. It prints what to add to the command to go on from there (`--from-stage`, `--project`, `--dir`). `--keep` keeps the project after a whole run.
