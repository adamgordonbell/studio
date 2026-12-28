# Descript toolkit

Programmatic editing of Descript projects via their CRDT API, plus a browser editor for reviewing cuts: FST, the folded source timeline (`just descript fst`). All edits are live — changes appear in Descript immediately.

Part of [Studio](../README.md), and the one tool in it that works without the rest.

## Use Cases

- **Build compositions from markdown drafts** — write a podcast script in markdown, match it to recorded audio, and generate a Descript timeline automatically
- Remove listener continuers (backchannels, grunts, laughs) from sequence tracks
- Write an externally cleaned transcript back onto the recording (`replace-sequence-transcript`)
- Apply audio effects (compressor, limiter) to sequence scenes — legacy; when the dynamics chain is already baked into the uploaded masters (e.g. by `auphonic-enhance`), skip this
- Trim or speed up silence in compositions

## How It Works

```
auth → fetch document → resolve → apply operations → CRDT commit → live in Descript
```

Operations return `Edit[]` data. `applyEdits()` applies them as a pure function. `ProjectStore` handles load/save via CRDT commits. See [docs/](docs/README.md) for architecture details.

## Setup

```bash
just setup                   # or: cd descript && npm install
```

`just setup` also installs Motion Script, the video tool at the repo root. `cd descript && npm install` is enough for the toolkit alone; `sync-motion` is the one command that needs the rest.

**macOS only, with the Descript desktop app installed and signed in.** There is no login step of
its own: the tools reuse the desktop app's session. They read the app's cookie store
(`~/Library/Application Support/Descript/…/Cookies`) and decrypt the session cookie with the
`Descript Safe Storage` key from the macOS keychain (macOS may ask you to allow that). The
session token lasts about five minutes; keep the app open so it stays fresh. Linux and Windows are
not supported, because the cookie location and its encryption differ there. Details:
[Auth: Extracting JWT from Descript](#auth-extracting-jwt-from-descript).

**Your Descript drive** is found at runtime (`GET /users/me/drives`). An account with more than one
drive must pick: set `DESCRIPT_DRIVE_ID` (the error lists the ids and names).

**API keys** are needed only by some commands. They are read from, in order: the process
environment, then `$STUDIO_ENV_FILE` (default `~/.config/studio/.env`), then `.env` in the
directory you run the command from. The files are plain `KEY=VALUE` lines; the repo's
`.env.example` lists every key.

| Key | Used by |
|-----|---------|
| `OPENAI_API_KEY` | `build` without `--speakers` (finds which recording each speaker is, by embeddings), and `build --llm-match` |
| `ANTHROPIC_API_KEY` | `build --llm-match` (draft lines that paraphrase the tape), the LLM evals |
| `GROQ_API_KEY` | The tiler evals (`python/groq_transcribe.py`) |
| `DESCRIPT_API_TOKEN` | `export` (Descript's official API; create one in Settings → API tokens) |

**Optional settings** (environment variables):

| Variable | Default | What it sets |
|----------|---------|--------------|
| `DESCRIPT_DRIVE_ID` | discovered | The drive new projects are created in and listed from |
| `STUDIO_DESCRIPT_CACHE` | `~/.cache/studio/descript` | Downloaded video cache |
| `STUDIO_AUDIO_CACHE` | `<descript cache>/audio` | Downloaded and decoded audio cache |
| `FST_PORT` | `8772` | Port for `descript fst` (`--port` wins) |
| `FST_HOST` | `127.0.0.1` | Address `descript fst` binds |
| `FST_CHAIN_DIR` | none | Directory of `<episode>/data.toml` manifests for the `/chain/<episode>` view |
| `DESCRIPT_MUSIC_KIT` | none | Default `kit.json` for `beds --score` when `--kit` is not given and none sits beside the score |
| `DESCRIPT_FIXTURE_PROJECT` | none | Your copy of the UI-edit fixture project, for `just test-fst-live` and `reset-fixture` |

`label`, and the commands that label first, run their Python through [uv](https://docs.astral.sh/uv/), which makes the environment at `python/.venv` from `python/pyproject.toml` on first use (it downloads torch once). Without uv, an environment made there by hand is used. `tile` uses that environment directly, so it needs one of the two to have made it.

## Commands

All commands go through the `just descript` CLI. `just descript help` prints the full grouped index (generated from `cli/commands.ts`, the single source of truth) and `just descript help <cmd>` the detail for one. The ones you reach for first:

```bash
just descript info <project>                                  # media, tracks, compositions
just descript build <project> --draft <path> [--scene <cam>]  # composition from a markdown draft
just descript edit silence <project> <composition>            # trim/speed silence (one of several live ops)
just descript seams <project> [--comp <name>]                 # read-only seam list for the video engine
just descript chapters <project> --comp <name> [--mp3 f.mp3]  # heading markers → chapters JSON, page TOC or ID3 chapters
just descript clone <project>                                 # work on a copy
just descript backup <project>                                # offline .debackup snapshot
just descript list                                            # recent projects
```

`<project>` accepts a full id or URL, or — 6+ characters — an id prefix or a name fragment (ambiguity lists the candidates). A command that edits either takes `--dry-run`, or is a dry run until you add `--apply`; `help <cmd>` says which.

### build-composition

**Markdown → Descript composition.** Parses a markdown draft, finds each quoted passage and narration line in the recorded audio by its words, and builds a Descript timeline.

**Draft format** — markdown with `> Speaker: text` quotes for interview segments, plain paragraphs for narration, `# headings` for chapter markers:

```markdown
# Introduction

Welcome to the show. Today we're talking about compilers.

> Guest: I started working on this back in 2012.

> Host: What got you interested?

> Guest: ... honestly it was curiosity more than anything.

# The Deep Dive

The compiler landscape has changed dramatically.
```

- `> Speaker: text` → matched to the speaker's recording track
- `> text` with no label → an error: the build's draft check stops and names the line. Every quote line needs its `Speaker:` (a published transcript's `**Speaker:**` and blockquotes are a different format; see [`episode-format/`](../episode-format/))
- Plain paragraphs → matched to the narrator's recording: the sequence `data.toml` marks `unlabelled`, or `--speakers narrator:<name>`
- `# Heading` → chapter markers
- `> Speaker: ... text` → leading `...` stripped before matching (marks a mid-turn cut)
- `~~text~~` inside a line cuts those words (a trim); whole struck lines are not part of the format. What is kept on each side of a cut is matched on its own, like the pieces of a ` ... ` join; a line with nothing left is not built
- `~~# Heading~~` → an error, like an unlabelled quote: delete the line

The format's grammar and fixtures are in [`episode-format/`](../episode-format/); `test/episode-format-conformance.test.ts` holds this parser to them.

**How matching works:**

1. **Speaker mapping** — `--speakers` says which recording each draft speaker is; without it, embedding similarity on sample text decides
2. **Matching** — each line, quote or narration, is looked for word by word in that speaker's recorded audio, near the line before it first. A line said in several places goes to the one nearest the lines around it; with none near, it goes to one of them and the build says so. A line that isn't found becomes text with no audio and is listed with the reason at the end of the build
3. **Paraphrases (`--llm-match`)** — off by default: an embedding search and an LLM look for lines the draft reworded. Costs an API call per line, cached

### Running fst-serve as a background service

`just descript fst <project> --allow-write` runs the cutting UI in the foreground, under
`tsx watch`. To keep it up all the time, run plain `tsx` under a supervisor that restarts it when
it exits. The server watches `cli/` and `lib/` itself: when the code changes it shows a banner,
then exits at a quiet moment (never during a write) so the supervisor can start it on the new code.
Give it no project: it then comes back to the one open last. A project given is opened on every start.
`curl -X POST http://127.0.0.1:8772/restart` does the same on request, and `GET /status` reports
`stale`, `pid` and `inflightWrites`.

It binds `127.0.0.1` only and has no authentication. To reach it from elsewhere, put a reverse
proxy or tunnel in front. Behind a path prefix, have the proxy send `X-Forwarded-Prefix: /<prefix>`
and the page and its requests will carry it.

An example launchd agent for macOS. Save it as `~/Library/LaunchAgents/com.example.fst-serve.plist`
with `$HOME` and the checkout path written out in full (launchd does not expand variables), then
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.fst-serve.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.example.fst-serve</string>
    <key>ProgramArguments</key>
    <array>
        <string>/opt/homebrew/bin/npx</string>
        <string>tsx</string>
        <string>cli/fst-serve.ts</string>
        <string>--allow-write</string>
        <string>--no-open</string>
        <string>--port</string>
        <string>8772</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>WorkingDirectory</key>
    <string>$HOME/path/to/studio/descript</string>
    <key>RunAtLoad</key>
    <true/>
    <!-- KeepAlive brings the server back after it exits to pick up new code. -->
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>5</integer>
    <!-- launchd kills 20 s after SIGTERM by default; a drain waiting on a slow save needs longer. -->
    <key>ExitTimeOut</key>
    <integer>300</integer>
    <key>StandardOutPath</key>
    <string>$HOME/Library/Logs/fst-serve/launchd.out</string>
    <key>StandardErrorPath</key>
    <string>$HOME/Library/Logs/fst-serve/launchd.err</string>
</dict>
</plist>
```

---

## Descript Internals Reference

The sections below document Descript's internal formats, API, and CRDT mechanics. These are reference material for understanding and debugging the tooling. For the document model in depth, see [docs/document-format.md](docs/document-format.md).

### Document Structure

#### Terminology: UI vs document model

Descript's UI and document model use different names for the same things:

| Descript UI | Document field | What it is |
|-------------|---------------|------------|
| **Sequence** | `transcripts[]` (combined entry) | A group of tracks with shared EQ/volume. Named like `"host and guest"`. Has its own `mediaRefId` — this is what compositions reference. |
| **Track** | `sequenceScenes[]` | An individual audio/video file within a sequence. Has its own `mediaRefId` pointing to the raw file. |
| **Composition** | `compositions[]` | An edited timeline built from sequences. Taus reference the combined transcript's `mediaRefId`, not the track's. |
| **Transcript** | `transcripts[]` (per-track entry) | Per-track alignment/transcript data. Named like `"host"`. Same `mediaRefId` as the corresponding `sequenceScene`. |

**Critical**: composition taus must reference the **combined transcript's** `mediaRefId`. If they reference a track's `mediaRefId` directly, Descript shows clips as "from file" — sequence edits (EQ, continuer removal) won't apply, and "go to source" navigates to the raw file instead of the sequence.

#### Tree

```
document.json
├── documentVersion: "136.0.0"
├── projectId: "<uuid>"
├── mediaLibrary.mediaRefs[]    — all audio/video sources (one per track + one per combined sequence)
├── voices[]                    — speaker definitions
├── sequenceScenes[]            — individual tracks (UI: "tracks" within a sequence)
│   └── timeline.superTau.taus[]  — audio segments referencing track's mediaRefId
├── transcripts[]               — per-track transcripts AND combined sequence transcripts
│   ├── per-track: same mediaRefId as corresponding sequenceScene
│   └── combined: "trackA and trackB" — own mediaRefId, used by compositions
├── compositions[]              — edited timelines (raw, clean, draft)
│   └── timeline.superTau.taus[]  — reference combined transcript's mediaRefId
└── rootCompositionFolder       — sidebar listing of compositions
```

Each **tau** has:
- `id` (UUID)
- `text.string` / `text.attributes[]`
- `audioSegment.mediaRefId` (references mediaLibrary)
- `audioSegment.offset`, `duration`, `gain`, `speed`
- `audioSegment.suppressAutoMerge` (prevents auto-merging adjacent taus)

**Spacer taus** (gaps/silence): same structure but no `mediaRefId` in audioSegment.

### CRDT Commits

Edits to `document.json` alone do nothing — commits are the source of truth, and the CRDT replay overwrites the document. `ProjectStore.save()` handles this automatically by computing a jsondiffpatch delta between the snapshot and edited document.

**The underlying pattern (handled by ProjectStore):**

1. Load `document.json` from the project
2. Deep-clone it, then apply edits to the clone
3. Compute a jsondiffpatch delta between original and edited
4. Encode as `jdp1:<json>` (or `gzjdp1:<base64>` if >10KB)
5. Compute a ref: URL-safe base64 SHA-256 of `JSON.stringify([baseRef, mergeRef, delta])`
6. Create a commit object with `{ ref, baseRef, delta, syncId, metadata: { edit, app, client } }`
7. POST to `/projects/{id}/collab/commits`

**Key details:**
- `baseRef` must be the `ref` of the last commit (sorted by `syncId`)
- `metadata.client` must include `storeId` (UUID), `index` (integer), and `timeOffset` (number)
- Do NOT set `mergeRef: null` — omit the key entirely for non-merge commits
- The jsondiffpatch delta format matches Descript's `jdp1:` format exactly (same library)

### .debackup Format

A `.debackup` is a ZIP containing:

| File | Required | Purpose |
|------|----------|---------|
| `document.json` | Yes | Full project document (compositions, sequences, timelines, taus) |
| `project.json` | Yes | Project metadata: `{driveId, id, name, isLiveCollab, isStoryboard, isTemplate}` |
| `backup.json` | Optional | Backup metadata: `{type, creationTimestamp, commitRef}` |
| `commits.json` | Required* | CRDT commit history for live-collab replay |
| `branchLogs.json` | Optional | Branch history |
| `alignmentAssets/*.json` | Optional | Word-level timing/speaker alignment data (columnar format, keyed by mediaRef ID) |
| `assetJsons/<id>` | Optional | Full asset metadata (S3 URLs, codec info) — extensionless files |
| `assetJsons/<id>.json` | Optional | URL pointers to alignment asset files |

*All current projects are live-collab. `commits.json` is required for the CRDT replay import path.

### Descript API Reference

Base: `https://api.descript.com/v2`

Auth: `Authorization: Bearer <JWT>` + `X-Auth-Source: stytch`

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/users/me` | GET | Current user info |
| `/users/me/drives` | GET | The drives the user belongs to |
| `/drives/<id>` | GET | Drive details |
| `/drives/<id>/projects` | GET | List all projects |
| `/drives/<id>/projects/paginated` | GET | Paginated project list (filter, folder_id, sort) |
| `/projects` | POST | Create project (live-collab required) |
| `/projects/<id>` | GET | Project details |
| `/projects/<id>` | PUT | Update project (name only) |
| `/projects/<id>` | DELETE | Delete project |
| `/projects/<id>/revisions` | GET/POST | List/create revisions |
| `/projects/<id>/upload_file` | GET | Get signed S3 upload URL |
| `/projects/<id>/collab/commits` | POST | Post trimerge CRDT commits |
| `/projects/<id>/collab/commits?index=N` | GET | Fetch commits from index N |
| `/projects/<id>/collab/sparse_graph` | GET | Sparse commit graph |
| `/projects/<id>/media_assets` | GET | List registered media assets |
| `/projects/<id>/media_assets/<guid>` | POST | Copy asset from source project (`{source_project_id}`) |
| `/users/me/projects/<id>/view` | POST | Mark project as viewed |
| `/users/me/folders` | GET | List all folders |
| `/users/me/folder_pins` | GET | List pinned folder IDs |
| `/folders/<id>` | GET/PUT/DELETE | Folder CRUD |

#### Auth: Extracting JWT from Descript

Descript stores Stytch session JWT as an encrypted Chromium cookie:

1. Read keychain: `security find-generic-password -s "Descript Safe Storage" -a "Descript Key" -w`
2. Derive AES key: `PBKDF2(password, 'saltysalt', 1003, 16, 'sha1')`
3. Copy cookies DB: `~/Library/Application Support/Descript/Partitions/descript2/Cookies`
4. Query: `SELECT encrypted_value FROM cookies WHERE name='stytch_session_jwt' AND host_key='.descript.com'`
5. Decrypt: strip `v10` prefix (3 bytes), AES-128-CBC with 16-space IV
6. Extract JWT: find `eyJ` start position in decrypted string

JWT expires in ~5 minutes. Open Descript to refresh.

#### Commit POST Format

The `/projects/{id}/collab/commits` endpoint requires commits in this format:

```json
{
  "index": 0,
  "commits": [{
    "graph": { "ref": "<hash>", "baseRef": "<hash>", "mergeRef": null, "delta": "jdp1:..." },
    "debug": {
      "app": { "version": "136.0.0", "name": "Descript Web", "variant": "web" },
      "client": { "id": "<uuid>", "timestamp": "<iso>", "storeId": "<uuid>", "index": 1, "timeOffset": 0 }
    },
    "edit": { "message": "..." }
  }]
}
```

**Critical**: `debug.client` must include `storeId`, `index`, and `timeOffset` — omitting these causes 400.

### Upstream Dependency Risks

Our tools reimplement Descript's logic rather than calling their code at runtime. This limits the blast radius of upstream changes.

| Dependency | Risk | Why | If it breaks |
|-----------|------|-----|-------------|
| API v2 endpoints | **Low** | Versioned REST API; Descript's own web app depends on it | Update URL prefix |
| jsondiffpatch / `jdp1:` delta format | **Very low** | Changing it would invalidate every stored commit and break all existing projects | Nothing we can do — but they can't either |
| `.debackup` ZIP format | **Very low** | Their own backup/restore depends on backward compat | Update parser |
| Document schema (`document.json`) | **Medium** | New `documentVersion` could add required fields our code doesn't know about | Pin to known version; update as needed |
| JWT auth extraction | **Medium** | Standard Chromium cookie encryption (`saltysalt`/PBKDF2/AES-128-CBC), not Descript-custom. Changes only when Chromium's scheme changes | Update constants, or accept manual JWT as fallback |
| Commit POST format | **Low** | Server-side contract; same format used by web and desktop apps | Update `transformCommitForPost` |

### Constants

- Drive ID: per account; discovered from `GET /users/me/drives`, or `DESCRIPT_DRIVE_ID`
- API base: `https://api.descript.com/v2`
- S3 bucket: `descript-assets`
- Cookies DB: `~/Library/Application Support/Descript/Partitions/descript2/Cookies`
- Keychain entry: `"Descript Safe Storage"` / `"Descript Key"`

### Reference Files

The docs cite files and line numbers in Descript's own frontend code (`chunk-5007/80399.js:432`
and the like). Those are local extractions, gitignored and not in the repo; make your own from
the app you have installed if you want to follow the references:

- **Extracted Descript app**: `reference/asar-extracted/` (Electron app)
- **Deobfuscated source**: `reference/deobfuscated/`
- **Web bundles**: `reference/web-bundles/`

`reference/remove-retakes/` is tracked: the parked retake-removal spec.
