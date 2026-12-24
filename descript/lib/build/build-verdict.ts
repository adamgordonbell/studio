/**
 * build-verdict.ts — whether a planned build may be saved, and what it replaces.
 *
 * In: what the plan placed and what the project holds under the composition's name. Out: a verdict.
 * A dry run is one of its answers, so it is refused by the same rules as the save it stands for.
 */

import { advice, EPISODE } from "../command-line.js";
import type { Stage } from "../episode/stage.js";

/** The composition already called that. */
export interface NameTaken {
  clips: number;
  /** What the command line says of it: nothing, `--replace` (then its stage decides), or `--replace
   *  --discard-comp-edits`. */
  replace: { kind: "not-asked" } | { kind: "if-rebuildable"; stage: Stage } | { kind: "whatever-it-holds" };
}

export type BuildVerdict =
  | { kind: "nothing-placed" }
  | { kind: "refused"; why: string }
  | { kind: "save" | "dry-run"; replaces?: { clips: number; rerun: string[] } };

export function buildVerdict(b: { name: string; matched: number; taken?: NameTaken; dryRun: boolean }): BuildVerdict {
  if (b.matched === 0) return { kind: "nothing-placed" };
  const go = b.dryRun ? "dry-run" : "save";
  if (!b.taken) return { kind: go };
  const { clips, replace } = b.taken;
  switch (replace.kind) {
    case "not-asked":
      return { kind: "refused", why: `Composition "${b.name}" already exists. Pass --replace to delete it first, or use a different --name.` };
    case "whatever-it-holds":
      return { kind: go, replaces: { clips, rerun: [] } };
    case "if-rebuildable":
      return replace.stage.state === "rebuildable"
        ? { kind: go, replaces: { clips, rerun: replace.stage.rerun } }
        : { kind: "refused", why: whyNotRebuilt(b.name, replace.stage) };
  }
}

/** A frozen composition holds work a rebuild cannot give back (lib/episode/stage.ts reads that from the
 *  project's commit log): say what would be lost. The same goes for one the log says nothing about. */
function whyNotRebuilt(name: string, stage: Exclude<Stage, { state: "rebuildable" }>): string {
  const lost = stage.state === "frozen" ? stage.blocking.map((b) => `  ${b.at ? b.at.slice(0, 16).replace("T", " ") : "?"}  ${b.what}`) : [];
  return (
    (stage.state === "frozen"
      ? `Composition "${name}" is frozen: a rebuild would lose ${lost.length} edit(s) made since it was built.\n${lost.slice(0, 20).join("\n")}${lost.length > 20 ? `\n  … and ${lost.length - 20} more` : ""}\n`
      : `Composition "${name}": ${stage.reason}, so nothing says a rebuild is safe.\n`) +
    `To keep the composition: edit it in place, and ${advice("pull", EPISODE, { flags: { composition: name } })} makes the draft follow it.\n` +
    `To try the draft without touching it: build under another --name.\n` +
    `To rebuild from the draft anyway, pass --discard-comp-edits.`
  );
}
