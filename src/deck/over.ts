// What a deck marks for Studio: regions (holes Studio fills with video) and over content (drawn on top of those
// videos, captured alone with alpha; render.ts). Found without a browser: from the deck's build when there is
// one (is the add-on's Region or Over component in the bundle? A component is only bundled when something uses
// it, however that something is written), plus the bare attributes in the deck's text; from the text alone
// before a build exists. The capture checks the page against the answer (render.ts).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Composition, OverlayEntry } from "../types/composition";
import { deckSources, readDeckDeps } from "./hash";

/** The deck's own files: where its slides are written and its components (hash.ts deckSources). */
export const deckFiles = (entry: string): string[] => deckSources(entry).filter((f) => fs.statSync(f).isFile());

/** Whether any of the deck's files match `re`. */
function deckMentions(entry: string, re: RegExp): boolean {
  return deckFiles(entry).some((f) => re.test(fs.readFileSync(f, "utf8")));
}

const ADDON_COMPONENTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../deck/addon/components");

/** A pattern for a marker tag, or any add-on component built on it (<Stage> has regions and over content). */
function marker(tag: string, attr: string): RegExp {
  const names = [tag];
  if (fs.existsSync(ADDON_COMPONENTS))
    for (const f of fs.readdirSync(ADDON_COMPONENTS)) {
      const name = path.basename(f, ".vue");
      if (
        f.endsWith(".vue") &&
        name !== tag &&
        new RegExp(`<${tag}\\b`).test(fs.readFileSync(path.join(ADDON_COMPONENTS, f), "utf8"))
      )
        names.push(name);
    }
  return new RegExp(`<(${names.join("|")})\\b${attr ? `|${attr}` : ""}`);
}

/** The add-on component a bundled module is (`Over` for …/addon/components/Over.vue), or undefined. */
export function addonComponentOf(module: string): string | undefined {
  return /(?:^|\/)addon\/components\/([^/]+)\.vue$/.exec(module.replaceAll("\\", "/"))?.[1];
}

/**
 * Whether the deck's build has any of these add-on components in it. undefined: no build to ask. A module is
 * matched by its path under the add-on (addon/components/<Name>.vue), not by its absolute path: studio-deps.json
 * names the files of whichever Studio checkout built the deck, and a build is shared by every checkout (a
 * worktree, a pinned version) that uses the same runtime.
 */
export function bundles(buildDir: string | undefined, names: string[]): boolean | undefined {
  const deps = readDeckDeps(buildDir);
  if (!deps) return undefined;
  const wanted = new Set(names);
  return deps.modules.some((m) => wanted.has(addonComponentOf(m) ?? ""));
}

/** Whether a deck marks any regions: a Region or Clip (or a component built on one), or data-studio-region. */
export const usesRegions = (entry: string, buildDir?: string) =>
  (bundles(buildDir, ["Region", "Clip"]) ??
    (deckMentions(entry, marker("Region", "")) || deckMentions(entry, /<Clip\b/))) ||
  deckMentions(entry, /data-studio-region/);

/** Whether a deck draws anything over Studio's videos: an Over (or a component built on it), or data-studio-over. */
export const usesOver = (entry: string, buildDir?: string) =>
  (bundles(buildDir, ["Over"]) ?? deckMentions(entry, marker("Over", ""))) || deckMentions(entry, /data-studio-over/);

/** The over pass's video beside the deck's: deck.mp4 → deck.over.webm */
export const overFileFor = (video: string) => video.replace(/\.mp4$/, "") + ".over.webm";

/** Whether a deck draws anything behind the person in its hole: a Behind (or a component built on it), or
 *  data-studio-behind. */
export const usesBehind = (entry: string, buildDir?: string) =>
  (bundles(buildDir, ["Behind"]) ?? deckMentions(entry, marker("Behind", ""))) ||
  deckMentions(entry, /data-studio-behind/);

/** The behind pass's video beside the deck's: deck.mp4 → deck.behind.webm */
export const behindFileFor = (video: string) => video.replace(/\.mp4$/, "") + ".behind.webm";

/** The over layer sits above region shots (2) and list panels (5), below captions (7) and the PiP (9). */
export const OVER_Z = 6;
/** A PiP that fills one of the deck's regions is part of the slide: it sits with the region shots (2), under
 * Studio's own graphics (img 3, overlays 4, list panels 5) and the over pass (layRegionPips). */
export const REGION_PIP_Z = 2.5;
/** The behind pass sits just above the camera in its hole (2.5) and is marked behind the person, so the person is
 *  drawn again over it (src/compositor/occlude.ts); region shots (2) are under it too, Studio's graphics over it. */
export const BEHIND_Z = 2.6;

/**
 * Put each deck's over pass on top of the videos that fill its regions: one `deck-over` entry per stretch where
 * the deck is the base video. The deck runs on the composition clock, so the entry plays the over video from its
 * own start time. A switch's fade into or out of the deck fades the over layer with it.
 * `overs`: the deck's video path (as the video entries name it) → its over pass's path.
 */
export function attachDeckOver(composition: Composition, overs: Record<string, string>): void {
  attachDeckPass(composition, overs, { name: "deck-over", zIndex: OVER_Z });
}

/**
 * The deck's behind pass (<Behind>), laid like the over pass but just above the camera in its hole, and marked
 * `behind: ["person"]`, so the camera's person is drawn again over it.
 */
export function attachDeckBehind(composition: Composition, behinds: Record<string, string>): void {
  attachDeckPass(composition, behinds, { name: "deck-behind", zIndex: BEHIND_Z, behind: ["person"] });
}

function attachDeckPass(
  composition: Composition,
  overs: Record<string, string>,
  o: { name: string; zIndex: number; behind?: string[] },
): void {
  if (!Object.keys(overs).length) return;
  const video = composition.layers.find((l) => l.name === "video");
  if (!video) return;
  const entries: OverlayEntry[] = [];
  const all = video.entries as OverlayEntry[];
  for (let i = 0; i < all.length; i++) {
    const src = all[i].props.src as string;
    const over = overs[src];
    if (!over) continue;
    let j = i;
    while (j + 1 < all.length && all[j + 1].props.src === src && all[j + 1].startMs <= all[j].endMs + 1) j++;
    const fadeInMs = (all[i].props.enter as { durationMs?: number } | undefined)?.durationMs ?? 0;
    const fadeOutMs = (all[j + 1]?.props.enter as { durationMs?: number } | undefined)?.durationMs ?? 0;
    // a switch away fades the next track in over the deck after the deck's last entry ends: run on through it
    const endMs = Math.min(composition.durationMs, all[j].endMs + fadeOutMs);
    entries.push({
      startMs: all[i].startMs,
      endMs,
      component: "deck-over",
      props: {
        src: over,
        fromMs: all[i].startMs,
        durMs: endMs - all[i].startMs,
        fadeInMs,
        fadeOutMs,
        ...(o.behind ? { behind: o.behind } : {}),
      },
    });
    i = j;
  }
  if (entries.length) {
    composition.layers.push({ name: o.name, zIndex: o.zIndex, entries });
    composition.layers.sort((a, b) => a.zIndex - b.zIndex);
  }
}

/**
 * Move the PiPs placed in a deck's regions (`active deck pip=head pos=region:<id>`) out of the PiP layer (9, above
 * everything Studio draws) into the slide's plane: over the region shots, under Studio's graphics and the deck's
 * over pass. A camera that is the whole frame in a slide's hole would otherwise cover every overlay (a name card,
 * a kit graphic) and every list. Run after the passes that find the PiPs by the layer's name.
 */
export function layRegionPips(composition: Composition): void {
  const pip = composition.layers.find((l) => l.name === "pip");
  if (!pip) return;
  const inRegion = (e: unknown) => {
    const pos = (e as OverlayEntry).props.pos;
    return typeof pos === "string" && pos.startsWith("region:");
  };
  const region = pip.entries.filter(inRegion);
  if (!region.length) return;
  pip.entries = pip.entries.filter((e) => !inRegion(e));
  if (!pip.entries.length) composition.layers.splice(composition.layers.indexOf(pip), 1);
  composition.layers.push({ name: "pip-region", zIndex: REGION_PIP_Z, entries: region });
  composition.layers.sort((a, b) => a.zIndex - b.zIndex);
}
