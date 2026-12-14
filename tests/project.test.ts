import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "../src/compiler/parse";
import {
  brandOf,
  currentScript,
  findProjectRoot,
  projectDirOf,
  resolveMedia,
  resolveScriptPaths,
  scriptFor,
  scriptsOf,
} from "../src/project";

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-project-"));
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), body);
  }
  return root;
}

describe("project layout", () => {
  afterEach(() => {
    delete process.env.STUDIO_SCRIPT;
  });

  it("finds the root from anywhere inside, and the old layout stays the old layout", () => {
    const root = project({ "studio.yaml": "name: x\n", "demo.md": "", "deck/slides/a.md": "" });
    expect(findProjectRoot(path.join(root, "deck", "slides"))).toBe(root);
    const old = project({ "script.md": "" });
    expect(findProjectRoot(old)).toBeNull();
    expect(scriptFor(old)).toBe(path.join(old, "script.md"));
  });

  it("every top-level .md but README.md is a script; picks the only one, or STUDIO_SCRIPT, or says which to name", () => {
    const one = project({ "studio.yaml": "", "demo.md": "", "README.md": "", "notes/idea.md": "" });
    expect(scriptsOf(one)).toEqual(["demo"]);
    expect(scriptFor(one)).toBe(path.join(one, "demo.md"));
    const two = project({ "studio.yaml": "", "full.md": "", "short.md": "", "readme.md": "" });
    expect(scriptsOf(two)).toEqual(["full", "short"]);
    expect(() => currentScript(two)).toThrow(/2 scripts \(full, short\)/);
    process.env.STUDIO_SCRIPT = "short";
    expect(scriptFor(two)).toBe(path.join(two, "short.md"));
    process.env.STUDIO_SCRIPT = "nope";
    expect(() => currentScript(two)).toThrow(/no script "nope.md"/);
  });

  it("the brand is studio.yaml's brand:, else default", () => {
    expect(brandOf(project({ "studio.yaml": "name: x\nbrand: acme\n", "a.md": "" }))).toBe("acme");
    expect(brandOf(project({ "studio.yaml": 'brand: "acme-co"  # quoted, with a comment\n', "a.md": "" }))).toBe(
      "acme-co",
    );
    expect(brandOf(project({ "studio.yaml": "name: x\n", "a.md": "" }))).toBe("default");
    expect(brandOf(project({ "script.md": "" }))).toBe("default");
  });

  it("a script's project is its folder, and it becomes the current script", () => {
    const root = project({ "studio.yaml": "", "full.md": "", "short.md": "" });
    expect(projectDirOf(path.join(root, "short.md"))).toBe(root);
    expect(currentScript(root)).toBe("short");
  });

  it("resolves media names from the root, media/ implied, extension optional", () => {
    const root = project({
      "studio.yaml": "",
      "demo.md": "",
      "media/host/head.mp4": "x",
      "media/captures/c08.merge.mp4": "x",
      "notes/ref.png": "x",
      "media/glm-images/a.png": "x",
    });
    expect(resolveMedia(root, "host/head")).toBe(path.join("media", "host", "head.mp4"));
    expect(resolveMedia(root, "captures/c08.merge")).toBe(path.join("media", "captures", "c08.merge.mp4"));
    expect(resolveMedia(root, "notes/ref.png")).toBe(path.join("notes", "ref.png"));
    expect(resolveMedia(root, "glm-images/")).toBe(path.join("media", "glm-images/"));
    expect(resolveMedia(root, "missing/thing")).toBe("missing/thing"); // the asset check reports it
  });

  it("resolves a script's VIDEOs and shot files, and adds the deck it finds", () => {
    const root = project({
      "studio.yaml": "",
      "demo.md": "",
      "deck/slides.md": "",
      "media/host/head.mp4": "x",
      "media/host/head.edits.msm": "x",
      "media/clips/a.mp4": "x",
    });
    const ast = resolveScriptPaths(
      parse("VIDEO head host/head edits=host/head.edits.msm\n\nHello **there**.\n> [1]: shot clips/a pos=br\n"),
      root,
    );
    expect(ast.videos.map((v) => [v.name, v.src, v.edits])).toEqual([
      ["head", path.join("media", "host", "head.mp4"), path.join("media", "host", "head.edits.msm")],
      ["deck", path.join("deck", "slides.md"), undefined],
    ]);
    const cue = ast.blocks.flatMap((b) => b.items).flatMap((i) => (i.type === "cue" ? [i] : i.cues))[0];
    expect(cue.rawArgs).toBe(`${path.join("media", "clips", "a.mp4")} pos=br`);
  });

  it("resolves media through verb aliases (card → img) and media arguments (logo=, photo=), not logo=none", () => {
    const root = project({ "studio.yaml": "", "demo.md": "", "media/img/a.jpg": "x", "media/logo.png": "x" });
    const ast = resolveScriptPaths(
      parse(
        'VIDEO head img/a.jpg\n\nHello **there** and **more**.\n> [1]: card ./img/a.jpg pos=right\n> [2]: name-card name="A" logo=logo logo=none\n',
      ),
      root,
    );
    const cues = ast.blocks.flatMap((b) => b.items).flatMap((i) => (i.type === "cue" ? [i] : i.cues));
    expect(cues[0].rawArgs).toBe(`${path.join("media", "img", "a.jpg")} pos=right`);
    expect(cues[1].rawArgs).toBe(`name="A" logo=${path.join("media", "logo.png")} logo=none`);
  });

  it("refuses cue media under a folder the render doesn't serve (deck/, out/…), but not a deck VIDEO", () => {
    const root = project({
      "studio.yaml": "",
      "demo.md": "",
      "deck/slides.md": "",
      "deck/public/tag.png": "x",
      "media/ok.png": "x",
    });
    const cues = (src: string) =>
      resolveScriptPaths(parse(src), root)
        .blocks.flatMap((b) => b.items)
        .flatMap((i) => (i.type === "cue" ? [i] : i.cues));
    expect(() =>
      cues("VIDEO main deck/slides.md\n\nHello **there**.\n> [1]: collage ok deck/public/tag.png\n"),
    ).toThrow(/collage: deck\/public\/tag\.png is under deck\/.*Put the file under media\//);
    expect(() =>
      cues("VIDEO main deck/slides.md\n\nHello **there**.\n> [1]: card deck/public/tag.png pos=right\n"),
    ).toThrow(/under deck\//);
    expect(cues("VIDEO main deck/slides.md\n\nHello **there**.\n> [1]: collage ok\n")[0].rawArgs).toBe(
      path.join("media", "ok.png"),
    );
  });
});
