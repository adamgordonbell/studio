---
name: remove-retakes
description: Mark and remove retakes (abandoned takes, false starts, re-recorded passages) from a Descript composition. Dumps strike-ready markdown, marks retakes with ~~strikethrough~~ per the parked retake spec, applies back as blocked taus. Use when asked to remove retakes, cut abandoned takes, or clean up a multi-take recording.
argument-hint: <project-id-or-url> <composition-name>
---

# Remove Retakes

Run the retake-removal prompt over a Descript composition and apply the strikes as
blocked taus. This is the "LLM outside the program" step of the composition strike
path — you (Claude) are the LLM. The full behavior spec (principles, ~11 worked
examples, check rules, repair examples) is the parked prompt at
`descript/reference/remove-retakes/remove-retakes.yaml` — **read it before marking**;
this skill only summarizes it.

All commands run from `descript/` (or via `just descript …` at the studio root).

## Steps

### 1. Dump strike-ready markdown

```bash
npx tsx cli/dump.ts <project> --comp <composition> --strikes --output /tmp/<comp>-strikes.md
```

Not plain `dump --comp` — `--strikes` emits the exact segment structure
`apply-strikes` diffs against.

### 2. Read the spec, then mark retakes

Read `reference/remove-retakes/remove-retakes.yaml` (the `fix.system` block is the
spec). Copy the dump to `/tmp/<comp>-struck.md` and add `~~strikethrough~~` markers.
The core rules:

1. **Later beats earlier.** Repeated attempts at the same passage → the last one is
   the keeper; strike the earlier attempts. Override only when the later attempt is
   obviously abandoned mid-sentence and an earlier one is clearly complete.
2. **Different content is never a retake.** Adjacent ≠ duplicate — a tagline followed
   by a proof point are both keepers.
3. **When in doubt, keep.** A missed retake is recoverable; a struck keeper is not.
4. Signals: explicit restarts ("let me try that again"), self-assessment ("I'm
   struggling"), trailing fragments (abandoned mid-phrase), recording bookends
   ("Okay I think this should be good").

**Format contract (hard requirement):** add `~~` markers ONLY. No word, spelling,
capitalization, punctuation, whitespace, or line-structure changes. Text with `~~`
stripped must be character-identical to the dump. Strike whole paragraphs or
contiguous spans within one; never let a marker pair cross a blank line.

### 3. Self-check before applying

Verify the contract mechanically (this mirrors the yaml's `check.rules`):

```bash
python3 -c "
a = open('/tmp/<comp>-strikes.md').read()
b = open('/tmp/<comp>-struck.md').read().replace('~~','')
print('IDENTICAL' if a==b else 'DIFFERS — fix before applying')"
```

Also re-read each struck region against the principles: is each one really a retake
(same ground re-covered), not just adjacent content?

### 4. Dry-run, review, apply

```bash
npx tsx cli/edit-project.ts apply-strikes <project> --composition <comp> --from /tmp/<comp>-struck.md --dry-run
```

- A `word mismatch` warning or `skipped` rows mean the contract broke — fix the
  struck file (re-dump if needed); don't force.
- Show the user the dry-run stats and a sample of what will be struck; get a go-ahead,
  then re-run without `--dry-run`. Edits are live but reversible: strikes become
  **blocked taus** (muted + skipped, shown as strikethrough text in Descript's UI —
  that's where to review/unblock). FST shows the resulting timeline with struck
  content already absent.

## Notes

- Prompt-agnostic path: the same dump/apply pair serves other editorial passes
  (tangent trims, editorial fillers) with a different marking spec.
- Calibration: `descript/reference/remove-retakes/remove-retakes.yaml` has the few-shot examples, and
  `descript/reference/remove-retakes/README.md` the eval protocol. The repo ships no golden
  annotated takes; to make one, dump a composition, mark it by hand and keep that file.
