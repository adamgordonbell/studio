// Frame arithmetic shared by the Remotion renderer (src/renderer/utils.ts re-exports these) and the draw-list
// evaluator. Pure: no React, no Remotion.

/** The composition's frame rate: every engine renders at it, and frame numbers count at it. */
export const FPS = 30;

/** How many frames a composition `durationMs` long runs: a last part of a frame gets a whole one. */
export function compositionFrames(durationMs: number, fps = FPS): number {
  return Math.ceil((durationMs / 1000) * fps);
}

/** Convert milliseconds to frame number. */
export function msToFrame(ms: number, fps: number): number {
  return Math.round((ms / 1000) * fps);
}

/**
 * The frame after the last one something ending at `endMs` is on. A time that reaches the composition's end means
 * its last rendered frame, which rounding misses when the composition ends in the first half of a frame (340 ms is
 * 10.2 frames: 11 are rendered, and 340 ms rounds to 10); any earlier end is rounded like every other time.
 */
export function endFrameAt(endMs: number, durationMs: number, fps: number): number {
  const end = msToFrame(endMs, fps);
  return endMs >= durationMs ? Math.max(end, compositionFrames(durationMs, fps)) : end;
}

/** The frames an entry is on, and its length. */
export interface EntryFrames {
  startFrame: number;
  /** the frame after its last (endFrameAt) */
  endFrame: number;
  /** its own length in frames, rounded: what its exit is timed from. One less than the frames it is on when it is
   *  carried onto the composition's last frame, so the exit stays where it was and is over on that frame, and an
   *  entry with no exit holds. */
  lengthFrames: number;
}

/** When an entry is on screen, in every engine; null when it is too short to have a frame. */
export function entryFrames(
  entry: { startMs: number; endMs: number },
  durationMs: number,
  fps: number,
): EntryFrames | null {
  const startFrame = msToFrame(entry.startMs, fps);
  const lengthFrames = msToFrame(entry.endMs, fps) - startFrame;
  if (lengthFrames <= 0) return null;
  return { startFrame, endFrame: endFrameAt(entry.endMs, durationMs, fps), lengthFrames };
}

/** Convert frame number to milliseconds. */
export function frameToMs(frame: number, fps: number): number {
  return (frame / fps) * 1000;
}

/**
 * The source frame to start a piece of video on, not rounded: the piece sits at `startMs` in the composition and
 * shows its video's `sourceStartMs` there. Remotion starts it on the output frame nearest `startMs`, so the source
 * start moves by the same part of a frame. A tag handed a fractional start shows the camera frame on screen at that
 * instant (docs/render-performance.md § Reading the recordings): rounded to whole output frames, a 29.97 fps camera
 * under a 30 fps output showed the frame before or after it at some cuts, and lip sync applied this way missed by a
 * frame. Equal times give the whole frame msToFrame does.
 */
export function exactSrcFrame(sourceStartMs: number, startMs: number, fps: number): number {
  return msToFrame(startMs, fps) + ((sourceStartMs - startMs) / 1000) * fps;
}

/**
 * A start before the file's own: a recording with no cut whose first shot is planned a few frames before 0 has a
 * negative source start, and @remotion/media's <Video> and <Audio> refuse a negative `trimBefore` (OffthreadVideo
 * took one). Start the file `from` frames later, on `trimBefore`, a frame of its own: every frame that has a source
 * frame shows the one it did.
 */
export function leadIn(trimBefore: number | undefined): { from: number; trimBefore: number | undefined } {
  if (trimBefore === undefined || trimBefore >= 0) return { from: 0, trimBefore };
  const from = Math.ceil(-trimBefore);
  return { from, trimBefore: trimBefore + from };
}
