/** How the editor's server answers (cli/fst/reply.ts): when it gzips, and how a refusal and a bad body look. */
import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import type http from "node:http";
import { queryNumber, readJsonBody, replyFor, type Res } from "../cli/fst/reply.js";
import { gzipOnly } from "../lib/fst/reply-cache.js";
import { failureReply } from "../lib/fst/refusal.js";

const big = JSON.stringify({ x: "a".repeat(5_000) });
function reply(accept?: string, url = "/lint?comp=draft%202") {
  const sent: { status?: number; headers?: Record<string, string>; body?: Buffer } = {};
  const res = {
    writeHead: (status: number, headers: Record<string, string>) => void Object.assign(sent, { status, headers }),
    end: (body: string | Buffer) => void (sent.body = Buffer.from(body as string)),
  } as unknown as Res;
  return { r: replyFor(accept ? { "accept-encoding": accept } : {}, res, new URL(url, "http://localhost")), sent };
}
const encoded = (s: { headers?: Record<string, string> }) => s.headers?.["Content-Encoding"] === "gzip";

describe("replyFor", () => {
  it.each([
    ["gzip, br", "application/json", big, true],
    [undefined, "application/json", big, false],
    ["gzip", "application/json", "{}", false],
    ["gzip", "audio/wav", big, false],
    ["gzip", "application/octet-stream", big, true],
  ])("accept %s, %s: gzipped only when taken, big and compressible", (accept, type, body, gz) => {
    const { r, sent } = reply(accept);
    r.send(type, body);
    expect([sent.status, encoded(sent)]).toEqual([200, gz]);
    expect((gz ? zlib.gunzipSync(sent.body!) : sent.body!).toString()).toBe(body);
  });
  it("audio is gzipped where the route asks for it, and only for a client that takes it", () => {
    for (const [accept, gz] of [["gzip", true], [undefined, false]] as const) {
      const { r, sent } = reply(accept);
      r.send("audio/wav", big, { gzip: true });
      expect(encoded(sent)).toBe(gz);
      expect((gz ? zlib.gunzipSync(sent.body!) : sent.body!).toString()).toBe(big);
    }
  });
  it("a memoised body goes out as `send` would send it, and its gzip is made once", () => {
    const body = { json: big } as { json: string; gz?: Buffer };
    const { r, sent } = reply("gzip");
    r.sendBody(body);
    const first = body.gz;
    r.sendBody(body);
    expect(body.gz).toBe(first);
    expect(zlib.gunzipSync(sent.body!).toString()).toBe(big);
    const plain = reply();
    plain.r.sendBody(body);
    expect([encoded(plain.sent), plain.sent.body!.toString()]).toEqual([false, big]);
  });
  it("a body kept only as its gzip", () => {
    const { r, sent } = reply("gzip");
    r.sendBody(gzipOnly(big));
    expect(zlib.gunzipSync(sent.body!).toString()).toBe(big);
  });
  it("a refusal is its status and the reason as JSON; a query value is decoded", () => {
    const { r, sent } = reply();
    r.sendError(409, { error: "head moved", seq: 3 });
    expect([sent.status, JSON.parse(sent.body!.toString())]).toEqual([409, { error: "head moved", seq: 3 }]);
    expect([r.query("/lint", "comp"), r.query("/lint", "marks")]).toEqual(["draft 2", null]);
  });
});

describe("readJsonBody", () => {
  const read = (...chunks: string[]) => readJsonBody(Readable.from(chunks.map((c) => Buffer.from(c))) as unknown as http.IncomingMessage);
  it("reads it across chunks; none at all is an empty one; one that is not JSON is the sender's mistake", async () => {
    expect(await read('{"a":', "1}")).toEqual({ a: 1 });
    expect(await read()).toEqual({});
    for (const body of ["{a", "null", "[1]", '"a"', "3"]) expect(failureReply(await read(body).catch((e: unknown) => e)).status, body).toBe(400);
  });
});

describe("queryNumber", () => {
  it.each([[null, undefined, 7], ["0", undefined, 0], ["-1.5e-7", undefined, -1.5e-7], ["512", "count", 512], ["0", "index", 0]] as const)("%j (%s) is %d", (text, kind, n) => {
    expect(queryNumber("s0", text, 7, kind)).toBe(n);
  });
  it.each([["", undefined], ["NaN", undefined], ["abc", undefined], ["1e999", undefined], ["0", "count"], ["2.5", "count"], ["-1", "index"]] as const)("%j (%s) is the sender's mistake", (text, kind) => {
    expect(failureReplyOf(() => queryNumber("s0", text, 7, kind))).toMatchObject({ status: 400, body: { error: expect.stringContaining("s0 is not") } });
  });
});

function failureReplyOf(run: () => unknown) {
  try {
    return run();
  } catch (e) {
    return failureReply(e);
  }
}
