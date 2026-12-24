/** `descript sync`: its verdict, and that a dry run says how much differs and exits as the patch would. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const h = vi.hoisted(() => ({ episode: {} as object, sequence: "", legal: vi.fn() }));
vi.mock("../cli/open-episode.js", () => ({ openEpisode: () => h.episode }));
vi.mock("../cli/shared.js", () => ({ resolveProjectId: async () => ({ jwt: "", projectId: "p" }) }));
vi.mock("../lib/transport/fetch.js", () => ({ createBackup: async () => ({ doc: {}, project: { name: "x" } }) }));
vi.mock("../lib/episode/sequence-markdown.js", () => ({ sourceMarkdown: () => h.sequence }));
vi.mock("../lib/episode/legal-cut.js", () => ({ legalCut: h.legal }));

import { oneSource } from "../lib/episode/sources.js";
import { readRecord, writeRecord } from "../lib/episode/step-record.js";
import { syncVerdict } from "../cli/sync-episode.js";

const broken = [{ draft: "d.md", line: "ILLEGAL" }];
it.each([
  ["clean patch", { left: 0, broken: [] }, {}, { write: true, exit: 0 }],
  ["clean patch, dry run", { left: 0, broken: [] }, { dryRun: true }, { write: false, exit: 0 }],
  ["breaks a draft", { left: 0, broken }, {}, { write: false, exit: 1 }],
  ["breaks a draft, dry run", { left: 0, broken }, { dryRun: true }, { write: false, exit: 1 }],
  ["breaks a draft, --force", { left: 0, broken }, { force: true }, { write: true, exit: 1 }],
  ["leaves differences", { left: 2, broken: [] }, {}, { write: false, exit: 1 }],
])("syncVerdict: %s", (_, patch, opts, want) => {
  const v = syncVerdict({ differences: 3, ...patch }, { dryRun: false, force: false, ...opts });
  expect(v).toMatchObject(want);
  expect(v.refusals.length > 0).toBe(want.exit === 1 && !("force" in opts));
});

const argv = process.argv;
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-test-"));
  fs.writeFileSync(path.join(dir, "t.md"), "> adam: one two three four five.\n");
  fs.writeFileSync(path.join(dir, "d.md"), "> adam: two three four\n");
  h.episode = { episodeDir: dir, dataToml: "data.toml", projectId: "p", sources: oneSource(path.join(dir, "t.md")), compositions: [{ name: "c", draft: path.join(dir, "d.md"), transcript: path.join(dir, "t.md") }] };
  h.sequence = "> adam: one two seven four five.\n";
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

it.each([[true, 0, "1 difference(s) between the files and the sequence, which the patch takes in."], [false, 1, "the patch would be refused."]])(
  "--dry-run with a difference, patched draft a clean cut: %s → exit %i",
  async (ok, code, says) => {
    h.legal.mockReset().mockReturnValueOnce({ ok: true, line: "ok" }).mockReturnValue({ ok, line: "ILLEGAL" });
    vi.resetModules();
    const printed: string[] = [];
    for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
    const exits: unknown[] = [];
    vi.spyOn(process, "exit").mockImplementation(((c: unknown) => {
      exits.push(c);
      if (exits.length === 1) throw new Error("ended"); // main's own catch then exits again
    }) as never);
    process.argv = ["node", fileURLToPath(new URL("../cli/sync-episode.ts", import.meta.url)), "--dry-run"];
    await import("../cli/sync-episode.js");
    await vi.waitFor(() => expect(exits.length).toBeGreaterThan(0), { timeout: 20_000 });
    expect(exits[0]).toBe(code);
    expect(printed.join("\n")).toContain(says);
    expect(fs.readFileSync(path.join(dir, "t.md"), "utf8")).toContain("three"); // nothing written
  }, 60_000);

it("the record of the last time in step takes the sequence's words as the draft does", async () => {
  h.legal.mockReset().mockReturnValue({ ok: true, line: "ok" });
  const at = { episodeDir: dir, projectId: "p" };
  writeRecord(at, "c", "> adam: one two three four five.\n"); // the draft was trimmed since
  vi.resetModules();
  for (const m of ["log", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const exits: unknown[] = [];
  vi.spyOn(process, "exit").mockImplementation(((c: unknown) => void exits.push(c)) as never);
  process.argv = ["node", fileURLToPath(new URL("../cli/sync-episode.ts", import.meta.url))];
  await import("../cli/sync-episode.js");
  await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 20_000 });
  expect(fs.readFileSync(path.join(dir, "d.md"), "utf8")).toBe("> adam: two seven four\n");
  expect(readRecord(at, "c")).toBe("> adam: one two seven four five.\n");
}, 60_000);
