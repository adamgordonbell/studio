import React from "react";
import { Composition } from "remotion";
import type { CalculateMetadataFunction } from "remotion";
import { z } from "zod";
import { compositionFrames, FPS } from "../compositor/frames";
import { CompositionVideo } from "./CompositionRenderer";

const compositionSchema = z.object({
  name: z.string().optional(),
  durationMs: z.number(),
  width: z.number(),
  height: z.number(),
  theme: z.object({
    fg: z.string(),
    bg: z.string(),
    accent: z.string(),
    secondary: z.string(),
    primary: z.string(),
    panelBg: z.string(),
    titleBg: z.string(),
    titleText: z.string(),
    font: z.string(),
    pipShape: z.enum(["wide", "square", "circle"]).optional(),
    pipZoom: z.number().optional(),
    seamPunch: z.number().optional(),
    listBg: z.string().optional(),
  }),
  layers: z.array(z.any()),
  fonts: z
    .array(
      z.object({
        family: z.string(),
        weight: z.number(),
        style: z.enum(["normal", "italic"]),
        path: z.string(),
        sha256: z.string(),
      }),
    )
    .optional(),
  fontFallback: z.array(z.string()).optional(),
});

const calculateMetadata: CalculateMetadataFunction<z.infer<typeof compositionSchema>> = ({ props }) => {
  return {
    fps: FPS,
    durationInFrames: compositionFrames(props.durationMs),
    width: props.width,
    height: props.height,
  };
};

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="Timeline"
      component={CompositionVideo as unknown as React.FC<z.infer<typeof compositionSchema>>}
      calculateMetadata={calculateMetadata}
      schema={compositionSchema}
      width={1080}
      height={1920}
      defaultProps={{
        durationMs: 0,
        width: 1080,
        height: 1920,
        theme: {
          fg: "#ffffff",
          bg: "#0a0a2e",
          accent: "#7c3aed",
          secondary: "#a78bfa",
          primary: "#1e1b4b",
          panelBg: "rgba(15, 10, 40, 0.85)",
          titleBg: "rgba(15, 10, 40, 0.9)",
          titleText: "#ffffff",
          font: "Inter",
        },
        layers: [],
      }}
    />
  );
};
