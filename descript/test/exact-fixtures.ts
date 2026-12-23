/**
 * exact-fixtures.ts — what the exact tier (vitest.config.ts EXACT_TESTS) shares: the
 * whole-episode fixtures, loaded once, and the undo and comparison steps the
 * undo exactness tests all take.
 *
 * Loading is most of what these files used to repeat: `freshProject()` is ~0.5 s, the roll-up's
 * own reading of it (`rolledUp`, a full rebuild) ~2 s more, the stored-breaks project ~2.5 s,
 * an app-written backup 1-6 s; and a file asked for one in every test. They are built once per
 * worker and read-only, which is checked (test/shared-docs.ts).
 */
import { expect } from "vitest";
import { kept, keptAsync, project } from "./shared-docs.js";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { backupProject } from "./fixture-docs.js";
import { fullRebuild, scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";

export { shared, sharedAsync } from "./shared-docs.js";

/** The ui-edit fixture (ep122), as `freshProject()` resolves it. */
export const uiEdit = (): ResolvedProject => kept("ui-edit", freshProject, project);

/** The roll-up's own reading of ui-edit (a full rebuild), so a claim is about the undo, not
 *  about the fixture's stored text differing from ours. */
export const rolledUp = (): ResolvedProject => kept("ui-edit:rolled-up", () => fullRebuild(uiEdit()), project);

/** The project whose stored sequence text lacks a track's break (stored-breaks-fixture.ts). */
export const storedBreaks = (): ReturnType<typeof scenario> => kept("stored-breaks", () => scenario(), (s) => project(s.p0));

/** A backup under test/fixtures, resolved (`"116/116.debackup"`). */
export const backup = (rel: string): Promise<ResolvedProject> => keptAsync(rel, () => backupProject(rel), project);

/** ui-edit or a backup by its name, which starts with its folder's ("112/112.debackup"). No episode
 *  is named here: a fixture's name in a shared helper makes every test that imports it depend on it. */
export const episode = (name: string): Promise<ResolvedProject> =>
  name === "ui-edit" ? Promise.resolve(uiEdit()) : backup(`${name.split("-")[0]}/${name}.debackup`);

// ─── comparisons ────────────────────────────────────────────────────────────

const words = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");

/** Every track clip, every field an undo must give back: id, source, span and duration to the
 *  bit, gain, speed, text. */
export const trackClips = (p: ResolvedProject) =>
  p.tracks.map((t) =>
    t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.mediaRefId, x.audioSegment?.offset, x.audioSegment?.duration, x.audioSegment?.gain, x.audioSegment?.speed, x.text?.string]),
  );
/** The first sequence's text as resolved (words and separators). */
export const seqText = (p: ResolvedProject) => words(p.sequences[0].formattedWords);
/** The first sequence's STORED transcript, clip by clip, as the document holds it. */
export const storedSeq = (p: ResolvedProject) =>
  (p.doc.transcripts ?? []).find((t) => t.id === p.sequences[0].transcript?.id)?.timeline.superTau.taus.map((t) => t.text?.string);
/** Every composition clip's stored text. */
export const storedComps = (p: ResolvedProject) => p.compositions.map((c) => c.taus.map((t) => t.text?.string));
/** Every composition's text as resolved. */
export const compTexts = (p: ResolvedProject) => p.compositions.map((c) => words(c.formattedWords));
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
/** Every composition whole: its clips (every field, ids included) and its other tracks (markers, cards). */
export const comps = (p: ResolvedProject) => p.compositions.map((c) => sorted(c.composition));

// ─── the two undo paths ─────────────────────────────────────────────────────

/** The command line's undo (`descript revert`): `rows` undone against `log`, nothing refused. */
export function cliUndo(p: ResolvedProject, rows: ActionEntry[], log: ActionEntry[] = rows, live = new Set(rows.map((r) => r.id))) {
  const u = undoRows(p, rows, { live, log });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  return { project: u.project, entries: u.done.map((d) => d.entry) };
}

/** The editor's undo (⌘Z, cli/fst-serve.ts): one row at a time, newest first, each plan
 *  applied whole, on the share path unless `share: false`. */
export async function editorUndo(p: ResolvedProject, rows: ActionEntry[], log: ActionEntry[] = rows, { share = true } = {}): Promise<ResolvedProject> {
  for (const row of [...rows].reverse()) {
    await new Promise((r) => setImmediate(r)); // test/tick.ts
    const plan = computeEditorRevert(p, row, log);
    if (!plan.ok) throw new Error(plan.reason);
    p = applyEdits(p, plan.edits, share ? { share: true } : {});
  }
  return p;
}
