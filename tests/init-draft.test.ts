import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { draftScript } from "../src/compiler/init";

describe("draftScript", () => {
  let dir: string;
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves an existing script.md alone (re-running init after a re-recorded host)", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "init-draft-"));
    const script = path.join(dir, "script.md");
    writeFileSync(script, "VIDEO main main.mp4\n\nHand-written.\n");
    // No transcript and no API key here: reaching either would throw.
    await draftScript(dir, "main.mp4", []);
    expect(readFileSync(script, "utf-8")).toBe("VIDEO main main.mp4\n\nHand-written.\n");
  });
});
