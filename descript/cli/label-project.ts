/**
 * label-project.ts — `descript label <project> [--source <files|dir>] [--sequence <name> | --composition <name>] [--force] [--no-imprint]`
 *
 * Produce the per-track labeling files (corrected word anchors + silence/noise
 * ranges) for a live Descript project, into the label store (`labelsDirFor`). Generic over
 * any project: resolves each track's source audio from a local `--source` (files
 * or a dir, name-matched per speaker) or, failing that, downloads the track's
 * asset from Descript and decodes it. This is the producer the FST viewer, the
 * lints, and (as a pre-step) build all read. See cli/ensure-labels.ts.
 *
 * The voice-imprint pass (conf=rescued scores) runs by default, matching
 * `edit remove-fillers`'s auto-run behavior; pass --no-imprint to skip it.
 */

import { fileURLToPath } from "node:url";
import { commandFlags } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { seedSourceAudio } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio, assetAudioIdentity } from "../lib/descript-api.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { ensureLabels } from "./ensure-labels.js";
import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { loadEpisodePointers, mainSource } from "../lib/episode/pointers.js";
import { dataTomlOfProject } from "./open-episode.js";
import { runMain } from "./exit.js";

export async function main() {
  const { positional, options } = commandFlags("label", { values: ["sequence", "composition"], readLists: ["source"], booleans: ["force", "segments", "no-imprint"], aliases: { "source-audio": "source" } });
  const input = positional[0] || null;
  const force = options.force === "true";
  const segments = options.segments === "true"; // also run the LLM logical-segment pass
  const imprint = options["no-imprint"] !== "true"; // voice-imprint pass (conf=rescued) runs by default; --no-imprint opts out

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  console.log("\nFetching project…");
  const { project: loaded, projectInfo } = await store.load(projectId, { force: true });
  // Two sequences over the same recordings have tracks of the same name, and a track's labels
  // are filed under its name: label one sequence's. --sequence / --composition, else the
  // sequence the episode's data.toml names; with none of them it refuses and lists them.
  const toml = options.sequence || options.composition ? null : dataTomlOfProject(projectId);
  const sequence = options.sequence ?? (toml ? mainSource(loadEpisodePointers(toml).sources).sequence : undefined);
  if (options.composition) compositionOrExit(loaded.compositions, options.composition);
  const scope = resolveSequenceScope(loaded, { sequence, composition: options.composition });
  const project = scopedProject(loaded, scope);
  if (scope) console.log(`   Sequence: ${describeScope(loaded, scope)} (sequences over the same recordings left out)`);
  console.log(`   Project: "${projectInfo.name}" — ${project.tracks.length} track(s)`);

  // --source: the uploaded files are here, so link them where the downloads would go.
  await seedSourceAudio(project, options.source, (g) => assetAudioIdentity(jwt, projectId, g));
  const fetcher: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);

  const res = await ensureLabels(project, { fetcher, force, segments, imprint, projectId });
  store.discard(projectId);

  console.log(
    `\nLabeled ${res.written.length} track(s) → ${res.dir}` +
      (res.retiled.length ? ` (${res.retiled.length} re-tiled)` : "") +
      (res.segmented.length ? `; ${res.segmented.length} segmented` : "") +
      (res.skipped.length ? `; skipped ${res.skipped.length} (${res.skipped.join(", ")})` : ""),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
