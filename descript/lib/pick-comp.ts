/**
 * pick-comp.ts — which composition a typed name means: the one rule every command, the FST server
 * and the FST client share. Browser-clean: it imports types only, no node builtins.
 *
 * The rule (`selectComposition`): the exact name; else the same name ignoring case; else the only
 * composition whose name contains it, ignoring case. None, or several at the stage that decides,
 * is a miss — never a guess. A caller says how a miss is told: `requireComposition` throws it with
 * the names listed, and a command prints it and exits 2 (`compositionOrExit`, cli/shared.ts).
 *
 * No name given is a different question, answered by `soleComposition`.
 */

import type { ResolvedComposition } from "./types.js";

/** A composition's display name, "?" when unnamed (the shared naming convention). */
export const cname = (c: ResolvedComposition): string => c.composition.name ?? "?";

/** What carries a composition's name: a resolved composition, or a raw one (or any `{ name }`). */
type NamedComposition = { composition: { name?: string } } | { name?: string };

/** What the rules here go by: its name, "?" when it has none. */
export const nameOf = (c: NamedComposition): string => ("composition" in c ? c.composition.name : c.name) ?? "?";

export type CompositionMatch<T> =
  | { status: "found"; comp: T }
  | { status: "none"; names: string[] }
  /** several qualify at the stage that decides: `candidates` are their names */
  | { status: "ambiguous"; candidates: string[]; names: string[] };

/** The composition `name` means, by the rule above. */
export function selectComposition<T extends NamedComposition>(comps: readonly T[], name: string): CompositionMatch<T> {
  const q = name.toLowerCase();
  const stages: ((n: string) => boolean)[] = [(n) => n === name, (n) => n.toLowerCase() === q, (n) => q !== "" && n.toLowerCase().includes(q)];
  const names = comps.map(nameOf);
  for (const matches of stages) {
    const hits = comps.filter((c) => matches(nameOf(c)));
    if (hits.length === 1) return { status: "found", comp: hits[0] };
    if (hits.length > 1) return { status: "ambiguous", candidates: hits.map(nameOf), names };
  }
  return { status: "none", names };
}

const list = (names: string[]) => names.map((n) => `\n  ${n}`).join("") || " (none)";

/** A typed name that means no composition, or several; or none typed where there are several. The
 *  message lists the names. */
export class CompositionNameError extends Error {
  override name = "CompositionNameError";
}

/** The composition `name` means; throws CompositionNameError when that is none or several. */
export function requireComposition<T extends NamedComposition>(comps: readonly T[], name: string): T {
  const m = selectComposition(comps, name);
  if (m.status === "found") return m.comp;
  throw new CompositionNameError(
    m.status === "ambiguous"
      ? `composition "${name}" is ambiguous: ${m.candidates.length} match:${list(m.candidates)}\nCompositions:${list(m.names)}`
      : `composition "${name}" not found. Compositions:${list(m.names)}`,
  );
}

/** The composition meant when none is named: the project's only one. Several, or none at all,
 *  throws CompositionNameError. */
export function soleComposition<T extends NamedComposition>(comps: readonly T[], projectName = "project"): T {
  if (comps.length === 1) return comps[0];
  throw new CompositionNameError(
    comps.length === 0 ? `"${projectName}" has no compositions.` : `--comp is required: "${projectName}" has ${comps.length} compositions:${list(comps.map(nameOf))}`,
  );
}

/** The FST editor's pick: no name takes the first `draft2*` composition, else the first; a name
 *  goes by the rule, a miss being null. The one exception is several compositions with exactly
 *  this name: the editor passes on the name of the one it has open, so the first is taken. */
export function pickCompByName<T extends NamedComposition>(comps: readonly T[], name: string | undefined): T | null {
  if (comps.length === 0) return null;
  if (!name) return comps.find((c) => /draft2/i.test(nameOf(c))) ?? comps[0];
  const m = selectComposition(comps, name);
  if (m.status === "found") return m.comp;
  return comps.find((c) => nameOf(c) === name) ?? null;
}

/** pickCompByName for a name someone typed or asked for: a miss throws, listing the names. */
export function requireCompByName<T extends NamedComposition>(comps: readonly T[], name: string): T {
  return pickCompByName(comps, name) ?? requireComposition(comps, name);
}
