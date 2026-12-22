/**
 * globals-as-found.ts — a test file that shares its worker leaves the globals as it found them
 * (vitest setupFiles of the "shared" project, vitest.config.ts).
 *
 * The files that replace a global on purpose are found by reading them (patches-globals.ts) and run
 * alone. One that slips past that would change what the next file in its worker sees, and which file
 * that is differs from run to run. So the file that did it fails here instead.
 */
import { afterAll, expect, vi } from "vitest";
import fs from "node:fs";

const WATCHED: Record<string, object> = { globalThis, process, console, Math, Date, JSON, crypto: globalThis.crypto, performance, fs };
/** not a test's doing: the test runner's own state, and the hook client/store.ts sets when it loads */
const RUNNERS = /^globalThis\.(__vitest|__coverage|__state$)|^process\.(_|title$|report$|exitCode$|env$|argv$)/;

function globals(): Map<string, unknown> {
  const found = new Map<string, unknown>();
  for (const [name, object] of Object.entries(WATCHED)) {
    // the prototype too: crypto's functions are there, and a replaced one hides it from the object itself
    for (const o of [Object.getPrototypeOf(object) as object, object]) {
      for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) {
        // node defines some globals on first use, and turns the getter into the value then: only a
        // plain value is compared, and a getter counts as not there
        if (!RUNNERS.test(`${name}.${key}`) && !d.get) found.set(`${name}.${key}`, d.value as unknown);
      }
    }
  }
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("VITEST")) found.set(`process.env.${key}`, value);
  found.set("crypto", globalThis.crypto);
  found.set("process.argv", process.argv.join(" "));
  found.set("process.exitCode", process.exitCode);
  found.set("process.cwd()", process.cwd());
  return found;
}

/** node's own globals, there from the start as getters */
const NODES = new Set(Object.getOwnPropertyNames(globalThis).map((k) => `globalThis.${k}`));
const before = globals();

// registered before the file's own hooks, so it runs after them
afterAll(() => {
  vi.restoreAllMocks(); // as vitest does after each file
  const after = globals();
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => !Object.is(before.get(k), after.get(k)) && !(NODES.has(k) && !before.has(k)));
  expect(changed, "this file leaves these globals changed for the next file in its worker: put them back, or add the way it changes them to test/setup/patches-globals.ts, which gives it a worker of its own").toEqual([]);
});
