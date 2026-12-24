// Survey of what the real lock compositions use, for docs/native-renderer-coverage.md: every component, layout
// variant and prop the draw-list evaluator (src/compositor/) has to cover before a native renderer can replace
// Remotion.
//
//   tsx renderer/tools/compositor-inventory.ts [--projects ~/para/projects] [--status renderer/tools/compositor-coverage.json]
//                                       [--out docs/native-renderer-coverage.md] [--json inventory.json]
//
// Reads <projects>/*/lock/*.composition.json (not studio-ex-*), read only. A feature's count is the number of
// entries (or keys, pages, tokens: the row says) that use it. The status column and the notes come from
// renderer/tools/compositor-coverage.json, kept by hand: "validated" needs a Remotion frame compared in
// ~/sandbox/studio-next/eval (renderer/tools/compositor-eval.ts).

import { globSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Composition } from "../../src/types/composition";
import { planSwitches } from "../../src/renderer/switch-runs";
import { regionId, regionMoveAt, type RegionKey } from "../../src/regions/regions";

type Props = Record<string, unknown>;
const FPS = 30;

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

const projects = arg("projects", path.join(os.homedir(), "para/projects"));
const files = globSync(path.join(projects, "*/lock/*.composition.json"))
  .filter((f) => !f.includes("/studio-ex-"))
  .sort();

interface Row {
  count: number;
  comps: Set<string>;
  unit: string;
}
const rows = new Map<string, Row>();
function add(feature: string, comp: string, unit = "entries", n = 1): void {
  let r = rows.get(feature);
  if (!r) rows.set(feature, (r = { count: 0, comps: new Set(), unit }));
  r.count += n;
  r.comps.add(comp);
}

const media: Record<string, { sources: number; missing: string[] }> = {};

for (const file of files) {
  const project = path.basename(path.dirname(path.dirname(file)));
  const script = path.basename(file).replace(".composition.json", "");
  const name = `${project}/${script}`;
  const c = JSON.parse(readFileSync(file, "utf-8")) as Composition;
  const theme = c.theme;
  add(`frame: ${c.width}×${c.height}`, name, "compositions");
  if (c.renderScale && c.renderScale !== 1) add(`frame: renderScale ${c.renderScale}`, name, "compositions");
  add(`theme: font ${theme.font}`, name, "compositions");

  const srcs = new Set<string>();
  for (const layer of c.layers) {
    const entries = layer.entries as { component: string; startMs: number; endMs: number; props: Props }[];
    for (const e of entries) {
      if (typeof e.props.src === "string" && e.component !== "stack") srcs.add(e.props.src);
      for (const img of (e.props.images as string[] | undefined) ?? []) srcs.add(img);
    }

    if (layer.continuous && entries[0]?.component === "video") {
      const { runs, phases } = planSwitches(
        entries.map((e) => e.props),
        entries.map((e) => ({ startMs: e.startMs, endMs: e.endMs })),
        FPS,
      );
      add("video: source runs (one tag each; a cut between them)", name, "runs", runs.length);
      runs.forEach((run, ri) => {
        if (ri === 0) return;
        const ph = phases[ri];
        if (ph) add(`video: switch ${ph.type}${ph.dir ? ` ${ph.dir}` : ""}`, name, "switches");
        else if (run.enter) add("video: switch stamped but no room for it (drawn as a cut)", name, "switches");
        else add("video: switch cut", name, "switches");
      });
      for (const e of entries) {
        const p = e.props;
        const layout = p.layout as string | { widthFrac?: number; heightFrac?: number };
        add(
          `video: layout ${typeof layout === "string" ? layout : "widthFrac" in layout ? "split (side)" : "stack (top/bottom)"}`,
          name,
        );
        const cam = p.camera as { preset?: string; zoom?: number; origin?: string } | undefined;
        if (cam?.preset) add(`video: camera preset ${cam.preset}`, name);
        if (cam?.zoom && cam.zoom !== 1) add("video: camera zoom + origin (static punch-in)", name);
        const segs = (p.zoomSegments as { type: string; push?: unknown; holdEndMs?: number }[] | undefined) ?? [];
        for (const z of segs) {
          add(
            `video: zoom segment ${z.type}${z.push ? " (push)" : z.type === "breathe" ? " (cosine)" : ""}${z.holdEndMs ? " (hold + release)" : ""}`,
            name,
            "segments",
          );
        }
        if (theme.seamPunch && (p.seamsMs as number[] | undefined)?.length)
          add("video: seam punch (theme.seamPunch, seams in the entry)", name);
        if (p.coverFrac) add("video: coverFrac (recording wider than the frame, face-centred)", name);
        if (p.grade) add("video: grade", name);
        if ((p.pipRegionKeys as unknown[] | undefined)?.length && segs.length)
          add("video: zoom yields to the camera's region (pipRegionKeys)", name);
        if (((p.sourceStartMs as number | undefined) ?? e.startMs) < 0)
          add("video: negative source start (leadIn)", name);
      }
      continue;
    }

    for (const e of entries) {
      const p = e.props;
      const keys = (p.regionKeys as RegionKey[] | undefined) ?? [];
      const boxes = keys.map((k) => k.box).filter((b): b is NonNullable<typeof b> => !!b);
      const region = (kind: string): void => {
        if (!boxes.length) return;
        if (boxes.some((b) => typeof b.r === "string" && parseFloat(b.r) > 0))
          add(`${kind}: region radius in % (elliptical)`, name);
        if (boxes.some((b) => typeof b.r === "number" && b.r > 0)) add(`${kind}: region radius in px`, name);
        if (boxes.some((b) => b.o < 1)) add(`${kind}: region opacity < 1 (fades with the slide)`, name);
        if (boxes.some((b) => b.b)) add(`${kind}: region blur (b, content blur)`, name);
        if (boxes.some((b) => b.fit === "frame"))
          add(`${kind}: region fit=frame (a window on the full-frame video)`, name);
        if (boxes.some((b) => b.m)) add(`${kind}: region blend ${boxes.find((b) => b.m)!.m}`, name);
        if (boxes.some((b) => b.w >= 0.999 && b.h >= 0.999)) add(`${kind}: region fills the frame`, name);
        if (keys.some((k) => !k.box)) add(`${kind}: region leaves the screen inside the entry (box null)`, name);
        const durFrames = Math.round((e.endMs / 1000) * FPS) - Math.round((e.startMs / 1000) * FPS);
        let moves = false;
        for (let f = 0; f < durFrames && !moves; f++) moves = !!regionMoveAt(p, f, FPS);
        if (moves) add(`${kind}: region moves or reshapes (motion blur by edge speed)`, name);
      };

      switch (e.component) {
        case "pip": {
          const pos = (p.pos as string | undefined) ?? "tr";
          if (regionId(pos) !== undefined) {
            add("pip: in a deck region", name);
            region("pip");
            if (theme.pipZoom && theme.pipZoom !== 1) add("pip: region with theme.pipZoom (zoomed face crop)", name);
          } else {
            add(`pip: corner ${pos}, shape ${theme.pipShape ?? "wide"} (border + shadow)`, name);
            if (theme.pipZoom && theme.pipZoom !== 1) add("pip: corner with theme.pipZoom (zoomed face crop)", name);
          }
          const enter = p.enter as { type: string; durationMs: number } | undefined;
          const exit = p.exit as { type: string; durationMs: number } | undefined;
          if (enter) add(`pip: enter ${enter.type}`, name);
          if (exit) add(`pip: exit ${exit.type}`, name);
          const moveFrom = p.moveFrom as string | undefined;
          if (moveFrom && moveFrom !== pos && regionId(pos) === undefined)
            add(
              `pip: corner glide (moveFrom ${regionId(moveFrom) !== undefined ? "a region" : "another corner"})`,
              name,
            );
          if (theme.seamPunch && (p.seamsMs as number[] | undefined)?.length) add("pip: seam punch", name);
          for (const z of (p.zoomSegments as { type: string; push?: unknown }[] | undefined) ?? [])
            add(`pip: zoom verb ${z.type}${z.push ? " (push)" : ""}`, name, "segments");
          if (p.grade) add("pip: grade", name);
          if (p.atMs !== undefined && p.atMs !== p.startMs)
            add("pip: source time ≠ composition time (cut recording)", name);
          break;
        }
        case "shot": {
          const pos = p.pos as string | undefined;
          if (regionId(pos) !== undefined) {
            add(boxes.some((b) => b.src) ? "shot: a slide's <Clip> region" : "shot: in a deck region", name);
            region("shot");
          } else add(`shot: pos ${pos ?? "full"}`, name);
          const sync = p.sync as { atMs: number; srcMs: number }[] | undefined;
          if (sync?.length) {
            const offsetOnly = sync.length === 1 && sync[0].atMs <= 0 && p.srcDurationMs === undefined;
            add(
              offsetOnly ? "shot: live clock (one sync point, trimmed)" : "shot: synced clock (held frames, <Freeze>)",
              name,
            );
          }
          if (p.srcDurationMs !== undefined && !p.loop && (p.srcDurationMs as number) < e.endMs - e.startMs)
            add("shot: holds its last frame past the clip's end", name);
          if (p.loop) add("shot: loop", name);
          if (p.focus) add("shot: focus (object-position)", name);
          if ((p.focusKeys as unknown[] | undefined)?.length) add("shot: focus keys (slides between positions)", name);
          if (p.zoom && p.zoom !== 1) add("shot: zoom + origin (push-in)", name);
          if ((p.zoomKeys as unknown[] | undefined)?.length) add("shot: zoom=auto (screen-zoom view keys)", name);
          if (p.fadeInMs) add("shot: fadeInMs (crossfade with a settle)", name);
          if (p.slideInMs) add("shot: slide in", name);
          if (p.slideOutMs) add("shot: slide out", name);
          if (p.grade) add("shot: grade", name);
          if (p.pictureShiftMs) add("shot: pictureShiftMs (lip-sync shift)", name);
          break;
        }
        case "overlay": {
          add(`overlay: pos ${(p.pos as string | undefined) ?? "center"}`, name);
          if (p.host) add("overlay: with a host claim (planner data; the renderer ignores it)", name);
          break;
        }
        case "deck-over": {
          add("deck-over", name);
          if (p.fadeInMs) add("deck-over: fade in", name);
          if (p.fadeOutMs) add("deck-over: fade out", name);
          break;
        }
        case "caption": {
          const pages = p.pages as { tokens: Props[] }[];
          const style = (p.style as string | undefined) ?? "tiktok";
          add(`caption: style ${style}`, name);
          add("caption: pages", name, "pages", pages.length);
          if (p.plate) add(`caption: plate ${p.plate as string}`, name);
          if (p.y !== undefined) add("caption: y", name);
          if (p.size !== undefined) add("caption: size", name);
          if (p.width !== undefined) add("caption: width", name);
          if (regionId(p.pos) !== undefined) add("caption: in a deck region", name);
          for (const page of pages) {
            for (const t of page.tokens) {
              if (t.emphasis) add("caption: emphasis token (scale bump + underline)", name, "tokens");
              if (t.code) add("caption: code token (monospace pill)", name, "tokens");
              if (t.badge) add("caption: badge image", name, "tokens");
              if (t.displayText === "") add("caption: hidden token (displayText empty)", name, "tokens");
              else if (t.displayText !== undefined) add("caption: displayText rewrite", name, "tokens");
            }
          }
          break;
        }
        case "audio": {
          add(`audio: ${p.channels === 1 ? "mono (−3 dB)" : "stereo"}`, name, "tracks");
          if (p.volume !== undefined && p.volume !== 1) add("audio: volume", name, "tracks");
          if (p.sourceStartMs) add("audio: source offset", name, "tracks");
          break;
        }
        case "stack": {
          add("stack: image stack (rotated cards, spring entrances)", name);
          add("stack: images", name, "images", (p.images as string[]).length);
          if (p.bg) add(`stack: bg ${p.bg as string}`, name);
          break;
        }
        default:
          add(`${e.component}: (a component outside the eight)`, name);
      }
    }
  }
  const root = path.dirname(path.dirname(file));
  media[name] = { sources: srcs.size, missing: [...srcs].filter((s) => !existsSync(path.join(root, s))) };
}

// Variants the renderer has that no real composition uses: listed so the table says so.
for (const f of [
  "video: layout split (side)",
  "video: layout stack (top/bottom)",
  "video: switch push",
  "video: switch slide",
  "pip: enter fade",
  "pip: enter slide",
  "pip: corner tl",
  "shot: pos center / left / right / pip-*",
  "overlay: pos other than full",
  "caption: style clean",
  "caption: plate light",
  "mask",
]) {
  if (![...rows.keys()].some((k) => k.startsWith(f))) rows.set(f, { count: 0, comps: new Set(), unit: "entries" });
}

interface Status {
  status: string;
  note?: string;
}
const statusFile = arg(
  "status",
  path.join(path.dirname(new URL(import.meta.url).pathname), "compositor-coverage.json"),
);
const status: Record<string, Status> = existsSync(statusFile)
  ? (JSON.parse(readFileSync(statusFile, "utf-8")) as Record<string, Status>)
  : {};
/** The longest status key the feature starts with. */
function statusOf(feature: string): Status {
  let best = "";
  for (const k of Object.keys(status)) if (feature.startsWith(k) && k.length > best.length) best = k;
  return best ? status[best] : { status: "not yet" };
}

const order = ["frame", "theme", "video", "pip", "shot", "deck-over", "overlay", "caption", "stack", "audio", "mask"];
const sorted = [...rows.entries()].sort(([a], [b]) => {
  const ga = order.findIndex((o) => a.startsWith(o));
  const gb = order.findIndex((o) => b.startsWith(o));
  return ga - gb || a.localeCompare(b);
});

const short = (comps: Set<string>): string =>
  comps.size === 0 ? "none" : comps.size === files.length ? `all ${files.length}` : [...comps].sort().join(", ");

const lines: string[] = [];
lines.push("| Feature | Count | Compositions | Status | Note |", "|---|---|---|---|---|");
for (const [feature, r] of sorted) {
  const s =
    r.count === 0
      ? { status: statusOf(feature).status + " (unused)", note: statusOf(feature).note }
      : statusOf(feature);
  lines.push(
    `| ${feature} | ${r.count}${r.unit === "entries" ? "" : ` ${r.unit}`} | ${short(r.comps)} | ${s.status} | ${s.note ?? ""} |`,
  );
}
const table = lines.join("\n");

const mediaLines = ["| Composition | Sources | Missing locally |", "|---|---|---|"];
for (const [name, m] of Object.entries(media))
  mediaLines.push(`| ${name} | ${m.sources} | ${m.missing.length ? m.missing.join(", ") : "none"} |`);

const out = arg("out", "");
const jsonOut = arg("json", "");
if (jsonOut) {
  writeFileSync(
    jsonOut,
    JSON.stringify(
      {
        files,
        rows: sorted.map(([feature, r]) => ({
          feature,
          count: r.count,
          unit: r.unit,
          compositions: [...r.comps].sort(),
        })),
        media,
      },
      null,
      2,
    ) + "\n",
  );
}
if (out) {
  // the doc keeps its hand-written parts: only what is between the markers is replaced
  const doc = existsSync(out) ? readFileSync(out, "utf-8") : "";
  const put = (text: string, marker: string, body: string): string => {
    const a = `<!-- ${marker}:start -->`;
    const b = `<!-- ${marker}:end -->`;
    const block = `${a}\n${body}\n${b}`;
    return text.includes(a) ? text.replace(new RegExp(`${a}[\\s\\S]*${b}`), () => block) : `${text}\n${block}\n`;
  };
  writeFileSync(out, put(put(doc, "inventory", table), "media", mediaLines.join("\n")));
  console.error(`${sorted.length} features over ${files.length} compositions → ${out}`);
} else console.log(table + "\n\n" + mediaLines.join("\n"));
