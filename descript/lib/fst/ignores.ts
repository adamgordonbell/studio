/**
 * fst/ignores.ts — persisted per-project dismissals for lint findings.
 *
 * The problems panel's suspicion rows (tau-filler, tau-cut-sound) are editorial
 * calls: the editor keeps most of them. "Ignore" records that call so the finding
 * stops resurfacing on every re-lint. One JSON file per project under
 * `.fst-ignores/` (gitignored, like `.labels/`), keyed by the finding's stable
 * identity: rule + speaker + source span. The detectors are deterministic from the
 * labeling file, so a source span re-identifies the same finding across re-lints.
 *
 * Consumers: fst-serve marks /lint rows through `isIgnored` (the problems panel
 * hides them behind an "ignored" chip, with an Unignore button → `removeIgnore`);
 * the remove-fillers batch op skips ignored hits (an editor's "keep this one"
 * beats auto-apply).
 */

import type { RefT } from "../clock-types.js";
import path from "node:path";
import { fstStateDir, objectsUnder, readStateFile, updateStateFile } from "./state-dir.js";
import { sameFinding, type FindingProbe } from "./finding-id.js";
import { placeOf, probeOf, type Spanned } from "./finding-stamp.js";
import type { Place } from "../place.js";
import type { RuleName } from "../lint/rule-names.js";
import { sequencesOf } from "../audio/sequence-of.js";
import type { SliverKeep } from "../resolve-slivers-edits.js";
import type { ResolvedProject } from "../types.js";

export interface IgnoreEntry {
  rule: RuleName; // lint rule name (tau-filler, tau-cut-sound, …; a retired name on an older entry, read as the rule it became)
  speaker?: string; // track/speaker name the finding was reported on
  /** The finding's span on the clock its RULE files on (finding-id.ts `FindingId.s0`). */
  s0: RefT;
  s1: RefT;
  /** stable word-run span (see finding-id.ts) — the drift-proof identity for
   *  tau-filler, whose cut span (s0/s1) moves under re-labeling; entries recorded
   *  before this field bridge on s0 (== run start for un-upgraded rows) */
  run?: [RefT, RefT];
  /** which edge of its clip a tau-cut-sound is at; an entry without one dismisses either */
  cutEdge?: "start" | "end";
  /** per-track raw-clock spans (see finding-id.ts) — the shift-stable identity
   *  for sequence-clock rules; entries recorded before this field match on s0/s1 */
  raw?: Place;
  text?: string; // display only — what the ignored finding said
  at?: string; // ISO date the ignore was recorded (display only)
  /** comp the user was working in when they ignored (display scoping only — the
   *  History view lists the row under that comp; MATCHING stays comp-blind, an
   *  ignore dismisses its finding in every comp). Absent on older entries. */
  comp?: string;
}

/** The ignores folder (FST_STATE_DIR-aware; see state-dir.ts). */
export const ignoresDir = (): string => fstStateDir("ignores");

function fileFor(projectId: string, dir: string): string {
  return path.join(dir, `${projectId}.json`);
}

/** Read a project's ignore list ([] if none yet; a corrupt file is set aside, see readStateFile). */
export function readIgnores(projectId: string, dir: string = ignoresDir()): IgnoreEntry[] {
  return readStateFile(fileFor(projectId, dir), (json) => objectsUnder<IgnoreEntry>(json, "ignores"), "findings ignored before now show as open again.") ?? [];
}

const change = (projectId: string, dir: string, to: (list: IgnoreEntry[]) => IgnoreEntry[] | undefined): IgnoreEntry[] =>
  updateStateFile(fileFor(projectId, dir), { read: () => readIgnores(projectId, dir), text: (ignores) => JSON.stringify({ ignores }, null, 2) + "\n" }, to).now;

/** Append an ignore (idempotent — a matching entry is not duplicated) and persist.
 *  Returns the updated list. */
export function addIgnore(projectId: string, entry: IgnoreEntry, dir: string = ignoresDir()): IgnoreEntry[] {
  return change(projectId, dir, (list) => (isIgnored(list, entry) ? undefined : [...list, { ...entry, at: entry.at ?? new Date().toISOString() }])); // full ISO: History sorts within the day
}

/** Remove the entry matching the finding (rule + speaker + span) and persist.
 *  Returns the updated list. */
export function removeIgnore(
  projectId: string,
  f: FindingProbe,
  dir: string = ignoresDir(),
): IgnoreEntry[] {
  return change(projectId, dir, (list) => list.filter((e) => !isIgnored([e], f)));
}

/** True if the finding matches a recorded ignore — plain span or any shared
 *  track's raw-clock span (survives sequence shifts; see finding-id.ts). */
export function isIgnored(
  list: IgnoreEntry[],
  f: FindingProbe,
): boolean {
  return list.some((e) => sameFinding(e, f));
}

/** "Did the editor ignore this one?" for a batch step that plans `rule`'s findings itself (the
 *  silence trim, the sliver resolve) from bare spans. Each is placed on the tracks of its sequence
 *  as `project` stands, as /lint does its rows, so a batch skips exactly the rows the panel
 *  shows as ignored. */
export function ignoredIn(project: ResolvedProject, rule: RuleName, list: IgnoreEntry[]): (f: Spanned) => boolean {
  if (list.length === 0) return () => false;
  const sequences = sequencesOf(project);
  return (f) => isIgnored(list, probeOf(sequences, rule, f));
}

/** The dismissals to store for the slivers a resolve judged harmless: the entries /ignore would write.
 *  `project`: the document their spans are read in. */
export function dismissalsOf(project: ResolvedProject, keeps: readonly SliverKeep[], comp: string | undefined): IgnoreEntry[] {
  const sequences = sequencesOf(project);
  return keeps.map(({ refId, ...k }) => ({ ...k, raw: placeOf(sequences, k.rule, { refId, srcStart: k.s0, srcEnd: k.s1 }), comp }));
}
