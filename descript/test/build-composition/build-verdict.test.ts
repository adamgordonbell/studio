/** May a planned build be saved: the same answer for a dry run as for the save. */
import { describe, expect, it, vi } from "vitest";
import { printStats } from "../../cli/build-project.js";
import type { BuildCompositionStats } from "../../lib/types.js";
import { buildVerdict, type NameTaken } from "../../lib/build/build-verdict.js";
import type { Stage } from "../../lib/episode/stage.js";

const asStage = (stage: Stage): NameTaken => ({ clips: 9, replace: { kind: "if-rebuildable", stage } });
const FROZEN: Stage = { state: "frozen", builtAt: 1, rerun: [], blocking: [{ at: "2026-01-02T03:04:05Z", what: "`edit-comp`" }] };

const cases: [name: string, matched: number, taken: NameTaken | undefined, refused: RegExp | null, replaces?: object][] = [
  ["a new name", 5, undefined, null],
  ["a name in use", 5, { clips: 9, replace: { kind: "not-asked" } }, /already exists. Pass --replace/],
  ["a composition the draft can give back", 5, asStage({ state: "rebuildable", builtAt: 1, rerun: ["silence"] }), null, { clips: 9, rerun: ["silence"] }],
  ["a frozen one", 5, asStage(FROZEN), /is frozen: a rebuild would lose 1 edit[^]*2026-01-02 03:04 {2}`edit-comp`[^]*--discard-comp-edits/],
  ["one the log does not know", 5, asStage({ state: "unknown", reason: "no build of it" }), /no build of it, so nothing says a rebuild is safe/],
  ["any, when told to discard its edits", 5, { clips: 9, replace: { kind: "whatever-it-holds" } }, null, { clips: 9, rerun: [] }],
];
describe.each([true, false])("dry run: %s", (dryRun) => {
  it.each(cases)("%s", (_, matched, taken, refused, replaces) => {
    const v = buildVerdict({ name: "draft2", matched, taken, dryRun });
    if (refused) expect(v).toEqual({ kind: "refused", why: expect.stringMatching(refused) as string });
    else expect(v).toEqual({ kind: dryRun ? "dry-run" : "save", ...(replaces && { replaces }) });
  });
  it("nothing placed", () => expect(buildVerdict({ name: "draft2", matched: 0, taken: asStage(FROZEN), dryRun })).toEqual({ kind: "nothing-placed" }));
});

it("counts narration among the lines when it says how many got no audio", () => {
  const said: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
  printStats({
    totalQuotes: 10, matched: 10, narrationCount: 40, narrationMatched: 10, narrationMissed: 30, headingCount: 0, lowConfidence: 0, textOnlyTaus: 30,
    overlapReconcile: { droppedNested: 0, trimmedPartial: 0, flaggedSameSpeaker: 0, flaggedPassages: 0 },
  } as unknown as BuildCompositionStats);
  spy.mockRestore();
  expect(said.join("\n")).toContain("30/50 lines (60.0%)");
});
