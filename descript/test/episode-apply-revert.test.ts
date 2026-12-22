import { describe, it, expect } from "vitest";
import { draftAsPush } from "../lib/comp-roundtrip/from-draft.js";
import { runsOf } from "../cli/revert.js";
import type { ActionEntry } from "../lib/fst/resolved.js";

const FILLERS = new Set(["um", "uh", "like"]);
const lines = (md: string) => md.split("\n").filter(Boolean);

describe("draftAsPush: an episode's draft written onto the composition's own pull", () => {
  const pulled = ["## Cold open", "", "> Adam: one two", "", "> Adam: four five", "", "> Don: six seven"].join("\n");

  it("a draft that says what plays is the pull itself, whatever its own line breaks, joins, anchors and comments", () => {
    const draft = ["# Cold open", "", "Narration between the tape.", "", "> adam: one two ... four five {@1:02.5}", "", "<!--", "> adam: cut line", "-->", "> don: ... six seven"].join("\n");
    const r = draftAsPush(draft, pulled, FILLERS);
    expect(r.differences).toBe(0);
    expect(lines(r.markdown)).toEqual(lines(pulled));
  });
  it("a deleted word leaves its line; a deleted line goes; the rest is the pull's", () => {
    const r = draftAsPush("> adam: one ... four five", pulled, FILLERS);
    expect(lines(r.markdown)).toEqual(["## Cold open", "> Adam: one", "> Adam: four five"]);
    expect(r.differences).toBe(2);
  });
  it("a restored line is its own line, a word restored inside a line stays inside it", () => {
    const r = draftAsPush("> adam: one two\n\n> don: hello there\n\n> adam: four more five\n\n> don: six seven", pulled, FILLERS);
    expect(lines(r.markdown)).toEqual(["## Cold open", "> Adam: one two", "> Don: hello there", "> Adam: four more five", "> Don: six seven"]);
  });
  it("words added at a line's edge go on the line of the same speaker's word they touch, with the draft's cut kept", () => {
    const r = draftAsPush("> adam: one two\n\n> adam: three four five\n\n> don: six seven eight", pulled, FILLERS);
    expect(lines(r.markdown)).toEqual(["## Cold open", "> Adam: one two", "> Adam: three four five", "> Don: six seven eight"]);
    // a word on a draft line of its own joins the line it leads into
    expect(lines(draftAsPush("> adam: one two\n\n> adam: three\n\n> adam: four five\n\n> don: six seven", pulled, FILLERS).markdown)).toContain("> Adam: three four five");
    // ` ... ` between a restored word and its neighbour on one draft line is written through
    expect(lines(draftAsPush("> adam: one two\n\n> adam: three ... four five\n\n> don: six seven", pulled, FILLERS).markdown)).toContain("> Adam: three ... four five");
  });
  it("a filler the composition has cut stays cut; a real word missing is put back", () => {
    const r = draftAsPush("> adam: one um two ... four went five\n\n> don: Um,\n\n> don: six seven", pulled, FILLERS);
    expect(lines(r.markdown)).toEqual(["## Cold open", "> Adam: one two", "> Adam: four went five", "> Don: six seven"]);
    expect([r.fillersLeft, r.differences]).toEqual([2, 1]);
  });
  it("lists what would come back from the recording, and not what only moved", () => {
    expect(draftAsPush("> adam: one two\n\n> don: hello there\n\n> adam: four five\n\n> don: six seven", pulled, FILLERS).restores).toEqual([{ sp: "Don", words: ["hello", "there"] }]);
    // a whole passage carried to a new place is a move: nothing to restore, and it keeps the pull's own lines
    const long = ["> Adam: a1 a2 a3 a4 a5 a6 a7", "", "> Don: b1 b2 b3 b4", "", "> Don: b5 b6 b7 b8", "", "> Adam: c1 c2 c3 c4 c5 c6 c7"].join("\n");
    const moved = draftAsPush("> don: b1 b2 b3 b4 b5 b6 b7 b8\n\n> adam: a1 a2 a3 a4 a5 a6 a7\n\n> adam: c1 c2 c3 c4 c5 c6 c7", long, FILLERS);
    expect(moved.restores).toEqual([]);
    expect(lines(moved.markdown)).toEqual(["> Don: b1 b2 b3 b4", "> Don: b5 b6 b7 b8", "> Adam: a1 a2 a3 a4 a5 a6 a7", "> Adam: c1 c2 c3 c4 c5 c6 c7"]);
  });
  it("names a draft speaker the composition has no words from", () => {
    expect(draftAsPush("> guest: hi", pulled, FILLERS).unknownSpeakers).toEqual(["guest"]);
  });
});

describe("runsOf: what one command did", () => {
  const row = (op: string, at: string): ActionEntry => ({ op, at, manual: true });
  it("neighbouring rows of one op within seconds are one run; another op or a gap starts a new one", () => {
    const runs = runsOf([row("silence", "2026-12-17T07:00:00.000Z"), row("silence", "2026-12-17T07:00:01.000Z"), row("redact-bleeds", "2026-12-17T07:00:02.000Z"), row("silence", "2026-12-17T07:00:03.000Z"), row("silence", "2026-12-17T08:00:00.000Z")]);
    expect(runs.map((r) => [r.op, r.rows.length])).toEqual([["silence", 2], ["redact-bleeds", 1], ["silence", 1], ["silence", 1]]);
  });
});
