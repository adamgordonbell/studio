/**
 * app-oracle.ts — the Descript app's own `Documents.validate`, for checking our port of it
 * (lib/app-validate.ts) against.
 *
 * None of the app's code is in this repository. DESCRIPT_APP_BUNDLES names a folder holding a
 * copy of one web build's `bundles/*.js` (copy it out of `reference/` first; nothing here writes
 * to it). The chunks are webpack's: each pushes a table of modules, and `validate` needs about
 * 630 of them, none of which reaches the network or the page. Loading takes about 0.2 s.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import type { DescriptDocument } from "../lib/types.js";

type Exports = Record<string, unknown>;
interface Module {
  exports: Exports;
  children: unknown[];
}
type Factory = (this: Exports, m: Module, e: Exports, r: unknown) => void;

export const APP_BUNDLES = process.env.DESCRIPT_APP_BUNDLES;

/** `Documents.validate` in build 157.0.13. A new build renumbers its modules. */
const VALIDATE = { module: 695141, name: "tf" };

function webpackRequire(dir: string): (id: number) => Exports {
  const factories: Record<number, Factory> = {};
  const chunks = { push: (c: [unknown, Record<number, Factory>]) => Object.assign(factories, c[1]) };
  Object.assign(globalThis, { self: globalThis, webpackChunkdescript_web: chunks });
  for (const f of readdirSync(dir)) {
    if (f.endsWith(".js") && !f.startsWith("runtime")) vm.runInThisContext(readFileSync(join(dir, f), "utf8"), { filename: f });
  }
  const loaded = new Map<number, Module>();
  const define = (e: Exports, getters: Record<string, () => unknown>) => {
    for (const k of Object.keys(getters)) if (!Object.hasOwn(e, k)) Object.defineProperty(e, k, { enumerable: true, get: getters[k] });
  };
  const r = (id: number): Exports => {
    const have = loaded.get(id);
    if (have) return have.exports;
    if (!factories[id]) throw new Error(`the app bundles have no module ${id}`);
    const m: Module = { exports: {}, children: [] };
    loaded.set(id, m);
    factories[id].call(m.exports, m, m.exports, r);
    return m.exports;
  };
  Object.assign(r, {
    m: factories,
    c: {},
    d: define,
    o: (o: object, k: string) => Object.hasOwn(o, k),
    r: (e: Exports) => Object.defineProperty(e, "__esModule", { value: true }),
    n: (e: Exports | undefined) => {
      const get = e?.__esModule ? () => e.default : () => e;
      define(get as unknown as Exports, { a: get });
      return get;
    },
    g: globalThis,
    nmd: (m: Module) => m,
    hmd: (m: Module) => m,
    t: (v: unknown) => v,
    e: () => Promise.resolve(),
    O: () => {},
    p: "/",
  });
  return r;
}

let validate: ((doc: DescriptDocument) => unknown) | undefined;

/** The app's verdict: undefined when it accepts the document, else the error it throws. */
export function appVerdict(doc: DescriptDocument): string | undefined {
  if (!APP_BUNDLES) throw new Error("DESCRIPT_APP_BUNDLES is not set");
  validate ??= webpackRequire(APP_BUNDLES)(VALIDATE.module)[VALIDATE.name] as typeof validate;
  try {
    // The app keeps what it worked out per project id and clip id: a new id is a clean slate.
    // Its caches also hang on the objects themselves, so it gets its own copy.
    validate!({ ...structuredClone(doc), projectId: randomUUID() });
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}
