#!/usr/bin/env tsx
/**
 * Print structured details of a Descript project, mirroring the UI layout.
 *
 * Usage:
 *   descript info <project-id>        # live project
 *   descript info <path.debackup>     # backup file
 */

import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { getDescriptJWT, api, assertSparseGraph } from "../lib/descript-api.js";
import { applyDelta } from "../lib/validate-project-lib.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type {
  DescriptDocument,
  ProjectInfo,
  SparseGraph,
  Tau,
  AlignmentWord,
  ResolvedComposition,
} from "../lib/types.js";

function fmt(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m${s.toFixed(1)}s` : `${s.toFixed(1)}s`;
}

function tauDuration(taus: Tau[]): number {
  // Rendered (output-clock) duration — a sped tau plays in duration/speed.
  return taus.reduce((sum, t) => sum + (t.audioSegment?.duration ?? 0) / (t.audioSegment?.speed || 1), 0);
}

/** Get unique speakers from alignment, resolved to voice names. */
function speakerSummary(alignment: AlignmentWord[], voiceMap: Map<string, string>): string[] {
  const ids = new Set<string>();
  for (const w of alignment) {
    if (w.speaker?.speakerId) ids.add(w.speaker.speakerId);
  }
  return [...ids].map((id) => voiceMap.get(id) || id.substring(0, 8));
}

async function loadFromBackup(filePath: string): Promise<{ doc: DescriptDocument; name: string }> {
  const buf = fs.readFileSync(filePath);
  const zip = await JSZip.loadAsync(buf);

  const docFile = zip.file("document.json");
  if (!docFile) throw new Error("No document.json in backup");
  const doc = JSON.parse(await docFile.async("string")) as DescriptDocument;

  const projFile = zip.file("project.json");
  let name = path.basename(filePath, ".debackup");
  if (projFile) {
    const proj = JSON.parse(await projFile.async("string"));
    name = proj.name || name;
  }

  return { doc, name };
}

async function loadFromApi(projectId: string): Promise<{ doc: DescriptDocument; name: string }> {
  const jwt = getDescriptJWT();
  const project = await api<ProjectInfo>("GET", `/projects/${projectId}`, null, jwt);
  const graph = await api<SparseGraph>(
    "GET",
    `/projects/${projectId}/collab/sparse_graph`,
    null,
    jwt
  );
  assertSparseGraph(graph, `GET /projects/${projectId}/collab/sparse_graph`);

  let doc: unknown;
  if (graph.snapshot) {
    doc = await api<unknown>(
      "GET",
      `/snapshots/${graph.snapshot.id}?project=${projectId}`,
      null,
      jwt
    );
  }
  for (const commit of graph.commits || []) {
    const c = commit;
    const delta = c.delta || c.graph?.delta;
    doc = applyDelta(doc, delta);
  }
  if (!doc) throw new Error("No document produced");

  return { doc: doc as DescriptDocument, name: project.name || projectId };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const input = args.find((a) => !a.startsWith("--"));

  if (!input) {
    console.error("Usage: descript info <project-id | path.debackup>");
    process.exit(1);
  }

  const isFile = fs.existsSync(input) && input.endsWith(".debackup");
  const isProjectId = /^[0-9a-f-]{36}$/.test(input);
  const urlMatch = input.match(/([0-9a-f-]{36})/);
  const projectId = isProjectId ? input : urlMatch?.[1];

  let doc: DescriptDocument;
  let name: string;

  if (isFile) {
    ({ doc, name } = await loadFromBackup(input));
  } else if (projectId) {
    ({ doc, name } = await loadFromApi(projectId));
  } else {
    console.error(`Not a valid .debackup file or project ID: ${input}`);
    process.exit(1);
  }

  const resolved = resolveProject(doc);
  const voiceMap = resolved.voiceMap.byId;

  // ─── Header ──────────────────────────────────────────────────────────────
  console.log(`\n${name}`);
  console.log("─".repeat(name.length));
  // The id we were ASKED about, not doc.projectId. A clone's document carries the SOURCE
  // project's id (nothing rewrites it, and no write path reads it — commits go to the id the
  // caller passed), so printing the embedded one made `info <clone>` display the real
  // project's id: exactly the field you check before running an edit against a clone.
  console.log(`Project ID: ${projectId ?? doc.projectId}`);
  if (projectId && doc.projectId && doc.projectId !== projectId) {
    console.log(`  (document was copied from project ${doc.projectId})`);
  }

  // ─── Files (mirrors Descript's Files panel) ──────────────────────────────
  console.log(`\nFiles`);

  if (resolved.sequences.length > 0) {
    console.log(`  Sequences`);
    for (const seq of resolved.sequences) {
      const seqName = seq.mediaRef.displayName || seq.mediaRef.name || "Sequence";
      const speakers = speakerSummary(seq.alignment, voiceMap);
      console.log(`    ${seqName}  ${fmt(seq.mediaRef.audio?.duration ?? 0)}  ${seq.tracks.length} tracks  ${seq.alignment.length} words`);
      if (speakers.length > 0) {
        console.log(`      voices: ${speakers.join(", ")}`);
      }

      for (const track of seq.tracks) {
        const label = track.scene.name || track.mediaRef.displayName || track.mediaRef.name || track.mediaRef.id.substring(0, 8);
        const dur = track.mediaRef.audio?.duration ?? tauDuration(track.scene.timeline?.superTau?.taus || []);
        const hasVideo = !!track.mediaRef.video;
        const trackSpeakers = speakerSummary(track.alignment, voiceMap);
        console.log(`    ${label}  ${fmt(dur)}${hasVideo ? "  video" : ""}  ${track.alignment.length} words`);
        if (trackSpeakers.length > 0) {
          console.log(`      voices: ${trackSpeakers.join(", ")}`);
        }
      }
    }
  }

  // Standalone media files (not part of a sequence)
  if (resolved.standaloneMedia.length > 0) {
    for (const ref of resolved.standaloneMedia) {
      const label = ref.displayName || ref.name || ref.source || ref.id.substring(0, 8);
      const dur = ref.audio?.duration;
      const hasVideo = !!ref.video;
      const parts = [label];
      if (dur) parts.push(fmt(dur));
      if (hasVideo) parts.push("video");
      if (ref.voiceover?.metadata?.alignment?.length) {
        parts.push(`${ref.voiceover.metadata.alignment.length} words`);
        const speakers = speakerSummary(ref.voiceover.metadata.alignment, voiceMap);
        if (speakers.length > 0) parts.push(`voices: ${speakers.join(", ")}`);
      }
      console.log(`  ${parts.join("  ")}`);
    }
  }

  // ─── Compositions ────────────────────────────────────────────────────────
  if (resolved.compositions.length > 0) {
    console.log(`\nCompositions`);
    for (const rc of resolved.compositions) {
      printComposition(rc);
    }
  }

  console.log("");
}

function printComposition(rc: ResolvedComposition): void {
  const comp = rc.composition;
  const parts: string[] = [comp.name || "Untitled"];
  parts.push(fmt(rc.duration));
  if (comp.isVideo) {
    if (comp.videoMetadata) {
      parts.push(`${comp.videoMetadata.width}x${comp.videoMetadata.height}`);
      const fps = comp.videoMetadata.framerateNumerator / comp.videoMetadata.framerateDenominator;
      parts.push(`${fps}fps`);
    }
    parts.push("video");
  }
  console.log(`  ${parts.join("  ")}`);

  // Show which sources the composition references — collapse many standalone files
  const seqRefs: string[] = [];
  const fileRefs: string[] = [];
  for (const [refId, ref] of rc.sourceRefs) {
    const label = ref.displayName || ref.name || ref.source || refId.substring(0, 8);
    if (ref.audio?.trackSceneIds?.length) {
      seqRefs.push(label);
    } else {
      fileRefs.push(label);
    }
  }
  for (const label of seqRefs) console.log(`    source: ${label} (sequence)`);
  if (fileRefs.length <= 3) {
    for (const label of fileRefs) console.log(`    source: ${label}`);
  } else {
    for (const label of fileRefs.slice(0, 2)) console.log(`    source: ${label}`);
    console.log(`    ... and ${fileRefs.length - 2} more files`);
  }

  // Tau breakdown: audio-backed vs text-only (script clips with no audioSegment).
  // Text-only taus render as silent text in Descript — surfacing the count here
  // makes them visible without round-tripping the whole composition.
  const taus = rc.taus || [];
  if (taus.length > 0) {
    let audio = 0;
    let textOnly = 0;
    let spacer = 0;
    for (const t of taus) {
      if (t.audioSegment) audio++;
      else if ((t.text?.string ?? "").trim().length === 0) spacer++;
      else textOnly++;
    }
    const tauParts = [`${taus.length} taus`, `${audio} audio`];
    if (textOnly > 0) tauParts.push(`${textOnly} text-only`);
    if (spacer > 0) tauParts.push(`${spacer} spacer`);
    console.log(`    ${tauParts.join(", ")}`);
  }

  // Track components
  const tl = comp.timeline;
  const details: string[] = [];
  if (tl.cards?.components?.length) details.push(`${tl.cards.components.length} cards`);
  if (tl.noAudioTrack?.components?.length) details.push(`${tl.noAudioTrack.components.length} markers`);
  if (details.length > 0) console.log(`    ${details.join(", ")}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
