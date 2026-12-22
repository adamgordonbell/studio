# FST offline mode, and the test work that follows

Status: built (2026-12-04), except where noted below. The sections from "Why" on are the plan as written before the build, kept because the code and tests cite its steps; the table here says where each step landed.

| Step | Where |
| --- | --- |
| 1 backend seam | `cli/fst-backend.ts` (`FstBackend`, `DescriptBackend`); the server (`cli/fst/`) holds no JWT and makes no transport call of its own |
| 2 offline + state dir | `--offline <doc.json.gz>` → `LocalBackend`; `--state-dir`, or env `FST_STATE_DIR` (`lib/fst/state-dir.ts`); offline always gets a temp dir and never resumes |
| 3 reset | `POST /test/reset` (~1–4 s, depending on the machine's load); `POST /test/inject` |
| 4 rows tagged | `data-rule/key/tier/state/t/cat/dur` on problems rows; `row(page, {...})` in `fst-edit-ui.spec.ts` |
| 5 server-only tests | `test/fst-server-api.test.ts` and `test/fst-sequence-twins.test.ts`: vitest, over the server's own handler in the test's process (`test/fst-app.ts`). `test/fst-server-http.spec.ts` checks what only a port shows |
| 6 browser offline + parallel | `test/fst-offline-server.ts` (one server per worker, reset before each test); `playwright.config.ts`. Wall-clock playback tests are tagged `@timing` and run one after another in their own project |
| 7 prune | Seven server-effect browser tests became 3 lighter UI tests (row actions send their row's edit, Done-view ↩, History view) plus the 7 API tests |
| 8 live smoke | `test/fst-live-smoke.spec.ts`, `playwright.live.config.ts`, `just test-fst-live`; auto-resets a drifted fixture |
| 9 injection | `test/fst-offline-hooks.spec.ts`: failed save, lost race, foreign head, slow saves |

Run: `just test-fst` (offline) and `just test-fst-live` (Descript). Each worker takes a free port; `FST_TEST_BASE_PORT=<n>` pins them to n + worker.

## Why

The FST browser suite (`test/fst-edit-ui.spec.ts`, 32 tests; `fst-reality-audio.spec.ts`, 18) runs against one live Descript project. Every test edits it and undoes the edit. That costs us:

- **Drift.** A failed test leaves its edit standing, and the next run fails its precondition. We reset the project twice in one day.
- **Run-in-order.** The suite is serial because the tests share one document, so one failure stops every test after it. One run shows you one failure.
- **Network.** Every edit waits on a Descript commit, and a run needs a live Descript session.

Most of the suite doesn't need any of that, and much of it doesn't need a browser either. See "Which tests need what" below.

## Which tests need what

The question for each test: would it still catch its bug without a real mouse, keyboard, or the browser's audio?

**Needs a browser (23 of the 32 edit-UI tests).**
- Mouse and hit-testing (8): trim edge drag, source-view cut drag, restore drag, "not draggable away from a cut line", both marquee tests, hover cursor, wheel zoom, gutter drag.
- Keyboard and triage flow (8): audition slices 1–4, `x` / `f` / `m` triage, F8 continuity, ⌘Z re-arm.
- Playback in the browser (7): the reality playback, rate, latency, gap and immutable-pages tests. They count `/audio` requests and time playback.
- Keys tab (1).

**Doesn't need a browser (9).** These click a button and then check what the server did. The click proves little; the server check is the test. They become HTTP tests against the offline server, or are deleted where vitest already covers the case:
- redact row clears, filler row clears, redo;
- revert ×2, history ordering;
- `redo-branch API invariants`, which is already an API test running in a browser.

**Reality-audio (18).** These check that the browser's audio matches `/audio`. They need the browser's audio engine but never edit anything, so they move offline unchanged. The 6 "red" tests check the checker itself; they could be folded into 2–3, but they're cheap once offline.

**Browser tests check the gesture, not the engine.** Many browser tests also assert what the edit did to the document (comp shortens, `sourceEnd` moves, no text-drift). That's the edit engine, and vitest covers it on saved documents. A drag test asserts that the drag sent the right edit (e.g. "trim, track A, new end 41.20 s"), by reading the request. Then a browser failure is a UI bug, and an engine failure shows up in vitest.

**Live Descript (2–3).** One edit committed and undone, one reload, one audio check against a live head.

## What offline mode is

`fst-serve --offline <fixture.json.gz>` serves a saved document the way it serves a live project. Edits apply in memory exactly as they do today; the only part that changes is where the document comes from and where commits go.

The server is already split this way. `applyFstEdit` / `advanceHead` change the in-memory head, and `persistDoc` sends the delta to Descript later, on the persist chain. Offline mode swaps out the Descript side and leaves the rest alone.

### The backend seam

Every network touch in `cli/fst-serve.ts` goes through one interface:

| Today (live) | Call sites | Offline |
| --- | --- | --- |
| `createBackup` (load doc, headRef, serverIndex) | `loadProject` | read the fixture `.json.gz`; headRef `local-0`, serverIndex 0 |
| `editProjectInPlace` (commit a delta) | `persistDoc` | keep the doc as the backend base, bump serverIndex and headRef |
| head poll (foreign-head detection) | `pollHead` | head never moves unless a test asks it to (see failure injection) |
| `serverMergeWarnings` | `loadProject` | none |
| `downloadMediaAudio` (by asset guid) | `pcmForGuid`, 3 lazy fetchers | read `<guid>.audio` from the audio cache; fail with "run once online to warm the cache" if missing |
| `getDescriptJWT` / `ensureFreshJwt` | load, persist, poll | not called |
| `listProjects` (picker) | `/projects` | the one fixture |

So: `interface Backend { load; persist; headNow; mergeWarnings; fetchAudio; list }`, a `DescriptBackend` that holds today's calls unchanged, and a `LocalBackend` over a fixture file. Live behaviour doesn't change.

### State on disk

The server writes per-project state next to the code: `.fst-ignores/`, `.fst-resolved/` (resolve log and action log), `.fst-acks/`, `.fst-session/`. A test run writing there is half of today's drift; the fixture-state check in `beforeAll` (`standingRows`) exists because of it.

Offline mode takes `--state-dir <dir>` and keeps all four under it. Tests use a fresh temp dir per server. The `DEFAULT_*_DIR` constants become defaults for a dir the server passes in.

### Reset

Offline only: `POST /test/reset` reloads the fixture and empties the state dir, without restarting the server. Expected cost is about 1 s: the resolve is ~185 ms on the fixture, and the lint dominates. Each test calls it in `beforeEach`. That is what makes the tests independent.

### Audio

The fixture ships its own audio, `test/fixtures/ui-edit/audio/<guid>.flac`, tracked in DVC (`dvc pull`; 10 MB for both tracks). Each file is the source track at full length, 10,220 s at 48 kHz, so every offset in the fixture stays valid. It is the real audio, sample for sample, from 5600 to 5850 s, which covers the 5660–5788 s the fixture comps play, and silent everywhere else. That's why it is 3–7 MB of FLAC, not 981 MB of WAV. When a fixture ships audio, `LocalBackend` reads only that folder.

Offline runs with shipped audio need their own audio cache (`STUDIO_AUDIO_CACHE`; the test fixture uses `~/.cache/studio/descript/audio-offline`), because energy is cached by asset guid. Otherwise a mostly-silent track's energy would replace the real one's for any live project on the same asset. The first run on a machine decodes both tracks (~30–60 s); after that it's cached.

### Failure injection

`LocalBackend` can do what a live project can't do on demand:
- reject the next persist with a 409 ("lost the race"),
- delay a persist,
- move the head as if the Descript app had saved.

Today those paths (the race banner, the persist chain under a slow commit, foreign-head reload) are tested by hand or not at all. Offline mode makes them ordinary tests.

## Work, in order

1. **Backend seam.** Move the seven call types behind `Backend`, `DescriptBackend` first. No behaviour change; the live suite passes as before. *Medium, mostly mechanical in `fst-serve.ts`.*
2. **`LocalBackend` + `--offline` + `--state-dir`.** Load from the fixture file, in-memory persist, audio from cache, state under the dir. *Medium.*
3. **`/test/reset`.** Offline only, refused otherwise. *Small.*
4. **Rows tagged for tests.** Each problems row carries `data-rule`, `data-key` (the finding identity, `probKey`) and `data-t`. Add a test helper `row(page, { rule, t })`. This replaces "the first row", which caused an audition test failure. *Small; worth doing first, and it doesn't depend on 1–3.*
5. **Move the 9 server-only tests out of the browser.** HTTP tests against an offline server, in vitest. Delete any vitest already covers; confirm the coverage first. *Small.*
6. **Move the browser tests to offline.** The 23 edit-UI tests and the 18 reality-audio tests. A Playwright project per mode. The offline project runs `beforeEach → /test/reset`, drops `describe.serial`, and drops the drift gate and `drainEdits`. Retarget tests from row position to `row()`. Replace engine assertions (comp length, `sourceEnd`, text-drift) with a check on the edit request the gesture sent. *Medium.*
7. **Parallel workers.** One offline server per worker on its own port and state dir, as a worker-scoped Playwright fixture. Only after 6 is green serially. *Small–medium.*
8. **Keep a live smoke set.** 2–3 tests stay on the live project: one edit committed to Descript and undone, one reload, and the reality-audio parity check against a live head. They keep the drift gate, plus an automatic `reset-fixture` when the gate fails instead of stopping. They run on demand (`just test-fst-live`), not on every change. *Small.*
9. **Failure-injection tests.** 409 lost race → banner and dropped edit; slow persist → edits queue and apply in order; foreign head → reload prompt. *Small each, after 2.*

## Fix alongside (independent of the above)

Outcome: the four browser tests that failed against the live project pass offline.
- **`m` silences:** the test was out of date; it now reads the armed span from the core.
- **Trim text-drift and RESTORES:** both pass on a fresh fixture every time, so the live failures came from drift, not from a trim bug.
- **Audition slice 2:** passes now that tests don't depend on order.
- **The three playback tests that broke offline:** they had relied on a resolved row the live fixture happened to hold. They now pick by `row()`.
- **Vitest:** the default timeout is 30 s, and the four whole-document fuzz and benchmark files are a separate `heavy` group (`npm run test:heavy`, one file at a time, ~5 min; all four pass, 2026-12-04). Run it after touching the edit engine. `npm test` now takes ~1.5 min. A second group, `exact` (`npm run test:exact`, in parallel), holds the undo and share-path exactness proofs on whole episodes: ~75% of the default run's time until they moved out of it on 2026-12-21. Run it with `heavy`. Two failures were already there before this work: the tight-seam three-track cases in `crosstalk-tight-seam-sequences.test.ts`.

## What we end up with

| Suite | Runs against | When |
| --- | --- | --- |
| vitest (~1,700) | saved documents | every change (~3 min; less once heavy tests are grouped) |
| HTTP, offline (~9) | offline server, no browser | every change, seconds |
| browser, offline (~23 edit-UI + 18 audio) | fixture file, fresh per test, parallel | every FST change, ~1 min |
| browser, live smoke (2–3) | the live fixture project | on demand, and before trusting a Descript-side change |

## Open questions

- **Reset speed.** If `/test/reset` is much slower than ~1 s, because the lint is the cost, we could cache the post-reset lint for the pristine fixture.
- **Reality-audio spec.** It is read-only already, so it moves to offline as-is, except the parity checks that compare against `/audio` from a live head. Decide per test.
- **The full-length fixture vs a short one.** A short fixture makes every step faster and enables CI, but the tests assert on this fixture's specific findings (2 bleeds, 3 free fillers). Moving means re-deriving those counts. Defer until 6 lands.
