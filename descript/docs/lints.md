# Lints: what is settled and what is open

A lint rule finds one kind of problem in a project. The rules feed `descript lint`, the Problems panel in FST, `fix-run`'s before-and-after counts, and the save gate. Each rule is one file in `lib/lint/rules/`, and its header says what it finds and why.

Related: how urgent a row is and how the panel is filtered, [fst-triage-design.md](fst-triage-design.md); running fixes with their undo, [fix-runs.md](fix-runs.md); where a finding is, [places-and-addresses.md](places-and-addresses.md); what a rerun after an edit keeps, [edit-latency.md](edit-latency.md).

## Settled

**A rule is one model** (`defineRule`, `lib/lint/types.ts`). It declares:

- the **layers** it reads (`needs`, `wants`; the list is in `lib/lint/inputs.ts`): the document, the resolved project, each track's sound, the labels, the draft. Its `check` gets those and no others. When a run cannot supply a layer the rule needs, the rule is reported as skipped, not as clean;
- its **payload**, typed by the rule's name (`lib/lint/payloads.ts`);
- its **class**: an *assertion* is certainly a defect; a *suspicion* says "listen first" and is never fixed by `--fix`;
- what part of the document it reads (`docReads`), so that the editor can keep its findings after an edit elsewhere. `test/lint-reuse.test.ts` holds each declaration to a full run.

**A finding's time carries its clock** (`lib/lint/finding-time.ts`, `finding-span.ts`), and two findings are placed by where they are in the recordings, not on the timeline.

**The save gate is a few of the rules** (`saveGateRules`, `saveGateNoNewRules` in `lib/lint/index.ts`), then the app's own document check. A project that already has a problem can still be saved, but not with a new one; only a doubled id or a broken structure refuses even when old, because an edit names its clip by id.

**Every fix says what is known about undoing it** (`lib/fst/fix-ops.ts`), and a test holds that table to the code.

> **To be written: findings and repairs.** What a finding is about (its subject), where a repair lives apart from its rule, and the law a repair is held to are being changed. This section will state them when that work is in.

## Open

**Which repairs could run without a person.** Today two do, `remove-fillers` and composition `silence`, and neither is a lint fix. A repair could join them when all of these hold: its undo is proven exact; repeating the check after it finds none of what it repaired; nothing outside what it repaired has changed; and what it does while applied has been heard and accepted on real episodes. The track silences (`remove-continuers`, `silence-fillers`, `redact-bleeds`) have the exact undo and lack the last. No rule marked as a suspicion can qualify by being tested: the question there is whether the edit is wanted.

**Undo is unproven for most repairs.** In `lib/fst/fix-ops.ts` a row is `proven`, `unproven` or `none`. Of the lint fixes only `track-speaker-change-break` is proven. Most of the rest record nothing at all: some repair a value nobody would want back (a doubled id, unsorted components), but `seq-stored-vs-rebuilt` replaces stored words, and an earlier fix cannot be undone exactly after it.

**Several notions of "the same finding" remain**, each for a caller:

| Notion | Rests on | Used for |
|---|---|---|
| `sameFinding` (`lib/fst/finding-id.ts`) | rule, speaker, place with a tolerance | ignores, the resolved log, questions |
| `probKey` (`lib/fst/row-list.ts`) | rule, speaker, rounded place | the panel's rows |
| `rowKey` (`lib/lint/finding-time.ts`) | rule, time label, **the sentence** | a row with no span |
| the short id in `descript problems` | a hash of rule and rounded place | what is typed on the command line |
| `gateId` (`lib/lint/index.ts`), and the app check's keys | rule and the object's id | "no new problems" at save |

The first two and the short id are one idea with different rounding. `rowKey` is the weak one: a reworded message makes another finding, and a row with no span cannot be ignored.

**Whether "fix levels" are a real concept.** The panel sorts by tier (fix, check, info), a rule has a class, a finding says whether it is fixable, and the fix table says what is known about its undo and whether it may run by itself. These answer different questions: how audible, how certain, whether there is an edit, how safe it is. One scale from "just do it" to "ask" has not been shown to replace them.
