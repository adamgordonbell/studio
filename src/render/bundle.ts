// The renderer's webpack bundle, built once and kept. Remotion bundles src/renderer on every render, clip and
// still (~1.7 s of a ~3 s start, once per process of a sharded render); the bundle only changes when the code
// does. So it is built with `remotion bundle` into <cache>/bundles/<key>/, where the key is a hash of everything
// it could be made from, and each project gets a copy with `public` linked to its own files.
//
// STUDIO_BUNDLE_CACHE=0 turns this off: Remotion bundles from source each time, as before.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

/** A bundle no render has used for this long is removed when a new one is built. */
const STALE_MS = 7 * 86_400_000;

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/**
 * What the bundle is made from, hashed: every file under src/ (the renderer imports from all over it, and
 * hashing the lot is 2 MB), the installed packages (package-lock.json) and the Remotion config, which can change
 * webpack's (the render box writes its own). A change to any of them is a new bundle.
 */
export function bundleKey(root: string): string {
  const hash = createHash("md5");
  const extra = ["package-lock.json", "remotion.config.ts", "tsconfig.json"].map((f) => path.join(root, f));
  for (const f of [...filesUnder(path.join(root, "src")), ...extra.filter((f) => existsSync(f))]) {
    hash.update(path.relative(root, f)).update("\0").update(readFileSync(f)).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

const bundlesDir = (env: NodeJS.ProcessEnv) =>
  path.join(env.STUDIO_CACHE ?? path.join(os.homedir(), ".studio-cache"), "bundles");

/** Move a finished folder into place; if another process got there first, keep theirs. */
function land(tmp: string, dest: string): void {
  try {
    renameSync(tmp, dest);
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    if (!existsSync(path.join(dest, "index.html"))) throw new Error(`could not write ${dest}`);
  }
}

/**
 * The folder to render from in place of src/renderer/index.ts: the built bundle, serving `publicDir` as its
 * public folder. null with STUDIO_BUNDLE_CACHE=0. `root` is the Studio checkout.
 */
export function rendererBundle(publicDir: string, root: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.STUDIO_BUNDLE_CACHE === "0") return null;
  const dir = bundlesDir(env);
  const key = bundleKey(root);
  const built = path.join(dir, key);
  const now = new Date();

  if (!existsSync(path.join(built, "index.html"))) {
    mkdirSync(dir, { recursive: true });
    const tmp = `${built}.partial-${process.pid}`;
    // an empty public folder: without one Remotion copies the checkout's own public/ into the bundle
    const empty = path.join(dir, "empty-public");
    mkdirSync(empty, { recursive: true });
    console.log("Bundling the renderer (once per code change)...");
    const args = ["bundle", "src/renderer/index.ts", `--out-dir=${tmp}`, `--public-dir=${empty}`];
    execFileSync("node_modules/.bin/remotion", args, {
      cwd: root,
      stdio: ["ignore", "ignore", "inherit"],
    });
    land(tmp, built);
    // bundles of code that is gone: anything else here that nothing has rendered from in a week
    for (const name of readdirSync(dir)) {
      const other = path.join(dir, name);
      if (name !== "empty-public" && !name.startsWith(key) && now.getTime() - statSync(other).mtimeMs > STALE_MS)
        rmSync(other, { recursive: true, force: true });
    }
  }
  utimesSync(built, now, now);

  // The project's own copy: Remotion serves <bundle>/public, and two projects rendering at once each need theirs.
  const view = path.join(dir, `${key}-${createHash("md5").update(path.resolve(publicDir)).digest("hex").slice(0, 12)}`);
  if (!existsSync(path.join(view, "index.html"))) {
    const tmp = `${view}.partial-${process.pid}`;
    cpSync(built, tmp, { recursive: true });
    rmSync(path.join(tmp, "public"), { recursive: true, force: true });
    symlinkSync(path.resolve(publicDir), path.join(tmp, "public"));
    land(tmp, view);
  }
  utimesSync(view, now, now);
  return view;
}
