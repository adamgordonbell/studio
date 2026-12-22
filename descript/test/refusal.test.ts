/** refusal.test.ts — the replies to a request the FST server does not carry out (lib/fst/refusal.ts). */
import { describe, it, expect } from "vitest";
import { EDIT_READERS } from "../lib/fst/read-body.js";
import { BadBody, failureReply, methodRefusal } from "../lib/fst/refusal.js";

describe("a refused request", () => {
  it("a GET of a route that changes something is refused: /reload swaps the document every tab shows", () => {
    for (const path of ["/reload", "/load", "/ignore", "/marks/clear", "/undo", ...Object.keys(EDIT_READERS)])
      expect(methodRefusal(path, "GET"), path).toEqual({ status: 405, body: { error: `${path} takes POST only` } });
    expect(methodRefusal("/reload", "POST")).toBeNull();
  });

  it("a read is not gated, nor a path that is no route", () => {
    for (const path of ["/doc", "/lint", "/peaks", "/", "/toString"]) expect(methodRefusal(path, "GET"), path).toBeNull();
  });

  it("a failure carries its reason; a body that is not JSON is the sender's mistake", () => {
    expect(failureReply(new Error("no labels for adam"))).toEqual({ status: 500, body: { error: "no labels for adam" } });
    expect(failureReply(new BadBody("not JSON"))).toEqual({ status: 400, body: { error: "not JSON" } });
    expect(failureReply("bare text").body).toEqual({ error: "bare text" });
    expect(failureReply(new TypeError()).body.error).toBe("TypeError");
  });
});
