/**
 * swap-parts.ts — a change of a document held as what each changed part was and is, so that it can be
 * taken back to the byte whatever made it.
 *
 *   in      two documents, or a document and the parts that differ
 *   out     the parts; the document with them changed
 *   owns    the form of a part, and refusing one the document no longer holds
 *   not     what the change means. It is worked out by comparing, so it fits the document it was made
 *           on, and any later change of the same places makes it refuse
 */
import { plainOf } from "../plain.js";
import type { DescriptDocument } from "../types.js";

/** A step into the document: a key, or a place in a list, with the id of what is there when it has one. */
export type Step = string | { i: number; id?: string };

export type SwapPart =
  /** one value for another; left out where there is none */
  | { at: Step[]; from?: unknown; to?: unknown }
  /** a run of a list of `of` items, from the `i`th on */
  | { at: Step[]; i: number; of: number; out: unknown[]; in: unknown[] }
  /** the order of an object's keys, once its values are in */
  | { at: Step[]; keysFrom: string[]; keysTo: string[] };

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const keysOf = (o: Obj): string[] => Object.keys(o).filter((k) => o[k] !== undefined);
const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
const idOf = (x: unknown): string | undefined => (isObj(x) && typeof x.id === "string" ? x.id : undefined);

/** What must change in `from` for it to be `to`. A part both share by reference is not looked into. */
export function partsBetween(from: DescriptDocument, to: DescriptDocument): SwapPart[] {
  const out: SwapPart[] = [];
  const look = (a: unknown, b: unknown, at: Step[]): void => {
    if (a === b) return;
    if (Array.isArray(a) && Array.isArray(b)) return list(a, b, at);
    if (isObj(a) && isObj(b)) return object(a, b, at);
    if (!same(a, b)) out.push({ at, ...(a === undefined ? {} : { from: a }), ...(b === undefined ? {} : { to: b }) });
  };
  const object = (a: Obj, b: Obj, at: Step[]): void => {
    const [was, now] = [keysOf(a), keysOf(b)];
    for (const k of new Set([...was, ...now])) look(a[k], b[k], [...at, k]);
    if (!same(was, now)) out.push({ at, keysFrom: was, keysTo: now });
  };
  const list = (a: unknown[], b: unknown[], at: Step[]): void => {
    if (a.length === b.length && a.every((x, i) => idOf(x) === idOf(b[i]))) {
      a.forEach((x, i) => { const id = idOf(x); look(x, b[i], [...at, { i, ...(id === undefined ? {} : { id }) }]); });
      return;
    }
    let i = 0, end = 0;
    while (i < a.length && i < b.length && same(a[i], b[i])) i++;
    while (end < a.length - i && end < b.length - i && same(a[a.length - 1 - end], b[b.length - 1 - end])) end++;
    out.push({ at, i, of: a.length, out: a.slice(i, a.length - end), in: b.slice(i, b.length - end) });
  };
  look(from, to, []);
  return structuredClone(out);
}

/** The same change the other way. */
export const swapped = (parts: readonly SwapPart[]): SwapPart[] =>
  parts.map((p): SwapPart => {
    if ("keysFrom" in p) return { at: p.at, keysFrom: p.keysTo, keysTo: p.keysFrom };
    if ("out" in p) return { at: p.at, i: p.i, of: p.of - p.out.length + p.in.length, out: p.in, in: p.out };
    return { at: p.at, ...("to" in p ? { from: p.to } : {}), ...("from" in p ? { to: p.from } : {}) };
  });

const said = (steps: readonly Step[]): string => steps.map((s) => (typeof s === "string" ? s : s.id ?? String(s.i))).join(" > ");

/** What is at the end of `steps`; undefined where there is nothing, or another thing. */
function reach(doc: unknown, steps: readonly Step[]): unknown {
  let node = doc;
  for (const s of steps) {
    if (typeof s === "string") node = isObj(node) ? node[s] : undefined;
    else {
      if (!Array.isArray(node)) return undefined;
      const list: readonly unknown[] = node;
      if (s.id === undefined || idOf(list[s.i]) === s.id) node = list[s.i];
      else {
        const others = list.filter((x) => idOf(x) === s.id); // it has moved up or down
        node = others.length === 1 ? others[0] : undefined;
      }
    }
  }
  return node;
}

/** Why the parts cannot be changed in `doc`: the first that is not as it was. Null when they can. */
export function partsFault(doc: DescriptDocument, parts: readonly SwapPart[]): string | null {
  const holds = (p: SwapPart): boolean => {
    const there = plainOf(reach(doc, p.at));
    if ("keysFrom" in p) return isObj(there);
    if ("out" in p) return Array.isArray(there) && there.length === p.of && same(there.slice(p.i, p.i + p.out.length), p.out);
    return same(there, p.from) && reach(doc, p.at.slice(0, -1)) !== undefined;
  };
  const moved = parts.find((p) => !holds(p));
  return moved ? `it cannot be put back, for this was changed since: ${said(moved.at)}. Undo the later edits first` : null;
}

/** Change the parts of `doc`, in place; throws when one is not as it was. */
export function swapPartsIn(doc: DescriptDocument, parts: readonly SwapPart[]): void {
  const fault = partsFault(doc, parts);
  if (fault) throw new Error(fault);
  for (const p of parts) {
    if ("keysFrom" in p) {
      const o = reach(doc, p.at) as Obj, plain = { ...plainOf(o) };
      for (const k of Object.keys(plain)) delete o[k];
      for (const k of p.keysTo) o[k] = plain[k];
    } else if ("out" in p) (reach(doc, p.at) as unknown[]).splice(p.i, p.out.length, ...structuredClone(p.in));
    else {
      const last = p.at[p.at.length - 1], key = typeof last === "string" ? last : last.i;
      const holder = reach(doc, p.at.slice(0, -1)) as Record<string | number, unknown>;
      if ("to" in p) holder[key] = structuredClone(p.to);
      else delete holder[key];
    }
  }
}
