/**
 * editor-commands.ts — the commands that edit through the open editor (`problems`, `cut`, `revert --open`),
 * run in this process against the editor's real server on a small project.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, vi } from "vitest";
import { fstApp, type TestApp } from "./fst-app.js";
import { COMP } from "./fst-e2e-helpers.js";
import { tierDoc } from "./ui-edit-slice.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";
import { ourCommands } from "./our-files.js";
import type { Receipt } from "../lib/receipt.js";

/** What a command did. */
export interface Ran { code: number; out: string[]; err: string[]; stdout: string[] }
/** What --json left on stdout: the receipt and nothing else. (The server, in this process, logs through
 *  console, which `run` reads apart.) */
export function receiptIn({ stdout }: Ran): Receipt {
  expect(stdout).toHaveLength(1);
  return JSON.parse(stdout[0]) as Receipt;
}
/** Call once at the top of a test file. */
export async function editorCommands() {
  const app: TestApp = await fstApp(writeGeneratedFixture("slice", tierDoc()), COMP);
  /** `lint`: it answers with an error; `beforeEdit`: called before each write a command posts */
  const down: { lint: boolean; beforeEdit?: () => Promise<void> } = { lint: false };
  const server = http.createServer((req, res) => {
    const { beforeEdit } = down;
    if (beforeEdit && req.url?.startsWith("/edit/")) return void beforeEdit().then(() => app.app.handle(req, res));
    if (!down.lint || !req.url?.startsWith("/lint")) return void app.app.handle(req, res);
    res.statusCode = 500;
    res.end("no audio");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  process.env.FST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // the commands remember the rows they listed under ~/.cache
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-"));
  vi.stubEnv("HOME", home);
  const COMMANDS = ourCommands("cli/fst-ops.ts", "cli/problems.ts", "cli/revert.ts", "cli/open.ts");
  const { exitOf: codeOf } = await import("../cli/exit.js");
  const { compClips, forgetClips, onProject } = await import("../cli/fst-client.js");
  beforeEach(() => app.reset(), 60_000);
  afterAll(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
    server.close();
    app.close();
  });

  /** Run a command in this process: what it printed on each stream, and its exit code. */
  async function run(name: "fst-ops" | "problems" | "revert" | "open", args: string[]): Promise<Ran> {
    const out: string[] = [], err: string[] = [], stdout: string[] = [];
    const { argv, exitCode } = process;
    const spies = [
      vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" "))),
      vi.spyOn(process.stdout, "write").mockImplementation((s) => (stdout.push(String(s)), true)),
      vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" "))),
    ];
    process.argv = ["node", "", ...args];
    process.exitCode = undefined;
    try {
      const { main } = (await COMMANDS.load(name)) as { main: () => Promise<void> };
      const code = await main().then(() => Number(process.exitCode ?? 0), (e: Error) => (err.push(e.message), codeOf(e)));
      return { code, out, err, stdout };
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
      for (const s of spies) s.mockRestore();
    }
  }
  /** Each clip of the composition: where it plays, what of, and its words. */
  const clips = async () => {
    await onProject("mute", { project: app.backend.projectId, comp: COMP }, { comp: true });
    forgetClips();
    return (await compClips(COMP)).clips;
  };
  /** the flags every edit needs: the project the editor has, and the composition */
  const ON = ["--project", app.backend.projectId, "--comp", COMP] as const;
  return { app, run, clips, down, ON };
}
