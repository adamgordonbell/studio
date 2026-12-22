import { describe, it, expect } from "vitest";
import { textClips } from "../lib/overdub.js";
import type { Tau } from "../lib/types.js";

describe("textClips", () => {
  it("parts the narration from the clips with a [label], and leaves none out", () => {
    const text = (s: string) => ({ id: s, text: { string: s, attributes: [] } }) as Tau;
    const clips = [text("So he kept the server.\n"), text("[Pat] I was never recorded\n"), text("[Laughs] And then it broke.\n"), text(" \n")];
    const { narration, labelled } = textClips(clips);
    expect(narration.map((t) => t.text.string)).toEqual(["So he kept the server.\n"]);
    // nothing in the document tells a speaker's name from a cue: both are for a person to look at
    expect(labelled.map((t) => t.text.string)).toEqual(["[Pat] I was never recorded\n", "[Laughs] And then it broke.\n"]);
  });
});
