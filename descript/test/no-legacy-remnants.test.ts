import { describe, it, expect } from "vitest";
import { ourText } from "./our-files.js";

// Tombstone for the deleted legacy FST string client (frontend-migration cleanup).
// Fails if any deleted-machinery pattern reappears, so the cleanup can't silently
// regress. Patterns are assembled from fragments so this file never matches itself.
//
// The scanned surfaces are the descript root's cli/, client/, and test/ dirs.

const source = ourText("cli/**", "client/**", "test/**");

// Build patterns at runtime so the literals aren't present in this file's own text.
const DERIVE_LOCAL = "DERIVE" + "_LOCAL";
const SEGMENTS_FETCH = '"/' + "segments";
const UI_LEGACY = "ui=" + "legacy";

/** Files in `dirs` that contain `needle`, excluding this test. */
function offenders(dirs: string[], needle: string): string[] {
  return Object.keys(source).filter((f) => f !== "test/no-legacy-remnants.test.ts" && dirs.some((d) => f.startsWith(`${d}/`)) && source[f].includes(needle));
}

describe("no legacy string-client remnants", () => {
  it(`no ${DERIVE_LOCAL} rollback flag in client/`, () => {
    expect(offenders(["client"], DERIVE_LOCAL)).toEqual([]);
  });

  it(`nothing fetches the deleted /segments route (client/, test/, cli/)`, () => {
    expect(offenders(["client", "test", "cli"], SEGMENTS_FETCH)).toEqual([]);
  });

  it(`no ${UI_LEGACY} references in cli/, client/, test/`, () => {
    expect(offenders(["cli", "client", "test"], UI_LEGACY)).toEqual([]);
  });

  it("the page's HTML is trimmed to the chrome shell (< 400 lines)", () => {
    const lines = source["cli/fst-html.ts"].split("\n").length;
    expect(lines).toBeLessThan(400);
  });
});
