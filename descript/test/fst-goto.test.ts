/** Moving the open pages to a place (cli/fst/goto.ts): through the route, as a link, and by `descript goto`, over the
 *  editor's server in this process. That a page then seeks is test/fst-goto.spec.ts. */
import { fstApp, ask, type TestApp } from "./fst-app.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { gotoRoutes } from "../cli/fst/goto.js";
import { tabs } from "../cli/fst/tabs.js";
import type { Exchange } from "../cli/fst/router.js";
import { asComp, asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { spotIn } from "../lib/fst/goto.js";
import type { DescriptDocument } from "../lib/types.js";
import { clipsOf, CUT, FIXTURES, recite, SEQ } from "./edit-table-fixtures.js";
import { ourCommands } from "./our-files.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";

/** The composition `cut` leaves out 13–15 s of the sequence; `whole` plays all of it. */
function withWhole(): DescriptDocument {
  const doc = FIXTURES.plain();
  const whole = structuredClone(doc.compositions[0]);
  Object.assign(whole, { id: "whole", name: "whole" });
  const { taus } = whole.timeline.superTau;
  taus.splice(1);
  recite(taus[0], SEQ, 0, 20);
  doc.compositions.push(whole);
  doc.rootCompositionFolder!.items.push({ id: "whole", type: "composition" });
  return doc;
}

const app: TestApp = await fstApp(writeGeneratedFixture("goto", withWhole()), CUT);
const PROJECT = app.app.pipeline.session.projectId, NAMED = `"${app.app.pipeline.session.name}" ${PROJECT}`;
const server = http.createServer((req, res) => void app.app.handle(req, res));
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
process.env.FST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => {
  server.close();
  app.close();
});

/** A page: it hears the event and answers as client/main.ts does. */
type Told = { id: string; projectId: string; comp: string; t: number };
const open: { write(s: string): boolean }[] = [];
function page(goes = true): Told[] {
  const told: Told[] = [];
  const tab = { write: (s: string) => {
    const [, data] = /^event: goto\ndata: (.*)\n\n$/s.exec(s) ?? [];
    if (!data) return true;
    const d = JSON.parse(data) as Told;
    told.push(d);
    void app.post(`/goto/followed?id=${d.id}${goes ? "&ok=1" : ""}`);
    return true;
  } };
  app.app.pages.add(tab);
  open.push(tab);
  return told;
}
afterEach(() => {
  for (const t of open.splice(0)) app.app.pages.drop(t);
});
const link = async (query: string, headers = {}, method = "GET") => {
  const r = await ask(app.app, method, `/goto?${query}`, undefined, headers);
  return { status: r.status(), text: await r.text() };
};

describe("where a time is in a composition", () => {
  const spot = (doc: DescriptDocument, to: { t: number } | { seq: number }) => {
    const p = resolveProject(doc);
    return spotIn(p, p.compositions[0], "seq" in to ? { seq: asSeq(to.seq) } : { t: asComp(to.t) });
  };
  it("a sequence time after a cut plays earlier", () => expect(spot(withWhole(), { seq: 16 })).toEqual({ t: 14, others: [] }));
  it("an instant two clips meet at is one place", () => expect(spot(withWhole(), { seq: 5 })).toEqual({ t: 5, others: [] }));
  it("a composition of the recordings themselves", () => expect(spot(FIXTURES.trackRef(), { seq: 16 })).toEqual({ t: 14, others: [] }));
  it("played twice: the first, and the other", () => {
    const doc = withWhole();
    recite(clipsOf(doc)[3], SEQ, 0, 5);
    expect(spot(doc, { seq: 2 })).toEqual({ t: 2, others: [15] });
  });
  it("cut: the nearest that plays, and the composition that has it", () => {
    const got = spot(withWhole(), { seq: 14.5 });
    expect(got).toMatchObject({ length: 18, nearest: 13 });
    expect(got.t === undefined && got.elsewhere.map((c) => c.composition.name)).toEqual(["whole"]);
  });
  it("past the end is no place", () => expect(spot(withWhole(), { t: 18.5 }).t).toBeUndefined());
});

describe("/goto", () => {
  it("POST tells every page, and counts those that went", async () => {
    const [a, b] = [page(), page(false)];
    const r = await app.post("/goto", { data: { comp: "cut", seq: 16 } });
    expect(await r.json()).toMatchObject({ comp: CUT, t: 14, others: [], open: 2, followed: 1, link: `/#project=${PROJECT}&comp=cut&t=14` });
    expect(a).toEqual([{ id: expect.any(String) as string, projectId: PROJECT, comp: CUT, t: 14 }]);
    expect(b).toEqual(a);
  });
  it("GET is the same as a link, and says where and how many", async () => {
    const told = page();
    const { status, text } = await link("comp=whole&t=14.5");
    expect(status).toBe(200);
    expect(text).toContain("<b>whole</b> 0:14.50");
    expect(text).toContain("1 page followed");
    expect(told).toHaveLength(1);
  });
  it("no page open: 0 pages, and a link that opens one there, under the proxy's path", async () => {
    const { text } = await link("comp=cut&t=3", { "x-forwarded-prefix": "/fst" });
    expect(text).toContain("0 pages open");
    expect(text).toContain(`href="/fst/#project=${PROJECT}&amp;comp=cut&amp;t=3"`);
  });
  it("while no page is back the link's page asks again, and one that connects meanwhile goes there", async () => {
    const again = (text: string) => /content="2;url=\/goto\?([^"]*)"/.exec(text)?.[1].replaceAll("&amp;", "&");
    const first = await link("comp=cut&t=3");
    expect(first.text).toContain("0 pages open: trying again");
    expect(again(first.text)).toBe("comp=cut&t=3&try=1");
    const told = page();
    const second = await link(again(first.text)!);
    expect([told.length, second.text.includes("1 page followed"), again(second.text)]).toEqual([1, true, undefined]);
    app.app.pages.drop(open.pop()!);
    const last = await link("comp=cut&t=3&try=5");
    expect(again(last.text)).toBeUndefined();
    expect(last.text).toContain("no editor page has connected yet. This link works once one is open");
    page(false); // it shows another project: it has answered, and will not go
    expect(again((await link("comp=cut&t=3")).text)).toBeUndefined();
  });
  it("cut out of the composition: refused, with the one that plays it, and no page moves", async () => {
    const told = page();
    const { status, text } = await link("comp=cut&seq=14.5");
    expect(status).toBe(404);
    expect(text).toContain('href="/goto?comp=whole&amp;seq=14.5"');
    const r = await app.post("/goto", { data: { comp: "cut", seq: 14.5 } });
    expect([r.status(), await r.text()]).toEqual([404, expect.stringContaining(`descript goto --project ${PROJECT} --comp`) as string]);
    expect(told).toEqual([]);
  });
  it("what is typed in a link is not markup, and nonsense moves nothing", async () => {
    const told = page();
    const bad = await Promise.all([link("comp=%3Cscript%3E&t=1"), link("comp=cut"), link("comp=cut&t=1&seq=1"), link("comp=cut&t=99"), link("comp=cut&t=x"), link("t=1")]);
    expect(bad.map((b) => b.status)).toEqual([404, 400, 400, 404, 400, 404]);
    expect(bad[0].text).not.toContain("<script>");
    expect((await app.post("/goto", { data: { comp: "cut", t: 1, projectId: "another" } })).status()).toBe(421);
    expect(told).toEqual([]);
  });
  it("a browser that fetches the link before it is clicked moves nothing", async () => {
    const told = page();
    await link("comp=cut&t=1", { "sec-purpose": "prefetch;prerender" });
    await link("comp=cut&t=1", {}, "HEAD");
    expect(told).toEqual([]);
  });
  it("a page that never answers is open and did not follow", async () => {
    const pages = tabs();
    pages.add({ write: () => true });
    const route = gotoRoutes({ session: () => app.app.pipeline.session, pages, answerMs: 20 })["/goto"];
    const sent: unknown[] = [];
    await route({ req: { method: "POST", headers: {} }, body: async () => ({ comp: CUT, t: 1 }), sendJson: (_: string, r: unknown) => void sent.push(r) } as unknown as Exchange);
    expect(sent).toMatchObject([{ open: 1, followed: 0, waiting: true }]);
  });
});

describe("the commands", () => {
  const COMMANDS = ourCommands("cli/goto.ts", "cli/level.ts");
  async function run(name: "goto" | "level", args: string[]): Promise<{ code: number; out: string }> {
    const out: string[] = [];
    const { exitOf } = await import("../cli/exit.js");
    const { argv, exitCode } = process;
    const spy = vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    process.argv = ["node", "", ...args];
    process.exitCode = undefined;
    try {
      const { main } = (await COMMANDS.load(name)) as { main: () => Promise<void> };
      const code = await main().then(() => Number(process.exitCode ?? 0), (e: Error) => (out.push(e.message), exitOf(e)));
      return { code, out: out.join("\n") };
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
      spy.mockRestore();
    }
  }
  it("goto: the page went, or none is open and where to open one", async () => {
    const told = page();
    expect(await run("goto", ["--comp", "cut", "--at", "0:03.5"])).toEqual({ code: 0, out: `project ${NAMED}\n"cut" 0:03.50: 1 page followed` });
    expect(told[0]).toMatchObject({ comp: CUT, t: 3.5 });
    app.app.pages.drop(open.pop()!);
    const none = await run("goto", ["--comp", "cut", "--at", "3.5"]);
    expect(none.code).toBe(1);
    expect(none.out).toContain("0 pages open");
    expect(none.out).toContain(`${process.env.FST_URL}/#project=`);
    expect(JSON.parse((await run("goto", ["--comp", "cut", "--seq", "16", "--json"])).out)).toMatchObject({ t: 14, open: 0, followed: 0 });
  });
  it("goto: a time the composition does not play is refused with the command that goes to it", async () => {
    expect(await run("goto", ["--comp", "cut", "--seq", "14.5"])).toEqual({ code: 1, out: `project ${NAMED}\n"cut" does not play sequence time 0:14.50; the nearest it plays is at 0:13.00. It plays in:\n  descript goto --project ${PROJECT} --comp "whole" --seq 14.5` });
  });
  it("level: reads the server's reply, and a speaker there is not is exit 2 with those there are", async () => {
    const got = await run("level", ["--from", "0", "--to", "0:04", "--comp", "cut", "--json"]);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.out)).toMatchObject({ sequence: SEQ, step: 0.1, speakers: [{ speaker: "host" }, { speaker: "guest" }] });
    expect(await run("level", ["--from", "0", "--to", "4", "--comp", "cut", "--speaker", "x"])).toEqual({ code: 2, out: `project ${NAMED}\nno speaker "x": there is host, guest` });
  });
});
