# Reading Descript's errors

Descript's UI messages are, in the failure cases that matter, deliberately generic. The real
exception is thrown, caught, and replaced with a sentence that names neither the invariant nor
the object. This page is how to get from the sentence back to the cause.

Companion docs: [validity-and-drift.md](validity-and-drift.md) (the alignment invariant),
[document-format.md](document-format.md) (fields), [ui-data-mapping.md](ui-data-mapping.md).
File and line references such as `chunk-5007/29863.js:2256` point into a deobfuscated copy of
Descript's frontend bundle, kept locally under `reference/deobfuscated/`. That directory is
gitignored and not part of the repo; extract your own from the app to follow them.

## First move: get the real error

**Do not diagnose from the toast.** Two ways to see what was actually thrown, both faster than
any amount of reasoning about the document:

1. **Desktop app** — Help → Developer → Toggle Developer Tools (`Cmd+Opt+I`), reproduce the
   failure, read the console. The entry carries the exception class, the message, and a
   `{context, projectId, action}` object naming the redux action that failed.
2. **Web app** — open the same project at `web.descript.com` and reproduce it there with the
   browser console open. Same error, and the stack frames are easier to map to
   `reference/deobfuscated/`.

The console entry is the whole diagnosis. Everything below is what to do once you have it.

## The generic toast, and why it means "unexpected"

> There was an error changing the text. Please try again.

`chunk-5007/29863.js:2256`. The handler matches a short list of NAMED rejections first, each
with its own message:

| condition | message |
|---|---|
| `NotSameMedia` | Must be same media file in consecutive order. |
| `NoComponentsOnGap` | Must not contain gap clips with attached tracks, markers, or inline notes. |
| `NoBlocked` | Must not include ignored clips. |
| `NoBoundary` | Must include multiple clips. |
| `NoMedia` | Must contain media clips. |
| `DisplayMessageError` | its own `displayMessage` |

Only when none match, and the message is empty, does it fall through to the generic text. The
verb comes from `_t` at `29863.js:3061` (`replace → "changing"`, `cut → "cutting"`, …), so the
sentence varies but the meaning does not:

> **The generic toast means an UNEXPECTED exception — a condition Descript has no named case
> for. It is never itself a diagnosis, and the exception it swallowed is in the console.**

## Known causes

### `DocumentInvalidError: Multiple effect objects with the same id: <uuid>`

Older app builds only. The current app lets effects share an id
([What the app checks](document-format.md#what-the-app-checks)); our lint rule and save gate still refuse it.

**Symptom:** nothing in the project can be edited. Not one composition — every composition,
the sequence, and every track, all rejecting with the generic toast. The scope is the tell:
the check is document-level, so a single duplicated id anywhere blocks everything.

**Cause:** two effect objects sharing an `id`. Effects were the one id-bearing thing
`applyCopyComposition` did not remint, so **copying a composition that carried any effect
produced a duplicate** — fixed 2026-08-03, but any document copied before that still carries one.

Effects hide in more places than the name suggests, which is why `lib/effects.ts` owns the walk
and everything that reads or remints effect ids goes through it:

| position | written by |
|---|---|
| `compositions[].effects`, `…superTau.effects`, `sequenceScenes[].effects` | `apply-effects` (compressor + limiter) |
| `…superTau.taus[].audioSegment.effects` | per-clip volume automation (a hand gain change) |
| `…timeline.cards.components[].effects` | card-level effects |
| `…timeline.cards.components[].videoFades.headTransitionEffect` / `tailTransitionEffect` | card transitions |

The `*Fades` entry is the trap: **an effect object under a named key rather than in an `effects`
array**, so any walk keyed on the array name skips it silently. The first pass at this fix did
exactly that and missed 25 duplicated transition effects per copy on one episode.

**Detect and repair:**

```bash
descript lint <project> --rule doc-duplicate-effect-id          # detect
descript lint <project> --rule doc-duplicate-effect-id --fix    # remint the duplicates
```

The fix keeps the first occurrence's id and remints the rest, so anything referencing the
original by id still resolves.

**Found** 2026-08-03: a `copy-composition` snapshot taken as a rollback anchor
duplicated one tau's audio effect and locked the whole project for ~90 minutes of wrong
theories (stale base, marker components, alignment rollup) before dev tools named it in
one line.

**Sweeping for related breakage.** When an id-minting path turns out to be broken, check the
whole *class* of ids rather than re-reading the code — copy every composition in-memory off a
backup and diff the id sets:

```ts
const after = applyEdits(before, [{ type: "copyComposition", sourceCompositionName: name }]);
// then: collect every `id` string in the copy and in the rest of the document; intersect.
// Expect exactly one benign hit — copy.id reappears in rootCompositionFolder.items (a reference).
```

That is what turned "one duplicated volume effect" into "…and 25 transition effects"; reading
`applyCopyComposition` again would not have. `test/duplicate-effect-id.test.ts` keeps the sweep
as a standing assertion on a synthetic document, so the next id-bearing field added to the
format fails the test rather than a project.

### `Multiple cardLayer objects with the same id`

```
[initial-invalid-document] DocumentInvalidError: Multiple cardLayer objects with the same id: <uuid>
```

Same blast radius as the duplicate-effect case above: the document is rejected at load, so every
edit in the project fails behind the generic toast, and every Descript duplicate of the project
inherits it. Card layers are `….cards.components[].layers[]` (`lib/card-layers.ts` owns the walk).
`copy-composition` didn't remint their ids until 2026-09-26. On one video project,
copying a composition duplicated all 22 card layers.

```bash
descript lint <project> --rule doc-duplicate-card-layer-id --fix
```

### `IntegerRange must have non-negative length` at `CardGetters.getCardRenderedRanges`

A card boundary lies later in time than the one after it, so the range between them is
negative. Same project, same day: a CLI clip merge deleted the tau that slide 5's card was anchored to, and reanchoring moved the card
past slide 6's. `comp-components-unordered` flags it; there is no auto-fix. Re-anchor the card onto the clip where
its slide starts.

### `a: no track for id` at `vt.getTrackData`

Whole-editor crash on opening Shorten word gaps. Cause is a wrong-schema or stale
`combinedRef.voiceover.metadata.alignmentSource`; the comp's `features.shorten_word_gaps`
flag is only the trigger. Guarded by `seq-alignment-source-schema` (cause) and
`comp-shorten-gaps-flag` (trigger). Full story in
[validity-and-drift.md](validity-and-drift.md).

### `Document has corrupt text/audio alignment data`

A tau's `text.string` does not pair word-for-word with its
alignment slice. The project opens and plays, and every edit is dropped, often with nothing on screen.
Guarded by `seq-text-unpairable` (the combined text against its alignment), `tau-text-drift`,
the deep validator's drift check (track scenes only), and `appWouldReject` (`lib/app-validate.ts`),
which is the app's own check ported and covers struck clips, pinned layers and restorable scenes too.
`validity.isAlignmentValid: false` does NOT make drift safe: on 2026-09-27 a project with `false`
and 12 drifted composition taus threw this at load (`[initial-invalid-document]`) and on every
word delete (`[edit-document-m2]`). The save gate refuses any save that ADDS a `tau-text-drift`
finding or any other problem the app would reject, and `descript validate` reports any as BROKEN. The usual producer: a `replaceTau`
reaching past the original tau (an FST trim that extends an edge, a take swap) — `carveText`
now carves those from the source alignment.

To find the commit that introduced it: replay the commit log and lint each step (the history
bisect below), then restore or rebuild from the last clean commit.

## Ruling things out fast

Before theorising, these are cheap and each eliminates a whole family:

```bash
descript lint <project>                 # every rule; ERROR-severity findings first
descript validate <project>             # structure + Descript's own crash checks
```

`validate` runs the save gate's checks as well as the structure ones: duplicate ids and anything the app
would reject come back as BROKEN, so `HEALTHY` means the document opens and takes edits. It does not run
the rest of the lint rules, so it says nothing about audio, cuts or missing words.

Scope is the strongest signal available before you open the console:

- **one composition** → composition-level (features flag, tau geometry, markers)
- **whole project, including sequence and tracks** → document-level (duplicate ids, alignment)
- **a different project also fails** → account or app, not the document
  (check <https://status.descript.com> too)
