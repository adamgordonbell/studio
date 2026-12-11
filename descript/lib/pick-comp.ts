/**
 * pick-comp.ts — the one composition-by-name matcher shared by fst-serve (server, cli/) and
 * the FST client (browser, client/). Browser-clean: it imports types only, no node builtins.
 *
 * Semantics are the server's (the superset): an empty project resolves to null; a missing
 * name picks the first `draft2*` composition, else `comps[0]` (the default-composition pick);
 * a given name resolves by exact match, else case-insensitive substring, else null. The
 * client always passes a concrete comp name, so it only ever exercises the exact/contains/null
 * tail — routing both callers through this keeps the two former hand-copies from drifting.
 */

import type { ResolvedComposition } from "./types.js";

/** A composition's display name, "?" when unnamed (the shared naming convention). */
export const cname = (c: ResolvedComposition): string => c.composition.name ?? "?";

/** The `--comp` default for read-only commands: a project with exactly one composition needs
 *  no name. Anything else throws, listing the compositions so the caller can name one. */
export function soleComposition(comps: ResolvedComposition[], projectName = "project"): ResolvedComposition {
  if (comps.length === 1) return comps[0];
  const names = comps.map((c) => `  ${cname(c).padEnd(24)} ${c.taus.length} taus`).join("\n");
  throw new Error(
    comps.length === 0
      ? `"${projectName}" has no compositions.`
      : `--comp is required — "${projectName}" has ${comps.length} compositions:\n${names}`,
  );
}

export function pickCompByName(
  comps: ResolvedComposition[],
  name: string | undefined,
): ResolvedComposition | null {
  if (comps.length === 0) return null;
  if (!name) return comps.find((c) => /draft2/i.test(cname(c))) ?? comps[0];
  return (
    comps.find((c) => cname(c) === name) ??
    comps.find((c) => cname(c).toLowerCase().includes(name.toLowerCase())) ??
    null
  );
}
