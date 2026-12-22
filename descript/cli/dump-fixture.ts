#!/usr/bin/env tsx
/**
 * dump-fixture.ts — capture a live Descript project as a clean-into-descript TEST FIXTURE,
 * in a TEXT format (no .debackup): git compresses it, it diffs line-by-line, it's inspectable.
 *
 *   dump-fixture <project|uuid> --out <dir> [--seq <name>]
 *
 * Pulls the REAL word timings from the live sequence (the answer to "where do times come
 * from" — the project itself) and writes, under <out>/sequence/:
 *
 *   combined.jsonl        the rolled-up combined sequence — one word per line
 *                         {bare, formatted, trailing, start, end, speaker}
 *   track-<scene>.jsonl   each source track's STT — same per-word shape
 *   meta.json             project / sequence / track mediaRef UUIDs + speakerIds + per-track
 *                         taus (offset/duration/mediaRefId, for seqTimeToSourceTime) + counts +
 *                         the source snapshot id. Records the live source so it can be re-pulled
 *                         or cloned for a true (live) end-to-end run.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveProject } from "../lib/doc-helpers.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import type { FormattedWord, ResolvedProject, ResolvedSequence } from "../lib/types.js";

/** Kill float-repr noise (0.8660000000000001 → 0.866) without losing real precision. */
const t6 = (n: number) => Number(n.toFixed(6));

/** The committed per-word shape — lean, readable, time-faithful. */
function wordLine(w: FormattedWord): string {
  return JSON.stringify({
    bare: w.bare,
    formatted: w.formatted,
    trailing: w.trailing,
    start: t6(w.startTime),
    end: t6(w.endTime),
    speaker: w.speaker?.speakerId ?? null,
  });
}
const toJsonl = (words: FormattedWord[]) => words.map(wordLine).join("\n") + "\n";

function pickSequence(project: ResolvedProject, name?: string): ResolvedSequence {
  const seqs = project.sequences;
  if (name) {
    const byName = seqs.find((s) => (s.mediaRef.name ?? "").toLowerCase() === name.toLowerCase());
    if (!byName) throw new Error(`no sequence "${name}" (have: ${seqs.map((s) => s.mediaRef.name).join(", ")})`);
    return byName;
  }
  return seqs.find((s) => s.tracks.length >= 2) ?? seqs[0];
}

function trackTaus(track: ResolvedSequence["tracks"][number]) {
  return track.scene.timeline.superTau.taus.map((t) => ({
    id: t.id,
    offset: t.audioSegment?.offset ?? (t as { offset?: number }).offset ?? null,
    duration: t.audioSegment?.duration ?? (t as { duration?: number }).duration ?? null,
    mediaRefId: t.audioSegment?.mediaRefId ?? null,
  }));
}

const sceneSlug = (s: string) => s.replace(/[^\w.-]+/g, "_").toLowerCase();

async function main() {
  const { positional, options } = commandFlags({ values: ["out", "seq"] });
  const target = positional[0];
  const outDir = options.out;
  if (!target || !outDir) throw new Error("usage: dump-fixture <project|uuid> --out <dir> [--seq <name>]");

  const { jwt, projectId } = await resolveProjectId(target);
  const store = new ProjectStore(jwt);
  const { project: loaded, projectInfo } = await store.load(projectId, { force: true, share: true });

  let project = resolveProject(loaded.doc);
  const seq0 = pickSequence(project, options.seq);
  rebuildSequenceFromTracks(project, seq0);
  project = resolveProject(loaded.doc);
  const seq = pickSequence(project, options.seq);

  const seqDir = path.join(outDir, "sequence");
  fs.mkdirSync(seqDir, { recursive: true });
  fs.writeFileSync(path.join(seqDir, "combined.jsonl"), toJsonl(seq.formattedWords));

  const tracks = seq.tracks.map((t, i) => {
    const scene = t.scene.name ?? t.mediaRef.name ?? `track${i}`;
    const file = `track-${sceneSlug(scene)}.jsonl`;
    fs.writeFileSync(path.join(seqDir, file), toJsonl(t.formattedWords));
    return {
      file,
      mediaRefId: t.mediaRef.id,
      name: t.mediaRef.name ?? null,
      sceneName: t.scene.name ?? null,
      speaker: t.formattedWords.find((w) => w.speaker?.speakerId)?.speaker?.speakerId ?? null,
      words: t.formattedWords.length,
      taus: trackTaus(t),
    };
  });

  fs.writeFileSync(
    path.join(seqDir, "meta.json"),
    JSON.stringify(
      {
        project: { name: projectInfo.name },
        snapshot: (projectInfo as { snapshotId?: string }).snapshotId ?? null,
        sequence: { mediaRefId: seq.mediaRef.id, name: seq.mediaRef.name ?? null, words: seq.formattedWords.length, file: "combined.jsonl" },
        tracks,
        pulledNote: "Fresh live dump. To re-pull or run live e2e: clone this project and run replace-sequence-transcript on the clone.",
      },
      null,
      2,
    ) + "\n",
  );

  store.discard(projectId);

  console.log(`✓ ${seqDir}`);
  console.log(`  project  ${projectInfo.name}  ${projectId}`);
  console.log(`  sequence ${seq.mediaRef.id}  (${seq.formattedWords.length} words → combined.jsonl)`);
  tracks.forEach((t) => console.log(`  track    ${t.sceneName ?? t.name}  ${t.mediaRefId}  spk=${t.speaker}  (${t.words} words → ${t.file})`));
}

main().catch((e: Error) => { console.error(`Fatal: ${e.message}`); process.exit(1); });
