# Edit latency — findings and fix plan

*2026-07-16. Measurement pass done (offline scratch timers against a fresh backup of a
live doc + live-server curls). Status: **fix #1 landed 2026-07-16** (redact 2.4s → ~0.37s, cut 0.65s → ~0.24s);
see the ranked fix plan below.*

## The goal

The review loop for non-obvious edits is **change → listen → undo → listen →
adjust → listen**. Every leg of that loop pays the edit pipeline. Make each
iteration fast; the lint board just needs to re-sync quickly (no staleness
UI needed, no auto-play).

## Measured cost model (one long interview draft: 27k-word sequence, 2 tracks)

| Step | Time | Verdict |
|---|---|---|
| `/audio` 30s window render | **0.02s** | free — hearing post-edit audio is gated by the apply, nothing else |
| `/segments` | 0.10s | cheap |
| `/lint` warm | **0.01s** | fine (the earlier 1.25s reading was the cold first compute) |
| cold relint (all rules) | 0.55–0.9s | acceptable; crosstalk 240ms, filler 190ms are the big two |
| **apply: cut 0.3s** | **0.65s** | mostly the alignment cascade |
| **apply: redact** | **2.5s** | ≈ one full `rebuildSequenceAlignment` (2.4s measured solo) |
| apply: undo/redo | unmeasured | server-side delta unapply + invalidate — needs instrumentation |
| deriveViewSegments | 1ms | not a factor |

So a redact iteration ≈ 2.5s apply + ~1s relint before the board settles; a
cut ≈ 0.65s + ~1s. Undo is the unmeasured leg of the loop.

## Where the time goes: `rebuildSequenceAlignment`

Every structural edit ends with a FULL alignment rebuild over the 27k-word
sequence (2.4s). A track clip's edit writes no sequence words of its own (it is
refused when no rebuild follows it in the batch) — the rebuild itself is the
whole cost.

But a redact is *length-preserving* and touches ONE tau's span: the correct
alignment after it differs from the one before only inside that span. A cut
shifts everything downstream by a constant. Both are patchable without a full
re-derive.

## Fix plan (ranked)

1. ~~**Incremental alignment patch**~~ **DONE (2026-07-16) — but the diagnosis was
   wrong, so the fix is different.** Profiling inside the 2.4s (share=false 0.39s vs
   share=true 2.4s for the SAME redact) showed the rebuild is NOT algorithm-bound: the
   compute is ~0.23s on plain data. The whole 2.4s is **immer draft proxy overhead** —
   the share path runs the ~28k/54k-word `formattedWords` pairing + two whole-doc
   `resolveProject` passes through immer proxies (every alignment read is a getter trap,
   ~5×). A scoped incremental patch was also **ruled out for correctness**: the oracle is
   the full rebuild, which reconciles Descript's stored combined alignment to our per-track
   roll-up — on a not-yet-rolled-up doc (e.g. the test fixture) that changes ~99% of words
   doc-wide, so a patch reusing the persisted alignment can't be oracle-equal.

   Actual fix (byte-identical to the full rebuild — that's the whole win): the share path
   reads the alignment/energy/tau arrays as plain values instead of through the draft's
   proxies (`plainOf`, `lib/plain.ts`: a part no edit touched comes back as the base's own
   object, O(1)) — in `resolveProject` and inside `rebuildSequenceFromTracks` (the reconcile
   base from plain too). Plus the redundant terminal re-resolve
   is skipped. Values are identical, only the read location moves — so `alignmentSource`,
   combined alignment, and comp/transcript text all match the clone-path rebuild
   (test/fst-fast-rebuild-oracle.test.ts + the 120-edit fst-commit-equivalence gate).

   Measured (same doc, share path apply, median): **redact 2372ms → ~365ms**,
   **cut 653ms → ~240ms**, **restore ~2.4s → ~345ms** — all under the <0.5s target. Commit
   delta unchanged (redact 3005 chars, cut 1373 chars).
2. **Instrument the server first** (small, safe): per-phase timings (compute /
   apply / relint / persist / undo) logged per edit. Confirms the model above on
   real edits — especially **undo**, the unmeasured leg — and proves fix #1's
   effect when it lands.
3. **Keep relint off the critical path** (verify, likely already true): the board
   redraws before `loadLint()` fires; with the deferred reconcile, lint lands in
   the natural pause. Confirm with #2's logs that nothing user-visible waits on
   relint.
4. **Not worth it (measured out)**: lint-rule optimization (0.6s total, off the
   critical path), `/lint` handler work (8ms warm), `/audio` (20ms),
   `deriveViewSegments` (1ms).

## Test protocol for fix #1

- Property test: for N random redacts/cuts on the fixture doc, patched alignment
  === full-rebuild alignment (deep-equal on the `alignmentSource` intervals).
- The existing `seq-alignment-source-schema` lint rule guards the invariant that
  matters to Descript (contiguous native-schema intervals) — run it post-patch
  in the roundtrip suite.
- Timing assertion in the scratch harness: redact apply < 0.5s on that doc.

## Undone / later

- Undo/redo server-side cost — measure via #2 before assuming it's fast.
- Edge-drag trims ride the same apply path; they inherit fix #1 automatically.
- Auto-play after edits: explicitly out of scope (owner).

## Undo on the optimistic path (2026-08-03)

The "undo/redo — unmeasured" leg above is closed, and the answer was not that undo's
server-side apply is slow: it is that ⌘Z was the last write still taking the **round-trip**
path, which costs the same ~550–700ms every round-trip costs on a full-length episode (`GET /doc` 157ms
gzipped + `JSON.parse` 25ms + `resolveProject` ~180ms + `deriveView` ~26–60ms + `GET /lint`
~120ms). The apply itself is a few ms.

Undo was excluded on the reasoning that the server owns the undo stack. It doesn't — undo is
`computeRevert(project, newestUndoable(log))`, an ordinary forward compensating edit through the
same `applyEdits` engine as everything else, with the same deterministic piece ids. So it meets
the optimistic precondition (share path === clone path, both sides hash-identical), which
`test/fst-optimistic-cases.ts` now proves for the revert of trim/cut/redact.

**The client cannot build the batch**, though, and that is a hard constraint rather than a
preference: `computeRevert` reaches `resolved.ts` (node:fs), `labels.ts` (node:fs/zlib) and
`audio-energy.ts` (node:child_process) — three separate subtrees — so esbuild refuses it for the
browser outright. Splitting all three apart to move one function is a large change for a small
gain.

So the **server ships the plan**. `editAvail` now computes `computeRevert` for the undo and redo
targets against the current head and sends the resulting `Edit[]` plus that head's `planSeq`
alongside the `avail` booleans (~1ms per plan, ~400 bytes on typical rows; capped at 256KB, above
which the key is simply omitted and ⌘Z round-trips). The client applies the plan through the
ordinary `optimisticEdit` driver when `planSeq` still names the head it holds.

This is **not** the precomputed inverse `lib/fst/revert.ts` forbids. That rule is about storing an
inverse and applying it later, blind, against a document that has moved. This plan is computed
against the live head, stamped with that head's seq, discarded by the client the moment its own
seq differs, and backed by the same compare-and-set + whole-document hash tripwire every other
optimistic op runs under. The server still recomputes the revert authoritatively when the POST
lands — the shipped plan only has to be a correct *prediction*, and a wrong one diverges loudly.

One ordering fix came with it: the `avail` broadcast moved from the relint's `finally` to
immediately after the action-log row is written. It always had to follow the row; it never had to
follow the transcription. Now that the payload carries the plans, and a client with no fresh plan
round-trips, every millisecond of that delay was a window in which ⌘Z was slow. Reverting writes
(⌘Z itself) record without waiting for a relint, so consecutive presses stay on the fast path;
a forward edit's row still waits on the resolved-diff relint, so the first ⌘Z after an edit can
still round-trip — that is the remaining gap, and it costs exactly what it costs today.

## Relint after an edit: reuse, checked (2026-12-21)

Every edit relints the whole scope. On a two-hour episode (draft7: 600 clips, 2 tracks, twins) that
was ~0.87 s of energy re-derivation plus ~7.9 s of rules, whatever the edit. Two changes:

**Exact speedups (same rows, by construction).** Percentiles by selection instead of a full sort
(`lib/audio/order-stat.ts`; the track snap threshold is also memoised per envelope, and `.rms`
envelopes are memoised by file stat), and binary-searched span lookups over sorted word/tile lists
(`lib/span-index.ts`) in the spread planner and tau-cut-sound. Energy per edit 0.87 s → ~0.04 s; a
full relint 7.9 s → ~3.9 s.

**Reuse (`lib/lint/reuse.ts`).** The server holds one `LintReuse` per open project. A rule that
declares what it reads (`docReads` on the rule, lib/lint/types.ts) keeps its result against a hash
of the WHOLE of that input — there is no span-scoped or partial rerun:

- `"sequences"`: the document without its compositions (sequences, tracks, transcripts, media refs).
  A composition edit can't change these rows. seq-stored-vs-rebuilt, tau-tight-seam,
  seq-solo-word-dropped, track-sync, seq-alignment-source-schema, seq-text-unpairable,
  track-duration-drift, alignment-word-overlong, alignment-suspect-gap. The document's `validity`,
  which the first edit after a load clears, is not in the hash, and a rule's document type does not
  have it.
- `"per-composition"`: that, plus each composition on its own; the rule is run on a view holding
  only the compositions whose hash changed. tau-silence, tau-cut-sound, tau-suspect-seam,
  tau-suspect-gap, tau-crosstalk.
- No declaration: rerun every time (the default). tau-filler, tau-text-drift and the two
  duplicate-id rules keep their composition-free part in a `staged` step keyed like a "sequences"
  rule; so does tau-crosstalk its scan of which track is heard when.

Everything else a rule reads — scope, track and mix envelopes, label files, draft/transcript
pairing — is in a context key; a change to any of it is a miss. The last four results per rule
(by context and base) and a few old composition versions are kept, so an undo lands on findings
already computed. Not used for a split (twin)
plan.

**Checked.** A relint that kept anything is served at once; when the server is quiet a full relint
of the same head runs in the background (`recheck` in cli/fst/lint-plane.ts). If it differs, the
panel gets the full rows (new lintGen), the reuse store is dropped, and the mismatch is logged
(`✖✖ LINT REUSE MISMATCH … in <rules>`) and counted in `/status` → `lintCheck`. A nonzero
`mismatches` means a declaration is wrong. The `⏱ lint` line shows what was kept.

Measured on that episode, per edit (energy + rules, rows byte-identical to a full relint at every
step of a 14-edit chain):

| edit | before | after |
|---|---|---|
| comp trim / cut / clip removal / comp silence trim | 8.8 s | ~1.3 s |
| undo back to a head linted in the last four relints (either kind) | 8.8 s | ~0.75 s |
| track redact / redact batch / spread | 8.8 s | ~4.1 s (no reuse: the sequences changed) |

Track edits gain only the exact speedups. Hashing the keys is ~100-150 ms per relint.

**The rules themselves (2026-12-22).** What a relint cannot keep should cost its own part of the
document. seq-stored-vs-rebuilt compares the words and makes a roll-up only for a sequence it is
about to report (it used to clone, resolve and rebuild the whole document); a clip's words are found by
index, not by walking the recording; and the editor hands the lint its head already resolved.

Tests: `test/lint-reuse-small.test.ts` (twenty-second documents), `test/lint-reuse.test.ts` (exact tier: a seeded edit run on the ui-edit fixture, reuse vs
full after every step; declarations; label/audio changes drop what was kept) and the `/status`
check in `test/fst-server-api.test.ts`.
