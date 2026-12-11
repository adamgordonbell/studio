// `shot <clip> zoom=auto`: plan the clip's zooms from the capture's cursor log.
//
// The capture tool writes, next to <id>.mp4: <id>.events.json (cursor actions, marks) and, with --split,
// one clip per mark: <id>.<mark>.mp4, which runs from that mark to the next. A shot of a mark clip uses
// the whole capture's events on the whole capture's clock, offset by the mark: zooms that started
// before the mark carry into the clip already in progress, so a cut between mark clips never resets
// the camera. Overrides: <id>.zoom.json (see plan.ts).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ZoomKeyframe } from "./camera";
import { plan } from "./plan";

export interface ShotZoom {
  keyframes: ZoomKeyframe[];
  /** Where the shot's clip starts on the capture's clock (0, or the mark's time for a mark clip). */
  offsetMs: number;
}

/** Plan a clip's zooms; throws with what's missing when the clip has no cursor log. */
export function planShotZoom(clipPath: string): ShotZoom {
  const dir = path.dirname(clipPath);
  const base = path.basename(clipPath, path.extname(clipPath));
  const candidates: { id: string; mark?: string }[] = [{ id: base }];
  const dot = base.lastIndexOf(".");
  if (dot > 0) candidates.push({ id: base.slice(0, dot), mark: base.slice(dot + 1) });
  for (const c of candidates) {
    const eventsPath = path.join(dir, `${c.id}.events.json`);
    if (!existsSync(eventsPath)) continue;
    const ev = JSON.parse(readFileSync(eventsPath, "utf8")) as { marks?: { name: string; sec: number }[] };
    const ovPath = path.join(dir, `${c.id}.zoom.json`);
    const ov: unknown = existsSync(ovPath) ? JSON.parse(readFileSync(ovPath, "utf8")) : {};
    let offsetMs = 0;
    if (c.mark) {
      const m = (ev.marks ?? []).find((x) => x.name === c.mark);
      if (!m) throw new Error(`zoom=auto: ${clipPath}: ${c.id}.events.json has no mark "${c.mark}"`);
      offsetMs = Math.round(m.sec * 1000);
    }
    return { keyframes: plan(ev, ov).keyframes, offsetMs };
  }
  throw new Error(
    `zoom=auto: no cursor log for ${clipPath} (looked for ${candidates.map((c) => `${c.id}.events.json`).join(", ")}). ` +
      `Record it with the capture tool (capture/README.md), which writes one beside the clip.`,
  );
}
