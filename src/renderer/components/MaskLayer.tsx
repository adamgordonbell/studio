import React from "react";
import { SrcVideo } from "../SrcVideo";
import type { Grade } from "../grade";
import { AbsoluteFill, Img, staticFile, useVideoConfig } from "remotion";
import { exactSrcFrame } from "../utils";

export const MaskLayer: React.FC<Record<string, unknown>> = (props) => {
  const src = props.src as string;
  const logo = props.logo as string | undefined;
  // where the mask starts in its video, and in the composition when a cut or lip-sync shift moves the two apart
  const startMs = (props.startMs as number) ?? 0;
  const atMs = (props.atMs as number | undefined) ?? startMs;
  const clipRect = props.clipRect as
    | { x: number; y: number; width: number; height: number; cornerRadius: number }
    | undefined;
  const { fps, width, height } = useVideoConfig();
  const trimFrame = exactSrcFrame(startMs, atMs, fps);

  // PIP clip mode: render video clipped to rounded rect (no VP9+alpha needed)
  if (clipRect) {
    const { x, y, width: rw, height: rh, cornerRadius: r } = clipRect;
    // Convert pixel bounds to percentages for the inset()
    const top = (y / height) * 100;
    const right = ((width - x - rw) / width) * 100;
    const bottom = ((height - y - rh) / height) * 100;
    const left = (x / width) * 100;
    // Corner radius as percentage of smaller dimension
    const rPct = (r / Math.min(width, height)) * 100;
    return (
      <AbsoluteFill
        style={{
          clipPath: `inset(${top}% ${right}% ${bottom}% ${left}% round ${rPct}%)`,
        }}
      >
        <SrcVideo
          src={staticFile(src)}
          grade={props.grade as Grade | undefined}
          muted
          trimBefore={trimFrame}
          objectFit="cover"
          style={{ width: "100%", height: "100%" }}
        />
      </AbsoluteFill>
    );
  }

  return (
    <AbsoluteFill>
      <SrcVideo
        src={staticFile(src)}
        grade={props.grade as Grade | undefined}
        trimBefore={trimFrame}
        objectFit="cover"
        transparent
        style={{ width: "100%", height: "100%" }}
      />
      {logo && (
        <Img
          src={staticFile(logo)}
          onError={(e) => {
            (e.target as HTMLImageElement).style.display = "none";
          }}
          style={{ position: "absolute", bottom: 40, right: 40, width: "8%", opacity: 0.5 }}
        />
      )}
    </AbsoluteFill>
  );
};
