/**
 * The shadow of the edits (cli/fst/shadow.ts) with its real thread, over the server's routes and a slice of an
 * episode, spreads and all: nothing of it unless asked for; with it, what is saved is the same to the byte.
 */
import { fstApp, type TestApp } from "./fst-app.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import "../cli/fst/app.js";
import { watcher, type Watcher } from "../cli/fst/shadow.js";
import { COMP, PROJECT, editState } from "./fst-e2e-helpers.js";
import { readResolved } from "../lib/fst/resolved.js";
import { isAudioTau, type AudioTau } from "../lib/types.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";
import { tierDoc } from "./ui-edit-slice.js";

vi.mock("../lib/audio/resolve-energy.js", async (real) => ({ ...(await real<object>()), resolveProjectEnergy: async () => new Map(), resolveTrackEnergyAsync: async () => [] })); // the lint is not asked about, and the audio is what takes long

let app: TestApp | undefined;
afterEach(() => app?.close());

const folder = () => path.join(process.env.FST_STATE_DIR ?? "", "shadow");

/** The buttons' own requests: a cut, a spread before it, the cut taken back, and that undone. */
async function edits(shadow: Watcher | null): Promise<string> {
  process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-shadow-"));
  app = await fstApp(writeGeneratedFixture("slice", tierDoc()), COMP, { shadow });
  const a = app;
  const post = async (url: string, data: object) => {
    const r = await a.post(url, { data });
    expect(r.ok(), await r.text()).toBe(true);
    expect((await editState(a)).last).toMatchObject({ ok: true, did: true });
  };
  const { id: tauId, audioSegment: { mediaRefId: refId, offset } } = a.app.pipeline.session.shown.view.project.compositions[0].taus.filter((t) => isAudioTau(t) && t.audioSegment.offset > 5725)[0] as AudioTau;
  await post("/edit/cut", { comp: COMP, tauId, refId, s0: offset + 0.2, s1: offset + 0.5 });
  const cut = readResolved(PROJECT)[0].id;
  await post("/edit/spread", { comp: COMP, first: "adam", second: "don", s0: 5722.16, s1: 5722.34 });
  await post("/edit/revert", { id: cut });
  await post("/undo", {});
  await a.app.pipeline.settled();
  await shadow?.settled();
  return JSON.stringify(a.app.pipeline.session.doc);
}

let without = "";
beforeAll(async () => {
  without = await edits(null);
  if (fs.existsSync(folder())) throw new Error("it left something, and was not asked for");
  app?.close();
}, 60_000);

it("changes nothing that is saved, and has a line for each edit", async () => {
  const withIt = await edits(watcher());
  expect(withIt === without, "the same document as without it, to the byte").toBe(true);
  expect(app?.app.pipeline.pending).toBe(0);
  const said = fs.readFileSync(path.join(folder(), `${PROJECT}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { op: string; is: string });
  expect(said.map(({ op, is }) => `${op}: ${is}`)).toEqual(["cut: same", "spread:adam→don: no command", "revert:cut: same", "revert:revert:cut: same"]);
}, 60_000);
