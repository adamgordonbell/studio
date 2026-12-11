/**
 * label-project.ts — `descript label <project> [--source <files|dir>] [--force] [--no-imprint]`
 *
 * Produce the per-track labeling files (corrected word anchors + silence/noise
 * ranges) for a live Descript project, into `descript/.labels/`. Generic over
 * any project: resolves each track's source audio from a local `--source` (files
 * or a dir, name-matched per speaker) or, failing that, downloads the track's
 * asset from Descript and decodes it. This is the producer the FST viewer, the
 * lints, and (as a pre-step) build all read. See cli/ensure-labels.ts.
 *
 * The voice-imprint pass (conf=rescued scores) runs by default, matching
 * `edit remove-fillers`'s auto-run behavior; pass --no-imprint to skip it.
 */

import { parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { resolveSourceAudio } from "../lib/audio/resolve-energy.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { ensureLabels } from "./ensure-labels.js";

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2), ["source", "source-audio"]);
  const input = positional[0] || null;
  const force = options.force === "true";
  const segments = options.segments === "true"; // also run the LLM logical-segment pass
  const imprint = options["no-imprint"] !== "true"; // voice-imprint pass (conf=rescued) runs by default; --no-imprint opts out

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  console.log("\nFetching project…");
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`   Project: "${projectInfo.name}" — ${project.tracks.length} track(s)`);

  const sources = resolveSourceAudio(options.source ?? options["source-audio"], projectId);
  if (sources.length > 0) {
    console.log(`   Source audio: ${sources.length} local file(s)`);
  } else {
    console.log("   No local --source — downloading per-track audio from Descript");
  }
  const fetcher: AudioFetcher = (g) => downloadMediaAudio(jwt, projectId, g);

  const res = await ensureLabels(project, { sources, fetcher, force, segments, imprint, projectId });
  store.discard(projectId);

  console.log(
    `\nLabeled ${res.written.length} track(s) → ${res.dir}` +
      (res.retiled.length ? ` (${res.retiled.length} re-tiled)` : "") +
      (res.segmented.length ? `; ${res.segmented.length} segmented` : "") +
      (res.skipped.length ? `; skipped ${res.skipped.length} (${res.skipped.join(", ")})` : ""),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
