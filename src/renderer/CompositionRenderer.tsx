import React from "react";
import { AbsoluteFill, getRemotionEnvironment, Sequence, useVideoConfig } from "remotion";
import type { Composition, Layer } from "../types/composition";
import { compositionFrames } from "../compositor/frames";
import { msToFrame } from "./utils";
import { componentRegistry } from "./ComponentRegistry";
import { CompositionThemeProvider } from "./CompositionThemeProvider";
import { ensureFonts } from "./font";
import { GradeDefs, gradesIn } from "./grade";

const ContinuousLayer: React.FC<{ layer: Layer; totalDurationMs: number; fps: number }> = ({
  layer,
  totalDurationMs,
  fps,
}) => {
  const Component = layer.entries.length > 0 ? componentRegistry[layer.entries[0].component] : undefined;
  if (!Component) return null;

  const totalFrames = compositionFrames(totalDurationMs, fps);
  if (totalFrames <= 0) return null;

  const segments = layer.entries.map((e) => e.props as Record<string, unknown>);
  const segmentTimings = layer.entries.map((e) => ({ startMs: e.startMs, endMs: e.endMs }));

  return (
    <Sequence from={0} durationInFrames={totalFrames}>
      <Component segments={segments} segmentTimings={segmentTimings} durationMs={totalDurationMs} />
    </Sequence>
  );
};

export const CompositionVideo: React.FC<Composition> = (composition) => {
  ensureFonts(composition.fonts, composition.fontFallback);
  const { fps } = useVideoConfig();

  const sortedLayers = [...composition.layers].sort((a, b) => a.zIndex - b.zIndex);
  // each recording's colour grade, defined once here and referenced by every video that plays it (SrcVideo)
  const grades = React.useMemo(
    () => gradesIn(composition.layers.flatMap((l) => l.entries.map((e) => e.props as Record<string, unknown>))),
    [composition.layers],
  );

  const durationLabel = `${Math.floor(composition.durationMs / 60000)}:${String(Math.floor((composition.durationMs % 60000) / 1000)).padStart(2, "0")}`;

  return (
    <CompositionThemeProvider theme={composition.theme}>
      <AbsoluteFill style={{ backgroundColor: composition.theme.bg }}>
        <GradeDefs grades={grades} />
        {composition.name && getRemotionEnvironment().isStudio && (
          <div
            style={{
              position: "absolute",
              top: 8,
              left: 8,
              color: "rgba(255,255,255,0.5)",
              fontSize: 24,
              fontFamily: "monospace",
              zIndex: 9999,
              pointerEvents: "none",
            }}
          >
            {composition.name} ({durationLabel})
          </div>
        )}
        {sortedLayers.map((layer) => (
          <React.Fragment key={layer.name}>
            {layer.continuous ? (
              <ContinuousLayer layer={layer} totalDurationMs={composition.durationMs} fps={fps} />
            ) : (
              layer.entries.map((entry, i) => {
                const Component = componentRegistry[entry.component];
                if (!Component) return null;
                const startFrame = msToFrame(entry.startMs, fps);
                const durationInFrames = msToFrame(entry.endMs, fps) - startFrame;
                if (durationInFrames <= 0) return null;
                // An entry that plays a video (the PiP) mounts a second earlier, so its <video> has
                // opened and seeked before it shows; mounted cold, the preview stalls at its start.
                const hasVideo = typeof (entry.props as Record<string, unknown>).src === "string";
                return (
                  <Sequence
                    key={`${layer.name}-${entry.component}-${i}`}
                    from={startFrame}
                    durationInFrames={durationInFrames}
                    premountFor={hasVideo ? fps : 0}
                  >
                    <Component {...(entry.props as Record<string, unknown>)} />
                  </Sequence>
                );
              })
            )}
          </React.Fragment>
        ))}
      </AbsoluteFill>
    </CompositionThemeProvider>
  );
};
