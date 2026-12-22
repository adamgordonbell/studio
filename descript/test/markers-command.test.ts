/** `descript markers` (cli/markers.ts): the relabel report, and that a listing cannot save. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const h = vi.hoisted(() => ({ gate: vi.fn(), load: vi.fn(), login: vi.fn() }));
vi.mock("../cli/return-gate.js", () => ({ gateFlags: () => ({}), returnGateBeforeEdit: h.gate }));
vi.mock("../cli/shared.js", async (orig) => ({ ...(await orig<typeof import("../cli/shared.js")>()), resolveProjectId: h.login }));
vi.mock("../lib/store/project-store.js", () => ({ ProjectStore: function ProjectStore() { return { load: h.load }; } }));

import { relabelLines } from "../cli/markers.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { tierDoc } from "./ui-edit-slice.js";

it("relabelLines counts the labels that change, not the markers there are", () => {
  const markers = [{ text: "## Intro", compTime: 0 }, { text: "Old", compTime: 61 }];
  expect(relabelLines("P", markers, ["Intro", "New"])).toEqual(['\n"P" — relabelling 1 of 2 marker(s)\n', "    0:00  = Intro", "    1:01  → New", "          was  Old"]);
});

const argv = process.argv;
let printed: string[], exits: unknown[];
beforeEach(() => {
  [printed, exits] = [[], []];
  vi.resetModules();
  for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((c: unknown) => {
    exits.push(c);
    if (exits.length === 1) throw new Error("ended");
  }) as never);
  h.gate.mockReset();
  h.login.mockReset().mockResolvedValue({ jwt: "", projectId: "p" });
  const doc = tierDoc();
  const { timeline } = doc.compositions.find((c) => c.name === COMP)!;
  timeline.noAudioTrack = { components: [{ type: "markerComponent", id: "m1", text: "Old", tauAnchor: { tauId: timeline.superTau.taus[0].id, location: 0 } }] } as never;
  h.load.mockReset().mockResolvedValue({ project: resolveProject(doc), projectInfo: { name: "x" } });
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});
const markers = (...args: string[]) => {
  process.argv = ["node", fileURLToPath(new URL("../cli/markers.ts", import.meta.url)), "p", ...args];
  return import("../cli/markers.js");
};
const heads = (text: string) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "markers-")), "h.md");
  fs.writeFileSync(f, text);
  return f;
};

it("a listing does not run the return gate, which can save a reset", async () => {
  await markers();
  await vi.waitFor(() => expect(printed.join("\n")).toContain("1 marker(s)"), { timeout: 30_000 });
  expect(h.gate).not.toHaveBeenCalled();
}, 60_000);

it.each([
  ["--from with --set-from", () => ["--from", heads("## A\n"), "--set-from", heads("## B\n")], 2, "give one of them"],
  ["a heading too long", () => ["--from", heads(`## ${"x".repeat(60)}\n`)], 1, "1 heading(s) over 51 chars"],
])("%s is refused before the project is opened", async (_, args, code, says) => {
  await markers(...args());
  await vi.waitFor(() => expect(exits[0]).toBe(code), { timeout: 30_000 });
  expect(printed.join("\n")).toContain(says);
  expect(h.login).not.toHaveBeenCalled();
}, 60_000);
