#!/usr/bin/env bash
set -euo pipefail

DESCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# API keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, DESCRIPT_API_TOKEN, …; the repo's .env.example
# lists them). Same rule as lib/env.ts — keep the two in step:
#   1. the process environment wins (a variable already set, and not empty, is never overwritten);
#   2. then $STUDIO_ENV_FILE if set, else ~/.config/studio/.env;
#   3. then the project's .env: beside the nearest studio.yaml at or above the directory this
#      was called from, or in that directory itself when there is none.
# The files are plain KEY=VALUE lines: blank lines and # comments skipped, a leading `export `
# allowed, a value may be wrapped in matching quotes, an unquoted value ends at " #", an empty
# value counts as not set. Nothing is expanded or executed.
_load_env_file() {
  local file="$1" line key value q
  [[ -f "$file" && -r "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" =~ ^(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      value="${BASH_REMATCH[3]}"
      q="${value:0:1}"
      if [[ ( "$q" == '"' || "$q" == "'" ) && ${#value} -ge 2 && "${value: -1}" == "$q" ]]; then
        value="${value:1:${#value}-2}"
      else
        value=" $value"
        value="${value%%[[:space:]]#*}"
        value="${value#"${value%%[![:space:]]*}"}"
        value="${value%"${value##*[![:space:]]}"}"
      fi
      [[ -z "${!key:-}" && -n "$value" ]] && export "$key=$value"
    fi
  done < "$file"
  return 0
}
_load_env_file "${STUDIO_ENV_FILE:-$HOME/.config/studio/.env}"
export STUDIO_CWD="${STUDIO_CWD:-$PWD}"
_project_dir="$STUDIO_CWD"
_d="$STUDIO_CWD"
while :; do
  if [[ -f "$_d/studio.yaml" ]]; then _project_dir="$_d"; break; fi
  [[ "$_d" == "/" || -z "$_d" || "$_d" != /* ]] && break
  _d="$(dirname "$_d")"
done
_load_env_file "$_project_dir/.env"
unset _d _project_dir
unset -f _load_env_file

# ── Help routing (index + per-command detail, generated from cli/commands.ts) ──
# The old hand-maintained usage() blob was replaced by cli/help.ts reading the
# cli/commands.ts manifest (single source of truth) so top-level help can't drift
# from the actual command set. test/cli-surface.test.ts guards dispatch<->manifest.
if [[ $# -eq 0 || "$1" == "--help" || "$1" == "-h" ]]; then
  cd "$DESCRIPT_DIR" && exec npx tsx cli/help.ts
fi
if [[ "$1" == "help" ]]; then
  shift || true
  cd "$DESCRIPT_DIR" && exec npx tsx cli/help.ts "$@"
fi
# `descript <cmd> --help` shows help for <cmd> and NEVER executes the command
# (a stray --help can't fire a live edit/delete).
for _a in "$@"; do
  if [[ "$_a" == "--help" || "$_a" == "-h" ]]; then
    # `edit comp` is the edit-comp command spelled as an op — route its help there.
    if [[ "$1" == "edit" && "${2:-}" == "comp" ]]; then cd "$DESCRIPT_DIR" && exec npx tsx cli/help.ts edit-comp; fi
    cd "$DESCRIPT_DIR" && exec npx tsx cli/help.ts "$1"
  fi
done

command="$1"
shift || true

case "$command" in
  edit)
    # `descript edit comp …` = `descript edit-comp …` (a batch of clip edits from a JSON file;
    # dry run unless --apply). Every other op is the live edit-project pipeline.
    if [[ "${1:-}" == "comp" ]]; then shift; cd "$DESCRIPT_DIR" && exec npx tsx cli/edit-comp.ts "$@"; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/edit-project.ts "$@"
    ;;
  edit-comp)
    # Composition clip edits from edits.json, each clip by its id: trim / remove / merge / cut / set. DRY RUN by
    # default — prints the plan and the save-gate result; --apply saves (live edit).
    if [[ $# -lt 1 ]]; then echo "Usage: descript edit-comp <project> --comp <name> <edits.json> [--by-index] [--expect <comp.json>] [--apply]   ·   --list [--range a-b] to see the clips"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/edit-comp.ts "$@"
    ;;
  comp-pull)
    # The composition as editable pair-format markdown + its word map (docs/comp-roundtrip.md). Read-only.
    cd "$DESCRIPT_DIR" && npx tsx cli/comp-roundtrip.ts pull "$@"
    ;;
  comp-push)
    # Edited pull → clip edits on the live comp. DRY RUN by default (in-memory replay, round-trip +
    # preservation + save-gate checks); --apply saves and re-verifies against a fresh fetch.
    cd "$DESCRIPT_DIR" && npx tsx cli/comp-roundtrip.ts push "$@"
    ;;
  comp-seams)
    # Rework seams as a splice-ledger draft + transcript (older pull = transcript). Offline.
    cd "$DESCRIPT_DIR" && npx tsx cli/comp-roundtrip.ts seams "$@"
    ;;
  comp-times)
    # An older pull's lines with [then → now] comp times — map ear notes from an earlier export. Offline.
    cd "$DESCRIPT_DIR" && npx tsx cli/comp-roundtrip.ts times "$@"
    ;;
  patch-word)
    # Mute a misspoken word in a composition and lay a donor take on its own audio layer there.
    # DRY RUN by default — prints the plan and the save-gate result; --apply saves (live edit).
    if [[ $# -lt 1 ]]; then echo "Usage: descript patch-word <project> --comp <name> --at <comp time> --donor <s0>-<s1> [--word <w>] [--donor-ref <track>] [--apply]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/patch-word.ts "$@"
    ;;
  add-narration)
    # Voice a composition's text-only narration with Descript's AI speaker (server-side overdub jobs); live edit through the save gate.
    if [[ $# -lt 1 ]]; then echo "Usage: descript add-narration <project> --comp <name> [--voice <name|id>] [--model <tts model>] [--limit N] [--dry-run]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/add-narration.ts "$@"
    ;;
  beds)
    # Music beds: lay music WAVs under a composition's speech as pinned audio layers (plan.json, or --score score.md compiled to one).
    # DRY RUN by default — prints every layer and the save-gate result; --apply uploads + saves (live edit).
    if [[ $# -lt 2 ]]; then echo "Usage: descript beds <project> --comp <name> (<plan.json> | --score <score.md>) [--apply]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/beds.ts "$@"
    ;;
  music)
    # The music under a composition: add (a score in bars and words), list, move, length, level, remove, space, copy, or run a JSON list of them. DRY RUN unless --apply; list only reads.
    if [[ $# -lt 2 ]]; then echo "Usage: descript music add|list|move|length|level|remove|space|copy|run <project> --comp <name> [the verb's flags] [--apply] [--json]   (descript help music)"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/music.ts "$@"
    ;;
  build)
    cd "$DESCRIPT_DIR" && npx tsx cli/build-project.ts "$@"
    ;;
  pin)
    # Set one draft line's {@t} take anchor (time or take<N>); writes only the draft file.
    if [[ $# -lt 2 ]]; then echo "Usage: descript pin <draft.md> <line-no|fragment> <time | take<N> | --clear | --takes> [--project <p> --speakers …] [--dry-run]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/pin.ts "$@"
    ;;
  pins)
    # {@t} on every line of an episode's drafts that is said again right after itself: the last take. Writes only the drafts.
    cd "$DESCRIPT_DIR" && npx tsx cli/pin-repeats.ts "$@"
    ;;
  swap)
    # Re-match one draft line and replace just its clips in an existing comp. DRY RUN by default —
    # prints the plan and the save-gate result; --apply saves (live edit).
    if [[ $# -lt 3 ]]; then echo "Usage: descript swap <project> <comp> --draft <draft.md> <line-no|fragment> --speakers \"…\" [--apply]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/swap.ts "$@"
    ;;
  full-pipeline)
    if [[ $# -lt 1 ]]; then echo "Usage: descript full-pipeline <draft> [project]"; exit 2; fi
    # a flag first would be taken for the draft, and lost to the edit below
    if [[ "$1" == -* ]]; then echo "full-pipeline: the draft comes first, then $1" >&2; exit 2; fi
    DRAFT="$1"; shift
    # apply-effects dropped 2026-11-02: leveler/compressor/limiter are baked into the
    # enhanced masters, so the chain is not applied here.
    echo "Full pipeline: remove-continuers → create-composition → silence"
    echo "Then: descript build <project> --draft $DRAFT"
    echo ""
    cd "$DESCRIPT_DIR" && npx tsx cli/edit-project.ts remove-continuers,create-composition,silence "$@"
    ;;
  backup)
    cd "$DESCRIPT_DIR" && npx tsx cli/create-backup.ts "$@"
    ;;
  restore-alignment|restore)
    cd "$DESCRIPT_DIR" && npx tsx cli/restore-alignment.ts "$@"
    ;;
  import)
    cd "$DESCRIPT_DIR" && npx tsx cli/import-with-commits.ts "$@"
    ;;
  pull-sources)
    cd "$DESCRIPT_DIR" && npx tsx cli/pull-sources.ts "$@"
    ;;
  pull-asset)
    cd "$DESCRIPT_DIR" && npx tsx scripts/pull-asset.ts "$@"
    ;;
  clone)
    cd "$DESCRIPT_DIR" && npx tsx cli/clone-project.ts "$@"
    ;;
  copy-composition)
    cd "$DESCRIPT_DIR" && npx tsx cli/copy-composition.ts "$@"
    ;;
  delete-composition)
    cd "$DESCRIPT_DIR" && npx tsx cli/delete-composition.ts "$@"
    ;;
  delete-sequence)
    # Retire a sequence (the inverse of add-sequence); refused while a composition plays it. DRY RUN unless --apply.
    cd "$DESCRIPT_DIR" && npx tsx cli/delete-sequence.ts "$@"
    ;;
  validate)
    cd "$DESCRIPT_DIR" && npx tsx cli/validate-project.ts "$@"
    ;;
  lint)
    cd "$DESCRIPT_DIR" && npx tsx cli/lint-project.ts "$@"
    ;;
  check)
    cd "$DESCRIPT_DIR" && npx tsx cli/check-episode.ts "$@"
    ;;
  insert-words)
    # LIVE with --apply: words the transcription missed, onto a track at their file times.
    cd "$DESCRIPT_DIR" && npx tsx cli/insert-words.ts "$@"
    ;;
  edge|mute|cut|spread)
    # Plain edits by time, through the running FST server (History, undo, the open tab follows).
    cd "$DESCRIPT_DIR" && npx tsx cli/fst-ops.ts "$command" "$@"
    ;;
  open)
    # A client of the running FST server: which project it has loaded, and how it stands. Read-only.
    cd "$DESCRIPT_DIR" && npx tsx cli/open.ts "$@"
    ;;
  plays)
    # A client of the running FST server: what plays between two times, or around a quote. Read-only.
    cd "$DESCRIPT_DIR" && npx tsx cli/plays.ts "$@"
    ;;
  filler-baseline)
    # Reads episodes on this machine and writes one file of settings; no Descript, no server.
    cd "$DESCRIPT_DIR" && npx tsx cli/filler-baseline.ts "$@"
    ;;
  level)
    # A client of the running FST server: each speaker's level over sequence time, edited and recorded. Read-only.
    cd "$DESCRIPT_DIR" && npx tsx cli/level.ts "$@"
    ;;
  goto)
    # Through the running FST server: the pages that have the project open move to a place. Nothing is saved.
    cd "$DESCRIPT_DIR" && npx tsx cli/goto.ts "$@"
    ;;
  problems)
    # A client of the running FST server: its Problems panel rows, one at a time.
    cd "$DESCRIPT_DIR" && npx tsx cli/problems.ts "$@"
    ;;
  settle)
    cd "$DESCRIPT_DIR" && npx tsx cli/settle.ts "$@"
    ;;
  sync)
    cd "$DESCRIPT_DIR" && npx tsx cli/sync-episode.ts "$@"
    ;;
  pull)
    cd "$DESCRIPT_DIR" && npx tsx cli/pull-draft.ts "$@"
    ;;
  apply)
    # The episode's own draft → its composition, in place (comp-push without the second file). DRY RUN unless --apply.
    cd "$DESCRIPT_DIR" && npx tsx cli/comp-roundtrip.ts apply "$@"
    ;;
  revert)
    # Undo recorded edits (one row, a whole run, or every run of a type) with FST's revert engine. DRY RUN unless --apply.
    cd "$DESCRIPT_DIR" && npx tsx cli/revert.ts "$@"
    ;;
  tidy)
    # The clean-up pass: fillers, and the pauses they leave. Opens the project itself. DRY RUN unless --apply.
    cd "$DESCRIPT_DIR" && npx tsx cli/tidy.ts "$@"
    ;;
  fix-run)
    # Automatic fix run: proven-undo ops in the table's order, each checked and undone if worse. DRY RUN unless --apply.
    cd "$DESCRIPT_DIR" && npx tsx cli/fix-run.ts "$@"
    ;;
  create)
    cd "$DESCRIPT_DIR" && npx tsx cli/create-project.ts "$@"
    ;;
  add-media)
    cd "$DESCRIPT_DIR" && npx tsx cli/add-media.ts "$@"
    ;;
  add-sequence)
    # A new sequence from recordings already in the project (--from <sequence>). DRY RUN unless --apply.
    cd "$DESCRIPT_DIR" && npx tsx cli/add-sequence.ts "$@"
    ;;
  set-video)
    cd "$DESCRIPT_DIR" && npx tsx cli/set-video.ts "$@"
    ;;
  rename-voices)
    cd "$DESCRIPT_DIR" && npx tsx cli/rename-voices.ts "$@"
    ;;
  replace-media)
    cd "$DESCRIPT_DIR" && npx tsx cli/replace-media.ts "$@"
    ;;
  export-edits)
    cd "$DESCRIPT_DIR" && npx tsx cli/export-edits.ts "$@"
    ;;
  pull-take)
    # studio pull: <root> <script> <project url|id> <composition> <track>[:name]
    cd "$DESCRIPT_DIR" && npx tsx cli/pull-take.ts "$@"
    ;;
  sync-edits)
    # the dir is resolved before the cd, so a relative path means the caller's cwd
    if [[ $# -lt 1 ]]; then echo "Usage: descript sync-edits <dir>"; exit 2; fi
    dir="$(cd "$1" && pwd)"; shift
    cd "$DESCRIPT_DIR" && npx tsx cli/sync-edits.ts "$dir" "$@"
    ;;
  export)
    # Render a composition via the OFFICIAL API's publish job (private share page + signed
    # download) and save the file. Needs DESCRIPT_API_TOKEN; --dry-run needs nothing.
    if [[ $# -lt 1 ]]; then echo "Usage: descript export <project> [--comp <name>] [--audio] [--res 1080p] [--out <file>] [--dry-run]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/export.ts "$@"
    ;;
  export-wav)
    # The app's WAV export mixing, from the original uploads (docs/wav-export.md); read-only on the project.
    if [[ $# -lt 1 ]]; then echo "Usage: descript export-wav <project> [--comp <name>] [--out <file.wav|file.mp3>] [--range <a>-<b>] [--source original|app-proxy]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/export-wav.ts "$@"
    ;;
  sync-motion)
    cd "$DESCRIPT_DIR" && npx tsx cli/sync-motion.ts "$@"
    ;;
  view)
    cd "$DESCRIPT_DIR" && npx tsx cli/view-waveform.ts "$@"
    ;;
  fst|fst-ts)
    # TS-native Folded Source Timeline (fst-ts kept as an alias for the old name).
    # `tsx watch` auto-restarts the server when any source file changes, so edits to
    # lint rules (or any code) are picked up live — decoded audio energy is disk-cached
    # (.audio-cache/file-*.rms), so a restart re-reads it in ~seconds, not a re-decode.
    # Exclude client/ from the watch: the server writes client/dist/ on every /app.js
    # request (rebuild-per-request) and client edits must NOT restart the server (that
    # would drop the in-memory head). The /app.js route rebuilds hot edits on reload.
    cd "$DESCRIPT_DIR" && npx tsx watch --exclude 'client/**' cli/fst-serve.ts "$@"
    ;;
  reset-fixture)
    # Restore the FST UI-edit Playwright fixture to its canonical snapshot, in place
    # (test/fixtures/ui-edit/document.json.gz). Use --check to report drift only.
    cd "$DESCRIPT_DIR" && npx tsx cli/reset-fixture.ts "$@"
    ;;
  tile)
    # Anchor-correct a transcript + add silence/noise ranges (Python energy+VAD tiler).
    # Absolute tool paths, no cd — so the user's wav/transcript paths resolve from THEIR
    # cwd; explicit venv python so no VIRTUAL_ENV in the shell can hijack it.
    "$DESCRIPT_DIR/python/.venv/bin/python" "$DESCRIPT_DIR/python/tile.py" "$@"
    ;;
  label)
    # Project-level labeling: tile every speaker track into descript/.labels/ (the
    # files FST/lints/build read). Generic over any project — local --source or download.
    cd "$DESCRIPT_DIR" && npx tsx cli/label-project.ts "$@"
    ;;
  info)
    cd "$DESCRIPT_DIR" && npx tsx cli/info-project.ts "$@"
    ;;
  clean)
    cd "$DESCRIPT_DIR" && npx tsx cli/clean-projects.ts "$@"
    ;;
  prune-cache)
    cd "$DESCRIPT_DIR" && npx tsx cli/prune-cache.ts "$@"
    ;;
  prune-audio)
    cd "$DESCRIPT_DIR" && npx tsx cli/prune-audio.ts "$@"
    ;;
  delete)
    cd "$DESCRIPT_DIR" && npx tsx cli/delete-project.ts "$@"
    ;;
  list)
    cd "$DESCRIPT_DIR" && npx tsx cli/list-projects.ts "$@"
    ;;
  history)
    if [[ $# -lt 1 ]]; then echo "Usage: descript history <project> [--composition <name>] [--json]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/project-history.ts "$@"
    ;;
  dump)
    cd "$DESCRIPT_DIR" && npx tsx cli/dump.ts "$@"
    ;;
  markers)
    if [[ $# -lt 1 ]]; then echo "Usage: descript markers <project> --comp <name> [--from headings.md | --set-from transcript.md] [--dry-run]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/markers.ts "$@"
    ;;
  chapters)
    # Read-only: heading markers → chapters JSON / page TOC / ID3 chapters in an MP3.
    if [[ $# -lt 1 ]]; then echo "Usage: descript chapters <project> --comp <name> [--format podcast|toc|ffmetadata] [--out file] [--offset s] [--mp3 file [--mp3-out file]] | --from chapters.json"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/chapters.ts "$@"
    ;;
  questions)
    # Questions on lint rows / track points, answered in FST's Problems panel (local state only).
    if [[ $# -lt 2 ]]; then echo "Usage: descript questions list|add|answers|clear <project> [<set>] [--rows f.json|-] [--at track@t0[-t1][=text]] [--choices 'a|b'] [--single] [--title T] [--ask A] [--rule r] [--first N] [--json]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/questions.ts "$@"
    ;;
  seams)
    # Read-only: seams (kept-piece joins) in a composition with their source jumps.
    if [[ $# -lt 1 ]]; then echo "Usage: descript seams <project> [--comp <name>] [--min 2s] [--max 10s] [--kind jump,source] [--from 1:00 --to 3:00] [--json] [--video export.mp4] [--force]"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/seams.ts "$@"
    ;;
  replace-sequence-transcript)
    cd "$DESCRIPT_DIR" && npx tsx cli/replace-sequence-transcript.ts "$@"
    ;;
  carry-transcript)
    cd "$DESCRIPT_DIR" && npx tsx cli/carry-transcript.ts "$@"
    ;;
  repair-timings)
    cd "$DESCRIPT_DIR" && npx tsx cli/repair-timings.ts "$@"
    ;;
  compare)
    cd "$DESCRIPT_DIR" && npx tsx cli/compare-composition.ts "$@"
    ;;
  compare-live)
    if [[ $# -lt 1 ]]; then echo "Usage: descript compare-live <draft> --project <id> --comp <name>"; exit 2; fi
    cd "$DESCRIPT_DIR" && npx tsx cli/compare-composition.ts "$@"
    ;;
  rename)
    cd "$DESCRIPT_DIR" && npx tsx cli/rename-project.ts "$@"
    ;;
  roundtrip)
    cd "$DESCRIPT_DIR" && npx tsx cli/roundtrip-test.ts "$@"
    ;;
  live-walk)
    # LIVE: one episode through every step, on a sandbox project it makes and deletes (docs/episode-sources.md).
    cd "$DESCRIPT_DIR" && npx tsx scripts/live-walk.ts "$@"
    ;;
  *)
    echo "Unknown descript command: $command" >&2
    echo "Run \`descript help\` for the command index." >&2
    exit 2
    ;;
esac
