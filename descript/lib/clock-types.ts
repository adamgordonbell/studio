/**
 * clock-types.ts — the three clocks as distinct number types (docs/coordinate-system.md).
 * One set for the whole codebase: the server, the lint rules and the FST client all use these.
 *
 *   TrackT  track time        position in one speaker's original recording
 *   SeqT    sequence time     position in the combined multi-track timeline
 *   CompT   composition time  position in an edited composition as it plays
 *
 * and one more for code that handles a clip without knowing what it cites:
 *
 *   RefT    a clip's own clock — whatever its media ref runs on. Sequence time for a clip
 *           that cites the sequence (every clip of an ordinary composition), track time for
 *           one that cites a recording. Code that knows which should say SeqT or TrackT.
 *
 * They are plain numbers at runtime. The brand exists so a function that declares which
 * clock it takes cannot be handed another one: on an unedited recording track time equals
 * sequence time, so mixing them passes every test and is wrong by minutes once spreads have
 * been applied. A difference of two times on one clock is a plain
 * `number`; a LENGTH that is kept or passed on says whose seconds it counts, `RecDur` or
 * `PlayDur` below: they differ on a sped clip.
 *
 * A branded time is assignable to `number`, so untyped code keeps compiling and adoption is
 * gradual: each signature that names its clock starts protecting its callers. Going the
 * other way — a bare number becoming a time — takes one of the `as*` markers below, which
 * is the point: every such claim is greppable.
 */

declare const clockBrand: unique symbol;

export type TrackT = number & { readonly [clockBrand]: "track" };
export type SeqT = number & { readonly [clockBrand]: "sequence" };
export type CompT = number & { readonly [clockBrand]: "composition" };
/** A clip's own clock: sequence time or track time, whichever its media ref runs on. A union
 *  rather than a fourth brand, so a known SeqT or TrackT can be handed to code that works on
 *  "the clip's clock", while a RefT cannot be handed to code that needs one in particular. */
export type RefT = SeqT | TrackT;

/** Claim a number is a track time (it came from a label, an alignment word, a WAV frame). */
export const asTrack = (t: number): TrackT => t as TrackT;
/** Claim a number is a sequence time (a composition clip's offset, a lint finding's span). */
export const asSeq = (t: number): SeqT => t as SeqT;
/** Claim a number is a composition time (a position in the played draft). */
export const asComp = (t: number): CompT => t as CompT;
/** Claim a number is on a clip's own clock (its audioSegment offset, a trim target). */
export const asRef = (t: number): RefT => t as SeqT;

// Arithmetic on a branded time gives back a bare `number`, so the three operations that keep
// a time on its clock are spelled out. Subtracting two times of one clock is a duration and
// needs nothing.
export type Clocked = TrackT | SeqT | CompT | RefT;
/** A time moved by a duration (negative = earlier) — still on the same clock. */
export const plus = <T extends Clocked>(t: T, seconds: number): T => (t + seconds) as T;
/** A time to the microsecond. */
export const micros = <T extends Clocked>(t: T): T => (Math.round(t * 1e6) / 1e6) as T;
/** The earlier of two times on one clock. */
export const earlier = <T extends Clocked>(a: T, b: T): T => Math.min(a, b) as T;
/** The later of two times on one clock. */
export const later = <T extends Clocked>(a: T, b: T): T => Math.max(a, b) as T;
/** A clip's time as track time, where the caller has checked that the clip cites a recording. */
export const refAsTrack = (t: RefT): TrackT => t as TrackT;
/** A clip's time as sequence time, where the caller has checked that the clip cites a sequence. */
export const refAsSeq = (t: RefT): SeqT => t as SeqT;
/** The start of any clock. */
export const zero = <T extends Clocked>(): T => 0 as T;
/** Halfway between two times on one clock. */
export const between = <T extends Clocked>(a: T, b: T): T => ((a + b) / 2) as T;

declare const unitBrand: unique symbol;
/** Seconds of a recording: how much of it a clip takes. */
export type RecDur = number & { readonly [unitBrand]?: "recorded" };
/** Seconds as heard: how long it takes to play. A silence's length, a pad and a limit on what is
 *  worth a cut are these. A plain number may be either and says nothing; one kind is never taken
 *  for the other, and in arithmetic `npm run check:clocks` says so. Speed is the only way across. */
export type PlayDur = number & { readonly [unitBrand]?: "played" };
export const playedLen = (d: RecDur, speed: number | undefined): PlayDur => d / (speed || 1);
export const recordedLen = (d: PlayDur, speed: number | undefined): RecDur => d * (speed || 1);

/** Spans known to be on a track's own clock (a hand-built fixture, a parsed file). */
export const trackSpans = <S extends { t: number; e: number }>(spans: S[]): (Omit<S, "t" | "e"> & { t: TrackT; e: TrackT })[] =>
  spans.map((s) => ({ ...s, t: asTrack(s.t), e: asTrack(s.e) }));
