import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DECK_RUNTIME, linkRuntime, runtimeHash } from "../src/deck/runtime";

const installed = fs.existsSync(path.join(DECK_RUNTIME, "node_modules", "@slidev", "cli"));

describe.skipIf(!installed)("deck runtime", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "deck-runtime-"));

  it("links the shared node_modules into a deck that has none", () => {
    const dir = tmp();
    expect(linkRuntime(dir)).toBe(true);
    const nm = path.join(dir, "node_modules");
    expect(fs.lstatSync(nm).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(nm)).toBe(fs.realpathSync(path.join(DECK_RUNTIME, "node_modules")));
    expect(linkRuntime(dir)).toBe(true); // idempotent
  });

  it("leaves a deck's own node_modules alone", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "node_modules"));
    expect(linkRuntime(dir)).toBe(false);
    expect(fs.lstatSync(path.join(dir, "node_modules")).isDirectory()).toBe(true);
  });

  it("hashes the add-on and themes", () => {
    expect(runtimeHash()).toMatch(/^[0-9a-f]{16}$/);
  });
});
