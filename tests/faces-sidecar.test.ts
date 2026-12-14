// Face positions kept with the project (src/sidecars.ts). A VIDEO with edits= scans only its cut, so two scripts
// cutting one recording differently have two sets of positions: each is the script's own file, and neither
// overwrites the other. A cut's positions written before that, in host.faces.json, keep working.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hasFacesSidecar, keepFacesSidecar, restoreFacesSidecar } from "../src/sidecars";

function project() {
  const root = mkdtempSync(path.join(tmpdir(), "faces-sidecar-"));
  writeFileSync(path.join(root, "studio.yaml"), "name: t\n");
  mkdirSync(path.join(root, "media", "talk"), { recursive: true });
  const video = path.join(root, "media", "talk", "head.mp4");
  writeFileSync(video, "");
  // a script's cache: its face-bounds file and the hash it was made for
  const cache = (script: string, x: number) => {
    const dir = path.join(root, ".studio", script, "out");
    mkdirSync(dir, { recursive: true });
    const fb = path.join(dir, "face-bounds-head.json");
    writeFileSync(fb, JSON.stringify({ sampleIntervalMs: 200, samples: [{ timeMs: 0, faces: [{ x }] }] }));
    return { fb, hashPath: fb.replace(/\.json$/, ".picturehash") };
  };
  const side = (name: string) => path.join(root, "media", "talk", name);
  const read = (name: string) => JSON.parse(readFileSync(side(name), "utf-8")) as { hash: string; data: unknown };
  return { video, cache, side, read };
}

const quiet = () => vi.spyOn(console, "log").mockImplementation(() => undefined);

describe("face positions per script", () => {
  it("two scripts cutting one recording keep their own, and each restores its own", () => {
    const log = quiet();
    const { video, cache, side, read } = project();
    const talk = cache("talk", 0.1);
    const short = cache("short", 0.7);
    keepFacesSidecar(video, "talk-cut", talk.fb, "talk");
    keepFacesSidecar(video, "short-cut", short.fb, "short");
    keepFacesSidecar(video, "talk-cut", talk.fb, "talk"); // compiling talk again changes nothing
    expect(read("head.talk.faces.json").hash).toBe("talk-cut");
    expect(read("head.short.faces.json").hash).toBe("short-cut");
    expect(existsSync(side("head.faces.json"))).toBe(false);

    // a fresh cache (another machine): each script gets its own back
    const fresh = path.join(mkdtempSync(path.join(tmpdir(), "faces-fresh-")), "face-bounds-head.json");
    expect(restoreFacesSidecar(video, "short-cut", fresh, `${fresh}.hash`, "short")).toBe(true);
    expect(JSON.parse(readFileSync(fresh, "utf-8"))).toEqual(read("head.short.faces.json").data);
    expect(restoreFacesSidecar(video, "talk-cut", fresh, `${fresh}.hash`, "talk")).toBe(true);
    expect(JSON.parse(readFileSync(fresh, "utf-8"))).toEqual(read("head.talk.faces.json").data);
    // one script never takes another's
    expect(restoreFacesSidecar(video, "talk-cut", fresh, `${fresh}.hash`, "short")).toBe(false);
    log.mockRestore();
  });

  it("the whole file's positions stay host.faces.json", () => {
    const log = quiet();
    const { video, cache, read } = project();
    keepFacesSidecar(video, "picture", cache("talk", 0.3).fb);
    expect(read("head.faces.json").hash).toBe("picture");
    log.mockRestore();
  });

  it("a cut's host.faces.json from before is still read, and not copied", () => {
    const log = quiet();
    const { video, cache, side, read } = project();
    const talk = cache("talk", 0.1);
    keepFacesSidecar(video, "talk-cut", talk.fb); // what an older Studio wrote for a cut
    expect(restoreFacesSidecar(video, "talk-cut", talk.fb, talk.hashPath, "talk")).toBe(true);
    keepFacesSidecar(video, "talk-cut", talk.fb, "talk");
    expect(existsSync(side("head.talk.faces.json"))).toBe(false);

    // another script's cut no longer overwrites it: it gets its own file
    const short = cache("short", 0.7);
    expect(restoreFacesSidecar(video, "short-cut", short.fb, short.hashPath, "short")).toBe(false);
    keepFacesSidecar(video, "short-cut", short.fb, "short");
    expect(read("head.faces.json").hash).toBe("talk-cut");
    expect(read("head.short.faces.json").hash).toBe("short-cut");
    log.mockRestore();
  });

  it("a recording with only a script's positions is still a camera", () => {
    const log = quiet();
    const { video, cache } = project();
    expect(hasFacesSidecar(video)).toBe(false);
    keepFacesSidecar(video, "short-cut", cache("short", 0.7).fb, "short");
    expect(hasFacesSidecar(video)).toBe(true);
    log.mockRestore();
  });
});
