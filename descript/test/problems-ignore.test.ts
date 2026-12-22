/**
 * problems-ignore.test.ts — `descript problems resolve <id> --ignore` sends the row's word run
 * (cli/problems.ts), as the panel's Ignore button does. The run is what keeps a filler's ignore
 * matching once a rescore moves where its cut starts (lib/fst/finding-id.ts).
 *
 * And which composition a write goes to when none is named: the project's only one, never the one
 * the server happens to have open.
 *
 * The command runs for real against a stand-in for the FST server.
 */
import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sameFinding, type FindingProbe } from "../lib/fst/finding-id.js";

const ROOT = path.join(__dirname, "..");
const run = promisify(execFile);
/** A filler whose cut starts 0.12 s into its word run (a rescore moved it there). */
const filler = { rule: "tau-filler", message: "0:12 adam: um", speaker: "adam", text: "um", compTime: 12, srcStart: 12.42, srcEnd: 12.9, spanClock: "track", runStart: 12.3, runEnd: 12.6 };

const home = fs.mkdtempSync(path.join(os.tmpdir(), "fst-problems-"));
let server: http.Server | undefined;
afterEach(() => {
  server?.close();
  fs.rmSync(home, { recursive: true, force: true });
});

/** Run a command against a stand-in server; the POSTs it sent. */
async function against(cli: string, args: string[], comps: string[]): Promise<{ sent: string[]; code: number; stderr: string }> {
  const sent: string[] = [];
  server = http.createServer((req, res) => {
    const route = (req.url ?? "").split("?")[0];
    if (req.method === "POST") sent.push(route);
    const reply = { "/lint": { comp: comps[0], issues: [filler] }, "/doc": { doc: { compositions: comps.map((name) => ({ name })) } }, "/ignore": { ok: true, ignored: 1 } }[route] ?? { projectId: "p1" };
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>((ok) => server!.listen(0, "127.0.0.1", ok));
  const env = { ...process.env, HOME: home, FST_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  return run(path.join(ROOT, "node_modules/.bin/tsx"), [path.join(ROOT, "cli", cli), ...args], { env, cwd: ROOT }).then(
    ({ stderr }) => ({ sent, code: 0, stderr }),
    (e: { code: number; stderr: string }) => ({ sent, code: e.code, stderr: e.stderr }),
  );
}

describe("a write with no composition named", () => {
  it.each([
    ["problems.ts", ["resolve", "next", "--ignore"]],
    ["problems.ts", ["fix"]],
    ["fst-ops.ts", ["mute", "--at", "12", "--span", "1", "--speaker", "adam"]],
    ["fst-ops.ts", ["spread", "--at", "12", "--first", "adam"]],
  ])("%s %j: with several, sends nothing and lists them", async (cli, args) => {
    const r = await against(cli, args, ["draft6", "draft7"]);
    expect(r).toMatchObject({ code: 2, sent: [] });
    expect(r.stderr).toMatch(/--comp is required: .*has 2 compositions:\n {2}draft6\n {2}draft7/);
  }, 60_000);
  it("with one, takes it", async () => {
    expect(await against("problems.ts", ["resolve", "next", "--ignore"], ["draft6"])).toMatchObject({ code: 0, sent: ["/ignore"] });
  }, 60_000);
});

describe("problems resolve --ignore", () => {
  it("records the row's word run", async () => {
    let sent: FindingProbe | undefined;
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const route = (req.url ?? "").split("?")[0];
        if (route === "/ignore") sent = JSON.parse(body) as typeof sent;
        const reply = route === "/lint" ? { comp: "c", issues: [filler] } : route === "/ignore" ? { ok: true, ignored: 1 } : { projectId: "p1" };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((ok) => server!.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    // HOME: the command remembers the rows it saw under ~/.cache
    const env = { ...process.env, HOME: home, FST_URL: `http://127.0.0.1:${port}` };
    await run(path.join(ROOT, "node_modules/.bin/tsx"), [path.join(ROOT, "cli/problems.ts"), "resolve", "next", "--ignore", "--comp", "c"], { env, cwd: ROOT });

    expect(sent).toBeDefined();
    // the same filler once another rescore has moved the cut back
    expect(sameFinding(sent!, { rule: "tau-filler", speaker: "adam", s0: 12.3, s1: 13.1, run: [12.3, 12.6] })).toBe(true);
  }, 60_000);
});
