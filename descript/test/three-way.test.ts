/** Which changes of a draft and its composition are whose (lib/episode/three-way.ts), on texts alone. */
import { describe, expect, it } from "vitest";
import { draftAsPush } from "../lib/comp-roundtrip/from-draft.js";
import { movedOf, needsPull, onlyPins, threeWay, wordsChanged, type Moved } from "../lib/episode/three-way.js";
import { fixFor } from "../cli/check-rows.js";
import { mulberry32 } from "./seeded-rng.js";

const A = "> Sam: one two three four five six seven", B = "Bare words that are only said here once.", C = "> Kim: eight nine ten eleven twelve thirteen";
const file = (...ps: string[]) => `${ps.join("\n\n")}\n`;
const BASE = file("# One", A, B, C);
const NEW = "> Sam: something else that was never there";

describe("whose change it is", () => {
  it("nothing on either side", () => expect(threeWay(BASE, BASE, BASE)).toEqual({ draft: BASE, mine: [], theirs: [], both: [] }));

  it("the draft's alone, the composition's alone, and the same one on both sides, which is nobody's", () => {
    const cut = file("# One", A, C), change = { line: 5, before: B, after: "" };
    expect(threeWay(BASE, cut, BASE)).toEqual({ draft: cut, mine: [change], theirs: [], both: [] });
    expect(threeWay(BASE, BASE, cut)).toEqual({ draft: cut, mine: [], theirs: [change], both: [] });
    expect(threeWay(BASE, cut, cut)).toEqual({ draft: cut, mine: [], theirs: [], both: [] });
  });

  it("a line put in by one and a line cut by the other: both are kept, though they meet", () => {
    const r = threeWay(BASE, file("# One", A, B, NEW, C), file("# One", A, C));
    expect(r).toMatchObject({ draft: file("# One", A, NEW, C), mine: [{ line: 7, after: NEW }], theirs: [{ line: 5, before: B, after: "" }], both: [] });
  });

  it("one line trimmed by one at its start and by the other at its end", () => {
    const r = threeWay(BASE, BASE.replace("one two ", ""), BASE.replace(" six seven", " {@12.5}"));
    expect(r.both).toEqual([]);
    expect(r.draft).toBe(BASE.replace(A, "> Sam: three four five {@12.5}"));
  });

  it("a line one made two, trimmed by the other", () => {
    const r = threeWay(BASE, BASE.replace("one two ", ""), BASE.replace("four five", "four\n\n## Two\n\n> Sam: five"));
    expect(r.draft).toBe(BASE.replace("one two three four five", "three four\n\n## Two\n\n> Sam: five"));
  });

  it("the line endings and comments of a paragraph nobody changed stay", () => {
    const odd = "# One\n> Sam: a b c\n> Kim: d e f\n\n\n<!-- a note\n\nin two -->\n\nLast.";
    expect(threeWay(odd, odd.replace("a b c", "a b"), odd.replace("Last.", "Last one.")).draft).toBe(odd.replace("a b c", "a b").replace("Last.", "Last one.\n"));
  });
});

describe("what cannot be put side by side is a conflict, and the draft stays as it is", () => {
  it.each([
    ["one word changed to two others", BASE.replace("three", "tree"), BASE.replace("three", "free")],
    ["a line cut that the other trimmed", file("# One", A, C), BASE.replace(" once.", "")],
    ["a line cut that the other added words to", BASE.replace("once.", "once. And more"), file("# One", A, C)],
    ["two lines put in at one spot", file("# One", A, B, C, NEW), file("# One", A, B, C, "> Kim: another")],
    ["a line cut that the other moved", file("# One", B, C, A), file("# One", B, C)],
    ["a line cut that the other moved and reworded", file("# One", B, C, `${A} and more`), file("# One", B, C)],
    ["a line cut that the other says twice", file("# One", A, B, C, A), file("# One", B, C)],
    ["a short line cut that the other moved", file("# One", A, "Yes.", B, C), file("# One", A, B, C)],
  ])("%s", (_, x, y) => {
    const base = x.includes("Yes.") ? file("# One", "Yes.", A, B, C) : BASE;
    for (const [draft, played] of [[x, y], [y, x]]) {
      const r = threeWay(base, draft, played);
      expect(r.both.length).toBeGreaterThan(0);
      expect(r.draft).toBe(draft);
    }
  });
  it("and it has both sides, and the line of the draft now", () => {
    expect(threeWay(BASE, file("# One", B, C, A), file("# One", B, C)).both).toEqual([{ line: 7, before: A, mine: A, theirs: "" }]);
  });
});

it("under random changes: the sides may change places, and with one side still the other is what comes out", () => {
  const paragraphs = Array.from({ length: 8 }, (_, i) => `> Sam: ${Array.from({ length: 9 }, (_x, k) => `w${i}x${k}`).join(" ")}`);
  const base = file(...paragraphs);
  let merged = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const r = mulberry32(seed), upTo = (n: number) => Math.floor(r() * n);
    const edit = (name: string): string => {
      const ps = [...paragraphs];
      for (let n = 1 + upTo(2); n > 0; n--) {
        const i = upTo(ps.length), what = upTo(4), ws = ps[i].split(" ");
        if (what === 0) ps.splice(i, 1);
        else if (what === 1) ps.splice(i, 0, `> Kim: ${name}${n} is new here`);
        else if (what === 2) ps[i] = ws.slice(0, -1 - upTo(3)).join(" ");
        else ps.push(...ps.splice(i, 1));
      }
      return file(...ps);
    };
    const [x, y] = [edit("x"), edit("y")];
    expect(threeWay(base, x, base)).toMatchObject({ draft: x, theirs: [], both: [] });
    expect(threeWay(base, base, y)).toMatchObject({ draft: y, mine: [], both: [] });
    const [one, two] = [threeWay(base, x, y), threeWay(base, y, x)];
    expect(one.both.length > 0, `seed ${seed}`).toBe(two.both.length > 0);
    if (one.both.length) { expect(one.draft).toBe(x); continue; }
    merged++;
    expect(one.draft, `seed ${seed}`).toBe(two.draft);
    // pulled once, there is nothing more to pull, and what is left is the draft's own
    const again = threeWay(y, one.draft, y);
    expect([again.theirs, again.both]).toEqual([[], []]);
    expect(again.mine.length > 0, `seed ${seed}`).toBe(one.mine.length > 0);
  }
  expect(merged).toBeGreaterThan(100);
});

it("a hesitation cut from the composition stays cut when the words beside it are edited, if the draft had it when they were in step", () => {
  const says = (words: string) => `> Sam: ${words}\n`, um = new Set(["um", "uh"]);
  const recorded = says("so we went um over the hill and then uh back down again to the sea");
  const pulled = says("so we went over the hill and then back down again to the sea");
  const edited = recorded.replace("um over the", "um the").replace("then uh back", "then we all uh back");
  const plan = (was?: string) => draftAsPush(edited, pulled, um, undefined, undefined, was);
  expect(plan().restores.map((r) => r.words.join(" "))).toEqual(["um", "we all uh"]);
  expect(plan(recorded).restores.map((r) => r.words.join(" "))).toEqual(["we all"]);
  expect(plan(recorded).markdown.replace(/\s*> Sam: /g, " ").trim()).toBe("so we went the hill and then we all back down again to the sea");
});

it("words, and a change that only names a place", () => {
  expect(wordsChanged({ before: A, after: "> Sam: one four five, six seven eight" })).toEqual({ gone: ["two three"], added: ["eight"] });
  expect(wordsChanged({ before: "", after: B })).toEqual({ gone: [], added: [B] });
  expect([onlyPins({ before: "A b.", after: "A b. {@12:01.5}" }), onlyPins({ before: "A b.", after: "A. {@1}" })]).toEqual([true, false]);
});

const AT = { episode: "e", projectId: "p", comp: "d", draft: "/e/d.md" };
describe("which side was edited", () => {
  const put = (text: string) => text.replace("one two ", "one zwei "), cut = BASE.replace("four five", "four");
  const taken = BASE.replace(" six seven", " six {@12.5} seven");
  it.each<[Moved, string, string]>([
    ["neither", BASE, BASE], ["neither", BASE, taken], ["draft", cut, BASE], ["draft", cut, taken],
    ["composition", BASE, cut], ["both", put(BASE), cut], ["conflict", put(BASE), BASE.replace("one two ", "")],
  ])("%s", (moved, draft, played) => {
    const s = threeWay(BASE, draft, played);
    expect(movedOf(s)).toBe(moved);
    // `check` names the command (cli/check-rows.ts): carried out, it leaves nothing the two do not share
    const commands = [...fixFor(moved, false, AT).matchAll(/`descript (\w+) [^`]+`/g)].map((m) => m[1]);
    expect(needsPull(moved)).toBe(commands[0] === "pull" && moved !== "neither");
    if (moved === "conflict") return;
    let at = { draft, played };
    for (const c of commands) at = c === "pull" ? { ...at, draft: s.draft } : { ...at, played: at.draft };
    expect(movedOf(threeWay(at.played, at.draft, at.played))).toBe("neither");
    if (moved === "both") expect(at.draft).toBe(put(cut)); // and nothing of either side is lost
  });
  it("with no record: both ways round, or the draft's where nothing touched the composition since its build", () => {
    expect(fixFor("unknown", false, AT)).toMatch(/^If the draft was edited, `descript apply [^`]+`.*If the composition was edited, `descript pull [^`]+`/);
    expect(fixFor("unknown", true, AT)).toMatch(/not been edited since it was built.*`descript build p --draft \/e\/d\.md --name "d" --replace`/);
  });
});
