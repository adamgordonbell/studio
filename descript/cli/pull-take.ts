#!/usr/bin/env tsx
/**
 * pull-take.ts — `studio pull`: bring recordings and their cut from Descript into a project
 * (docs/architecture.md § Pull and init).
 *
 * Usage (through the launcher, from inside the project):
 *   studio pull <script> <project url|id> "<composition>" "<descript track>[:name]" ["<track>:name" …]
 *               [--alias <video>=<name> …]
 *
 * The first track is the take's recording (name: head unless given); any others (a screen recording, a second
 * camera) need a name. Writes, under <root>/media/<script>/:
 *   <name>.mp4            each track's recording as Descript has it; kept if already there
 *   <Track>.edits.msm     what the composition plays of the track's own source (interview, narration, overdub), one file per track
 *   project.yaml          the Descript link (compile follows the composition from then on) and a take: record
 *                         naming the first recording as the source; an existing take: is kept
 * In <root>/studio.yaml, a `recordings:` line per track: the first `camera`, the others `screen` (a line already
 * there is kept). And <root>/<script>.md gets `VIDEO <name> <script>/<name> edits=<script>/<Track>.edits.msm` per track (an
 * existing VIDEO line of that name only has its edits= set). --alias main=head gives the script's existing
 * VIDEO main the same cut as head: for a video built from that recording (the background made from the camera).
 * Descript's transcript comes too: <name>.words.json beside the first recording of each source (the word timings compile needs,
 * so there is no Whisper pass), and, when the script has no words of its own yet, the cut's words under its
 * VIDEO lines, a sentence a line. Nothing is graded or enhanced: `studio audio`, `studio status`.
 *
 * Needs the Descript desktop app running (for its login).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDescriptJWT, fetchDocument, parseProjectId } from "../lib/descript-api.js";
import { isHeard } from "../lib/heard.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { editsFileName, keptSeconds } from "../lib/extract-edits.js";
import { formatProjectYaml } from "./export-edits.js";
import { compositionOrExit } from "./shared.js";
import { compositionCuts, cutFile, notCarried, recordedTrack, type SourceCut } from "../lib/composition-source.js";
import { downloadTracks, type TrackFilter } from "../lib/download-tracks.js";
import { DESCRIPT_CACHE_DIR } from "../lib/audio-cache-dir.js";
import {
  draftLines,
  parsePullArgs,
  projectYamlFor,
  scriptWithVideos,
  scriptWithWords,
  scriptWithHeader,
  studioYamlWithRecordings,
  wordTimings,
  wordsFileAction,
  type TimedWord,
} from "../lib/pull-take.js";
import { must } from "../lib/maps.js";

/** Studio's videoHash (src/lib/cache.ts): sha256 of the whole file. */
function fileHash(file: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1 << 20);
  for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) hash.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return hash.digest("hex");
}

const USAGE =
  'studio pull <script> <project url|id> "<composition>" "<descript track>[:name]" ["<track>:name" …] [--alias <video>=<name> …]';

async function main(): Promise<void> {
  const [root, script, input, compositionName, ...rest] = process.argv.slice(2);
  const wanted = parsePullArgs(rest);
  if (!root || !script || !input || !compositionName || !wanted.tracks.length) {
    console.error(`Usage: ${USAGE}`);
    process.exit(1);
  }
  const projectId = parseProjectId(input);
  if (!projectId) throw new Error(`Cannot parse a Descript project id from: ${input}`);
  const takeDir = path.join(root, "media", script);

  console.log(`Descript: fetching ${projectId}…`);
  const jwt = getDescriptJWT();
  const { doc, project } = await fetchDocument(jwt, projectId, { readOnly: true });
  const resolved = resolveProject(doc);
  const composition = compositionOrExit(resolved.compositions, compositionName);
  const plays = compositionCuts(composition, resolved.sequences);
  const sourceTracks = plays.cuts.flatMap((c) => c.tracks);
  const trackNames = sourceTracks.map((t) => `"${t.name}"`).join(", ");
  console.log(`  "${composition.composition.name}" (${composition.duration.toFixed(1)} s), cut from ${trackNames}`);
  for (const w of wanted.tracks)
    if (!sourceTracks.some((t) => t.name === w.track)) throw new Error(`no track "${w.track}" in that composition (${trackNames})`);

  const trackFilter: TrackFilter = new Map(wanted.tracks.map((w) => [w.track, `${w.name}.mp4`]));
  const { tracks } = await downloadTracks({ jwt, projectId, tracks: sourceTracks, trackFilter, outDir: takeDir });
  // The download cache keeps a copy of every video it fetches and nothing ever trims it (trimAudioCache only
  // looks in audio/). The project has the recordings now, so drop the cache's: a later pull that finds the
  // project's file missing downloads it again.
  for (const t of tracks) fs.rmSync(path.join(DESCRIPT_CACHE_DIR, `${t.assetGuid}.video`), { force: true });

  const syncedAt = new Date().toISOString();
  const videos: { name: string; file: string; edits: string; cut: SourceCut }[] = [];
  for (const w of wanted.tracks) {
    const t = must(tracks.find((d) => d.descriptName === w.track), `download of track "${w.track}"`);
    const { cut } = must(recordedTrack(plays.cuts, { name: w.track }), `cut of track "${w.track}"`);
    const editsFile = editsFileName(t.descriptName);
    fs.writeFileSync(path.join(takeDir, editsFile), cutFile(cut, plays, { compositionName: composition.composition.name ?? compositionName, syncedAt }, editsFile));
    console.log(`  ${cut.keeps.length} keeps, ${keptSeconds(cut.keeps).toFixed(1)} s → media/${script}/${editsFile}`);
    videos.push({ name: w.name, file: t.localFile, edits: `${script}/${editsFile}`, cut });
  }
  const pulled = new Set(videos.map((v) => v.cut));
  for (const line of notCarried(plays, pulled)) console.warn(`  ⚠ ${line}`);
  if (pulled.size > 1)
    console.warn(
      `  ⚠ These are ${pulled.size} separate cuts. Studio compile times a script on its first VIDEO's cut alone, so it does not play them as one yet; ` +
        "`# at` in each .edits.msm says when Descript plays each piece",
    );

  const yamlPath = path.join(takeDir, "project.yaml");
  const descriptBlock = formatProjectYaml({
    projectId,
    projectName: project.name,
    compositionName: composition.composition.name ?? compositionName,
    compositionId: composition.composition.id,
    tracks: tracks.map((t) => ({ name: t.descriptName, file: t.localFile, assetGuid: t.assetGuid })),
  });
  const existing = fs.existsSync(yamlPath) ? fs.readFileSync(yamlPath, "utf-8") : null;
  fs.writeFileSync(yamlPath, projectYamlFor(existing, descriptBlock, videos[0].file));
  console.log(`  media/${script}/project.yaml`);

  // Word timings: Descript has already transcribed the recording (and the user may have corrected it there), so
  // compile gets them from <name>.words.json beside the recording and no Whisper pass is needed.
  // A multitrack sequence's words are resolved per ref; a recording cut directly carries its own on the media.
  // One words file per source: beside the first of its recordings pulled.
  for (const cut of pulled) {
    const video = must(videos.find((v) => v.cut === cut), `recording of "${cut.label}"`);
    const own = resolved.sequenceWordsById.get(cut.refId);
    const sourceWords: TimedWord[] | undefined = own?.length
      ? own
      : composition.sourceRefs.get(cut.refId)?.voiceover?.metadata?.alignment?.map((w) => ({ formatted: w.word, startTime: w.startTime, endTime: w.endTime }));
    if (!sourceWords?.length) {
      console.warn(`  ⚠ Descript has no transcript for "${cut.label}": nothing written for word timings`);
      continue;
    }
    const wordsPath = path.join(takeDir, `${video.name}.words.json`);
    const hash = fileHash(path.join(takeDir, video.file));
    const data = wordTimings(sourceWords);
    const action = wordsFileAction(fs.existsSync(wordsPath) ? fs.readFileSync(wordsPath, "utf-8") : null, hash, data);
    if (action === "keep") {
      console.log(`  media/${script}/${path.basename(wordsPath)} kept (Descript's words for this recording)`);
      continue;
    }
    const body = data.map((w) => `    ${JSON.stringify(w)}`).join(",\n");
    fs.writeFileSync(wordsPath, `{\n  "video": ${JSON.stringify(video.file)},\n  "hash": "${hash}",\n  "data": [\n${body}\n  ]\n}\n`);
    console.log(
      `  ${data.length} words → media/${script}/${path.basename(wordsPath)}` + (action === "replace" ? " (replaced: the cut is made on Descript's words)" : ""),
    );
  }

  const scriptPath = path.join(root, `${script}.md`);
  const before = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf-8") : null;
  const after = scriptWithVideos(
    before,
    videos.map((v) => ({ name: v.name, src: `${script}/${v.name}`, edits: v.edits })),
    wanted.aliases,
  );
  // a project's second script starts from the first one's header (FRAME, captions, camera, theme…)
  const other =
    before === null
      ? fs
          .readdirSync(root)
          .filter((n) => n.endsWith(".md") && n !== `${script}.md` && !/^(README|CLAUDE|AGENTS)\.md$/i.test(n))
          .map((n) => path.join(root, n))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
      : undefined;
  const headed = other
    ? scriptWithHeader(after.script, { name: path.basename(other, ".md"), text: fs.readFileSync(other, "utf-8") })
    : { script: after.script, copied: [] };
  const drafted = scriptWithWords(
    headed.script,
    draftLines(
      composition.taus
        .filter((t) => isHeard(t))
        .map((t) => t.text?.string ?? "")
        .join(" "),
    ),
  );
  fs.writeFileSync(scriptPath, drafted.script);
  // each recording's kind, for Studio: the take's recording (the first track) is the camera, the others screens
  const studioYaml = path.join(root, "studio.yaml");
  if (fs.existsSync(studioYaml))
    fs.writeFileSync(
      studioYaml,
      studioYamlWithRecordings(
        fs.readFileSync(studioYaml, "utf-8"),
        videos.map((v, i) => ({ name: `${script}/${v.name}`, kind: i === 0 ? "camera" : "screen" })),
      ),
    );
  if (headed.copied.length && other)
    console.log(`  ${script}.md: ${headed.copied.length} header lines from ${path.basename(other)} (not its deck)`);
  if (drafted.drafted) console.log(`  ${script}.md: the cut's words, a sentence a line (it had none)`);
  for (const v of videos) console.log(`  ${script}.md: VIDEO ${v.name} ${script}/${v.name} edits=${v.edits}`);
  for (const a of after.aliased) console.log(`  ${script}.md: VIDEO ${a} takes the same cut`);
  for (const a of after.missing)
    console.warn(`  ⚠ --alias ${a}: ${script}.md has no VIDEO ${a} line; add it, then pull again`);
  console.log(`\nNext: studio status · studio audio ${script} · studio compile ${script}`);
  console.log(`Not in DVC yet: dvc add ${videos.map((v) => `media/${script}/${v.file}`).join(" ")}`);
}

main().catch((err) => {
  console.error(`✗ ${(err as Error).message}`);
  process.exit(1);
});
