/**
 * parse-action-log.ts — what a project's action log says, read from the file's JSON. Pure.
 *
 * A row becomes edits when it is undone, so a row is only given back as one when it is one: each lane a
 * composition's or a track's, holding only what its kind holds, its bands pairs of times. A row that
 * is not is set apart with the reason and kept as it was (`skipped`), and the others still load: the
 * log is never cut down to what could be read.
 *
 * A file with no version is version 1's shape with fields missing (each `AppliedLane` field says since
 * when it is there). Every absence is a thing the types allow, so there is nothing to convert.
 */
import { isRuleName } from "../lint/rule-names.js";
import type { AppliedLane, LaneKind } from "./action-log.js";
import type { ActionEntry } from "./resolved.js";

export const LOG_VERSION = 1;

/** A row that could not be read, and why. */
export interface SkippedRow { why: string; row: unknown }
export interface ActionLog { rows: ActionEntry[]; skipped: SkippedRow[] }

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isStr = (x: unknown): boolean => typeof x === "string";
const isNum = (x: unknown): boolean => Number.isFinite(x);
const isPair = (x: unknown): boolean => Array.isArray(x) && x.length === 2 && x.every(isNum);
const isBeside = (x: unknown): boolean => x === null || isPair(x);
const isEnds = (x: unknown): boolean => Array.isArray(x) && x.length === 2 && x.every((e) => isObj(e) && isBeside(e.before) && isBeside(e.after));
const listOf = (is: (x: unknown) => boolean) => (x: unknown): boolean => Array.isArray(x) && x.every(is);
/** A clip without its text; `blank`, when there, is what a clip with no words held: never a word. */
const isClip = (x: unknown): boolean => isObj(x) && isStr(x.id) && (x.blank === undefined || (typeof x.blank === "string" && x.blank.trim() === ""));
const isSpan = (x: unknown): boolean => isObj(x) && isNum(x.offset) && isNum(x.duration);

type Keys<L> = L extends unknown ? keyof L : never;
/** Every field of a lane and what it must be when it is there: a new one does not compile until it is here. */
const FIELD: Record<Keys<AppliedLane>, (x: unknown) => boolean> = {
  refId: isStr,
  kind: isStr,
  comp: isStr,
  track: isStr,
  bands: (x) => Array.isArray(x) && x.length > 0 && x.every(isPair),
  trim: (x) => typeof x === "boolean",
  src: (x) => isObj(x) && isStr(x.track) && listOf(isPair)(x.bands),
  ends: listOf((x) => isObj(x) && isStr(x.track) && listOf(isEnds)(x.bands) && (x.host === undefined || isEnds(x.host))),
  host: isSpan,
  clip: isClip,
  anchors: listOf((x) => isObj(x) && isStr(x.id) && isNum(x.location) && (x.tie === undefined || isNum(x.tie))),
  said: isStr,
  to: (x) => isObj(x) && isStr(x.id) && isSpan(x),
  before: (x) => x === null || isStr(x),
  ahead: listOf(isStr),
  wentWith: (x) => isObj(x) && isObj(x.components) && [...Object.values(x.components), x.layerOrder ?? [], x.cues ?? [], x.pinScenes ?? []].every(listOf((t) => isObj(t) && (isStr(t.was) || (isObj(t.was) && isStr(t.was.id))) && (t.before === null || isStr(t.before)))),
  text: listOf(isStr),
  split: listOf((x) => isObj(x) && isNum(x.at) && isStr(x.text)),
  storedTrailing: listOf(isObj),
  parted: listOf((x) => isObj(x) && isNum(x.at) && isStr(x.was) && isStr(x.left)),
  storedAround: isObj,
  silences: listOf((x) => isObj(x) && [x.from, x.to].every((t) => t === undefined || isNum(t)) && [x.before, x.after].every((t) => t === undefined || (isObj(t) && isStr(t.id) && isNum(t.duration) && typeof t.ends === "string")) && listOf((c) => isClip(c) && isSpan((c as { audioSegment?: unknown }).audioSegment))(x.silences)),
};

/** The fields a lane has, but for the ones every lane has and the ones typed as never there. */
type Holds<L> = { [P in keyof L]-?: P extends "refId" | "bands" | "kind" ? never : [L[P]] extends [undefined] ? never : P }[keyof L];
type OnA<Home extends "comp" | "track", K> = Home extends "track" ? Extract<AppliedLane, { track: string; kind: K }> : Exclude<Extract<AppliedLane, { kind: K }>, { track: string }>;
/** What each kind of lane holds, by whose clip it was made on; checked against the types both ways. */
const HOLDS: { [Home in "comp" | "track"]: { [K in LaneKind]: Record<Holds<OnA<Home, K>>, true> } } = {
  comp: {
    cut: { comp: true, trim: true, src: true, ends: true, host: true, clip: true, anchors: true, said: true, before: true, ahead: true, wentWith: true },
    mute: { comp: true, trim: true, src: true, ends: true, host: true, clip: true, anchors: true, said: true, before: true, ahead: true, wentWith: true },
    unmute: { comp: true, trim: true, src: true, ends: true, to: true },
    restore: { comp: true, trim: true, src: true, ends: true, host: true, clip: true, said: true, to: true },
    silence: { comp: true, trim: true },
  },
  track: {
    silence: { track: true, host: true, clip: true, text: true, split: true, storedTrailing: true, parted: true, storedAround: true, silences: true },
    cut: { track: true },
    restore: { track: true, storedAround: true, silences: true },
    mute: { track: true },
    unmute: { track: true },
  },
};
const has = <T extends object>(o: T, k: PropertyKey): k is keyof T => Object.prototype.hasOwnProperty.call(o, k);

/** Why this is no lane, or null. A field nobody here knows (a later build's) is let be. */
function laneFault(l: unknown): string | null {
  if (!isObj(l)) return "a lane is not an object";
  const home = l.track !== undefined ? "track" : "comp";
  const kind = l.kind as string;
  if (!has(HOLDS[home], kind)) return `no such kind of lane: ${String(l.kind)}`;
  for (const f of ["refId", "bands"]) if (l[f] === undefined) return `a lane has no ${f}`;
  for (const [f, v] of Object.entries(l)) {
    if (v === undefined || !has(FIELD, f)) continue;
    if (!FIELD[f](v)) return `a lane's ${f} cannot be read`;
    if (f !== "refId" && f !== "bands" && f !== "kind" && !has(HOLDS[home][kind], f)) return `a ${home === "comp" ? "composition" : "track"}'s ${kind} has no ${f}`;
  }
  return null;
}

const isPlan = (x: unknown): boolean => isObj(x) && isStr(x.first) && isStr(x.second) && [x.pFirst, x.pSecond, x.d].every(isNum) && (x.spacerIds === undefined || (isObj(x.spacerIds) && isStr(x.spacerIds.first) && isStr(x.spacerIds.second)));

/** What the fields of a row that say how it is undone, or which row it undoes, must be. */
const ROW: Record<Exclude<Keys<ActionEntry>, "applied" | "rule" | "s0" | "s1" | "message" | "manual">, (x: unknown) => boolean> = {
  id: isStr,
  op: isStr,
  at: isStr,
  comp: isStr,
  sequence: listOf(isStr),
  spread: isPlan,
  spreadRedo: isPlan,
  inverse: listOf((x) => isObj(x) && isStr(x.type)),
  uninvertible: isStr,
  mended: listOf(isStr),
  reverts: isStr,
  via: (x) => x === "undo" || x === "redo",
  runStamp: (x) => isObj(x) && isStr(x.id),
  maker: (x) => x === "editor" || (isObj(x) && isStr(x.command)),
  speaker: isStr,
  category: isStr,
  run: isPair,
  cutEdge: (x) => x === "start" || x === "end",
  raw: (x) => isObj(x) && Object.values(x).every(isPair),
  said: isStr,
};

/** Why this is no row of the log, or null. */
function rowFault(r: unknown): string | null {
  if (!isObj(r)) return "not an object";
  for (const f of ["op", "at"]) if (r[f] === undefined) return `it has no ${f}`;
  for (const [f, v] of Object.entries(r)) if (v !== undefined && has(ROW, f) && !ROW[f](v)) return `its ${f} cannot be read`;
  if (!r.manual) {
    if (!isRuleName(r.rule)) return `no such rule: ${String(r.rule)}`;
    if (!isNum(r.s0) || !isNum(r.s1) || !isStr(r.message)) return "it does not say which finding it cleared";
  }
  if (r.applied === undefined) return null;
  if (!Array.isArray(r.applied)) return "its lanes cannot be read";
  return r.applied.map(laneFault).find((why) => why !== null) ?? null;
}
const isRow = (r: unknown): r is ActionEntry => rowFault(r) === null;

/** The log in a file's JSON; undefined when it is no action log at all. Throws on one written by a later
 *  version, which is sound and not this one's to rewrite. */
export function parseActionLog(json: unknown): ActionLog | undefined {
  if (!isObj(json) || !Array.isArray(json.resolved)) return undefined;
  if (typeof json.version === "number" && json.version > LOG_VERSION) throw new NewerLog(json.version);
  const log: ActionLog = { rows: [], skipped: [] };
  // rows set apart before may be readable to this build
  const before = Array.isArray(json.skipped) ? (json.skipped as unknown[]).map((s) => (isObj(s) && "row" in s ? s.row : s)) : [];
  for (const row of [...before, ...(json.resolved as unknown[])]) {
    if (isRow(row)) log.rows.push(row);
    else log.skipped.push({ why: rowFault(row) ?? "", row });
  }
  // back in its place: a row that undoes another comes after it
  if (log.skipped.length < before.length) log.rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return log;
}

export class NewerLog extends Error {
  constructor(version: number) {
    super(`the action log is version ${version}, written by a newer build; this one reads up to ${LOG_VERSION}`);
  }
}

/** The file's text for a log. */
export const actionLogText = ({ rows, skipped }: ActionLog): string => JSON.stringify({ version: LOG_VERSION, resolved: rows, ...(skipped.length ? { skipped } : {}) }, null, 2) + "\n";
