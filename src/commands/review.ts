// `motion review`: a video to watch anywhere and answer with "at frame 4512" or "at 2:30.4". The native engine
// renders the whole composition from the proxies at half size and a low bitrate, with the frame number, the time,
// the timecode and the script's words there burned into a band under the picture (renderer/src/overlay.rs: the
// same lines the native preview's readout shows). Written to <project>/out/<script>-review.mp4, replaced by the next.
// The stamp is a flag of the renderer's, not part of the composition: no other render draws it.

import { rmSync } from "node:fs";
import path from "node:path";
import { span } from "../lib/trace";
import { publicDirFor } from "../paths";
import { nativeRender } from "../render/native";
import { partialPath, finishOutput } from "../render/outputs";
import { ROOT } from "./common";
import { ensurePipeline, propsFor } from "./pipeline";
import { publishAs, withRenderLock } from "./render";

/** 540p from a 1080p layout; x264 CRF 30: about 1 Mbit/s for a talking head over a deck. */
const REVIEW = { scale: 0.5, crf: 30 };

export function cmdReview(example: string, opts: { scale?: number; crf?: number } = {}): void {
  withRenderLock(example, `motion review ${example}`, () => {
    const { projectDir, outDir } = ensurePipeline(example, { reads: "proxy" });
    const output = path.join(outDir, "output-review.mp4");
    const partial = partialPath(output);
    rmSync(partial, { force: true });
    span("render", () => {
      nativeRender(
        { output: partial, propsPath: propsFor(projectDir, "proxy"), publicDir: publicDirFor(projectDir), cwd: ROOT },
        {
          timeline: path.join(outDir, "timeline.json"),
          scale: opts.scale ?? REVIEW.scale,
          crf: opts.crf ?? REVIEW.crf,
        },
      );
    });
    finishOutput(partial, output);
    const to = publishAs(example, output, "-review") ?? output;
    console.log(`→ review: ${to} (frame number, timecode and script in a band under the picture)`);
  });
}
