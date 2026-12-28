/** What a `descript edit` command line asks for (cli/edit-plan.ts), and what each op reports (cli/edit-report.ts). */
import { describe, expect, it } from "vitest";
import { howItSaves, plannedOp, planEditRun, PIPELINE_ORDER, type EditFlags, type OperationName, type PlannedOp } from "../cli/edit-plan.js";
import { formatOpStats, spreadBatchStats, type OpStats } from "../cli/edit-report.js";
import { OPERATIONS } from "../cli/edit-project.js";
import { FlagError } from "../cli/flags.js";
import { commandLine } from "../lib/command-line.js";
import { waitsForApply } from "../lib/command-table.js";
import { asComp, asSeq } from "../lib/clock-types.js";

const plan = (words: string, flags: EditFlags = {}) => {
  const r = planEditRun(words.split(" "), flags);
  if ("error" in r) throw new Error(r.error.join("\n"));
  return r.plan;
};
const why = (words: string, flags: EditFlags = {}) => {
  const r = planEditRun(words.split(" "), flags);
  return "error" in r ? r.error.join("\n") : "a plan";
};

describe("planEditRun", () => {
  it("runs each op once, in the pipeline's order", () => {
    expect(plan("silence,remove-fillers,silence p").ops).toEqual(["remove-fillers", "silence"]);
    expect(plan([...PIPELINE_ORDER].reverse().join(",")).ops).toEqual(PIPELINE_ORDER);
  });
  it("an alias is its op, said so, and its options give way to a flag", () => {
    const p = plan("speed-silence,silence p");
    expect(p).toMatchObject({ ops: ["silence"], options: { speed: "2" }, notes: ['(note: "speed-silence" is deprecated, use "silence" instead)'] });
    expect(plan("speed-silence p", { speed: "3" }).options.speed).toBe("3");
  });
  it("takes the project, and a composition as the third word unless a flag names one", () => {
    expect(plan("silence").input).toBeNull();
    expect(plan("silence p draft1")).toMatchObject({ input: "p", options: { compositionName: "draft1" } });
    expect(plan("silence p draft1", { composition: "draft2" }).options).toEqual({ compositionName: "draft2" });
  });
  it("hands the flags on under the names the ops read", () => {
    expect(plan("spread-crosstalk p", { "max-spread": "2", sequence: "s" }).options).toEqual({ maxSpread: "2", sequence: "s" });
  });
  it.each(["nope", "silence,nope", "", "toString", "silence,"])("refuses op %j", (word) => {
    expect(why(`${word} p`)).toMatch(/^Unknown operation: .*\nAvailable: create-composition, /);
  });
  it("build-composition is another command", () => expect(why("build-composition p")).toContain("descript build <project>"));
  it("--only: per-clip ops, in a composition that is named", () => {
    expect(why("silence,redact-bleeds p c", { only: "Narration" })).toMatch(/--only scopes per-clip ops only .*; not: redact-bleeds/);
    expect(why("silence p", { only: "Narration" })).toMatch(/--only needs --composition/);
    expect(plan("silence p c", { only: "Narration" }).options.only).toBe("Narration");
  });
  it("skips the return gate only when every op is its remedy", () => {
    expect(plan("reset-sequence-words,reset-sequence-breaks p").needsReturnGate).toBe(false);
    expect(plan("reset-sequence-words,silence p c").needsReturnGate).toBe(true);
  });
  it.each<EditFlags>([{ speed: "fast" }, { "max-spread": "0" }, { range: "5" }, { pool: "all" }])("refuses %j", (flags) => {
    expect(() => planEditRun(["silence", "p"], flags)).toThrow(FlagError);
  });
});

describe("an op with no undo saves nothing without --apply", () => {
  it.each([["adopt-rollup", true], ["silence,adopt-rollup", true], ["silence", false], ["reset-sequence-words", false]])("%s: %s", (ops, waits) => {
    expect(waitsForApply("edit", ops)).toBe(waits);
    expect(commandLine("edit", ops, { more: ["p"] })).toBe(`descript edit ${ops} p${waits ? " --apply" : ""}`);
    expect(commandLine("edit", ops, { more: ["p"], preview: true })).toBe(`descript edit ${ops} p${waits ? "" : " --dry-run"}`);
    const dry = (flags: object) => howItSaves(plan(`${ops} p`).ops, flags).dryRun;
    expect([dry({}), dry({ apply: "true" }), dry({ apply: "true", "dry-run": "true" })]).toEqual([waits, false, true]);
  });
});

describe("plannedOp: the options of one op, read once", () => {
  it("gives each op its own, as what they are", () => {
    const o = { compositionName: "c", sequence: "s", name: "New", speed: "2", maxSpread: "1.5", pool: "auto", range: "0:01-0:02" };
    expect(plannedOp("silence", o)).toEqual({ op: "silence", options: { compositionName: "c", speed: 2 } });
    expect(plannedOp("silence", {}).options.speed).toBe(0);
    expect(plannedOp("create-composition", o).options).toEqual({ sequenceName: "s", compositionName: "New" });
    expect(plannedOp("spread-crosstalk", o).options).toEqual({ maxSpread: 1.5 });
    expect(plannedOp("remove-fillers", o).options).toEqual({ compositionName: "c", pool: "auto" });
    expect(plannedOp("reset-sequence-words", o).options).toEqual({ sequenceName: "s", range: [1, 2] });
  });
  it("throws on one it needs and does not get, and on a value it cannot take", () => {
    expect(() => plannedOp("apply-strikes", {})).toThrow("apply-strikes needs --from <struck.md>");
    expect(() => plannedOp("remove-fillers", { pool: "all" })).toThrow(FlagError);
  });
  it("an op with another's options does not compile", () => {
    const ok: PlannedOp = { op: "silence", options: { speed: 0 } };
    // @ts-expect-error the struck file is not optional
    const noFile: PlannedOp = { op: "apply-strikes", options: { compositionName: "c" } };
    // @ts-expect-error a speed is a number by the time an op has it
    const text: PlannedOp = { op: "silence", options: { speed: "2" } };
    // @ts-expect-error adopt-rollup takes no range
    const range: PlannedOp = { op: "adopt-rollup", options: { sequenceName: "s", range: [asSeq(1), asSeq(2)] } };
    expect([ok, noFile, text, range]).toHaveLength(4);
  });
});

it("the ops that change one composition's clips, and so refuse to guess which", () => {
  expect(PIPELINE_ORDER.filter((op) => OPERATIONS[op].oneComposition)).toEqual([
    "apply-strikes", "resolve-slivers", "merge-contiguous", "remove-fillers", "redact-bleeds", "silence",
  ]);
});

const words = { places: 0, onlyStored: 0, onlyOurs: 0 } as OpStats["adopt-rollup"]["words"];
const picks = { places: 2, onlyStored: 1, onlyOurs: 3 } as OpStats["adopt-rollup"]["words"];
const spread: OpStats["spread-crosstalk"] = {
  rows: 4, applied: 2, totalSilence: 1.25,
  skipped: [{ time: "0:09.0", reason: "no room", text: "right" }],
  covered: [{ time: "0:05.0", reason: "in the spread at 0:04.0", text: "yeah" }],
  sample: [{ time: "0:01.0", dir: "don→adam", d: 0.5, alt: 0.75, text: "[a] so" }, { time: "0:02.0", dir: "adam→don", d: 0.75, text: "[b] but" }],
  fallbacks: [{ time: "0:02.0", reason: "no viable plan", text: "but" }],
};
const strikes = { compositionName: "c", tausBefore: 9, wordsIn: 10, wordsComp: 10, strikeRegions: 2, tausEdited: 2, blockedWords: 4, blockedSeconds: 1.5, skipped: [] } as OpStats["apply-strikes"];

/** One or more results per op; a new op does not compile without one. */
const SAMPLES: { [K in OperationName]: OpStats[K][] } = {
  "create-composition": [{ sequenceName: "s", compositionName: "c", duration: 61, created: true }],
  "apply-strikes": [strikes, { ...strikes, wordsIn: 11, skipped: [{ tauId: "t1", text: "a b", reason: "text differs" }] } as OpStats["apply-strikes"]],
  "resolve-slivers": [{ compositionName: "c", slivers: 5, absorbed: 2, bySide: { prev: 1, next: 1 }, secondsPreserved: 0.4, deleted: 1, secondsDeleted: 0.05, kept: 1, pauses: 1, listen: 1, sample: [{ time: "0:01.0", action: "absorb" as never, why: "quiet" }] }],
  "merge-contiguous": [{ runs: 1, tausRemoved: 2, blocked: [{ comp: "c", reason: "speed" }, { comp: "c", reason: "speed" }], perComp: [{ comp: "c", runs: 1, tausRemoved: 2, longest: 3 }] }],
  "spread-crosstalk": [spread],
  "spread-tight-seam": [spread],
  "remove-continuers": [{ trackCount: 2, hasCombined: true, continuerCount: 16, transcribedCount: 15, untranscribedCount: 1, totalDuration: 4, bySpeaker: { don: { count: 16, duration: 4, samples: [{ time: "0:01", timeRaw: "1.0s", text: "mm" }] } } as never, seqEdits: 1, compEdits: 2, turnSkipped: [{ time: "0:03", speaker: "don", text: "yeah so" }] }],
  "remove-fillers": [{ compositionName: "c", totalTaus: 9, detected: { free: 3, near: 2, embedded: 1 }, pool: "auto", hesitationFree: 3, underOther: 1, ignored: 1, lowConfSkipped: 1, covered: 2, tausEdited: 2, timeSaved: 0.8, bySpeaker: { don: { count: 2, seconds: 0.8 } }, sample: [{ time: "0:01.0", text: "um", speaker: "don" }] }],
  "redact-bleeds": [{ compositionName: "c", findings: { mute: 3, listenFirst: 1 }, ignored: 1, targets: 2, byWhat: { word: 1, noise: 1 }, applied: 1, skipped: [{ spec: { speaker: "don", s0: 1, s1: 1.5 } as never, reason: "gone" }], bySpeaker: { don: { count: 1, seconds: 0.25 } }, sample: [{ time: "0:01.0", speaker: "don", span: "1.0-1.5" }] }],
  "apply-effects": [{ scenesModified: 2, scenesSkipped: 1, effectsAdded: 4 }],
  "clear-effects": [{ tracks: [{ track: "ann", effects: ["compressor", "limiter (off)"] }], listen: [
    { composition: "cut", from: asComp(61), to: asComp(63.5), text: "turned up", volume: [2.24, 2.24] }, { composition: "cut", from: asComp(70), to: asComp(71), text: "said later", recording: "pickup.wav", volume: [0.5, 1] },
  ] }, { tracks: [], listen: [] }],
  "silence": [{ totalTimeSaved: 3 } as OpStats["silence"]],
  "reset-sequence-words": [{ sequence: "s", stretches: 1, onlyStored: 1, onlyOurs: 2, comps: 1, range: [asSeq(1), asSeq(2)] }, { sequence: "s", stretches: 2, onlyStored: 2, onlyOurs: 1, comps: 0 }],
  "reset-sequence-breaks": [{ sequence: "s", compared: 90, byKind: {}, changed: 3, causes: "2 by the app", words: picks, range: [asSeq(1), asSeq(2)] }, { sequence: "s", compared: 90, byKind: {}, changed: 0, causes: "", words }],
  "adopt-rollup": [{ sequence: "s", version: 4, words: picks, separators: 2 } as unknown as OpStats["adopt-rollup"], { sequence: "s", version: 4, words, separators: 0 } as unknown as OpStats["adopt-rollup"]],
};

describe("formatOpStats", () => {
  it.each(PIPELINE_ORDER)("%s", (op) => {
    const text = SAMPLES[op].map((stats) => formatOpStats(op, stats as never).join("\n")).join("\n--\n");
    expect(text).toMatchSnapshot();
    expect(text).not.toMatch(/undefined|NaN|\[object/);
  });
});

it("spreadBatchStats: the sample names the offer not taken, and tags the turn only where rows have one", () => {
  const row = (s0: number, more: object) => ({ s0, text: "so then", ...more });
  const applied = [row(2, { applied: { first: "b", second: "a", d: 0.5 }, offers: [{ first: "a", second: "b", d: 0.9 }, { first: "b", second: "a", d: 0.5 }], turn: "a", fallback: "no plan" }), row(1, { applied: { first: "a", second: "b", d: 0.2 }, offers: [{ first: "a", second: "b", d: 0.2 }] })];
  const res = { rows: [1, 2, 3], applied, totalSilence: 0.7, skipped: [row(3, { skip: "no room" })], covered: [] } as never;
  const s = spreadBatchStats(res, true);
  expect(s.sample).toEqual([{ time: "0:01.0", dir: "a→b", d: 0.2, alt: undefined, text: "[?] so then" }, { time: "0:02.0", dir: "b→a", d: 0.5, alt: 0.9, text: "[a] so then" }]);
  expect(s.fallbacks).toEqual([{ time: "0:02.0", reason: "no plan", text: "so then" }]);
  expect(spreadBatchStats(res, false).sample[0].text).toBe("so then");
});
