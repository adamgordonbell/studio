/**
 * commands-replay.test.ts — an edit made on one document is made on another, or says that it was not.
 *
 * The law: whatever two people did, and in whatever order their edits come, either both orders are HEARD the
 * same or one of the edits comes out a conflict. Never a clean replay that changed other audio. Drawn at
 * random from a seed here, on small documents; many more, and an episode: test/commands-replay-exact.test.ts.
 */
import { describe, expect, it } from "vitest";
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { capture, takeBack } from "../lib/fst/commands/capture.js";
import { COMMAND_OF, type Command } from "../lib/fst/commands/command.js";
import { heardApart, heardIn } from "../lib/fst/commands/heard.js";
import { receive, replica, standing } from "../lib/fst/commands/log.js";
import type { FstEdit } from "../lib/fst/edits.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { asTrackRefId, trackById } from "../lib/id-types.js";
import type { ResolvedProject } from "../lib/types.js";
import { besideASpread, conflicts, made, pair, play, playsTwice, session, shuffled, smallProjects, spreadOf, tally, today, type Replay, type Tally } from "./commands-harness.js";
import { CUT, FIXTURES, HOST, SEQ } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { settled } from "./undo-harness.js";

const small = smallProjects();
const same = (a: ResolvedProject, b: ResolvedProject) => heardApart(heardIn(a), heardIn(b));
function over(run: typeof pair, seeds: number, replay?: Replay): Tally {
  const t = tally();
  for (const [name, p] of small) for (let seed = 1; seed <= seeds; seed++) run(p, `${name} ${seed}`, mulberry32(seed * 7919 + name.length * 13), t, replay);
  return t;
}

describe("two edits, in both orders", () => {
  it("are heard the same, or one is a conflict", () => {
    const t = over(pair, 2);
    expect(t.wrong).toEqual([]);
    expect(t.clean).toBeGreaterThan(t.runs * 0.8);
    expect(t.cautious).toBeLessThanOrEqual(t.apart * 0.05);
  });
  it("one of them a spread", () => {
    const t = over(besideASpread, 2);
    expect(t.wrong).toEqual([]);
    expect(t.clean).toBeGreaterThan(t.runs * 0.6);
  });
  it("the check finds a wrong place: the same write sent again as it was, at its old times", () => {
    const asItWas: Replay = (on, a) => {
      try {
        return { is: "made", project: today(on, a.write) };
      } catch (e) {
        return { is: "conflict", project: on, why: String(e) };
      }
    };
    expect(over(besideASpread, 2, asItWas).wrong.length).toBeGreaterThan(5);
    expect(over(pair, 2, asItWas).wrong.length).toBeGreaterThan(0);
  });
  it("the check finds a hair: a command whose tape is 30 ms off", () => {
    const off: Replay = (on, _a, c) => made(on, JSON.parse(JSON.stringify(c), (k, v: unknown) => (k === "tape" || k === "bands" ? later(v) : v)) as Command);
    const later = (v: unknown): unknown => (typeof v === "number" ? v + 0.03 : Array.isArray(v) ? v.map(later) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, later(x)])) : v);
    expect(over(pair, 2, off).wrong.length).toBeGreaterThan(5);
  });
});

describe("one page's edits", () => {
  const sessions = small.flatMap(([name, p], i) => {
    const s = session(p, mulberry32(i + 11), "a", 3 + (i % 2));
    return s.commands.length > 1 ? [{ name, p, ...s }] : [];
  });
  it("in order, are what the page showed", () => {
    for (const { name, p, commands, after } of sessions) {
      const r = play(p, commands);
      expect(conflicts(r), name).toEqual([]);
      expect(same(r.project, after), name).toBeNull();
    }
  });
  it("out of order and twice over, are heard the same or say which were not made", () => {
    let clean = 0;
    for (const [i, { name, p, commands, after }] of sessions.entries()) {
      const r = play(p, shuffled([...commands, ...commands], mulberry32(i + 1)));
      expect(r.outcomes.size, name).toBe(commands.length);
      if (conflicts(r).length > 0) continue;
      clean++;
      expect(same(r.project, after), name).toBeNull();
    }
    expect(clean).toBeGreaterThan(sessions.length * 0.8);
  });
  it("with one lost: the gap is told, what builds on it waits, and it can still come", () => {
    for (const { name, p, commands, after } of sessions) {
      const lost = commands[0], rest = commands.slice(1), r = play(p, rest);
      const on = new Set([lost.id]);
      for (const c of rest) if (c.needs.some((n) => on.has(n))) on.add(c.id);
      const { missing, waiting } = standing(r);
      expect(missing, name).toEqual([lost.id]);
      expect(waiting.map((w) => w.id), name).toEqual([...on].filter((id) => id !== lost.id));
      const late = receive(r, lost);
      expect(standing(late), name).toEqual({ waiting: [], missing: [] });
      if (conflicts(late).length === 0) expect(same(late.project, after), name).toBeNull();
    }
  });
  it("one taken back, not the newest, leaves what the others make without it", () => {
    let n = 0;
    for (const { name, p, commands } of sessions) {
      const c = commands[0];
      if (commands.some((x) => x.needs.includes(c.id))) continue;
      const back = takeBack(c, { page: "a", n: commands.length + 1 }, commands), r = play(p, [...commands, back]);
      const without = play(p, commands.slice(1));
      if (conflicts(r).length + conflicts(without).length > 0) continue;
      n++;
      expect(same(r.project, without.project), `${name} ${c.does.kind}`).toBeNull();
    }
    expect(n).toBeGreaterThan(5);
  });
});

// ─── by name ────────────────────────────────────────────────────────────────

const plain = settled(resolveProject(FIXTURES.plain())), twice = settled(resolveProject(playsTwice()));
const edit = (e: object): WriteRequest => ({ kind: "edit", edit: e as FstEdit });
const cut = (s0: number, s1: number, tauId = "cut-1") => edit({ op: "cut", comp: CUT, tauId, refId: SEQ, s0: asRef(s0), s1: asRef(s1) });
const silence = (s0: number, s1: number) => edit({ op: "redact", clock: "seq", track: trackById(asTrackRefId(HOST)), s0: asSeq(s0), s1: asSeq(s1) });
const restore = (s0: number, s1: number) => edit({ op: "restore", track: trackById(asTrackRefId(HOST)), s0: asSeq(s0), s1: asSeq(s1) });
function command(p: ResolvedProject, w: WriteRequest, page = "a", n = 1, before: Command[] = []): Command {
  const c = capture(p, w, { page, n }, before);
  if (c.is === "none") throw new Error(c.why);
  return c.command;
}

describe("the verdicts", () => {
  it("the same cut by two people is made once", () => {
    const [a, b] = [command(plain, cut(1, 2)), command(plain, cut(1, 2), "b")];
    const r = play(plain, [a, b]);
    expect([...r.outcomes.values()].map((o) => o.is)).toEqual(["made", "done"]);
    expect(same(r.project, today(plain, cut(1, 2)))).toBeNull();
  });
  it("two cuts that meet are both made; two that share some are a conflict", () => {
    const a = command(plain, cut(1, 2));
    expect(conflicts(play(plain, [a, command(plain, cut(2, 3), "b")]))).toEqual([]);
    expect(conflicts(play(plain, [a, command(plain, cut(1.5, 3), "b")]))).toEqual(["b:1: part of it is already taken out"]);
  });
  it("tape played twice: the clip that was meant, or a conflict when that can no longer be told", () => {
    const a = command(twice, cut(1, 2, "cut-1-again"));
    expect(same(made(twice, a).project, today(twice, cut(1, 2, "cut-1-again")))).toBeNull();
    // the other one cut meanwhile: it is not taken for it
    const other = today(twice, cut(1, 2, "cut-1"));
    expect(same(made(other, a).project, today(other, cut(1, 2, "cut-1-again")))).toBeNull();
    // the one meant is gone, and the other is not taken for it
    const gone = today(twice, edit({ op: "remove-taus", comp: CUT, tauIds: ["cut-1-again"] }));
    expect(made(gone, a)).toMatchObject({ is: "conflict", why: expect.stringContaining("more than once") as string });
  });
  it("silence put in inside a stretch goes with the stretch", () => {
    const spread = spreadOf(plain, mulberry32(3), [2])!;
    const { pSecond, pFirst } = spread.plan;
    const w = cut(pSecond - 0.4, pFirst + 0.4);
    expect(same(made(spread.make(plain), command(plain, w)).project, spread.make(today(plain, w)))).toBeNull();
  });
  it("one that wants the opposite of an edit it did not know of is a conflict; one that knew is made", () => {
    const mine = command(plain, silence(1, 3)), theirs = command(plain, silence(2, 4), "b");
    const back = command(today(plain, silence(1, 3)), restore(1, 3), "a", 2, [mine]);
    expect(conflicts(play(plain, [mine, back]))).toEqual([]);
    expect(conflicts(play(plain, [mine, theirs, back]))).toEqual([expect.stringContaining("a:2: b:1, which it was made without knowing of")]);
    expect(conflicts(play(plain, [mine, takeBack(mine, { page: "a", n: 2 }, [mine])]))).toEqual([]);
    expect(conflicts(play(plain, [mine, theirs, takeBack(mine, { page: "a", n: 2 }, [mine])])).length).toBe(1);
  });
  it("a revert names its edit: past later ones, once, and back again", () => {
    const a = command(plain, cut(1, 2)), b = command(today(plain, cut(1, 2)), cut(16, 17, "cut-4"), "a", 2, [a]);
    const back = takeBack(a, { page: "a", n: 3 }, [a, b]), again = takeBack(back, { page: "a", n: 4 }, [a, b, back]);
    const r = play(plain, [a, b, back]);
    expect(same(r.project, today(plain, cut(16, 17, "cut-4")))).toBeNull();
    expect(receive(r, takeBack(a, { page: "b", n: 1 }, [a, back])).outcomes.get("b:1")).toEqual({ is: "done" });
    expect(same(receive(r, again).project, play(plain, [a, b]).project)).toBeNull();
  });
  it("one that builds on a conflict is not made", () => {
    const theirs = command(plain, cut(0.5, 1.5), "b"), a = command(plain, cut(1, 2)), b = command(today(plain, cut(1, 2)), cut(2, 3), "a", 2, [a]);
    expect(b.needs).toEqual([a.id]);
    expect(conflicts(play(plain, [theirs, a, b]))).toEqual([expect.stringContaining("a:1: part of it"), "a:2: it builds on a:1, which could not be made"]);
  });
  it("an id that comes again saying something else is told, and changes nothing", () => {
    const a = command(plain, cut(1, 2)), r = receive(replica(plain), a), again = receive(r, { ...a, does: command(plain, cut(3, 4)).does });
    expect(again.clashes).toEqual([a.id]);
    expect(again.project).toBe(r.project);
  });
  it("what cannot be made on another document says why", () => {
    const why = (w: WriteRequest) => { const c = capture(plain, w, { page: "a", n: 1 }, []); return c.is === "none" ? c.why : null; };
    expect(why({ kind: "undo" })).toBe(COMMAND_OF.undo.why);
    expect(why(edit({ op: "merge", comp: CUT, headTauId: "cut-1" }))).toBe(COMMAND_OF.merge.why);
    expect(why({ kind: "delete-range", range: { comp: CUT, t0: asComp(90), t1: asComp(91) } })).toContain("no removable material");
  });
});
