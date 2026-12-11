import React from "react";
import { Audio } from "@remotion/media";
import { SrcVideo } from "./SrcVideo";
import type { Grade } from "./grade";
import { Freeze, Sequence, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { syncedSourceMs, type SyncPoint } from "./shot-time";
import { exactSrcFrame, leadIn } from "./utils";
import type { ImgAnimation, InfoCardPos, Position, ListSegment, Token } from "../types/timeline";
import type { ListStyle, ListLayout, ListSide, ListSize } from "../types/timeline";
import type { AudioProps, CaptionProps } from "../types/composition";
import { TitleCardOverlay } from "./components/TitleCardOverlay";
import { AnimatedImage } from "./components/AnimatedImage";
import { TitlePill, PillIcon } from "./components/TitlePill";
import { NameCardOverlay } from "./components/NameCardOverlay";
import { InfoCard } from "./components/InfoCard";
import { LowerThirdBanner } from "./components/LowerThirdBanner";
import { Confetti } from "./components/Confetti";
import { Speedometer } from "./components/Speedometer";
import { Transition } from "./components/Transition";
import { CompareOverlay } from "./components/CompareOverlay";
import { SequenceOverlay } from "./components/SequenceOverlay";
import { CaptionPhrase } from "./components/CaptionPhrase";
import { ListPanelOverlay } from "./components/ListPanelOverlay";
import { DefinitionRun } from "./components/DefinitionRun";
import { GaugeRun } from "./components/GaugeRun";
import { ListSectionIntro } from "./components/ListSectionIntro";
import { ImageStack } from "./components/ImageStack";
import { ContinuousVideo } from "./components/ContinuousVideo";
import { PipLayer } from "./components/PipLayer";
import { MaskLayer } from "./components/MaskLayer";
import { viewAt, type ZoomKeyframe } from "../screen-zoom/camera";
import { regionAt, regionId, regionStyle } from "../regions/regions";

// Component type: receives props from composition entry
type CompositionComponent = React.FC<Record<string, unknown>>;

// --- Position presets ---

const PIP_SIZE = "35%";
const PIP_MARGIN = 20;

const positionStyles: Record<Position, React.CSSProperties> = {
  full: { top: 0, left: 0, width: "100%", height: "100%", position: "absolute" },
  contain: {
    top: 0,
    left: 0,
    width: "100%",
    height: "100%",
    position: "absolute",
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
  },
  center: {
    position: "absolute",
    top: "15%",
    left: "5%",
    width: "90%",
    height: "70%",
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
  },
  top: {
    position: "absolute",
    top: 0,
    left: 0,
    width: "100%",
    height: "50%",
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
  },
  bottom: {
    position: "absolute",
    bottom: 0,
    left: 0,
    width: "100%",
    height: "50%",
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
  },
  right: {
    position: "absolute",
    top: "15%",
    right: "5%",
    width: "42%",
    height: "70%",
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
  },
  left: {
    position: "absolute",
    top: "15%",
    left: "5%",
    width: "42%",
    height: "70%",
    display: "flex",
    justifyContent: "center",
    alignItems: "center",
  },
  "pip-tl": { position: "absolute", top: PIP_MARGIN, left: PIP_MARGIN, width: PIP_SIZE, height: PIP_SIZE },
  "pip-tr": { position: "absolute", top: PIP_MARGIN, right: PIP_MARGIN, width: PIP_SIZE, height: PIP_SIZE },
  "pip-bl": { position: "absolute", bottom: PIP_MARGIN, left: PIP_MARGIN, width: PIP_SIZE, height: PIP_SIZE },
  "pip-br": { position: "absolute", bottom: PIP_MARGIN, right: PIP_MARGIN, width: PIP_SIZE, height: PIP_SIZE },
};

export const componentRegistry: Record<string, CompositionComponent> = {};

// --- Structural component adapters ---

componentRegistry.video = (props: Record<string, unknown>) => (
  <ContinuousVideo
    segments={props.segments as Record<string, unknown>[]}
    segmentTimings={props.segmentTimings as { startMs: number; endMs: number }[]}
  />
);

componentRegistry.pip = PipLayer;

const AudioEntry: React.FC<Record<string, unknown>> = (props) => {
  const p = props as unknown as AudioProps;
  const { fps } = useVideoConfig();
  const trimBefore = p.sourceStartMs != null ? Math.round((p.sourceStartMs / 1000) * fps) : undefined;
  // <Audio> puts a mono file in both channels at full level; ffmpeg, which mixed renders before it, put each 3 dB
  // down, and a mono recording keeps that level
  const level = (p.volume ?? 1) * (p.channels === 1 ? Math.SQRT1_2 : 1);
  // a sound planned to start before its file does starts those frames later (leadIn)
  const lead = leadIn(trimBefore);
  const audio = <Audio src={staticFile(p.src)} volume={level} trimBefore={lead.trimBefore} />;
  return lead.from > 0 ? (
    <Sequence from={lead.from} layout="none">
      {audio}
    </Sequence>
  ) : (
    audio
  );
};
componentRegistry.audio = AudioEntry;

componentRegistry.caption = (props: Record<string, unknown>) => {
  const p = props as unknown as CaptionProps;
  if (!p.pages || p.pages.length === 0) return null;
  return (
    <CaptionPhrase
      pages={p.pages}
      phraseStartMs={p.pages[0].startMs}
      style={p.style ?? "tiktok"}
      y={p.y}
      size={p.size}
      width={p.width}
      plate={p.plate}
      region={p.regionKeys ? { regionKeys: p.regionKeys, regionFromMs: p.regionFromMs } : undefined}
    />
  );
};

componentRegistry.mask = MaskLayer;

// --- Overlay component adapters ---

componentRegistry["list-panel"] = (props: Record<string, unknown>) => {
  const segment: ListSegment = {
    title: props.title as string,
    items: props.items as { text: string; revealMs: number; icon?: string }[],
    listStyle: props.listStyle as ListStyle,
    listLayout: props.listLayout as ListLayout,
    panelSide: props.panelSide as ListSide,
    panelSize: (props.panelSize as ListSize) ?? "compact",
    startMs: props.startMs as number,
    panelStartMs: props.startMs as number,
    panelEndMs: typeof props.durationMs === "number" ? (props.startMs as number) + props.durationMs : 0,
  };
  return <ListPanelOverlay segment={segment} blur={props.blur !== false} />;
};

componentRegistry["definition-run"] = (props: Record<string, unknown>) => {
  return (
    <DefinitionRun
      heading={props.heading as string | undefined}
      source={props.source as string | undefined}
      segments={props.segments as { startMs: number; endMs: number; visibleTokens: Token[] }[]}
      runStartMs={props.runStartMs as number}
    />
  );
};

componentRegistry["gauge-run"] = (props: Record<string, unknown>) => {
  return (
    <GaugeRun
      segments={props.segments as { startMs: number; endMs: number }[]}
      runStartMs={props.runStartMs as number}
    />
  );
};

componentRegistry["list-section-intro"] = (props: Record<string, unknown>) => {
  return (
    <ListSectionIntro
      title={props.title as string}
      items={props.items as { text: string; reveal: boolean }[]}
      variant={(props.variant as number) ?? 0}
      durationMs={(props.durationMs as number) ?? 5000}
    />
  );
};

componentRegistry["title-card"] = (props: Record<string, unknown>) => (
  <TitleCardOverlay
    text={props.text as string}
    durationMs={(props.durationMs as number) ?? 5000}
    rings={props.rings !== false}
    fadeMs={props.fadeMs as number | undefined}
  />
);

componentRegistry.stack = (props: Record<string, unknown>) => (
  <ImageStack
    images={(props.images as string[]) ?? []}
    durationMs={(props.durationMs as number) ?? 5000}
    bg={props.bg as string | undefined}
  />
);

componentRegistry.img = (props: Record<string, unknown>) => {
  const pos = (props.pos as Position) ?? "center";
  const containerStyle = positionStyles[pos] ?? positionStyles.center;
  const isFullOrPip = pos === "full" || pos.startsWith("pip-");
  return (
    <AnimatedImage
      src={props.src as string}
      containerStyle={containerStyle}
      isFullOrPip={isFullOrPip}
      pos={pos}
      anim={props.anim as "slide-down" | "slide-up" | "fade" | undefined}
      zoom={props.zoom as number | undefined}
      durationMs={(props.durationMs as number) ?? 2000}
    />
  );
};

componentRegistry.title = (props: Record<string, unknown>) => (
  <TitlePill
    text={props.text as string}
    pos={props.pos as "left" | "right" | "center" | "top" | undefined}
    icon={props.icon as PillIcon | undefined}
  />
);

componentRegistry["name-card"] = (props: Record<string, unknown>) => (
  <NameCardOverlay
    name={props.name as string}
    title={props.title as string}
    durationMs={(props.durationMs as number) ?? 4000}
    logo={props.logo as string | undefined}
    pos={props.pos as "top" | undefined}
  />
);

componentRegistry["info-card"] = (props: Record<string, unknown>) => (
  <InfoCard
    icon={props.icon as string | undefined}
    title={props.title as string | undefined}
    sub={props.sub as string | undefined}
    photo={props.photo as string | undefined}
    pos={props.pos as InfoCardPos | undefined}
    anim={props.anim as ImgAnimation | undefined}
    pile={props.pile as number | undefined}
    durationMs={(props.durationMs as number) ?? 3000}
  />
);

componentRegistry["lower-third"] = (props: Record<string, unknown>) => (
  <LowerThirdBanner
    text={props.text as string}
    durationMs={(props.durationMs as number) ?? 3000}
    logo={props.logo as string | undefined}
    pos={props.pos as "top" | undefined}
  />
);

componentRegistry.confetti = (props: Record<string, unknown>) => (
  <Confetti durationMs={(props.durationMs as number) ?? 2000} intensity={(props.intensity as number) ?? 1} />
);

componentRegistry.speedometer = (props: Record<string, unknown>) => (
  <Speedometer value={(props.value as number) ?? 75} durationMs={(props.durationMs as number) ?? 4000} />
);

componentRegistry.transition = (props: Record<string, unknown>) => (
  <Transition
    type={(props.type as "iris" | "gradient" | "dip") ?? "iris"}
    durationMs={(props.durationMs as number) ?? 800}
    colors={props.colors as string | undefined}
  />
);

componentRegistry.compare = (props: Record<string, unknown>) => (
  <CompareOverlay
    left={props.left as string}
    right={props.right as string}
    title={props.title as string | undefined}
    left-result={props["left-result"] as string | undefined}
    right-result={props["right-result"] as string | undefined}
    bg={props.bg as string | undefined}
    durationMs={(props.durationMs as number) ?? 8000}
  />
);

componentRegistry.sequence = (props: Record<string, unknown>) => (
  <SequenceOverlay
    items={props.items as { text: string; revealMs: number }[]}
    startMs={props.startMs as number}
    bg={props.bg as string | undefined}
    durationMs={(props.durationMs as number) ?? 5000}
  />
);

componentRegistry.shot = (props: Record<string, unknown>) => <Shot {...props} />;

/**
 * A live shot's first frame: srcMs on the composition's clock, which Remotion starts on a whole output frame, moved
 * on by its recording's lip-sync shift as a part of a frame (exactSrcFrame), not rounded with it.
 */
function liveTrim(srcMs: number, shiftMs: number | undefined, fps: number): number {
  return exactSrcFrame(srcMs, srcMs - (shiftMs ?? 0), fps);
}

/** A shot: its clip from the start, or on its `sync` points' clock; held on the last frame past the clip. */
/** A "x% y%" point as numbers. */
function point(p: string): [number, number] {
  const [x, y] = p.replace(/%/g, "").trim().split(/\s+/).map(Number);
  return [x, y];
}

/**
 * The part of its clip a shot keeps at msIn, as an object-position: `focus=` on the shot, then each `focus` cue
 * from its word on, sliding there over FOCUS_MS. Undefined when the shot has neither (the clip's middle).
 */
function focusAt(props: Record<string, unknown>, msIn: number): string | undefined {
  const keys = props.focusKeys as { atMs: number; focus: string }[] | undefined;
  const first = props.focus as string | undefined;
  if (!keys?.length) return first;
  const FOCUS_MS = 700;
  let [x, y] = point(first ?? "50% 50%");
  for (const k of keys) {
    if (msIn <= k.atMs) break;
    const t = Math.min(1, (msIn - k.atMs) / FOCUS_MS);
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const [tx, ty] = point(k.focus);
    x += (tx - x) * e;
    y += (ty - y) * e;
  }
  return `${x.toFixed(2)}% ${y.toFixed(2)}%`;
}

function Shot(props: Record<string, unknown>) {
  const pos = (props.pos as Position) ?? "full";
  const frame = useCurrentFrame();
  const { fps, width: outW } = useVideoConfig();
  // pos=region:<id>: the box the deck's slide leaves for it this frame (src/regions/regions.ts)
  const inRegion = regionId(props.pos) !== undefined;
  const box = inRegion ? regionAt(props, frame, fps) : null;
  if (inRegion && !box) return null;
  const style: React.CSSProperties = box ? regionStyle(box, outW) : positionStyles[pos];
  const sync = props.sync as SyncPoint[] | undefined;
  const lenMs = props.srcDurationMs as number | undefined;
  const msIn = (frame / fps) * 1000;
  let srcMs = sync && sync.length > 0 ? syncedSourceMs(sync, msIn) : msIn;
  // loop: start over at the clip's end (a slide's <Clip loop>); otherwise hold the last whole frame of the clip,
  // when its length is known and passed
  const lastMs = lenMs !== undefined ? Math.max(0, lenMs - 1000 / fps) : undefined;
  if (lastMs !== undefined) srcMs = props.loop && lastMs > 0 ? srcMs % lastMs : Math.min(srcMs, lastMs);
  // zoom=auto: the part of the capture in view at this moment of it (src/screen-zoom/). The clip is laid
  // out at its zoomed size rather than CSS-scaled, so a 2160 capture is sampled at its own resolution.
  const zoomKeys = props.zoomKeys as ZoomKeyframe[] | undefined;
  const view = zoomKeys?.length ? viewAt(zoomKeys, (srcMs + ((props.zoomOffsetMs as number) ?? 0)) / 1000, fps) : null;
  // A shot on one sync point at its start (clock=live, `shot <deck>`) is the clip from srcMs on at 1x: trim the
  // clip instead of freezing on its frame. <Freeze> past the composition's last frame is clamped to it, so a live
  // shot that starts in the second half of the video held on one wrong frame.
  const offsetOnly = sync?.length === 1 && sync[0].atMs <= 0 && lenMs === undefined;
  const video = (
    <SrcVideo
      src={staticFile(props.src as string)}
      grade={props.grade as Grade | undefined}
      muted
      {...(offsetOnly ? { trimBefore: liveTrim(sync[0].srcMs, props.pictureShiftMs as number | undefined, fps) } : {})}
      objectFit="cover"
      style={{
        ...(view
          ? {
              position: "absolute",
              left: `${(-view.x0 * 100) / view.w}%`,
              top: `${(-view.y0 * 100) / view.w}%`,
              width: `${100 / view.w}%`,
              height: `${100 / view.w}%`,
            }
          : { width: "100%", height: "100%" }),
        // clock=live shots crop to the face (or focus=)
        ...(focusAt(props, msIn) ? { objectPosition: focusAt(props, msIn) } : {}),
        ...(pos !== "full" && !inRegion && { borderRadius: 12, boxShadow: "0 4px 24px rgba(0,0,0,0.4)" }),
      }}
    />
  );
  const remapped = Math.abs(srcMs - msIn) > 0.5;
  // push in on the clip's clock (so a sync'd click still lands zoomed), eased over ZOOM_MS
  const zoom = props.zoom as number | undefined;
  let transform: string | undefined;
  if (zoom && zoom !== 1) {
    const ZOOM_MS = 900;
    const x = Math.min(1, Math.max(0, (srcMs - ((props.zoomAtMs as number) ?? 0)) / ZOOM_MS));
    const k = x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    transform = `scale(${1 + (zoom - 1) * k})`;
  }
  // a shot that follows another crossfades in over it, with a slight settle
  const fadeMs = props.fadeInMs as number | undefined;
  const f = fadeMs ? Math.min(1, msIn / fadeMs) : 1;
  const fe = 1 - Math.pow(1 - f, 3);
  const inner = remapped && !offsetOnly ? <Freeze frame={Math.round((srcMs / 1000) * fps)}>{video}</Freeze> : video;
  // in=slide: this shot pushes in from the right; the one before it is pushed off to the left
  const ease3 = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const slideIn = props.slideInMs as number | undefined;
  const outAt = props.slideOutAtMs as number | undefined;
  const outMs = props.slideOutMs as number | undefined;
  let slideX = 0;
  if (slideIn) slideX = 100 * (1 - ease3(Math.min(1, msIn / slideIn)));
  if (outAt !== undefined && outMs) slideX = -100 * ease3(Math.min(1, Math.max(0, (msIn - outAt) / outMs)));
  return (
    <div
      style={{
        ...style,
        // in a region: the slide's opacity for it, times the crossfade's
        opacity: fe * (box?.o ?? 1),
        ...(box?.m ? { mixBlendMode: box.m as React.CSSProperties["mixBlendMode"] } : {}),
        overflow: "hidden",
        transform: slideX ? `translateX(${slideX}%)` : undefined,
      }}
    >
      <div
        style={{
          width: "100%",
          height: "100%",
          transform: [fadeMs ? `scale(${1.03 - 0.03 * fe})` : "", transform ?? ""].join(" ").trim() || undefined,
          transformOrigin: (props.origin as string | undefined) ?? "50% 50%",
        }}
      >
        {inner}
      </div>
    </div>
  );
}

// A deck's over pass (src/deck/over.ts): what the slide draws on top of the videos in its regions, with alpha.
// The deck runs on the composition clock, so it plays from the entry's start time; it fades with the switches
// into and out of the deck.
const DeckOver: React.FC<Record<string, unknown>> = (props) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const ms = (frame / fps) * 1000;
  const durMs = props.durMs as number;
  const fadeIn = (props.fadeInMs as number) || 0;
  const fadeOut = (props.fadeOutMs as number) || 0;
  const opacity = Math.min(fadeIn ? Math.min(1, ms / fadeIn) : 1, fadeOut ? Math.min(1, (durMs - ms) / fadeOut) : 1);
  return (
    <div style={{ position: "absolute", inset: 0, opacity: Math.max(0, opacity) }}>
      <SrcVideo
        src={staticFile(props.src as string)}
        muted
        trimBefore={Math.round(((props.fromMs as number) / 1000) * fps)}
        transparent
        style={{ width: "100%", height: "100%" }}
      />
    </div>
  );
};
componentRegistry["deck-over"] = (props: Record<string, unknown>) => <DeckOver {...props} />;

componentRegistry.overlay = (props: Record<string, unknown>) => {
  const pos = (props.pos as Position) ?? "center";
  const style = positionStyles[pos];
  return (
    <div style={style}>
      <SrcVideo
        src={staticFile(props.src as string)}
        grade={props.grade as Grade | undefined}
        muted
        objectFit="contain"
        transparent
        style={{ width: "100%", height: "100%" }}
      />
    </div>
  );
};
