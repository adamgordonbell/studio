import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  listMarkSets, readMarkSet, readFeedback, setFeedback, markLabels, markKind, marksDir, renderMarksHtml,
  archiveSet, writeMarkSet, rowQuestion, answerOf, isAnswered, type PointMark,
} from "../lib/fst/marks.js";
import { flag, itemFrom, mergeItems, resolveLocalProject } from "../cli/questions.js";
import { asTrackName } from "../lib/id-types";

const P = "proj-1";
let tmp: string;
let prev: string | undefined;

beforeEach(() => {
  prev = process.env.FST_STATE_DIR;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fst-marks-"));
  process.env.FST_STATE_DIR = tmp;
  fs.mkdirSync(marksDir(P), { recursive: true });
  fs.writeFileSync(
    path.join(marksDir(P), "demo.json"),
    JSON.stringify({
      title: "Demo",
      verdicts: ["yes", "no"],
      marks: [
        { id: "b", track: "don", start: 20, end: 20.5, text: "range <b>" },
        { id: "a", track: "adam", start: 5, text: "point" },
      ],
    }),
  );
});
afterEach(() => {
  if (prev === undefined) delete process.env.FST_STATE_DIR;
  else process.env.FST_STATE_DIR = prev;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("review marks", () => {
  it("lists sets and skips the feedback file", () => {
    setFeedback(P, "demo", "a", { verdict: "yes" });
    expect(listMarkSets(P).map((s) => s.set)).toEqual(["demo"]);
    expect(listMarkSets("other-project")).toEqual([]);
  });

  it("refuses a set name that could leave the marks folder", () => {
    expect(readMarkSet(P, "../demo")).toBeNull();
  });

  it("turns a track's marks into display labels, giving a point a visible width", () => {
    expect(markLabels(P, asTrackName("adam"))).toEqual([{ kind: markKind("demo"), w: "point", start: 5, end: 5.02 }]);
    expect(markLabels(P, asTrackName("don"))[0]).toMatchObject({ kind: "mark:demo", start: 20, end: 20.5 });
    expect(markLabels(P, asTrackName("gwyn"))).toEqual([]);
  });

  it("records, replaces and clears a verdict", () => {
    setFeedback(P, "demo", "a", { verdict: "yes", note: "laugh" });
    expect(readFeedback(P, "demo").a).toMatchObject({ choices: ["yes"], note: "laugh" });
    setFeedback(P, "demo", "a", { verdict: "no" });
    expect(answerOf(readFeedback(P, "demo").a)).toEqual(["no"]);
    setFeedback(P, "demo", "a", {});
    expect(readFeedback(P, "demo")).toEqual({});
  });

  it("rejects feedback for a mark the set does not have", () => {
    expect(() => setFeedback(P, "demo", "zzz", { verdict: "yes" })).toThrow(/no mark/);
    expect(() => setFeedback(P, "nope", "a", { verdict: "yes" })).toThrow(/no set/);
  });

  it("renders the page with escaped text, a jump link only where the comp has the spot, and the saved verdict", () => {
    const set = readMarkSet(P, "demo")!;
    const pts = set.marks as PointMark[];
    const html = renderMarksHtml({
      projectId: P,
      projectName: "Ep",
      comp: "draft1",
      sets: [set],
      set,
      rows: [
        { ...pts[0], compT: 12.5, inComp: true, lane: 1, feedback: { verdict: "no", at: "x" } },
        { ...pts[1], compT: null, inComp: false, lane: 0 },
      ],
    });
    expect(html).toContain("range &lt;b&gt;");
    expect(html).toContain("#project=proj-1&comp=draft1&t=12.500");
    expect(html).toContain("not in draft1");
    expect(html).toMatch(/class="v on" data-v="no"/);
  });
  it("gives a mark its own answer buttons when it carries choices", () => {
    const set = readMarkSet(P, "demo")!;
    const pts = set.marks as PointMark[];
    const own = { ...pts[0], choices: ["keep “Yeah”", "accept"] };
    const html = renderMarksHtml({
      projectId: P, projectName: "Ep", comp: "draft1", sets: [set], set,
      rows: [
        { ...own, compT: 1, inComp: true, lane: 1 },
        { ...pts[1], compT: 2, inComp: true, lane: 0 },
      ],
    });
    expect(html).toContain('data-v="keep “Yeah”"');
    expect(html).toContain('data-v="accept"');
    expect(html).toContain('data-v="yes"'); // the other mark keeps the set's verdicts
  });
});

describe("questions", () => {
  it("a flag with no value is refused, and leaves the one after it", () => {
    const args = ["--title", "--single"];
    expect(() => flag(args, "--title")).toThrow("--title needs a value");
    expect(() => flag(["--ask"], "--ask")).toThrow("--ask needs a value");
    expect([flag(["--rows", "-"], "--rows"), flag(args, "--ask")]).toEqual(["-", undefined]);
  });
  const Q = "qs";
  const write = (extra: object = {}) =>
    fs.writeFileSync(
      path.join(marksDir(P), `${Q}.json`),
      JSON.stringify({
        title: "Cuts",
        ask: "what to do",
        marks: [
          { id: "f", finding: { rule: "tau-cut-sound", speaker: "adam", s0: 10, s1: 10.04 }, text: "cut", choices: ["spread", "ignore", "move to phrase boundary"] },
          { id: "r", track: "don", start: 3, text: "radio", choices: ["x", "y"], multi: false },
        ],
        ...extra,
      }),
    );

  it("takes a finding-anchored item without a track, and refuses an item with neither", () => {
    write();
    const ms = readMarkSet(P, Q)!;
    expect(ms.marks.map((m) => m.id)).toEqual(["f", "r"]);
    expect(markLabels(P, asTrackName("adam")).filter((l) => l.kind === markKind(Q))).toEqual([]); // a finding item is not drawn as a lane mark
    fs.writeFileSync(path.join(marksDir(P), "bad.json"), JSON.stringify({ marks: [{ id: "z", text: "nowhere" }] }));
    expect(() => readMarkSet(P, "bad")).toThrow(/finding.*track/);
  });

  it("stores several choices in the offered order, and checkboxes are the default", () => {
    write();
    const ms = readMarkSet(P, Q)!;
    expect(rowQuestion(ms, ms.marks[0], undefined)).toMatchObject({ multi: true, choices: ["spread", "ignore", "move to phrase boundary"], answer: [] });
    setFeedback(P, Q, "f", { choices: ["move to phrase boundary", "spread"], note: "either" });
    const fb = readFeedback(P, Q).f;
    expect(fb).toMatchObject({ choices: ["spread", "move to phrase boundary"], note: "either" });
    expect(rowQuestion(ms, ms.marks[0], fb).answer).toEqual(["spread", "move to phrase boundary"]);
    expect(isAnswered(fb)).toBe(true);
    setFeedback(P, Q, "f", { choices: [] });
    expect(readFeedback(P, Q).f).toBeUndefined();
  });

  it("refuses a choice the item does not offer, and two answers to a one-answer item", () => {
    write();
    expect(() => setFeedback(P, Q, "f", { choices: ["mute"] })).toThrow(/does not offer "mute"/);
    expect(() => setFeedback(P, Q, "r", { choices: ["x", "y"] })).toThrow(/one answer/);
    setFeedback(P, Q, "r", { choices: ["y"] });
    expect(answerOf(readFeedback(P, Q).r)).toEqual(["y"]);
  });

  it("reads an old single-verdict answer as one choice", () => {
    write();
    fs.writeFileSync(path.join(marksDir(P), `${Q}.feedback.json`), JSON.stringify({ r: { verdict: "x", at: "t" } }));
    const ms = readMarkSet(P, Q)!;
    expect(rowQuestion(ms, ms.marks[1], readFeedback(P, Q).r)).toMatchObject({ multi: false, answer: ["x"] });
  });

  it("clears a set into archive/ with its answers, and the set is gone from the list", () => {
    write();
    setFeedback(P, Q, "f", { choices: ["spread"] });
    const moved = archiveSet(P, Q, new Date("2026-12-21T10:00:00Z"));
    expect(moved.map((p) => path.basename(p))).toEqual([`${Q}.2026-12-21T10-00-00-000Z.json`, `${Q}.2026-12-21T10-00-00-000Z.feedback.json`]);
    expect(listMarkSets(P).map((s) => s.set)).toEqual(["demo"]);
    expect(JSON.parse(fs.readFileSync(moved[1], "utf8")).f.choices).toEqual(["spread"]);
    expect(() => archiveSet(P, Q)).toThrow(/no set/);
  });

  it("CLI: a /lint row becomes a finding item with its track place; a point stays a point; ids are numbered and merged", () => {
    const row = { rule: "tau-cut-sound", speaker: "adam", srcStart: 10, srcEnd: 10.04, spanClock: "track", message: "0:17: sound cut", text: "I", tauId: "t1", cutEdge: "end" };
    const a = itemFrom(row, { choices: ["spread", "ignore"] })!;
    expect(a).toMatchObject({ finding: { rule: "tau-cut-sound", speaker: "adam", s0: 10, s1: 10.04, tauId: "t1", cutEdge: "end" }, track: "adam", start: 10, end: 10.04, text: "0:17: sound cut", choices: ["spread", "ignore"] });
    const b = itemFrom({ track: "don", start: 5, text: "laugh?" }, { multi: false })!;
    expect(b).toMatchObject({ track: "don", start: 5, text: "laugh?", multi: false });
    expect(itemFrom({ nope: 1 }, {})).toBeNull();
    const ms = mergeItems({ set: Q, title: "t", marks: [] }, [a, b]);
    expect(ms.marks.map((m) => m.id)).toEqual(["q000", "q001"]);
    const again = mergeItems(ms, [{ ...b, id: "q001", text: "changed" }, b]);
    expect(again.marks.map((m) => [m.id, m.text])).toEqual([["q000", "0:17: sound cut"], ["q001", "changed"], ["q002", "laugh?"]]);
    writeMarkSet(P, again);
    expect(readMarkSet(P, Q)!.marks).toHaveLength(3);
  });

  it("CLI: resolves a project by id, URL, or a unique prefix of one with sets", () => {
    const id = "5a00d283-1589-40e0-94dc-a6d3dfa1771a";
    expect(resolveLocalProject(`https://web.descript.com/${id}/x`)).toBe(id);
    expect(resolveLocalProject("proj")).toBe(P);
    expect(() => resolveLocalProject("zz")).toThrow(/not a project id/);
  });
});
