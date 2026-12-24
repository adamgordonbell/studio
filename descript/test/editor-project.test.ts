/**
 * The project a command names, held against the one the editor has loaded (cli/fst/session.ts `elsewhere`,
 * cli/fst-client.ts `onProject`): over the editor's own routes, and through the commands.
 */
import { editorCommands } from "./editor-commands.js";
import { describe, expect, it } from "vitest";
import { COMP } from "./fst-e2e-helpers.js";
import { readResolved } from "../lib/fst/resolved.js";
import type { StatusResponse } from "../lib/fst/routes.js";

const { app, run, ON } = await editorCommands();
const [, FIRST] = ON;
const SECOND = "a-second-project";
const CUT = { kind: "comp", comp: COMP, t0: 1, t1: 1.5 };
const load = (id: string) => app.post(`/load?project=${id}`);
const settled = async (ticket = "") => (await (await app.get(`/edit-state?settled=1&write=${ticket}`)).json()) as { last: { ok: boolean; error?: string } | null };
/** What a write would change: the loaded document, and the History of both projects. */
const state = async () => {
  await settled();
  const status = (await (await app.get("/status")).json()) as StatusResponse;
  return { on: status.projectId, hash: app.app.pipeline.session.hash(), history: [FIRST, SECOND].map((p) => readResolved(p)) };
};

describe("the server", () => {
  const cut = (projectId?: string) => app.post("/edit/delete-range", { data: { ...CUT, projectId } });

  it("refuses a write that names another project, and changes nothing; the right id works", async () => {
    const was = await state();
    const no = await cut(SECOND);
    expect(no.status()).toBe(421);
    expect(await no.json()).toMatchObject({ otherProject: { asked: { id: SECOND }, loaded: { id: FIRST, name: expect.any(String) as string } } });
    expect(await state()).toEqual(was);
    const yes = await cut(FIRST);
    expect(yes.ok(), await yes.text()).toBe(true);
    expect((await state()).hash).not.toBe(was.hash);
  });

  it("a project loaded between two requests makes the second refuse, a read as well as a write", async () => {
    expect((await app.get(`/doc?projectId=${FIRST}`)).ok()).toBe(true);
    await load(SECOND);
    const was = await state();
    expect(was.on).toBe(SECOND);
    for (const path of ["/doc", "/status", "/lint", "/edit-state"]) expect((await app.get(`${path}?projectId=${FIRST}`)).status(), path).toBe(421);
    expect((await cut(FIRST)).status()).toBe(421);
    expect(await state()).toEqual(was);
  });

  it("a write taken in while a load waits its turn is not made in the project that load brings", async () => {
    await app.inject({ persistDelayMs: 60 });
    expect((await cut(FIRST)).ok()).toBe(true);
    const loading = load(SECOND);
    const { ticket } = (await (await cut(FIRST)).json()) as { ticket: string };
    await loading;
    const { last } = await settled(ticket);
    expect(last).toMatchObject({ ok: false, error: expect.stringMatching(/loaded again before this edit's turn/) as string });
    expect((await state()).history[1]).toEqual([]);
  });

  it("a composition the project does not have is refused, never taken for another", async () => {
    const was = await state();
    for (const [path, body] of [["/edit/delete-range", { ...CUT }], ["/ignore", { projectId: FIRST, rule: "tau-filler", s0: 1, s1: 2, clock: "seq" }]] as const) {
      const no = await app.post(path, { data: { ...body, comp: "no such draft" } });
      expect([no.status(), await no.text()], path).toEqual([404, expect.stringContaining("no such draft")]);
    }
    expect(await state()).toEqual(was);
  });
});

describe("the commands", () => {
  const MUTE = ["mute", "--at", "12", "--span", "1", "--speaker", "adam", "--comp", COMP];
  const typed = (name: string) => `descript ${name} --at 12 --span 1 --speaker adam --comp ${COMP}`;

  it("a write that names another project: both are named, nothing is done, and both ways on are printed", async () => {
    const UNKNOWN = "neither-loaded-nor-listed"; // so its name is not known
    const was = await state();
    const r = await run("fst-ops", [...MUTE, "--project", UNKNOWN]);
    const { name } = app.app.pipeline.session;
    expect([r.code, r.out]).toEqual([1, []]);
    expect(r.err.join("\n")).toBe([
      "mute: nothing was done. The editor has another project loaded than the one named:",
      `  named   ${UNKNOWN}`,
      `  loaded  "${name}" ${FIRST}`,
      `If the loaded one is meant: ${typed("mute")} --project ${FIRST}`,
      `If not, it has to be loaded first, which changes the page of whoever has the editor open: \`descript fst ${UNKNOWN}\` (with a server running, pick it in the page)`,
    ].join("\n"));
    expect(await state()).toEqual(was);
  });

  it("one that writes without --project does nothing, and prints the line with the loaded one", async () => {
    const was = await state();
    const r = await run("fst-ops", MUTE);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toBe([
      `mute needs --project: nothing was done. The editor has "${app.app.pipeline.session.name}" ${FIRST} loaded`,
      `If that is the project you mean: ${typed("mute")} --project ${FIRST}`,
      "Run `descript open` first: it says what is loaded",
    ].join("\n"));
    expect(await state()).toEqual(was);
    expect((await run("revert", ["--open", "--run", "abc", "--apply"])).err.join("\n")).toMatch(/^revert needs --project: [^]*descript revert --open --run abc --apply --project /);
  });

  it("a load after the command began, before its write: the write is refused", async () => {
    const { onProject, post } = await import("../cli/fst-client.js");
    await onProject("cut", { project: FIRST, comp: COMP }, { comp: true, argv: [] });
    await load(SECOND);
    const was = await state();
    await expect(post("/edit/delete-range", CUT)).rejects.toThrow(/^cut: nothing was done\.[^]*loaded {2}.*a-second-project/);
    expect(await state()).toEqual(was);
  });
});

describe("open", () => {
  /** What it printed from its first line on: the server, in this process, logs on the same stream. */
  const opened = async (...args: string[]) => {
    const r = await run("open", args);
    return { ...r, out: r.out.slice(r.out.findIndex((l) => /^(project |\{)/.test(l))) };
  };
  it("says what is loaded, and that it moved", async () => {
    const { name } = app.app.pipeline.session;
    const before = JSON.parse((await opened("--json")).out[0]) as Record<string, unknown>;
    expect(before).toMatchObject({ project: { id: FIRST, name }, shown: COMP, unsaved: 0, saving: false, pages: 0, head: expect.any(String) as string });
    const r = await opened();
    expect(r.code).toBe(0);
    expect(r.out.slice(0, 5)).toEqual([
      `project "${name}" ${FIRST}`,
      expect.stringMatching(new RegExp(`^  compositions .*"${COMP}" \\(on screen\\)`)),
      `  head         ${String(before.head)}`,
      "  edits        all saved",
      "  pages        0 connected",
    ]);
    await load(SECOND);
    expect((await opened()).out[0]).toContain(SECOND);
    expect((await run("open", ["--project", FIRST])).code).toBe(1);
  });

  it("no server: exit 2, and how to start one, at once", async () => {
    const was = process.env.FST_URL;
    process.env.FST_URL = "http://127.0.0.1:1";
    try {
      const r = await run("open", []);
      expect([r.code, r.err.join("\n")]).toEqual([2, expect.stringMatching(/no editor server answers at .*`descript fst <project id>` starts one/)]);
    } finally {
      process.env.FST_URL = was;
    }
  });
});
