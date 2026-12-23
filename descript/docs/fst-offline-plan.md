# FST offline: the editor without Descript

`fst-serve --offline <doc.json.gz>` serves a saved document as if it were a live project. Edits apply in memory the same way; what changes is where the document comes from and where commits go. The browser suites run on it, so they need no Descript session, no test depends on another, and they run in parallel.

```bash
just test-fst         # the browser suites, offline
just test-fst-live    # the few checks that must reach Descript; needs DESCRIPT_FIXTURE_PROJECT
```

## The backend

Everything the server asks of Descript goes through `FstBackend` (`cli/fst-backend.ts`): load, save a delta, read the live head, merge warnings, a track's audio, the project list. `DescriptBackend` makes the live calls. `LocalBackend` reads the fixture and keeps commits in memory. Nothing else in `cli/fst/` knows which one it has, so a test of the editor is a test of the real server.

## State on disk

The server keeps state per project beside the code: ignores, the action log, merge acknowledgements, the last session, marks (`lib/fst/state-dir.ts`). `--state-dir <dir>`, or `FST_STATE_DIR`, puts all of it under one directory. Offline always uses a temporary one, and never reads or writes the real state.

## Hooks for tests

They exist only with `--offline`; a live server answers 404 (`cli/fst/test-routes.ts`).

| Route | Does |
|---|---|
| `POST /test/reset` | the fixture as saved, with no state. Every browser test begins with it |
| `POST /test/inject` | what a live project does not do on demand: a failed save, a lost race, a slow save, a head moved by someone else (`Injection` in `cli/fst-backend.ts`) |
| `POST /test/questions` | puts a question set in place |

## Audio

The fixture (`test/fixtures/ui-edit/`) ships its own audio, in DVC (`dvc pull`). Each file is as long as the recording, so every offset holds, but silent outside the stretch the fixture's compositions play. When a fixture ships audio, only that is read.

It needs an audio cache of its own, because energy is cached by asset id: a nearly silent track must not take the place of the real one's energy. The test server sets `STUDIO_AUDIO_CACHE` to `~/.cache/studio/descript/audio-offline`. The first run on a machine decodes the tracks (up to a minute).

## Which kind of test

- **What an edit does to the document**: vitest on a saved document.
- **What a route answers**: vitest over the server's own handler, in the test's process (`test/fst-app.ts`). `test/fst-server-http.spec.ts` checks what only a port shows.
- **A gesture, the keyboard, sound in the browser**: Playwright. Check that the gesture sent the right edit, not what the edit then did. Then a red browser test is a fault in the page.
- **Find a row by what it is, not where it is**: `row(page, { rule, t })` reads the `data-*` attributes on each row.

`playwright.config.ts` starts one server per worker (`test/fst-offline-server.ts`). Tests tagged `@timing` measure playback against the wall clock and run one after another.
