/**
 * The server-side memo of /doc and /lint (lib/fst/reply-cache.ts): a body is reused only while
 * every in-memory input is the same object and every file stamp is unchanged; the slots are
 * bounded; a gzip body is the gzip of the JSON it stands for.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { ReplyCache, fileStamp, dirStamp, gzipOf, gzipOnly } from "../lib/fst/reply-cache.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reply-cache-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("ReplyCache", () => {
  it("hits only on the same refs (by identity) and the same stamp", () => {
    const c = new ReplyCache();
    const doc = { a: 1 };
    const issues: unknown[] = [];
    c.set("lint|draft7|false", [doc, issues], "s1", '{"x":1}');
    expect(c.get("lint|draft7|false", [doc, issues], "s1")?.json).toBe('{"x":1}');
    expect(c.get("lint|draft7|false", [{ a: 1 }, issues], "s1")).toBeNull(); // equal content, new head
    expect(c.get("lint|draft7|false", [doc, []], "s1")).toBeNull(); // a new lint
    expect(c.get("lint|draft7|false", [doc, issues], "s2")).toBeNull(); // a file changed
    expect(c.get("lint|draft7|true", [doc, issues], "s1")).toBeNull(); // another variant
    expect(c.get("lint|draft7|false", [doc], "s1")).toBeNull();
  });

  it("keeps the latest body per slot and at most maxSlots slots", () => {
    const c = new ReplyCache(3);
    const r = [{}];
    for (let i = 0; i < 10; i++) c.set(`s${i % 5}`, r, "k", String(i));
    expect(c.size).toBe(3);
    expect(c.get("s4", r, "k")?.json).toBe("9");
    expect(c.get("s0", r, "k")).toBeNull(); // evicted, least recently set
    c.clear();
    expect(c.size).toBe(0);
  });

  it("serves the gzip of exactly the JSON", () => {
    const json = JSON.stringify({ issues: Array.from({ length: 200 }, (_, i) => ({ i })) });
    const b = new ReplyCache().set("x", [], "", json);
    const gz = gzipOf(b);
    expect(zlib.gunzipSync(gz).toString()).toBe(json);
    expect(gzipOf(b)).toBe(gz); // made once
    expect(zlib.gunzipSync(gzipOnly(json).gz!).toString()).toBe(json);
  });
});

describe("file stamps", () => {
  it("change on a rewrite, a rename over, a new file and a delete", () => {
    const f = path.join(dir, "p.json");
    expect(fileStamp(f)).toBe("-");
    const d0 = dirStamp(dir);
    fs.writeFileSync(f, "{}");
    const s1 = fileStamp(f);
    expect(s1).not.toBe("-");
    expect(dirStamp(dir)).not.toBe(d0);
    const d1 = dirStamp(dir);
    // same size, same name: atomic temp + rename (how the action log is written)
    fs.writeFileSync(f + ".tmp", "[]");
    fs.renameSync(f + ".tmp", f);
    expect(fileStamp(f)).not.toBe(s1);
    expect(dirStamp(dir)).not.toBe(d1);
    fs.writeFileSync(path.join(dir, "q.labels.json"), "[]");
    const d2 = dirStamp(dir);
    expect(d2).not.toBe(d1);
    fs.unlinkSync(f);
    expect(fileStamp(f)).toBe("-");
    expect(dirStamp(dir)).not.toBe(d2);
    expect(dirStamp(path.join(dir, "absent"))).toBe("-");
  });
});
