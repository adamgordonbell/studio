import { describe, expect, it } from "vitest";
import { describeChange, keepLines, setSyncedHead } from "../cli/sync-edits.js";

describe("sync-edits helpers", () => {
  it("compares cuts by their keep ranges, not the comments (which carry a sync time)", () => {
    const a = "# edits: keeps\n# Synced at 2026-03-20\n\n0-1000\n2000-3000\n";
    const b = "# edits: keeps\n# Synced at 2026-11-17\n\n0-1000\n2000-3000\n";
    expect(keepLines(a)).toEqual(keepLines(b));
    expect(keepLines(a)).toEqual(["0-1000", "2000-3000"]);
  });

  it("describes a change by kept pieces and total length", () => {
    expect(describeChange(["0-1000"], ["0-1000", "2000-62000"])).toBe("1 → 2 kept pieces, 0:01.0 → 1:01.0");
    expect(describeChange(["0-59960"], ["0-599960"])).toBe("1 → 1 kept pieces, 1:00.0 → 10:00.0");
  });

  it("reads a keep that says when it plays: its move is a change, its length is the range's", () => {
    expect(keepLines("# edits: keeps\n0-1000 # at 5000\n")).toEqual(["0-1000 # at 5000"]);
    expect(describeChange(["0-1000 # at 5000"], ["0-1000 # at 7000"])).toBe("1 → 1 kept pieces, 0:01.0 → 0:01.0");
  });

  it("records the synced head in project.yaml, replacing an old one and leaving the rest", () => {
    const yaml = 'descript:\n  projectId: abc\n  compositionName: "long 2"\n';
    const once = setSyncedHead(yaml, "ref1");
    expect(once).toBe('descript:\n  syncedHead: ref1\n  projectId: abc\n  compositionName: "long 2"\n');
    expect(setSyncedHead(once, "ref2")).toBe(once.replace("ref1", "ref2"));
  });
});
