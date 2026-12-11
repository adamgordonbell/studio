// One proxy (and pre-cut sound) folder per project, shared by its scripts: paths.ts sharedOutDir, and the cache's
// collection that has to count every script's names before it removes anything from it.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getOutDir, sharedOutDir } from "../src/paths";
import { findDead } from "../src/commands/cache";

describe("a project's shared proxies", () => {
  let root: string;
  let project: string;
  const saved = { cache: process.env.STUDIO_CACHE, script: process.env.STUDIO_SCRIPT };
  const outOf = (script: string) => {
    process.env.STUDIO_SCRIPT = script;
    return getOutDir(project);
  };
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "shared-out-"));
    mkdirSync(path.join(root, "repo", ".git"), { recursive: true });
    project = path.join(root, "repo", "video");
    mkdirSync(project);
    writeFileSync(path.join(project, "studio.yaml"), "name: video\n");
    writeFileSync(path.join(project, "a.md"), "");
    writeFileSync(path.join(project, "b.md"), "");
    process.env.STUDIO_CACHE = path.join(root, "cache");
  });
  afterEach(() => {
    if (saved.cache === undefined) delete process.env.STUDIO_CACHE;
    else process.env.STUDIO_CACHE = saved.cache;
    if (saved.script === undefined) delete process.env.STUDIO_SCRIPT;
    else process.env.STUDIO_SCRIPT = saved.script;
    rmSync(root, { recursive: true, force: true });
  });

  it("is one folder beside decks/, each script's out/proxies a link to it", () => {
    const shared = path.join(root, "cache", "video", "proxies");
    const a = sharedOutDir(project, outOf("a"), "proxies");
    const b = sharedOutDir(project, outOf("b"), "proxies");
    expect(a).toBe(path.join(root, "cache", "video", "a", "out", "proxies"));
    expect(readlinkSync(a)).toBe(shared);
    expect(readlinkSync(b)).toBe(shared);
    writeFileSync(path.join(a, "x.proxy.mp4"), "");
    expect(existsSync(path.join(b, "x.proxy.mp4"))).toBe(true);
    expect(sharedOutDir(project, outOf("a"), "proxies")).toBe(a); // and again: nothing changes
  });

  it("a script's own folder from before is moved in; its memo merged, the shared one winning", () => {
    sharedOutDir(project, outOf("a"), "proxies");
    const shared = path.join(root, "cache", "video", "proxies");
    writeFileSync(path.join(shared, "manifest.json"), JSON.stringify({ "media/a.mp4": "shared" }));
    const old = path.join(outOf("b"), "proxies");
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, "y.proxy.mp4"), "made by b");
    writeFileSync(path.join(old, "manifest.json"), JSON.stringify({ "media/a.mp4": "b", "media/b.mp4": "b" }));
    sharedOutDir(project, outOf("b"), "proxies");
    expect(lstatSync(old).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(shared, "y.proxy.mp4"), "utf-8")).toBe("made by b");
    expect(JSON.parse(readFileSync(path.join(shared, "manifest.json"), "utf-8"))).toEqual({
      "media/a.mp4": "shared",
      "media/b.mp4": "b",
    });
  });

  it("an old-layout project keeps its own folder", () => {
    rmSync(path.join(project, "studio.yaml"));
    delete process.env.STUDIO_SCRIPT;
    const dir = sharedOutDir(project, getOutDir(project), "proxies");
    expect(lstatSync(dir).isDirectory()).toBe(true);
  });

  it("gc keeps a proxy another script plays, and takes one no script names", () => {
    const proxies = sharedOutDir(project, outOf("a"), "proxies");
    sharedOutDir(project, outOf("b"), "proxies");
    writeFileSync(path.join(outOf("a"), "composition.json"), '{"src":"media/a.mp4"}');
    writeFileSync(path.join(outOf("b"), "composition.json"), '{"src":"media/a.mp4"}');
    writeFileSync(path.join(outOf("b"), "composition.proxied.json"), '{"src":".studio/proxies/used.proxy.mp4"}');
    const hourAgo = new Date(Date.now() - 2 * 3600_000);
    for (const f of ["used.proxy.mp4", "unused.proxy.mp4"]) {
      writeFileSync(path.join(proxies, f), "");
      utimesSync(path.join(proxies, f), hourAgo, hourAgo);
    }
    const gone = findDead(project)
      .dead.find((d) => d.what.startsWith("proxies"))!
      .paths.map((p) => path.basename(p));
    expect(gone).toEqual(["unused.proxy.mp4"]); // once, though two scripts link to the folder
  });
});
