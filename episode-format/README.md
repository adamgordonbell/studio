# episode-format

The parser for a podcast episode's Markdown files: the draft, the tape transcript, the layout and the published transcript. It reads the Markdown into sections, paragraphs and sentences, writes it back, and converts it to and from JSON.

**The grammar and its tests are the specification.** There is no separate prose spec. This page is a short tour; when it and the grammar disagree, the grammar is right.

- The grammar: `lark_grammar` in [src/episode_format/paragraph_parser.py](src/episode_format/paragraph_parser.py), over the line kinds in [src/episode_format/token.py](src/episode_format/token.py).
- The cases: [conformance/](conformance/) (small drafts, each with the paragraphs the grammar reads from it) and [tests/](tests/) (fixtures, golden outputs, and the behaviour pinned as it is in `tests/test_pinned_quirks.py`).

## Two formats

An episode's Markdown comes in two formats. They share `#` headings and little else, and each has its own reader.

**The tape format** is `transcript.md` and `draft.md` / `draftN.md`: the working files. `> Name: text` is a piece of tape, said by `Name`, and a bare line is narration. Every `>` line has a label: a `> text` line with none is a mistake, reported with its line number by `episode-format lint`, by `scripts/catalogue-check.py` and by the Descript build's draft check. So is anything else odd: a struck heading (`~~# Title~~`), `#Title` with no space after the `#` and seven or more `#` (neither is a heading, as in CommonMark; both read as narration), an indented `  > Name:` line, a list line (`- item`, or `* item`, `+ item`, `1. item` at the margin), a label with no words after it (`> Name:`, `> Name: ...`, `> Name: .`, `> Name: --`, `> Name: {@12}`: nothing but punctuation and an anchor), a `~~` strike that opens on one line and closes on another, a last `~~` with no partner, and a comment that opens after text on one line and closes before text on a later one (taken out, it would leave one line or two). `episode-format lint` and the build's draft check report these under the same rule names, held to the fixtures in `conformance/lint/`. One thing is a warning, not a mistake, and never fails the lint or blocks a build: a tape or narration line struck out whole (`whole-line-struck`). The build skips it, but such a line is almost always one struck while narrating, to track progress; `studio draft unstrike` takes the marks out. `~~struck~~` text, `{@t}` take anchors and ` ... ` joins appear only here. The document grammar reads this format, and so does the Descript toolkit's draft parser; the fixtures in `conformance/` are all tape format.

**The publish format** is `transcript_with_times.md`: what `descript dump --publish` writes and the website shows. A speaker is `**Name:** text`, and `>` is an ordinary Markdown blockquote of quoted material (an abstract, a letter, the rules of a prize), usually under an empty `**Name:**` line naming who reads it. A narrated episode also has `> **Name:** text` for its tape, with unlabelled `> text` paragraphs carrying that turn on. The line classifier and `read_published` in [src/episode_format/transcript_utils.py](src/episode_format/transcript_utils.py) read this format (`to-json --as lines` and `--as turns`); the document grammar is not meant for it.

## The files

| File | What it is | Read by |
|---|---|---|
| `transcript.md` | The interview tape, cut into lettered sections | the document parser; `assemble` for the sections |
| `layout.md` | The story order: which sections, with narration between | `layout_parser` |
| `draft.md`, `draftN.md` | The paper edit: tape and narration in story order. `draft.md` is assembled from the two above; the numbered drafts are edited | the document parser |
| `transcript_with_times.md` | The transcript as published (the publish format) | the line classifier and `read_published` in `transcript_utils` |

A draft:

```markdown
# The Job She Didn't Believe In
## Coasting (D)

The problem is she's coasting and somebody has noticed.

> Guest: I simply had had enough. I'd had enough of this guy. {@2243.39}

> Guest: I got angry. ... I got angry with how he was treating me.

Turns out flow is the feeling ~~that she's been missing~~ this whole time.

> Adam: What did that feel like?
```

- `# Title` is a story arc and `## Title` a section in it: one to six `#`, then a space. An assembled draft ends a section title with its transcript key: `(D)`.
- `> Name: text` is tape. The name is one to three words, each starting with a capital or a digit (`Jean-Luc`, `Mary Jo`, and `Sam and Lee` for two people on one track), or one word in any case (`sam`, `user42`).
- `> text` with no name is not tape format. It still parses, as a quote with no speaker, so the file loads and is written back unchanged; `episode-format lint` lists each one.
- A bare line is narration. Lines with no blank line between them are one paragraph.
- An HTML comment is dropped wherever it is: a whole line, part of a line, or several lines.
- `{@2243.39}` or `{@37:23.4}` at the very end of a line is a take anchor: the source time the line is pinned to.
- ` ... ` between two pieces of tape joins them across a cut.
- `~~text~~` inside a line cuts those words (a trim); whole struck lines are not part of the format. The grammar still reads a whole struck line (`~~Narration.~~`, `~~> Name: text~~`) and writes it back as it was, and `episode-format lint` warns about each one; a struck heading (`~~# Title~~`) is a mistake, and `episode-format lint` lists each one.

A transcript and the layout that orders it:

```markdown
## A Early Life *

> Adam: So, can you tell me your name and how would you describe yourself in 30 seconds?

## End
```

```markdown
<!-- LAYOUT: primary -->
# Intro
[[ a note to the editor: never reaches the draft ]]

Hi, this is CoRecursive, and I'm Adam Gordon Bell.

## A Early Life *
<!-- END LAYOUT -->
```

`## KEY Title` opens a lettered section of tape and `## End` closes it; stars rate it. A layout names those keys in story order, and `assemble` builds `draft.md` by putting each section's tape under `## Title (KEY)`.

## Run it

Needs [uv](https://docs.astral.sh/uv/). The only dependency is `lark`.

```bash
cd episode-format
uv run pytest                                          # or `just test-episode-format` from the repository root
uv run episode-format to-json draft3.md                # the parsed tree
uv run episode-format to-json --as paragraphs draft3.md   # one flat entry per paragraph
uv run episode-format from-json draft3.json            # back to Markdown
uv run episode-format lint draft3.md                   # the mistakes listed under "Two formats"
uv run episode-format draft lint draft3.md             # the checks against other files (next section)
uv run episode-format to-json --as turns transcript_with_times.md   # the published transcript, with who says each paragraph
uv run python scripts/catalogue-check.py EPISODES_DIR  # parse and round-trip a folder of episodes
UPDATE_GOLDEN=1 uv run pytest                          # rewrite the expected outputs after a deliberate change
```

`to-json` picks the shape from the file name (`layout*.md`, `transcript_with_times*.md`, anything else is a document) or from `--as document|tokens|raw-tokens|layout|lines|turns|paragraphs`. The shapes are defined in [src/episode_format/json_io.py](src/episode_format/json_io.py).

Writing a document back (`Document.raw_string()`) keeps the text of every line as it was read: its ending (`...`, `,`, `-` or none), `~~` and take anchors. The grammar needs each line to end a sentence, so it is given one with a period added; that never reaches the parsed text. What does change: comments go, a hard-wrapped paragraph becomes one line, and blank lines are regular. Written twice, it is stable.

## Format and check a draft

`studio draft` (from a Studio checkout; `episode-format draft` inside this project) formats a draft and checks it against the files beside it. It works on files and needs no project.

```bash
studio draft fmt draft3.md                 # canonical form, in place: one block per line, one blank line between
studio draft fmt draft3.md --check         # say what would change, exit 1 if anything would (--stdout prints instead)
studio draft unstrike draft3.md            # take every ~~ mark out, keep the words (lines struck to track narration)
studio draft unstrike draft3.md --check    # say which lines would change, exit 1 if any would
studio draft lint draft3.md                # every check below that draft3.md has the inputs for
studio draft lint draft3.md --check legal  # every tape line is a cut of transcript.md beside it (--anchor names another)
studio draft lint transcript.md --check words --git           # no word added, dropped or moved since the last commit
studio draft lint transcript.md --check words --before old.md # or since another file
studio draft lint transcript.md --check glossary              # glossary.md terms spelled as the glossary has them
```

| Check | Holds | Fails on (exit 1) | Only warns |
|---|---|---|---|
| `fmt` | Only whitespace changes: the file's tokens are the same before and after, and formatting twice changes nothing | A collapsed line it cannot split with confidence, bytes that are not UTF-8 (exit 3 and up, nothing written) | |
| `unstrike` | Every `~~` goes, on tape lines, narration and headings, and the words stay; a trim inside a line comes back too. Comments and CriticMarkup are left as written. Running it twice changes nothing | | |
| `legal` | Every kept piece of every `>` line (what the build matches: a `~~struck~~` span is a cut, as a ` ... ` join is) is an exact substring of a `>` line of the transcript. You may drop, trim, strike, split, reorder lines and join pieces with ` ... ` | A reworded piece or one with changed punctuation; join pieces out of recording order; a label the grammar does not read, which leaves the label in the text | A join piece under 3 words; a piece that differs only in letter case |
| `words` | The sequence of words (`[a-z0-9]+`, lowercased) is the same in both versions. Labels, headings, comments, punctuation and line breaks are free | Any word added, removed, replaced or moved | |
| `glossary` | Each term in `glossary.md` (`Term — note`, one per line) is written on tape as the glossary has it | The same letters written differently; a close near miss of a term of 9 letters or more | Case or hyphen differences (`--forms` lists them) |

`glossary-ignore.md` beside the transcript clears a suspect that is right as it stands: `heard → term`, or `heard` alone. `--unspoken` lists terms never said; `--json` gives the report as JSON. A trailing `{@t}` take anchor on a tape line is not tape and is left out of the legal check. With no file, `fmt`, `unstrike` and `lint` take the highest `draftN.md` of the folder named in `EPISODE_FORMAT_EPISODE_DIR`, and exit 2 when it is not set: the command does not guess which episode is being worked on.

The formatter works on the lines as written, not on the parsed document: it must not change a byte of text. The legal check finds a draft's tape with the grammar (comments out, a tape line inside a comment is not tape, the label as the grammar reads it), then cuts each line's own bytes into its kept pieces (`pieces.cut_pieces`) and compares bytes; the transcript side keeps a looser label pattern of its own. The word check finds its lines with the tokenizer; the formatter and the glossary check keep their own line patterns (`src/episode_format/fmt.py`, `src/episode_format/lint/`).

## Conformance

`conformance/<name>.md` is a draft, with two readings of it:

- `<name>.json` is the draft as written (`to-json --as paragraphs`): for each paragraph, its arc and section, `quote` or `narration`, the speaker, the text, how much was struck (`none`, `part`, `all`) and the anchor in seconds.
- `<name>.pieces.json` is what a build matches of it (`to-json --as pieces`, [src/episode_format/pieces.py](src/episode_format/pieces.py)): for each quote or narration paragraph, the line it starts on, the speaker, its kept pieces in order and the anchor. A quote's leading `...` is taken off, `~~struck~~` words are cut and each side of a cut is a piece of its own, ` ... ` splits pieces, and a line struck out whole has none.

`tests/test_conformance.py` holds this package to both, and to `conformance/lint/`: `<name>.md` a draft with mistakes in it, `<name>.json` each line and the rule it breaks (`lint_errors` in `paragraph_parser.py`). The Descript build's draft check (`validateDraft`) is held to the same files, and every other fixture has no mistake on either side.

Two words are the same word by one rule, wherever they are compared: case folded, a curly apostrophe the straight one, an apostrophe at a word's start or end ignored and one inside kept (`we're` is not `were`), a hyphen or dash a word break, any other character but a-z and 0-9 dropped (`$1,500` is `1500`). The text is never changed; this is only the key. It is `word_key.py` here (used by the words check, `lint/words.py`; the legal check compares bytes and the glossary check spellings, so neither uses it) and `descript/lib/word-key.ts` in the Descript toolkit, both held to `conformance/words/word-keys.json`.

The Descript toolkit builds compositions from the same drafts with its own TypeScript parser. [descript/test/episode-format-conformance.test.ts](../descript/test/episode-format-conformance.test.ts) runs it over the same files and holds it to both readings: `parseDraft` to the paragraphs, `buildSegments` and the draft line model to the pieces. The two agree on every fixture.

Struck text is in the paragraphs, flagged; a text-to-speech read skips it and the Descript build cuts it, matching what is kept on each side on its own. The pieces are not part of the grammar (it has no token for a strike or a join; both are text inside its sentences): `kept_pieces` works on the paragraphs the grammar reads.

Fixture text is from published episode transcripts, arranged into each file's shape, or written for the test.
