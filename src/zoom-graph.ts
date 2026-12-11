// zoom-graph — SVG debug visualization for camera zoom behavior over time.
// Reads a composition.json, extracts zoom segments from video entries, writes an SVG.

import { readFileSync, writeFileSync } from "node:fs";
import type { Composition, VideoProps } from "./types/composition";
import type { ZoomSegment } from "./types/timeline";
import { scaleAt } from "./zoom";

const WIDTH = 1200;
const HEIGHT = 400;
const PAD = { top: 30, right: 30, bottom: 40, left: 60 };
const PLOT_W = WIDTH - PAD.left - PAD.right;
const PLOT_H = HEIGHT - PAD.top - PAD.bottom;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function generateZoomGraph(compositionPath: string, outputPath: string): void {
  const composition = JSON.parse(readFileSync(compositionPath, "utf-8")) as Composition;
  const { durationMs } = composition;

  // Extract zoom segments from all video entries
  const videoLayer = composition.layers.find((l) => l.name === "video");
  const zoomTrack: ZoomSegment[] = [];
  if (videoLayer) {
    for (const entry of videoLayer.entries) {
      const props = (entry as { props: VideoProps }).props;
      if (props.zoomSegments) {
        zoomTrack.push(...props.zoomSegments);
      }
    }
  }

  // Sample at ~30fps
  const step = 33;
  const samples: { t: number; scale: number }[] = [];
  let maxScale = 1;
  for (let t = 0; t <= durationMs; t += step) {
    const s = scaleAt(t, zoomTrack);
    samples.push({ t, scale: s });
    if (s > maxScale) maxScale = s;
  }

  // Y range: 1.0 to ceil of maxScale with some headroom
  const yMin = 1.0;
  const yMax = Math.max(maxScale * 1.02, 1.01); // at least a sliver of range

  function x(t: number): number {
    return PAD.left + (t / durationMs) * PLOT_W;
  }
  function y(s: number): number {
    return PAD.top + PLOT_H - ((s - yMin) / (yMax - yMin)) * PLOT_H;
  }

  const breatheSegments = zoomTrack.filter((s) => s.type === "breathe");
  const jumpSegments = zoomTrack.filter((s) => s.type === "jump");

  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" font-family="monospace">`);

  // Background
  parts.push(`<rect width="${WIDTH}" height="${HEIGHT}" fill="#1a1a2e"/>`);

  // Breathe segment bands (light gray)
  for (const seg of breatheSegments) {
    const x1 = x(seg.startMs);
    const x2 = x(seg.endMs);
    parts.push(`<rect x="${x1}" y="${PAD.top}" width="${x2 - x1}" height="${PLOT_H}" fill="rgba(255,255,255,0.04)"/>`);
  }

  // Jump cut rectangles (red, semi-transparent)
  for (const j of jumpSegments) {
    const x1 = x(j.startMs);
    const x2 = x(j.endMs);
    const yTop = y(1 + j.amount);
    const yBot = y(1);
    parts.push(
      `<rect x="${x1}" y="${yTop}" width="${x2 - x1}" height="${yBot - yTop}" fill="rgba(255,80,80,0.35)" stroke="rgba(255,80,80,0.6)" stroke-width="0.5"/>`,
    );
  }

  // Gridlines
  const yTicks: number[] = [];
  const yStep = maxScale > 1.15 ? 0.05 : 0.02;
  for (let v = yMin; v <= yMax; v += yStep) {
    yTicks.push(Math.round(v * 1000) / 1000);
  }
  for (const v of yTicks) {
    const yy = y(v);
    if (yy < PAD.top || yy > PAD.top + PLOT_H) continue;
    parts.push(
      `<line x1="${PAD.left}" y1="${yy}" x2="${PAD.left + PLOT_W}" y2="${yy}" stroke="rgba(255,255,255,0.1)" stroke-width="0.5"/>`,
    );
    parts.push(
      `<text x="${PAD.left - 6}" y="${yy + 4}" fill="rgba(255,255,255,0.5)" font-size="10" text-anchor="end">${v.toFixed(2)}</text>`,
    );
  }

  // X axis — second markers
  const totalSec = durationMs / 1000;
  const xStep = totalSec <= 30 ? 2 : totalSec <= 60 ? 5 : 10;
  for (let s = 0; s <= totalSec; s += xStep) {
    const xx = x(s * 1000);
    parts.push(
      `<line x1="${xx}" y1="${PAD.top}" x2="${xx}" y2="${PAD.top + PLOT_H}" stroke="rgba(255,255,255,0.08)" stroke-width="0.5"/>`,
    );
    parts.push(
      `<text x="${xx}" y="${PAD.top + PLOT_H + 16}" fill="rgba(255,255,255,0.5)" font-size="10" text-anchor="middle">${s}s</text>`,
    );
  }

  // Composite scale curve (blue polyline)
  const points = samples.map((s) => `${x(s.t).toFixed(1)},${y(s.scale).toFixed(1)}`).join(" ");
  parts.push(`<polyline points="${points}" fill="none" stroke="#4fc3f7" stroke-width="1.5" stroke-linejoin="round"/>`);

  // Axis labels
  parts.push(
    `<text x="${PAD.left + PLOT_W / 2}" y="${HEIGHT - 4}" fill="rgba(255,255,255,0.4)" font-size="11" text-anchor="middle">time</text>`,
  );
  parts.push(
    `<text x="14" y="${PAD.top + PLOT_H / 2}" fill="rgba(255,255,255,0.4)" font-size="11" text-anchor="middle" transform="rotate(-90, 14, ${PAD.top + PLOT_H / 2})">scale</text>`,
  );

  // Legend
  const lx = PAD.left + 10;
  const ly = PAD.top + 16;
  parts.push(`<line x1="${lx}" y1="${ly}" x2="${lx + 20}" y2="${ly}" stroke="#4fc3f7" stroke-width="2"/>`);
  parts.push(
    `<text x="${lx + 26}" y="${ly + 4}" fill="rgba(255,255,255,0.6)" font-size="10">${esc("breathing × jump")}</text>`,
  );
  parts.push(
    `<rect x="${lx}" y="${ly + 10}" width="20" height="10" fill="rgba(255,80,80,0.35)" stroke="rgba(255,80,80,0.6)" stroke-width="0.5"/>`,
  );
  parts.push(`<text x="${lx + 26}" y="${ly + 19}" fill="rgba(255,255,255,0.6)" font-size="10">jump cut</text>`);

  // Stats
  const stats = `${breatheSegments.length} breathing segments, ${jumpSegments.length} jump cuts, ${(durationMs / 1000).toFixed(1)}s`;
  parts.push(
    `<text x="${PAD.left + PLOT_W - 4}" y="${PAD.top + 14}" fill="rgba(255,255,255,0.3)" font-size="9" text-anchor="end">${esc(stats)}</text>`,
  );

  parts.push("</svg>");

  writeFileSync(outputPath, parts.join("\n"));
  console.log(`→ ${outputPath}`);
}
