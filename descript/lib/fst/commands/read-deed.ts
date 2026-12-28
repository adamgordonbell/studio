/**
 * commands/read-deed.ts — a deed out of a request body, every field checked: undefined for anything else.
 *
 * It decides which audio an edit is made on, so one field that makes no sense refuses the whole; nothing here
 * has a default. Pure.
 */
import { asTrack } from "../../clock-types.js";
import type { Deed, Run } from "./command.js";
import type { Band, Tape } from "./tape.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);
const id = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
/** Every one of a list that is not empty, or none of it. */
function all<T>(v: unknown, read: (x: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const out: T[] = [];
  for (const x of v as unknown[]) {
    const one = read(x);
    if (one === undefined) return undefined;
    out.push(one);
  }
  return out;
}
const band = (v: unknown): Band | undefined => {
  const [a, b, more] = Array.isArray(v) ? (v as unknown[]) : [];
  return typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) && a < b && more === undefined ? [asTrack(a), asTrack(b)] : undefined;
};
const bands = (v: unknown): Band[] | undefined => all(v, band);
function tape(v: unknown): Tape | undefined {
  const o = obj(v), out: Record<string, readonly Band[]> = {};
  if (!o || Object.keys(o).length === 0) return undefined;
  for (const [track, x] of Object.entries(o)) {
    const b = bands(x);
    if (!b) return undefined;
    out[track] = b;
  }
  return out;
}
function run(v: unknown): Run | undefined {
  const o = obj(v), ref = id(o?.ref), clip = id(o?.clip), on = tape(o?.tape);
  return o && ref && clip && on && typeof o.alone === "boolean" && typeof o.whole === "boolean" ? { ref, tape: on, clip, alone: o.alone, whole: o.whole } : undefined;
}

export function readDeed(v: unknown): Exclude<Deed, { kind: "revert" }> | undefined {
  const o = obj(v), comp = id(o?.comp);
  switch (o?.kind) {
    case "cut":
    case "delete-range": {
      const runs = all(o.runs, run);
      return comp && runs ? { kind: o.kind, comp, runs } : undefined;
    }
    case "trim": {
      if (!comp || (o.edge !== "start" && o.edge !== "end")) return undefined;
      const at = { kind: "trim", comp, edge: o.edge } as const;
      if (o.way === "in") {
        const r = run(o.run);
        return r && { ...at, way: "in", run: r };
      }
      const gives = obj(o.gives), ref = id(gives?.ref), on = tape(gives?.tape), beside = run(o.beside);
      return o.way === "out" && ref && on && beside ? { ...at, way: "out", gives: { ref, tape: on }, beside } : undefined;
    }
    case "silence":
    case "restore": {
      const track = id(o.track), on = bands(o.bands);
      return track && on ? { kind: o.kind, track, bands: on } : undefined;
    }
    default: return undefined;
  }
}
