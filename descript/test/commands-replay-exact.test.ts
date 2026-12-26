/**
 * commands-replay-exact.test.ts — the law of test/commands-replay.test.ts over many more seeds, and on the
 * ui-edit episode (test/ui-edit-slice.ts). `COMMANDS_SAY=1` prints what the verdicts were, and
 * `COMMANDS_SEEDS=5` runs five times as many (the time budget holds for one).
 */
import { describe, expect, it } from "vitest";
import { takeBack } from "../lib/fst/commands/capture.js";
import { heardApart, heardIn } from "../lib/fst/commands/heard.js";
import { receive } from "../lib/fst/commands/log.js";
import type { ResolvedProject } from "../lib/types.js";
import { besideASpread, conflicts, pair, play, session, shuffled, smallProjects, tally, type Tally } from "./commands-harness.js";
import { mulberry32 } from "./seeded-rng.js";
import { tick } from "./tick.js";
import { sliceEdit } from "./ui-edit-slice.js";

const say = (what: string, t: object) => { if (process.env.COMMANDS_SAY) console.log(what, JSON.stringify(t)); };
const verdict = (what: string, t: Tally) => { say(what, { ...t, wrong: t.wrong.length }); expect(t.wrong).toEqual([]); };

const TIMES = Number(process.env.COMMANDS_SEEDS ?? 1);
const DOCS: [string, () => [string, ResolvedProject][], { pairs: number; histories: number }][] = [
  ["small documents", smallProjects, { pairs: 20 * TIMES, histories: 5 * TIMES }],
  ["an episode", () => [["ui-edit", sliceEdit()]], { pairs: 12 * TIMES, histories: 4 * TIMES }],
];
describe.each(DOCS)("%s", (what, docs, n) => {
  it("two edits, in both orders", async () => {
    const t = tally();
    for (const [name, p] of docs()) {
      for (let seed = 1; seed <= n.pairs; seed++) pair(p, `${name} ${seed}`, mulberry32(seed * 7919 + name.length * 13), t);
      await tick();
    }
    verdict(`${what}, pairs:`, t);
    expect(t.cautious).toBeLessThanOrEqual(Math.ceil(t.apart * 0.03));
  });
  it("an edit and a spread, in both orders", async () => {
    const t = tally();
    for (const [name, p] of docs()) {
      for (let seed = 1; seed <= n.pairs; seed++) besideASpread(p, `${name} ${seed}`, mulberry32(seed * 6007 + name.length), t);
      await tick();
    }
    verdict(`${what}, spreads:`, t);
  });
  it("histories: shuffled, one lost and late, two pages at once, one taken back and made again", async () => {
    const t = { sessions: 0, same: 0, conflict: 0, wrong: [] as string[] };
    const hold = (how: string, r: ResolvedProject | null, was: ResolvedProject) => {
      if (!r) { t.conflict++; return; }
      const d = heardApart(heardIn(r), heardIn(was));
      if (d) t.wrong.push(`${how}\n  ${d}`);
      else t.same++;
    };
    const clean = (r: ReturnType<typeof play>) => (conflicts(r).length > 0 ? null : r.project);
    for (const [name, p] of docs()) {
      for (let seed = 1; seed <= n.histories; seed++) {
        const rnd = mulberry32(seed * 104729 + name.length), id = `${name} ${seed}`;
        const { commands, after } = session(p, rnd, "a", 2 + (seed % 4)), other = session(p, rnd, "b", 2).commands;
        if (commands.length < 2) continue;
        t.sessions++;
        const whole = play(p, commands), at = Math.floor(rnd() * commands.length), one = commands[at];
        expect(conflicts(whole), id).toEqual([]);
        hold(`${id} in order`, whole.project, after);
        hold(`${id} shuffled`, clean(play(p, shuffled([...commands, one], rnd))), after);
        hold(`${id} late`, clean(play(p, [...shuffled(commands.filter((c) => c !== one), rnd), one])), after);
        const ours = clean(play(p, [...commands, ...other]));
        if (ours) hold(`${id} two pages`, clean(play(p, [...other, ...commands])), ours);
        if (commands.some((c) => c.needs.includes(one.id))) continue;
        const back = takeBack(one, { page: "a", n: commands.length + 1 }, commands), undone = receive(whole, back);
        const without = clean(play(p, commands.filter((c) => c !== one)));
        if (without) hold(`${id} taken back`, clean(undone), without);
        if (clean(undone)) hold(`${id} made again`, clean(receive(undone, takeBack(back, { page: "a", n: commands.length + 2 }, [...commands, back]))), after);
      }
      await tick();
    }
    say(`${what}, histories:`, { ...t, wrong: t.wrong.length });
    expect(t.wrong).toEqual([]);
    expect(t.same).toBeGreaterThan(t.conflict * 2);
  });
});
