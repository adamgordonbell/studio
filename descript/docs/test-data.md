# Test projects: which one for what

What every fixture is, which parts are in DVC and how tests skip without them: [test/fixtures/README.md](../test/fixtures/README.md). This page helps you choose one, and says how to test against Descript itself.

| To test | Use | Because |
|---|---|---|
| an edit, quickly | `120` (`120-sequence.debackup`, and smaller ones beside it) | two speakers, five minutes, 849 words |
| an edit to a cut composition, undo, the editor | `ui-edit` | a full episode with a draft, its labels and trimmed audio |
| `remove-continuers` | `120` | has the expected output (`golden-rc.json`) |
| `build` | `116` | a draft, 123 known quotes (`test/build-composition/golden-116.json`) and their alignment |
| text on a long, much-edited project | `112` | 90 minutes of interview, 39,360 words, seven compositions |
| an episode with its narration as a second sequence, retakes and all | `125` | small enough to build, edit and check in a second |
| a composition that plays several sequences | `112` (draft2), `116` (draft1) | the usual shape of a narrated episode. 112 cites the narration's sequence; 116 also plays the narrator's recordings directly |
| the same, small | `narrated()` in `test/edit-table-fixtures.ts` | built in memory |
| a rule or an edit in one small case | a document built in the test | no file needed |

A project straight from a recording has a composition of one clip. `120-sequence` is like that, so the cut lints skip it (`lib/cut-comp.ts`).

## Audio for a backup

```bash
just descript pull-sources test/fixtures/112/112.debackup                            # one m4a per track, into <fixture>/sources/
just descript pull-sources <backup> --video --filter <track name>                    # the original video of one track
```

It needs Descript auth and the project the backup came from, so it works only for backups of your own projects. Media is gitignored.

## Against Descript itself

Clone first, and use the clone:

```bash
just descript clone <project-id>
```

## Adding one

1. `just descript backup <project-id>`, and move the file to `test/fixtures/<name>/<name>.debackup`.
2. Copy the draft beside it, if a test needs one, and add the expected output as JSON.
3. Add a row to `test/fixtures/README.md`. Use only material that is published and yours to share.
