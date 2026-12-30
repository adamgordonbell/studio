# Lints: what is settled and what is open

A lint rule finds one kind of problem in a project. The rules feed `descript lint`, the Problems panel in FST, `fix-run`'s before-and-after counts, and the save gate. Each rule is one file in `lib/lint/rules/`, and its header says what it finds and why.

Related: how urgent a row is and how the panel is filtered, [fst-triage-design.md](fst-triage-design.md); running fixes with their undo, [fix-runs.md](fix-runs.md); where a finding is, [places-and-addresses.md](places-and-addresses.md); what a rerun after an edit keeps, [edit-latency.md](edit-latency.md).

## Settled

**A rule is one model** (`defineRule`, `lib/lint/types.ts`). It declares:

- the **layers** it reads (`needs`, `wants`; the list is in `lib/lint/inputs.ts`): the document, the resolved project, each track's sound, the labels, the draft. Its `check` gets those and no others. When there is none of a layer the rule needs (no track audio, no label file, no recorded draft or transcript) the rule is reported as **not run**; when some tracks, compositions or sequences have it and others do not, as **partly run**, with the ones it did not look at. That is a line of its own in `lint`, `check`, `descript problems`, the panel's `⊘ n not run` badge and the server log, never a finding and never "Clean". `fix-run` checks with the rules that read the document alone, and names the rest under its table;
- its **payload**, typed by the rule's name (`lib/lint/payloads.ts`);
- what part of the document it reads (`docReads`), so that the editor can keep its findings after an edit elsewhere. `test/lint-reuse.test.ts` holds each declaration to a full run.

A rule only finds. Its header says whether what it finds is a defect or a suspicion, which someone has to listen to first; no suspicion has a repair.

**A finding's time carries its clock** (`lib/lint/finding-time.ts`, `finding-span.ts`), and two findings are placed by where they are in the recordings, not on the timeline.

**The save gate is a few of the rules** (`saveGateRules`, `saveGateNoNewRules` in `lib/lint/index.ts`), then the app's own document check; `lib/save-gate.ts` asks them, for the command line and the editor alike. A project that already has a problem can still be saved, but not with a new one; only a doubled id of a clip, scene, recording or card layer (`REFUSED_EVEN_WHEN_OLD`, `rules/doc-duplicate-id.ts`) or a broken structure refuses even when old, because an edit names its clip by id. An effect id used twice never does: the app accepts it. Damage that stops every save is said when the project is opened: the editor's notice has a Repair button, a refused save prints `descript lint <project> --fix --save-gate`, and `descript check` lists it ("saves go through"). Both run every repair the gate's rules have over the whole project as one save (`lib/mend.ts`), and leave what has none, with what to do by hand. Damage that an edit itself makes is mended with the edit where the rule's repair clears it. A sequence's wrong `alignmentSource` is one of the no-new kind: the app does not check it, and crashes on it.

**A finding says what it is about, by id** (`Subject`, `lib/lint/subject.ts`): the document, a sequence, a track, a composition, a clip of one of these, a recording, or an id that several things share. (A transcript and a pinned layer are subjects too.) From the subject follow:

- its **scope**: which composition's list it is shown in. What is in no composition is shown with every one, and so is any error, because Descript refuses the whole document for it;
- its **sequence**, where the subject settles it. In a project with several, the time names it: `seq 95:17 in "narration"`;
- its **identity** when it has no span (`aboutOf`): the rule, the subject, which of the rule's findings there it is, and its time on the sequence. The message is not part of it.

**A repair stands apart from its rule** (`REPAIRS`, `lib/lint/repairs.ts`), and `lint --fix` runs it. Ten rules have one, of three kinds:

| Kind | Rules | |
|---|---|---|
| edits | seven | run by every `lint --fix` |
| edits, opt-in | `track-speaker-change-break` | run only when named with `--rule` |
| `"on-load"` | `alignment-word-overlong`, `anchor-location-fractional` | reading the document puts it right (`lib/load-heals.ts`) |

A rule that is not in the table finds what a person has to judge, or what nothing here can mend. A rule that is in it can still have findings its repair does not cover: `fixable` is said of each finding.

**A load heal is not a fix.** It makes no edit and no History row, and there is no undo. Any later save keeps it.

**The repair law** (`test/lint-repair-law.test.ts`). After a repair:

- no fixable finding of that rule remains;
- nothing has changed but what the finding is about, and what is derived from it (a track's text reaches its sequence and the compositions that play it);
- a second run does nothing;
- where the fix table says the whole repair is recorded, undo gives the document back.

All ten pass on small documents made to break each rule. A rule with a repair and no case there fails the test. The document-only repairs of a plain `--fix` are also run together, on damaged stretches of an episode.

**Every fix says what is known about undoing it** (`lib/fst/fix-ops.ts`), and a test holds that table to the code.

**What an edit did to the findings is one question** (`delta`, `lib/fst/delta.ts`): which are gone, which are still there, which it made. History, the receipt of a command, the panel's cursor and the tests all ask it there. Two findings are the same (`sameKnown`) when they are of one rule, in one composition, and

- with a span: at one place on the recordings, of one speaker, at the same edge of the clip (`sameFinding`, `lib/fst/finding-id.ts`, which dismissals, the resolved log and questions use as well);
- without one: about the same thing (`aboutOf`).

Two callers ask something else. The save gate wants an exact id and counts doubles (`lib/no-new.ts`): a tolerance there would let a new error through. `fix-run` compares numbers of findings, not findings: its fixes replace clips, so an old error can come back under a new clip's id.

**What a resolution owes.** A resolution is a row's offer (`lib/fst/row-offer.ts`) or a rule's repair (`lib/lint/repairs.ts`). It clears the finding it was made for, and it may leave behind only what `MAY_MAKE` (`lib/fst/may-make.ts`) names for its kind: closing a seam leaves one clip in two pieces, a spread leaves a longer pause. A new kind of offer or a new repair does not compile without a row there. `test/resolution-law.test.ts` makes one offer of each kind and lints again; `resolution-law-sweep` and `resolution-law-episodes` (the exactness tier) make many, on episodes; `lint-repair-law.test.ts` holds the repairs to it. So a rule offers an edge move only to a spot where it would raise nothing.

**A stretch of time with no words is one row** (`lib/lint/pauses.ts`). Where most of it is silent it is the pause's (`tau-silence`), and the row says how long there are no words; where most of it has sound it is a gap (`tau-suspect-gap`), on the piece with the sound. The two never overlap. In the panel they are one kind, "silence", and `problems --rule silence` lists both (`--rule gap` the second alone); the trims take only the first. Neither is judged without audio. `alignment-suspect-gap` is a third thing: the sequence's own text lacks words that a track still plays.

**A cut is one row, with every reason it is on the list** (`lib/fst/cut-rows.ts`). `tau-cut-sound` (the edge is on a sound), `tau-suspect-seam` (one speaker loud on both sides, no breath, edges possibly clean), `tau-run-on` (one speaker ends a sentence and goes straight on, under 0.2 s of pause left) and `tau-tight-seam` (two speakers' phrases touch in the sequence, and the cut catches the other's) are four tests and stay four rules; `/lint` still answers with a row per finding. The panel and `problems` join the findings at one instant: a tag per reason, each finding's own offers, one dismissal for the row. An offer is held to clear the finding that makes it, not the others at the cut. Where two findings point at different moves, both are offered and nothing picks: no key, and `problems fix` leaves the row. Closing the seam of such a cut can bring a removed word back: the offer names it (`seamWords`), and `problems fix` then leaves the close to a reader.

**Loud and quiet go with the track's own voice** (`loudDb`, `quietDb` in `lib/energy-db.ts`). They were fixed levels, and then the same cuts gave 4 `tau-cut-sound` rows on quiet audio and 55 on the same audio 15 dB louder. A track whose voice is within 1 dB of normal (−16.5 dBFS) has the levels as they were set: −40 and −45. The build, the notch gate and the report on a pause read the same two, so an edge the build calls quiet is quiet to the lints.

**The room behind the voices has two rules** (`lib/audio/room.ts`, on what the composition plays). `tau-room-hole`: the room stops, 25 dB or more under the usual quiet of the 20 s around it, for 0.15 s or more, hard on both sides. `tau-room-noise`: a steady background 10 dB or more over it, for 0.35 s or more. Levels are under the local voice. Silence is no fault by itself, so a show gated all through has no holes. A hole that is a pause we put in says so and is info, because `export-wav` fills it; how that is worded and ranked is in one place, `lib/lint/added-gap.ts`.

**The music has three rules.** `comp-music-repeats` (check): a bed plays the same bar more than 3 times running, or has fewer than 5 different bars in some 16; how bars are compared and where the limits come from is in `lib/fst/music-variety.ts` and [music-beds.md](music-beds.md). It reads the recordings the music plays, worked out once for each file and kept on disk. `comp-music-gap` (info): more than 90 s without music between two beds, which is often meant. `comp-music-level` (check): a bed is too loud or too quiet beside the voice, alone or under the talk; jumps by more than 4.5 dB from one piece to the next with no change in the volume line; or goes over full scale together with the voice. It mixes speech and music around each bed as an export would, so it does not matter whether a score, a command or a drag set the level. The limits are one table, `lib/fst/music-limits.ts`; a composition `export-wav` cannot mix (effects, a sped clip) is listed as not looked at. None has a fix.

**A composition linted by name, with every rule, ends with how it sounds beside good shows** (`lib/scorecard.ts`): fillers for each speaker, long and typical pauses, holes and noise a minute, the level of the room, each `▼ under`, `● in` or `▲ over` its range. These are figures, not findings: they name no place, and they do not change the exit code. Over is not a fault; the shows are far apart, so each one's middle is printed too. The ranges of other shows are in `sound-reference.json`, with how they were made. A speaker's fillers are held against their own past episodes (`descript filler-baseline`), which stay on your machine.

## Tried, and does not hold

**The gap before a reply, from the level.** Beside a speech detector it was right on one episode and far off on another whose room is louder, so the figures leave it out.

**A fix level for each rule**, from "just do it" to "ask". The rows of one rule can need different things: one cut through a sound has a single edge move, the next a choice between two speakers. Nor does a single possible edit make a row automatic: whether to make it can still be a matter of listening. Tier (how urgent), `fixable` (whether a repair covers it) and the fix table (what is known of its undo, and whether it may run alone) answer different questions and stay apart.

**A dismissal as one of the resolutions.** Dismissing records a judgement and leaves the document as it is. The finding is still found, and is shown as ignored. A repair changes the document, and whether it worked is asked of the lint again.

## Open

**Which repairs could run without a person.** `fix-run` runs two by itself, `remove-fillers` and composition `silence`, and neither is a lint repair. A fix can join them when its undo is proven exact, the repair law holds for it, and what it does has been heard and accepted on real episodes. For the nearest candidates, what is missing:

| Fix | What would have to hold |
|---|---|
| the silence trim, as the repair of `tau-silence` | one named expectation of how long a pause should be, and the second-run law shown on real audio |
| absorbing a sliver (`resolve-slivers`) | its undo proven |
| `track-speaker-change-break` | nothing more to prove: only a decision to drop the opt-in |
| spreading a tight seam (`spread-tight-seam`) | its undo proven, and someone's agreement: it changes what is heard |

The track silences (`remove-continuers`, `redact-bleeds`) have the exact undo and lack the listening.

**Undo is shown for two of the ten repairs.** The law test takes back `track-speaker-change-break` and `tau-contiguous-split`. The fix table calls only the first `proven`; the second is still `unproven` there. `tau-text-drift` records its clip changes but not its text, so its undo cannot be whole. The other seven record nothing. For most of those nobody would want the old value back (a doubled id, unsorted components), but `seq-stored-vs-rebuilt` replaces stored words, and an earlier fix cannot be undone exactly after it.

**A struck or sped-up clip on a track.** Nobody has seen what the app does with either on a track: it strikes and speeds up the clips of a composition, and no document we have holds one on a track. Our two answers disagree. The track clock gives a struck clip its length and divides by speed (`STRUCK_ON`, `lib/coordinate-clock.ts`); the port of the app's roll-up does neither (`rollupInputs`, `lib/resolve-formatted-words.ts`). So everything after such a clip may be placed wrong on the sequence. No rule reports one: look here when words on one track are off from some clip on.

**One text key and one id round where the definition does not.** `probKey` (the panel's hidden rows) and `rowId` (`cli/problems.ts`, the short id typed on the command line) are `sameKnown` with the place rounded, for callers that need a string; `rowId` does not use the subject yet. A row with no span still cannot be dismissed: a dismissal is stored by its span.
