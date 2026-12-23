/**
 * Tests for the (Strategy × Scope × Step[]) factoring of the matcher.
 *
 * Three layers covered:
 *   1. Scopes — each returns the expected slice given a synthetic MatchContext.
 *   2. locateOne — synthetic Step[] with mock strategies verifies cascade
 *      order, null/empty fallthrough, acceptIf, first-match-wins, and the
 *      reportNonMatch side-channel.
 *   3. alignmentBySpeaker precompute behavior (small in-test reproduction of
 *      what Stage 1b builds).
 *
 * No real LLM/embedding calls — strategies are mocked.
 */

import { asRef } from "../../lib/clock-types.js";
import type { RefT } from "../../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import {
  locateOne,
  forwardFromPriorEnd,
  speakerFiltered,
  buildAlignmentBySpeaker,
  uniqueSubstring,
  type Strategy,
  type Step,
  type MatchContext,
  type MatchQuery,
} from "../../lib/build/match-cascade";
import {
  asAudioTime as t,
  asConfidence,
  asSpeakerAlignment,
  asSpeakerId,
} from "../../lib/types";
import type { AlignmentWord, MatchResult, SpeakerId } from "../../lib/types";

// ─── Test helpers ───────────────────────────────────────────────────────────

function word(w: string, start: number, end: number, speakerId?: string): AlignmentWord<RefT> {
  return {
    word: w,
    startTime: asRef(start),
    endTime: asRef(end),
    speaker: speakerId ? { speakerId } : undefined,
  };
}

function mkResult(start: number, end: number, conf = 1.0): MatchResult {
  return {
    startTime: t(start),
    endTime: t(end),
    confidence: asConfidence(conf),
  };
}

/** Strategy that records calls and returns canned results. */
function mockStrategy(name: string, results: MatchResult[]): Strategy & { calls: number } {
  const stub = {
    name,
    calls: 0,
    async match(_q: MatchQuery, _slice: AlignmentWord<RefT>[]) {
      stub.calls++;
      return results.length > 0
        ? ({ kind: "matched", results } as const)
        : ({ kind: "no-match" } as const);
    },
  };
  return stub;
}

const baseQuery: MatchQuery = { text: "anything" };

function ctxWith(overrides: Partial<MatchContext>): MatchContext {
  return {
    alignment: asSpeakerAlignment([]),
    ...overrides,
  };
}

// ─── Scope tests ────────────────────────────────────────────────────────────

describe("forwardFromPriorEnd", () => {
  it("returns null when priorEnd is undefined", () => {
    const ctx = ctxWith({
      alignment: asSpeakerAlignment([word("a", 0, 1), word("b", 1, 2)]),
    });
    expect(forwardFromPriorEnd.slice(ctx, baseQuery)).toBeNull();
  });

  it("slices to [priorEnd, priorEnd + 60s] window", () => {
    const ctx = ctxWith({
      alignment: asSpeakerAlignment([
        word("before", 5, 6),
        word("at", 10, 11),
        word("just-inside", 69.99, 70.0),
        word("just-outside", 70.0, 71.0),
        word("way-after", 200, 201),
      ]),
      priorEnd: t(10),
    });
    const slice = forwardFromPriorEnd.slice(ctx, baseQuery);
    expect(slice).not.toBeNull();
    expect(slice!.map((w) => w.word)).toEqual(["at", "just-inside"]);
  });

  it("returns null when window contains no words", () => {
    const ctx = ctxWith({
      alignment: asSpeakerAlignment([word("only", 0, 1)]),
      priorEnd: t(500),
    });
    expect(forwardFromPriorEnd.slice(ctx, baseQuery)).toBeNull();
  });

  it("uses alignmentBySpeaker when query.speakerId is set", () => {
    const sid = asSpeakerId("alice");
    const ctx = ctxWith({
      alignment: asSpeakerAlignment([word("from-default", 0, 1, "default")]),
      alignmentBySpeaker: new Map<SpeakerId, AlignmentWord<RefT>[]>([
        [sid, [word("alice-word", 5, 6, "alice")]],
      ]),
      priorEnd: t(0),
    });
    const slice = forwardFromPriorEnd.slice(ctx, { ...baseQuery, speakerId: sid });
    expect(slice!.map((w) => w.word)).toEqual(["alice-word"]);
  });
});

describe("speakerFiltered", () => {
  it("uses alignmentBySpeaker when speakerId is present", () => {
    const sid = asSpeakerId("alice");
    const fallback = [word("fallback", 0, 1, "default")];
    const aliceWords = [word("alice-1", 0, 1, "alice"), word("alice-2", 1, 2, "alice")];
    const ctx = ctxWith({
      alignment: asSpeakerAlignment(fallback),
      alignmentBySpeaker: new Map<SpeakerId, AlignmentWord<RefT>[]>([[sid, aliceWords]]),
    });
    const slice = speakerFiltered.slice(ctx, { ...baseQuery, speakerId: sid });
    expect(slice!.map((w) => w.word)).toEqual(["alice-1", "alice-2"]);
  });

  it("falls back to ctx.alignment when speakerId is absent", () => {
    const fallback = [word("only", 0, 1)];
    const ctx = ctxWith({ alignment: asSpeakerAlignment(fallback) });
    const slice = speakerFiltered.slice(ctx, baseQuery);
    expect(slice!.map((w) => w.word)).toEqual(["only"]);
  });

  it("falls back to ctx.alignment when speakerId not in map", () => {
    const fallback = [word("default", 0, 1)];
    const ctx = ctxWith({
      alignment: asSpeakerAlignment(fallback),
      alignmentBySpeaker: new Map(),
    });
    const slice = speakerFiltered.slice(ctx, { ...baseQuery, speakerId: asSpeakerId("ghost") });
    expect(slice!.map((w) => w.word)).toEqual(["default"]);
  });

  it("returns null on empty alignment with no speaker map", () => {
    const ctx = ctxWith({ alignment: asSpeakerAlignment([]) });
    expect(speakerFiltered.slice(ctx, baseQuery)).toBeNull();
  });
});

it("uniqueSubstring: a line two compositions have, said once on the tape, is found there", async () => {
  const tape = "right then a bank called us".split(" ").map((x, i) => word(x, i, i + 1));
  const find = async (compositionText: string) => {
    const r = await uniqueSubstring().match({ text: "a bank called us" }, tape, ctxWith({ compositionText }));
    return r.kind === "matched" ? r.results[0].startTime : r.kind;
  };
  expect(await find("a bank called us")).toBe(2);
  expect(await find("a bank called us a bank called us")).toBe(2); // draft1 and draft2 both have it
  expect(await find("the bank called us")).toBe(2); // its words were edited in the composition
  expect(await uniqueSubstring().match({ text: "called me" }, tape, ctxWith({ compositionText: "called me" }))).toEqual({ kind: "no-match" });
});

// ─── locateOne tests ────────────────────────────────────────────────────────

describe("locateOne", () => {
  // Always-non-null scope with one word.
  const anyScope = {
    name: "any",
    slice: () => [word("a", 0, 1)],
  };
  const nullScope = {
    name: "null",
    slice: () => null,
  };
  const emptyScope = {
    name: "empty",
    slice: () => [] as AlignmentWord<RefT>[],
  };

  it("returns matched with the responsible step's path", async () => {
    const aStrat = mockStrategy("a", []);
    const bStrat = mockStrategy("b", [mkResult(10, 20)]);
    const cStrat = mockStrategy("c", [mkResult(100, 200)]);

    const cascade: Step[] = [
      { strategy: aStrat, scope: anyScope, path: "next-line" },
      { strategy: bStrat, scope: anyScope, path: "next-line" },
      { strategy: cStrat, scope: anyScope, path: "llm" },
    ];

    const result = await locateOne(baseQuery, ctxWith({}), cascade);
    expect(result.kind).toBe("matched");
    if (result.kind !== "matched") return;
    expect(result.path).toBe("next-line");
    expect(result.match.startTime).toBe(10);
    // Strategy after winner must NOT have been invoked.
    expect(cStrat.calls).toBe(0);
    // Strategy before winner ran (and returned []).
    expect(aStrat.calls).toBe(1);
  });

  it("skips steps with null slice without calling the strategy", async () => {
    const skipped = mockStrategy("skipped", [mkResult(0, 1)]);
    const winner = mockStrategy("winner", [mkResult(50, 60)]);
    const cascade: Step[] = [
      { strategy: skipped, scope: nullScope, path: "next-line" },
      { strategy: winner, scope: anyScope, path: "llm" },
    ];

    const result = await locateOne(baseQuery, ctxWith({}), cascade);
    expect(result.kind).toBe("matched");
    if (result.kind !== "matched") return;
    expect(result.path).toBe("llm");
    expect(skipped.calls).toBe(0);
  });

  it("skips steps with empty slice", async () => {
    const skipped = mockStrategy("skipped", [mkResult(0, 1)]);
    const winner = mockStrategy("winner", [mkResult(50, 60)]);
    const cascade: Step[] = [
      { strategy: skipped, scope: emptyScope, path: "next-line" },
      { strategy: winner, scope: anyScope, path: "llm" },
    ];

    const result = await locateOne(baseQuery, ctxWith({}), cascade);
    expect(result.kind).toBe("matched");
    if (result.kind !== "matched") return;
    expect(result.path).toBe("llm");
    expect(skipped.calls).toBe(0);
  });

  it("falls through when acceptIf rejects", async () => {
    const lowConf = mockStrategy("low", [mkResult(0, 1, 0.3)]);
    const winner = mockStrategy("winner", [mkResult(50, 60, 1.0)]);
    const cascade: Step[] = [
      {
        strategy: lowConf,
        scope: anyScope,
        acceptIf: (r) => r.confidence >= 0.95,
        path: "next-line",
      },
      { strategy: winner, scope: anyScope, path: "llm" },
    ];

    const result = await locateOne(baseQuery, ctxWith({}), cascade);
    expect(result.kind).toBe("matched");
    if (result.kind !== "matched") return;
    expect(result.path).toBe("llm");
    // The rejected strategy still ran — the cascade just didn't accept.
    expect(lowConf.calls).toBe(1);
  });

  it("returns no-match (no reason) when every step returns []", async () => {
    const cascade: Step[] = [
      { strategy: mockStrategy("a", []), scope: anyScope, path: "next-line" },
      { strategy: mockStrategy("b", []), scope: nullScope, path: "next-line" },
      { strategy: mockStrategy("c", []), scope: anyScope, path: "llm" },
    ];
    const result = await locateOne(baseQuery, ctxWith({}), cascade);
    expect(result.kind).toBe("no-match");
    if (result.kind !== "no-match") return;
    expect(result.reason).toBeUndefined();
  });

  it("strategies receive the slice the scope produced", async () => {
    const customSlice = [word("hello", 1, 2), word("world", 2, 3)];
    let received: AlignmentWord<RefT>[] | null = null;
    const inspect: Strategy = {
      name: "inspect",
      async match(_q, slice) {
        received = slice;
        return { kind: "no-match" };
      },
    };
    const fixedScope = { name: "fixed", slice: () => customSlice };
    await locateOne(baseQuery, ctxWith({}), [
      { strategy: inspect, scope: fixedScope, path: "next-line" },
    ]);
    expect(received).toBe(customSlice);
  });

  it("propagates ctx so strategies can read MatchContext (e.g. compositionText)", async () => {
    let sawComp: string | undefined;
    const inspect: Strategy = {
      name: "inspect-ctx",
      async match(_q, _slice, ctx) {
        sawComp = ctx.compositionText;
        return { kind: "no-match" };
      },
    };
    await locateOne(baseQuery, ctxWith({ compositionText: "hello world" }), [
      { strategy: inspect, scope: { name: "any", slice: () => [word("a", 0, 1)] }, path: "llm" },
    ]);
    expect(sawComp).toBe("hello world");
  });

  it("propagates the most recent strategy-reported NonMatchReason on full fallthrough", async () => {
    const noneStrat: Strategy = {
      name: "none-reporter",
      async match() {
        return { kind: "no-match", reason: "embedding-none" };
      },
    };
    const result = await locateOne(baseQuery, ctxWith({}), [
      { strategy: noneStrat, scope: { name: "any", slice: () => [word("a", 0, 1)] }, path: "llm" },
    ]);
    expect(result.kind).toBe("no-match");
    if (result.kind !== "no-match") return;
    expect(result.reason).toBe("embedding-none");
  });

  it("last reported reason wins when multiple strategies report", async () => {
    const earlyStrat: Strategy = {
      name: "early",
      async match() {
        return { kind: "no-match", reason: "embedding-none" };
      },
    };
    const lateStrat: Strategy = {
      name: "late",
      async match() {
        return { kind: "no-match", reason: "miss" };
      },
    };
    const result = await locateOne(baseQuery, ctxWith({}), [
      { strategy: earlyStrat, scope: { name: "a", slice: () => [word("a", 0, 1)] }, path: "next-line" },
      { strategy: lateStrat, scope: { name: "b", slice: () => [word("b", 0, 1)] }, path: "llm" },
    ]);
    expect(result.kind).toBe("no-match");
    if (result.kind !== "no-match") return;
    expect(result.reason).toBe("miss");
  });
});

// ─── alignmentBySpeaker precompute (real Stage 1b helper) ───────────────────

describe("buildAlignmentBySpeaker", () => {
  it("groups alignment words by speakerId", () => {
    const alice = asSpeakerId("alice");
    const bob = asSpeakerId("bob");
    const sharedAlignment: AlignmentWord<RefT>[] = [
      word("a1", 0, 1, "alice"),
      word("b1", 1, 2, "bob"),
      word("a2", 2, 3, "alice"),
      word("b2", 3, 4, "bob"),
      word("c1", 4, 5, "carol"),  // not in any route — won't appear in map
    ];
    const routes = [
      { speakerId: alice, alignment: sharedAlignment },
      { speakerId: bob, alignment: sharedAlignment },
    ];

    const map = buildAlignmentBySpeaker(routes);

    expect(map.get(alice)?.map((w) => w.word)).toEqual(["a1", "a2"]);
    expect(map.get(bob)?.map((w) => w.word)).toEqual(["b1", "b2"]);
    expect(map.has(asSpeakerId("carol"))).toBe(false);
  });

  it("skips routes without a speakerId (single-speaker / narrator)", () => {
    const alice = asSpeakerId("alice");
    const routes = [
      { alignment: [word("a", 0, 1, "alice")] }, // no speakerId
      { speakerId: alice, alignment: [word("a", 0, 1, "alice")] },
    ];
    const map = buildAlignmentBySpeaker(routes);
    expect(map.size).toBe(1);
    expect(map.has(alice)).toBe(true);
  });

  it("first-wins when the same speakerId appears in multiple routes", () => {
    const alice = asSpeakerId("alice");
    const firstAlignment = [word("first-a", 0, 1, "alice")];
    const secondAlignment = [word("second-a", 5, 6, "alice")];
    const routes = [
      { speakerId: alice, alignment: firstAlignment },
      { speakerId: alice, alignment: secondAlignment },
    ];

    const map = buildAlignmentBySpeaker(routes);
    expect(map.get(alice)?.map((w) => w.word)).toEqual(["first-a"]);
  });
});
