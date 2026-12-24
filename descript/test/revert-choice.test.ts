/** What `descript revert` lists and chooses (lib/fst/runs.ts), and that it chooses before the return gate. */
import { afterEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";

const h = vi.hoisted(() => ({ log: [] as unknown[], gate: vi.fn(), undo: vi.fn() }));
vi.mock("../lib/fst/resolved.js", async (orig) => ({ ...(await orig<typeof import("../lib/fst/resolved.js")>()), readResolved: () => [...h.log] }));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: h.gate }));
vi.mock("../cli/open-episode.js", () => ({ openEpisodeIfNamed: () => null, dataTomlOfProject: () => null }));
vi.mock("../cli/shared.js", async (orig) => ({ ...(await orig<typeof import("../cli/shared.js")>()), resolveProjectId: async () => ({ jwt: "", projectId: "p" }) }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return { load: async () => ({ project: EMPTY, projectInfo: { name: "x" } }), commitLog: async () => ({}), discard: () => {} }; } }));
vi.mock("../lib/fst/undo-rows.js", () => ({ undoRows: h.undo }));
vi.mock("../lib/fst/revert-since.js", async (orig) => ({ ...(await orig<typeof import("../lib/fst/revert-since.js")>()), revertGuards: () => ({ run: () => ({ rewrites: [] }), row: () => null }) }));
const EMPTY = { compositions: [], sequences: [], tracks: [], doc: { compositions: [] } };

import { rowLines, runLines, runsOf, unitsToUndo } from "../lib/fst/runs.js";
import type { ActionEntry } from "../lib/fst/resolved.js";

const entry = (id: string, op: string, minute: number, run?: string) =>
  ({ id, op, at: `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`, ...(run ? { runStamp: { id: run } } : {}) }) as unknown as ActionEntry;
const LOG = [entry("aa1", "silence", 1, "r1"), entry("aa2", "silence", 1, "r1"), entry("bb1", "redact", 2, "r2"), entry("cc1", "silence", 3, "r3")];
const live = new Set(["aa1", "bb1", "cc1"]);
const chosen = (c: Parameters<typeof unitsToUndo>[2]) => {
  const r = unitsToUndo(LOG, live, c);
  return "units" in r ? r.units.map((u) => [u.label, u.rows.map((e) => e.id)]) : r;
};

it.each<[string, Parameters<typeof unitsToUndo>[2], unknown]>([
  ["a run, numbered newest first, with its undone rows", { run: "3" }, [["run r1 (2026-12-01 10:01)", ["aa1", "aa2"]]]],
  ["a type: every run still in effect, newest first", { op: "silence" }, [["run r3 (2026-12-01 10:03)", ["cc1"]], ["run r1 (2026-12-01 10:01)", ["aa1", "aa2"]]]],
  ["one row by the start of its id", { row: "bb" }, [["row bb1", ["bb1"]]]],
  ["an id that means two rows", { row: "aa" }, { error: '"aa" matches 2 rows: give more of the id' }],
  ["an id that means none", { row: "zz" }, { error: "No row with id zz" }],
  ["a run by its id, or several, newest first", { run: "r1,r3" }, [["run r3 (2026-12-01 10:03)", ["cc1"]], ["run r1 (2026-12-01 10:01)", ["aa1", "aa2"]]]],
  ["an id that means no run", { run: "zz" }, { error: "No run zz: `descript revert <project>` lists them" }],
  ["the start of several runs' ids", { run: "r" }, { error: '"r" is the start of 3 runs\' ids: give more of it' }],
  ["back to a run: it and what came after, without what is undone already", { since: "r1" }, [["run r3 (2026-12-01 10:03)", ["cc1"]], ["run r2 (2026-12-01 10:02)", ["bb1"]], ["run r1 (2026-12-01 10:01)", ["aa1"]]]],
  ["a run past the last", { run: "9" }, { error: "No run 9: the log has 3" }],
  ["a type with nothing left", { op: "merge" }, { nothing: 'Nothing of type "merge" is still applied (types in the log: silence, redact).' }],
])("unitsToUndo: %s", (_, choice, want) => expect(chosen(choice)).toEqual(want));

it("two writers' rows between each other in the log are two runs, not three", () => {
  const log = [entry("a1", "cut", 1, "r1"), entry("b1", "cut", 1, "r2"), entry("a2", "cut", 2, "r1")];
  expect(runsOf(log).map((r) => [r.id, r.rows.length])).toEqual([["r1", 2], ["r2", 1]]);
  expect(unitsToUndo(log, new Set(["a1", "a2", "b1"]), { run: "r1" })).toMatchObject({ units: [{ rows: [{ id: "a1" }, { id: "a2" }] }] });
});

it("lists runs and rows with what is undone", () => {
  const runs = runsOf(LOG).reverse();
  expect(runLines(runs, live)).toEqual([
    "run   1  r3        2026-12-01 10:03  silence                   1 row(s)  sequence",
    "run   2  r2        2026-12-01 10:02  redact                    1 row(s)  sequence",
    "run   3  r1        2026-12-01 10:01  silence                   2 row(s)  sequence  (1 undone)",
  ]);
  expect(runLines(runs, new Set())[0]).toMatch(/\(undone\)$/);
  expect(rowLines(LOG.slice(0, 2), live)).toEqual(["aa1         2026-12-01 10:01  silence                sequence", "aa2         2026-12-01 10:01  silence                sequence  (undone)"]);
});

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});
async function revert(...args: string[]): Promise<string[]> {
  const printed: string[] = [];
  vi.resetModules();
  for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  const ended = new Promise<void>((done) => vi.spyOn(process, "exit").mockImplementation((() => done()) as never));
  process.argv = ["node", fileURLToPath(new URL("../cli/revert.ts", import.meta.url)), "p", ...args];
  await import("../cli/revert.js");
  await Promise.race([ended, vi.waitFor(() => expect(printed.length).toBeGreaterThan(0), { timeout: 20_000 })]);
  return printed;
}

it.each([[[]], [["--rows"]], [["--run", "1", "--rows", "--apply"]]])("listing (%j) is read-only: no gate, which can save a reset", async (args) => {
  h.log = LOG;
  h.gate.mockReset();
  expect((await revert(...args)).join("\n")).toContain("silence");
  expect(h.gate).not.toHaveBeenCalled();
}, 60_000);

it("--run N is the run that was listed, though the gate then records a reset of its own", async () => {
  h.log = [entry("old", "silence", 1, "r1")];
  // the reset's row lands in the log while the gate runs
  h.gate.mockReset().mockImplementation(async () => {
    h.log.push(entry("reset", "reset-sequence-words", 9, "r9"));
    return { reset: false };
  });
  h.undo.mockReset().mockReturnValue({ project: EMPTY, done: [], refused: [] });
  await revert("--run", "1");
  await vi.waitFor(() => expect(h.undo).toHaveBeenCalled(), { timeout: 20_000 });
  const [, rows, { log }] = h.undo.mock.calls[0];
  expect(rows.map((e: ActionEntry) => e.id)).toEqual(["old"]);
  expect(log).toHaveLength(2); // and the undo reads the log with the reset in it
}, 60_000);
