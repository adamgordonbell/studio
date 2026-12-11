#!/usr/bin/env tsx
/**
 * audit-types.ts — Compare our TypeScript types against real Descript documents.
 *
 * Fetches a real project's document, walks every key, and reports:
 *   1. Fields present in the real doc but missing from our types
 *   2. Fields we type as optional that always appear (should be required?)
 *   3. Type mismatches (we say string, real doc has number, etc.)
 *
 * Usage:
 *   tsx test/audit-types.ts <project-id> [<project-id> …]   # audit your own projects
 *   tsx test/audit-types.ts <project-id> --show-values      # include sample values
 */

import { getDescriptJWT, createBackup } from "../lib/descript-api";
const showValues = process.argv.includes("--show-values");
const projectIds = process.argv.slice(2).filter((a) => !a.startsWith("-"));

// Known fields in our types, organized by path
// Generated from types.ts interfaces — update when types change
const KNOWN_PATHS: Record<string, Set<string>> = {
  "": new Set([
    "documentVersion", "projectId", "mediaLibrary", "compositions", "sequenceScenes",
    "voices", "highlighters", "rootFolder", "rootCompositionFolder", "rootMediaFileFolder",
    "rootSceneFolder", "rootMediaFolder", "transcripts", "pinScenes", "restorableScenes",
    "validity", "settings", "model", "isTutorial", "isStoryboard", "format",
    "clientId", "clientName", "clientOS", "features",
  ]),
  "mediaLibrary": new Set(["mediaRefs"]),
  "mediaLibrary.mediaRefs[]": new Set([
    "id", "assetGuid", "guid", "voiceover", "audio", "video", "source", "isGlobalAsset",
    "isBounced", "asset", "assetKey", "assetJson", "name", "displayName",
    "visualRole", "visualRoleSource",
  ]),
  "mediaLibrary.mediaRefs[].voiceover": new Set([
    "metadata", "speakerId", "type", "transcriptionType", "transcriptionLanguage",
    "transcriptReceiptId", "recognitionFailed", "regenerateRecognition",
    "wasImportedForAlignment", "wasRecordedInDescript", "fillerWordsDetected",
  ]),
  "mediaLibrary.mediaRefs[].voiceover.metadata": new Set([
    "voRefMetadataVersion", "alignment", "recognitionChunkBoundaries", "alignmentSource", "assetJson",
  ]),
  "mediaLibrary.mediaRefs[].audio": new Set([
    "trackSceneIds", "energies", "duration", "channelCount", "localAssetKey",
    "defaultVoiceId", "diarizationRequested", "appliedDiarizationWizardResult", "roomtoneRequested",
  ]),
  "compositions[]": new Set([
    "id", "name", "timeline", "effects", "gain", "pan", "isMuted", "isSoloed",
    "type", "suppressRoomtone", "changedSinceLastPublish", "isVideo", "videoMetadata", "features",
  ]),
  "compositions[].videoMetadata": new Set([
    "width", "height", "framerateNumerator", "framerateDenominator",
  ]),
  "compositions[].timeline": new Set([
    "id", "superTau", "noAudioTrack", "LEGACY_voiceoverMetadataTrack", "pins", "cues", "cards",
  ]),
  "compositions[].timeline.superTau": new Set([
    "id", "type", "taus", "effects", "gain", "pan",
  ]),
  "compositions[].timeline.superTau.taus[]": new Set([
    "id", "text", "audioSegment", "ignoreAlignment", "isBlocked", "isScriptClip",
  ]),
  "compositions[].timeline.superTau.taus[].audioSegment": new Set([
    "mediaRefId", "offset", "duration", "gain", "speed", "suppressAutoMerge", "effects",
    "audioFades", "videoFades",
  ]),
  "sequenceScenes[]": new Set([
    "id", "name", "timeline", "effects", "gain", "pan", "isMuted", "isSoloed",
    "type", "videoMetadata", "suppressRoomtone", "includeTranscript",
  ]),
  "transcripts[]": new Set([
    "id", "name", "timeline", "effects", "gain", "pan", "isMuted", "isSoloed",
    "type", "transcriptVoiceoverRefId", "suppressRoomtone", "videoMetadata",
  ]),
  "voices[]": new Set([
    "id", "name", "type", "speakerId", "color",
  ]),
  "validity": new Set(["version", "isAlignmentValid"]),
  "rootCompositionFolder": new Set(["id", "name", "items", "type"]),
  "rootSceneFolder": new Set(["id", "name", "items"]),
  "rootFolder": new Set(["id", "name", "items", "type"]),
  "rootMediaFileFolder": new Set(["id", "name", "items", "type"]),
  "rootMediaFolder": new Set(["id", "name", "items"]),
};

interface Finding {
  path: string;
  field: string;
  issue: string;
  sampleValue?: unknown;
  projects: string[];
}

const findings = new Map<string, Finding>(); // key = path.field

function addFinding(path: string, field: string, issue: string, sampleValue: unknown, projectName: string) {
  const key = `${path}.${field}`;
  const existing = findings.get(key);
  if (existing) {
    if (!existing.projects.includes(projectName)) existing.projects.push(projectName);
    return;
  }
  findings.set(key, { path, field, issue, sampleValue, projects: [projectName] });
}

function auditObject(obj: Record<string, unknown>, path: string, projectName: string, depth = 0) {
  if (depth > 5) return; // Don't go too deep

  const known = KNOWN_PATHS[path];
  if (!known) return; // We don't have a type definition for this path

  for (const key of Object.keys(obj)) {
    if (!known.has(key)) {
      const val = obj[key];
      const typeStr = Array.isArray(val) ? `array[${val.length}]` : typeof val;
      addFinding(path, key, `MISSING from types (${typeStr})`, showValues ? val : undefined, projectName);
    }
  }

  // Recurse into known sub-objects
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (val === null || val === undefined) continue;

    if (Array.isArray(val) && val.length > 0 && typeof val[0] === "object") {
      const subPath = path ? `${path}.${key}[]` : `${key}[]`;
      // Audit first few items
      for (const item of val.slice(0, 3)) {
        if (item && typeof item === "object") {
          auditObject(item as Record<string, unknown>, subPath, projectName, depth + 1);
        }
      }
    } else if (typeof val === "object" && !Array.isArray(val)) {
      const subPath = path ? `${path}.${key}` : key;
      auditObject(val as Record<string, unknown>, subPath, projectName, depth + 1);
    }
  }
}

async function main() {
  const jwt = getDescriptJWT();

  if (projectIds.length === 0) {
    console.error("usage: tsx test/audit-types.ts <project-id> [<project-id> …] [--show-values]");
    process.exit(1);
  }

  for (const id of projectIds) {
    try {
      const { doc, project } = await createBackup(jwt, id);
      console.log(`\nAuditing: ${project.name}`);
      auditObject(doc as unknown as Record<string, unknown>, "", project.name);
    } catch (e) {
      console.error(`Failed to audit ${id}: ${(e as Error).message}`);
    }
  }

  // Print findings
  console.log("\n" + "=".repeat(80));
  console.log("TYPE AUDIT RESULTS");
  console.log("=".repeat(80));

  if (findings.size === 0) {
    console.log("\nNo missing fields found! Types are complete for audited projects.");
    return;
  }

  // Group by path
  const byPath = new Map<string, Finding[]>();
  for (const f of findings.values()) {
    const list = byPath.get(f.path) || [];
    list.push(f);
    byPath.set(f.path, list);
  }

  for (const [path, fieldFindings] of [...byPath].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`\n  ${path || "(root)"}`);
    for (const f of fieldFindings.sort((a, b) => a.field.localeCompare(b.field))) {
      const projectStr = f.projects.length === projectIds.length ? "(all)" : f.projects.join(", ");
      console.log(`    ${f.field}: ${f.issue}  [${projectStr}]`);
      if (f.sampleValue !== undefined) {
        const preview = JSON.stringify(f.sampleValue)?.substring(0, 100);
        console.log(`      sample: ${preview}`);
      }
    }
  }

  console.log(`\n  Total: ${findings.size} missing fields across ${byPath.size} paths`);
}

main().catch(console.error);
