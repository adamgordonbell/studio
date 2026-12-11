import { describe, it, expect } from "vitest";
import { frameSse, sseSend, sseBroadcast, type SseWritable } from "../cli/sse";

// A mock SSE client that records every write, and can be told to throw (a closed tab).
class MockRes implements SseWritable {
  writes: string[] = [];
  fail = false;
  write(chunk: string): boolean {
    if (this.fail) throw new Error("write after end");
    this.writes.push(chunk);
    return true;
  }
}

describe("frameSse", () => {
  it("frames event + JSON data with the exact SSE wire format", () => {
    expect(frameSse("applied", { seq: 3, hash: "abc" })).toBe(
      'event: applied\ndata: {"seq":3,"hash":"abc"}\n\n',
    );
  });

  it("terminates every frame with a blank line", () => {
    expect(frameSse("hello", {}).endsWith("\n\n")).toBe(true);
  });
});

describe("sseSend", () => {
  it("writes a framed event to the client and returns true", () => {
    const res = new MockRes();
    const clients = new Set<MockRes>([res]);
    expect(sseSend(clients, res, "settled", { seq: 1, ok: true })).toBe(true);
    expect(res.writes).toEqual(['event: settled\ndata: {"seq":1,"ok":true}\n\n']);
  });

  it("evicts a client whose write throws and returns false", () => {
    const res = new MockRes();
    res.fail = true;
    const clients = new Set<MockRes>([res]);
    expect(sseSend(clients, res, "health", { ok: false })).toBe(false);
    expect(clients.has(res)).toBe(false);
  });
});

describe("sseBroadcast", () => {
  it("delivers to every registered client", () => {
    const a = new MockRes();
    const b = new MockRes();
    const clients = new Set<MockRes>([a, b]);
    sseBroadcast(clients, "lint-ready", { seq: 2, lintGen: 1 });
    expect(a.writes).toHaveLength(1);
    expect(b.writes).toHaveLength(1);
    expect(a.writes[0]).toBe('event: lint-ready\ndata: {"seq":2,"lintGen":1}\n\n');
  });

  it("keeps broadcasting to live clients when one throws mid-fan-out", () => {
    const dead = new MockRes();
    dead.fail = true;
    const live = new MockRes();
    const clients = new Set<MockRes>([dead, live]);
    sseBroadcast(clients, "reload", {});
    expect(clients.has(dead)).toBe(false); // evicted
    expect(clients.has(live)).toBe(true);
    expect(live.writes).toEqual(["event: reload\ndata: {}\n\n"]);
  });
});
