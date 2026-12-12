# episode-format

The parser for a podcast episode's Markdown files: the draft, the tape transcript, the layout and the published transcript. It reads the Markdown into sections, paragraphs and sentences, writes it back, and converts it to and from JSON.

**The grammar and its tests are the specification.** There is no separate prose spec. This page is a short tour; when it and the grammar disagree, the grammar is right.

- The grammar: `lark_grammar` in [src/episode_format/paragraph_parser.py](src/episode_format/paragraph_parser.py), over the line kinds in [src/episode_format/token.py](src/episode_format/token.py).
- The cases: [conformance/](conformance/) (small drafts, each with the paragraphs the grammar reads from it) and [tests/](tests/) (fixtures, golden outputs, and the behaviour pinned as it is in `tests/test_pinned_quirks.py`).

## The files

| File | What it is | Read by |
|---|---|---|
| `transcript.md` | The interview tape, cut into lettered sections | the document parser; `assemble` for the sections |
| `layout.md` | The story order: which sections, with narration between | `layout_parser` |
| `draft.md`, `draftN.md` | The paper edit: tape and narration in story order. `draft.md` is assembled from the two above; the numbered drafts are edited | the document parser |
| `transcript_with_times.md` | The transcript as published | the line classifier in `transcript_utils` |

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
- `> Name: text` is tape. The name is one word; hyphens are allowed inside it. `> **Name:** text` means the same. A bare line is narration. One paragraph per line.
- `{@2243.39}` or `{@37:23.4}` at the very end of a line is a take anchor: the source time the line is pinned to.
- ` ... ` between two pieces of tape joins them across a cut. `~~text~~` is struck out.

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
uv run python scripts/catalogue-check.py EPISODES_DIR  # parse and round-trip a folder of episodes
UPDATE_GOLDEN=1 uv run pytest                          # rewrite the expected outputs after a deliberate change
```

`to-json` picks the shape from the file name (`layout*.md`, `transcript_with_times*.md`, anything else is a document) or from `--as document|tokens|raw-tokens|layout|lines|paragraphs`. The shapes are defined in [src/episode_format/json_io.py](src/episode_format/json_io.py).

Writing a document back (`Document.raw_string()`) gives a normalised file, not the one that was read: every line ends in sentence punctuation (a trailing `...`, `,` or nothing becomes `.`), comments go, `> **Name:**` becomes `> Name:`. Written twice, it is stable. Take anchors and `~~` survive.

## Conformance

`conformance/<name>.md` is a draft and `<name>.json` is the grammar's reading of it: for each paragraph, its arc and section, `quote` or `narration`, the speaker, the text, how much was struck (`none`, `part`, `all`) and the anchor in seconds. `tests/test_conformance.py` holds this package to them.

The Descript toolkit builds compositions from the same drafts with its own TypeScript parser. [descript/test/episode-format-conformance.test.ts](../descript/test/episode-format-conformance.test.ts) runs it over the same files. The fixtures the two read differently are listed there with the reason, and skipped: what `~~` means to a build, an unlabelled `> text`, speaker names of several words, the line-ending normalisation above, hard-wrapped narration and inline comments.

Fixture text is from published episode transcripts, arranged into each file's shape, or written for the test.
