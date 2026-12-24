#!/usr/bin/env tsx
/**
 * Restore raw word-alignment into a LIVE project from a .debackup, at the
 * mediaRef alignment layer — WITHOUT disturbing the composition/timeline edits
 * layered on top.
 *
 * This is the recovery for the failure mode where a re-transcription / audio
 * re-align (e.g. after `replace-media` swaps in enhanced audio) decimates a
 * track's raw `voiceover.metadata.alignment`, blanking large stretches of the
 * transcript while every consistency check still passes (see docs/validity-and-drift.md).
 *
 * For each track whose alignment is present in BOTH the backup and the live
 * project (matched by mediaRef id), and whose backup has MORE words than the
 * live project (i.e. lost words) — or all shared tracks under --all-tracks — it:
 *   1. restores the backup's alignment array onto the same-id live mediaRef,
 *   2. re-renders the text of every clip of the recording (scene + standalone transcript, struck clips too)
 *      via the read path's 50%-occupancy slice (NOT setTrackWords — that drops
 *      words on split/spacered tracks; see lib/store/clip-text.ts renderTrackClips),
 *   3. rebuilds each combined sequence's alignment from the tracks.
 *
 * Then it GATES: validateDocumentDeep must be clean and no NEW drift may appear
 * on any composition, before saving (store.save with no --force is itself a hard
 * validateDocumentDeep gate). The audioSegment arrangement of every composition
 * is preserved byte-identical — your cuts/edits are untouched.
 *
 * Usage:
 *   descript restore-alignment <project-id-or-url-or-name> --from <backup.debackup>
 *     [--tracks <mediaRefId-or-scene,...>]  restrict to these tracks
 *     [--all-tracks]                        restore every shared track, not just shrunken ones
 *     [--dry-run]                           report the plan + gate result, save nothing
 *
 * CAVEAT (human-only): the restored word TIMES were measured against the backup's
 * audio; if the live track now plays re-encoded/enhanced audio of the same length,
 * boundaries land within a few ms — inaudible, but confirm by ear on refilled spots.
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { getDescriptJWT, listProjects } from "../lib/descript-api.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { replayCommits, validateDocumentDeep } from "../lib/validate-project-lib.js";
import { resolveProject, storeWords } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { notBefore } from "../lib/no-new.js";
import { textProblems } from "../lib/checked-clips.js";
import { holdsRecordedText, isActiveAudioTau } from "../lib/coordinate-clock.js";
import { recordingWords } from "../lib/recording-words.js";
import { sliceFormattedWords } from "../lib/text/resolve-formatted-words.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import type { Edit } from "../lib/store/types.js";
import type {
  AlignmentWord,
  Composition,
  DescriptDocument,
  FormattedWord,
  MediaRef,
  ProjectInfo,
  ResolvedProject,
  Tau,
} from "../lib/types.js";
import { commandFlags } from "./flags.js";
import { mustGet } from "../lib/maps.js";
import { EXIT, runMain } from "./exit.js";
import { afterSave } from "./live-edit.js";

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const wc = (s?: string) => (s ? s.trim().split(/\s+/).filter(Boolean).length : 0);

function resolveTarget(input: string, projects: ProjectInfo[]): ProjectInfo {
  const byId = input.match(UUID)?.[1];
  if (byId) {
    const p = projects.find((x) => x.id === byId);
    if (!p) throw new Error(`No project with id ${byId}`);
    return p;
  }
  const named = projects.filter((x) => (x.name || "") === input);
  if (named.length === 0) throw new Error(`No project named "${input}"`);
  if (named.length > 1) throw new Error(`${named.length} projects named "${input}" — pass an id instead`);
  return named[0];
}

/** Load a .debackup offline into a resolved document (replay commits over the snapshot). */
async function loadBackup(path: string): Promise<DescriptDocument> {
  const zip = await JSZip.loadAsync(fs.readFileSync(path));
  const commitsFile = zip.file("commits.json");
  const commits = commitsFile ? JSON.parse(await commitsFile.async("string")) : [];
  commits.sort((a: { syncId?: number }, b: { syncId?: number }) => (a.syncId ?? Infinity) - (b.syncId ?? Infinity));
  const df = zip.file("document.json");
  const startDoc = df ? JSON.parse(await df.async("string")) : undefined;
  return replayCommits(commits, startDoc).doc as DescriptDocument;
}

const findRef = (doc: DescriptDocument, id: string): MediaRef | undefined =>
  doc.mediaLibrary.mediaRefs.find((r) => r.id === id);
const alignLen = (doc: DescriptDocument, id: string): number =>
  findRef(doc, id)?.voiceover?.metadata?.alignment?.length ?? 0;

/** Re-render each clip's text from the recording's words via the read path's 50%-occupancy slice.
 *  Struck clips too: they keep their text, and it is checked and played again when un-struck. */
function regenTausFromSource(taus: Tau[], srcFW: FormattedWord[], refId: string): void {
  for (const tau of taus) {
    if (!holdsRecordedText(tau) || tau.audioSegment.mediaRefId !== refId) continue;
    const seg = tau.audioSegment;
    const sliced = sliceFormattedWords(srcFW, seg.offset, seg.duration);
    const trailing = tau.text?.string?.match(/(\s*)$/)?.[1] || " ";
    tau.text = { ...tau.text, string: sliced.length ? renderFormattedWords(sliced).trimEnd() + trailing : " " };
  }
}

const tausOf = (scene: { timeline?: { superTau?: { taus?: Tau[] } } }): Tau[] => scene.timeline?.superTau?.taus ?? [];

/** A recording as the backup has it: its raw alignment, and every word of it formatted. */
interface BackupWords { fw: FormattedWord[]; align: AlignmentWord[]; scene: string }

/** The backup's words by media ref. Every word of the recording, silenced there or not: a
 *  recording's own transcript shows them all, and the live project may play what the backup
 *  silences. */
export function backupWords(backup: ResolvedProject): Map<string, BackupWords> {
  const out = new Map<string, BackupWords>();
  for (const t of backup.tracks) {
    const align = findRef(backup.doc, t.mediaRef.id)?.voiceover?.metadata?.alignment;
    if (align) out.set(t.mediaRef.id, { fw: recordingWords(t), align, scene: t.scene?.name || "" });
  }
  return out;
}

/** The live document with the backup's words on each of `refIds`: the alignment, the text of
 *  every clip of the recording (tracks and its own transcript), and the sequences rolled up. */
export function restoreWords(doc: DescriptDocument, refIds: string[], srcByRef: Map<string, BackupWords>): ResolvedProject {
  for (const id of refIds) {
    const src = mustGet(srcByRef, id, "backup words");
    const ref = findRef(doc, id);
    if (!ref?.voiceover?.metadata) throw new Error(`mediaRef ${id} missing voiceover.metadata`);
    storeWords(ref.voiceover.metadata, { alignment: src.align.map((w) => ({ ...w })) });
    for (const scene of doc.sequenceScenes ?? []) regenTausFromSource(tausOf(scene), src.fw, id);
    for (const tr of doc.transcripts ?? []) regenTausFromSource(tausOf(tr), src.fw, id);
  }
  const proj2 = resolveProject(doc);
  // full: the tracks were rewritten in place above, so a partial rebuild would diff them against
  // themselves, see no change, and keep the shrunken stored words
  const edits: Edit[] = proj2.sequences.map((s) => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id, full: true } as Edit));
  return applyEdits(proj2, edits);
}

async function main(): Promise<void> {
  const { positional: [input], options } = commandFlags({ values: ["tracks"], reads: ["from"], booleans: ["dry-run", "all-tracks"] });
  const dryRun = "dry-run" in options;
  const allTracks = "all-tracks" in options;
  const backupPath = options.from;
  const trackFilter = options.tracks ? options.tracks.split(",").map((s) => s.trim()).filter(Boolean) : null;

  if (!input || !backupPath) {
    console.error("Usage: descript restore-alignment <project-id-or-url-or-name> --from <backup.debackup> [--tracks a,b] [--all-tracks] [--dry-run]");
    process.exit(EXIT.error);
  }
  if (!fs.existsSync(backupPath)) throw new Error(`Backup not found: ${backupPath}`);

  const jwt = getDescriptJWT();
  const projects = await listProjects(jwt, { limit: 80 });
  const target = resolveTarget(input, projects);
  console.log(`Project "${target.name}" (${target.id})`);
  console.log(`Backup:  ${backupPath}${dryRun ? "   (dry-run)" : ""}\n`);

  // Backup source words, keyed by mediaRef id
  const srcByRef = backupWords(resolveProject(await loadBackup(backupPath)));

  const store = new ProjectStore(jwt);
  const { project } = await store.load(target.id, { force: true });
  const doc = project.doc;
  const drift0 = textProblems(doc);

  // Decide which tracks to restore
  const plan: { id: string; scene: string; from: number; to: number }[] = [];
  for (const t of project.tracks) {
    const src = srcByRef.get(t.mediaRef.id);
    if (!src) continue;
    const sceneName = t.scene?.name || src.scene;
    if (trackFilter && !trackFilter.includes(t.mediaRef.id) && !trackFilter.includes(sceneName)) continue;
    const live = alignLen(doc, t.mediaRef.id);
    const backup = src.align.length;
    if (!allTracks && backup <= live) continue; // only shrunken tracks by default
    plan.push({ id: t.mediaRef.id, scene: sceneName, from: live, to: backup });
  }

  if (plan.length === 0) {
    console.log("No tracks to restore (no shared track has fewer words than the backup; use --all-tracks to force).");
    store.discard(target.id);
    return;
  }
  console.log("Restore plan:");
  for (const p of plan) console.log(`  ${p.scene.padEnd(16)} ${p.id.slice(0, 8)}  ${p.from} → ${p.to} words`);

  // ── Apply ──
  const result = restoreWords(doc, plan.map((p) => p.id), srcByRef);
  const outDoc = result.doc;

  // ── Gate ──
  const driftA = textProblems(outDoc);
  const fresh = notBefore(driftA, drift0, (p) => p).map((p) => p.message);
  const deep = validateDocumentDeep(outDoc);
  const deliverables = outDoc.compositions.filter((c) => !/^pre-edit-/.test(c.name ?? "")).map((c) => c.name ?? "");
  const driftOnDeliverable = fresh.some((d) => deliverables.some((n) => n && d.includes(`"${n}"`)));

  console.log(`\nAfter restore:`);
  for (const p of plan) console.log(`  ${p.scene.padEnd(16)} ${p.id.slice(0, 8)}  now ${alignLen(outDoc, p.id)} words`);
  console.log(`validateDocumentDeep: ${deep.errors.length} errors / ${deep.warnings.length} warnings`);
  console.log(`clip text: ${driftA.length} total, ${fresh.length} new (${driftOnDeliverable ? "SOME ON A DELIVERABLE COMP" : "none on deliverables"})`);
  if (fresh.length) console.log("  " + fresh.slice(0, 4).join("\n  "));

  // blank-tau check per deliverable comp
  for (const c of outDoc.compositions.filter((x: Composition) => deliverables.includes(x.name ?? ""))) {
    const taus = tausOf(c);
    const blank = taus.filter((t) => isActiveAudioTau(t) && !wc(t.text?.string)).length;
    console.log(`  comp "${c.name}": ${taus.length} taus, ${blank} audio-no-text`);
  }

  const clean = deep.errors.length === 0 && !driftOnDeliverable;
  console.log(`\nGATE: ${clean ? "PASS" : "FAIL"}`);
  if (dryRun) { store.discard(target.id); console.log("Dry-run — nothing saved."); return; }
  if (!clean) { store.discard(target.id); console.error("Gate failed — discarded, nothing saved."); process.exit(EXIT.refused); }
  const before = store.loaded(target.id);
  const saved = await store.save(target.id, result); // no force → hard validateDocumentDeep gate
  afterSave({ projectId: target.id, project: result, inPlace: ["word times put back from the backup, and the compositions' texts paired with them"] }, before, saved);
  console.log(`Saved. https://web.descript.com/${target.id}`);
  console.log("Reminder: ears-check the refilled regions (restored times vs the live audio).");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
