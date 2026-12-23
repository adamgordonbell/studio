# Edit history, changelog views, and out-of-order unresolve — design

Status: **built** (2026-07-18) — slices 0, 1, 3 (redact + cut), 2 all shipped, in the
build order below; trim-revert remains on-demand-only (unbuilt, by design), `spread`
excluded. Implementation: `lib/fst/action-log.ts` (applied-lane capture),
`lib/fst/resolved.ts` (the generalized action log), `lib/fst/revert.ts` (the one
guard+builder), `/history` + `/edit/revert` in `cli/fst/`, History chip + ↩
buttons in `client/widgets/problems.ts`. Tests: `test/action-log.test.ts`,
`test/revert.test.ts`, and three end-to-end cases in `test/fst-edit-ui.spec.ts`
(redact revert, cut revert incl. structural baseline gate, history chip).
Owner ears-validation on real material is the remaining step.

Post-build scoping decisions (2026-07-18, owner-driven, after first live use):
- **History is going-forward only.** Entries recorded before slice 0 (no `id`, no
  `applied`) were deleted from disk and never list — every affordance on them was dead.
- **Display scopes to the working comp; identity scopes to the material.** The client
  stamps `comp: V.comp` on every `/edit/` and `/ignore` request; every action-log row
  and ignore records it, and `/history` + the resolved chip list a row ONLY under that
  comp — "what I did while working on this comp", same scoping the lint rows already
  had. Finding IDENTITY stays comp-blind (`sameFinding` matches rule + raw-clock span):
  an ignore is a judgment about the source material, so it keeps suppressing the same
  spot in any comp that plays it (drafts copied from drafts don't re-nag). The two
  scopes are complementary: matching follows the material (survives re-drafting),
  presentation follows the workflow (no cross-comp leakage in History).
- Clicking an enabled ↩ first jumps the fold view to the row's position, so the
  restored material lands on screen; disabled ↩ renders greyed with the guard's
  reason inline.

Original intent below, kept as the reference for the mechanism.

## Intent

The editing session is a long pass over machine-suggested changes: work through the giant
filler list, remove, remove, ignore, remove — interleaved with the occasional manual drag.
The intent of this design is that **the session's work is a reviewable, individually
reversible record**, not just a final doc state. Two concrete needs fall out:

1. **Review the work done** — "show me what I did, in the order I did it" — across lint-driven
   removes, ignores, *and* manual drag edits, as one readable changelog.
2. **Fine-tune one mistake out of order** — item #12 of 40 was an error; put it back without
   disturbing #13–#40, and without walking undo back through 28 good edits. "Unignore"
   exists; **"unresolve" does not** — that's the missing verb.

The Photoshop-style named history panel is the north star; linear undo/redo is not it
(can't pop the middle of a stack), but it's a component.

## What it looks like

Resolved and ignored stay as they are — they're *worklists by timeline position* ("what did
the linter touch near 12:40?") and that framing works. Two additions:

1. **Revert buttons land on the existing rows.** A resolved row gets ↩ next to its jump
   button (greyed with a tooltip when the conflict guard fails). An ignored row already has
   unignore. No new surface needed for the fine-tune-one-mistake case.
2. **History is a new chip alongside the existing ones** — `open | ignored | resolved | history`
   — not a replacement for resolved. It's the *time-ordered* view: resolves, ignores, manual
   drags, undos, all interleaved newest-first. Same row affordances (jump, revert where
   possible), different sort axis and wider membership.

```
[ open 37 ] [ ignored 12 ] [ resolved 41 ] [ history ]

history:
  14:32  cut      removed “like” @ 48:12          (filler)      [jump] [↩]
  14:31  ignore   “um” @ 47:50                    (filler)      [jump] [unignore]
  14:29  trim     extended clip end @ 46:03 +0.4s (manual)      [jump] [↩]
  14:28  undo     un-did: removed “uh” @ 45:31                  [jump]
  14:27  redact   silenced guest bleed @ 45:02    (redact-other)[jump] [↩]
```

So: resolved = "linter findings I've dealt with, by position"; history = "everything I did,
by time." Both show the same underlying entries where they overlap; a revert from either
place is the same operation. (Slice 1 below — a sort toggle on the existing lists — is the
cheap preview of the history view before the action log carries manual rows.)

## The three things, kept distinct

| Thing | What it is | Ordered? | Revertible out of order? |
|---|---|---|---|
| **Ignored list** | Review metadata — no doc change | has timestamps | trivially (unignore is a flag flip) |
| **Resolved log** | Append-only log of findings an edit cleared (`.fst-resolved`: rule, speaker, span, raw spans, op, `at`) | by `at`, displayed by timeline position today | **the gap this doc fills** |
| **Undo/redo stack** | In-memory doc snapshots, linear, die with the server process | strictly linear | no — linear big hammer only |

Conceptual key: **selective revert is a compensating edit, not a history rewind.** Reverting
item #12 means applying its *inverse operation now*, as a new forward edit (the git model:
revert = new commit, never rebase). It lands on the undo stack like any edit, so an unresolve
is itself undoable. History stays immutable; consistency out of order is guaranteed by a
conflict guard (below), not by merge logic.

## Corner-proofing principle (why the slice order is what it is)

The design is the git model: **revert = a new offsetting edit applied forward; history is
never rewritten.** Two consequences shape everything below:

- **The only irreversible mistake is data not recorded at write time.** A trim's
  before-edge and an edit's actual per-lane band cannot be reconstructed from the doc
  later. Everything else — guards, buttons, which ops get a revert verb — is incremental
  and retrofittable. So the foundation slice records generously for *every* op, and the
  revert verbs land one at a time, by demand, without regret either way.
- **The CRDT commit log is the always-present last resort.** It is append-only and
  complete; the 2026-07-17 incident proved a full DAG replay + bisect + back-out of a
  live doc works. Anything the UI can't revert is archaeology (a session of work), not
  a lost cause. The slices below turn the common cases into a click instead.

## Slices, cheapest first

### Slice 0 — record everything (generalize the resolved log into an action log)

**Do this first, even if nothing else ships for months** — entries accumulate
revertibility from the day it lands; everything logged before it is unrevertible by
construction.

The write tail in fst-serve (where `lastWrite` is built) already sees every applied op
with its params and the **pre-edit doc** in hand. Two changes, same `.fst-resolved/`
file, same viewer plumbing (the entry cap was removed 2026-07-29):

1. **Record the *edit's* actual data, not just the finding's.** Today an entry carries
   the finding's span — but for `cut` the applied band differs from the finding span
   (the two-signal seam upgrade moves cutStart up to ~120ms; see finding-id.ts). Add to
   each entry: the applied op's actual per-lane bands, and for edge-moves the
   before-edge. Captured at write time from the pre-edit doc — a small capture, not new
   tracking.
2. **Append rows for manual ops too** (trim, manual redact, spread), with no finding
   attached. The resolved chip keeps filtering to finding-attached entries; nothing
   user-visible changes yet.

`did:false` and persist-failed writes are excluded. Undo/redo events are NOT logged —
the undo stack stays the separate linear mechanism (see non-goals).

No precomputed `inverse` field anywhere. Between record time and revert-click the doc can
change through paths the log never sees (Descript-app edits arriving as external CRDT
commits, server merges, a repair CLI) — a stale stored inverse applied blind is a
corruption vector. Compute the inverse *at revert time* from the recorded data + live doc;
the conflict guard has to consult the live doc anyway, so precomputation buys nothing but
risk.

### Slice 1 — order the existing lists (pure view)

Sort toggle "by position / by time" on the ignored and resolved lists. The resolved entries
already carry `at`; ignores carry (or trivially gain) a timestamp. Zero data-model work.

### Slice 2 — History chip (pure view over the action log)

With slice 0 in place, the History tab is just a filter change: **all** action-log entries
(lint-driven and manual) newest-first, ignores folded in from their own store by timestamp,
provenance visible per row. This is the combined changelog and the Photoshop-style list —
`cut (filler) 14:31` → `trim +0.4s (manual) 14:32` → `redact (manual) 14:33`. No new
store, no new file format.

### Slice 3 — per-entry unresolve / revert (compensating edits, one verb at a time)

Revert verbs are **demand-driven increments**: build redact and cut (95% of real rows);
add trim-back later only if wanted; `spread` maybe never. Skipping a verb costs nothing —
slice 0 already recorded what it would need. Each verb is one function: *compute the
offsetting `applyEdits` batch from the recorded entry + live doc, or return the reason it
can't.* The guard IS that function — the button greys on the returned reason, clicking
applies the batch it already computed. One code path; guard-vs-apply drift is impossible
by construction.

A "revert" button on resolved-log rows (and later journal rows), enabled by a conflict guard.

Per-op inverses — **all of the easy ones already exist as gestures/endpoints**:

| Resolved op | Inverse | Difficulty | Notes |
|---|---|---|---|
| `redact` (redact-other row) | `/edit/restore` over the recorded span | **easy** | span is in the entry; restore is an existing endpoint |
| `cut` (filler Remove) | trim-out: extend the neighbouring clip edge across the removed band | **easy-moderate** | audio/timing restore exactly; the split clip re-merges (tau ids differ — nothing user-visible cares, but see minting note below) |
| `remove-pool` rows | same as `cut`, per row | easy-moderate | each row resolved individually with its span |
| manual `trim` | trim back to the recorded before-edge | **easy — needs slice 0 data** | guard is the simplest of the lot: "is the edge still where my trim left it?" (only one edge moved) |
| `spread` | — | **hard — excluded** | shifts everything downstream; undo-only while recent |

Note the common session pattern — lint action, then immediately fine-tune by hand — means
the manual edit is usually the *newest* entry, where plain ⌘Z already works. Trim-revert's
value is mostly *seeing* the row in History; the ↩ is a cheap bonus, not the point.

**Conflict guard** ("can this still be reverted?") reduces to: *does the removed band /
silenced gap recorded in the entry still exist?* — the same lookup the drag gestures
already run to validate themselves (`outwardGapIdx` / `srcEdgeInfo` class). If a later
edit consumed or moved the band → grey the button: "span changed since — use undo."
No general merge logic.

Two constraints on the guard, learned the hard way:

- **Adjacent cuts must not grey each other.** Exact-edge matching fails in exactly the
  region you most want to fine-tune: back-to-back filler cuts (remove "um" [10,12], then
  "like" [12,14]) merge into ONE removed band [10,14], so neither entry's recorded edges
  match the live doc anymore. The guard must accept *recorded span is contained in a live
  removed band* — revert then re-opens just the recorded span inside it (splitting the
  band, which is an ordinary gesture). Only grey when part of the recorded span is now
  *audible* (a later edit restored or consumed material inside it).
- **Multi-lane atomicity.** A cut/redact typically touches the combined comp AND the
  per-track lanes — that's what track-sync lint protects. The guard must pass on **all**
  recorded lanes, and the compensating edit restores all of them in one `applyEdits`
  batch, or nothing. A single-lane revert manufactures exactly the lane-drift corruption
  class from the 2026-07-17 incident. `raw spans` in the entry is therefore authoritative
  and per-lane, not advisory.

**Minting note:** the inverse must be expressed as ordinary `applyEdits` ops — never
hand-built taus. `clipAt` (lib/address.ts) refuses duplicate ids and piece-id minting is re-salted
against the whole doc (post-incident hardening); any revert path that recreates or
re-splits taus gets uniqueness + determinism for free only if it goes through the normal
edit engine (which hash-confirm requires anyway).

**Bookkeeping is free — the data model already wants this.** Nothing marks an entry
"unresolved": the resolved list already hides a log entry whenever a matching *open* finding
exists. After the compensating edit, the next relint re-detects the filler/bleed, the row
reappears as open, and the greyed entry vanishes on its own.

## Out of scope / non-goals

- Non-linear undo *stack* (branching history). The stack stays linear snapshots; branching
  comes only from compensating edits, which are ordinary forward edits.
- `spread` inversion.
- Log-driven replay/rebase of any kind.
- Logging undo/redo events as action-log rows. The undo stack is a separate, linear,
  process-lifetime mechanism; mixing its events into the durable log adds rows that can
  never be actionable (the stack they describe dies with the server) for marginal
  changelog value.
- A separate `.fst-journal/` store. Earlier drafts had one; the generalized action log
  (slice 0) replaces it — one store, one cap, one viewer.

## Open questions

- Journal labels: server-generated (op + row text, like current `editMsg` strings) is
  probably enough; user-editable names are Photoshop polish, not needed for the use case.
- Retention: UNCAPPED since 2026-07-29. This bullet used to read "the 500-entry cap covers a
  session comfortably; oldest-dropped is the right failure mode". Both halves were wrong: one CLI
  pipeline pass writes 539 rows, so a normal run evicted its own earliest op mid-pipeline, and
  silent oldest-dropped is the worst failure mode for a record — the whole point is that it can be
  trusted. See lib/fst/resolved.ts for what scales instead (the O(n) whole-file append).
- Ignores merged into the History view come from their own store (two sources of truth
  for one view) — label rows with provenance so a discrepancy is debuggable.
- Does a compensating edit itself get an action-log row? Probably yes (it's an applied
  op, and reverting a revert is legitimate) — but label it as a revert so History reads
  honestly.
- "Bookkeeping is free" depends on relint being cheap enough to run after every revert;
  true today, re-check if relint ever grows a slow rule.

## Implementation guardrails (for whoever builds this)

Risk is concentrated in slice 3 — it writes compensating edits to the doc. The corruption
classes have tripwires (track-sync lint, tau-id-unique lint, clipAt multi-match refusal,
hash-confirm banner); **audible correctness does not** — a revert that restores 0.3s of the
wrong word is structurally valid and only ears catch it. Hence:

- **Fixture only.** All development and testing against the Playwright fixture project
  (`DESCRIPT_FIXTURE_PROJECT`, on the test port). Never touch a live project — not for testing, not
  for ears-validation. The owner ears-validates on real material, after review.
- **Build order:** slice 0 (record everything — first, always) → slice 1 → slice 3
  *redact-only* → slice 3 *cut* → slice 2 (History chip) → trim-revert only on demand.
  Redact-revert is nearly free (`/edit/restore` exists, span recorded, no tau surgery)
  and shakes out the guard plumbing on the safest op. Cut-revert carries the containment
  + re-merge logic — second, never first.
- **All inverses through `applyEdits`** — never hand-built taus, never a bespoke doc
  mutation path (see minting note above).
- **One gated commit per slice** (the pre-commit hooks run the gates; keep them green,
  lint baseline stays at exactly 0 errors).
- Server-code changes (slice 0's write tail, the revert endpoints) mean a server restart,
  which drops the in-memory undo head — coordinate the restart, don't just bounce it.

## Definition of done (per slice)

**Slice 1:** toggle sorts ignored + resolved lists by position/time; no doc writes anywhere
in the diff; existing Playwright suite green.

**Slice 3, redact:** ↩ on redact-family resolved rows; revert restores the recorded span on
**all** recorded lanes in one `applyEdits` batch; guard greys when any part of the span is
audible again; after revert, relint reopens the finding and the resolved row disappears
without explicit bookkeeping; the revert itself is undoable with ⌘Z. Tests: revert-restores,
guard-greys-on-consumed-span, multi-lane-atomic, revert-undoable.

**Slice 3, cut:** same bar, plus the containment cases: two adjacent cuts → both entries
revertible, reverting one re-opens exactly its span and leaves the other's revert live;
span partially restored by a later edit → greyed with tooltip. Post-revert doc passes
tau-id-unique and track-sync at the project baseline. Tests for each named case.

**Slice 0:** every confirmed write (lint-driven or manual) appends/updates one entry
carrying the applied op's actual per-lane bands and (for edge-moves) the before-edge;
`did:false` and persist-failed writes appear nowhere; undo/redo events appear nowhere;
existing resolved-chip behavior unchanged (manual rows invisible until slice 2); a restart
mid-session loses no rows. Tests: cut entry records applied band (≠ finding span when seam
upgrade shifted it), trim entry records before-edge, manual redact entry records its span.

**Slice 2:** History chip renders all action-log entries + ignore-store rows newest-first,
provenance visible per row; no doc writes anywhere in the diff; resolved/ignored chips
unchanged.

**All slices:** fixture-only evidence in the PR/commit (no live-project edits in any log);
gates green; no new lint errors.

## Estimate

Slice 0: small — a write-time capture where the data already flows; do it immediately.
Slice 1: trivial. Slice 3 for `redact` + `cut` (95% of real rows): roughly one focused
session incl. tests — the containment-tolerant guard and all-lanes-atomic revert are most
of it; exact-edge single-lane would be quicker but greys adjacent cuts and risks lane
drift. Slice 2 (History chip): small, any time after slice 0. Trim-revert: on demand only.
