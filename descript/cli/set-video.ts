#!/usr/bin/env tsx
/**
 * set-video.ts — Flip a project between audio and video.
 *
 * Descript decides "is this a video project" per composition (`isVideo`), but a
 * composition only renders picture when the refs behind it say they have one. The
 * full shape, taken from a UI-built video project (2026-09-03):
 *
 *   mediaRef.video               { width, height, framerateNumerator, framerateDenominator, duration }
 *                                — on the SOURCE refs and on the COMBINED sequence ref (which has no
 *                                  asset of its own; Descript renders it through trackSceneIds)
 *   sequenceScene.videoMetadata  { width, height, framerateNumerator, framerateDenominator }
 *   transcript.videoMetadata     { …same…, duration }
 *   composition.isVideo = true + composition.videoMetadata { width, height, framerateNumerator, framerateDenominator }
 *
 * create-project.ts builds every project audio-only (`isVideo: false`, no video blocks) even
 * when the upload is an mp4. This stamps the four spots after the fact. `--off` strips them.
 *
 * A fifth spot, per card: a composition renders picture only through its cards' `layers`
 * (the UI adds one when you set a card's scene to the camera; a card without one plays
 * sound over black). `build` fills them itself on a video project; this fills any card
 * still without one, idempotently (`fillVideoCardLayers`), so a composition built before
 * the flip shows picture too. Found on a real video project, 2026-09-25.
 *
 * Usage:
 *   tsx cli/set-video.ts <project> [--from <file.mp4>] [--width W --height H --fps N[/D]] [--scene <name>] [--dry-run] [--off]
 *
 * Dimensions come from `--from` (ffprobe), else explicit flags, else 1920x1080 @ 30/1.
 * `--scene` names the camera track whose picture the cards show (id, name, or a name
 * fragment; ambiguous → the scenes are listed). Default: the first scene carrying video
 * (`pickVideoScene`, shared with `build` and the apply-edits card healer).
 */

import { execSync } from "node:child_process";
import { ProjectStore } from "../lib/store/project-store.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { fillVideoCardLayers, pickVideoScene } from "../lib/script-convert.js";
import { resolveProjectId } from "./shared.js";
import type { DescriptDocument } from "../lib/types.js";
import { finishLiveEdit } from "./live-edit.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

interface VideoDims { width: number; height: number; framerateNumerator: number; framerateDenominator: number }

function probe(file: string): VideoDims {
  const out = execSync(
    `ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate -of json "${file}"`,
    { encoding: "utf8" },
  );
  const s = JSON.parse(out).streams?.[0];
  if (!s) throw new Error(`no video stream in ${file}`);
  const [n, d] = String(s.r_frame_rate).split("/").map(Number);
  return { width: s.width, height: s.height, framerateNumerator: n, framerateDenominator: d || 1 };
}

function parseArgs(argv: string[]) {
  const opts: { project?: string; from?: string; scene?: string; width?: number; height?: number; fps?: string; dryRun: boolean; off: boolean } = { dryRun: false, off: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--from") opts.from = argv[++i];
    else if (a === "--scene") opts.scene = argv[++i];
    else if (a === "--width") opts.width = Number(argv[++i]);
    else if (a === "--height") opts.height = Number(argv[++i]);
    else if (a === "--fps") opts.fps = argv[++i];
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--off") opts.off = true;
    else if (!a.startsWith("--") && !opts.project) opts.project = a;
  }
  return opts;
}

/** Stamp (or strip) the video blocks. Returns a human summary. Pure on `doc`. `scene` names
 *  the track scene whose picture the cards show (id / name / name fragment); default = the
 *  shared `pickVideoScene` pick, the first scene carrying video. */
export function applyVideoFlags(doc: DescriptDocument, dims: VideoDims | null, scene?: string): string[] {
  const lines: string[] = [];
  for (const m of doc.mediaLibrary?.mediaRefs ?? []) {
    if (!m.audio) continue; // no audio → not a media ref we stamp (script/global assets)
    if (dims) {
      m.video = { ...dims, duration: m.audio.duration };
      lines.push(`mediaRef ${m.id.slice(0, 8)} video ← ${dims.width}x${dims.height} @ ${dims.framerateNumerator}/${dims.framerateDenominator}, ${m.audio.duration.toFixed(1)}s`);
    } else if (m.video) {
      delete m.video;
      lines.push(`mediaRef ${m.id.slice(0, 8)} video ✗`);
    }
  }
  for (const s of doc.sequenceScenes ?? []) {
    if (dims) { s.videoMetadata = { ...dims }; lines.push(`sequence "${s.name ?? s.id.slice(0, 8)}" videoMetadata ←`); }
    else if (s.videoMetadata) { delete s.videoMetadata; lines.push(`sequence "${s.name ?? s.id.slice(0, 8)}" videoMetadata ✗`); }
  }
  for (const t of doc.transcripts ?? []) {
    const ref = (doc.mediaLibrary?.mediaRefs ?? []).find((m) => m.id === t.transcriptVoiceoverRefId);
    if (dims) { t.videoMetadata = { ...dims, ...(ref?.audio ? { duration: ref.audio.duration } : {}) }; lines.push(`transcript ${t.id.slice(0, 8)} videoMetadata ←`); }
    else if (t.videoMetadata) { delete t.videoMetadata; lines.push(`transcript ${t.id.slice(0, 8)} videoMetadata ✗`); }
  }
  // The track scene whose picture the cards show — the one resolver every command shares
  // (set-video, build, apply-edits). One camera → one scene; with several, pass --scene.
  const cam = dims ? pickVideoScene(doc, scene) : undefined;
  for (const c of doc.compositions ?? []) {
    if (dims) {
      c.isVideo = true; c.videoMetadata = { ...dims };
      const filled = cam ? fillVideoCardLayers(c, cam.id, { source: cam.videoMetadata }) : 0;
      lines.push(`composition "${c.name}" isVideo=true videoMetadata ←${cam && filled ? ` +${filled} card layer(s) ← scene "${cam.name ?? cam.id.slice(0, 8)}"` : ""}`);
    }
    else { c.isVideo = false; delete c.videoMetadata; lines.push(`composition "${c.name}" isVideo=false`); }
  }
  return lines;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.project) {
    console.error("Usage: tsx cli/set-video.ts <project> [--from <file.mp4>] [--width W --height H --fps N[/D]] [--scene <name>] [--dry-run] [--off]");
    process.exit(1);
  }
  let dims: VideoDims | null = null;
  if (!opts.off) {
    if (opts.from) dims = probe(opts.from);
    else {
      const [n, d] = (opts.fps ?? "30/1").split("/").map(Number);
      dims = { width: opts.width ?? 1920, height: opts.height ?? 1080, framerateNumerator: n, framerateDenominator: d || 1 };
    }
  }

  const { jwt, projectId } = await resolveProjectId(opts.project);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !!opts.dryRun, force: false });
  const store = new ProjectStore(jwt);
  console.log(`\n1. Fetching project${opts.dryRun ? " (read-only)" : ""}...`);
  const { project, projectInfo } = await store.load(projectId);
  console.log(`   Project: "${projectInfo.name}"`);

  console.log(`\n2. ${dims ? `Stamping video ${dims.width}x${dims.height} @ ${dims.framerateNumerator}/${dims.framerateDenominator}` : "Stripping video"}...`);
  for (const l of applyVideoFlags(project.doc, dims, opts.scene)) console.log(`   ${l}`);

  if (!(await finishLiveEdit({ store, projectId, project: resolveProject(project.doc), apply: !opts.dryRun, step: 3, toSave: "run without --dry-run to save" }))) return;
  console.log(`\n--- Done ---\nURL: https://web.descript.com/${projectId}`);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
