# episode-format

The parser for a podcast episode's Markdown files: the draft, the tape transcript, the layout and the published transcript. It reads the Markdown into sections, paragraphs and sentences, writes it back, and converts it to and from JSON.

**The grammar and its tests are the specification.** There is no separate prose spec. This page is a short tour; when it and the grammar disagree, the grammar is right.

- The grammar: `lark_grammar` in [src/episode_format/paragraph_parser.py](src/episode_format/paragraph_parser.py), over the line kinds in [src/episode_format/token.py](src/episode_format/token.py).
- The cases: [conformance/](conformance/) (small drafts, each with the paragraphs the grammar reads from it) and [tests/](tests/) (fixtures, golden outputs, and the behaviour pinned as it is in `tests/test_pinned_quirks.py`).

## Two formats

An episode's Markdown comes in two formats. They share `#` headings and little else, and each has its own reader.

**The tape format** is `transcript.md` and `draft.md` / `draftN.md`: the working files. `> Name: text` is a piece of tape, said by `Name`, and a bare line is narration. Every `>` line has a label: a `> text` line with none is a mistake, reported with its line number by `episode-format lint`, by `scripts/catalogue-check.py` and by the Descript build's draft check. So is a struck heading, `~~# Title~~`. `~~struck~~` text, `{@t}` take anchors and ` ... ` joins appear only here. The document grammar reads this format, and so does the Descript toolkit's draft parser; the fixtures in `conformance/` are all tape format.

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

- `# Title` is a story arc and `## Title` a section in it. An assembled draft ends a section title with its transcript key: `(D)`.
- `> Name: text` is tape. The name is one to three words, each starting with a capital or a digit (`Jean-Luc`, `Mary Jo`, and `Sam and Lee` for two people on one track), or one word in any case (`sam`, `user42`).
- `> text` with no name is not tape format. It still parses, as a quote with no speaker, so the file loads and is written back unchanged; `episode-format lint` lists each one.
- A bare line is narration. Lines with no blank line between them are one paragraph.
- An HTML comment is dropped wherever it is: a whole line, part of a line, or several lines.
- `{@2243.39}` or `{@37:23.4}` at the very end of a line is a take anchor: the source time the line is pinned to.
- ` ... ` between two pieces of tape joins them across a cut.
- `~~text~~` inside a line cuts those words (a trim); whole struck lines are not part of the format. The grammar still reads a whole struck line (`~~Narration.~~`, `~~> Name: text~~`) and writes it back as it was; a struck heading (`~~# Title~~`) is a mistake, and `episode-format lint` lists each one.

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
uv run episode-format lint draft3.md                   # quote lines with no speaker label, struck headings
uv run episode-format to-json --as turns transcript_with_times.md   # the published transcript, with who says each paragraph
uv run python scripts/catalogue-check.py EPISODES_DIR  # parse and round-trip a folder of episodes
UPDATE_GOLDEN=1 uv run pytest                          # rewrite the expected outputs after a deliberate change
```

`to-json` picks the shape from the file name (`layout*.md`, `transcript_with_times*.md`, anything else is a document) or from `--as document|tokens|raw-tokens|layout|lines|turns|paragraphs`. The shapes are defined in [src/episode_format/json_io.py](src/episode_format/json_io.py).

Writing a document back (`Document.raw_string()`) keeps the text of every line as it was read: its ending (`...`, `,`, `-` or none), `~~` and take anchors. The grammar needs each line to end a sentence, so it is given one with a period added; that never reaches the parsed text. What does change: comments go, a hard-wrapped paragraph becomes one line, and blank lines are regular. Written twice, it is stable.

## Conformance

`conformance/<name>.md` is a draft and `<name>.json` is the grammar's reading of it: for each paragraph, its arc and section, `quote` or `narration`, the speaker, the text, how much was struck (`none`, `part`, `all`) and the anchor in seconds. `tests/test_conformance.py` holds this package to them.

The Descript toolkit builds compositions from the same drafts with its own TypeScript parser. [descript/test/episode-format-conformance.test.ts](../descript/test/episode-format-conformance.test.ts) runs it over the same files. The two agree on every fixture. That is the draft as written; what the build then matches differs in two ways, both tested there: a quote line's leading `...` is taken off, and struck words are cut.

They agree on what a draft says, not on what to do with it. Struck text is in both parses, flagged; a text-to-speech read skips it and the Descript build cuts it, matching what is kept on each side on its own. A leading `...` on a quote is text to both parsers, and the build takes it off before matching.

Fixture text is from published episode transcripts, arranged into each file's shape, or written for the test.
