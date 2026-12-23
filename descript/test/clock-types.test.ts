/**
 * The clocks (lib/clock-types.ts) do not pass for each other, on their own or carried by a clip, a
 * word or a timeline. Each `@ts-expect-error` line is a mix that must stay a compile error:
 * `npx tsc --noEmit` fails if one starts compiling. The runtime assertion only keeps vitest from
 * reporting an empty file.
 */
import { expect, it } from "vitest";
import { earlier, playedLen, plus, type CompT, type PlayDur, type RecDur, type RefT, type SeqT, type TrackT } from "../lib/clock-types.js";
import { clipOut, clipSrc, compSegs, outOf, srcOf, tauCompStarts, toOutput, toSource, trackSegs, trackTauStarts, type CompSeg, type TrackSeg } from "../lib/coordinate-clock.js";
import type { AlignmentWord, FormattedWord, Tau, Timeline, TrackTau } from "../lib/types.js";
import type { TauSpec } from "../lib/store/types.js";
import { spacerSpec } from "../lib/spacer.js";
import type { SeqWord, TrackWord } from "../lib/text-layer.js";

declare const n: number;
declare const track: TrackT;
declare const seq: SeqT;
declare const comp: CompT;
declare const ref: RefT;
declare const onTrack: TrackTau[];
declare const onComp: Tau[];
declare const trackSeg: TrackSeg;
declare const compSeg: CompSeg;
declare const trackWord: TrackWord;
declare const seqWord: SeqWord;

function mixes(): void {
  // @ts-expect-error a bare number is on no clock
  const a: SeqT = n;
  // @ts-expect-error track time is not sequence time
  const b: SeqT = track;
  // @ts-expect-error sequence time is not composition time
  const c: CompT = seq;
  // @ts-expect-error a clip's own clock may be either
  const d: SeqT = ref;
  // @ts-expect-error composition time is never a clip's own clock
  const e: RefT = comp;
  // @ts-expect-error one clock's time less another's is no time on either
  const f: SeqT = seq - track;
  // @ts-expect-error the earlier of two times on different clocks
  earlier<SeqT>(seq, track);
  // @ts-expect-error a moved track time is still track time
  const g: SeqT = plus(track, 1);

  // @ts-expect-error a composition's clips are not a track's: they may cite a sequence
  trackSegs(onComp);
  // @ts-expect-error a track's clips start on the sequence, not on a composition
  tauCompStarts(onTrack);
  // @ts-expect-error where a track's clips start is sequence time
  const h: CompT[] = trackTauStarts(onTrack);
  // @ts-expect-error a track's piece plays on the sequence, not at a track time
  toSource(trackSegs(onTrack), track);
  // @ts-expect-error and is looked up by track time, not by where it plays
  toOutput(trackSegs(onTrack), "ref", seq);
  // @ts-expect-error a composition's piece plays at a composition time
  srcOf(compSeg, seq);
  // @ts-expect-error a track's piece plays track time
  outOf(trackSeg, seq);
  // @ts-expect-error what a track clip plays at a sequence time is track time
  const i: SeqT = clipSrc({ offset: track }, seq, seq);
  // @ts-expect-error a sequence time does not say where a track clip plays
  clipOut({ offset: track }, seq, seq);

  // @ts-expect-error a clip is cut out of its media at a time of that media
  const j: TauSpec = { offset: comp, duration: 1 };
  // @ts-expect-error a composition's timeline is not a track's
  const k: Timeline<TrackT> = {} as Timeline;
  // @ts-expect-error a track word starts at a track time
  const l: SeqT = trackWord.startTime;
  // @ts-expect-error a sequence's words are not a recording's
  const m: FormattedWord<TrackT> = seqWord;
  // @ts-expect-error a recording's words are not a sequence's
  const o: AlignmentWord<SeqT> = {} as AlignmentWord<TrackT>;

  const recorded: RecDur = 4, played: PlayDur = 2;
  // @ts-expect-error seconds of a recording are not seconds as played
  playedLen(played, 2);
  // @ts-expect-error a silence is as long as it plays
  spacerSpec(recorded);
  // @ts-expect-error a clip takes seconds of its recording
  const q: TauSpec = { offset: track, duration: played };

  // what each is for
  const ok: [RefT, RefT, SeqT, RefT, CompT, Tau[]] = [track, seq, trackTauStarts(onTrack)[0], toSource(compSegs(onComp), comp)!.t, plus(comp, n), onTrack];
  void [a, b, c, d, e, f, g, h, i, j, k, l, m, o, q, ok];
}

it("the clocks are distinct types (checked by tsc, see the @ts-expect-error lines)", () => {
  expect(typeof mixes).toBe("function");
});
