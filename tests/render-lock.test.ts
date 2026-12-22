import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquireRenderLock, lockPath, pidAlive, readRenderLock, RenderLockedError } from "../src/render/lock";
import { builtPath, partialPath } from "../src/render/outputs";
import { writeFileAtomic } from "../src/lib/atomic";

const outDir = () => mkdtempSync(path.join(tmpdir(), "render-lock-"));

/** A pid no process has any more: a child that has already exited. */
function deadPid(): number {
  const child = spawnSync("true");
  return child.pid;
}

describe("render lock (out/.render.lock)", () => {
  it("is taken by one process and refused to a second, naming the holder", () => {
    const dir = outDir();
    const release = acquireRenderLock(dir, "motion render my-talk");
    const holder = readRenderLock(dir);
    expect(holder).toMatchObject({ pid: process.pid, command: "motion render my-talk" });

    let err: unknown;
    try {
      acquireRenderLock(dir, "motion render my-talk --changed");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RenderLockedError);
    expect((err as Error).message).toContain(`pid ${process.pid}`);
    expect((err as Error).message).toContain("motion render my-talk");
    expect((err as Error).message).toContain(lockPath(dir));

    release();
    expect(existsSync(lockPath(dir))).toBe(false);
    expect(readRenderLock(dir)).toBeNull();
  });

  it("a lock whose process is gone is stale: it is removed and taken over", () => {
    const dir = outDir();
    const pid = deadPid();
    expect(pidAlive(pid)).toBe(false);
    writeFileSync(
      lockPath(dir),
      JSON.stringify({ pid, command: "motion clip 0-30 x", startedAt: "2026-09-26T10:00:00Z" }),
    );

    expect(readRenderLock(dir)).toBeNull();
    expect(existsSync(lockPath(dir))).toBe(false);

    writeFileSync(lockPath(dir), JSON.stringify({ pid, command: "motion clip 0-30 x", startedAt: "" }));
    const release = acquireRenderLock(dir, "motion render x");
    expect(readRenderLock(dir)?.pid).toBe(process.pid);
    release();
  });

  it("a file that is not a lock counts as stale too", () => {
    const dir = outDir();
    writeFileSync(lockPath(dir), "not json");
    expect(readRenderLock(dir)).toBeNull();
    const release = acquireRenderLock(dir, "motion render x");
    release();
    expect(existsSync(lockPath(dir))).toBe(false);
  });

  it("release removes only a lock this process still holds", () => {
    const dir = outDir();
    const release = acquireRenderLock(dir, "motion render x");
    // taken over meanwhile (as after this process was thought dead)
    writeFileSync(lockPath(dir), JSON.stringify({ pid: process.pid + 100000, command: "other", startedAt: "" }));
    release();
    expect(existsSync(lockPath(dir))).toBe(true);
  });

  it("releasing twice is harmless", () => {
    const dir = outDir();
    const release = acquireRenderLock(dir, "motion render x");
    release();
    release();
    expect(readRenderLock(dir)).toBeNull();
  });

  it("the lock is created in a missing out dir", () => {
    const dir = path.join(outDir(), "examples", "x", "out");
    const release = acquireRenderLock(dir, "motion render x");
    expect(existsSync(lockPath(dir))).toBe(true);
    release();
  });
});

describe("render outputs", () => {
  it("renders land through a partial path beside the output", () => {
    expect(partialPath("/o/output.mp4")).toBe("/o/output.partial.mp4");
    expect(partialPath("/o/output-fast.mp4")).toBe("/o/output-fast.partial.mp4");
    expect(partialPath("/o/screenshots/clip-0-30.mp4")).toBe("/o/screenshots/clip-0-30.partial.mp4");
    expect(builtPath("/o/output.mp4")).toBe("/o/output.built.json");
  });

  it("writes a file atomically, leaving no temporary behind", () => {
    const dir = outDir();
    const file = path.join(dir, "output.built.json");
    writeFileSync(file, "old");
    writeFileAtomic(file, "new");
    expect(readFileSync(file, "utf-8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["output.built.json"]);
  });
});
