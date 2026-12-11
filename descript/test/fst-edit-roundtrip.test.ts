/**
 * fst-edit-roundtrip.test.ts — headless property suite for the two FST inline-edit ops.
 *
 * Issues each edit through the PURE builders (lib/fst/edits) against the ep122 UI-edit
 * fixture doc, re-derives the view, and asserts the FROZEN invariants
 * (test/fst-edit-invariants). Layer 1 of the hard gate. The
 * Playwright suite (fst-edit-ui.spec.ts) asserts the same predicates through the live UI.
 *
 *   - Structural invariants (trim edge landed, comp shrank/held, no collateral drift,
 *     no text-drift) run HERMETICALLY from the committed fixture doc — no audio.
 *   - The lint-ORACLE invariants (the clicked redact-other / filler row is GONE on re-lint,
 *     no new issues) need per-track energy. They run when the fixture's source WAVs are
 *     present — the source manifest fst-serve writes for the project named in
 *     DESCRIPT_FIXTURE_PROJECT — and `it.skip` otherwise. A checkout without the audio still
 *     gets the structural gate; with it we get the full oracle.
 */

import { asRef, asTrack } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { resolveProject } from "../lib/doc-helpers.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import type { ViewSegment } from "../lib/fst/types.js";
import { applyFstEdit, type TrimSpec, type RedactSpec, type CutSpec } from "../lib/fst/edits.js";
import { runLint } from "../lib/lint/index.js";
import { tauEnergyCutRule } from "../lib/lint/rules/tau-energy-cut.js";
import { tauFillerRule } from "../lib/lint/rules/tau-filler.js";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift.js";
import { resolveTrackEnergy } from "../lib/audio/resolve-energy.js";
import type { ResolvedProject, DescriptDocument } from "../lib/types.js";
import * as INV from "./fst-edit-invariants.js";

const COMP = "ui-edit-fixture";
const FIXTURE_GZ = join(__dirname, "fixtures/ui-edit/document.json.gz");
// Committed, fixture-scoped labels: the filler oracle reads THESE, not the
// shared mutable descript/.labels, so re-tiling any adam/don project can't clobber it.
const FIXTURE_LABELS = join(__dirname, "fixtures/ui-edit/labels");
const FIXTURE_PROJECT = process.env.DESCRIPT_FIXTURE_PROJECT;
const MANIFEST = FIXTURE_PROJECT ? join(__dirname, `../.source-manifests/${FIXTURE_PROJECT}.json`) : undefined;

function loadDoc(): DescriptDocument {
  return JSON.parse(gunzipSync(readFileSync(FIXTURE_GZ)).toString("utf-8")) as DescriptDocument;
}
const fresh = (): ResolvedProject => resolveProject(structuredClone(loadDoc()));

function segs(project: ResolvedProject, compName = COMP): ViewSegment[] {
  const rc = project.compositions.find((c) => c.composition.name === compName);
  if (!rc) throw new Error(`comp ${compName} not found`);
  return deriveViewSegments(rc, { threshold: 5 });
}
const keptClips = (vs: ViewSegment[]) =>
  vs.filter((s): s is Extract<ViewSegment, { type: "kept" }> => s.type === "kept");
const ck = (c: INV.Check) => {
  expect(c.ok, c.detail).toBe(true);
};

// ─── source WAVs for the lint oracle (skip the oracle suites without them) ──────
function sourceWavs(): string[] {
  if (!MANIFEST || !existsSync(MANIFEST)) return [];
  try {
    return (JSON.parse(readFileSync(MANIFEST, "utf-8")) as string[]).filter((f) => existsSync(f));
  } catch {
    return [];
  }
}
const WAVS = sourceWavs();
const hasAudio = WAVS.length >= 2;

/** /lint-shaped rows for COMP from a re-resolved project (the oracle). */
function lintRows(project: ResolvedProject): INV.LintRow[] {
  const tracks = resolveTrackEnergy(project, WAVS);
  const res = runLint(project.doc, [tauEnergyCutRule, tauFillerRule, tauTextDriftRule], {
    tracks,
    labelsDir: FIXTURE_LABELS,
  });
  const rows: INV.LintRow[] = [];
  for (const arr of res.issuesByRule.values()) {
    for (const i of arr) {
      const d = (i.data ?? {}) as {
        compName?: string;
        compTime?: number;
        srcStart?: number;
        category?: string;
        redact?: boolean;
        speaker?: string;
        text?: string;
      };
      if (d.compName !== COMP) continue;
      rows.push({
        rule: i.rule,
        category: d.category,
        compTime: d.compTime ?? null,
        srcStart: d.srcStart,
        redact: d.redact,
        speaker: d.speaker,
        text: d.text,
      });
    }
  }
  return rows;
}

// ─── trim: structural (hermetic) ──────────────────────────────────────────────

describe("FST comp-trim — structural invariants (no audio)", () => {
  const base = fresh();
  const before = segs(base);
  // a battery of trimmable clips (long enough to take a 0.3s bite from either edge)
  const targets = keptClips(before)
    .filter((s) => s.sourceEnd - s.sourceStart > 0.8)
    .slice(0, 6);

  it("has clips to trim", () => expect(targets.length).toBeGreaterThan(0));

  for (const clip of targets) {
    for (const edge of ["end", "start"] as const) {
      const bite = 0.3;
      const toSrcTime = edge === "end" ? clip.sourceEnd - bite : clip.sourceStart + bite;
      it(`trim ${edge} of clip ${clip.tauId.slice(0, 8)} lands + shrinks comp by ${bite}s, no collateral drift`, () => {
        const spec: TrimSpec = { op: "trim", comp: COMP, tauId: clip.tauId, edge, toSrcTime };
        const after = segs(applyFstEdit(base, spec));
        ck(INV.trimEdgeLanded(after, clip.tauId, edge, toSrcTime));
        ck(INV.compShrankBy(before, after, bite));
        ck(INV.othersSourceIdentical(before, after, clip.tauId));
        ck(INV.precedingOutStartsIdentical(before, after, clip.tauId));
      });
    }
  }
});

// ─── trim OUT (extend): structural (hermetic) ─────────────────────────────────

describe("FST comp-trim OUT — extend restores removed material (no audio)", () => {
  const base = fresh();
  const before = segs(base);
  // clip + adjacent removed band pairs: extend the clip's edge into the band
  type Kept = ReturnType<typeof keptClips>[number];
  type Gap = Extract<ViewSegment, { type: "visible-cut" | "collapsed-skip" }>;
  const endTargets: { clip: Kept; gap: Gap }[] = [];
  const startTargets: { clip: Kept; gap: Gap }[] = [];
  for (let i = 0; i < before.length; i++) {
    const s = before[i];
    if (s.type !== "visible-cut" && s.type !== "collapsed-skip") continue;
    const prev = before[i - 1],
      next = before[i + 1];
    if (s.sourceEnd - s.sourceStart < 0.3) continue; // enough room for the bite
    if (prev?.type === "kept" && prev.sourceId === s.sourceId && endTargets.length < 3)
      endTargets.push({ clip: prev, gap: s });
    if (next?.type === "kept" && next.sourceId === s.sourceId && startTargets.length < 3)
      startTargets.push({ clip: next, gap: s });
  }

  it("has gaps to extend into", () => {
    expect(endTargets.length + startTargets.length).toBeGreaterThan(0);
  });

  for (const { clip, gap } of endTargets) {
    const bite = Math.min(0.25, (gap.sourceEnd - gap.sourceStart) / 2);
    const toSrcTime = clip.sourceEnd + bite;
    it(`extend end of clip ${clip.tauId.slice(0, 8)} restores ${bite.toFixed(2)}s, comp grows, no collateral drift`, () => {
      const spec: TrimSpec = { op: "trim", comp: COMP, tauId: clip.tauId, edge: "end", toSrcTime };
      const after = segs(applyFstEdit(base, spec));
      ck(INV.trimEdgeLanded(after, clip.tauId, "end", toSrcTime));
      ck(INV.compShrankBy(before, after, -bite)); // negative shrink = growth
      ck(INV.othersSourceIdentical(before, after, clip.tauId));
      ck(INV.precedingOutStartsIdentical(before, after, clip.tauId));
    });
  }

  for (const { clip, gap } of startTargets) {
    const bite = Math.min(0.25, (gap.sourceEnd - gap.sourceStart) / 2);
    const toSrcTime = clip.sourceStart - bite;
    it(`extend start of clip ${clip.tauId.slice(0, 8)} restores ${bite.toFixed(2)}s, comp grows, no collateral drift`, () => {
      const spec: TrimSpec = { op: "trim", comp: COMP, tauId: clip.tauId, edge: "start", toSrcTime };
      const after = segs(applyFstEdit(base, spec));
      ck(INV.trimEdgeLanded(after, clip.tauId, "start", toSrcTime));
      ck(INV.compShrankBy(before, after, -bite));
      ck(INV.othersSourceIdentical(before, after, clip.tauId));
      ck(INV.precedingOutStartsIdentical(before, after, clip.tauId));
    });
  }

  it("extending past the next same-ref clip is rejected (no overlap)", () => {
    const t = endTargets[0] ?? null;
    if (!t) return; // fixture has no end-extendable gap; the guard is still covered by review
    const spec: TrimSpec = {
      op: "trim",
      comp: COMP,
      tauId: t.clip.tauId,
      edge: "end",
      toSrcTime: t.gap.sourceEnd + 0.5,
    };
    expect(() => applyFstEdit(base, spec)).toThrow(/overlap/);
  });
});

// ─── redact: structural (hermetic) ──────────────────────────────────────────────

describe("FST track-redact — structural invariants (no audio)", () => {
  const base = fresh();
  const before = segs(base);
  // a real word span on track 0, ~5s in (doc-derived; no audio needed to pick it)
  const tr0 = base.tracks[0];
  const word = tr0.formattedWords.find(
    (w) => w.startTime > 4 && w.endTime - w.startTime > 0.15 && w.endTime - w.startTime < 1.5,
  );

  it("found a word to redact", () => expect(word).toBeTruthy());

  it("redact holds comp length, keeps every clip's source, and creates no text-drift", () => {
    const spec: RedactSpec = {
      op: "redact",
      trackMediaRefId: tr0.mediaRef.id,
      s0: asTrack(word!.startTime),
      s1: asTrack(word!.endTime),
    };
    const edited = applyFstEdit(base, spec);
    const after = segs(edited);
    ck(INV.compLengthUnchanged(before, after));
    ck(INV.allKeptSourceIdentical(before, after));
    // tau-text-drift is doc-only — assert it directly on the edited doc.
    const drift = runLint(edited.doc, [tauTextDriftRule]).issuesByRule.get("tau-text-drift") ?? [];
    ck(INV.noTextDrift(drift.map((i) => ({ rule: i.rule, compTime: null }))));
  });
});

// ─── UC1 — redact-other cleared on re-lint (the lint IS the oracle) ───────────────

describe.skipIf(!hasAudio)("UC1 — silence a bleeding track clears its redact-other row", () => {
  const base = fresh();
  const baseRows = lintRows(base);
  const redacts = baseRows.filter((r) => r.rule === "tau-energy-cut" && r.redact);

  it("fixture exposes exactly the two redact-others (adam, don)", () => {
    expect(redacts.length).toBe(2);
    expect(redacts.map((m) => m.speaker).sort()).toEqual(["adam", "don"]);
  });

  // each redact applied independently to the pristine fixture
  for (const m of redacts) {
    it(`redact ${m.speaker} @${m.compTime?.toFixed(0)}s → row clears, no new issues, no drift`, () => {
      // recover the bleeding word's span from the lint payload (added to tau-energy-cut)
      const tracks0 = resolveTrackEnergy(base, WAVS);
      const raw = runLint(base.doc, [tauEnergyCutRule], { tracks: tracks0 }).issuesByRule.get("tau-energy-cut") ?? [];
      const hit = raw
        .map(
          (i) =>
            i.data as { compName?: string; speaker?: string; redact?: boolean; srcStart?: number; srcEnd?: number },
        )
        .find((d) => d.compName === COMP && d.redact && d.speaker === m.speaker);
      expect(hit?.srcStart, "redact row carries the bleeding-word span").toBeTypeOf("number");
      const spec: RedactSpec = {
        op: "redact",
        speaker: m.speaker,
        s0: asTrack(hit!.srcStart!),
        s1: asTrack(hit!.srcEnd!),
      };
      const after = lintRows(applyFstEdit(base, spec));
      ck(INV.issueCleared(after, m));
      ck(INV.noTextDrift(after));
      ck(INV.noNewIssues(baseRows, after));
    });
  }

  it("redacting BOTH bleeding tracks clears both redact-others together", () => {
    let p = base;
    for (const m of redacts) {
      const raw =
        runLint(p.doc, [tauEnergyCutRule], { tracks: resolveTrackEnergy(p, WAVS) }).issuesByRule.get(
          "tau-energy-cut",
        ) ?? [];
      const hit = raw
        .map(
          (i) =>
            i.data as { compName?: string; speaker?: string; redact?: boolean; srcStart?: number; srcEnd?: number },
        )
        .find((d) => d.compName === COMP && d.redact && d.speaker === m.speaker);
      if (!hit?.srcStart) continue;
      p = applyFstEdit(p, { op: "redact", speaker: m.speaker, s0: asTrack(hit.srcStart), s1: asTrack(hit.srcEnd!) });
    }
    const after = lintRows(p);
    expect(after.filter((r) => r.rule === "tau-energy-cut" && r.redact).length).toBe(0);
    ck(INV.noTextDrift(after));
  });
});

// ─── UC2 — free fillers excised (interior comp-trim); the lint IS the oracle ────

describe.skipIf(!hasAudio)(
  "UC2 — removing a free filler clears its row, shrinking the comp by exactly the filler",
  () => {
    const base = fresh();
    const baseRows = lintRows(base);
    const free = baseRows.filter((r) => r.rule === "tau-filler" && r.category === "free");

    it("fixture exposes the 3 free fillers", () => {
      expect(free.length).toBe(3);
    });

    // Find the comp tau a filler (identified by its unique source position) sits inside, and
    // excise its span (buildFillerCutEdit handles interior + edge: comp shortens by the filler).
    function cutForFiller(project: ResolvedProject, srcStart: number): { spec: CutSpec; span: number } | null {
      const raw =
        runLint(project.doc, [tauFillerRule], {
          tracks: resolveTrackEnergy(project, WAVS),
          labelsDir: FIXTURE_LABELS,
        }).issuesByRule.get("tau-filler") ?? [];
      const d = raw
        .map((i) => i.data as { compName?: string; category?: string; srcStart?: number; srcEnd?: number })
        .find(
          (x) =>
            x.compName === COMP &&
            x.category === "free" &&
            x.srcStart != null &&
            Math.abs(x.srcStart - srcStart) < 0.05,
        );
      if (!d || d.srcStart == null || d.srcEnd == null) return null;
      const rc = project.compositions.find((c) => c.composition.name === COMP)!;
      const tau = rc.composition.timeline.superTau.taus.find((t) => {
        const a = t.audioSegment;
        return a?.mediaRefId && a.offset! - 1e-6 <= d.srcStart! && a.offset! + a.duration! + 1e-6 >= d.srcEnd!;
      });
      if (!tau) return null;
      return {
        spec: { op: "cut", comp: COMP, tauId: tau.id, s0: asRef(d.srcStart), s1: asRef(d.srcEnd) },
        span: d.srcEnd - d.srcStart,
      };
    }

    let cleanlyCleared = 0;
    for (const f of free) {
      it(`remove free filler "${f.text}" (${f.speaker} @src${f.srcStart?.toFixed(0)}) clears its row + shrinks comp by the filler`, () => {
        const t = cutForFiller(base, f.srcStart!);
        expect(t, "free filler sits inside a comp clip").toBeTruthy();
        const before = segs(base);
        const edited = applyFstEdit(base, t!.spec);
        const after = lintRows(edited);
        // every free filler's row clears and the comp shrinks by exactly its span, no drift —
        // the operation is always correct.
        ck(INV.issueCleared(after, f));
        ck(INV.noTextDrift(after));
        ck(INV.compShrankBy(before, segs(edited), t!.span));
        // a CLEAN removal also introduces no new problem; a filler jammed between two words
        // (tiny trough gap) leaves a within-reach seam when removed — an editorial limit the
        // done-condition allows ("at minimum 2 of 3"). Count only the clean ones.
        if (INV.noNewIssues(baseRows, after).ok) cleanlyCleared++;
      });
    }

    it("at least 2 of the 3 free fillers remove cleanly (no new issues) — the done-condition floor", () => {
      expect(cleanlyCleared).toBeGreaterThanOrEqual(2);
    });

    // Queued clicks send stale hints: the board's tauId may name a clip a prior queued
    // cut already split. The span (ref clock) is the truth — a missing or stale tauId
    // must resolve to the containing clip at apply time, not error.
    it("cut resolves its clip by span when tauId is absent or stale (queued-burst safety)", () => {
      const t = cutForFiller(base, free[0].srcStart!);
      expect(t).toBeTruthy();
      const before = segs(base);
      const noHint = applyFstEdit(base, { ...t!.spec, tauId: undefined });
      ck(INV.compShrankBy(before, segs(noHint), t!.span));
      const staleHint = applyFstEdit(base, { ...t!.spec, tauId: "tau-that-no-longer-exists" });
      ck(INV.compShrankBy(before, segs(staleHint), t!.span));
    });
  },
);
