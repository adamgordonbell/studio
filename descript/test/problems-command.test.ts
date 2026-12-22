/**
 * problems-command.test.ts — `descript problems` and the edit commands from the shell: what they
 * refuse to read, and the exit code when nothing was done. Run for real against a stand-in server.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { opFromArgs } from "../cli/fst-ops.js";
import { flagOptions, muteFlag, spreadFlag } from "../lib/problem-loop.js";
import { ourCommands } from "./our-files.js";

const COMMANDS = ourCommands("cli/problems.ts");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "fst-problems-"));
let server: http.Server | undefined;
afterEach(() => server?.close());

const silence = (srcStart: number) => ({ rule: "tau-silence", message: "pause", speaker: "adam", compTime: srcStart, srcStart, srcEnd: srcStart + 1, savedS: 0.5, spanClock: "seq", tauId: "t" });
/** Two pauses, and a server that says `mine` of the command's own writes; the last write it had was someone else's, refused. */
async function problems(args: string[], mine: object | null = { ok: true, op: "trim-silence" }): Promise<{ sent: string[]; code: number; out: string }> {
  const sent: string[] = [];
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    const route = url.pathname;
    const last = url.searchParams.get("write") === "w1" ? mine : { ok: false, op: "trim-silence", error: "theirs" };
    if (req.method === "POST") sent.push(route);
    const reply = { "/lint": { comp: "c", issues: [silence(1), silence(5)] }, "/doc": { doc: { compositions: [{ name: "c" }] } }, "/edit-state": { last, saveFailures: 0 } }[route] ?? { projectId: "p1", ticket: "w1" };
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>((ok) => server!.listen(0, "127.0.0.1", ok));
  const env = { ...process.env, HOME: home, FST_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const { code, stdout, stderr } = await COMMANDS.start("problems", args, env);
  return { sent, code, out: stdout + stderr };
}
const ids = (out: string): string[] => [...out.matchAll(/\b[0-9a-f]{5}\b/g)].map((m) => m[0]);

describe("descript problems", () => {
  it("an unknown --rule or --tier is an error that lists them, not an empty list", async () => {
    expect(await problems(["list", "--tier", "urgent"])).toMatchObject({ code: 2, out: expect.stringMatching(/--tier is one of fix, check, info/) as string });
    expect(await problems(["list", "--rule", "fillers"])).toMatchObject({ code: 2, out: expect.stringMatching(/no rule "fillers".*filler, silence/) as string });
  }, 60_000);

  it("several rows: 1 when none was done, 0 when one was; another client's refusal is not theirs; a server that has forgotten says so", async () => {
    const [a, b] = ids((await problems(["list"])).out);
    expect([a, b].every(Boolean)).toBe(true);
    const trim = ["resolve", a, b, "--trim", "--comp", "c"];
    expect(await problems(trim, { ok: false, op: "trim-silence", error: "head moved" })).toMatchObject({ code: 1, sent: ["/edit/trim-silence", "/edit/trim-silence"], out: expect.stringMatching(/NOT done: trim-silence refused: head moved/) as string });
    expect((await problems(trim)).code).toBe(0);
    expect(await problems(trim, null)).toMatchObject({ code: 0, out: expect.stringMatching(/no longer says how it went/) as string });
    expect((await problems(["resolve", "zzzzz", "yyyyy", "--trim", "--comp", "c"])).code).toBe(1);
  }, 120_000);
});

describe("flags", () => {
  it("a span that is not a number is refused, not sent as one", () => {
    expect(() => opFromArgs("mute", { at: "12", span: "abc", speaker: "adam" })).toThrow('--span is a number of seconds, not "abc"');
    expect(() => opFromArgs("spread", { at: "12", first: "adam", span: "" })).toThrow(/--span/);
    expect(opFromArgs("spread", { at: "12", first: "adam", span: "1.5" }).args.span).toBe(1.5);
  });
  it("a speaker's name with a space survives the suggestion `fix` applies", () => {
    expect(spreadFlag("Host narration")).toBe('--spread "Host narration-first"');
    expect([flagOptions(spreadFlag("Host narration")), flagOptions(muteFlag("Host narration")), flagOptions(muteFlag("adam")), flagOptions("--move-edge")])
      .toEqual([{ spread: "Host narration-first" }, { mute: "Host narration" }, { mute: "adam" }, { "move-edge": "" }]);
  });
});
