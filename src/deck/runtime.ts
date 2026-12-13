// The one Slidev install every deck builds with: studio/deck/ (package.json + node_modules), which also holds the
// Studio add-on (deck/addon, `addons: [studio]`) and the built-in theme (deck/themes/default, `theme: studio`).
//
// A deck folder is just source. Slidev resolves its theme, add-ons and Vue from the deck's own node_modules, so a
// deck with none gets a symlink to the shared one (gitignored as `node_modules`). A deck with a real node_modules
// of its own (the older decks) is left alone and builds with that. A link left by another Studio checkout (a project
// that moved to a new pin) is re-pointed at this one.
//
// A deck that names a theme from outside Studio (the project's own, or one in $STUDIO_THEMES_DIR; docs/themes.md)
// gets a composed runtime instead: a folder in the cache with a link to every package of the shared install and a
// copy of each outside theme as slidev-theme-<name>. A copy, because the bundler resolves a theme's imports from
// its real path, and only the copy has Slidev's packages beside it.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOOK_FILE, outsideDeckThemes, themeHash } from "../theme-dirs";

export const DECK_RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../deck");
const RUNTIME_MODULES = path.join(DECK_RUNTIME, "node_modules");

const cacheRoot = () => process.env.STUDIO_CACHE ?? path.join(os.homedir(), ".studio-cache");
/** Composed runtimes: <cache>/deck-runtimes/<key>/node_modules */
const COMPOSED = "deck-runtimes";
const STAMP = ".studio-theme-hash";

/**
 * The node_modules a deck folder builds with: the shared install, or, when its decks name themes from outside
 * Studio, a composed one holding those themes too (made or refreshed here).
 */
function runtimeModulesFor(themes: Record<string, string>): string {
  const names = Object.keys(themes).sort();
  if (names.length === 0) return RUNTIME_MODULES;
  const key = crypto
    .createHash("sha256")
    .update(fs.realpathSync(RUNTIME_MODULES))
    .update(names.map((n) => `${n}=${themes[n]}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
  const nm = path.join(cacheRoot(), COMPOSED, key, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  const pkgOf = (n: string) => `slidev-theme-${n}`;
  const mine = new Set(names.map(pkgOf));
  // every package of the shared install, by link (scoped folders whole); a package the install has since dropped goes
  const want = new Set(fs.readdirSync(RUNTIME_MODULES).filter((e) => !mine.has(e)));
  for (const e of fs.readdirSync(nm)) {
    if (mine.has(e) || want.has(e)) continue;
    fs.rmSync(path.join(nm, e), { recursive: true, force: true });
  }
  for (const e of want) {
    const link = path.join(nm, e);
    const target = path.join(RUNTIME_MODULES, e);
    let cur: string | undefined;
    try {
      cur = fs.readlinkSync(link);
    } catch {
      cur = undefined;
    }
    if (cur === target) continue;
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(target, link);
  }
  for (const n of names) {
    const dest = path.join(nm, pkgOf(n));
    const hash = themeHash(themes[n]);
    let have: string | undefined;
    try {
      have = fs.readFileSync(path.join(dest, STAMP), "utf-8");
    } catch {
      have = undefined;
    }
    if (have === hash) continue;
    // copied beside and swapped in, so a build running now never sees half a theme
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.cpSync(themes[n], tmp, {
      recursive: true,
      dereference: true,
      mode: fs.constants.COPYFILE_FICLONE,
      filter: (src) => !/^(node_modules|\.git|\.dvc)$/.test(path.basename(src)) && !src.endsWith(".dvc"),
    });
    // a theme folder with no package.json name of its own still has to be the package the deck asks for
    const pkgFile = path.join(tmp, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf-8")) as Record<string, unknown>;
    if (pkg.name !== pkgOf(n)) fs.writeFileSync(pkgFile, JSON.stringify({ ...pkg, name: pkgOf(n) }, null, 2));
    fs.writeFileSync(path.join(tmp, STAMP), hash);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
  }
  return nm;
}

/** Whether a path is a Studio runtime's node_modules: a checkout's deck/node_modules, or a composed one. */
function isStudioRuntime(nm: string): boolean {
  if (path.basename(nm) !== "node_modules") return false;
  const parent = path.dirname(nm);
  return path.basename(parent) === "deck" || path.basename(path.dirname(parent)) === COMPOSED;
}

/**
 * Give a deck with no node_modules the shared one (or a composed one, when its decks name outside themes). Returns
 * whether the deck builds with Studio's runtime.
 */
export function linkRuntime(deckDir: string): boolean {
  const nm = path.join(deckDir, "node_modules");
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(nm);
  } catch {
    st = undefined;
  }
  if (st && !st.isSymbolicLink()) return false;
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(path.dirname(p), fs.readlinkSync(p));
    }
  };
  // a link to something that is no Studio runtime is the deck's own business
  if (st && !isStudioRuntime(real(nm))) return false;
  if (!fs.existsSync(path.join(RUNTIME_MODULES, "@slidev", "cli")))
    throw new Error(`deck runtime not installed: run \`npm install\` in ${DECK_RUNTIME}`);
  const target = runtimeModulesFor(outsideDeckThemes(deckDir));
  // a link to another Studio checkout's runtime (the project was last built by a different version, pinned or
  // dev), or to a runtime with other themes: this run builds with its own add-on and themes, so re-point it
  if (st && real(nm) !== fs.realpathSync(target)) {
    fs.unlinkSync(nm);
    st = undefined;
  }
  if (!st) fs.symlinkSync(target, nm);
  return true;
}

/**
 * What a deck folder's runtime contributes to a render: the shared runtime, and each outside theme its decks name.
 * Part of the deck's hash, so editing a theme rebuilds and re-captures the decks that use it, wherever it lives.
 */
export function deckRuntimeHash(deckDir: string): string {
  const themes = outsideDeckThemes(deckDir);
  const names = Object.keys(themes).sort();
  if (names.length === 0) return runtimeHash();
  const h = crypto.createHash("sha256").update(runtimeHash());
  for (const n of names) h.update(`${n}=${themeHash(themes[n])}`);
  return h.digest("hex").slice(0, 16);
}

let memo: string | undefined;
/**
 * What the shared runtime contributes to a render: the add-on, the built-in themes and the installed versions.
 * Part of every runtime deck's hash (through deckRuntimeHash), so editing the add-on rebuilds and re-captures the
 * decks that use it.
 */
export function runtimeHash(): string {
  if (memo) return memo;
  const h = crypto.createHash("sha256");
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || e.name === "node_modules" || e.name === LOOK_FILE) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) h.update(path.relative(DECK_RUNTIME, p)).update(fs.readFileSync(p));
    }
  };
  walk(path.join(DECK_RUNTIME, "addon"));
  walk(path.join(DECK_RUNTIME, "themes"));
  h.update(fs.readFileSync(path.join(DECK_RUNTIME, "package-lock.json")));
  memo = h.digest("hex").slice(0, 16);
  return memo;
}
