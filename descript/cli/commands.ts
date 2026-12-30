/**
 * The authoritative command index for the descript CLI — single source of truth
 * for `descript help` AND the drift guard (test/cli-surface.test.ts). What a command takes, how it
 * saves, its exit codes and what it may advise next are its row in lib/command-table.ts; a name is one
 * of that table's, and every one of them is here.
 *
 * Every dispatch case in cli.sh MUST appear here (matched by `name`, aliases in
 * `aliases`), and vice-versa — the test fails CI otherwise. `file` records WHERE
 * the command lives (so `ls cli/` is no longer the discovery surface — this is);
 * "inline" means it's implemented directly in cli.sh. `descript help <cmd>` reads
 * the file's leading docstring for detail; `summary` is the one-liner in the index.
 */

import type { CommandName } from "../lib/command-table.js";

export interface Command {
  name: CommandName;
  aliases?: string[];
  group: string;
  file: string; // repo-relative path, or "inline" (implemented in cli.sh)
  summary: string;
}

export const GROUP_ORDER = [
  "Build & edit",
  "Create & media",
  "Backup & restore",
  "Transcript round-trip",
  "Dump & export",
  "Compositions",
  "Labeling & view",
  "Motion",
  "Management",
  "Compare & test",
] as const;

const LISTED = [
  // Build & edit
  { name: "build", group: "Build & edit", file: "cli/build-project.ts", summary: "Construct a composition from a draft (validates draft, labels tracks first)" },
  { name: "pin", group: "Build & edit", file: "cli/pin.ts", summary: "Write/replace/clear one draft line's {@t} take anchor (a time, or take<N> read from the project; --takes lists them) — edits only the draft" },
  { name: "pins", group: "Build & edit", file: "cli/pin-repeats.ts", summary: "Give every line of an episode's drafts that is said again right after itself a {@t} naming the last take, and choose anew one that names no take — edits only the drafts; read-only on Descript; --dry-run lists" },
  { name: "swap", group: "Build & edit", file: "cli/swap.ts", summary: "Re-match ONE draft line and replace just its clip(s) in an existing comp (build's plan, neighbours found by source span; other clips + hand edits untouched) — dry run + save gate; --apply saves" },
  { name: "edit", group: "Build & edit", file: "cli/edit-project.ts", summary: "Apply live edit ops (silence, remove-continuers/fillers, redact-bleeds, apply-strikes/effects, create-composition)" },
  { name: "edit-comp", group: "Build & edit", file: "cli/edit-comp.ts", summary: "Clip edits from edits.json, each clip by its id (trim/remove/merge/cut/set/move/pause) — dry run + save-gate report; --apply saves. Also `edit comp …`" },
  { name: "comp-pull", group: "Build & edit", file: "cli/comp-roundtrip.ts", summary: "Composition → editable `> Speaker:` markdown + word map (the post-freeze draft) — read-only" },
  { name: "comp-push", group: "Build & edit", file: "cli/comp-roundtrip.ts", summary: "Edited pull → clip edits on the live comp (deletes, trims, reorders, restores; refuses text not on tape) — dry run replays + verifies; --apply saves" },
  { name: "comp-seams", group: "Build & edit", file: "cli/comp-roundtrip.ts", summary: "Older + newer pull → a splice-ledger draft (a block break at every cut made since) + its transcript, so /splice-judge scores rework seams. Offline" },
  { name: "comp-times", group: "Build & edit", file: "cli/comp-roundtrip.ts", summary: "Older pull → its lines with [then → now] comp times: where ear notes from an earlier export play in the current cut. Offline" },
  { name: "patch-word", group: "Build & edit", file: "cli/patch-word.ts", summary: "Patch a misspoken word in place: mute its span (picture keeps playing) + donor take on its own audio layer — dry run + save gate; --apply saves" },
  { name: "add-narration", group: "Build & edit", file: "cli/add-narration.ts", summary: "Voice text-only narration taus with Descript's AI speaker (overdub jobs; native regenerable clips) — live edit through the save gate; --dry-run lists" },
  { name: "beds", group: "Build & edit", file: "cli/beds.ts", summary: "Music beds from plan.json or --score score.md (cue markup compiled to a plan): music WAVs as pinned audio layers (gain, fades, volume keyframes, loop repeats), optional silence opened at a word — dry run + save gate; --apply uploads + saves" },
  { name: "music", group: "Build & edit", file: "cli/music.ts", summary: "The music under a composition: add beds from a score in bars and words (takes, layers over them, lines on bars, levels beside the voice), list the beds (time, bars, level, the line each lands on, spaces), then move, length, level (all of it or a stretch), remove, space, copy to another composition, or run a JSON list of those as one undo — dry run + save gate; --apply saves" },
  { name: "full-pipeline", group: "Build & edit", file: "inline", summary: "remove-continuers → create-composition → silence, then prints the build step (no apply-effects: dynamics live in the auphonic-enhance masters)" },

  // Create & media
  { name: "create", group: "Create & media", file: "cli/create-project.ts", summary: "Create a new project from media files (upload, transcribe, build sequence + composition), or with --from <project> from recordings of another project, by name, with the words they have there" },
  { name: "add-sequence", group: "Create & media", file: "cli/add-sequence.ts", summary: "A new sequence (+ its full-sequence composition) from recordings ALREADY in the project: --from <sequence> names them; fresh whole-file tracks, rolled up under the current rule; no upload, no transcription — dry run + save gate; --apply saves" },
  { name: "add-media", group: "Create & media", file: "cli/add-media.ts", summary: "Add media files to an EXISTING project (upload, transcribe, own sequence + composition), or with --from <project> recordings of another one, by name, with their words" },
  { name: "rename-voices", group: "Create & media", file: "cli/rename-voices.ts", summary: "Rename voices/speaker labels in a live project" },
  { name: "set-video", group: "Create & media", file: "cli/set-video.ts", summary: "Flip a project between audio and video (canvas size/fps from a file or flags; --scene picks the camera; --off reverts)" },
  { name: "replace-media", group: "Create & media", file: "cli/replace-media.ts", summary: "Swap a track's underlying media (same-length guard); keeps transcript + timings aligned" },

  // Backup & restore
  { name: "backup", group: "Backup & restore", file: "cli/create-backup.ts", summary: "Create a .debackup snapshot from a live project" },
  { name: "restore-alignment", aliases: ["restore"], group: "Backup & restore", file: "cli/restore-alignment.ts", summary: "Restore raw word-alignment from a backup at the mediaRef layer, preserving comp edits (recovery)" },
  { name: "import", group: "Backup & restore", file: "cli/import-with-commits.ts", summary: "Import a .debackup file as a new project (replays CRDT commits)" },
  { name: "clone", group: "Backup & restore", file: "cli/clone-project.ts", summary: "Clone a live project (copies doc + media)" },
  { name: "pull-sources", group: "Backup & restore", file: "cli/pull-sources.ts", summary: "Download a backup's audio sources for a test fixture" },
  { name: "pull-asset", group: "Backup & restore", file: "scripts/pull-asset.ts", summary: "Download a single media asset by GUID" },
  { name: "validate", group: "Backup & restore", file: "cli/validate-project.ts", summary: "Validate a project (live id or .debackup)" },
  { name: "lint", group: "Backup & restore", file: "cli/lint-project.ts", summary: "Check a project for known issues; --fix to repair (in one composition: --comp)" },
  { name: "check", group: "Backup & restore", file: "cli/check-episode.ts", summary: "Do an episode's transcript and drafts still match its project? Reads the [descript] table of the episode's data.toml; read-only on Descript" },
  { name: "settle", group: "Backup & restore", file: "cli/settle.ts", summary: "After a batch of edits: sync, pull and check an episode, write finish.json (what its words and sound are now), commit the episode's own files and push; stops before the commit where the check does not pass; --dry-run, --no-push" },
  { name: "sync", group: "Transcript round-trip", file: "cli/sync-episode.ts", summary: "After a sequence edit (a spread): patch the episode's transcript and drafts where the sequence's text changed. Reads the [descript] table of data.toml; read-only on Descript" },
  { name: "pull", group: "Transcript round-trip", file: "cli/pull-draft.ts", summary: "The reverse of build: patch a draft to say what its composition now plays, after the composition was edited; edits of the draft not applied yet stay. Read-only on Descript" },
  { name: "apply", group: "Build & edit", file: "cli/comp-roundtrip.ts", summary: "The episode's own draft → its composition IN PLACE (deletes, trims, reorders, restores), keeping every clip the change does not reach: how a draft edit reaches a frozen composition — dry run replays + verifies; --apply saves" },
  { name: "revert", group: "Build & edit", file: "cli/revert.ts", summary: "Undo recorded edits from the action log: one row, everything a run did, or every run of one fix type (--op); FST's revert engine, later work stays, the text checked after a whole run — lists runs with no flag; dry run + save gate, --apply saves, then syncs the episode files" },
  { name: "tidy", group: "Build & edit", file: "cli/tidy.ts", summary: "The clean-up pass over an edited talk (docs/tidy.md), as one edit: um/uh muted, then the likes and rights, the long pauses and the run-together cuts as judged (--judge writes the page to read, --marks takes the decisions) — dry run; --apply makes it, through the editor when that has the project open, and lists the close calls" },
  { name: "fix-run", group: "Build & edit", file: "cli/fix-run.ts", summary: "Run fix types whose undo is proven exact (lib/fst/fix-ops.ts), each its own run: the episode check and lint before and after each, a fix that makes it worse undone at once — dry run; --apply saves each as its own commit" },

  // Transcript round-trip
  { name: "replace-sequence-transcript", group: "Transcript round-trip", file: "cli/replace-sequence-transcript.ts", summary: "Write a cleaned combined transcript back to the track level (the clean-into-Descript round-trip)" },
  { name: "insert-words", group: "Transcript round-trip", file: "cli/insert-words.ts", summary: "Add words the transcription missed to a track at their times in the file (plan.json), every one that has room there; say which words the sequence text no longer shows because of them; keep each sequence's own paragraph breaks, roll every sequence up again — dry run + save gate; --apply saves" },
  { name: "carry-transcript", group: "Transcript round-trip", file: "cli/carry-transcript.ts", summary: "Copy another project's track transcripts onto this project's tracks (same audio, started over)" },
  { name: "repair-timings", group: "Transcript round-trip", file: "cli/repair-timings.ts", summary: "Re-spread degenerate PACKED word runs across neighbor windows, per track" },

  // Dump & export
  { name: "dump", group: "Dump & export", file: "cli/dump.ts", summary: "Reverse a project to `> speaker:` markdown — composition, sequence, or track" },
  { name: "export-edits", group: "Dump & export", file: "cli/export-edits.ts", summary: "Export keep ranges to .edits.msm + project.yaml" },
  { name: "pull-take", group: "Dump & export", file: "cli/pull-take.ts", summary: "`studio pull`: a recording, its cut and project.yaml into a new-layout project's media/<script>/" },
  { name: "sync-edits", group: "Dump & export", file: "cli/sync-edits.ts", summary: "Refresh a Studio project's .edits.msm from its Descript composition, only if the cut changed (compile runs it)" },
  { name: "export", group: "Dump & export", file: "cli/export.ts", summary: "Render a composition with Descript's own renderer (official API publish, always private) and download the mp4/m4a; --dry-run shows the request" },
  { name: "export-wav", group: "Dump & export", file: "cli/export-wav.ts", summary: "Master WAV with the app's Export → Audio → WAV mixing (crossfades, gain, rounding), from the ORIGINAL uploads; --source app-proxy reproduces the app's AAC-proxy export exactly; music beds are in it; read-only, --range for a piece (times or words), .mp3 for one to send" },

  // Compositions
  { name: "copy-composition", group: "Compositions", file: "cli/copy-composition.ts", summary: "Copy a composition within the same project" },
  { name: "markers", group: "Compositions", file: "cli/markers.ts", summary: "List heading markers with playback times; --from relabels them in place" },
  { name: "chapters", group: "Compositions", file: "cli/chapters.ts", summary: "Heading markers as podcast chapters: Podcasting 2.0 chapters JSON, a page TOC, or ID3 CHAP/CTOC written into the exported MP3 (read-only on the project)" },
  { name: "open", group: "Compositions", file: "cli/open.ts", summary: "What the editor server has loaded: the project, its compositions and the one on screen, its head, unsaved edits, pages, a stale build. Run it before any command that works through the editor; loads nothing (`fst` does)" },
  { name: "problems", group: "Compositions", file: "cli/problems.ts", summary: "The editor's Problems panel from the command line, one row at a time: list, show <id> (context, word tiles, both tracks, every option as a ready command; rechecks a row after a change), resolve <id> --spread|--mute|--move-edge|--edge-to[-word]|--ignore, fix (every mechanical row; --list); needs the FST server running" },
  { name: "filler-baseline", group: "Compositions", file: "cli/filler-baseline.ts", summary: "How many ums, uhs, likes and rights each speaker leaves in, from published episodes (<name>=<backup>#<composition>, or a transcript): what `problems list --rule filler --dense` holds an episode against; reads local files only" },
  { name: "plays", group: "Compositions", file: "cli/plays.ts", summary: "What a composition plays between two times (--from, --to) or around a quote (--quote): each clip by its id, when it is heard, its words; needs the FST server running" },
  { name: "level", group: "Compositions", file: "cli/level.ts", summary: "How loud each speaker's track is over a stretch of sequence time (--from, --to), as edited and as recorded, with its mutes and its words: is the bleed gone; needs the FST server running" },
  { name: "goto", group: "Compositions", file: "cli/goto.ts", summary: "Move the editor window that is already open to a composition time (--at) or to where a sequence time plays (--seq); /goto?comp=…&t=… on the editor's address is the same as a link" },
  { name: "edge", group: "Compositions", file: "cli/fst-ops.ts", summary: "Move one clip edge (--at its comp time) to a sequence time, a shift, the neighbour (--to seam) or a word boundary (--to-word \"<w>\" --before|--after, the tiler's tiles); through the FST server, so it lands in History" },
  { name: "mute", group: "Compositions", file: "cli/fst-ops.ts", summary: "Silence one speaker's track over a span of sequence time (--at, --span, --speaker); through the FST server, so it lands in History" },
  { name: "cut", group: "Compositions", file: "cli/fst-ops.ts", summary: "Remove a stretch of composition time (--from, --to); through the FST server, so it lands in History" },
  { name: "spread", group: "Compositions", file: "cli/fst-ops.ts", summary: "Part two speakers talking over each other near a sequence time (--at, --first, --span); through the FST server, so it lands in History" },
  { name: "seams", group: "Compositions", file: "cli/seams.ts", summary: "List every seam (where kept source pieces meet) with its source jump; --comp defaults to the only composition, --json for the video engine, --video scores visibility" },
  { name: "delete-composition", group: "Compositions", file: "cli/delete-composition.ts", summary: "Remove a composition from the project" },
  { name: "delete-sequence", group: "Compositions", file: "cli/delete-sequence.ts", summary: "Retire a sequence (exact name): its combined ref, combined transcript and track scenes; the shared recordings stay; refused while a composition plays it — dry run + save gate; --apply saves" },

  // Labeling & view
  { name: "label", group: "Labeling & view", file: "cli/label-project.ts", summary: "Produce per-track labeling files that FST, lints, and build read" },
  { name: "tile", group: "Labeling & view", file: "python/tile.py", summary: "Anchor-correct a transcript + add silence/noise ranges (energy+VAD tiler)" },
  { name: "view", group: "Labeling & view", file: "cli/view-waveform.ts", summary: "Interactive waveform viewer with continuer regions" },
  { name: "fst", aliases: ["fst-ts"], group: "Labeling & view", file: "cli/fst-serve.ts", summary: "Folded Source Timeline cutting UI for a live composition (served from lib/fst)" },
  { name: "questions", group: "Labeling & view", file: "cli/questions.ts", summary: "Ask the owner checkbox questions on Problems-panel rows / track points in FST, read the answers back, clear a set (local state only)" },
  { name: "reset-fixture", group: "Labeling & view", file: "cli/reset-fixture.ts", summary: "Restore the FST UI-edit Playwright fixture to its canonical snapshot" },

  // Motion
  { name: "sync-motion", group: "Motion", file: "cli/sync-motion.ts", summary: "Re-sync edits from a live Descript project into a Motion project" },

  // Management
  { name: "info", group: "Management", file: "cli/info-project.ts", summary: "Show project details (media, tracks, compositions)" },
  { name: "history", group: "Management", file: "cli/project-history.ts", summary: "Edit-history timeline from the CRDT commit log (CLI vs desktop vs import provenance)" },
  { name: "list", group: "Management", file: "cli/list-projects.ts", summary: "List recent projects (--limit N, --all)" },
  { name: "rename", group: "Management", file: "cli/rename-project.ts", summary: "Rename a live project (id/URL unchanged, only display name)" },
  { name: "delete", group: "Management", file: "cli/delete-project.ts", summary: "Delete project(s) by id" },
  { name: "clean", group: "Management", file: "cli/clean-projects.ts", summary: "Interactive project cleanup (opens $EDITOR)" },
  { name: "prune-cache", group: "Management", file: "cli/prune-cache.ts", summary: "Show/prune embeddings + LLM cache" },
  { name: "prune-audio", group: "Management", file: "cli/prune-audio.ts", summary: "Show/prune the audio cache (downloads + PCM + RMS)" },

  // Compare & test
  { name: "compare", group: "Compare & test", file: "cli/compare-composition.ts", summary: "Compare a draft against a round-tripped composition" },
  { name: "compare-live", group: "Compare & test", file: "cli/compare-composition.ts", summary: "Compare a draft against a live project's composition" },
  { name: "roundtrip", group: "Compare & test", file: "cli/roundtrip-test.ts", summary: "Export→import→re-export→diff (single, --all, or --fixtures)" },
  { name: "live-walk", group: "Compare & test", file: "scripts/live-walk.ts", summary: "One episode through every step (create, spread, dump, build, pull, check, apply) against real Descript, on a sandbox project it makes from --source's recordings and deletes at the end; --fuzz <seed>: random edits after the build" },
] as const satisfies readonly Command[];

/** The commands of the table with no line above: none, or this does not compile. */
type Unlisted = Exclude<CommandName, (typeof LISTED)[number]["name"]>;
export const COMMANDS: readonly Command[] = LISTED satisfies [Unlisted] extends [never] ? readonly Command[] : { "has no line in cli/commands.ts": Unlisted };

/** All names + aliases a user can type. */
export function allInvocableNames(): string[] {
  return COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
}

/** Resolve a typed name (or alias) to its command. */
export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((c) => c.name === name || (c.aliases ?? []).includes(name));
}
