/**
 * The whole build on fixture episodes, held to a stored result: every line's outcome and every
 * clip's edges, in test/build-composition/golden-build/<name>.txt. A change that means to move
 * a clip rewrites the files (UPDATE_GOLDEN=1) and its diff says which clips moved.
 *
 * `sha` lines cover what the text leaves out: the log, the report and counts, the raw edits (full
 * precision) and the assembly check.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Edit } from "../../lib/store/types.js";
import { WHOLE } from "../ui-edit-slice.js";
import { BUILDS, emit, locateBuild, type BuildName, type EdgeMode } from "./build-fixture.js";

const DIR = join(__dirname, "golden-build");
const sha = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex").slice(0, 16);
const t = (n: number | undefined) => (n === undefined ? "-" : n.toFixed(3));

async function build(ep: BuildName): Promise<string> {
  const log: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void log.push(a.join(" ")));
  try {
    const loaded = await locateBuild(ep);
    const { segments, located } = loaded;
    const out = [`# ${ep}: ${segments.length} segments`, `sha log ${sha(log.join("\n"))}`, `sha stats ${sha(located.stats)}`, "", "## lines"];
    for (const r of located.stats.report!) {
      out.push([r.disposition, r.path ?? r.unplaced?.kind, t(r.startTime), t(r.endTime), t(r.trimmedTo), r.speaker, r.text.slice(0, 40)].join(" | "));
    }
    const refs = [...new Set([...located.speakerMapping.values()].map((r) => r.mediaRefId))];
    for (const mode of ["labels", "level", "words"] satisfies EdgeMode[]) {
      const { edits, provenance, assembly } = emit(loaded, mode);
      const add = edits[0] as Extract<Edit, { type: "addComposition" }>;
      out.push("", `## clips: ${mode}`, `sha edits ${sha(edits)}`, `sha assembly ${sha(assembly)}`, `markers ${add.markers!.map((m) => m.tauIndex).join(" ")}`);
      for (const c of add.specs) {
        const lines = provenance.get(c)!.map((s) => segments.indexOf(s)).join("+");
        out.push(c.mediaRefId ? `${lines} | ${refs.indexOf(c.mediaRefId)} ${t(c.offset)} ${t(c.offset! + c.duration!)}` : `${lines} | text ${c.text!.slice(0, 30).trim()}`);
      }
    }
    return out.join("\n") + "\n";
  } finally {
    spy.mockRestore();
  }
}

describe("a whole build of a fixture episode", () => {
  for (const ep of BUILDS) {
    // the shortest in every run, the others in the exactness tier
    it.runIf(WHOLE || ep === "116-tape")(`${ep}: the stored lines and clips`, async () => {
      const got = await build(ep);
      const file = join(DIR, `${ep}.txt`);
      if (process.env.UPDATE_GOLDEN || !existsSync(file)) {
        mkdirSync(DIR, { recursive: true });
        writeFileSync(file, got);
      }
      expect(got).toBe(readFileSync(file, "utf8"));
    }, 120_000);
  }
});
