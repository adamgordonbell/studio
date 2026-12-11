# remove-retakes — behavior spec (live)

The retake-removal **behavior definition**, parked when the in-program LLM layer was
removed (2026-07) and now the spec behind the **`/remove-retakes` skill**
(`.claude/skills/remove-retakes/`): dump strike-ready markdown
(`dump --comp X --strikes`), a Claude session marks retakes per `remove-retakes.yaml`,
`edit apply-strikes` converts the `~~` spans to blocked taus.

| File | What it is |
|------|------------|
| `remove-retakes.yaml` | The prompt: principles (later beats earlier, different content is never a retake, when in doubt keep), signal vocabulary, ~11 few-shot examples, check rules, repair examples. Pure text-in/text-out — marks retakes with `~~strikethrough~~`. The skill instructs the session to read this file before marking. |
| `eval.test.ts` | The ORIGINAL exact-output eval (four small cases), kept as reference. **Does not compile** — it imports the LLM-caller layer deleted with that layer. Its cases are now run in-session (below) instead of via an API loop. |

There are no golden reference files in the repo. The human-annotated takes the eval was built on
came from a recording that is not public, so they were removed; bring your own: dump a
composition, mark it by hand, and keep that as the golden.

## Eval protocol (in-session, no API caller)

Per golden file: strip `~~` → clean input; a Claude session marks it per the yaml spec
**without reading the golden**; compare struck spans per paragraph against the golden
(exact span match + text-preservation check) — deterministic, no LLM judge.

## Eval record — 2026-07-02 (acceptance)

Run in-session against the cases that existed then: the four exact cases passed 4/4, and on
three human-annotated segments (61 paragraphs) the struck spans matched the golden except for
two paragraphs on one file, both at spots the marker had flagged as uncertain (one recall miss,
one ~1.5 s precision error). The skill's mandatory dry-run + human review step is the backstop
for residue of that size.

## Eval record — 2026-12-10 (examples renamed)

The few-shot examples' product was renamed to a made-up one ("Hatchway"), each mishearing of the
real name swapped for a mishearing of the new one; no other word changed, and every example's
output still equals its input with the `~~` removed. Re-run in-session (a fresh session given only
`fix.system`, blind to the expected marks): the four exact cases passed 4/4, text preserved. The
human-annotated segments of the July run are no longer available, so that half was not repeated.
