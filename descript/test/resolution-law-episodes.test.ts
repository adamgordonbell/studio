/**
 * resolution-law-episodes.test.ts — the law of test/resolution-law.test.ts on the stored episodes: an offer of
 * every kind one has after random cuts, with audio and labels made up from the words its recordings hold, and
 * every repair it needs as stored. On ui-edit's own audio: resolution-law-sweep.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { delta, knownIssue } from "../lib/fst/delta.js";
import { MAY_MAKE } from "../lib/fst/may-make.js";
import { labelSlug } from "../lib/labels.js";
import { allRules, isDocOnly, runLint } from "../lib/lint/index.js";
import { repairEdits, type RepairedRule } from "../lib/lint/repairs.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Composition, ResolvedProject } from "../lib/types.js";
import { episode } from "./exact-fixtures.js";
import { madeUp, sweepDamaged } from "./resolution-law-util.js";
import { fullRebuild } from "./stored-breaks-fixture.js";
import { tilesTo } from "./tiling-fixture.js";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

/** Labels that say what the recordings' words say, in a folder of their own. */
function wordLabels(p: ResolvedProject): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "law-labels-"));
  dirs.push(dir);
  p.tracks.forEach((t, i) => {
    const meta = trackMeta(p, t, i);
    if (!meta) return;
    let at = 0;
    const words = meta.words.flatMap(({ w, t: from, e }) => {
      const start = Math.max(at, from);
      return e > start ? [{ kind: "word", w, start, end: (at = e) }] : [];
    });
    fs.writeFileSync(path.join(dir, `${labelSlug(meta.name)}.labels.json`), JSON.stringify({ labels: tilesTo(t.mediaRef.audio?.duration ?? at, ...words) }));
  });
  return dir;
}
const clips = (c: Composition): number => c.timeline.superTau.taus.length;

it("offers, on 120", async () => {
  const { doc } = await episode("120-full"), [composition] = [...doc.compositions].sort((a, b) => clips(b) - clips(a)), { name: comp } = composition;
  if (!comp) throw new Error("a composition with no name");
  const p = fullRebuild(resolveProject({ ...doc, compositions: [composition] }));
  const { tried, wrong } = await sweepDamaged(p, { comp, labelsDir: wordLabels(p), audio: madeUp(p, 7) }, 1, 5, "kind");
  expect(wrong).toEqual([]);
  expect(tried.size).toBeGreaterThan(8);
});

it.each(["ui-edit", "112", "116", "120-full"])("repairs, on %s", async (name) => {
  const p = await episode(name), rules = allRules.filter(isDocOnly);
  const all = (q: ResolvedProject) => [...runLint(q.doc, rules).issuesByRule.values()].flat();
  const before = all(p);
  for (const rule of rules) {
    const own = before.filter((i) => i.rule === rule.name && i.fixable), edits = repairEdits(rule, p, own as never);
    if (!edits.length) continue;
    const { gone, made } = delta(before, all(applyEdits(p, edits)), knownIssue);
    expect(own.filter((i) => !gone.includes(i)).map((i) => i.message)).toEqual([]);
    expect(made.filter((i) => !MAY_MAKE[rule.name as RepairedRule].includes(i.rule)).map((i) => `${rule.name} made ${i.rule}: ${i.message}`)).toEqual([]);
  }
  });
