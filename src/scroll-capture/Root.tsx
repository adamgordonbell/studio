import React from "react";
import { Composition } from "remotion";
import type { CalculateMetadataFunction } from "remotion";
import { z } from "zod";
import { ScrollCapture } from "./ScrollCapture";

const FPS = 30;

const scrollCaptureSchema = z.object({
  screenshot: z.string(),
  imageHeight: z.number(),
  durationSec: z.number(),
  width: z.number().default(1280),
  height: z.number().default(720),
  scrollStart: z.number().default(0),
  scrollEnd: z.number().default(1),
});

const calculateMetadata: CalculateMetadataFunction<z.infer<typeof scrollCaptureSchema>> = ({ props }) => {
  return {
    fps: FPS,
    durationInFrames: Math.ceil(props.durationSec * FPS),
    width: props.width,
    height: props.height,
  };
};

export const ScrollCaptureRoot: React.FC = () => {
  return (
    <Composition
      id="ScrollCapture"
      component={ScrollCapture}
      calculateMetadata={calculateMetadata}
      schema={scrollCaptureSchema}
      width={1280}
      height={720}
      defaultProps={{
        screenshot: "screenshot.png",
        imageHeight: 0,
        durationSec: 8,
        width: 1280,
        height: 720,
        scrollStart: 0,
        scrollEnd: 1,
      }}
    />
  );
};
