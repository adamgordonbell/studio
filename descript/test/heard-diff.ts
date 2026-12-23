/**
 * heard-diff.ts — what is heard differently in one document than in another, by comparing the two: what
 * test/did-law.test.ts holds a receipt to. It knows no edits and shares no code with lib/fst/did.ts.
 *
 * A place is a stretch of source laid on a ruler: how often each instant of a recording is played. A
 * receipt's stretches, laid on the same ruler, must come to the same.
 */
import { sequenceLabel } from "../lib/doc-helpers.js";
import type { Did, Stretch } from "../lib/fst/did.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const EPS = 2e-3;
type Span = [number, number];
/** [ruler, from, to, +1 or −1] */
type Laid = [string, number, number, number];

const heard = (t: Tau): boolean => !!t.audioSegment && !t.isBlocked && t.audioSegment.gain !== 0 && t.audioSegment.duration > 0;
/** A muted clip takes no time. */
function placesOf(taus: readonly Tau[]) {
  let at = 0;
  return taus.map((tau) => {
    const start = at;
    if (!tau.isBlocked) at += (tau.audioSegment?.duration ?? 0) / (tau.audioSegment?.speed ?? 1);
    return { tau, start, end: at };
  });
}
const lengthOf = (taus: readonly Tau[]): number => placesOf(taus).at(-1)?.end ?? 0;
/** Where what was laid does not cancel out. */
function uneven(laid: Laid[]): string[] {
  const out: string[] = [];
  for (const ruler of new Set(laid.map((l) => l[0]))) {
    const marks = laid.filter((l) => l[0] === ruler).flatMap(([, a, b, n]): [number, number][] => [[a, n], [b, -n]]).sort((x, y) => x[0] - y[0]);
    let level = 0, from = 0;
    for (const [at, n] of marks) {
      if (level !== 0 && at - from > EPS) out.push(`${ruler} ${from.toFixed(3)}–${at.toFixed(3)}: ${level > 0 ? "played more than" : "played less than"} the receipt says`);
      level += n;
      from = at;
    }
  }
  return out;
}

const tausOf = (p: ResolvedProject, comp: string) => p.doc.compositions.find((c) => c.name === comp)?.timeline.superTau.taus ?? [];
const played = (taus: readonly Tau[], n: number): Laid[] => taus.flatMap((t): Laid[] => (heard(t) && t.audioSegment?.mediaRefId ? [[t.audioSegment.mediaRefId, t.audioSegment.offset, t.audioSegment.offset + t.audioSegment.duration, n]] : []));
/** On a track's own clock, by when it plays. */
const sounding = (taus: readonly Tau[], n: number): Laid[] => placesOf(taus).flatMap(({ tau, start, end }): Laid[] => (heard(tau) && tau.audioSegment?.mediaRefId ? [["track", start, end, n]] : []));
const stretches = (xs: readonly Stretch[] | undefined, ruler: (s: Stretch) => string, of: (s: Stretch) => Span, n: number): Laid[] => (xs ?? []).map((s) => [ruler(s), ...of(s), n]);

const near = (a: number, b: number) => Math.abs(a - b) < EPS;
const words = (t: string): string[] => t.split(/\s+/).map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "")).filter(Boolean);
/** Words `a` has more of than `b`. */
function moreIn(a: string[], b: string[]): string[] {
  const n = new Map<string, number>();
  for (const w of b) n.set(w, (n.get(w) ?? 0) + 1);
  return a.filter((w) => { const k = n.get(w) ?? 0; n.set(w, k - 1); return k <= 0; });
}

/** What was, put on the clock of a sequence that had `by` seconds put in at `at`. */
export interface Opened { ruler: string; at: number; by: number }
const onNew = (laid: Laid[], ruler: string, o: Opened | undefined): Laid[] => (!o ? laid : laid.flatMap(([r, a, b, n]): Laid[] =>
  r !== ruler || b <= o.at ? [[r, a, b, n]] : a >= o.at ? [[r, a + o.by, b + o.by, n]] : [[r, a, o.at, n], [r, o.at + o.by, b + o.by, n]]));

/** Everything the comparison of the two documents says that `did` does not, and the other way round. */
export function untold(pre: ResolvedProject, after: ResolvedProject, did: Did, opened?: Opened): string[] {
  const out: string[] = [];
  const say = (what: string, lines: string[]) => out.push(...lines.map((l) => `${what}: ${l}`));
  for (const s of pre.sequences) {
    const now = after.sequences.find((x) => x.mediaRef.id === s.mediaRef.id);
    const told = did.heard.filter((h) => h.sequence === sequenceLabel(s));
    if (!now) { if (!told.some((h) => h.length[1] === 0)) out.push(`the sequence "${sequenceLabel(s)}" is gone and is not told of`); continue; }
    for (const t of s.tracks) {
      const then = t.scene.timeline.superTau.taus, cur = now.tracks.find((x) => x.scene.id === t.scene.id)?.scene.timeline.superTau.taus ?? [];
      const mine = (x: Stretch) => x.track?.toLowerCase() === t.scene.name?.toLowerCase();
      say(`track ${t.scene.name}`, uneven([...sounding(cur, 1), ...onNew(sounding(then, -1), "track", opened), ...told.flatMap((h) => [...onNew(stretches(h.lost?.filter(mine), () => "track", (x) => x.at, 1), "track", opened), ...stretches(h.gained?.filter(mine), () => "track", (x) => x.at, -1)])]));
    }
  }
  const names = (p: ResolvedProject) => p.doc.compositions.map((c) => c.name ?? "");
  const both = names(pre).filter((n) => names(after).includes(n));
  for (const name of [...names(pre), ...names(after)].filter((n) => !both.includes(n))) {
    const h = did.heard.find((x) => x.composition === name), [a, b] = [pre, after].map((p) => lengthOf(tausOf(p, name)));
    if (!h || !near(h.length[0], a) || !near(h.length[1], b)) out.push(`"${name}" came or went and is not told of`);
  }
  for (const name of both) {
    const then = tausOf(pre, name), cur = tausOf(after, name);
    const told = did.heard.filter((h) => h.composition === name), [h] = told;
    if (told.length > 1) out.push(`"${name}" is told of ${told.length} times`);
    const own = (xs: readonly Stretch[] | undefined) => xs?.filter((x) => x.track === undefined);
    const refOf = (clip: string) => [...then, ...cur].find((t) => t.id.startsWith(clip))?.audioSegment?.mediaRefId ?? "?";
    const clips = h?.clips ?? [];
    say(`"${name}"`, uneven([...played(cur, 1), ...onNew(played(then, -1), opened?.ruler ?? "", opened), ...clips.flatMap((c) => [...onNew(stretches(own(c.lost), () => refOf(c.now?.[0]?.clip ?? c.clip), (x) => x.source, 1), opened?.ruler ?? "", opened), ...stretches(own(c.gained), () => refOf(c.now?.[0]?.clip ?? c.clip), (x) => x.source, -1)])]));
    // what a clip plays of each track, on the sequence's clock: where the clips stayed and the tracks changed
    for (const s of opened || clips.some((c) => own(c.lost)?.length || own(c.gained)?.length) ? [] : pre.sequences) {
      const now = after.sequences.find((x) => x.mediaRef.id === s.mediaRef.id);
      for (const t of s.tracks) {
        const under = (taus: readonly Tau[], track: readonly Tau[] | undefined, n: number): Laid[] => played(taus, n).filter((c) => c[0] === s.mediaRef.id).flatMap(([, a, b]) => sounding(track ?? [], n).flatMap(([r, x, y]): Laid[] => (Math.min(b, y) > Math.max(a, x) ? [[r, Math.max(a, x), Math.min(b, y), n]] : [])));
        const mine = (xs: readonly Stretch[] | undefined) => xs?.filter((x) => x.track?.toLowerCase() === t.scene.name?.toLowerCase());
        say(`"${name}", ${t.scene.name}`, uneven([...under(cur, now?.tracks.find((x) => x.scene.id === t.scene.id)?.scene.timeline.superTau.taus, 1), ...under(then, t.scene.timeline.superTau.taus, -1), ...clips.flatMap((c) => [...stretches(mine(c.lost), () => "track", (x) => x.source, 1), ...stretches(mine(c.gained), () => "track", (x) => x.source, -1)])]));
      }
    }
    const [a, b] = [lengthOf(then), lengthOf(cur)];
    if (h ? !near(h.length[0], a) || !near(h.length[1], b) : !near(a, b)) out.push(`"${name}" plays ${a.toFixed(3)} then ${b.toFixed(3)}, told ${h?.length.map((x) => x.toFixed(3)).join(" then ") ?? "nothing"}`);
    // each clip told of is there, where and as it is told
    const there = (taus: readonly Tau[], p: { clip: string; at: Span; source: Span }) => placesOf(taus).some(({ tau, start, end }) => tau.id.startsWith(p.clip) && heard(tau) && near(start, p.at[0]) && near(end, p.at[1]) && near(tau.audioSegment!.offset, p.source[0]) && near(tau.audioSegment!.offset + tau.audioSegment!.duration, p.source[1]));
    for (const c of clips) {
      if (c.was && !there(then, c.was)) out.push(`"${name}" had no such clip: ${JSON.stringify(c.was)}`);
      for (const n of c.now ?? []) if (!there(cur, n)) out.push(`"${name}" has no such clip: ${JSON.stringify(n)}`);
      for (const [x, taus] of [...(c.lost ?? []).map((s) => [s, then] as const), ...(c.gained ?? []).map((s) => [s, cur] as const)])
        if (!placesOf(taus).some(({ tau, start }) => heard(tau) && near(start + (x.source[0] - tau.audioSegment!.offset) / (tau.audioSegment!.speed ?? 1), x.at[0]))) out.push(`"${name}" does not play ${JSON.stringify(x)} then`);
    }
    // the words, counted
    const text = (taus: readonly Tau[]) => words(taus.filter(heard).map((t) => t.text.string).join(" "));
    const [w0, w1] = [text(then), text(cur)];
    const toldLost = words([...clips.flatMap((c) => c.lost ?? []).map((s) => s.words ?? ""), ...(h?.words ?? []).map((w) => w.lost ?? "")].join(" ")), toldGained = words([...clips.flatMap((c) => c.gained ?? []).map((s) => s.words ?? ""), ...(h?.words ?? []).map((w) => w.gained ?? "")].join(" "));
    const lost = moreIn([...w0, ...toldGained], [...w1, ...toldLost]), gained = moreIn([...w1, ...toldLost], [...w0, ...toldGained]);
    if (lost.length) out.push(`"${name}" lost words that are not told: ${lost.join(" ")}`);
    if (gained.length) out.push(`"${name}" has words that are not told: ${gained.join(" ")}`);
  }
  const headings = (p: ResolvedProject) => new Map(p.doc.compositions.filter((c) => both.includes(c.name ?? "")).flatMap((c) => (c.timeline.noAudioTrack?.components ?? []).flatMap((x) => ("text" in x && typeof x.text === "string" ? [[x.id, x.text] as const] : []))));
  const [h0, h1] = [headings(pre), headings(after)];
  for (const [id, t] of h1) if (h0.get(id) !== t && !did.also.some((l) => l.includes(`“${t}”`))) out.push(`a heading says "${t}" and is not told of`);
  return out;
}
