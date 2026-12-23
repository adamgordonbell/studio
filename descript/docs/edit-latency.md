# What an edit costs, and what keeps it fast

Reviewing is change, listen, undo, listen, adjust, listen. Every step pays for one edit, so an edit has to land at once. This page says how, and what must stay true for it to stay right. The times are from full-length interviews (two tracks, 27,000 words or more).

```
gesture ─► the page applies the edit to its own copy         a few ms, plus the redraw
        ─► POST ─► the server applies the same edit           0.25-0.4 s
                   both hash the document: they must agree
        ─► the relint, then the rows                          0.75-4 s, nothing waits on it
```

## The apply

**Fix #1: read plain values, not the draft.** Every structural edit ends with a full rebuild of the sequence's words. The work is ~0.2 s; read through immer's draft proxies it was 2.4 s. So the rebuild takes its input through `plainOf` (`lib/plain.ts`), where a part no edit has touched comes back as the object it started as. The result is byte for byte the same (`test/fst-fast-rebuild-oracle.test.ts`, `test/fst-commit-equivalence.test.ts`).

A rebuild of only the words near the edit is ruled out, though a mute changes nothing outside its span: on a document whose stored words are Descript's own, the full rebuild replaces nearly all of them, so a patch could not equal it.

## The page does not wait

The page applies the edit with the same `applyEdits`, draws, and sends the POST. The server's hash of the result must equal the page's; one mismatch turns that op's fast path off for the session. That is why `applyEdits` has to be deterministic.

**Undo** is a forward edit worked out against the live document ([edits-and-undo.md](edits-and-undo.md)), but working it out needs files and labels the browser cannot read. So the server sends the plan ahead: with every head go the edits that ⌘Z and ⇧⌘Z would make (`lib/fst/avail.ts`), stamped with the head they are for (`planSeq`). The page uses a plan only on that head. The server works the undo out again when the POST arrives, so the plan is a prediction, never a stored inverse. A plan over 256 KB is left out, and that undo waits for the server.

A forward edit's History row is written after its relint, so ⌘Z pressed before that also waits for the server.

## The relint: reuse, checked

One `LintReuse` per open project (`lib/lint/reuse.ts`). A rule that declares what it reads (`docReads`) keeps its rows for as long as a hash of the **whole** of that input is unchanged. Nothing is rerun by span.

| `docReads` | Reads | Reruns when |
|---|---|---|
| `"sequences"` | the document without its compositions | a sequence, track, transcript or media ref changes |
| `"per-composition"` | that, and each composition on its own | the same, or for each composition that changed |
| none | anything | every time |

A rule with no declaration can still keep the part that reads no composition, as a `staged` step. Everything else a rule reads (scope, envelopes, label files, the draft) is in a context key, and any change to it is a miss. The last four results are kept, so an undo finds its rows already worked out.

**Checked**: when the server is quiet, a full relint of the same head runs behind a reused one. If they differ, the panel gets the full rows, the kept ones are dropped, and the log says `LINT REUSE MISMATCH`. A nonzero `mismatches` in `/status` → `lintCheck` means a declaration is wrong. The `⏱ lint` line in the server's log shows what was kept.

On a two-hour episode with 600 clips:

| Edit | Relint |
|---|---|
| undo, back to a head linted in the last four | ~0.75 s |
| an edit to a composition | ~1.3 s |
| an edit to a track (mute, spread) | ~4 s: the sequences changed, so nothing is kept |

Tests: `test/lint-reuse-small.test.ts`; `test/lint-reuse.test.ts` compares reuse with a full relint after every step of a run of edits.

## Not worth work

`/lint` once computed, `/audio` for a 30 s window and `deriveViewSegments` each take 20 ms or less.
