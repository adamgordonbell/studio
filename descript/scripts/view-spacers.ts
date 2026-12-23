/**
 * view-spacers.ts — Visualize a spacer insertion in context.
 *
 * Renders all tracks in the sequence as RMS waveforms for a time window
 * centered on a specific spacer. Spacer region is highlighted; cut boundaries
 * are marked with vertical lines.
 *
 * Usage:
 *   npx tsx scripts/view-spacers.ts [project] [--spacer N] [--window W] [--out PATH]
 *
 *   project      Descript project name or ID (omit for fixture mode)
 *   --spacer N   which spacer to center on (0-indexed, default 0)
 *   --window W   seconds on each side of the spacer (default 3)
 *   --out PATH   output SVG path (default: said when it is written)
 *   --fixture    force fixture mode (small reference episode)
 */

import { readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import JSZip from "jszip";
import { asRef } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildHighResEnergyMap, type AudioFetcher } from "../lib/audio/audio-energy.js";
import { computeContinuerEdits } from "../lib/remove-continuers-edits.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { resolveProjectId } from "../cli/shared.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const __dir = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(__dir, "../test/fixtures/120");

// --- Args ---

const args = process.argv.slice(2);
const getArg = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const FLAGS_WITH_VALUES = new Set(["--spacer", "--window", "--out"]);
const projectArg = args.find((a, i) => !a.startsWith("--") && !FLAGS_WITH_VALUES.has(args[i - 1] ?? ""));
const spacerIndex = parseInt(getArg("--spacer") ?? "0") || 0;
const windowSecs  = parseFloat(getArg("--window") ?? "3") || 3;
const useFixture  = args.includes("--fixture") || !projectArg;

// --- Helpers ---

/** Extract spacer absolute positions from replaceTau edits. */
function extractSpacers(edits: Edit[], project: ResolvedProject) {
  const tauById = new Map<string, Tau>();
  for (const scene of project.doc.sequenceScenes ?? []) {
    for (const tau of scene.timeline.superTau.taus) {
      tauById.set(tau.id, tau);
    }
  }

  const spacers: { mediaRefId: string; startTime: number; endTime: number }[] = [];

  for (const edit of edits) {
    if (edit.type !== "replaceTau") continue;
    const tau = tauById.get(edit.tauId);
    if (!tau?.audioSegment) continue;

    let cursor = tau.audioSegment.offset;
    const mediaRefId = tau.audioSegment.mediaRefId!;

    for (const newTau of edit.newTaus) {
      const { duration = 0 } = newTau;
      if (newTau.gain === 0) {
        spacers.push({ mediaRefId, startTime: cursor, endTime: cursor + duration });
      }
      cursor = asRef(cursor + duration);
    }
  }

  return spacers;
}

// --- SVG layout constants ---

const SVG_WIDTH   = 1400;
const LABEL_W     = 90;
const PAD_RIGHT   = 30;
const PAD_TOP     = 40;
const PAD_BOTTOM  = 50;
const TRACK_H     = 80;
const WORDS_H     = 44;   // two rows of word labels below each waveform
const TRACK_GAP   = 16;
const SLOT_H      = TRACK_H + WORDS_H + TRACK_GAP;
const PLOT_W      = SVG_WIDTH - LABEL_W - PAD_RIGHT;

function timeToX(t: number, winStart: number, winEnd: number): number {
  return LABEL_W + ((t - winStart) / (winEnd - winStart)) * PLOT_W;
}

function rmsToY(rms: number, maxRms: number, trackTop: number): number {
  return trackTop + TRACK_H - Math.min(1, rms / maxRms) * TRACK_H;
}

/** Build a filled SVG area path for a slice of RMS data. */
function waveformPath(
  rms: Float64Array,
  hz: number,
  winStart: number,
  winEnd: number,
  maxRms: number,
  trackTop: number,
): string {
  const baseline = trackTop + TRACK_H;
  const startSample = Math.max(0, Math.floor(winStart * hz));
  const endSample   = Math.min(rms.length - 1, Math.ceil(winEnd * hz));

  // Downsample to ~1 point per pixel for performance
  const totalSamples = endSample - startSample;
  const step = Math.max(1, Math.floor(totalSamples / PLOT_W));

  const top: string[] = [];
  for (let i = startSample; i <= endSample; i += step) {
    const t = i / hz;
    const x = timeToX(t, winStart, winEnd).toFixed(1);
    const y = rmsToY(rms[i], maxRms, trackTop).toFixed(1);
    top.push(`${x},${y}`);
  }

  if (top.length === 0) return "";

  const firstX = top[0].split(",")[0];
  const lastX  = top[top.length - 1].split(",")[0];

  return `M ${firstX},${baseline} L ${top.join(" L ")} L ${lastX},${baseline} Z`;
}

// --- Main ---

async function main() {
  let project: ResolvedProject;
  let fetchAudio: AudioFetcher;

  if (useFixture) {
    // --- Fixture mode ---
    const FIXTURE_AUDIO: Record<string, string> = {
      "8e44a645-456f-4b06-997b-c767f3cfe858": join(FIXTURE_DIR, "sources/kate-5min.wav"),
      "3974fd97-c580-4305-81ab-45963022175e": join(FIXTURE_DIR, "sources/adam-5min.wav"),
    };
    const buf = readFileSync(join(FIXTURE_DIR, "120-sequence-small.debackup"));
    const zip = await JSZip.loadAsync(buf);
    const doc = JSON.parse(await zip.file("document.json")!.async("string"));
    project = resolveProject(doc);
    fetchAudio = async (assetGuid) => {
      const p = FIXTURE_AUDIO[assetGuid];
      if (!p) throw new Error(`No fixture audio for assetGuid ${assetGuid}`);
      return p;
    };
    console.log("Using fixture: 120-sequence-small");
  } else {
    // --- Live project mode ---
    const { jwt, projectId } = await resolveProjectId(projectArg!);
    const store = new ProjectStore(jwt);
    const { project: loaded } = await store.load(projectId);
    project = loaded;
    fetchAudio = (assetGuid) => downloadMediaAudio(jwt, projectId, assetGuid);
    console.log(`Loaded project: ${projectId}`);
  }

  const voiceNames = project.voiceMap.byId;

  // Build energy for all tracks
  console.log("Building energy maps...");
  const trackEnergies = new Map<string, { rms: Float64Array; hz: number }>();
  for (const track of project.tracks) {
    const taus = track.scene.timeline.superTau.taus;
    const energyMap = await buildHighResEnergyMap(project, taus, fetchAudio);
    const energy = energyMap.get(track.mediaRef.id);
    if (energy) {
      trackEnergies.set(track.mediaRef.id, energy);
      console.log(`  ${track.mediaRef.id.substring(0, 8)}: ${energy.rms.length} samples`);
    }
  }

  // Compute edits + spacers
  console.log("Computing continuer edits...");
  const { edits, continuers } = await computeContinuerEdits(project, fetchAudio);
  const spacers = extractSpacers(edits, project);

  if (spacers.length === 0) {
    console.error("No spacers found.");
    process.exit(1);
  }

  // --- Render ---

  type SpacerInfo = { mediaRefId: string; startTime: number; endTime: number };

  function renderSpacerSvg(spacer: SpacerInfo, idx: number): string {
    const spacerCenter = (spacer.startTime + spacer.endTime) / 2;
    const winStart = Math.max(0, spacerCenter - windowSecs);
    const winEnd   = spacerCenter + windowSecs;
    const matchedContinuer = continuers.find(
      c => c.mediaRefId === spacer.mediaRefId && Math.abs(c.startTime - spacer.startTime) < 1.0
    );

    const numTracks = project.tracks.length;
    const svgHeight = PAD_TOP + numTracks * SLOT_H + PAD_BOTTOM;
    const L: string[] = [];

    L.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${SVG_WIDTH}" height="${svgHeight}">`);
    L.push(`<style>
      text { font-family: monospace; font-size: 12px; fill: #444; }
      .label { font-size: 13px; font-weight: bold; }
      .time-label { font-size: 11px; fill: #888; }
      .spacer-label { font-size: 11px; fill: #c44; }
    </style>`);
    L.push(`<rect width="${SVG_WIDTH}" height="${svgHeight}" fill="#f8f8f8"/>`);

    // Title
    const titleText = matchedContinuer?.text
      ? `Spacer ${idx}: "${matchedContinuer.text}" @ ${spacer.startTime.toFixed(2)}s`
      : `Spacer ${idx} @ ${spacer.startTime.toFixed(2)}s`;
    L.push(`<text x="${LABEL_W}" y="22" class="label" fill="#222">${titleText}</text>`);

    // Time axis ticks
    for (let t = Math.ceil(winStart); t <= Math.floor(winEnd); t++) {
      const x = timeToX(t, winStart, winEnd);
      const isMajor = t % 5 === 0;
      L.push(`<line x1="${x.toFixed(1)}" y1="${PAD_TOP}" x2="${x.toFixed(1)}" y2="${svgHeight - PAD_BOTTOM + 8}"
        stroke="${isMajor ? "#ccc" : "#eee"}" stroke-width="${isMajor ? 1 : 0.5}"/>`);
      if (isMajor) {
        L.push(`<text x="${x.toFixed(1)}" y="${svgHeight - PAD_BOTTOM + 22}" text-anchor="middle" class="time-label">${t}s</text>`);
      }
    }

    // Per-track
    project.tracks.forEach((track, ti) => {
      const waveTop  = PAD_TOP + ti * SLOT_H;
      const wordsTop = waveTop + TRACK_H;
      const energy = trackEnergies.get(track.mediaRef.id);
      const speakerId = track.formattedWords[0]?.speaker?.speakerId ?? "";
      const label = voiceNames.get(speakerId) ?? track.mediaRef.id.substring(0, 8);
      const isSpacerTrack = track.mediaRef.id === spacer.mediaRefId;

      L.push(`<rect x="${LABEL_W}" y="${waveTop}" width="${PLOT_W}" height="${TRACK_H}"
        fill="${isSpacerTrack ? "#fff8f0" : "#fafafa"}" stroke="#e0e0e0" stroke-width="0.5"/>`);
      L.push(`<rect x="${LABEL_W}" y="${wordsTop}" width="${PLOT_W}" height="${WORDS_H}"
        fill="${isSpacerTrack ? "#fff4ee" : "#f4f4f4"}" stroke="#e8e8e8" stroke-width="0.5"/>`);

      const sx1 = timeToX(spacer.startTime, winStart, winEnd);
      const sx2 = timeToX(spacer.endTime, winStart, winEnd);
      L.push(`<rect x="${sx1.toFixed(1)}" y="${waveTop}" width="${(sx2 - sx1).toFixed(1)}" height="${TRACK_H + WORDS_H}"
        fill="${isSpacerTrack ? "rgba(220,80,40,0.15)" : "rgba(220,80,40,0.05)"}"/>`);

      if (energy) {
        const startS = Math.max(0, Math.floor(winStart * energy.hz));
        const endS   = Math.min(energy.rms.length - 1, Math.ceil(winEnd * energy.hz));
        const slice  = Array.from(energy.rms.slice(startS, endS)).sort((a, b) => a - b);
        const maxRms = Math.max((slice[Math.floor(slice.length * 0.99)] || 0.01) * 1.1, 0.001);
        const path   = waveformPath(energy.rms, energy.hz, winStart, winEnd, maxRms, waveTop);
        if (path) {
          const waveColor = isSpacerTrack ? "#e06030" : "#5580b0";
          if (isSpacerTrack) {
            const clipId = `clip-${idx}-${ti}`;
            L.push(`<clipPath id="${clipId}">
              <rect x="${LABEL_W}" y="${waveTop}" width="${(sx1 - LABEL_W).toFixed(1)}" height="${TRACK_H}"/>
              <rect x="${sx2.toFixed(1)}" y="${waveTop}" width="${(LABEL_W + PLOT_W - sx2).toFixed(1)}" height="${TRACK_H}"/>
            </clipPath>`);
            L.push(`<path d="${path}" fill="${waveColor}" fill-opacity="0.1" stroke="none"/>`);
            L.push(`<path d="${path}" fill="${waveColor}" fill-opacity="0.6" stroke="none" clip-path="url(#${clipId})"/>`);
          } else {
            L.push(`<path d="${path}" fill="${waveColor}" fill-opacity="0.6" stroke="none"/>`);
          }
        }
      }

      if (isSpacerTrack) {
        for (const x of [sx1, sx2]) {
          L.push(`<line x1="${x.toFixed(1)}" y1="${waveTop - 2}" x2="${x.toFixed(1)}" y2="${wordsTop + WORDS_H + 2}"
            stroke="#c44" stroke-width="1.5" stroke-dasharray="4,3"/>`);
        }
      }

      const wordsInWindow = track.formattedWords.filter(
        fw => fw.endTime >= winStart && fw.startTime <= winEnd
      );
      const ROW_Y = [wordsTop + 13, wordsTop + 29];
      const lastXByRow = [-Infinity, -Infinity];
      for (const fw of wordsInWindow) {
        const midTime  = (fw.startTime + fw.endTime) / 2;
        const x        = timeToX(midTime, winStart, winEnd);
        const isContinuerWord = isSpacerTrack &&
          fw.startTime >= spacer.startTime - 0.5 && fw.endTime <= spacer.endTime + 0.5;
        const textWidth = (fw.bare?.length ?? 1) * 7.5;
        let row = (x - textWidth / 2 > lastXByRow[0] + 4) ? 0 : 1;
        if (x - textWidth / 2 <= lastXByRow[row] + 4) row = (row + 1) % 2;
        const wordColor  = isContinuerWord ? "#c44" : (isSpacerTrack ? "#a44030" : "#446688");
        L.push(`<line x1="${x.toFixed(1)}" y1="${waveTop + TRACK_H}" x2="${x.toFixed(1)}" y2="${wordsTop + 4}"
          stroke="${wordColor}" stroke-width="0.5" stroke-opacity="0.4"/>`);
        const decoration = isContinuerWord ? ' text-decoration="line-through"' : "";
        L.push(`<text x="${x.toFixed(1)}" y="${ROW_Y[row]}" text-anchor="middle"
          font-size="10" font-weight="${isContinuerWord ? "bold" : "normal"}" fill="${wordColor}"${decoration}>${fw.bare ?? ""}</text>`);
        lastXByRow[row] = x + textWidth / 2;
      }

      L.push(`<text x="${LABEL_W - 8}" y="${waveTop + TRACK_H / 2 + 5}"
        text-anchor="end" class="label" fill="${isSpacerTrack ? "#c44" : "#555"}">${label}</text>`);
    });

    // Duration annotation
    const sx1 = timeToX(spacer.startTime, winStart, winEnd);
    const sx2 = timeToX(spacer.endTime, winStart, winEnd);
    const durMs = ((spacer.endTime - spacer.startTime) * 1000).toFixed(0);
    L.push(`<line x1="${sx1.toFixed(1)}" y1="${PAD_TOP - 12}" x2="${sx2.toFixed(1)}" y2="${PAD_TOP - 12}" stroke="#c44" stroke-width="1"/>`);
    L.push(`<text x="${((sx1 + sx2) / 2).toFixed(1)}" y="${PAD_TOP - 15}" text-anchor="middle" class="spacer-label">${durMs}ms</text>`);

    L.push(`</svg>`);
    return L.join("\n");
  }

  const renderAll = args.includes("--all");
  const defaultOut = renderAll ? "/tmp/spacer-view.html" : "/tmp/spacer-view.svg";
  const dest = getArg("--out") ?? defaultOut;

  if (renderAll) {
    // Build HTML page with all spacers
    const sections = spacers.map((sp, i) => {
      const continuer = continuers.find(
        c => c.mediaRefId === sp.mediaRefId && Math.abs(c.startTime - sp.startTime) < 1.0
      );
      const text = continuer?.text ? `"${continuer.text}"` : "(untranscribed)";
      const durMs = ((sp.endTime - sp.startTime) * 1000).toFixed(0);
      const speaker = voiceNames.get(
        project.tracks.find(t => t.mediaRef.id === sp.mediaRefId)
          ?.formattedWords[0]?.speaker?.speakerId ?? ""
      ) ?? sp.mediaRefId.substring(0, 8);
      const svg = renderSpacerSvg(sp, i);
      return `
  <section id="spacer-${i}">
    <h2>${i + 1}/${spacers.length} &nbsp; <span class="removed">${text}</span> &nbsp; <span class="meta">${speaker} · ${sp.startTime.toFixed(2)}s · ${durMs}ms</span></h2>
    ${svg}
  </section>`;
    });

    const navLinks = spacers.map((sp, i) => {
      const continuer = continuers.find(c => c.mediaRefId === sp.mediaRefId && Math.abs(c.startTime - sp.startTime) < 1.0);
      return `<a href="#spacer-${i}">${i + 1}. ${continuer?.text ?? "…"}</a>`;
    }).join(" &nbsp;·&nbsp; ");

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Spacer Review</title>
  <style>
    body { background: #1e1e1e; color: #ccc; font-family: monospace; padding: 24px; margin: 0; }
    nav { position: sticky; top: 0; background: #1e1e1e; padding: 10px 0 12px; border-bottom: 1px solid #333; margin-bottom: 32px; font-size: 13px; z-index: 10; }
    nav a { color: #7abaff; text-decoration: none; }
    nav a:hover { text-decoration: underline; }
    section { margin-bottom: 48px; }
    h2 { font-size: 15px; font-weight: normal; margin: 0 0 10px; color: #aaa; }
    .removed { color: #e06030; text-decoration: line-through; }
    .meta { color: #666; }
    svg { display: block; border-radius: 4px; }
  </style>
</head>
<body>
  <nav>${navLinks}</nav>
  ${sections.join("\n")}
</body>
</html>`;

    writeFileSync(dest, html);
    console.log(`\nWrote: ${dest}  (${spacers.length} spacers)`);
    console.log(`Open:  open ${dest}`);
  } else {
    if (spacerIndex >= spacers.length) {
      console.error(`Spacer index ${spacerIndex} out of range (0–${spacers.length - 1})`);
      process.exit(1);
    }
    const svg = renderSpacerSvg(spacers[spacerIndex], spacerIndex);
    writeFileSync(dest, svg);
    console.log(`\nWrote: ${dest}`);
    console.log(`Open:  open ${dest}`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
