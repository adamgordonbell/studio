/** Which sequence a command that writes words takes (cli/shared.ts). */
import { afterEach, expect, it, vi } from "vitest";
import { chooseSequence, sequenceOrExit, transcriptSequence } from "../cli/shared.js";
import type { ResolvedSequence } from "../lib/types.js";

const seq = (name: string, tracks: number) => ({ name, tracks: Array(tracks).fill(0) });
const all = [seq("Interview", 2), seq("Interview raw", 2), seq("Solo", 1)];
const pick = (seqs: ReturnType<typeof seq>[], name?: string) => {
  const r = chooseSequence(seqs, (s) => s.name, name);
  return "sequence" in r ? r.sequence.name : r.error;
};

it.each<[string, ReturnType<typeof seq>[], string | undefined, string]>([
  ["by its exact name, though another contains it", all, "Interview", "Interview"],
  ["in another case", all, "SOLO", "Solo"],
  ["by a part only it has", all, "raw", "Interview raw"],
  ["the only one with several tracks", [all[0], all[2]], undefined, "Interview"],
  ["the only one there is", [all[2]], undefined, "Solo"],
  ["several, none named", all, undefined, "--sequence is required: the project has 2 sequences:\n  Interview\n  Interview raw"],
  ["a part two have", all, "inter", 'sequence "inter" is ambiguous: 2 match. Sequences:\n  Interview\n  Interview raw\n  Solo'],
  ["no such name", all, "x", 'sequence "x" not found. Sequences:\n  Interview\n  Interview raw\n  Solo'],
  ["two of one name", [all[0], all[0]], "Interview", 'sequence "Interview" is ambiguous: 2 match. Sequences:\n  Interview\n  Interview'],
  ["none at all", [], undefined, "the project has no sequence"],
])("%s", (_, seqs, name, want) => expect(pick(seqs, name)).toBe(want));

it.each<[string, [name: string, tracks: number][], string | undefined, object]>([
  ["the first with several tracks", [["Solo", 1], ["Interview", 2], ["Other", 2]], undefined, { label: "Interview" }],
  ["the first, when each has one track", [["Solo", 1], ["Two", 1]], undefined, { label: "Solo" }],
  ["the one named", [["Solo", 1], ["Interview", 2]], "Solo", { label: "Solo" }],
  ["a name none has", [["Solo", 1]], "solo", { error: '--sequence: no sequence "solo" (have: "Solo")' }],
  ["none at all", [], undefined, { error: "--transcript: the project has no sequence" }],
])("lint --transcript records it for %s", (_, seqs, name, want) => {
  const sequences = seqs.map(([n, tracks]) => ({ mediaRef: { name: n }, tracks: Array(tracks).fill(0) }) as unknown as ResolvedSequence);
  expect(transcriptSequence(sequences, name)).toEqual(want);
});

afterEach(() => void vi.restoreAllMocks());
it("sequenceOrExit names the one it took, and exits 2 with the list when it cannot tell", () => {
  const real = (name: string) => ({ mediaRef: { name }, tracks: [1, 2] }) as unknown as ResolvedSequence;
  const said: string[] = [];
  for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation((x) => void said.push(x));
  vi.spyOn(process, "exit").mockImplementation(((c: number) => { throw new Error(`exit ${c}`); }) as never);
  expect(sequenceOrExit([real("A")], undefined).mediaRef.name).toBe("A");
  expect(said).toEqual(['Sequence: "A"']);
  expect(() => sequenceOrExit([real("A"), real("B")], undefined)).toThrow("exit 2");
  expect(said[1]).toContain("\n  A\n  B");
});
