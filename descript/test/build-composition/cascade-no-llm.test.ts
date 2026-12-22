/**
 * Deterministic cascade coverage — the free tiers, with the LLM tier stubbed.
 *
 * The eval suites (match-quote*.test.ts) assert on live LLM output: they need
 * an API key, a warm response cache, and expectations that go stale whenever
 * the prompt changes. This suite is the complement — it exercises the tiers
 * that are *pure functions over alignment data* (every Step but the LLM's, and
 * the scopes/gates around them) against real captured
 * alignments, with no network and nothing to re-baseline.
 *
 * The trick is that `locateOne` takes the cascade as a parameter, so a
 * no-LLM cascade is a test-local const: the same free Steps, with the
 * llmExtract step swapped for a tripwire that records the query and reports
 * no-match. Falling through to the LLM is therefore not an error to handle
 * but the metric under test — every fallthrough is a line the deterministic
 * tiers failed to place, and the locks below ratchet that count.
 *
 * What this catches that the eval suites can't: a change to
 * NEXT_LINE_MIN_COVERAGE, NEXT_LINE_FUZZY_THRESHOLD, the scope windows, or
 * the substring normalizers that silently pushes work onto the LLM. Free-tier
 * regressions are invisible in a build log (the line still gets placed, just
 * slower and for money) and invisible to the eval suites (which never run the
 * cascade at all).
 *
 * Fixtures: ep116 (two-speaker interview, 127 quotes + 45 narration) in
 * `alignment-116.json`. No ground-truth assertions here — the golden files are
 * V1-era characterization snapshots, not verified truth, so this suite locks
 * *which tier placed each line*, never *where*.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parseDraft } from "../../lib/build-composition";
import {
  locateOne,
  buildAlignmentBySpeaker,
  speakerFiltered,
  TODAY_CASCADE,
  extraTapeWords,
  fuzzyAnywhere,
  gluedWords,
  type Step,
  type Strategy,
  type MatchQuery,
  type MatchContext,
} from "../../lib/build/match-cascade";
import { splitHyphens, type MatchPath } from "../../lib/build/match-quote";
import { PLACE_MIN_WORDS } from "../../lib/build/near-verbatim";
import { exactOccurrences } from "../../lib/build/closest-take";
import type { AlignmentWord, SpeakerAlignment, SpeakerId } from "../../lib/types";

// ─── Fixture loading ─────────────────────────────────────────────────────────

interface AlignmentFile {
  combined: { word: string; startTime: number; endTime: number; speakerId: string | undefined }[];
  speakerMapping: Record<string, { speakerId: string | undefined; mediaRefId: string }>;
}

const fixtureDir = __dirname;
const projectRoot = path.resolve(__dirname, "../../../");

function loadAlignment(name: string): AlignmentFile {
  return JSON.parse(fs.readFileSync(path.join(fixtureDir, name), "utf-8"));
}

/** Flat `speakerId` in the capture → the nested `speaker` the matcher expects. */
function toAlignmentWords(raw: AlignmentFile["combined"]): AlignmentWord[] {
  return raw.map((w) => ({
    word: w.word,
    startTime: w.startTime,
    endTime: w.endTime,
    speaker: w.speakerId ? { speakerId: w.speakerId } : undefined,
  }));
}

// ─── The no-LLM cascade ──────────────────────────────────────────────────────

/**
 * Stands in for `llmExtract()`. Records what reached it and reports no-match,
 * so a run yields the full fallthrough list rather than dying on the first one
 * (a thrown tripwire would hide every line after it). `reason: "miss"` keeps
 * the result shape honest — this stub makes no claim about the audio.
 */
function llmTripwire(sink: MatchQuery[]): Strategy {
  return {
    name: "llm-tripwire",
    async match(query) {
      sink.push(query);
      return { kind: "no-match", reason: "miss" };
    },
  };
}

function noLlmCascade(sink: MatchQuery[]): readonly Step[] {
  // The free Steps verbatim from production — this suite is worthless if it
  // drifts from TODAY_CASCADE, so take the real ones rather than rebuild.
  const free = TODAY_CASCADE.filter((s) => s.path !== "llm");
  return [...free, { strategy: llmTripwire(sink), scope: speakerFiltered, settlesTies: true, path: "llm" }];
}

// ─── Driver — mirrors build-composition's Stage 2b loop ──────────────────────

/**
 * One line's outcome. `kind` splits the two populations, which behave nothing
 * alike: `quote` is recorded interview speech the draft copied off the tape,
 * so it should place verbatim on the free tiers; `narration` is scripted and
 * often reworded before recording (ep116's draft carries explicit
 * `~~(reworded)~~` markers), so falling through to the LLM is expected there.
 * Pooling them would let narration drift mask a real Tier 0 regression.
 */
interface Placed {
  kind: "quote" | "narration";
  path: MatchPath | null; // null = fell through to the tripwire
  text: string;
  /** What was searched for, and whose words it was searched in. */
  query: string;
  speakerId: SpeakerId;
}

interface RunResult {
  entries: Placed[];
  noMapping: string[];
}

/** Tier counts for one population, plus the lines that fell through. */
function tally(entries: Placed[], kind: Placed["kind"]) {
  const mine = entries.filter((e) => e.kind === kind);
  const byPath: Record<string, number> = {};
  for (const e of mine) if (e.path) byPath[e.path] = (byPath[e.path] ?? 0) + 1;
  return {
    total: mine.length,
    byPath,
    free: mine.filter((e) => e.path).length,
    fellThrough: mine.filter((e) => !e.path).map((e) => e.text),
  };
}

/**
 * Run a draft through the cascade the way `build-composition.ts` Stage 2b
 * does: draft order, `minTimes` threaded as `priorEnd` (same-speaker end time,
 * falling back to the most recent any-speaker time), and reset at headings.
 * Keeping this in step with production is the point — Tier 0 only ever fires
 * because of that threading, so a driver that skipped it would test nothing.
 */
async function runCascade(draftPath: string, alignmentFile: string): Promise<RunResult> {
  const align = loadAlignment(alignmentFile);
  const alignment = toAlignmentWords(align.combined);
  const segments = parseDraft(fs.readFileSync(path.join(projectRoot, draftPath), "utf-8"));

  const routes = Object.values(align.speakerMapping).map((m) => ({
    speakerId: m.speakerId as SpeakerId | undefined,
    alignment,
  }));
  const alignmentBySpeaker = buildAlignmentBySpeaker(routes);

  const sink: MatchQuery[] = [];
  const cascade = noLlmCascade(sink);
  const entries: Placed[] = [];
  const noMapping: string[] = [];
  const minTimes = new Map<string, number>();

  for (const seg of segments) {
    if (seg.type === "heading") {
      const narrator = minTimes.get("narrator");
      minTimes.clear();
      if (narrator !== undefined) minTimes.set("narrator", narrator);
      continue;
    }
    const speaker = (seg.speaker ?? "narrator").toLowerCase();
    const info = align.speakerMapping[speaker];
    if (!info?.speakerId) {
      noMapping.push(speaker);
      continue;
    }
    const kind: Placed["kind"] = seg.speaker ? "quote" : "narration";

    const speakerHint = minTimes.get(speaker);
    const anyHint = Math.max(...Array.from(minTimes.values()), -Infinity);
    const priorEnd = speakerHint ?? (Number.isFinite(anyHint) ? anyHint : undefined);

    const query = {
      text: splitHyphens(seg.text.replace(/^\s*(?:\.{3,}|…)\s+/, "")),
      speakerId: info.speakerId as SpeakerId,
      preferredTime: priorEnd,
    } as MatchQuery;
    const ctx = { alignment, alignmentBySpeaker, priorEnd } as MatchContext;

    const located = await locateOne(query, ctx, cascade);
    if (located.kind === "matched") {
      entries.push({ kind, path: located.path, text: seg.text, query: query.text, speakerId: info.speakerId as SpeakerId });
      minTimes.set(speaker, located.match.endTime);
    } else {
      // Fell through every step. The tripwire is the last one, so anything
      // unmatched here is a line the free tiers declined.
      entries.push({ kind, path: null, text: seg.text, query: query.text, speakerId: info.speakerId as SpeakerId });
    }
  }

  // The sink is the tripwire's own record; it must agree with the entries we
  // derived from locateOne's results, or the driver is lying about coverage.
  if (sink.length !== entries.filter((e) => !e.path).length) {
    throw new Error(`tripwire saw ${sink.length} queries but ${entries.filter((e) => !e.path).length} lines went unplaced`);
  }

  return { entries, noMapping };
}

// ─── ep116 — two-speaker interview ───────────────────────────────────────────

const EP116 = ["descript/test/fixtures/116/draft4.md", "alignment-116.json"] as const;

/**
 * Locked to the measured baseline: of 127 quote segments, 114 place on the
 * free tiers and 13 fall through (104 and 23 with the exact ones alone).
 * Narration is the other population — nearly all 45 lines fall through,
 * which is correct: ep116's narration was reworded before recording, so there
 * is no verbatim tape for the deterministic tiers to find. It gets no floor
 * here precisely because the LLM tier legitimately owns it.
 *
 * Floors and ceilings, not equalities. An improvement should re-tighten these
 * in the same commit that earns it, so the ratchet only moves one way.
 */
const QUOTE_FREE_FLOOR = 114;
const QUOTE_FALLTHROUGH_CEILING = 13;

describe("cascade (no LLM): ep116", () => {
  let first: Promise<RunResult> | undefined;
  const ep116 = () => (first ??= runCascade(...EP116));

  it("places recorded quotes on the free tiers", async () => {
    const q = tally((await ep116()).entries, "quote");

    // The failure message lists what changed, so a regression names its own
    // cause instead of just moving a number.
    expect(
      q.free,
      `free-tier quote placements dropped to ${q.free}. Quotes now needing the LLM:\n` +
        q.fellThrough.map((t) => `  - ${t.substring(0, 90)}`).join("\n"),
    ).toBeGreaterThanOrEqual(QUOTE_FREE_FLOOR);
    expect(q.fellThrough.length).toBeLessThanOrEqual(QUOTE_FALLTHROUGH_CEILING);
  });

  it("uses both free tiers — neither has silently stopped firing", async () => {
    const q = tally((await ep116()).entries, "quote");
    // A threshold change can zero out one tier while the total holds, because
    // the other absorbs the work. Guard each independently.
    expect(q.byPath["next-line"] ?? 0).toBeGreaterThan(0);
    expect(q.byPath["unique-substring"] ?? 0).toBeGreaterThan(0);
  });

  it("maps every draft speaker to the alignment", async () => {
    // A speaker-name typo or a renamed voice silently drops lines before the
    // cascade ever sees them — which would otherwise look like an improvement.
    expect((await ep116()).noMapping).toEqual([]);
  });

  it("each near-verbatim rule on its own finds a line where the exact steps found it, or not at all", async () => {
    const words = toAlignmentWords(loadAlignment(EP116[1]).combined);
    const { entries } = await ep116();
    const rules = { extra: extraTapeWords(), whole: fuzzyAnywhere(), glued: gluedWords(PLACE_MIN_WORDS) };
    const agreed = { extra: 0, whole: 0, glued: 0 };
    const elsewhere: string[] = [];
    for (const e of entries) {
      if (e.path !== "next-line" && e.path !== "unique-substring") continue;
      const own = words.filter((w) => w.speaker?.speakerId === e.speakerId);
      const said = exactOccurrences(e.query, own, -Infinity, Infinity);
      if (said.length !== 1) continue; // said twice, or placed by the fuzzy score: nothing to hold the rule to
      for (const [name, rule] of Object.entries(rules)) {
        const out = await rule.match({ text: e.query }, own, { alignment: own as SpeakerAlignment });
        if (out.kind === "no-match") continue;
        if (out.results[0].startTime === said[0].startTime && out.results[0].endTime === said[0].endTime) agreed[name as keyof typeof rules]++;
        else elsewhere.push(`${name}: ${e.text}`);
      }
    }
    expect(elsewhere).toEqual([]);
    expect(Math.min(...Object.values(agreed))).toBeGreaterThan(80);
  });

  it("is deterministic across runs", async () => {
    const a = await runCascade(...EP116);
    const b = await runCascade(...EP116);
    expect(a.entries).toEqual(b.entries);
  });
});
