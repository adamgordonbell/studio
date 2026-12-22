/** A project is named the same way in every command (an id, a URL, the start of an id, a name), and `delete` says when it failed. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";

const ID = "aaaaaaaa-0000-4000-8000-000000000001";
const asked = vi.hoisted(() => [] as string[]);
const gone = vi.hoisted(() => new Set<string>());
vi.mock("../lib/transport/transport.js", async (orig) => ({
  ...(await orig<typeof import("../lib/transport/transport.js")>()),
  getDescriptJWT: () => "jwt",
  ensureFreshJwt: () => "jwt",
  jwtTimeRemaining: () => 60,
  api: async (method: string, path: string) => {
    asked.push(`${method} ${path}`);
    if (method === "DELETE" && !gone.has(path)) return {};
    throw new Error("404");
  },
}));
vi.mock("../lib/transport/projects.js", async (orig) => ({
  ...(await orig<typeof import("../lib/transport/projects.js")>()),
  listProjects: async () => [{ id: "aaaaaaaa-0000-4000-8000-000000000001", name: "Pocket universe" }],
}));
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });

const argv = process.argv;
let stdout: string[];
let exits: unknown[];
let runs = 0;
beforeEach(() => {
  stdout = [];
  exits = [];
  asked.length = 0;
  gone.clear();
  vi.spyOn(console, "log").mockImplementation((...a) => void stdout.push(a.join(" ")));
  for (const m of ["warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => void exits.push(code)) as never);
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});
async function run(file: string, args: string[], done: () => boolean) {
  const path = fileURLToPath(new URL(`../cli/${file}`, import.meta.url));
  process.argv = ["node", path, ...args];
  await import(`${path}?run=${++runs}`); // a fresh copy of the command's own file; what it imports stays loaded
  await vi.waitFor(() => expect(done()).toBe(true), { timeout: 20_000 });
}

const COMMANDS: [string, string, string[]][] = [
  ["info", "info-project.ts", []],
  ["dump", "dump.ts", []],
  ["backup", "create-backup.ts", []],
  ["history", "project-history.ts", []],
  ["rename-voices", "rename-voices.ts", ["a:b"]],
];
for (const [what, typed] of [["a name", "pocket uni"], ["a URL", `https://web.descript.com/${ID}/abc12`], ["the start of an id", "aaaaaaaa"]])
  it.each(COMMANDS)(`%s takes ${what}`, async (_, file, rest) => {
    await run(file, [typed, ...rest], () => exits.length > 0);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((a) => !a.includes(`/projects/${ID}`))).toEqual([]);
  }, 30_000);

it.each(["dump.ts", "project-history.ts", "info-project.ts"])("%s keeps its progress off stdout, which is its document", async (file) => {
  await run(file, ["pocket uni"], () => exits.length > 0);
  expect(stdout.filter((l) => /Authenticating|JWT|Project "/.test(l))).toEqual([]);
}, 30_000);

it("delete: one that fails is exit 1, and the rest are still deleted", async () => {
  gone.add("/projects/one");
  await run("delete-project.ts", ["one", "two"], () => asked.length === 2 && (process.exitCode !== undefined || stdout.length > 0));
  expect(asked).toEqual(["DELETE /projects/one", "DELETE /projects/two"]);
  expect(process.exitCode).toBe(1);
}, 30_000);
it("delete: all done is exit 0", async () => {
  await run("delete-project.ts", ["one", "two"], () => stdout.length === 2);
  expect(process.exitCode ?? 0).toBe(0);
}, 30_000);
