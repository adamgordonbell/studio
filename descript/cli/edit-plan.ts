/**
 * cli/edit-plan.ts — what a `descript edit` command line asks for: which ops, in which order, on
 * what, with which options. Pure: words in, a plan or the reason there is none out. Knows nothing
 * of the project, the ops' code or the console.
 */

import { waitsForApply } from "../lib/command-table.js";
import { SCOPABLE_OPS } from "../lib/edit-scope.js";
import type { FillerPool } from "../lib/remove-fillers-edits.js";
import { asSeq, type SeqT } from "../lib/clock-types.js";
import { parseSpan } from "../lib/utils.js";
import { flagAs, numFlag } from "./flags.js";

// resolve-slivers and merge-contiguous run EARLY and in that order. Both are structural
// tidy-ups that change no text — resolve-slivers dissolves build gaps into a neighbour and
// drops orphan trim stubs (≤50ms, inaudible length), merge collapses clips that only LOOK
// like two. Running them before the cutting
// ops means the later passes see the timeline an editor would describe, not the one the UI
// happened to leave: fewer, cleaner clips, so every downstream op has fewer seams to reason
// about and every downstream lint has fewer rows that are really the same place twice.
// slivers before merge, because absorbing removes a clip and can leave the two survivors
// contiguous — merge then collapses them. The reverse order leaves that pair uncollapsed.
export const PIPELINE_ORDER = ["create-composition", "apply-strikes", "resolve-slivers", "merge-contiguous", "spread-crosstalk", "spread-tight-seam", "remove-continuers", "remove-fillers", "redact-bleeds", "apply-effects", "clear-effects", "silence", "reset-sequence-words", "reset-sequence-breaks", "adopt-rollup"] as const;

export type OperationName = (typeof PIPELINE_ORDER)[number];

const LEGACY_ALIASES: Record<string, { op: OperationName; defaults?: OptionTexts }> = {
  "trim-silence": { op: "silence" },
  "speed-silence": { op: "silence", defaults: { speed: "2" } },
  "absorb-slivers": { op: "resolve-slivers" }, // 2026-10-30: absorb is now one of its verdicts
};

/** The ops that ARE the return gate's remedies: the gate would stop the very fix. */
const GATE_REMEDIES = new Set<OperationName>(["reset-sequence-words", "reset-sequence-breaks", "adopt-rollup"]);

const POOLS = ["default", "auto", "seam-safe", "word-safe", "near-word"] as const satisfies readonly (FillerPool | "default")[];

/** `--pool`: which fillers. Throws on a name that is none of them. */
export function parsePool(text: string): FillerPool {
  const pool = POOLS.find((p) => p === text);
  if (!pool) throw new Error(`must be ${POOLS.join(" | ")} (got "${text}")`);
  return pool;
}

/** `--speed`: 0 is a trim. */
export const speedFlag = (o: { speed?: string }): number => numFlag(o, "speed", { min: 0 }) ?? 0;
/** `--max-spread`, in seconds. */
export const maxSpreadFlag = (o: { "max-spread"?: string }): number | undefined => numFlag(o, "max-spread", { above: 0 });
/** `--range <time>-<time>`: a stretch of the sequence. */
export const rangeFlag = (o: { range?: string }): [SeqT, SeqT] | undefined => flagAs(o, "range", (s) => parseSpan(s, asSeq));

/** The value flags of `edit`, by the names they are typed under. */
export interface EditFlags {
  composition?: string;
  sequence?: string;
  draft?: string;
  name?: string;
  speed?: string;
  from?: string;
  pool?: string;
  only?: string;
  "max-spread"?: string;
  range?: string;
  "keep-breaths"?: string;
}

/** Options as text, under the names the ops go by: from the flags, or from edit-defaults.yaml. */
export interface OptionTexts {
  compositionName?: string;
  sequence?: string;
  draft?: string;
  name?: string;
  speed?: string;
  from?: string;
  pool?: string;
  only?: string;
  maxSpread?: string;
  range?: string;
  keepBreaths?: string;
}

interface InComposition { compositionName?: string }
interface InSequence { sequenceName?: string }

/** What each op is told. */
export interface OpOptions extends Record<OperationName, object> {
  "create-composition": InSequence & { compositionName?: string };
  /** `from`: the struck markdown file. */
  "apply-strikes": InComposition & { from: string };
  "resolve-slivers": InComposition;
  "merge-contiguous": InComposition;
  "spread-crosstalk": { maxSpread?: number };
  "spread-tight-seam": object;
  "remove-continuers": object;
  "remove-fillers": InComposition & { pool?: FillerPool };
  "redact-bleeds": InComposition;
  "apply-effects": object;
  "clear-effects": object;
  /** `speed`: 0 is a trim. */
  "silence": InComposition & { speed: number; keepBreaths?: true };
  "reset-sequence-words": InSequence & { range?: [SeqT, SeqT] };
  "reset-sequence-breaks": InSequence & { range?: [SeqT, SeqT] };
  "adopt-rollup": InSequence;
}

const inComposition = ({ compositionName }: OptionTexts): InComposition => ({ compositionName });
const filling = (o: OptionTexts) => ({ ...inComposition(o), pool: flagAs(o, "pool", parsePool) });
const inRange = (o: OptionTexts) => ({ sequenceName: o.sequence, range: rangeFlag(o) });

const READ_OPTIONS: { [K in OperationName]: (o: OptionTexts) => OpOptions[K] } = {
  "create-composition": (o) => ({ sequenceName: o.sequence, compositionName: o.name }),
  "apply-strikes": (o) => {
    if (!o.from) throw new Error("apply-strikes needs --from <struck.md> (produced by: descript dump <project> --comp <name> --strikes)");
    return { ...inComposition(o), from: o.from };
  },
  "resolve-slivers": inComposition,
  "merge-contiguous": inComposition,
  "spread-crosstalk": (o) => ({ maxSpread: maxSpreadFlag({ "max-spread": o.maxSpread }) }),
  "spread-tight-seam": () => ({}),
  "remove-continuers": () => ({}),
  "remove-fillers": filling,
  "redact-bleeds": inComposition,
  "apply-effects": () => ({}),
  "clear-effects": () => ({}),
  "silence": (o) => ({ ...inComposition(o), speed: speedFlag(o), ...(o.keepBreaths !== undefined ? { keepBreaths: true as const } : {}) }),
  "reset-sequence-words": inRange,
  "reset-sequence-breaks": inRange,
  "adopt-rollup": (o) => ({ sequenceName: o.sequence }),
};

/** Is this run a dry one, and what would make it save? An op with no undo, alone or among others, waits for `--apply`. */
export function howItSaves(ops: readonly OperationName[], flags: { "dry-run"?: string; apply?: string }): { dryRun: boolean; toSave: string } {
  const waits = waitsForApply("edit", ops.join(","));
  return { dryRun: flags["dry-run"] !== undefined || (waits && flags.apply === undefined), toSave: waits ? "pass --apply to save" : "run without --dry-run to save" };
}

/** One op and its own options. */
export type PlannedOp<K extends OperationName = OperationName> = { [P in K]: { op: P; options: OpOptions[P] } }[K];

/** What `op` is told, out of the options given. Throws on one it needs and does not get, and on a value
 *  it cannot take. */
export function plannedOp<K extends OperationName>(op: K, given: OptionTexts): PlannedOp<K> {
  return { op, options: READ_OPTIONS[op](given) };
}

export interface EditPlan {
  /** each once, in the order they run */
  ops: OperationName[];
  /** the project as typed; null asks for a pick */
  input: string | null;
  /** the options given, under the names the ops read */
  options: OptionTexts;
  /** said before anything runs */
  notes: string[];
  needsReturnGate: boolean;
}

const given = (o: OptionTexts): OptionTexts => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Read `edit <op>[,<op>…] [project] [composition]` and its flags. An alias's options give way to
 *  a flag; a composition may be the third word. Returns why there is no plan as lines; throws
 *  FlagError on a flag value no op could take. */
export function planEditRun(positional: readonly string[], flags: EditFlags): { plan: EditPlan } | { error: string[] } {
  const [typedOps = "", input = null, thirdWord] = positional;
  speedFlag(flags);
  maxSpreadFlag(flags);
  rangeFlag(flags);
  flagAs(flags, "pool", parsePool);

  const { composition, "max-spread": maxSpread, "keep-breaths": keepBreaths, ...same } = flags;
  // only what was given: an option left out must not hide an alias's or a default
  const options = given({ ...same, compositionName: composition ?? thirdWord, maxSpread, keepBreaths });

  const notes: string[] = [];
  const asked = new Set<OperationName>();
  const aliasOptions: OptionTexts = {};
  for (const word of typedOps.split(",")) {
    if (word === "build-composition") return { error: [`"build-composition" is now a separate command: descript build <project> --draft <path>`] };
    const op = PIPELINE_ORDER.find((o) => o === word);
    const alias = Object.hasOwn(LEGACY_ALIASES, word) ? LEGACY_ALIASES[word] : undefined;
    if (op) asked.add(op);
    else if (alias) {
      notes.push(`(note: "${word}" is deprecated, use "${alias.op}" instead)`);
      asked.add(alias.op);
      Object.assign(aliasOptions, alias.defaults);
    } else return { error: [`Unknown operation: ${word || typedOps}`, `Available: ${PIPELINE_ORDER.join(", ")}`, `Legacy: ${Object.keys(LEGACY_ALIASES).join(", ")}`] };
  }
  const ops = PIPELINE_ORDER.filter((o) => asked.has(o));

  if (options.only !== undefined) {
    const bad = ops.filter((o) => !SCOPABLE_OPS.has(o));
    if (bad.length > 0) return { error: [`--only scopes per-clip ops only (${[...SCOPABLE_OPS].join(", ")}); not: ${bad.join(", ")}`] };
    if (options.compositionName === undefined) return { error: ["--only needs --composition <name> (the clips it filters by belong to one composition)"] };
  }
  return { plan: { ops, input, options: { ...aliasOptions, ...options }, notes, needsReturnGate: !ops.every((o) => GATE_REMEDIES.has(o)) } };
}
