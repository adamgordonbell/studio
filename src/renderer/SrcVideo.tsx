import React from "react";
import { OffthreadVideo, Sequence } from "remotion";
import { Video } from "@remotion/media";
import { gradeFilter, type Grade } from "./grade";
import { leadIn } from "./utils";

/**
 * Every video the renderer plays. `<Video>` from @remotion/media by default: it decodes the file itself, in the
 * preview and the render, and is faster than OffthreadVideo on this machine. REMOTION_OFFTHREAD_VIDEO=1 in the
 * environment of a render plays them with `<OffthreadVideo>` instead: on the render box, with no GPU, `<Video>`
 * decodes in software in every tab and was 8x slower (docs/render-performance.md). Both show the same frame for
 * the same trimBefore, so the switch changes speed only. Remotion hands only REMOTION_-named variables to the page,
 * at render time, so the cached bundle (src/render/bundle.ts) serves both.
 *
 * `grade`: the recording's colour grade (./grade.tsx), applied as a filter on the picture, the same in both tags,
 * the preview and the render, whether the file is the recording or its proxy. The filter itself is defined once
 * at the composition's root (GradeDefs).
 *
 * A negative `trimBefore` is a picture that starts before its file does; `<Video>` refuses one, so the file starts
 * those frames later instead (leadIn in ./utils).
 */
export const SrcVideo: React.FC<{
  src: string;
  muted?: boolean;
  trimBefore?: number;
  playbackRate?: number;
  objectFit?: "cover" | "contain";
  /** the file has alpha (VP9 webm): `<Video>` keeps it by itself, OffthreadVideo has to be told */
  transparent?: boolean;
  style?: React.CSSProperties;
  grade?: Grade;
}> = ({ objectFit, transparent, grade, style: given, trimBefore: asked, ...rest }) => {
  const g = gradeFilter(grade);
  const style = g ? { ...given, filter: [g, given?.filter].filter(Boolean).join(" ") } : given;
  const lead = leadIn(asked);
  const p = { ...rest, trimBefore: lead.trimBefore };
  const video =
    process.env.REMOTION_OFFTHREAD_VIDEO === "1" ? (
      <OffthreadVideo {...p} transparent={transparent} style={objectFit ? { ...style, objectFit } : style} />
    ) : (
      <Video
        {...p}
        objectFit={objectFit}
        // a render hands some files (HEVC) to OffthreadVideo by itself
        fallbackOffthreadVideoProps={transparent ? { transparent: true } : undefined}
        style={style}
      />
    );
  return lead.from > 0 ? (
    <Sequence from={lead.from} layout="none">
      {video}
    </Sequence>
  ) : (
    video
  );
};
