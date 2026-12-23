/**
 * fst-stand-in.ts — run an editor command (`descript problems`, `mute`, …) in this process against
 * a stand-in for the FST server: what it posted, what it printed, and its exit code. A process of its
 * own takes a second a run, so that is kept for one test per command: that an error it throws is
 * exit 2 (`COMMANDS.start`).
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, vi } from "vitest";

/** By route; `/edit-state?write=<ticket>` for what became of one write. */
type Replies = Record<string, object>;
export interface Ran { sent: { route: string; body: unknown }[]; code: number; out: string }

/** What the server says of itself in every answer to these, whatever else a test has it say. */
const ALWAYS: Replies = { "/edit-state": { head: { projectId: "p1", seq: 0, hash: "0".repeat(40) } }, "/doc": { projectId: "p1" } };

/** Call once at the top of a test file. */
export function standIn(commands: { load(name: string): Promise<unknown> }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fst-stand-in-"));
  let replies: Replies = {};
  let sent: Ran["sent"] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const { pathname: route, searchParams } = new URL(req.url ?? "", "http://stand-in");
      const write = searchParams.get("write");
      if (req.method === "POST") sent.push({ route, body: body ? JSON.parse(body) as unknown : null });
      res.setHeader("content-type", "application/json");
      const said = (write ? replies[`${route}?write=${write}`] : undefined) ?? replies[route];
      res.end(JSON.stringify(said || ALWAYS[route] ? { ...ALWAYS[route], ...said } : { projectId: "p1" }));
    });
  });
  const env = { FST_URL: "", HOME: home };
  beforeAll(async () => {
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    env.FST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv("FST_URL", env.FST_URL);
    vi.resetModules(); // the client reads the address once, as it loads
    vi.stubEnv("HOME", home); // the command remembers the rows it saw under ~/.cache
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  return {
    /** For a program of its own. */
    env: () => ({ ...process.env, ...env }),
    answer: (r: Replies) => void (replies = r),
    async run(name: string, args: string[], r: Replies = replies): Promise<Ran> {
      const { BASE } = await import("../cli/fst-client.js");
      const { exitOf } = await import("../cli/exit.js");
      if (!env.FST_URL || BASE !== env.FST_URL) throw new Error(`the command would write to ${BASE}, not to the stand-in`);
      replies = r;
      sent = [];
      const printed: string[] = [];
      const { argv, exitCode } = process;
      const spies = [
        ...(["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")))),
        vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw Object.assign(new Error("ended"), { code }); }) as never),
      ];
      process.argv = ["node", "", ...args];
      process.exitCode = undefined;
      try {
        const { main } = (await commands.load(name)) as { main: () => Promise<void> };
        const code = await main().then(() => Number(process.exitCode ?? 0), (e: Error & { code?: number }) => {
          if (e.message !== "ended") printed.push(e.message);
          return e.message === "ended" ? e.code! : exitOf(e);
        });
        return { sent, code, out: printed.join("\n") };
      } finally {
        process.argv = argv;
        process.exitCode = exitCode;
        for (const s of spies) s.mockRestore();
      }
    },
  };
}
