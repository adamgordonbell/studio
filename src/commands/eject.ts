// `motion eject <example> <dest>`: a standalone Remotion project that renders this video with no
// Studio, script, transcript or anchors. Everything the compiler worked out (word times, pads, beats,
// PiP corners, transitions) is baked into src/composition.ts as frame-exact times in ms; the renderer
// components are copied as they are; every file the video plays is copied into public/media/ under
// a readable name. Someone can then `npm install && npx remotion studio`, tweak, and render.
//
// What's lost: re-timing to a new recording (the times are numbers now) and every later Studio fix
// (the renderer is a copy). Kit graphics come as their rendered files.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { ensurePipeline } from "./pipeline";

const STUDIO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Resolve a relative import the way the bundler does: the file, with an extension, or its index. */
function resolveImport(fromFile: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const c of [base, ...[".ts", ".tsx", "/index.ts", "/index.tsx"].map((e) => base + e)])
    if (existsSync(c) && statSync(c).isFile()) return c;
  return undefined;
}

/**
 * The renderer and every Studio module it reaches through relative imports, as paths relative to
 * Studio's root. Followed, not listed, so a new import in the renderer can't leave an eject broken.
 */
export function rendererFiles(): string[] {
  const seen = new Set<string>();
  const queue: string[] = [];
  const add = (abs: string): void => {
    if (!seen.has(abs)) {
      seen.add(abs);
      queue.push(abs);
    }
  };
  const walk = (dir: string): void => {
    for (const n of readdirSync(dir)) {
      const p = path.join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else add(p);
    }
  };
  walk(path.join(STUDIO, "src", "renderer"));
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined) break;
    if (!/\.tsx?$/.test(file)) continue;
    for (const m of readFileSync(file, "utf-8").matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const dep = resolveImport(file, m[1]);
      if (!dep) throw new Error(`eject: ${path.relative(STUDIO, file)} imports ${m[1]}, which doesn't resolve`);
      add(dep);
    }
  }
  return [...seen].map((f) => path.relative(STUDIO, f)).sort();
}

const fmt = (ms: number): string => {
  const s = ms / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
};

/** A readable, unique file name for a media file the composition plays. */
function nameFor(rel: string, taken: Set<string>): string {
  let name = path.basename(rel);
  // out/graphics/<id>-<hash>.webm → <id>.webm unless two takes of one graphic are in the video
  name = name.replace(/-[0-9a-f]{12}(\.\w+)$/, "$1");
  const ext = path.extname(name);
  const stem = name.slice(0, -ext.length || undefined);
  for (let i = 2; taken.has(name); i++) name = `${stem}-${i}${ext}`;
  taken.add(name);
  return name;
}

/** Every bare package a file imports (`from "remotion"`, `from "@remotion/x/y"` → @remotion/x). */
function importedPackages(dir: string): Set<string> {
  const pkgs = new Set<string>();
  const walk = (p: string): void => {
    if (statSync(p).isDirectory()) {
      for (const n of readdirSync(p)) walk(path.join(p, n));
      return;
    }
    if (!/\.(tsx?|jsx?)$/.test(p)) return;
    for (const m of readFileSync(p, "utf-8").matchAll(/from\s+["']([^."'][^"']*)["']/g)) {
      const parts = m[1].split("/");
      pkgs.add(m[1].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
    }
  };
  walk(dir);
  for (const builtin of ["node:fs", "node:path"]) pkgs.delete(builtin);
  return pkgs;
}

function installedVersion(pkg: string): string {
  const p = path.join(STUDIO, "node_modules", pkg, "package.json");
  if (!existsSync(p)) throw new Error(`eject: the renderer imports ${pkg}, which isn't installed in Studio`);
  return (JSON.parse(readFileSync(p, "utf-8")) as { version: string }).version;
}

export interface EjectResult {
  dest: string;
  media: number;
  mediaBytes: number;
}

export function cmdEject(example: string, destArg: string | undefined): EjectResult {
  if (!destArg) throw new Error("usage: motion eject <example> <dest>");
  const dest = path.resolve(destArg);
  if (existsSync(dest) && readdirSync(dest).length > 0) throw new Error(`eject: ${dest} isn't empty`);

  // compile, so the times are current; it copies the recordings, so it makes no proxies
  const { projectDir, timelinePath } = ensurePipeline(example, { reads: "recording" });
  const composition = JSON.parse(readFileSync(timelinePath, "utf-8")) as {
    name?: string;
    durationMs: number;
    width: number;
    height: number;
    renderScale?: number;
    layers: { name: string; entries?: { startMs: number; endMs: number; component: string; props?: unknown }[] }[];
  };

  // 1. Code: the renderer and what it imports, at the same paths, so its imports resolve unchanged.
  mkdirSync(dest, { recursive: true });
  for (const rel of rendererFiles()) {
    mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    copyFileSync(path.join(STUDIO, rel), path.join(dest, rel));
  }

  // 2. Media: every string in the composition that names a file under the project, copied and renamed.
  const taken = new Set<string>();
  const renamed = new Map<string, string>();
  let mediaBytes = 0;
  mkdirSync(path.join(dest, "public", "media"), { recursive: true });
  const rewrite = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v.length > 300 || v.includes("\n")) return v;
      const abs = path.resolve(projectDir, v);
      if (!abs.startsWith(projectDir + path.sep) || !existsSync(abs) || !statSync(abs).isFile()) return v;
      let out = renamed.get(abs);
      if (!out) {
        out = `media/${nameFor(v, taken)}`;
        copyFileSync(abs, path.join(dest, "public", out));
        mediaBytes += statSync(abs).size;
        renamed.set(abs, out);
      }
      return out;
    }
    if (Array.isArray(v)) return v.map(rewrite);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rewrite(x)]));
    return v;
  };
  const baked = rewrite(composition) as typeof composition;

  // 3. The composition as a TS module: one entry per block, its time range and what it shows in a comment.
  const show = (e: { component: string; props?: unknown }): string => {
    const src = (e.props as { src?: string } | undefined)?.src;
    return src ? `${e.component} ${path.basename(src)}` : e.component;
  };
  const { layers, ...head } = baked;
  const ind = (s: string, n: number): string => s.replace(/\n/g, "\n" + " ".repeat(n));
  const layerText = layers
    .map((l) => {
      const { entries = [], ...meta } = l;
      const metaText = JSON.stringify(meta).slice(1, -1);
      const entryText = entries
        .map(
          (e) => `      // ${fmt(e.startMs)}–${fmt(e.endMs)}  ${show(e)}\n      ${ind(JSON.stringify(e, null, 2), 6)},`,
        )
        .join("\n");
      return `    {\n      ${metaText},\n      entries: [\n${ind(entryText, 2)}\n      ],\n    },`;
    })
    .join("\n");
  const headText = Object.entries(head)
    .map(([k, v]) => `  ${k}: ${ind(JSON.stringify(v, null, 2), 2)},`)
    .join("\n");
  writeFileSync(
    path.join(dest, "src", "composition.ts"),
    `// The video, as Studio compiled it: every time is in ms from the start (30 fps), every file is in
// public/. Edit and re-render; nothing here is derived from anything else. Layers draw in zIndex
// order; an entry plays from startMs to endMs. Generated by \`motion eject\` from
// ${path.relative(path.dirname(STUDIO), projectDir) || projectDir} on ${new Date().toISOString().slice(0, 10)}.
export const composition = {
${headText}
  layers: [
${layerText}
  ],
};
`,
  );

  // 4. The Remotion entry: one composition, "Video", with the baked props.
  writeFileSync(
    path.join(dest, "src", "index.ts"),
    `import { registerRoot } from "remotion";
import { Root } from "./Root";

registerRoot(Root);
`,
  );
  const scale = baked.renderScale ?? 1;
  writeFileSync(
    path.join(dest, "src", "Root.tsx"),
    `import React from "react";
import { Composition } from "remotion";
import { CompositionVideo } from "./renderer/CompositionRenderer";
import { composition } from "./composition";

const FPS = 30;

export const Root: React.FC = () => (
  <Composition
    id="Video"
    component={CompositionVideo as unknown as React.FC<typeof composition>}
    fps={FPS}
    durationInFrames={Math.ceil((composition.durationMs / 1000) * FPS)}
    width={composition.width}
    height={composition.height}
    defaultProps={composition}
  />
);
`,
  );

  // 5. package.json pinned to the versions Studio renders with; tsconfig; a README.
  const deps = Object.fromEntries(
    [...importedPackages(path.join(dest, "src")), "@remotion/cli", "react-dom"]
      .sort()
      .map((p) => [p, installedVersion(p)]),
  );
  const devDeps = Object.fromEntries(["typescript", "@types/react"].map((p) => [p, installedVersion(p)]));
  const slug = path
    .basename(dest)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-");
  const renderFlag = scale !== 1 ? ` --scale=${scale}` : "";
  writeFileSync(
    path.join(dest, "package.json"),
    JSON.stringify(
      {
        name: slug,
        private: true,
        type: "module",
        scripts: {
          studio: "remotion studio src/index.ts",
          render: `remotion render src/index.ts Video out/video.mp4${renderFlag}`,
          typecheck: "tsc --noEmit",
        },
        dependencies: deps,
        devDependencies: devDeps,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    path.join(dest, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          module: "esnext",
          moduleResolution: "bundler",
          target: "es2022",
          jsx: "react-jsx",
          lib: ["es2022", "dom"],
          strict: true,
          skipLibCheck: true,
          esModuleInterop: true,
          isolatedModules: true,
          noEmit: true,
        },
        include: ["src"],
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(dest, ".gitignore"), "node_modules/\nout/\n");
  const name = composition.name ?? path.basename(projectDir);
  writeFileSync(
    path.join(dest, "README.md"),
    `# ${name}

A standalone Remotion project for this video. ${fmt(composition.durationMs)} long, ${composition.width}x${composition.height}${scale !== 1 ? `, rendered at ${scale}x` : ""}.

\`\`\`
npm install
npm run studio      # Remotion Studio: scrub, preview, tweak
npm run render      # → out/video.mp4
\`\`\`

## What's where

- \`src/composition.ts\`: the whole edit. Layers (video, shots, overlays, the picture-in-picture, transitions) with entries that each play from \`startMs\` to \`endMs\` (ms from the start; 30 fps). The comment above each entry gives its time range and file. Change a time, a file, a PiP corner (\`pos\`), text; save; Studio reloads.
- \`public/media/\`: every file the video plays. Swap one by replacing the file under the same name, or point an entry's \`src\` at a new one.
- \`src/renderer/\`: the components that draw each kind of entry (shot, overlay, pip, card, …). Ordinary React/Remotion.

## Good to know

- Times are absolute. Moving one entry doesn't move the others: if you lengthen a shot, push the entries after it yourself.
- Videos play from \`sourceStartMs\` (when set) into their file; \`durationMs\` on a shot is how long it plays.
- Graphics (side panels, code walkthroughs, end cards) are finished video files here. Their wording and step timing live in the project that made them, not in this one.
- The audio is the \`audio\` layer's file. A new voiceover means re-timing entries by hand.

Exported with Studio's \`motion eject\` on ${new Date().toISOString().slice(0, 10)}.
`,
  );

  let studioCommit = "";
  try {
    studioCommit = execSync("git rev-parse --short HEAD", { cwd: STUDIO, encoding: "utf-8" }).trim();
  } catch {
    // not a git checkout
  }
  console.log(
    `Ejected to ${dest}: ${renamed.size} media files (${(mediaBytes / 1e6).toFixed(0)} MB), renderer${studioCommit ? ` @ ${studioCommit}` : ""}.\n` +
      `  cd ${dest} && npm install && npm run studio`,
  );
  return { dest, media: renamed.size, mediaBytes };
}
