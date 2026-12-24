/**
 * lib/dump.ts — a project as markdown: a composition, one track, or the text highlighted in the
 * app. Each takes the document and gives text; none reads a file, prints, or knows where the text
 * goes. (A sequence's text: lib/episode/sequence-markdown.ts.)
 */
import { tauCompStarts } from "./coordinate-clock.js";
import { resolveProject } from "./doc-helpers.js";
import { requireComposition } from "./pick-comp.js";
import { coalesceScript, flattenInternalParagraphs, scriptToMarkdown, scriptToPublishMarkdown } from "./script.js";
import { toScript, trackToScript } from "./script-convert.js";
import type { DescriptDocument } from "./types.js";
import { clipName } from "./clip-name.js";
import { formatTimeTenths } from "./utils.js";

/** One highlighted stretch: `time` is its clip's start on the composition clock. */
export interface Highlight { comp: string; time: number; colour: string; tauId: string; text: string; context: string }

/** Dump a single TRACK's source transcript. */
export function dumpTrack(doc: DescriptDocument, trackName: string, opts: { coalesce?: boolean }): string {
  const resolved = resolveProject(doc);
  const track = resolved.tracks.find((t) => t.scene.name === trackName || t.mediaRef.id === trackName || t.mediaRef.name === trackName);
  if (!track) throw new Error(`no track "${trackName}" (have: ${resolved.tracks.map((t) => t.scene.name ?? t.mediaRef.id).join(", ")})`);
  const raw = trackToScript(track, resolved.voiceMap);
  const script = flattenInternalParagraphs(opts.coalesce === false ? raw : coalesceScript(raw));
  return scriptToMarkdown(script);
}

/**
 * Report the text someone highlighted in the Descript app.
 *
 * Highlights live ONLY at the composition layer, as `text.attributes` character
 * ranges naming a palette entry (`doc.highlighters`) — nothing about them reaches
 * the track or sequence transcripts, so there is no `--sequence`/`--track` form.
 * They are also invisible in the ordinary markdown dump, which is why this is a
 * report rather than a rendering flag: emitting `==marks==` into the draft would
 * put a foreign token into the very files `apply-strikes` and
 * `replace-sequence-transcript` diff against.
 *
 * Times are the tau's START on the composition clock (cumulative
 * `duration / speed` — a sped tau plays short), not the highlighted word's own
 * time; a tau is a paragraph or so, so read it as "look here", not as a cue.
 */
export function collectHighlights(doc: DescriptDocument, compName?: string): Highlight[] {
  const palette = new Map((doc.highlighters ?? []).map((h) => [h.id, h.name]));
  const out: Highlight[] = [];

  for (const comp of doc.compositions || []) {
    if (compName && comp.name !== compName) continue;
    const taus = comp.timeline?.superTau?.taus || [];
    const starts = tauCompStarts(taus);
    for (const [ti, tau] of taus.entries()) {
      const t = starts[ti];
      for (const a of tau.text?.attributes || []) {
        if (a?.attribute?.name !== "highlight") continue;
        const s = tau.text.string;
        const { location: loc, length: len } = a.range;
        out.push({
          comp: comp.name || "(untitled)",
          time: t,
          colour: palette.get(a.attribute.value) ?? a.attribute.value,
          tauId: tau.id,
          text: s.slice(loc, loc + len),
          // Enough either side to place it by eye; newlines flattened so one
          // highlight is one line of output.
          context: s.slice(Math.max(0, loc - 90), loc + len + 90).replace(/\s+/g, " ").trim(),
        });
      }
    }
  }
  return out;
}

/** The report, grouped by composition in the order given; "" for no marks. */
export function renderHighlights(hits: Highlight[]): string {
  if (hits.length === 0) return "";
  const lines: string[] = [];
  let comp: string | null = null;
  for (const h of hits) {
    if (h.comp !== comp) {
      comp = h.comp;
      lines.push(`\n## ${comp}\n`);
    }
    lines.push(`- **${formatTimeTenths(h.time)}** · ${h.colour} · \`${clipName(h.tauId)}\``);
    lines.push(`  > ${h.text.replace(/\s+/g, " ").trim()}`);
    lines.push(`  <sub>${h.context}</sub>`);
  }
  return lines.join("\n").trimStart() + "\n";
}

/**
 * Dump a composition to draft-format markdown: what is heard. A struck clip is counted, not written.
 *
 * Uses resolveProject + toScript for correct speaker resolution,
 * then converts the Script to markdown.
 */
export function dumpComposition(
  doc: DescriptDocument,
  compositionName: string,
  /** `unlabelledRef`: the sequence whose clips are written bare, as a draft has its unlabelled speaker's */
  opts: { coalesce?: boolean; publish?: boolean; speakerNames?: Record<string, string>; unlabelledRef?: string } = {},
): { markdown: string; stats: { tauCount: number; struck: number; markerCount: number; narrationTaus: number; quoteTaus: number } } {
  const resolved = resolveProject(doc);

  const comp = requireComposition(resolved.compositions, compositionName);

  const tauCount = comp.taus.length;
  if (tauCount === 0) {
    throw new Error(`Composition "${compositionName}" has no taus`);
  }

  const rawScript = toScript(comp, resolved.sequences, resolved.voiceMap, { skipBlocked: true, ...(opts.unlabelledRef && { unlabelledRef: opts.unlabelledRef }) });
  // Default: coalesce adjacent same-speaker segments so output looks like an
  // authored draft rather than per-tau fragments. Pass --no-coalesce to keep
  // the raw 1-segment-per-tau structure (useful for debugging tau placement).
  const coalesced = opts.coalesce === false ? rawScript : coalesceScript(rawScript);
  // Render each in-tau \n paragraph as its own `> Speaker:` block (blank line
  // between) instead of adjacent labelled lines. Makes paragraph structure
  // visually unambiguous in the dump.
  const script = flattenInternalParagraphs(coalesced);
  const markdown = opts.publish
    ? scriptToPublishMarkdown(script, { speakerNames: opts.speakerNames })
    : scriptToMarkdown(script);

  // Count stats from segments
  let markerCount = 0;
  let narrationTaus = 0;
  let quoteTaus = 0;
  for (const seg of script.segments) {
    if (seg.type === "heading") {
      markerCount++;
    } else if (seg.speaker) {
      quoteTaus++;
    } else {
      narrationTaus++;
    }
  }

  return { markdown, stats: { tauCount, struck: comp.taus.filter((t) => t.isBlocked).length, markerCount, narrationTaus, quoteTaus } };
}
