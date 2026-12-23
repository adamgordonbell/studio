/**
 * The walk (episode-walk.test.ts) with its edits drawn at random: a draft edited and applied, a
 * composition edited by ear and pulled. The laws, after any legal edit:
 *
 *   draft edit   apply plays it or refuses with a reason. What a pull then still has to write is a take
 *                (`{@t}`) and never a word.
 *   ear edit     one pull is enough: a second changes nothing, and what the draft says is what is heard.
 *                The headings are the composition's, wherever a marker was put.
 *
 * Wider, by hand: WALK_SEEDS=1000-1400 WALK_STEPS=3 npx vitest run test/episode-walk-random.test.ts
 */
import { beforeAll, describe, expect, it } from "vitest";
import { pieceOf } from "../lib/clip-piece.js";
import { between, plus, type RefT } from "../lib/clock-types.js";
import { isActiveAudioTau } from "../lib/coordinate-clock.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { inStep } from "../lib/episode/comp-plays.js";
import { isAudioTau, type AudioTau, type FormattedWord } from "../lib/types.js";
import { apply, build, editClips, editMarkers, episode125, expectInStep, pull, speech, tausOf, type Episode } from "./episode-walk-harness.js";
import { tokenKey } from "../lib/word-key.js";
import { mulberry32 } from "./seeded-rng.js";

type Rand = () => number;
const upTo = (r: Rand, n: number): number => Math.floor(r() * n);
const pick = <T>(r: Rand, xs: readonly T[]): T => xs[upTo(r, xs.length)];

/** One draft edit: the blocks (paragraphs) of the draft, and the place among those `on` takes, changed. */
const onBlock = (on: (b: string) => boolean, change: (blocks: string[], i: number, r: Rand) => void) => (draft: string, r: Rand): string => {
  const blocks = draft.trimEnd().split("\n\n");
  const at = blocks.flatMap((b, i) => (on(b) ? [i] : []));
  if (at.length) change(blocks, pick(r, at), r);
  return `${blocks.join("\n\n")}\n`;
};
const speaks = (b: string) => !/^(#|<!--)/.test(b);
const isHeading = (b: string) => b.startsWith("#");
const long = (n: number) => (b: string) => speaks(b) && !b.includes("{@") && b.split(" ").length > n;

const DRAFT: Record<string, (draft: string, r: Rand) => string> = {
  "cut a line": onBlock(speaks, (bs, i) => void bs.splice(i, 1)),
  "trim a line's end": onBlock(long(12), (bs, i, r) => { bs[i] = bs[i].split(" ").slice(0, -1 - upTo(r, 6)).join(" "); }),
  "trim a line's start": onBlock(long(14), (bs, i, r) => {
    const ws = bs[i].split(" ");
    ws.splice(bs[i].startsWith(">") ? 2 : 0, 1 + upTo(r, 5));
    bs[i] = ws.join(" ");
  }),
  "cut inside a line": onBlock((b) => long(25)(b) && !b.includes("..."), (bs, i, r) => {
    const ws = bs[i].split(" ");
    ws.splice(8 + upTo(r, ws.length - 18), 1 + upTo(r, 4), "...");
    bs[i] = ws.join(" ");
  }),
  "move a line": onBlock(speaks, (bs, i, r) => {
    const [b] = bs.splice(i, 1);
    bs.splice(pick(r, bs.flatMap((x, k) => (speaks(x) ? [k] : []))), 0, b);
  }),
  "reword a heading": onBlock(isHeading, (bs, i, r) => { bs[i] += ` ${upTo(r, 100)}`; }),
  "add a heading": onBlock(speaks, (bs, i, r) => void bs.splice(i + upTo(r, 2), 0, `## New ${upTo(r, 100)}`)),
  "take a heading out": onBlock(isHeading, (bs, i) => void bs.splice(i, 1)),
  "move a heading": onBlock(isHeading, (bs, i, r) => {
    const [b] = bs.splice(i, 1);
    bs.splice(2 + upTo(r, bs.length - 1), 0, b); // after the two notes the file opens with
  }),
};

const heardClips = (ep: Episode): AudioTau[] => tausOf(ep.doc).filter(isAudioTau).filter(isActiveAudioTau) as AudioTau[];
const tapeOf = (ep: Episode, t: AudioTau): FormattedWord<RefT>[] => resolveProject(structuredClone(ep.doc)).sequences.find((s) => s.mediaRef.id === t.audioSegment.mediaRefId)?.formattedWords ?? [];
const endOf = ({ audioSegment: a }: AudioTau): RefT => plus(a.offset, a.duration);
const wordsOf = (ep: Episode, t: AudioTau) => tapeOf(ep, t).filter((w) => between(w.startTime, w.endTime) >= t.audioSegment.offset && between(w.startTime, w.endTime) < endOf(t));
/** The clip's pieces from one time to another, in its place. */
const recut = (ep: Episode, t: AudioTau, spans: [RefT, RefT][]): Episode => editClips(ep, () => [{ type: "replaceTau", tauId: t.id, newTaus: spans.map(([s, e]) => pieceOf(t.audioSegment, s, e - s)) }]);

/** Every place on a clip's recording that says the four words from its `k`th on, by the same voice. */
function placesSaying(tape: FormattedWord<RefT>[], ws: FormattedWord<RefT>[], k: number): [RefT, RefT][] {
  const key = (w: FormattedWord<RefT> | undefined) => w && `${w.speaker?.speakerId}|${tokenKey(w.bare)}`;
  const four = ws.slice(k, k + 4).map(key);
  return four.length < 4 ? [] : tape.flatMap((_, i) => (four.every((x, j) => key(tape[i + j]) === x) ? [[plus(tape[i].startTime, -0.02), plus(tape[i + 3].endTime, 0.02)] as [RefT, RefT]] : []));
}

const BY_EAR: Record<string, (ep: Episode, r: Rand) => Episode> = {
  "cut a clip": (ep, r) => recut(ep, pick(r, heardClips(ep)), []),
  "trim a clip": (ep, r) => {
    const t = pick(r, heardClips(ep).filter((x) => wordsOf(ep, x).length > 6)), ws = wordsOf(ep, t);
    const a = upTo(r, 3), b = ws.length - upTo(r, 3);
    return recut(ep, t, [[a ? between(ws[a - 1].endTime, ws[a].startTime) : t.audioSegment.offset, b < ws.length ? between(ws[b - 1].endTime, ws[b].startTime) : endOf(t)]]);
  },
  "cut inside a clip": (ep, r) => {
    const t = pick(r, heardClips(ep).filter((x) => wordsOf(ep, x).length > 14)), ws = wordsOf(ep, t);
    const a = 3 + upTo(r, ws.length - 9), b = a + 1 + upTo(r, 3);
    return recut(ep, t, [[t.audioSegment.offset, between(ws[a - 1].endTime, ws[a].startTime)], [between(ws[b - 1].endTime, ws[b].startTime), endOf(t)]]);
  },
  "extend a clip": (ep, r) => {
    const t = pick(r, heardClips(ep)), next = tapeOf(ep, t).filter((w) => w.startTime >= endOf(t) - 0.05 && w.endTime <= endOf(t) + 5);
    return next.length ? recut(ep, t, [[t.audioSegment.offset, plus(next[upTo(r, Math.min(4, next.length))].endTime, 0.02)]]) : ep;
  },
  "play words said twice from another place": (ep, r) => {
    const found = heardClips(ep).flatMap((t) => {
      const tape = tapeOf(ep, t), ws = wordsOf(ep, t);
      return ws.flatMap((_, k) => placesSaying(tape, ws, k).filter(([s]) => Math.abs(s - ws[k].startTime) > 0.1).map((span) => ({ t, span })));
    });
    if (!found.length) return ep;
    const { t, span } = pick(r, found);
    return recut(ep, t, [span]);
  },
  "strike a clip": (ep, r) => {
    const { id } = pick(r, heardClips(ep)), doc = structuredClone(ep.doc);
    for (const t of tausOf(doc)) if (t.id === id) t.isBlocked = true;
    return { ...ep, doc };
  },
  "move a clip": (ep, r) => {
    const t = pick(r, heardClips(ep)), to = pick(r, heardClips(ep).filter((x) => x.id !== t.id));
    return editClips(ep, () => [{ type: "moveTaus", tauIds: [t.id], beforeTauId: to.id }]);
  },
  "copy a clip": (ep, r) => {
    const { audioSegment: a } = pick(r, heardClips(ep)), after = pick(r, heardClips(ep));
    return editClips(ep, () => [{ type: "insertTaus", afterTauId: after.id, newTaus: [{ ...pieceOf(a, a.offset, a.duration), mediaRefId: a.mediaRefId }] }]);
  },
};

/** A place a marker can be put: the start of a clip, or a word inside it. */
const somewhere = (ep: Episode, r: Rand): { tauId: string; location: number } => {
  const t = pick(r, heardClips(ep));
  const words = [...t.text.string.matchAll(/\S+/g)];
  return { tauId: t.id, location: r() < 0.5 ? 0 : pick(r, words).index };
};
Object.assign(BY_EAR, {
  "add a marker": (ep, r) => editMarkers(ep, (ms) => [...ms, { ...somewhere(ep, r), text: `By hand ${upTo(r, 100)}` }]),
  "take a marker out": (ep, r) => editMarkers(ep, (ms) => { const gone = upTo(r, ms.length); return ms.filter((_, i) => i !== gone); }),
  "move a marker": (ep, r) => editMarkers(ep, (ms) => { const at = upTo(r, ms.length), to = somewhere(ep, r); return ms.map((m, i) => (i === at ? { ...m, ...to } : m)); }),
  "reword a marker": (ep, r) => editMarkers(ep, (ms) => { const at = upTo(r, ms.length); return ms.map((m, i) => (i === at ? { ...m, text: `${m.text} ${upTo(r, 100)}` } : m)); }),
} satisfies typeof BY_EAR);

async function fromDraft(ep: Episode, edit: (draft: string, r: Rand) => string, r: Rand): Promise<Episode> {
  const { after } = await apply({ ...ep, draft: edit(ep.draft, r) });
  const p = await pull(after);
  expect(speech(p.draft)).toEqual(speech(after.draft));
  expect([p.waiting, p.headings]).toEqual([[], []]);
  return { ...after, draft: p.draft };
}

async function byEar(ep: Episode, edit: (ep: Episode, r: Rand) => Episode, r: Rand): Promise<Episode> {
  const edited = edit(ep, r);
  const followed = { ...edited, draft: (await pull(edited)).draft };
  const again = await pull(followed);
  expect([again.draft, inStep(again)]).toEqual([followed.draft, true]);
  return followed;
}

/** One seed's walk. `did` holds the steps taken, for the message. */
async function walk(ep: Episode, seed: number, steps: number, did: string[]): Promise<void> {
  const r = mulberry32(seed);
  for (let n = 0; n < steps; n++) {
    if (r() < 0.5) {
      const name = pick(r, Object.keys(DRAFT));
      did.push(`draft: ${name}`);
      ep = await fromDraft(ep, DRAFT[name], r);
    } else {
      const name = pick(r, Object.keys(BY_EAR));
      did.push(`by ear: ${name}`);
      ep = await byEar(ep, BY_EAR[name], r);
    }
    await expectInStep(ep);
  }
}

const [FIRST, END = FIRST + 1] = (process.env.WALK_SEEDS ?? "1-7").split("-").map(Number);
const STEPS = Number(process.env.WALK_STEPS ?? 2);

describe("an episode under edits drawn at random", () => {
  let built: Episode;
  beforeAll(async () => { built = await build(await episode125()); });

  for (let seed = FIRST; seed < END; seed++) {
    it(`seed ${seed}`, async () => {
      const did: string[] = [];
      await walk(built, seed, STEPS, did).catch((e: unknown) => { throw new Error(`after ${did.join(" → ")}: ${e instanceof Error ? e.message : String(e)}`); });
    }, 60_000);
  }
});
