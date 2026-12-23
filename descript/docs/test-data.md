# Test Data Inventory

Backups and fixtures available for testing Descript operations.

---

## Fixtures

All fixtures live in `test/fixtures/<name>/`; [test/fixtures/README.md](../test/fixtures/README.md)
is the full inventory (what reads each one, which parts are DVC-tracked, how tests skip without
them). They come from published podcast episodes. Backups and golden files are tracked in git.
Media sources are gitignored — download with `pull-sources`.

```
test/fixtures/
  120/
    120-sequence.debackup  # 2-speaker podcast, 5 min (plus -blank, -simple, -sequence-small, -full)
    golden-rc.json         # remove-continuers expected output
  112/
    112.debackup           # 2-speaker interview + narration, 90 min
    draft4.md              # build-composition draft
  116/
    116.debackup           # 2-speaker interview + narration
    draft4.md              # build-composition draft
```

### Downloading sources

```bash
# Audio (default) — downloads transcribable m4a for each track into <fixture>/sources/
just descript pull-sources test/fixtures/112/112.debackup
just descript pull-sources test/fixtures/116/116.debackup

# Video — downloads original mp4; use --filter to pick one track
just descript pull-sources <backup> --video --filter <track name>
```

Needs Descript auth and access to the project the backup was taken from, so it only works for
backups of your own projects. Cached in `$STUDIO_DESCRIPT_CACHE` (default `~/.cache/studio/descript/`).

---

## Fixture details

### 120 — short, 2-speaker podcast

| | |
|---|---|
| **Speakers** | 2 (host + guest), ~5 min each |
| **Alignment** | 849 words combined |
| **Compositions** | 1 (1 tau — run `createCompositionFromSequence` first) |
| **Golden** | remove-continuers (text before/after, continuer list, tau count) |
| **Draft** | none |

**Good for**: trim-silence, speed-silence, remove-continuers, applyEdits unit tests. Short = fast iteration.

---

### 112 — long, multi-speaker interview + narration

| | |
|---|---|
| **Speakers** | 2 interview (host + guest) + narration |
| **Duration** | ~90 min interview, ~20 min narration |
| **Alignment** | 39,360 words combined interview, 6,629 narration |
| **Compositions** | 7: clean (2073 taus), draft2 (750 — multi-sequence!), draft1 (676), clean2 (927), + 3 more |
| **Draft** | `draft4.md` (build-composition) |

**Good for**: text operations on rich, multi-speaker compositions, and multi-sequence testing (draft2 references interview + narration + overdubs). The most complex project.

---

### 116 — multi-speaker interview + narration

| | |
|---|---|
| **Speakers** | 2 interview (guest + host) + narration |
| **Duration** | ~2 hrs interview, ~30 min narration |
| **Alignment** | 26,415 words combined |
| **Compositions** | 9: edit (380 taus), draft1 (314), narration edit (111), + 6 more |
| **Draft** | `draft4.md` (build-composition) |
| **Golden** | `test/build-composition/golden-116.json` (123 quotes); `alignment-116.json` backs the cascade and verbatim suites |

**Good for**: build-composition eval, text operations on edited compositions, and multi-sequence testing: draft1 plays the interview and both narration sequences.

---

## Test matrix

| Operation | Primary | Secondary | Has draft? | Notes |
|-----------|---------|-----------|------------|-------|
| applyEdits unit tests | 120 | 112 | — | 120 for basic, 112 for multi-sequence |
| trim-silence | 120 | 112 | — | need audio files |
| speed-silence | 120 | 112 | — | need audio files |
| remove-continuers | 120 | — | — | has golden + audio |
| build-composition | 116 | — | `draft4.md` | golden + alignment |
| apply-effects | any | — | — | trivial |
| multi-sequence | 112 (draft2) | 116 (draft1) | `draft4.md` | the normal shape of a narrated episode. 112 cites the narration's sequence, 116 the narrator's recordings directly. Small: `narrated()` in `test/edit-table-fixtures.ts` |

---

## Live testing

For operations that commit to Descript, clone the project first:

```bash
just descript clone <project-id>    # creates a copy, returns new project ID
```

Use the clone for destructive testing. The original stays untouched.

## Adding new test fixtures

1. Back up the live project: `just descript backup <project-id>`
2. Move backup to `test/fixtures/<name>/<name>.debackup`
3. Download audio: `just descript pull-sources test/fixtures/<name>/<name>.debackup`
4. Copy draft file if one exists
5. Add golden data if needed (expected operation outputs as JSON)
6. Only use material that is already published and yours to share, and add a row to `test/fixtures/README.md`
