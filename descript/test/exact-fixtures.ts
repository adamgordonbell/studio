/**
 * exact-fixtures.ts — what the exact tier (vitest.config.ts EXACT_TESTS) shares: the
 * whole-episode fixtures, loaded once per test file, and the undo and comparison steps the
 * undo exactness tests all take.
 *
 * Loading is most of what these files used to repeat: `freshProject()` is ~0.5 s, the roll-up's
 * own reading of it (`rolledUp`, a full rebuild) ~2 s more, the stored-breaks project ~2.5 s,
 * an app-written backup 1-6 s; and a file asked for one in every test. Vitest gives each test
 * file its own module registry, so a memo here is one load per file, and the files still run
 * in parallel.
 *
 * Every test treats a shared fixture as read-only: `applyEdits` returns a new document on both
 * paths and leaves its input alone (fst-optimistic-cases and fst-commit-handlers-equivalence prove
 * the share path does), and a test that changes a document `structuredClone`s it first. That
 * is checked, not assumed: each shared document is hashed when it is made, and an `afterAll`
 * here fails the file if any of them changed.
 */
import { afterAll, expect } from "vitest";
import { createHash } from "node:crypto";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { backupProject } from "./fixture-docs.js";
import { fullRebuild, scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";

const hashDoc = (d: DescriptDocument) => createHash("sha1").update(JSON.stringify(d)).digest("hex");

const memo = new Map<string, unknown>();
const guarded: { key: string; doc: DescriptDocument; hash: string }[] = [];

/** Watch `docs` for the rest of the file: the afterAll below fails if any of them changes. */
function guard(key: string, docs: DescriptDocument[]) {
  docs.forEach((doc, i) => guarded.push({ key: docs.length > 1 ? `${key}[${i}]` : key, doc, hash: hashDoc(doc) }));
}

/** `build()` once per test file under `key`; `docs` names the documents in it to guard. */
export function shared<T>(key: string, build: () => T, docs: (v: T) => DescriptDocument[]): T {
  if (memo.has(key)) return memo.get(key) as T;
  const v = build();
  memo.set(key, v);
  guard(key, docs(v));
  return v;
}

/** The same for an async build (a backup is unzipped): the promise is shared. */
export function sharedAsync<T>(key: string, build: () => Promise<T>, docs: (v: T) => DescriptDocument[]): Promise<T> {
  if (memo.has(key)) return memo.get(key) as Promise<T>;
  const v = build().then((x) => (guard(key, docs(x)), x));
  memo.set(key, v);
  return v;
}

afterAll(() => {
  for (const g of guarded) expect(hashDoc(g.doc), `the shared fixture "${g.key}" was changed by a test`).toBe(g.hash);
});

/** The ui-edit fixture (ep122), as `freshProject()` resolves it. */
export const uiEdit = (): ResolvedProject => shared("ui-edit", freshProject, (p) => [p.doc]);

/** The roll-up's own reading of ui-edit (a full rebuild), so a claim is about the undo, not
 *  about the fixture's stored text differing from ours. fix-run-helpers' `start()`. */
export const rolledUp = (): ResolvedProject => shared("ui-edit:rolled-up", () => fullRebuild(uiEdit()), (p) => [p.doc]);

/** The project whose stored sequence text lacks a track's break (stored-breaks-fixture.ts). */
export const storedBreaks = (): ReturnType<typeof scenario> => shared("stored-breaks", scenario, (s) => [s.p0.doc]);

/** A backup under test/fixtures, resolved (`"116/116.debackup"`). */
export const backup = (rel: string): Promise<ResolvedProject> => sharedAsync(rel, () => backupProject(rel), (p) => [p.doc]);

/** ui-edit or a backup by its episode name ("112" → 112/112.debackup, "120-full" → 120/120-full.debackup). */
export const episode = (name: string): Promise<ResolvedProject> =>
  name === "ui-edit" ? Promise.resolve(uiEdit()) : backup(name === "120-full" ? "120/120-full.debackup" : `${name}/${name}.debackup`);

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
