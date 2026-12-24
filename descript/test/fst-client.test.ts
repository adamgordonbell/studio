import { asTrackName, trackByName } from "../lib/id-types";
/**
 * What the command line is told of its own writes (cli/fst-client.ts), by the editor's real server in this
 * process: a write is done when it is saved, whatever was written after it or by whom.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it } from "vitest";
import { fstApp, type TestApp } from "./fst-app.js";
import { CUT as COMP, FIXTURES } from "./edit-table-fixtures.js";
import { writeGeneratedFixture } from "./ui-edit-bleed.js";

const app: TestApp = await fstApp(writeGeneratedFixture("small", FIXTURES.plain()), COMP);
const server = http.createServer((req, res) => void app.app.handle(req, res));
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
process.env.FST_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const { inBatch, onProject } = await import("../cli/fst-client.js");
const { make } = await import("../cli/fst-ops.js");
await onProject("mute", { project: app.backend.projectId, comp: COMP }, { comp: true }); // a write names its project
afterAll(() => {
  server.close();
  app.close();
});

const mute = (s0: number, speaker = "Host") => make("redact", { track: trackByName(asTrackName(speaker)), s0, s1: s0 + 0.2, clock: "seq", comp: COMP }, "mute");

it("a batch says which of its rows is not saved, though the next one is", async () => {
  await app.inject({ failPersists: 1, persistDelayMs: 150 });
  const went = await inBatch([1, 1.5], async (s0) => {
    await mute(s0);
    await app.get("/edit-state?settled=1"); // each row its own save
  });
  expect(went).toEqual([{ lost: expect.stringMatching(/save to Descript failed/) as string }, {}]);
});

it("a batch says which of its rows was refused; the others are done", async () => {
  expect(await inBatch([1, 2], async (s0) => void (await mute(s0, s0 === 1 ? "nobody" : "Host")))).toEqual([{ refused: expect.stringMatching(/mute refused: .*nobody/) as string }, {}]);
});

it("a batch is not done when the server no longer knows its writes", async () => {
  const went = await inBatch([2.5], async (s0) => {
    await mute(s0);
    app.app.pipeline.forget();
  });
  expect(went).toEqual([{ lost: expect.stringMatching(/no longer says/) as string }]);
});
