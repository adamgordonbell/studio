/**
 * random-drafts.ts — legal drafts drawn at random from an episode's transcripts, and a sound for its
 * recordings to be built with: what a build needs, and no recording or model is asked for either.
 */
import type { EdgeInputs, LabelAnchor, RecordingSound, TrackE, VoiceSound } from "../lib/build/edge-inputs.js";
import { draftModel } from "../lib/build/draft-model.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { Source } from "../lib/episode/sources.js";
import type { DescriptDocument } from "../lib/types.js";
import type { Episode } from "./episode-walk-harness.js";
import type { Rand } from "../lib/episode/walk-edits.js";

const upTo = (r: Rand, n: number): number => Math.floor(r() * n);
/** One written word of a transcript, whose line it is in, and which line. */
interface Written { text: string; label: string; line: number }

const written = (s: Source): Written[] =>
  draftModel(s.transcript).lines.flatMap((l, line) => l.pieces.flatMap((p) => p.text.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).map((text) => ({ text, label: l.label ? `${l.label.text} ` : "", line }))));

/**
 * A draft of `sections` stretches of the tape, in any order. In each, lines go forward: whole turns, the
 * start, end or middle of one, a word or two, a line with a ` ... ` in it, and a line that runs on past what
 * the other speaker says in between. No word is taken twice.
 */
export function randomDraft(ep: Pick<Episode, "sources">, r: Rand, sections = 6): string {
  const parts: string[][] = [];
  for (let k = 0; k < sections; k++) {
    const words = written(ep.sources[upTo(r, ep.sources.length)]), n = 60 + upTo(r, 120);
    // stretches a section apart, so that two never share a word
    const slots = Math.max(1, Math.floor(words.length / 200)), slot = (k * 7 + upTo(r, slots)) % slots;
    if (parts.some((p) => p[0] === `${words[0]?.label}${slot}`)) continue;
    const lines = [`${words[0]?.label}${slot}`, `## Section ${k}`];
    for (let at = slot * 200, end = Math.min(words.length, at + n); at < end; ) {
      const { label, line } = words[at], turn: Written[] = [];
      let to = at;
      while (to < end && words[to].line === line) turn.push(words[to++]);
      // the speaker's own next turn too, when the other's between is short
      let own = to, past = to;
      while (own < end && words[own].label !== label) own++;
      if (own - to > 0 && own - to <= 3 && r() < 0.6) {
        past = own;
        while (past < end && words[past].line === words[own].line) turn.push(words[past++]);
      }
      const texts = turn.map((w) => w.text), kind = r();
      const [a, b] = [upTo(r, Math.ceil(texts.length / 2)), 1 + upTo(r, Math.ceil(texts.length / 2))];
      const keep = kind < 0.4 ? texts : kind < 0.55 ? texts.slice(a) : kind < 0.7 ? texts.slice(0, -b) : kind < 0.8 ? texts.slice(a, a + 1 + upTo(r, 3))
        : kind < 0.92 && texts.length > 14 ? [...texts.slice(0, 5 + upTo(r, 3)), "...", ...texts.slice(-5 - upTo(r, 2))] : [];
      if (keep.length) lines.push(label + keep.join(" "));
      at = past;
    }
    parts.push(lines);
  }
  for (let i = parts.length - 1; i > 0; i--) { const j = upTo(r, i + 1); [parts[i], parts[j]] = [parts[j], parts[i]]; }
  return `${parts.flatMap((p) => p.slice(1)).join("\n\n")}\n`;
}

const HZ = 100;
/** Sound that is where the words are, give or take: a tile a word, up to `off` seconds from the transcript's
 *  times, the level loud inside and silent between. What a labelled project is built with. */
export function soundOf(doc: DescriptDocument, r: Rand, off = 0.08): EdgeInputs {
  const project = resolveProject(structuredClone(doc)), recordings = new Map<string, RecordingSound>();
  for (const s of project.sequences) {
    const last = Math.max(0, ...s.formattedWords.map((w) => w.endTime)), level = (): TrackE => ({ rms: new Float64Array(Math.ceil((last + 2) * HZ)).fill(1e-6), hz: HZ, threshold: 0.01 });
    const mix = level(), voices = new Map<string, VoiceSound & { level: TrackE; words: LabelAnchor[] }>();
    for (const w of s.formattedWords) {
      const id = w.speaker?.speakerId ?? "", v = voices.get(id) ?? { level: level(), words: [] };
      voices.set(id, v);
      const before = v.words.at(-1), from = Math.max(before?.e ?? 0, w.startTime + (r() - 0.5) * 2 * off), to = Math.max(from + 0.03, w.endTime + (r() - 0.5) * 2 * off);
      if (before) before.tail = from;
      v.words.push({ s: from, e: to });
      for (const e of [mix, v.level]) e.rms.fill(0.2, Math.floor(from * HZ), Math.ceil(to * HZ));
    }
    recordings.set(s.mediaRef.id, { mix, voices });
  }
  return { recordings, refine: { reach: 0.3, loudDb: -30, gainDb: 10, reachScale: 0.02 } };
}
