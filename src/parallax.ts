// The 2.5D camera move, at compile (docs/parallax.md). A camera window with `parallax=` or `dof=` needs two things
// for each recording it shows: the person matte over the stretches it plays (made by applyMattes, as for a layer
// behind the person) and a clean plate of the room (src/tools/plate.ts). This stamps the plate on the camera's
// entries as `props.plate`, with the match for each entry's stretch; evaluate() then draws the move in planes
// (src/compositor/parallax.ts). Without a plate, or where the camera moved, the move is the slow zoom as it was.
import { existsSync } from "node:fs";
import path from "node:path";
import { isDeckSrc, isDeckVideo } from "./deck/materialize";
import { sharedOutDir, toPublicPath } from "./paths";
import { MatteUnavailableError } from "./tools/matte";
import { ensureNear, ensurePlate, flatReason, matchFor, type Near } from "./tools/plate";
import type { PlateRef } from "./compositor/parallax";
import type { Composition } from "./types/composition";
import type { BreatheSegment, ZoomSegment } from "./types/timeline";

type Props = Record<string, unknown>;

/** The camera entries a move with depth is drawn on, with the stretch of the recording (ms) each plays under it. */
function depthEntries(composition: Composition) {
  const out: {
    layer: number;
    entry: number;
    src: string;
    range: [number, number];
    at: [number, number];
    near: boolean;
  }[] = [];
  composition.layers.forEach((layer, li) => {
    layer.entries.forEach((e, ei) => {
      if (e.component !== "video") return;
      const p = e.props as Props;
      const src = p.src as string | undefined;
      const from = p.sourceStartMs as number | undefined;
      if (!src || isDeckSrc(src) || isDeckVideo(src) || p.layout !== "full") return;
      const segs = ((p.zoomSegments as ZoomSegment[] | undefined) ?? []).filter(
        (z): z is BreatheSegment => z.type === "breathe" && !!z.depth,
      );
      for (const z of segs) {
        const lo = Math.max(z.startMs, e.startMs);
        const hi = Math.min(z.endMs, e.endMs);
        if (hi <= lo) continue;
        const base = (from ?? 0) - ((p.atMs as number | undefined) ?? e.startMs);
        out.push({
          layer: li,
          entry: ei,
          src,
          range: [base + lo, base + hi],
          at: [lo, hi],
          near: z.depth?.near !== false,
        });
      }
    });
  });
  return out;
}

/** Composition-time windows a move with depth is drawn in: they need the person matte, as a layer behind does. */
export function depthWindows(composition: Composition): [number, number][] {
  return depthEntries(composition).map((d) => d.at);
}

/** Make each recording's plate (and its matches) and stamp `props.plate` on the camera entries that move in depth. */
export function applyParallax(
  composition: Composition,
  o: {
    projectDir: string;
    outDir: string;
    readFrom?: (src: string) => string | undefined;
    log?: (s: string) => void;
  },
): Composition {
  const entries = depthEntries(composition);
  if (!entries.length) return composition;
  o.log?.("Parallax: the move with depth is drawn by the native engine; Remotion draws it as a plain slow zoom");
  const bySrc = new Map<string, typeof entries>();
  for (const d of entries) bySrc.set(d.src, [...(bySrc.get(d.src) ?? []), d]);
  const stamps = new Map<string, PlateRef>();
  for (const [src, ds] of bySrc) {
    const abs = path.resolve(o.projectDir, src);
    if (!existsSync(abs)) continue;
    const readFrom = o.readFrom?.(src);
    try {
      const analysisDir = sharedOutDir(o.projectDir, o.outDir, "analysis");
      const plate = ensurePlate(abs, {
        analysisDir,
        windowsMs: ds.map((d) => d.range),
        readFrom: readFrom && path.resolve(o.projectDir, readFrom),
        log: o.log,
      });
      if (!plate.meta.locked) {
        o.log?.(
          `⚠ Parallax: ${path.basename(src)}: the camera did not hold still where the move is drawn ` +
            `(${plate.meta.shiftPx.p90} px between samples, 90th percentile): a plate cannot stay put behind it, so ` +
            `the move is a plain slow zoom`,
        );
        continue;
      }
      const publicPlate = toPublicPath(o.projectDir, plate.file);
      // a mic arm in front of the person moves as a third, nearer layer (near=auto, the default)
      const near: Near | undefined = ds.some((d) => d.near)
        ? ensureNear(abs, plate, { analysisDir, log: o.log })
        : undefined;
      const nearRef =
        near?.mask && near.far
          ? { far: toPublicPath(o.projectDir, near.far), mask: toPublicPath(o.projectDir, near.mask) }
          : undefined;
      let flat = 0;
      let unclean = 0;
      for (const d of ds) {
        // a stretch with no match is flat: shot after the camera moved off the plate's position, or the plate is not
        // clean round the person there (it would show as a halo)
        const gain = matchFor(plate.meta, d.range[0], d.range[1]);
        if (!gain) {
          if (flatReason(plate.meta, d.range[0], d.range[1]) === "unusable") unclean++;
          else flat++;
        } else if (d.near && nearRef)
          // the room is the plate with the near object painted out; the near layer is the plate as built
          stamps.set(`${d.layer}/${d.entry}`, {
            src: nearRef.far,
            gain,
            near: { src: publicPlate, mask: nearRef.mask },
          });
        else stamps.set(`${d.layer}/${d.entry}`, { src: publicPlate, gain });
      }
      if (flat)
        o.log?.(
          `⚠ Parallax: ${path.basename(src)}: ${flat} of ${ds.length} stretches were shot with the camera off the ` +
            `plate's position (moved mid-take): they are a plain slow zoom`,
        );
      if (unclean)
        o.log?.(
          `⚠ Parallax: ${path.basename(src)}: ${unclean} of ${ds.length} stretches would show the plate unclean ` +
            `round the person (a halo${plate.meta.fillFailed ? `; the generated fill failed: ${plate.meta.fillFailed}` : ""}): ` +
            `they are a plain slow zoom`,
        );
    } catch (err) {
      if (!(err instanceof MatteUnavailableError)) throw err;
      o.log?.(`Parallax: ${path.basename(src)} has no plate, so the move is a plain slow zoom: ${err.message}`);
    }
  }
  if (!stamps.size) return composition;
  return {
    ...composition,
    layers: composition.layers.map((layer, li) => ({
      ...layer,
      entries: layer.entries.map((e, ei) => {
        const plate = stamps.get(`${li}/${ei}`);
        return plate ? ({ ...e, props: { ...(e.props as Props), plate } } as typeof e) : e;
      }),
    })),
  };
}
