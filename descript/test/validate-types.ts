#!/usr/bin/env tsx
/**
 * validate-types.ts — Runtime validation of TypeScript types against real .debackup data.
 *
 * Loads a .debackup file and checks that the document structure matches our type definitions.
 *
 * Usage:
 *   tsx test/validate-types.ts [path.debackup]
 *   tsx test/validate-types.ts                   # defaults to /tmp/test-116.debackup
 */

import fs from "node:fs";
import JSZip from "jszip";
import type {
  DescriptDocument,
  MediaRef,
  Composition,
  SequenceScene,
  AlignmentWord,
  Tau,
  Voice,
  Commit,
} from "../lib/types";

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string): void {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`  FAIL: ${msg}`);
  }
}

function assertDescriptDocument(doc: unknown): asserts doc is DescriptDocument {
  assert(doc !== null && typeof doc === "object", "doc is an object");
  const d = doc as Record<string, unknown>;
  assert(typeof d.documentVersion === "number" || typeof d.documentVersion === "string", "documentVersion is number or string");
  assert(typeof d.projectId === "string", "projectId is string");
  assert(d.mediaLibrary !== null && typeof d.mediaLibrary === "object", "mediaLibrary exists");

  const ml = d.mediaLibrary as { mediaRefs?: unknown };
  assert(Array.isArray(ml.mediaRefs), "mediaLibrary.mediaRefs is array");
}

function validateMediaRefs(refs: MediaRef[]): void {
  assert(refs.length > 0, `mediaRefs has ${refs.length} entries`);

  for (const ref of refs.slice(0, 5)) {
    assert(typeof ref.id === "string" && ref.id.length > 0, `mediaRef.id is non-empty string`);

    if (ref.voiceover?.metadata?.alignment) {
      const words = ref.voiceover.metadata.alignment;
      assert(Array.isArray(words), "alignment is array");
      if (words.length > 0) {
        validateAlignmentWord(words[0]);
      }
    }
  }

  // Check at least some refs have voiceover with alignment
  const withAlignment = refs.filter(
    (r) => r.voiceover?.metadata?.alignment && r.voiceover.metadata.alignment.length > 0
  );
  assert(withAlignment.length > 0, `${withAlignment.length} refs have alignment data`);
}

function validateAlignmentWord(w: AlignmentWord): void {
  assert(typeof w.word === "string", "alignment word.word is string");
  assert(typeof w.startTime === "number", "alignment word.startTime is number");
  assert(typeof w.endTime === "number", "alignment word.endTime is number");
  if (w.speaker) {
    assert(typeof w.speaker.speakerId === "string", "alignment word.speaker.speakerId is string");
  }
}

function validateCompositions(comps: Composition[]): void {
  assert(comps.length > 0, `${comps.length} compositions`);

  for (const comp of comps) {
    assert(typeof comp.id === "string", "composition.id is string");
    assert(comp.timeline !== undefined, "composition has timeline");
    assert(comp.timeline.superTau !== undefined, "composition has superTau");

    const taus = comp.timeline.superTau.taus;
    assert(Array.isArray(taus), "superTau.taus is array");

    if (taus.length > 0) {
      validateTau(taus[0]);
    }
  }
}

function validateTau(tau: Tau): void {
  assert(typeof tau.id === "string", "tau.id is string");
  assert(tau.text !== undefined, "tau has text");
  assert(typeof tau.text.string === "string", "tau.text.string is string");
  assert(tau.audioSegment !== undefined, "tau has audioSegment");
  assert(typeof tau.audioSegment!.offset === "number", "audioSegment.offset is number");
  assert(typeof tau.audioSegment!.duration === "number", "audioSegment.duration is number");
}

function validateSequenceScenes(scenes: SequenceScene[]): void {
  assert(scenes.length > 0, `${scenes.length} sequence scenes`);

  for (const scene of scenes.slice(0, 3)) {
    assert(typeof scene.id === "string", "scene.id is string");
    assert(scene.timeline !== undefined, "scene has timeline");
    assert(scene.timeline.superTau !== undefined, "scene has superTau");
  }
}

function validateVoices(voices: Voice[]): void {
  assert(voices.length > 0, `${voices.length} voices`);
  for (const v of voices) {
    assert(typeof v.id === "string", "voice.id is string");
    assert(typeof v.name === "string", "voice.name is string");
  }
}

function validateCommits(commits: Commit[]): void {
  assert(commits.length > 0, `${commits.length} commits`);
  for (const c of commits.slice(0, 3)) {
    assert(typeof c.ref === "string", "commit.ref is string");
    assert(typeof c.delta === "string", "commit.delta is string");
    assert(c.metadata !== undefined, "commit has metadata");
  }
}

async function main(): Promise<void> {
  const inputPath = process.argv[2] || "/tmp/test-116.debackup";

  if (!fs.existsSync(inputPath)) {
    console.error(`File not found: ${inputPath}`);
    console.error("Usage: tsx test/validate-types.ts [path.debackup]");
    process.exit(1);
  }

  console.log(`Validating types against: ${inputPath}\n`);

  const buf = fs.readFileSync(inputPath);
  const zip = await JSZip.loadAsync(buf);

  // Validate document.json
  console.log("--- Document ---");
  const docFile = zip.file("document.json");
  assert(docFile !== null, "document.json exists in backup");
  const doc = JSON.parse(await docFile!.async("string"));
  assertDescriptDocument(doc);
  console.log(`  documentVersion: ${doc.documentVersion}`);
  console.log(`  projectId: ${doc.projectId}`);

  // Media refs
  console.log("\n--- Media Refs ---");
  validateMediaRefs(doc.mediaLibrary.mediaRefs);
  console.log(`  ${doc.mediaLibrary.mediaRefs.length} total refs`);

  // Compositions
  console.log("\n--- Compositions ---");
  const comps = doc.compositions || [];
  if (comps.length > 0) {
    validateCompositions(comps);
    for (const c of comps) {
      const tauCount = c.timeline?.superTau?.taus?.length || 0;
      console.log(`  "${c.name}" — ${tauCount} taus`);
    }
  } else {
    console.log("  (no compositions)");
  }

  // Sequence scenes
  console.log("\n--- Sequence Scenes ---");
  const scenes = doc.sequenceScenes || [];
  if (scenes.length > 0) {
    validateSequenceScenes(scenes);
    console.log(`  ${scenes.length} scenes`);
  } else {
    console.log("  (no sequence scenes)");
  }

  // Voices
  console.log("\n--- Voices ---");
  const voices = doc.voices || [];
  if (voices.length > 0) {
    validateVoices(voices);
    for (const v of voices) {
      console.log(`  "${v.name}" (speaker: ${v.speakerId || "none"})`);
    }
  } else {
    console.log("  (no voices)");
  }

  // Commits
  console.log("\n--- Commits ---");
  const commitsFile = zip.file("commits.json");
  if (commitsFile) {
    const commits: Commit[] = JSON.parse(await commitsFile.async("string"));
    validateCommits(commits);
    console.log(`  ${commits.length} commits`);
  } else {
    console.log("  (no commits.json)");
  }

  // Summary
  console.log(`\n${"=".repeat(40)}`);
  console.log(`Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
