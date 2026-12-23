/** The sequence a command is given by part of its name. */
import { expect, it } from "vitest";
import { sequenceWithTracks } from "../lib/doc-helpers.js";
import type { ResolvedProject } from "../lib/types.js";

const project = (...names: string[]) => ({ sequences: names.map((name) => ({ mediaRef: { name }, tracks: [{}] })) }) as unknown as ResolvedProject;

it("takes the whole name or a part only one has; a part two have is an error, not the first of them", () => {
  const p = project("Interview part 1", "Interview part 2", "Interview");
  expect(sequenceWithTracks(p, "interview").mediaRef.name).toBe("Interview");
  expect(sequenceWithTracks(p, "part 2").mediaRef.name).toBe("Interview part 2");
  expect(() => sequenceWithTracks(p, "part")).toThrow('"part" is part of 2 sequence names: "Interview part 1", "Interview part 2"');
  expect(() => sequenceWithTracks(p, "outro")).toThrow('no sequence with tracks matching "outro"');
});
