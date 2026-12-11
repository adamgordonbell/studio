import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { isEntryPoint } from "../src/cli";

const root = path.resolve(__dirname, "..");

describe("motion CLI entry", () => {
  it("does nothing on import: main runs only when cli.ts is the script Node started", () => {
    // this test imported src/cli.ts and got here: no usage() exit, no dispatch
    expect(isEntryPoint(new URL("file:///" + path.join(root, "src/cli.ts")).href, __filename)).toBe(false);
    expect(isEntryPoint("file:///no/such/file.ts", "/no/such/script.ts")).toBe(false);
    expect(isEntryPoint(new URL("file://" + path.join(root, "src/cli.ts")).href, path.join(root, "src/cli.ts"))).toBe(
      true,
    );
  });

  it("prints usage and exits 0 as a script with no command", () => {
    const r = spawnSync("npx", ["tsx", "src/cli.ts"], { cwd: root, encoding: "utf-8", timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Motion Script CLI");
    expect(r.stdout).toContain("motion render <example>");
  });
});
