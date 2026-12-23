# Questions in FST

An agent that needs the owner's call on some findings ("spread, ignore, or move to a phrase
boundary?") asks it **on the Problems row itself**. The owner ticks answers in the editor,
next to the row's own play / audition / fix buttons, and the agent reads them back from a
file. No new code per question: the agent writes a question set, then reads the answers.

Code: `lib/fst/marks.ts` (format, answers, clear), `cli/questions.ts` (the agent's CLI),
`/lint?marks=1` + `/marks/feedback` + `/marks/clear` in `cli/fst/read-routes.ts` and `review-routes.ts`, the panel side in
`client/widgets/problems.ts`. Spec: `test/fst-questions.spec.ts`.

## The file

`.fst-marks/<projectId>/<set>.json` (under `FST_STATE_DIR` when set). One format — the old
"review marks" sets are this format with only point items.

```json
{
  "title": "Cut sounds — first 15",
  "ask": "tick every option you'd accept",
  "multi": true,
  "verdicts": ["ok", "leave it"],
  "marks": [
    { "id": "cs000",
      "finding": { "rule": "tau-cut-sound", "speaker": "guest", "s0": 192.766, "s1": 192.806,
                   "tauId": "6eb5…", "cutEdge": "start" },
      "track": "guest", "start": 192.766, "end": 192.806,
      "text": "0:17.7 own-touching start", "note": "kept: …I mean, when you're like",
      "choices": ["phrase: keep “Which”", "spread", "ignore (leave it)"] },
    { "id": "p1", "track": "guest", "start": 812.4, "text": "laugh or bleed?",
      "choices": ["laugh", "bleed"], "multi": false }
  ]
}
```

- **`finding`** anchors the item to a lint finding by the same identity an ignore uses
  (`lib/fst/finding-id.ts`: rule + speaker + span on the rule's clock, optional `run`/`raw`,
  matched with `sameFinding`). Track-clock rules (tau-cut-sound, tau-filler) are durable
  across relints, spreads and trims. A sequence-clock rule (crosstalk, tight seam) matches on
  its sequence span unless the item carries `raw` — /lint does not send `raw`, so such an
  item can stop matching after a spread upstream. `tauId`/`cutEdge` are for people.
- **`track` + `start` (+ `end`)**: a point/range on that track's raw clock. Alone, it is a
  question with a row of its own (type "question", rule `mark-<set>`). Beside a `finding` it
  is the fallback: when the finding is gone from the comp, the question shows at that point.
- `choices` (else the set's `verdicts`, else good/bad/unsure); `multi` (item, else set,
  else **true** = checkboxes; false = one answer); `note` and the set's `ask` are hover text.

Answers: `<set>.feedback.json` beside it, `{ "<id>": { "choices": [...], "note"?: "...", "at": "<iso>" } }`.
Old files with a single `"verdict"` read as one choice. Saving refuses a choice the item
does not offer. Nothing here writes the Descript project; none of it needs `--allow-write`.

## In the editor

- A row with a question gets a **`?`** badge (hover: set title, ask, item text and note);
  `?✓` once every question on it is answered.
- Under the row's action buttons, one chip per choice — the same button shape, but a
  **dashed** outline, because they only record. Ticked = `☑`/`◉` glyph + solid fill + bold
  (never colour alone); unticked `☐`/`○`. A note field beside them saves on blur/Enter.
- Keys **1–9** toggle that choice on the current row's question (the armed finding, else the
  panel cursor). A checkbox question stays put; a one-answer question advances.
- The **`? <title> a/n`** chip (answered / asked) switches the panel to only rows that carry
  a question, across every view, tier and type. Then: `○ unanswered` narrows to open ones, a
  chip per set when there are several, and **`✕ clear set`** (two clicks) archives the set.
- Deep link: `#project=<id>&comp=<comp>&q=<set>` opens the question view on that set.
- The `/marks` page still renders point items, but nothing needs it.

## The agent's side

```bash
# ask about the first 15 cut-sound rows of a comp (a /lint reply, or any JSON array of rows)
curl -s 'http://127.0.0.1:8772/lint?comp=draft7' > /tmp/lint.json
descript questions add <project> cut-sound-15 --rows /tmp/lint.json --rule tau-cut-sound --first 15 \
  --choices 'move to phrase boundary|spread|ignore' --title 'Cut sounds' --ask 'tick what you would accept'
# a moment with no finding
descript questions add <project> cut-sound-15 --at 'guest@812.4=laugh or bleed?'
descript questions list    <project>
descript questions answers <project> cut-sound-15 [--json]
descript questions clear   <project> cut-sound-15      # → archive/<set>.<ts>.json + .feedback.json
```

Rows may carry their own `id`, `choices`, `multi`, `note`; full items pass through as they
are. Adding to an existing set replaces same-id items and appends the rest. The server picks
the set up on the next /lint (no restart); the open tab shows it on its next relint or reload.
