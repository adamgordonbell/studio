import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adopt, getOutDir, getProjectCacheDir, publicDirFor, toPublicPath } from "../src/paths";

describe("the .studio cache link", () => {
  let root: string;
  let project: string;
  const saved = process.env.STUDIO_CACHE;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "cache-link-"));
    mkdirSync(path.join(root, "repo", ".git"), { recursive: true });
    project = path.join(root, "repo", "video");
    mkdirSync(project);
    process.env.STUDIO_CACHE = path.join(root, "cache");
  });
  afterEach(() => {
    process.env.STUDIO_CACHE = saved;
    rmSync(root, { recursive: true, force: true });
  });

  it("serves cached files through a hidden .studio link, never through out/", () => {
    const cache = getOutDir(project);
    expect(cache).toBe(path.join(root, "cache", "video", "out"));
    mkdirSync(path.join(cache, "proxies"), { recursive: true });
    expect(toPublicPath(project, path.join(cache, "proxies", "a.mp4"))).toBe(".studio/proxies/a.mp4");
    expect(readlinkSync(path.join(project, ".studio"))).toBe(cache);
  });

  it("re-points the public folder's links when the project has moved and the old ones dangle", () => {
    mkdirSync(path.join(project, "media"));
    const view = publicDirFor(project);
    expect(readlinkSync(path.join(view, "media"))).toBe(path.join(project, "media"));
    // the project used to live elsewhere: its link is left pointing at a folder that is gone
    unlinkSync(path.join(view, "media"));
    symlinkSync(path.join(root, "gone", "media"), path.join(view, "media"));
    expect(publicDirFor(project)).toBe(view);
    expect(readlinkSync(path.join(view, "media"))).toBe(path.join(project, "media"));
  });

  it("retires an old out link into the cache, and leaves a real out/ (renders) alone", () => {
    const cache = getOutDir(project);
    mkdirSync(cache, { recursive: true });
    symlinkSync(cache, path.join(project, "out"));
    toPublicPath(project, path.join(cache, "x.mp4"));
    expect(existsSync(path.join(project, "out"))).toBe(false);

    mkdirSync(path.join(project, "out"));
    writeFileSync(path.join(project, "out", "latest.mp4"), "");
    toPublicPath(project, path.join(cache, "x.mp4"));
    expect(lstatSync(path.join(project, "out")).isDirectory()).toBe(true);
    expect(existsSync(path.join(project, "out", "latest.mp4"))).toBe(true);
    // and a real out/ never becomes the cache
    expect(getOutDir(project)).toBe(cache);
  });
});

// A fake HOME, never the real ~/.studio-cache: these tests are about moving whole cache folders.
describe("a project that is its own git root", () => {
  let home: string;
  let cache: string;
  const saved = { HOME: process.env.HOME, STUDIO_CACHE: process.env.STUDIO_CACHE };
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), "cache-home-"));
    process.env.HOME = home;
    delete process.env.STUDIO_CACHE;
    cache = path.join(home, ".studio-cache");
    mkdirSync(path.join(cache, "examples", "other", "out"), { recursive: true });
    writeFileSync(path.join(cache, "examples", "other", "out", "keep.txt"), "");
    expect(os.homedir()).toBe(home);
  });
  afterEach(() => {
    process.env.HOME = saved.HOME;
    if (saved.STUDIO_CACHE === undefined) delete process.env.STUDIO_CACHE;
    else process.env.STUDIO_CACHE = saved.STUDIO_CACHE;
    rmSync(home, { recursive: true, force: true });
  });

  it("caches in itself and leaves the shared cache where it is", () => {
    const project = path.join(home, "video");
    mkdirSync(path.join(project, ".git"), { recursive: true });
    writeFileSync(path.join(project, "studio.yaml"), "");
    expect(getProjectCacheDir(project)).toBe(path.join(project, ".studio"));
    expect(existsSync(path.join(cache, "examples", "other", "out", "keep.txt"))).toBe(true);
    expect(existsSync(path.join(project, ".studio", "examples"))).toBe(false);
  });

  it("adopt never moves the cache root or a folder above it", () => {
    adopt(path.join(home, "a", ".studio"), cache);
    adopt(path.join(home, "b", ".studio"), home);
    expect(existsSync(path.join(cache, "examples", "other", "out", "keep.txt"))).toBe(true);
    expect(existsSync(path.join(home, "a", ".studio"))).toBe(false);
    // a project's own folder under the root still moves in
    mkdirSync(path.join(home, "c"));
    adopt(path.join(home, "c", ".studio"), path.join(cache, "examples", "other"));
    expect(existsSync(path.join(home, "c", ".studio", "out", "keep.txt"))).toBe(true);
  });
});
