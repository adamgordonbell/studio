import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listMarkSets, readMarkSet, readFeedback, setFeedback, markLabels, markKind, marksDir, renderMarksHtml } from "../lib/fst/marks.js";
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
    expect(readFeedback(P, "demo").a).toMatchObject({ verdict: "yes", note: "laugh" });
    setFeedback(P, "demo", "a", { verdict: "no" });
    expect(readFeedback(P, "demo").a.verdict).toBe("no");
    setFeedback(P, "demo", "a", {});
    expect(readFeedback(P, "demo")).toEqual({});
  });

  it("rejects feedback for a mark the set does not have", () => {
    expect(() => setFeedback(P, "demo", "zzz", { verdict: "yes" })).toThrow(/no mark/);
    expect(() => setFeedback(P, "nope", "a", { verdict: "yes" })).toThrow(/no set/);
  });

  it("renders the page with escaped text, a jump link only where the comp has the spot, and the saved verdict", () => {
    const set = readMarkSet(P, "demo")!;
    const html = renderMarksHtml({
      projectId: P,
      projectName: "Ep",
      comp: "draft1",
      sets: [set],
      set,
      rows: [
        { ...set.marks[0], compT: 12.5, inComp: true, lane: 1, feedback: { verdict: "no", at: "x" } },
        { ...set.marks[1], compT: null, inComp: false, lane: 0 },
      ],
    });
    expect(html).toContain("range &lt;b&gt;");
    expect(html).toContain("#project=proj-1&comp=draft1&t=12.500");
    expect(html).toContain("not in draft1");
    expect(html).toMatch(/class="v on" data-v="no"/);
  });
  it("gives a mark its own answer buttons when it carries choices", () => {
    const set = readMarkSet(P, "demo")!;
    const own = { ...set.marks[0], choices: ["keep “Yeah”", "accept"] };
    const html = renderMarksHtml({
      projectId: P, projectName: "Ep", comp: "draft1", sets: [set], set,
      rows: [
        { ...own, compT: 1, inComp: true, lane: 1 },
        { ...set.marks[1], compT: 2, inComp: true, lane: 0 },
      ],
    });
    expect(html).toContain('data-v="keep “Yeah”"');
    expect(html).toContain('data-v="accept"');
    expect(html).toContain('data-v="yes"'); // the other mark keeps the set's verdicts
  });
});
