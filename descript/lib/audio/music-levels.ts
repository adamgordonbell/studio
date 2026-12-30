/**
 * music-levels.ts — how loud the music is beside the voice, as both are heard.
 *
 *   in      a project, and a way to its audio
 *   out     by bed: the music where the talk is silent and under it, the steps between its pieces, and clipping
 *   owns    which stretches of a bed are measured, and what is kept from one time to the next
 *   not     what of it is too much (lib/fst/music-levels.ts); mixing (mixdown-render.ts); where the talk is (quiets.ts)
 *
 * Speech and music are each mixed as an export mixes them, with every gain, fade and volume line, so it does not
 * matter who set a level or how. At 16 kHz: enough for loudness, and a hair short on peaks.
 */
import { earlier, later, plus, zero, type CompT, type RefT } from "../clock-types.js";
import { kindOf, MUSIC_TIMES } from "../fst/music-limits.js";
import { levelKey, unmeasured, type BedLevels, type MusicLevels, type Stretch, type Unmeasured } from "../fst/music-levels.js";
import { barOf, gainAt, landingOf, lineAt, musicBeds, saidLanding, type MusicBed, type MusicLayer } from "../fst/music-view.js";
import { buildMixTimeline, UnsupportedMix, type MixTimeline } from "../mixdown.js";
import { buildMusicTimeline } from "../music-mix.js";
import type { ResolvedProject } from "../types.js";
import type { AudioFetcher } from "./audio-energy.js";
import { lowShare } from "./low-share.js";
import { renderMix } from "./mixdown-render.js";
import { PcmMedia } from "./pcm-media.js";
import { hearingOf, levelFrom, quietsIn, voiceLevel } from "./quiets.js";
import { PEAKS_CACHE_SR as SR } from "./wav-peaks.js";

/** s — how much of the talk on each side of a bed says how loud the voice is: as in lib/bar-score-plan.ts */
export const VOICE_REACH_S = 20;
/** s — talk is measured in stretches of about this, and a shorter one than the least is not judged */
const UNDER_S = 8, LEAST_UNDER_S = 4, LEAST_ALONE_S = 2;
/** of a bed's loudest gain: under it, it is still coming in or dying away */
const HELD = 0.25;
/** s — the least of a piece that says how loud it is where nothing says how long a bar is; and the most looked at */
const LEAST_PIECE_S = 2, JOIN_BARS = 4;
/** a volume line that differs by more than this across a join is meant to change there */
const SAME_LINE = 0.06;

interface Span { from: CompT; to: CompT }
const long = (s: Span): number => s.to - s.from;

/** From where to where a bed is up: after it has come in, and before its last note, or before it dies away. */
function heldIn(bed: MusicBed): Span {
  const last = bed.layers[bed.line - 1], said = saidLanding(last);
  const land = landingOf(bed) ?? (said === null ? null : plus(last.start, (said - last.offset) / last.speed));
  const end = land === null ? bed.end : earlier(land, bed.end), at: { t: CompT; gain: number }[] = [];
  for (let t = bed.start; t <= end; t = plus(t, 0.05)) at.push({ t, gain: Math.max(...bed.layers.map((l) => gainAt(l, t))) });
  const most = Math.max(...at.map((x) => x.gain)), up = at.filter((x) => x.gain >= HELD * most);
  if (!up.length) return { from: bed.start, to: end };
  const from = up[0].t, to = up[up.length - 1].t;
  return { from: from - bed.start < 0.1 ? bed.start : from, to: end - to < 0.1 ? end : to };
}

/** The steps from one piece to the next, by the sound of their recordings at the gains they have. */
async function stepsIn(bed: MusicBed, until: CompT, pcmOf: (l: MusicLayer, from: RefT, seconds: number) => Promise<Float32Array>): Promise<BedLevels["steps"]> {
  const out: BedLevels["steps"] = [], line = bed.layers.slice(0, bed.line);
  const level = async (l: MusicLayer, from: RefT, seconds: number): Promise<number> => levelFrom(await pcmOf(l, from, seconds), SR, 0, seconds) + 20 * Math.log10(l.gain);
  for (let i = 1; i < line.length; i++) {
    const p = line[i - 1], q = line[i], bar = barOf(q.file) ?? barOf(p.file) ?? LEAST_PIECE_S, least = 0.9 * bar;
    if (!p.gain || !q.gain || q.start - p.end > 0.5) continue;
    const pEnd = plus(p.offset, p.duration), had = Math.min(p.duration, JOIN_BARS * bar), plays = Math.min((earlier(q.end, until) - q.start) * q.speed, JOIN_BARS * bar);
    if (had < least || plays < least) continue;
    const before = lineAt(p.line, plus(p.offset, (q.start - p.start) * p.speed)), after = lineAt(q.line, q.offset);
    if (Math.abs(before - after) > SAME_LINE * Math.max(before, after)) continue;
    out.push({ at: q.start, by: (await level(q, q.offset, plays)) - (await level(p, plus(pEnd, -had), had)), file: q.file });
  }
  return out;
}

/** What was mixed of a stretch, speech and music apart. */
export interface Heard { from: CompT; voice: Float32Array; music: Float32Array }

/** The levels of a bed. `steps` is for `stepsIn` to fill: it goes by the recordings. */
export function levelsIn(bed: MusicBed, { from: origin, voice: speech, music }: Heard): BedLevels | Unmeasured {
  const hearing = hearingOf(speech, SR), voice = hearing && voiceLevel(speech, SR, hearing);
  if (!hearing || voice === null) return { not: "nobody speaks near it" };
  const { from: lo, to: hi } = heldIn(bed), ramp = MUSIC_TIMES.ramp;
  const quiet = quietsIn(speech, SR, hearing).map((q) => ({ from: plus(origin, q.from), to: plus(origin, q.to) })).filter((q) => long(q) >= MUSIC_TIMES.quiet && q.to > lo && q.from < hi);
  const alone = quiet.map((q) => ({ from: q.from > lo ? plus(q.from, ramp) : lo, to: q.to < hi ? plus(q.to, -ramp) : hi })).filter((s) => long(s) > 0.3);
  const talk = [lo, ...quiet.map((q) => q.to)].map((from, i) => ({ from, to: i < quiet.length ? quiet[i].from : hi })).filter((s) => long(s) > 0.3);
  const db = (s: Span): number => levelFrom(music, SR, s.from - origin, long(s)) - voice;
  const all = (spans: Span[], least: number): number | null => {
    const seconds = spans.reduce((n, s) => n + long(s), 0);
    return seconds < least ? null : 10 * Math.log10(spans.reduce((n, s) => n + long(s) * 10 ** (db(s) / 10), 0) / seconds);
  };
  const parts = (s: Span): Stretch[] => {
    const n = Math.max(1, Math.round(long(s) / UNDER_S)), each = long(s) / n;
    return Array.from({ length: n }, (_, i) => { const p = { from: plus(s.from, i * each), to: plus(s.from, (i + 1) * each) }; return { ...p, db: db(p) }; });
  };
  let most = 1, at = -1;
  for (let i = 0; i < music.length; i++) {
    const v = Math.abs(speech[i]), sum = Math.abs(speech[i] + music[i]);
    // where the voice is over by itself the music is not to blame
    if (sum > most && v < 0.999) { most = sum; at = i; }
  }
  return {
    voice, kind: kindOf(lowShare([music.subarray(Math.round((lo - origin) * SR), Math.round((hi - origin) * SR))], SR)),
    alone: all(alone, LEAST_ALONE_S / 2), under: all(talk, LEAST_ALONE_S / 2),
    stretches: { alone: alone.filter((s) => long(s) >= LEAST_ALONE_S).map((s) => ({ ...s, db: db(s) })), under: talk.filter((s) => long(s) >= LEAST_UNDER_S).flatMap(parts) },
    steps: [],
    over: at < 0 ? null : { at: plus(origin, at / SR), by: 20 * Math.log10(most) },
  };
}

/** The part of a timeline that sounds in a stretch, on a clock that starts with it: the same for the same sound,
 *  wherever in the composition it has moved to. */
function partOf(tl: MixTimeline, { from, to }: Span): MixTimeline {
  const tracks = tl.tracks.map((t) => ({ ...t, clips: t.clips.filter((c) => c.offset < to && c.offset + c.duration > from).map((c) => ({ ...c, offset: Math.round((c.offset - from) * 1e6) / 1e6 })) }));
  return { ...tl, compId: "", compName: "", duration: long({ from, to }), tracks: tracks.filter((t) => t.clips.length) };
}
async function render(tl: MixTimeline, media: PcmMedia): Promise<Float32Array> {
  const out = new Float32Array(Math.ceil(tl.duration * SR));
  await renderMix(tl, media, { sr: SR, f0: 0, f1: out.length, onWindow: (pcm, a) => { for (let i = 0; i < pcm.length; i++) out[a + i] = pcm[i] / 32768; } });
  return out;
}

function moved(x: BedLevels, by: number): BedLevels {
  const to = <T extends Span>(s: T): T => ({ ...s, from: plus(s.from, by), to: plus(s.to, by) });
  return { ...x, stretches: { alone: x.stretches.alone.map(to), under: x.stretches.under.map(to) }, steps: x.steps.map((s) => ({ ...s, at: plus(s.at, by) })), over: x.over && { ...x.over, at: plus(x.over.at, by) } };
}

/** What was measured, by what sounded: a bed is mixed again only when something near it has changed. */
export type LevelsMemo = Map<string, { from: CompT; levels: BedLevels | Unmeasured }>;

export async function musicLevels(project: ResolvedProject, fetcher: AudioFetcher, memo: LevelsMemo = new Map()): Promise<MusicLevels> {
  const out = new Map<string, BedLevels | Unmeasured>(), used: LevelsMemo = new Map();
  for (const rc of project.compositions) {
    const beds = musicBeds(project.doc, rc), id = rc.composition.id;
    if (!beds.length) continue;
    let speech: MixTimeline, music: MixTimeline;
    try {
      speech = buildMixTimeline(project.doc, rc.composition, { speechOnly: true });
      music = buildMusicTimeline(project.doc, rc);
    } catch (e) {
      if (!(e instanceof UnsupportedMix)) throw e;
      const what = /^export-wav: (.*?) — /.exec(e.message)?.[1] ?? e.message;
      for (const b of beds) out.set(levelKey(id, b), { not: `this composition cannot be mixed here: ${what}` });
      continue;
    }
    for (const bed of beds) {
      const window = { from: later(zero<CompT>(), plus(bed.start, -VOICE_REACH_S)), to: plus(bed.end, VOICE_REACH_S) };
      const parts = [partOf(speech, window), partOf(music, window)], key = JSON.stringify([bed.layers.map((l) => l.id), parts]), had = memo.get(key);
      let levels: BedLevels | Unmeasured;
      if (had) levels = unmeasured(had.levels) ? had.levels : moved(had.levels, window.from - had.from);
      else {
        try {
          levels = await measure(bed, window.from, parts, fetcher);
        } catch (e) {
          levels = { not: `its sound could not be had: ${(e as Error).message}`, failed: true };
        }
      }
      if (unmeasured(levels) && levels.failed) memo.delete(key);
      else used.set(key, { from: window.from, levels });
      out.set(levelKey(id, bed), levels);
    }
  }
  memo.clear();
  for (const [k, v] of used) memo.set(k, v);
  return out;
}

async function measure(bed: MusicBed, from: CompT, [speech, music]: MixTimeline[], fetcher: AudioFetcher): Promise<BedLevels | Unmeasured> {
  const clips = [...speech.tracks, ...music.tracks].flatMap((t) => t.clips), assetOf = new Map(clips.map((c) => [c.mediaRefId, c.assetGuid]));
  const media = await PcmMedia.open(clips.map((c) => c.assetGuid), fetcher);
  const got = levelsIn(bed, { from, voice: await render(speech, media), music: await render(music, media) });
  if (unmeasured(got)) return got;
  const steps = await stepsIn(bed, heldIn(bed).to, (l, at, seconds) => {
    const asset = assetOf.get(l.ref);
    return asset ? media.readChunk(asset, 0, Math.round(at * SR), Math.round(seconds * SR)) : Promise.resolve(new Float32Array(Math.round(seconds * SR)));
  });
  return { ...got, steps };
}
