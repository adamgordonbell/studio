/**
 * lint/room.ts — the room of a composition (audio/room.ts), with each hole and noise put at the clip it is in.
 *
 *   in      a composition, how loud each recording is
 *   out     its holes for `tau-room-hole`, its noise for `tau-room-noise`, and the figures for the scorecard
 *   owns    which clip a spot is in, and which stretches are not talk
 *   not     what a hole is (audio/room.ts), what a row says (the rules)
 */
import { earlier, later, plus, refAsSeq, zero, type CompT, type SeqT } from "../clock-types.js";
import { clipSrc, type PlacedClip } from "../coordinate-clock.js";
import { isHeard } from "../heard.js";
import { renderAudio } from "../audio/render.js";
import { roomOf, type RoomSpot } from "../audio/room.js";
import type { CompView } from "./comp-view.js";
import type { LintInputs } from "./inputs.js";

/** s — either side of music, where it still fades. */
const MUSIC_EDGE_S = 2;

export interface PlacedSpot extends RoomSpot {
  start: CompT;
  end: CompT;
  tauId: string;
  /** Of the recording the clip cites; beside a gap, which has none, where the clip before it stops. */
  src: [SeqT, SeqT];
  /** It is a pause put into the composition: a clip with no recording. */
  gap: boolean;
}
export interface CompRoom {
  holes: PlacedSpot[];
  noise: PlacedSpot[];
  level: number | undefined;
  /** minutes of talk */
  minutes: number;
}

/** A clip that takes time and plays no recording: `spacer.ts`'s, and the app's own "Add gap clip" too. */
const isGap = ({ tau, start, end }: PlacedClip<CompT>): boolean => !!tau.audioSegment && !tau.audioSegment.mediaRefId && end > start;

const kept = new WeakMap<CompView, CompRoom | null>(); // one run's rules ask of the same view

/** Null where the audio of a clip is not at hand: it would read as a hole. */
export function roomOfComp({ mix, refById }: Pick<LintInputs<"mix">, "mix" | "refById">, view: CompView): CompRoom | null {
  let r = kept.get(view);
  if (r === undefined) kept.set(view, (r = work()));
  return r;

  function work(): CompRoom | null {
    const places = view.places.filter((p) => p.end > p.start);
    if (places.some(({ tau }) => tau.audioSegment?.mediaRefId && !mix.has(tau.audioSegment.mediaRefId))) return null;
    const { samples, sampleRate } = renderAudio(view.taus, mix);
    // a recording nobody speaks in is music or an effect
    const music: [number, number][] = [];
    for (const { tau, start, end } of places) {
      const ref = tau.audioSegment?.mediaRefId;
      if (!ref) continue;
      if (!isHeard(tau)) samples.fill(0, Math.round(start * sampleRate), Math.round(end * sampleRate)); // muted: the render has it at full level
      else if (!refById.get(ref)?.voiceover?.metadata?.alignment?.length) music.push([start - MUSIC_EDGE_S, end + MUSIC_EDGE_S]);
    }
    const { holes, noise, level } = roomOf(samples, sampleRate, (t) => music.some(([a, b]) => a <= t && t <= b));
    const talk = samples.length / sampleRate - music.reduce((s, [a, b]) => s + (b - a), 0);
    return { holes: holes.map(place), noise: noise.map(place), level, minutes: Math.max(0, talk) / 60 };

    function place(spot: RoomSpot): PlacedSpot {
      const middle = (spot.start + spot.end) / 2;
      const i = Math.max(0, places.findIndex((p) => p.end > middle)), at = places[i], gap = isGap(at);
      const comp = { start: plus(zero<CompT>(), spot.start), end: plus(zero<CompT>(), spot.end) }; // the render begins with the composition
      const holder = gap ? places[i - 1] ?? places[i + 1] : at, as = holder?.tau.audioSegment;
      const srcAt = (t: CompT): SeqT => {
        if (!holder || !as?.mediaRefId) return zero();
        const inside = earlier(later(t, holder.start), holder.end);
        return refAsSeq(isHeard(holder.tau) ? clipSrc(holder.tau.audioSegment, holder.start, inside) : as.offset);
      };
      return { ...spot, ...comp, tauId: at.tau.id, src: [srcAt(comp.start), srcAt(comp.end)], gap };
    }
  }
}
