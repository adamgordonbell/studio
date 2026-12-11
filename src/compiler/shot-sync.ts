// Word-synced shots: `> [n]: sync <seconds>` puts a moment of the shot above it (a screen capture's
// pointer landing on a button) on the word at [n], the way `beat` places a graphic's moments.
//
//   > [4]: shot inputs/clips/stacks.mp4 dur=next
//   > [5]: sync 1.33        the clip's 1.33 s lands on [5]
//   > [6]: sync 3.51
//
// Between two points the clip holds, then plays into the next point at normal speed; when the words
// come faster than the clip, that stretch plays faster instead. After the last point it plays on
// and holds its last frame. Anchored to words, so a re-cut take re-times it.
//
// `> [n]: focus 70% 40%` works the same way for the part of the clip a narrower hole keeps: from [n] the
// crop slides to that point (a 16:9 capture in a 9:16 frame shows a third of its width).

import { execFileSync } from "node:child_process";
import path from "node:path";
import type { Action, FaceBoundsSample, Phrase, ShotAction, SyncAction } from "../types/timeline";
import { getFaceBoundsOver } from "../planner/video";
import { planShotZoom } from "../screen-zoom/load";

export { syncedSourceMs, type SyncPoint } from "../renderer/shot-time";

function actionTimeMs(phrase: Phrase, anchor: number | "^", padStart?: number): number | undefined {
  const base = anchor === "^" ? phrase.startMs : phrase.anchors.find((a) => a.index === anchor)?.startMs;
  return base === undefined ? undefined : base + (padStart ?? 0);
}

/** Fold each `sync` into the shot above it as `sync: SyncPoint[]`, and drop the sync cues. Mutates. */
export function foldShotSyncs(phrases: Phrase[]): void {
  let shot: { action: ShotAction; startMs: number } | undefined;
  for (const phrase of phrases) {
    const kept: Action[] = [];
    for (const action of phrase.actions) {
      if (action.verb === "shot") {
        const startMs = actionTimeMs(phrase, action.anchor, action.padStart);
        shot = startMs === undefined ? undefined : { action, startMs };
        // clock=live: the clip's time is the composition's, from the shot's start on
        if (action.live && startMs !== undefined) action.sync = [{ atMs: 0, srcMs: startMs }];
        kept.push(action);
      } else if (action.verb === "sync") {
        const s: SyncAction = action;
        if (!shot) throw new Error(`sync ${s.srcMs / 1000}: no shot above it`);
        if (shot.action.live) throw new Error(`sync ${s.srcMs / 1000}: the shot above it runs on clock=live`);
        const atMs = actionTimeMs(phrase, s.anchor, s.padStart);
        if (atMs === undefined) continue;
        const points = (shot.action.sync ??= []);
        points.push({ atMs: atMs - shot.startMs, srcMs: s.srcMs });
      } else if (action.verb === "focus") {
        if (!shot) throw new Error(`focus ${action.focus}: no shot above it`);
        const atMs = actionTimeMs(phrase, action.anchor, action.padStart);
        if (atMs === undefined) continue;
        (shot.action.focusKeys ??= []).push({ atMs: atMs - shot.startMs, focus: action.focus });
      } else {
        kept.push(action);
      }
    }
    phrase.actions = kept;
  }
}

/** Stamp each shot with its clip's length (srcDurationMs), so a shot held past its clip shows the
 *  clip's last frame instead of nothing. One ffprobe per file. Mutates. */
/** A video file's length in ms (ffprobe), or undefined when it can't be read. */
export function videoLengthMs(file: string): number | undefined {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], {
      encoding: "utf-8",
    });
    const secs = Number(out.trim());
    return secs > 0 ? Math.floor(secs * 1000) : undefined;
  } catch {
    return undefined;
  }
}

export function stampShotLengths(phrases: Phrase[], projectDir: string): void {
  const lengths = new Map<string, number | undefined>();
  for (const phrase of phrases) {
    for (const action of phrase.actions) {
      if (action.verb !== "shot") continue;
      const file = path.resolve(projectDir, action.src);
      if (!lengths.has(file)) lengths.set(file, videoLengthMs(file));
      const ms = lengths.get(file);
      if (ms !== undefined) action.srcDurationMs = ms;
    }
  }
}

/** `zoom=auto` shots: plan their zooms from the capture's cursor log (src/screen-zoom/). Mutates. */
export function stampShotZooms(phrases: Phrase[], projectDir: string): void {
  for (const phrase of phrases) {
    for (const action of phrase.actions) {
      if (action.verb !== "shot" || !action.autoZoom) continue;
      const z = planShotZoom(path.resolve(projectDir, action.src));
      action.zoomKeys = z.keyframes;
      action.zoomOffsetMs = z.offsetMs;
    }
  }
}

/**
 * A clock=live shot of one of the script's VIDEOs, with no focus=: crop it to the face, from that VIDEO's face
 * bounds over the whole recording (a webcam doesn't move). Mutates. Edits on that VIDEO are refused: a live shot's
 * clock is the composition's, which is the recording's only when nothing is cut.
 */
export function stampLiveShots(
  phrases: Phrase[],
  projectDir: string,
  videos: { src: string; edits?: string; cuts?: string; faces?: FaceBoundsSample[] }[],
): void {
  for (const phrase of phrases)
    for (const action of phrase.actions) {
      if (action.verb !== "shot" || !action.live) continue;
      const file = path.resolve(projectDir, action.src);
      const v = videos.find((x) => path.resolve(projectDir, x.src) === file);
      if (v?.edits || v?.cuts)
        throw new Error(
          `shot ${action.src} clock=live: its VIDEO has edits=/cuts=, so its clock isn't the composition's`,
        );
      if (action.focus !== undefined || !v?.faces?.length) continue;
      const f = getFaceBoundsOver(v.faces, 0, Number.MAX_SAFE_INTEGER);
      if (f) action.focus = `${((f.x + f.width / 2) * 100).toFixed(1)}% ${((f.y + f.height / 2) * 100).toFixed(1)}%`;
    }
}
