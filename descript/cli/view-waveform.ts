#!/usr/bin/env tsx
/**
 * view-waveform.ts — Interactive waveform viewer for a sequence.
 *
 * Reads sequence taus as-is, downloads audio, renders an interactive
 * HTML viewer. Spacer taus (gain=0) show as blocked regions.
 * Knows nothing about how edits were made — just visualizes what's there.
 *
 * Usage:
 *   descript view <project> [--sequence <name>] [--out PATH]
 *   descript view --fixture [--out PATH]
 */

import { readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import JSZip from "jszip";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { buildHighResEnergyMap, type AudioFetcher } from "../lib/audio/audio-energy.js";
import { resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import type { ResolvedProject } from "../lib/types.js";
import { renderedDuration, tauCompStarts } from "../lib/coordinate-clock.js";

const __dir = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(__dir, "../test/fixtures/120");

const args = process.argv.slice(2);
const getArg = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const FLAGS_WITH_VALUES = new Set(["--out", "--sequence"]);
const projectArg = args.find((a, i) => !a.startsWith("--") && !FLAGS_WITH_VALUES.has(args[i - 1] ?? ""));
const outPath = getArg("--out") ?? "/tmp/waveform-overview.html";
const sequenceName = getArg("--sequence");
const useFixture = args.includes("--fixture") || !projectArg;

interface TrackView {
  name: string;
  color: string;
  hz: number;
  /** Segments in timeline order — each is either audio (with rms data) or a spacer */
  segments: { type: "audio" | "spacer"; startTime: number; duration: number; rms?: number[] }[];
  /** Words positioned in timeline time */
  words: { time: number; text: string }[];
}

async function loadFixture(): Promise<{ project: ResolvedProject; fetchAudio: AudioFetcher }> {
  console.log("Using fixture: 120-sequence-small");
  const buf = readFileSync(join(FIXTURE_DIR, "120-sequence-small.debackup"));
  const zip = await JSZip.loadAsync(buf);
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const project = resolveProject(doc);

  const FIXTURE_AUDIO: Record<string, string> = {
    "8e44a645-456f-4b06-997b-c767f3cfe858": join(FIXTURE_DIR, "sources/kate-5min.wav"),
    "3974fd97-c580-4305-81ab-45963022175e": join(FIXTURE_DIR, "sources/adam-5min.wav"),
  };
  const fetchAudio: AudioFetcher = async (assetGuid) => {
    const p = FIXTURE_AUDIO[assetGuid];
    if (!p) throw new Error(`No fixture audio for ${assetGuid}`);
    return p;
  };

  return { project, fetchAudio };
}

async function loadLiveProject(): Promise<{ project: ResolvedProject; fetchAudio: AudioFetcher }> {
  const { jwt, projectId } = await resolveProjectId(projectArg ?? null);
  console.log("\n2. Fetching project...");
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`   Project: "${projectInfo.name}"`);

  const fetchAudio: AudioFetcher = (assetGuid: string) =>
    downloadMediaAudio(jwt, projectId, assetGuid);

  return { project, fetchAudio };
}

/**
 * Build track views by walking sequence taus.
 * Each tau becomes a segment — audio taus get RMS data, spacer taus are gaps.
 */
async function buildTrackViews(
  project: ResolvedProject,
  fetchAudio: AudioFetcher,
): Promise<TrackView[]> {
  const voiceNames = project.voiceMap.byId;
  const colors = ["#2196F3", "#FF9800", "#4CAF50", "#E91E63", "#9C27B0", "#00BCD4"];

  // Pick sequence — if multiple, use --sequence flag or list them
  const seqScenes = project.doc.sequenceScenes || [];
  if (seqScenes.length === 0) {
    console.error("No sequence scenes found in project");
    process.exit(1);
  }

  // Group scenes by sequence (via trackSceneIds on combined mediaRefs)
  const sequences = project.sequences;
  if (sequences.length === 0) {
    console.error("No sequences found in project");
    process.exit(1);
  }

  let seq = sequences[0];
  if (sequenceName) {
    const match = sequences.find(s =>
      sequenceLabel(s).toLowerCase().includes(sequenceName.toLowerCase())
    );
    if (match) seq = match;
    else {
      console.error(`No sequence matching "${sequenceName}". Available:`);
      for (const s of sequences) console.error(`  ${sequenceLabel(s) || s.mediaRef.id}`);
      process.exit(1);
    }
  } else if (sequences.length > 1) {
    console.log("Multiple sequences found:");
    for (let i = 0; i < sequences.length; i++) {
      const s = sequences[i];
      const trackCount = s.tracks.length;
      console.log(`  ${i + 1}. ${sequenceLabel(s) || s.mediaRef.id} (${trackCount} tracks)`);
    }
    console.log(`Using first. Pass --sequence <name> to pick another.`);
  }

  console.log(`Sequence: ${seq.mediaRef.name || seq.mediaRef.id} (${seq.tracks.length} tracks)`);

  // Build energy maps for all tracks in this sequence
  console.log("Downloading audio for energy analysis...");
  const trackEnergies = new Map<string, { rms: Float64Array; hz: number }>();
  for (const track of seq.tracks) {
    const taus = track.scene.timeline.superTau.taus;
    const energyMap = await buildHighResEnergyMap(project, taus, fetchAudio);
    const energy = energyMap.get(track.mediaRef.id);
    if (energy) {
      trackEnergies.set(track.mediaRef.id, energy);
      console.log(`  ${track.mediaRef.id.substring(0, 8)}: ${energy.rms.length} samples (${(energy.rms.length / energy.hz).toFixed(0)}s)`);
    }
  }

  // Build track views
  const trackViews: TrackView[] = [];

  for (let ti = 0; ti < seq.tracks.length; ti++) {
    const track = seq.tracks[ti];
    const taus = track.scene.timeline.superTau.taus;
    const energy = trackEnergies.get(track.mediaRef.id);
    const speakerId = track.formattedWords[0]?.speaker?.speakerId || "";
    const name = voiceNames.get(speakerId) ?? track.mediaRef.name ?? track.mediaRef.id.substring(0, 8);

    const segments: TrackView["segments"] = [];
    // Where each clip starts as the track plays (duration / speed), from the one shared walk.
    const starts = tauCompStarts(taus);

    for (let k = 0; k < taus.length; k++) {
      const tau = taus[k];
      const as = tau.audioSegment;
      const duration = as?.duration ?? 0; // seconds of the recording the clip covers
      const played = renderedDuration(as); // seconds it takes to play
      const timelineCursor = starts[k];
      const gain = as?.gain ?? 1;

      if (gain === 0 || !as?.mediaRefId) {
        // Spacer — blocked region
        segments.push({ type: "spacer", startTime: timelineCursor, duration: played });
      } else {
        // Audio segment — extract RMS slice
        const offset = as.offset ?? 0;
        let rms: number[] | undefined;
        if (energy) {
          const startSample = Math.round(offset * energy.hz);
          const endSample = Math.min(energy.rms.length, Math.round((offset + duration) * energy.hz));
          rms = Array.from(energy.rms.subarray(startSample, endSample));
        }
        segments.push({ type: "audio", startTime: timelineCursor, duration: played, rms });
      }
    }

    // Position words in timeline time
    const words: TrackView["words"] = [];
    for (let k = 0; k < taus.length; k++) {
      const as = taus[k].audioSegment;
      const duration = as?.duration ?? 0;
      const offset = as?.offset ?? 0;
      const speed = as?.speed || 1;
      const gain = as?.gain ?? 1;

      if (gain !== 0 && as?.mediaRefId) {
        // Find words that fall within this tau's source range
        for (const fw of track.formattedWords) {
          if (fw.startTime >= offset && fw.startTime < offset + duration) {
            const relTime = (fw.startTime - offset) / speed; // track time into the clip → played time
            words.push({ time: starts[k] + relTime, text: fw.bare });
          }
        }
      }
    }

    trackViews.push({
      name,
      color: colors[ti % colors.length],
      hz: energy?.hz ?? 100,
      segments,
      words,
    });
  }

  return trackViews;
}

async function main() {
  const { project, fetchAudio } = useFixture ? await loadFixture() : await loadLiveProject();
  const trackViews = await buildTrackViews(project, fetchAudio);

  const totalDuration = Math.max(...trackViews.map(t =>
    t.segments.reduce((sum, s) => sum + s.duration, 0)
  ));

  const spacerCount = trackViews.reduce((sum, t) =>
    sum + t.segments.filter(s => s.type === "spacer").length, 0
  );
  console.log(`\n${trackViews.length} tracks, ${totalDuration.toFixed(0)}s total, ${spacerCount} spacer regions`);

  const html = buildHTML(trackViews, totalDuration);
  writeFileSync(outPath, html);
  console.log(`\nWrote: ${outPath}`);

  const { execSync } = await import("child_process");
  try { execSync(`open "${outPath}"`); } catch {}
}

function buildHTML(tracks: TrackView[], totalDuration: number): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Sequence Waveform</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: #1a1a2e; color: #e0e0e0; font-family: -apple-system, system-ui, sans-serif; overflow: hidden; }
  #container { width: 100vw; height: 100vh; display: flex; flex-direction: column; }
  #header { padding: 8px 16px; background: #16213e; display: flex; gap: 24px; align-items: center; font-size: 13px; }
  #header .track-label { display: flex; align-items: center; gap: 6px; }
  #header .dot { width: 10px; height: 10px; border-radius: 50%; }
  #header .info { color: #888; margin-left: auto; }
  #canvasWrap { flex: 1; position: relative; cursor: grab; }
  #canvasWrap:active { cursor: grabbing; }
  canvas { position: absolute; top: 0; left: 0; }
  #tooltip { position: fixed; background: #16213e; border: 1px solid #333; padding: 6px 10px; border-radius: 4px; font-size: 12px; pointer-events: none; display: none; z-index: 10; white-space: pre; }
  #minimap { height: 40px; background: #0f0f23; position: relative; cursor: crosshair; }
  #minimap canvas { position: absolute; top: 0; left: 0; }
  #minimap .viewport { position: absolute; top: 0; height: 100%; background: rgba(255,255,255,0.08); border-left: 1px solid rgba(255,255,255,0.3); border-right: 1px solid rgba(255,255,255,0.3); pointer-events: none; }
</style>
</head>
<body>
<div id="container">
  <div id="header">
    ${tracks.map(t => `<span class="track-label"><span class="dot" style="background:${t.color}"></span>${t.name}</span>`).join("")}
    <span class="info">Scroll to zoom, drag to pan | ${totalDuration.toFixed(0)}s</span>
  </div>
  <div id="canvasWrap"><canvas id="main"></canvas></div>
  <div id="minimap"><canvas id="mini"></canvas><div class="viewport" id="viewport"></div></div>
</div>
<div id="tooltip"></div>
<script>
const TRACKS = ${JSON.stringify(tracks)};
const TOTAL_DURATION = ${totalDuration};
const canvas = document.getElementById("main");
const ctx = canvas.getContext("2d");
const miniCanvas = document.getElementById("mini");
const miniCtx = miniCanvas.getContext("2d");
const wrap = document.getElementById("canvasWrap");
const tooltip = document.getElementById("tooltip");
const viewportEl = document.getElementById("viewport");

let viewStart = 0;
let viewEnd = TOTAL_DURATION;
let dragging = false;
let dragStartX = 0;
let dragViewStart = 0;

function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = wrap.clientWidth * dpr;
  canvas.height = wrap.clientHeight * dpr;
  canvas.style.width = wrap.clientWidth + "px";
  canvas.style.height = wrap.clientHeight + "px";
  ctx.scale(dpr, dpr);
  miniCanvas.width = miniCanvas.parentElement.clientWidth * dpr;
  miniCanvas.height = 40 * dpr;
  miniCanvas.style.width = miniCanvas.parentElement.clientWidth + "px";
  miniCanvas.style.height = "40px";
  miniCtx.scale(dpr, dpr);
  drawAll();
}

function xToTime(x) { return viewStart + (x / wrap.clientWidth) * (viewEnd - viewStart); }
function timeToX(t) { return ((t - viewStart) / (viewEnd - viewStart)) * wrap.clientWidth; }

function formatTime(t) {
  t = Math.round(t * 10) / 10; // round first, so 59.96 is 1:00.0 and not 0:60.0
  const m = Math.floor(t / 60);
  const s = (t % 60).toFixed(1);
  return m + ":" + s.padStart(4, "0");
}

/** Draw waveform for one audio segment */
function drawSegmentWaveform(ctx, rms, hz, x0, width, y, h, color, globalPeak) {
  if (!rms || rms.length === 0) return;
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.85;
  const samplesPerPx = rms.length / width;

  ctx.beginPath();
  if (samplesPerPx <= 1) {
    for (let px = 0; px < width; px++) {
      const si = Math.round((px / width) * rms.length);
      if (si >= rms.length) continue;
      const barH = Math.sqrt(rms[si] / globalPeak) * h;
      ctx.rect(x0 + px, y + h - barH, 1, barH);
    }
  } else {
    for (let px = 0; px < width; px++) {
      const s0 = Math.floor((px / width) * rms.length);
      const s1 = Math.min(rms.length, Math.ceil(((px + 1) / width) * rms.length));
      let maxVal = 0;
      for (let i = s0; i < s1; i++) maxVal = Math.max(maxVal, rms[i]);
      const barH = Math.sqrt(maxVal / globalPeak) * h;
      ctx.rect(x0 + px, y + h - barH, 1, barH);
    }
  }
  ctx.fill();
  ctx.globalAlpha = 1;
}

/** Compute global peak across all visible audio segments */
function computeGlobalPeak() {
  let peak = 0.001;
  for (const track of TRACKS) {
    for (const seg of track.segments) {
      if (seg.type !== "audio" || !seg.rms) continue;
      const segEnd = seg.startTime + seg.duration;
      if (segEnd < viewStart || seg.startTime > viewEnd) continue;
      for (let i = 0; i < seg.rms.length; i++) {
        if (seg.rms[i] > peak) peak = seg.rms[i];
      }
    }
  }
  return peak;
}

function drawTrack(ctx, track, y, h, wordRowH, w, globalPeak) {
  const duration = viewEnd - viewStart;

  for (const seg of track.segments) {
    const segEnd = seg.startTime + seg.duration;
    if (segEnd < viewStart || seg.startTime > viewEnd) continue;

    const sx = timeToX(seg.startTime);
    const ex = timeToX(segEnd);
    const segW = ex - sx;

    if (seg.type === "spacer") {
      // Blocked region
      ctx.fillStyle = "rgba(255, 60, 60, 0.12)";
      ctx.fillRect(Math.max(0, sx), y, Math.min(w, ex) - Math.max(0, sx), h);
      // Top marker
      ctx.fillStyle = "rgba(255, 60, 60, 0.5)";
      ctx.fillRect(Math.max(0, sx), y, Math.min(w, ex) - Math.max(0, sx), 3);
    } else if (seg.rms) {
      // Audio waveform — clip to visible portion
      const visStart = Math.max(0, sx);
      const visEnd = Math.min(w, ex);
      if (visEnd <= visStart) continue;

      // Which portion of the rms array is visible?
      const rmsStart = Math.floor(((visStart - sx) / segW) * seg.rms.length);
      const rmsEnd = Math.ceil(((visEnd - sx) / segW) * seg.rms.length);
      const visRms = seg.rms.slice(Math.max(0, rmsStart), Math.min(seg.rms.length, rmsEnd));

      drawSegmentWaveform(ctx, visRms, track.hz, visStart, visEnd - visStart, y, h, track.color, globalPeak);
    }
  }

  // Words
  if (duration <= 30) {
    ctx.font = "11px -apple-system, system-ui, sans-serif";
    ctx.fillStyle = "#ccc";
    ctx.textBaseline = "top";
    let lastRight = -Infinity;
    let row = 0;

    for (const w of track.words) {
      if (w.time < viewStart || w.time > viewEnd) continue;
      const wx = timeToX(w.time);
      if (wx < lastRight && row === 0) row = 1;
      else if (wx >= lastRight) row = 0;
      ctx.fillText(w.text, wx, y + h + 2 + row * 14);
      lastRight = wx + ctx.measureText(w.text).width + 4;
    }
  }
}

function drawTimeAxis(ctx, w, y) {
  const duration = viewEnd - viewStart;
  const intervals = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60];
  let tick = 1;
  for (const iv of intervals) { if (duration / iv <= 30) { tick = iv; break; } }

  ctx.fillStyle = "#666";
  ctx.strokeStyle = "#333";
  ctx.font = "10px monospace";
  ctx.textBaseline = "top";

  const firstTick = Math.ceil(viewStart / tick) * tick;
  for (let t = firstTick; t <= viewEnd; t += tick) {
    const x = timeToX(t);
    ctx.beginPath(); ctx.moveTo(x, y - 4); ctx.lineTo(x, y); ctx.stroke();
    ctx.fillText(formatTime(t), x + 2, y + 2);
  }
}

function drawMain() {
  const w = wrap.clientWidth;
  const h = wrap.clientHeight;
  ctx.clearRect(0, 0, w, h);

  const trackCount = TRACKS.length;
  const padding = 8;
  const timeAxisH = 20;
  const wordRowH = 30;
  const trackGap = 4;
  const maxTrackH = 120;
  const availH = h - timeAxisH - padding * 2;
  const trackH = Math.min(maxTrackH, (availH - trackGap * (trackCount - 1)) / trackCount - wordRowH);
  const totalTracksH = trackCount * (trackH + wordRowH) + (trackCount - 1) * trackGap;
  const topPad = padding + Math.max(0, (availH - totalTracksH) / 2);
  const globalPeak = computeGlobalPeak();

  for (let ti = 0; ti < trackCount; ti++) {
    const track = TRACKS[ti];
    const yOff = topPad + ti * (trackH + wordRowH + trackGap);

    ctx.fillStyle = track.color;
    ctx.font = "bold 12px -apple-system, system-ui, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(track.name, 4, yOff + 2);

    drawTrack(ctx, track, yOff, trackH, wordRowH, w, globalPeak);
  }

  drawTimeAxis(ctx, w, h - timeAxisH + 4);
}

function drawMinimap() {
  const w = miniCanvas.parentElement.clientWidth;
  const h = 40;
  miniCtx.clearRect(0, 0, w, h);

  let peak = 0.001;
  for (const track of TRACKS) {
    for (const seg of track.segments) {
      if (seg.type !== "audio" || !seg.rms) continue;
      for (let i = 0; i < seg.rms.length; i++) if (seg.rms[i] > peak) peak = seg.rms[i];
    }
  }

  const trackH = h / TRACKS.length;
  for (let ti = 0; ti < TRACKS.length; ti++) {
    const track = TRACKS[ti];
    for (const seg of track.segments) {
      const sx = (seg.startTime / TOTAL_DURATION) * w;
      const ex = ((seg.startTime + seg.duration) / TOTAL_DURATION) * w;
      if (seg.type === "spacer") {
        miniCtx.fillStyle = "rgba(255, 60, 60, 0.4)";
        miniCtx.fillRect(sx, ti * trackH, Math.max(2, ex - sx), trackH);
      } else if (seg.rms) {
        drawSegmentWaveform(miniCtx, seg.rms, track.hz, sx, ex - sx, ti * trackH, trackH, track.color, peak);
      }
    }
  }

  const vl = (viewStart / TOTAL_DURATION) * w;
  const vr = (viewEnd / TOTAL_DURATION) * w;
  viewportEl.style.left = vl + "px";
  viewportEl.style.width = (vr - vl) + "px";
}

function drawAll() { drawMain(); drawMinimap(); }

// --- Interaction ---
wrap.addEventListener("wheel", (e) => {
  e.preventDefault();
  const mouseT = xToTime(e.clientX - wrap.getBoundingClientRect().left);
  const zoomFactor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
  const newDur = Math.min(TOTAL_DURATION, Math.max(0.5, (viewEnd - viewStart) * zoomFactor));
  const ratio = (mouseT - viewStart) / (viewEnd - viewStart);
  viewStart = Math.max(0, mouseT - ratio * newDur);
  viewEnd = Math.min(TOTAL_DURATION, viewStart + newDur);
  if (viewStart < 0) { viewEnd -= viewStart; viewStart = 0; }
  drawAll();
}, { passive: false });

wrap.addEventListener("mousedown", (e) => { dragging = true; dragStartX = e.clientX; dragViewStart = viewStart; });
window.addEventListener("mouseup", () => { dragging = false; });

window.addEventListener("mousemove", (e) => {
  if (dragging) {
    const dt = -(e.clientX - dragStartX) / wrap.clientWidth * (viewEnd - viewStart);
    const dur = viewEnd - viewStart;
    viewStart = Math.max(0, Math.min(TOTAL_DURATION - dur, dragViewStart + dt));
    viewEnd = viewStart + dur;
    drawAll();
  }

  const rect = wrap.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  if (mx >= 0 && mx <= rect.width && e.clientY >= rect.top && e.clientY <= rect.bottom) {
    const t = xToTime(mx);
    let lines = [formatTime(t)];
    for (const track of TRACKS) {
      // Find which segment this time falls in
      for (const seg of track.segments) {
        if (t >= seg.startTime && t < seg.startTime + seg.duration) {
          if (seg.type === "spacer") {
            lines.push(track.name + ": [blocked]");
          } else if (seg.rms) {
            const si = Math.round(((t - seg.startTime) / seg.duration) * seg.rms.length);
            const val = si >= 0 && si < seg.rms.length ? seg.rms[si].toFixed(4) : "?";
            lines.push(track.name + ": " + val);
          }
          break;
        }
      }
    }
    tooltip.textContent = lines.join("\\n");
    tooltip.style.display = "block";
    tooltip.style.left = (e.clientX + 12) + "px";
    tooltip.style.top = (e.clientY - 10) + "px";

    drawMain();
    ctx.strokeStyle = "rgba(255,255,255,0.3)";
    ctx.beginPath(); ctx.moveTo(mx, 0); ctx.lineTo(mx, rect.height); ctx.stroke();
  } else {
    tooltip.style.display = "none";
  }
});

document.getElementById("minimap").addEventListener("click", (e) => {
  const rect = e.currentTarget.getBoundingClientRect();
  const t = ((e.clientX - rect.left) / rect.width) * TOTAL_DURATION;
  const dur = viewEnd - viewStart;
  viewStart = Math.max(0, Math.min(TOTAL_DURATION - dur, t - dur / 2));
  viewEnd = viewStart + dur;
  drawAll();
});

window.addEventListener("keydown", (e) => {
  const dur = viewEnd - viewStart;
  if (e.key === "ArrowLeft") { viewStart = Math.max(0, viewStart - dur * 0.25); viewEnd = viewStart + dur; drawAll(); }
  else if (e.key === "ArrowRight") { viewEnd = Math.min(TOTAL_DURATION, viewEnd + dur * 0.25); viewStart = viewEnd - dur; drawAll(); }
  else if (e.key === "r" || e.key === "0") { viewStart = 0; viewEnd = TOTAL_DURATION; drawAll(); }
});

window.addEventListener("resize", resize);
resize();
</script>
</body>
</html>`;
}

main().catch(e => { console.error(e); process.exit(1); });
