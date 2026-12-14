// What changed since the last render: the time windows where the new composition can differ from the
// output on disk, so `render --changed` re-renders only those and splices them in.
//
// A render records what it was built from (out/<output>.built.json): the composition and, for each
// deck, its hash and click list. The diff against the current build is conservative:
//   - a changed duration, size or theme, a layer whose own settings changed, another engine or another picture
//     encoding → a full render
//   - changed fonts (a file, its hash, the fallback chain) → the span of every entry that draws text
//   - an entry added, removed or edited → its span (old and new)
//   - a deck whose components, styles or headmatter changed → every span that shows it
//   - a deck whose clicks moved or whose slides changed → the stretches where the deck is in a
//     different state, entered it at a different moment or from a different state, or either slide
//     involved changed, wherever an entry shows it
// A file edited in place under the same path (an image, a proxy) is not seen; render in full.
import type { Composition } from "./types/composition";
import type { DeckClick } from "./deck/materialize";

export interface BuiltDeck {
  /** the public path the composition's entries use for this deck's video */
  src: string;
  /** deck hashes (src/deck/hash.ts): everything but the slides, and each slide */
  global: string;
  slides: string[];
  clicks: DeckClick[];
}
export interface Built {
  composition: Composition;
  decks: Record<string, BuiltDeck>;
  /** what the render read for each recording (src/commands/pipeline.ts, Reads); none before it was recorded */
  reads?: "proxy" | "recording";
  /** the engine that rendered it (src/render/native.ts, Engine); Remotion before it was recorded */
  engine?: "remotion" | "native";
  /** how a native render encoded its picture (src/render/native.ts, NATIVE_PICTURE); a native record without it
   *  was full-range yuvj420p, BT.601 */
  picture?: string;
}
export type Window = [startMs: number, endMs: number];
export type Changes = { full: string } | { full?: undefined; windows: Window[] };

/** Windows closer than this are rendered as one: each separate window costs a Remotion start-up. */
export const MERGE_GAP_MS = 3000;

export function mergeWindows(ws: Window[], gapMs = MERGE_GAP_MS): Window[] {
  const out: Window[] = [];
  for (const [s, e] of [...ws].filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && s - last[1] <= gapMs) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/**
 * Deck-time stretches where two renders of a deck show different frames: its click lists, and
 * optionally each render's per-slide hashes (slides[n - 1]).
 */
export function deckDiff(
  a: DeckClick[],
  b: DeckClick[],
  durationMs: number,
  slidesA: string[] = [],
  slidesB: string[] = [],
): Window[] {
  // what decides a frame: the state and its slide, when it was entered, and what it was entered from
  const keyAt = (cs: DeckClick[], slides: string[], t: number) => {
    let j = -1;
    while (j + 1 < cs.length && cs[j + 1].atMs <= t) j++;
    if (j < 0) return "none";
    const st = (c: DeckClick) =>
      `${c.slide}:${c.click}${c.face ? `~${JSON.stringify(c.face)}` : ""}#${slides[c.slide - 1] ?? ""}`;
    const p = cs[j - 1];
    return `${p ? st(p) : "start"}>${st(cs[j])}@${cs[j].atMs}`;
  };
  const cuts = [...new Set([0, ...a.map((c) => c.atMs), ...b.map((c) => c.atMs), durationMs])]
    .filter((t) => t <= durationMs)
    .sort((x, y) => x - y);
  const out: Window[] = [];
  for (let i = 0; i + 1 < cuts.length; i++)
    if (keyAt(a, slidesA, cuts[i]) !== keyAt(b, slidesB, cuts[i])) out.push([cuts[i], cuts[i + 1]]);
  return mergeWindows(out, 0);
}

type Entry = Composition["layers"][number]["entries"][number];

// Composition-time windows where an entry shows deck-time window w
function shownAt(entries: Entry[], src: string, ws: Window[]): Window[] {
  const out: Window[] = [];
  for (const e of entries) {
    const props = e.props as Record<string, unknown>;
    if (props.src !== src) continue;
    const from = typeof props.sourceStartMs === "number" ? props.sourceStartMs : 0;
    for (const [s, t] of ws) {
      const a = Math.max(e.startMs, s - from + e.startMs);
      const b = Math.min(e.endMs, t - from + e.startMs);
      if (b > a) out.push([a, b]);
    }
  }
  return out;
}

/** Components that draw no text of ours (pictures, sound; a deck's text is in its capture): a font change leaves
 *  their spans alone. Any other component, a new one included, is re-rendered when the fonts change. */
const NO_TEXT = new Set(["video", "pip", "audio", "mask", "stack", "img", "confetti", "shot", "deck-over", "overlay"]);

/** What a composition's text is drawn in (docs/fonts.md). A composition from before has none: Studio's defaults,
 *  which a compile now writes out, so the first render after it re-renders the text once. */
const fontsKey = (c: Composition) => JSON.stringify([c.fonts ?? null, c.fontFallback ?? null]);

/** Why everything changed between two builds, or undefined when the change can be found piece by piece (also the
 *  native preview's test before it re-evaluates only some frames, src/render/preview-list.ts). */
export function fullChange(prev: Built, cur: Built): string | undefined {
  const p = prev.composition;
  const c = cur.composition;
  if (p.durationMs !== c.durationMs) return `duration changed (${p.durationMs} → ${c.durationMs} ms)`;
  if (p.width !== c.width || p.height !== c.height) return "size changed";
  if (JSON.stringify(p.theme) !== JSON.stringify(c.theme)) return "theme changed";
  // One output holds one engine's pictures. A splice of the other engine's would re-encode the whole video (the
  // two are not encoded alike), leave most of it the old engine's under a record naming the new one, and every
  // --changed after it would re-encode it all again.
  const engine = (b: Built) => b.engine ?? "remotion";
  if (engine(prev) !== engine(cur)) return `engine changed (${engine(prev)} → ${engine(cur)})`;
  // the same goes for one engine's change of encoding (the native renderer's full range → limited, 2026-12)
  const picture = (b: Built) => b.picture ?? (engine(b) === "native" ? "yuvj420p bt601 pc" : "remotion");
  if (picture(prev) !== picture(cur)) return `picture encoding changed (${picture(prev)} → ${picture(cur)})`;
  const settings = (l: Composition["layers"][number]) => JSON.stringify({ ...l, entries: undefined });
  for (const a of p.layers) {
    const b = c.layers.find((l) => l.name === a.name);
    if (b && settings(a) !== settings(b)) return `layer ${a.name} changed`;
  }
  return undefined;
}

export function changedWindows(prev: Built, cur: Built): Changes {
  const p = prev.composition;
  const c = cur.composition;
  const full = fullChange(prev, cur);
  if (full !== undefined) return { full };

  const windows: Window[] = [];
  const names = new Set([...p.layers.map((l) => l.name), ...c.layers.map((l) => l.name)]);
  for (const name of names) {
    const a = p.layers.find((l) => l.name === name);
    const b = c.layers.find((l) => l.name === name);
    // entries only in one of the two (as a multiset)
    const count = new Map<string, number>();
    for (const e of a?.entries ?? []) count.set(JSON.stringify(e), (count.get(JSON.stringify(e)) ?? 0) + 1);
    for (const e of b?.entries ?? []) count.set(JSON.stringify(e), (count.get(JSON.stringify(e)) ?? 0) - 1);
    for (const e of [...(a?.entries ?? []), ...(b?.entries ?? [])])
      if (count.get(JSON.stringify(e)) !== 0) windows.push([e.startMs, e.endMs]);
  }

  const entries = (comp: Composition) => comp.layers.flatMap((l) => l.entries);
  if (fontsKey(p) !== fontsKey(c))
    for (const e of [...entries(p), ...entries(c)]) if (!NO_TEXT.has(e.component)) windows.push([e.startMs, e.endMs]);
  for (const [name, d] of Object.entries(cur.decks)) {
    const old = prev.decks[name];
    if (!old) continue; // a new deck's entries are new entries, already counted
    const all: Window[] = [[0, c.durationMs]];
    const ws = old.global !== d.global ? all : deckDiff(old.clicks, d.clicks, c.durationMs, old.slides, d.slides);
    windows.push(...shownAt(entries(p), old.src, ws), ...shownAt(entries(c), d.src, ws));
  }
  return { windows: mergeWindows(windows) };
}
