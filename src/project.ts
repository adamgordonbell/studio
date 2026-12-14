// What a Studio project is, and where its script and media are.
//
// Two layouts:
//   old    a folder with script.md (examples/<name>/): the folder is the project and
//          script.md its one script; paths in the script are relative to it.
//   new    a folder with studio.yaml at its root (docs/architecture.md § Video project structure):
//            studio.yaml   <name>.md …   deck/slides.md   media/…   out/
//          `projectDir` is the root. Every top-level .md but README.md is a script, one video each (a take, an
//          aspect ratio); STUDIO_SCRIPT picks one (the `studio` command sets it), or it's the only one. Media names
//          resolve from the root with `media/` implied and the extension optional (`shot captures/c08-pr-fix.merge`),
//          and deck/ is the deck track `deck` without a VIDEO line.
//
// Every command reads the script through loadScript(), so the rest of Studio only ever sees resolved paths.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "./compiler/parse";
import type { ScriptAST, VideoDeclaration } from "./compiler/ast";
import { MEDIA_ARGS, takesMedia } from "./verb-registry";

export const STUDIO_YAML = "studio.yaml";

/** The new layout's root at or above `dir`, or null. */
export function findProjectRoot(dir: string): string | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, STUDIO_YAML))) return d;
    if (path.dirname(d) === d) return null;
  }
}

export const isNewLayout = (projectDir: string) => existsSync(path.join(projectDir, STUDIO_YAML));

const NOT_SCRIPTS = new Set(["readme.md"]);

/** The scripts of a new-layout project: every top-level <name>.md but README.md → name. */
export function scriptsOf(root: string): string[] {
  return readdirSync(root)
    .filter((f) => f.endsWith(".md") && !NOT_SCRIPTS.has(f.toLowerCase()) && statSync(path.join(root, f)).isFile())
    .map((f) => f.slice(0, -3))
    .sort();
}

/**
 * The video a script is being matched against (`compare`, `filmstrip`): reference/<script>.mp4, or
 * media/<script>/reference.mp4, media/reference.mp4, or reference.mp4 in the project folder (the old layout).
 */
export function referenceFor(projectDir: string): string | undefined {
  const name = isNewLayout(projectDir) ? currentScript(projectDir) : undefined;
  const tries = [
    ...(name ? [path.join("reference", `${name}.mp4`), path.join("media", name, "reference.mp4")] : []),
    path.join("media", "reference.mp4"),
    "reference.mp4",
  ];
  return tries.map((t) => path.join(projectDir, t)).find((f) => existsSync(f));
}

/**
 * Where second `t` of the script falls in its reference. A reference that was trimmed or re-cut against the
 * recording has a file beside it, <reference>.offset: one line per stretch, `<from second> <offset seconds>`
 * (reference time = script time + offset, from that second of the script on). No file: the same second.
 *
 *   0 -0.17
 *   333.5 -1.22
 */
export function referenceTime(reference: string, t: number): number {
  const file = reference.replace(/\.[^.]+$/, "") + ".offset";
  if (!existsSync(file)) return t;
  let offset = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [from, by] = line.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(from) || !Number.isFinite(by)) continue;
    if (from <= t) offset = by;
  }
  return Math.max(0, t + offset);
}

/** The script being worked on in a new-layout project: STUDIO_SCRIPT, or the only one. */
export function currentScript(root: string): string {
  const scripts = scriptsOf(root);
  const want = process.env.STUDIO_SCRIPT;
  if (want) {
    if (!scripts.includes(want))
      throw new Error(`no script "${want}.md" in ${root} (scripts: ${scripts.join(", ") || "none"})`);
    return want;
  }
  if (scripts.length === 1) return scripts[0];
  throw new Error(
    `${root} has ${scripts.length ? `${scripts.length} scripts (${scripts.join(", ")})` : "no scripts (<name>.md)"}: name one (studio <verb> <name>)`,
  );
}

/** The script of a project: <dir>/script.md (old layout) or <root>/<name>.md (new). */
export function scriptFor(projectDir: string): string {
  if (!isNewLayout(projectDir)) return path.join(projectDir, "script.md");
  return path.join(projectDir, `${currentScript(projectDir)}.md`);
}

/** The project a script belongs to: its folder, which for a new-layout script also makes it the current one. */
export function projectDirOf(scriptPath: string): string {
  const dir = path.dirname(path.resolve(scriptPath));
  if (isNewLayout(dir) && scriptsOf(dir).includes(path.basename(scriptPath, ".md")))
    process.env.STUDIO_SCRIPT ??= path.basename(scriptPath, ".md");
  return dir;
}

/**
 * The brand a project is made in: `brand:` in studio.yaml, or `default` (an old-layout project, or none named). Its
 * theme folder (the project's own, one in $STUDIO_THEMES_DIR, or a built-in: src/theme-dirs.ts, docs/themes.md)
 * holds the Slidev theme, the render presets and the assets (public/: the logo, the sounds, the fonts) that the
 * pipeline links into the project as `brand/`.
 */
export function brandOf(projectDir: string): string {
  if (!isNewLayout(projectDir)) return "default";
  const m = /^brand:\s*["']?([\w-]+)/m.exec(readFileSync(path.join(projectDir, STUDIO_YAML), "utf-8"));
  return m ? m[1] : "default";
}

/**
 * The project's accent colour: `accent:` in studio.yaml (`accent: "#FFC400"`), laid over the theme's accent for
 * the whole project: caption keywords, the spoken word, and anything else drawn in the accent. Undefined when it
 * names none (or the project is an old-layout one).
 */
export function accentOf(projectDir: string): string | undefined {
  if (!isNewLayout(projectDir)) return undefined;
  const m = /^accent:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/m.exec(
    readFileSync(path.join(projectDir, STUDIO_YAML), "utf-8"),
  );
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

/** What a recording is: a camera's picture is graded at render (src/tools/grade.ts), a screen's never. */
export type RecordingKind = "camera" | "screen";

/**
 * studio.yaml's `recordings:` block, each recording named the way a VIDEO line names it, with its kind:
 *
 *   recordings:
 *     launch/head: camera
 *     launch/screen: screen
 *
 * `studio pull` writes a line for each track it brings (the first, the take's recording, `camera`; the others
 * `screen`); a recording added by hand gets one typed. Keyed here by the resolved path (media/launch/head.mp4), as
 * the composition names it. An old-layout project, or a recording not listed, has no kind: nothing is automatic.
 */
export function recordingKinds(projectDir: string): Record<string, RecordingKind> {
  if (!isNewLayout(projectDir)) return {};
  return parseRecordingKinds(readFileSync(path.join(projectDir, STUDIO_YAML), "utf-8"), (name) =>
    resolveMedia(projectDir, name),
  );
}

/** The `recordings:` block of a studio.yaml, names passed through `resolve`. A kind it does not know is an error. */
export function parseRecordingKinds(
  yaml: string,
  resolve: (name: string) => string = (n) => n,
): Record<string, RecordingKind> {
  const out: Record<string, RecordingKind> = {};
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^recordings:\s*(#.*)?$/.test(l));
  if (start < 0) return out;
  for (const raw of lines.slice(start + 1)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\S/.test(line)) break; // the next top-level key
    const m = /^\s+["']?([^"':]+?)["']?:\s*["']?(\w+)["']?\s*$/.exec(line);
    if (!m) continue;
    if (m[2] !== "camera" && m[2] !== "screen")
      throw new Error(`studio.yaml recordings: ${m[1]} is "${m[2]}"; a recording is camera or screen`);
    out[path.normalize(resolve(m[1]))] = m[2];
  }
  return out;
}

/** The cache subfolder a project's generated files go in: the script's name, for a new-layout project. */
export const cacheSubdir = (projectDir: string) => (isNewLayout(projectDir) ? currentScript(projectDir) : "");

const EXTS = ["", ".mp4", ".mov", ".webm", ".m4v", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".wav", ".m4a", ".mp3"];

/**
 * A media name in a new-layout project → its path relative to the root: as written, else under media/, each with
 * the extension optional (a folder, for `stack`, by its name). Anything that doesn't resolve is returned as written (the asset check reports it).
 */
export function resolveMedia(projectDir: string, p: string): string {
  if (!isNewLayout(projectDir) || path.isAbsolute(p) || p.startsWith("~")) return p;
  for (const base of ["", "media"])
    for (const ext of EXTS) {
      const rel = path.join(base, p + ext);
      const abs = path.join(projectDir, rel);
      if (existsSync(abs) && (statSync(abs).isFile() || (ext === "" && statSync(abs).isDirectory()))) return rel;
    }
  // footage that is tracked but not on this machine (its DVC pointer is there, the file is not): name where it
  // would be, so the "missing" message is the real path and can say how to fetch it
  for (const base of ["", "media"])
    for (const ext of EXTS) {
      const rel = path.join(base, p + ext);
      if (existsSync(path.join(projectDir, rel + ".dvc"))) return rel;
    }
  return p;
}

/**
 * Top-level folders a composition never loads from: the deck's source (it is rendered to a video), the renders,
 * locks and notes. A render's public dir leaves them out (publicDirFor in paths.ts), so a file under one resolves at
 * compile and is then missing at render.
 */
export const NOT_PUBLIC = new Set(["deck", "out", "lock", "notes", "node_modules"]);

/** A cue's media path (relative to the project) the render can't load: under a folder the public dir leaves out. */
export function unservedMedia(rel: string): string | undefined {
  if (path.isAbsolute(rel) || rel.startsWith("~")) return undefined;
  const top = path.normalize(rel).split(path.sep)[0];
  return NOT_PUBLIC.has(top) ? top : undefined;
}

/** Throws when a cue names media under a folder the render leaves out, saying where to put it. */
function checkServed(rel: string, verb: string): string {
  const top = unservedMedia(rel);
  if (top)
    throw new Error(
      `${verb}: ${rel} is under ${top}/, which the render doesn't serve (it leaves out ${[...NOT_PUBLIC].join(", ")}). ` +
        `Put the file under media/ and name it from there (a deck's own images stay in deck/public/).`,
    );
  return rel;
}

/** Resolve the media names in a parsed script, and add the implicit deck. */
export function resolveScriptPaths(ast: ScriptAST, projectDir: string): ScriptAST {
  if (!isNewLayout(projectDir)) return ast;
  const r = (p?: string) => (p === undefined ? p : resolveMedia(projectDir, p));
  for (const v of ast.videos) {
    v.src = r(v.src)!;
    v.edits = r(v.edits);
    v.cuts = r(v.cuts);
    v.mask = r(v.mask);
  }
  const deck = path.join(projectDir, "deck", "slides.md");
  if (existsSync(deck) && !ast.videos.some((v) => v.src.endsWith(".md"))) {
    const d: VideoDeclaration = { name: "deck", src: path.join("deck", "slides.md") };
    ast.videos.push(d);
  }
  for (const b of ast.blocks)
    for (const item of b.items) {
      const cues = item.type === "cue" ? [item] : item.cues;
      for (const c of cues) {
        if (c.verb === "collage") {
          // every image before the first key=value
          const parts = c.rawArgs.trim().split(/\s+/);
          const k = parts.findIndex((x) => x.includes("="));
          const n = k < 0 ? parts.length : k;
          c.rawArgs = [
            ...parts.slice(0, n).map((x) => checkServed(resolveMedia(projectDir, x), c.verb)),
            ...parts.slice(n),
          ].join(" ");
        } else if (takesMedia(c.verb)) {
          const m = /^(\S+)(.*)$/s.exec(c.rawArgs.trim());
          if (m && !m[1].includes("=")) c.rawArgs = checkServed(resolveMedia(projectDir, m[1]), c.verb) + m[2];
        }
        c.rawArgs = c.rawArgs.replace(
          new RegExp(`\\b(${MEDIA_ARGS.join("|")})=([^\\s"]+)`, "g"),
          (all, k: string, v: string) =>
            v === "none" ? all : `${k}=${checkServed(resolveMedia(projectDir, v), `${c.verb} ${k}=`)}`,
        );
      }
    }
  return ast;
}

/** Read, parse and resolve a project's script (the current one, in the new layout). */
export function loadScript(projectDir: string): { path: string; content: string; ast: ScriptAST } {
  const file = scriptFor(projectDir);
  const content = readFileSync(file, "utf-8");
  return { path: file, content, ast: resolveScriptPaths(parse(content), projectDir) };
}
