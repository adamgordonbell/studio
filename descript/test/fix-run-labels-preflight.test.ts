/**
 * fix-run-labels-preflight.test.ts — `fix-run` checks, before any op runs, that the ops which
 * label the project first can.
 *
 * `remove-fillers`, `silence-fillers` and `resolve-slivers` call `ensureLabels`, which runs the
 * tiler (and for the filler ops the imprint pass) in the labels' Python environment for any
 * track whose labeling is not current. With the environment missing, a run died in the middle
 * with a bare `spawnSync … ENOENT`, after the ops before it had done their work. Now the
 * command's preflight (cli/fix-run.ts `labelsPreflight`) refuses those ops up front with a plain
 * reason, the rest of the run goes on, and the exit code is the one for a refused op (3).
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { silence, specs, tick } from "./fix-run-helpers.js";
import { tierRolledUp as start } from "./ui-edit-slice.js";
import { runFixes, fixRunExitCode, FIX_RUN_EXIT, type Checker } from "../lib/fst/fix-run.js";
import { labelsNeedPython } from "../cli/ensure-labels.js";
import { labelsPreflight } from "../cli/fix-run.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { labelSlug } from "../lib/labels.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "labels-preflight-"));
  dirs.push(d);
  return d;
};

describe("which ops need the labels' Python environment", () => {
  it("none when it is there; with it missing, the labelling ops on a project with no labeling", () => {
    const p = start();
    const id = "labels-preflight-test-no-such-project";
    expect(labelsPreflight(p, ["remove-fillers", "silence"], id, true)).toEqual({});
    const out = labelsPreflight(p, ["remove-fillers", "silence-fillers", "resolve-slivers", "remove-continuers", "silence"], id, false);
    expect(out["resolve-slivers"]).not.toContain("fillers");
    expect(Object.keys(out).sort()).toEqual(["remove-fillers", "resolve-slivers", "silence-fillers"]);
    expect(out["remove-fillers"]).toMatch(/^needs the labels' Python environment to label ".+" \(and score their fillers\), and they cannot run here: uv .* is not installed and there is no python\/\.venv \(see descript\/README\.md\)$/);
  });

  it("not for a track whose labeling is current; the imprint pass is its own need", () => {
    const p = start();
    const dir = tmp();
    // write each speaker track's labeling as ensureLabels leaves it: the transcript it was tiled
    // from, and labels covering the whole track
    p.tracks.forEach((t, idx) => {
      const meta = trackMeta(p, t, idx);
      if (!meta || meta.words.length === 0) return;
      const s = labelSlug(meta.name);
      const words = meta.words.map((w) => ({ w: w.w, t: w.t, e: w.e }));
      fs.writeFileSync(path.join(dir, `${s}.transcript.json`), JSON.stringify({ track: meta.name, words }, null, 2));
      fs.writeFileSync(path.join(dir, `${s}.labels.json`), JSON.stringify({ labels: [{ kind: "silence", start: 0, end: t.mediaRef.audio?.duration ?? 1e6 }] }));
    });
    expect(labelsNeedPython(p, { labelsDir: dir })).toEqual([]);
    // no imprint pass recorded in the labeling: the filler ops would still run Python
    expect(labelsNeedPython(p, { labelsDir: dir, imprint: true }).length).toBeGreaterThan(0);
    // and no labeling at all
    expect(labelsNeedPython(p, { labelsDir: tmp() }).length).toBeGreaterThan(0);
  });
});

describe("a run with an op that cannot label", () => {
  it("refuses that op before anything runs, runs the rest, and exits as for a refused op", async () => {
    const p0 = start();
    const checker: Checker = { evaluate: () => ({ links: [], lint: { total: 0, errors: 0 } }), accept: () => {} };
    const ran: string[] = [];
    const res = await runFixes(p0, {
      ops: ["remove-continuers", "remove-fillers"],
      allowUnproven: ["remove-continuers"],
      unavailable: { "remove-fillers": "needs the labels' Python environment" },
      checker,
      apply: async (op, p) => {
        ran.push(op.name);
        await tick();
        return silence(p, op.name, specs(p, 0, 7, 500));
      },
    });
    expect(ran).toEqual(["remove-continuers"]);
    expect(res.steps.map((s) => [s.op, s.verdict])).toEqual([
      ["remove-fillers", "refused"],
      ["remove-continuers", "applied"],
    ]);
    expect(res.steps[0].why).toBe("needs the labels' Python environment");
    expect(fixRunExitCode(res)).toBe(FIX_RUN_EXIT.notAllKept);
  }, 180_000);
});
