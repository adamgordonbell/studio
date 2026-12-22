// The frame plan for a video layer's runs and the switch transitions between them: pure
// arithmetic on the composition's video entries, kept out of ContinuousVideo so it can be tested
// without Remotion.

import type { SwitchEnter } from "../types/composition";
import type { SwitchDir } from "../types/timeline";
import { compositionFrames } from "../compositor/frames";
import { exactSrcFrame, msToFrame } from "./utils";

export interface SegmentTiming {
  startMs: number;
  endMs: number;
}

/**
 * A camera-switch transition as one side of it sees it. It runs over the frames
 * [cutFrame − halfFrames, cutFrame + halfFrames): the outgoing run stays up through it and the
 * incoming shot is drawn over it, so the cut itself stays on its anchor word.
 */
export interface SwitchPhase {
  type: SwitchEnter["type"];
  dir?: SwitchDir;
  cutFrame: number;
  halfFrames: number;
  /** false: the moving frames are not motion-blurred */
  blur?: boolean;
  /** whip, zoom: the brightness bump's peak (absent: the type's default) */
  flash?: number;
  /** whip, zoom: source frames the incoming shot has before the cut (cuts=/edits=); its crossfade starts no
   *  earlier than that. The window itself is not shortened: these show the incoming shot only after the cut. */
  handleFrames?: number;
  /** zoom: one side has no face (a slide or a screen, likely text), so the smear is shorter and lighter */
  text?: boolean;
}

/** A contiguous source run: consecutive segments one video element can play without seeking. */
export interface SourceRun {
  startMs: number;
  endMs: number;
  sourceStartMs: number;
  segIndices: number[];
  enter?: SwitchEnter;
}

export interface RunFrames {
  startFrame: number;
  endFrame: number;
  /** the source frame shown at startFrame: fractional, exactSrcFrame */
  srcFrame: number;
}

/**
 * Group consecutive segments into contiguous source runs. A new run starts when sourceStartMs
 * doesn't match what linear playback would produce, or when the segment enters with a switch
 * transition (its source is drawn early, over the run before).
 */
export function groupRuns(segments: Record<string, unknown>[], segmentTimings: SegmentTiming[]): SourceRun[] {
  const runs: SourceRun[] = [];
  for (let i = 0; i < segments.length; i++) {
    const sourceStartMs = (segments[i].sourceStartMs as number | undefined) ?? segmentTimings[i].startMs;
    const timing = segmentTimings[i];
    const enter = segments[i].enter as SwitchEnter | undefined;

    const lastRun = runs[runs.length - 1];
    if (lastRun && !enter) {
      const expectedSource = lastRun.sourceStartMs + (timing.startMs - lastRun.startMs);
      if (Math.abs(sourceStartMs - expectedSource) < 1) {
        lastRun.endMs = timing.endMs;
        lastRun.segIndices.push(i);
        continue;
      }
    }

    runs.push({
      startMs: timing.startMs,
      endMs: timing.endMs,
      sourceStartMs,
      segIndices: [i],
      ...(enter && lastRun ? { enter } : {}),
    });
  }
  return runs;
}

/**
 * Frame windows per run, then the switch transitions between them. A transition at run r's start
 * holds run r−1 for half the window past the cut and starts run r half the window after it, with
 * the incoming shot drawn over both from half the window before the cut. Each half is capped so
 * the two halves a short run takes part in (one at each end) still fit inside it, and so the
 * incoming shot never reaches before its source's first frame, or (under cuts=/edits=) before the
 * kept range it starts in: those frames were cut, and a player can't be asked for a negative trim.
 *
 * With the composition's `durationMs`, a last run that reaches its end stays up through the last frame rendered
 * (compositionFrames counts a part of a frame as one; rounding the run's end would leave that frame empty).
 */
export function planSwitches(
  segments: Record<string, unknown>[],
  segmentTimings: SegmentTiming[],
  fps: number,
  durationMs?: number,
): { runs: SourceRun[]; frames: RunFrames[]; phases: (SwitchPhase | undefined)[] } {
  const runs = groupRuns(segments, segmentTimings);
  const frames = runs.map((run) => ({
    startFrame: msToFrame(run.startMs, fps),
    endFrame: msToFrame(run.endMs, fps),
    srcFrame: exactSrcFrame(run.sourceStartMs, run.startMs, fps),
  }));
  const phases = runs.map((run, ri): SwitchPhase | undefined => {
    if (!run.enter || ri === 0) return undefined;
    const prevLen = frames[ri - 1].endFrame - frames[ri - 1].startFrame;
    const thisLen = frames[ri].endFrame - frames[ri].startFrame;
    // the handle: source frames before the run's first that the incoming half may show
    const handle = Math.min(
      Math.floor(frames[ri].srcFrame),
      run.enter.handleMs != null ? msToFrame(run.enter.handleMs, fps) : Infinity,
    );
    const smears = run.enter.type === "whip" || run.enter.type === "zoom";
    const halfFrames = Math.min(
      msToFrame(run.enter.durationMs / 2, fps),
      Math.floor(prevLen / 2),
      Math.floor(thisLen / 2),
      smears ? Infinity : handle,
    );
    if (halfFrames <= 0) return undefined;
    // a zoom to or from a shot with no face: a slide or a screen, where a full radial smear stripes the letters
    const faceless = (i: number | undefined) => i !== undefined && !segments[i]?.faceBounds;
    const text = run.enter.type === "zoom" && (faceless(runs[ri - 1].segIndices.at(-1)) || faceless(run.segIndices[0]));
    return {
      type: run.enter.type,
      dir: run.enter.dir,
      cutFrame: frames[ri].startFrame,
      halfFrames,
      ...(run.enter.blur === false ? { blur: false } : {}),
      ...(run.enter.flash != null ? { flash: run.enter.flash } : {}),
      ...(smears && handle < halfFrames ? { handleFrames: handle } : {}),
      ...(text ? { text: true } : {}),
    };
  });
  // after the switches, whose windows are measured on the rounded lengths
  const last = runs.at(-1);
  if (last && durationMs !== undefined && last.endMs >= durationMs)
    frames[frames.length - 1].endFrame = compositionFrames(durationMs, fps);
  return { runs, frames, phases };
}

/** The source frame the incoming shot starts on: half the window before the run's first, never before frame 0. */
export function incomingTrim(frames: RunFrames, phase: SwitchPhase): number {
  // a whip or zoom keeps the source's own timing even before frame 0: those frames are simply not drawn
  if (phase.type === "whip" || phase.type === "zoom") return frames.srcFrame - phase.halfFrames;
  return Math.max(0, frames.srcFrame - phase.halfFrames);
}
