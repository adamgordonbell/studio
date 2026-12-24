#!/usr/bin/env tsx
/**
 * splitDocForCommits — generate incremental CRDT commits from a full document.
 *
 * Replicates Descript's native import flatten path (40509-import-saga.js:93-152).
 * Takes a complete document.json and produces a sequence of commits that build
 * the document incrementally, the way Descript's trimerge client expects.
 *
 * IMPORTANT: document.json in .debackup is a "light" snapshot — alignment data
 * and asset metadata are stored as sidecar files in alignmentAssets/ and assetJsons/.
 * These must be merged back before splitting, matching what Descript's AssetCoder does
 * (deobfuscated/import-path/14345-asset-coder.js + chunk-5007/55743.js:522-529).
 *
 * Order: empty doc → voices → template media refs → other media refs
 *        → scenes one by one → transcript media refs → final full doc
 *
 * Can be used as a module:
 *   import { generateCommits, mergeAlignmentAssets } from './split-doc-for-commits';
 *   const fullDoc = mergeAlignmentAssets(doc, alignmentAssets, assetJsons);
 *   const commits = generateCommits(fullDoc);
 *
 * Or as a CLI to test:
 *   tsx split-doc-for-commits.ts <input.debackup> <output.debackup>
 */

import crypto from "node:crypto";
import { COMMIT_APP } from "../commit-note.js";
import zlib from "node:zlib";
import fs from "node:fs";
import { diff as fstDiff } from "./fst-differ.js";
import JSZip from "jszip";
import { fileURLToPath } from "node:url";
import { replayCommits, validateDocumentDeep } from "./validate-project-lib.js";
import type { DescriptDocument, Commit, MediaRef, SequenceScene, AlignmentWord, WordTag } from "../types.js";
import { jsonIn } from "../zip-json.js";

// --- Delta encoding (matches deobfuscated/chunk-5007/48908.js:102-122) ---

export function encodeDelta(delta: unknown): string {
  if (delta === undefined) return "noop:";
  const json = JSON.stringify(delta);
  if (json.length > 10000) {
    const compressed = zlib.gzipSync(Buffer.from(json, "utf-8"));
    return "gzjdp1:" + compressed.toString("base64");
  }
  return "jdp1:" + json;
}

// --- Ref computation (matches deobfuscated/chunk-app/1466.js:8-14) ---

export function computeRef(baseRef: string | undefined, mergeRef: string | undefined, delta: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(JSON.stringify([baseRef, mergeRef, delta]));
  return hash
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

// --- Columnar data decoding (replicates deobfuscated/chunk-5007/56824.js) ---
// Sidecar files (alignmentAssets/) use a compact columnar format:
//   [["header1","header2",...], [val1,val2,...], [val1,val2,...], ...]
// Descript decodes these into arrays of objects at load time.

function decodeColumnar(data: unknown): unknown {
  if (!Array.isArray(data) || data.length < 1) return data;
  const header = data[0];
  if (!Array.isArray(header)) return data; // already object format
  const result: Record<string, unknown>[] = [];
  for (let i = 1; i < data.length; i++) {
    const row = data[i] as unknown[];
    const obj: Record<string, unknown> = {};
    for (let j = 0; j < header.length; j++) {
      obj[header[j] as string] = row[j];
    }
    result.push(obj);
  }
  return result;
}

// --- Alignment word decoding (replicates deobfuscated/chunk-5007/40895.js:149-207) ---
// Transforms columnar alignment words into the runtime object format:
//   { word, startTime, endTime, speaker: { speakerId }, attrs }

function decodeAlignmentWords(encoded: unknown): AlignmentWord[] | undefined {
  if (!encoded) return undefined;
  const rows = decodeColumnar(encoded);
  if (!Array.isArray(rows)) return rows as AlignmentWord[] | undefined;
  return rows.map((row: Record<string, unknown>) => {
    const { word, start, end, attrs, speakerId, startTime, endTime, speaker, tag, extra } = row;
    return {
      word: word as string,
      startTime: (startTime ?? start) as number,
      endTime: (endTime ?? end) as number,
      speaker: (speaker ?? (typeof speakerId === "string" ? { speakerId } : undefined)) as AlignmentWord["speaker"],
      attrs: (attrs ?? 0) as number,
      ...(tag ? { tag: tag as WordTag } : {}),
      ...(extra ? { extra } : {}),
    };
  });
}

// --- Alignment asset merging (replicates deobfuscated/chunk-5007/55743.js:485-529) ---
// document.json in .debackup is "light" — alignment data lives in alignmentAssets/.
// Descript's AssetCoder merges these back during import via U() and gb().
// The sidecar data is in columnar format; we decode it to match the runtime format.

/**
 * Merge alignment assets back into a document's media refs.
 * Decodes columnar format to match what Descript's commit replay produces.
 */
export function mergeAlignmentAssets(doc: DescriptDocument, alignmentAssets: Record<string, unknown>, _assetJsons: Record<string, unknown> = {}): DescriptDocument {
  if (!doc?.mediaLibrary?.mediaRefs || !alignmentAssets) return doc;

  const mergedRefs = doc.mediaLibrary.mediaRefs.map((ref) => {
    const alignmentData = alignmentAssets[ref.id] as Record<string, unknown> | undefined;

    if (!alignmentData) return ref;
    if (!ref.voiceover) return ref;

    // Decode alignment words from columnar to object format
    const alignment = decodeAlignmentWords(alignmentData.alignment);

    // Decode recognitionChunkBoundaries from columnar (56824.js:Hh)
    const recognitionChunkBoundaries = alignmentData.recognitionChunkBoundaries
      ? decodeColumnar(alignmentData.recognitionChunkBoundaries) as unknown[]
      : undefined;

    // Decode alignmentSource from columnar (56824.js:Hh)
    const alignmentSource = alignmentData.alignmentSource
      ? decodeColumnar(alignmentData.alignmentSource) as unknown[]
      : undefined;

    // Build metadata matching Ri() from chunk-5007/55743.js:393-407
    // assetJson becomes a stub URL, matching what the commit replay produces
    // (55743.js:517 — regenerateAssetJsons path uses f.$0() which creates a new-asset URL)
    const metadata = {
      voRefMetadataVersion: (alignmentData.voRefMetadataVersion as number | undefined) ?? 1,
      ...(alignment ? { alignment } : {}),
      ...(recognitionChunkBoundaries ? { recognitionChunkBoundaries } : {}),
      assetJson: { url: `new-asset:///alignment-${crypto.randomUUID().replace(/-/g, "")}.json` },
      ...(alignmentSource ? { alignmentSource } : {}),
    };

    return {
      ...ref,
      voiceover: { ...ref.voiceover, metadata },
    };
  });

  return {
    ...doc,
    mediaLibrary: { ...doc.mediaLibrary, mediaRefs: mergedRefs },
  };
}

/**
 * Read alignment assets and asset JSONs from a JSZip instance.
 * Returns { alignmentAssets, assetJsons } maps keyed by mediaRef ID.
 */
export async function readAlignmentAssetsFromZip(zip: JSZip): Promise<{ alignmentAssets: Record<string, unknown>; assetJsons: Record<string, unknown> }> {
  const alignmentAssets: Record<string, unknown> = {};
  const assetJsons: Record<string, unknown> = {};

  for (const [filePath, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;

    if (filePath.startsWith("alignmentAssets/")) {
      const id = filePath.replace("alignmentAssets/", "").replace(".json", "");
      try {
        alignmentAssets[id] = JSON.parse(await entry.async("string"));
      } catch (e) {
        console.warn(`Failed to parse alignmentAsset ${id}:`, (e as Error).message);
      }
    }

    // assetJsons without .json extension contain the full asset metadata
    if (filePath.startsWith("assetJsons/") && !filePath.endsWith(".json")) {
      const id = filePath.replace("assetJsons/", "");
      try {
        assetJsons[id] = JSON.parse(await entry.async("string"));
      } catch (e) {
        console.warn(`Failed to parse assetJson ${id}:`, (e as Error).message);
      }
    }
  }

  return { alignmentAssets, assetJsons };
}

// --- Media ref classification (from deobfuscated/chunk-5007/7896.js) ---

function isTranscriptMediaRef(ref: MediaRef): boolean {
  // Transcript media refs have voiceover data and audio but no trackSceneIds.
  // They represent the raw imported audio files with transcription.
  return (
    ref.voiceover !== undefined &&
    ref.audio !== undefined &&
    !ref.audio.trackSceneIds
  );
}

function isTemplateMediaRef(ref: MediaRef): boolean {
  // Template/global refs: brand kit, cloud library, avatars, fonts
  if (ref.isGlobalAsset) return true;
  const src = ref.source;
  if (!src) return false;
  return (
    src === "font" ||
    src === "avatar" ||
    src.startsWith("cloudLibrary_") ||
    src.startsWith("brandKit_")
  );
}

// --- Create minimal initial document ---

function createMinimalDocument(fullDoc: DescriptDocument): DescriptDocument {
  // Matches deobfuscated/import-path/63782-document-parser.js:179-259
  // Start with the structural skeleton that Descript expects.
  return {
    documentVersion: fullDoc.documentVersion,
    mediaLibrary: { mediaRefs: [] },
    highlighters: fullDoc.highlighters || [],
    rootFolder: fullDoc.rootFolder || { id: crypto.randomUUID(), name: "Root folder", items: [], type: "folder" },
    rootCompositionFolder: fullDoc.rootCompositionFolder,
    rootMediaFileFolder: fullDoc.rootMediaFileFolder,
    rootSceneFolder: fullDoc.rootSceneFolder || { id: crypto.randomUUID(), name: "Folder", items: [] },
    rootMediaFolder: fullDoc.rootMediaFolder || { id: crypto.randomUUID(), name: "Folder", items: [] },
    projectId: fullDoc.projectId,
    compositions: [],
    transcripts: [],
    pinScenes: [],
    sequenceScenes: [],
    restorableScenes: [],
    voices: fullDoc.voices || [],
    isTutorial: fullDoc.isTutorial || false,
    settings: fullDoc.settings || {},
    validity: fullDoc.validity || { version: 3, isAlignmentValid: true },
    model: fullDoc.model || {},
    isStoryboard: fullDoc.isStoryboard || false,
    // Preserve any extra top-level fields from the original
    ...(fullDoc.format !== undefined ? { format: fullDoc.format } : {}),
    ...(fullDoc.clientId !== undefined ? { clientId: fullDoc.clientId } : {}),
    ...(fullDoc.clientName !== undefined ? { clientName: fullDoc.clientName } : {}),
    ...(fullDoc.clientOS !== undefined ? { clientOS: fullDoc.clientOS } : {}),
  };
}

// --- splitDocForCommits generator (40509-import-saga.js:93-152) ---

export function* splitDocForCommits(fullDoc: DescriptDocument): Generator<DescriptDocument> {
  // 1. Start with minimal doc + voices
  let doc = createMinimalDocument(fullDoc);
  yield doc;

  // 2. Categorize media refs
  const transcriptMediaRefs: MediaRef[] = [];
  const templateMediaRefs: MediaRef[] = [];
  const otherMediaRefs: MediaRef[] = [];

  for (const ref of fullDoc.mediaLibrary?.mediaRefs || []) {
    if (isTranscriptMediaRef(ref)) {
      transcriptMediaRefs.push(ref);
    } else if (isTemplateMediaRef(ref)) {
      templateMediaRefs.push(ref);
    } else {
      otherMediaRefs.push(ref);
    }
  }

  // 3. Add template media refs one by one
  for (const ref of templateMediaRefs) {
    doc = { ...doc, mediaLibrary: { ...doc.mediaLibrary, mediaRefs: [...doc.mediaLibrary.mediaRefs, ref] } };
    yield doc;
  }

  // 4. Add other media refs one by one
  for (const ref of otherMediaRefs) {
    doc = { ...doc, mediaLibrary: { ...doc.mediaLibrary, mediaRefs: [...doc.mediaLibrary.mediaRefs, ref] } };
    yield doc;
  }

  // 5. Add sequence scenes one by one
  const scenesAccumulator: SequenceScene[] = [];
  for (const scene of fullDoc.sequenceScenes || []) {
    scenesAccumulator.push(scene);
    doc = { ...doc, sequenceScenes: [...scenesAccumulator] };
    yield doc;
  }

  // 6. Ensure full scenes array matches original
  if (fullDoc.sequenceScenes) {
    doc = { ...doc, sequenceScenes: fullDoc.sequenceScenes };
    yield doc;
  }

  // 7. Add transcript media refs one by one
  for (const ref of transcriptMediaRefs) {
    doc = { ...doc, mediaLibrary: { ...doc.mediaLibrary, mediaRefs: [...doc.mediaLibrary.mediaRefs, ref] } };
    yield doc;
  }

  // 8. Final: full original doc with accumulated media library
  doc = { ...fullDoc, mediaLibrary: doc.mediaLibrary };
  yield doc;
}

// --- Generate commits from document snapshots ---

export function generateCommits(fullDoc: DescriptDocument): Commit[] {
  const storeId = crypto.randomUUID();
  const clientId = crypto.randomUUID();
  const commits: Commit[] = [];
  let prevDoc: DescriptDocument | undefined = undefined;
  let lastRef: string | undefined = undefined;

  for (const snapshot of splitDocForCommits(fullDoc)) {
    const delta = fstDiff(prevDoc, snapshot);
    if (delta === undefined && prevDoc !== undefined) {
      // No change — skip
      continue;
    }

    const deltaStr = encodeDelta(delta);
    const ref = computeRef(lastRef, undefined, deltaStr);
    const syncId = commits.length + 1;

    commits.push({
      ref,
      ...(lastRef ? { baseRef: lastRef } : {}),
      delta: deltaStr,
      syncId,
      metadata: {
        edit: { message: "Duplicating from project" },
        app: COMMIT_APP,
        client: {
          id: clientId,
          timestamp: new Date().toISOString(),
          storeId,
          index: syncId,
          timeOffset: 0,
        },
      },
    });

    prevDoc = snapshot;
    lastRef = ref;
  }

  return commits;
}

// --- CLI ---

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  async function main() {
    const [inputPath, outputPath] = process.argv.slice(2);
    if (!inputPath) {
      console.error("Usage: tsx split-doc-for-commits.ts <input.debackup> [output.debackup]");
      console.error("  Without output: prints commit summary");
      console.error("  With output: writes new .debackup with generated commits");
      process.exit(1);
    }

    const buf = fs.readFileSync(inputPath);
    const zip = await JSZip.loadAsync(buf);
    let doc = await jsonIn<DescriptDocument>(zip, "document.json");

    // Merge alignment assets from backup (document.json is a "light" snapshot)
    const { alignmentAssets, assetJsons } = await readAlignmentAssetsFromZip(zip);
    const alignmentCount = Object.keys(alignmentAssets).length;
    const assetJsonCount = Object.keys(assetJsons).length;
    if (alignmentCount > 0 || assetJsonCount > 0) {
      console.log(`Merging sidecar data: ${alignmentCount} alignment assets, ${assetJsonCount} asset JSONs`);
      doc = mergeAlignmentAssets(doc, alignmentAssets, assetJsons);
    }

    console.log(`Document: ${doc.documentVersion}, ${doc.compositions?.length || 0} compositions, ${doc.sequenceScenes?.length || 0} scenes`);
    console.log(`Media refs: ${doc.mediaLibrary?.mediaRefs?.length || 0}`);

    // Verify alignment data is present after merge
    const refsWithAlignment = (doc.mediaLibrary?.mediaRefs || []).filter(
      (r) => r.voiceover?.metadata?.alignment
    ).length;
    console.log(`Media refs with alignment: ${refsWithAlignment}`);

    const commits = generateCommits(doc);
    console.log(`\nGenerated ${commits.length} commits:`);
    for (const c of commits) {
      const deltaLen = c.delta?.length || 0;
      const compressed = c.delta?.startsWith("gzjdp1");
      console.log(`  ${c.syncId}. ref=${c.ref.substring(0, 12)} base=${c.baseRef?.substring(0, 12) || 'none'} delta=${deltaLen}ch${compressed ? ' (gz)' : ''}`);
    }

    // Validate by replaying
    console.log("\nValidating by replay...");
    const replay = replayCommits(commits);
    if (replay.errors.length > 0) {
      console.log("REPLAY ERRORS:");
      replay.errors.forEach((e) => console.log("  " + e));
    } else {
      console.log(`Replay OK: ${replay.appliedCount} commits, document has:`);
      const rd = replay.doc as DescriptDocument;
      console.log(`  compositions: ${rd.compositions?.length || 0}`);
      console.log(`  sequenceScenes: ${rd.sequenceScenes?.length || 0}`);
      console.log(`  mediaRefs: ${rd.mediaLibrary?.mediaRefs?.length || 0}`);
      console.log(`  voices: ${rd.voices?.length || 0}`);

      // Deep validation — catches issues that would crash Descript
      const deepResult = validateDocumentDeep(rd);
      if (deepResult.errors.length > 0) {
        console.log("\nDEEP VALIDATION ERRORS (will crash in Descript):");
        deepResult.errors.forEach((e) => console.log("  " + e));
        process.exit(1);
      }
      if (deepResult.warnings.length > 0) {
        deepResult.warnings.forEach((w: string) => console.log("  WARN: " + w));
      }
      const alRefs = (rd.mediaLibrary?.mediaRefs || []).filter(
        (r) => r.voiceover?.metadata?.alignment
      ).length;
      console.log(`  alignment: ${alRefs} refs with alignment data`);
      console.log("  Deep validation: OK");
    }

    if (outputPath) {
      zip.file("commits.json", JSON.stringify(commits));
      // Clean backup metadata
      if (zip.file("branchLogs.json")) zip.remove("branchLogs.json");
      const backupFile = zip.file("backup.json");
      if (backupFile) {
        const backup = JSON.parse(await backupFile.async("string"));
        delete backup.commitRef;
        zip.file("backup.json", JSON.stringify(backup));
      }
      const outBuf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
      fs.writeFileSync(outputPath, outBuf);
      console.log(`\nWritten: ${outputPath} (${outBuf.length} bytes, ${commits.length} commits)`);
    }
  }

  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
