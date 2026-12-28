/**
 * fst-commit-fuzz-util.ts — shared scaffolding for the commit equivalence + speed suites.
 *
 *  - loadDoc():      the ep122 UI-edit fixture (same doc the roundtrip suite uses)
 *  - mulberry32:     a tiny seeded PRNG so generated edits are deterministic + reproducible
 *  - randomFstEdit:  a random VALID trim / cut / redact edit derived from the live doc
 *  - installUuidMock/resetUuid: make applyEdits' internal crypto.randomUUID() deterministic,
 *      so the OLD (clone) and NEW (share) paths produce byte-identical docs for the SAME edit
 *      (both consume the same UUID sequence when reset between runs).
 */

import { vi } from "vitest";
import { asRef, asTrack } from "../lib/clock-types";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { resolveProject } from "../lib/doc-helpers.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import type { ResolvedProject, DescriptDocument } from "../lib/types.js";
import { splitSpot } from "../lib/fst/space-edits.js";
import type { FstEdit } from "../lib/fst/edits.js";
import { trackById } from "../lib/id-types.js";

export const COMP = "ui-edit-fixture";
const FIXTURE_GZ = join(__dirname, "fixtures/ui-edit/document.json.gz");

export function loadDoc(): DescriptDocument {
  return JSON.parse(gunzipSync(readFileSync(FIXTURE_GZ)).toString("utf-8")) as DescriptDocument;
}
export const cloneJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export { mulberry32 } from "./seeded-rng.js";
const pick = <T>(rng: () => number, xs: T[]): T => xs[Math.floor(rng() * xs.length)];

// ─── deterministic UUIDs (so OLD and NEW paths agree on generated IDs) ───────────
let uuidCounter = 0;
/** A spy, so the file's end puts the real one back (test/setup/globals-as-found.ts). */
export function installUuidMock(): void {
  // apply-edits.ts and doc-helpers.ts both call `globalThis.crypto.randomUUID()` (the Web
  // Crypto global, per the browser-clean crypto shim, migration-research/12 A0) — patch that
  // one instance and it covers every makeTau/randomUUID in the edit path.
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(uuidCounter++).padStart(12, "0")}`);
}
export function resetUuid(): void {
  uuidCounter = 0;
}

// ─── valid-edit generator ────────────────────────────────────────────────────────
const MIN = 0.05;

/** Build a random VALID FstEdit from the live doc. Returns null for a degenerate pick (caller
 *  retries). `op` forces a kind; otherwise it's chosen by rng.
 *
 *  `remove-taus` / `absorb` / `merge` are here because they were the ops still forced down the
 *  round-trip path — the ones a sliver walk hits most, at ~600ms each (refetch + reresolve +
 *  relint) against ~0ms for the optimistic ones. The stated reason was that they change tau
 *  COUNT and the hash tripwire "has no lane vocabulary" for that; the tripwire is actually a
 *  whole-document SHA-1, and piece ids are already minted deterministically so both sides
 *  agree. This generator is what turns that argument into evidence: the equivalence suite
 *  proves the share path is byte-identical for them too, which is the real precondition for
 *  applying them optimistically. */
export function randomFstEdit(
  project: ResolvedProject,
  rng: () => number,
  op?: "trim" | "cut" | "redact" | "remove-taus" | "absorb" | "merge" | "space" | "split",
): FstEdit | null {
  const kind = op ?? (["trim", "cut", "redact"] as const)[Math.floor(rng() * 3)];
  const rc = project.compositions.find((c) => c.composition.name === COMP);
  if (!rc) return null;

  if (kind === "remove-taus") {
    // delete 1-3 comp clips outright (the sliver "remove" row); ids only, no geometry
    const taus = rc.composition.timeline.superTau.taus.filter((t) => t.audioSegment?.mediaRefId);
    if (taus.length < 4) return null;
    const n = 1 + Math.floor(rng() * 3);
    const ids: string[] = [];
    for (let i = 0; i < n; i++) { const t = pick(rng, taus); if (!ids.includes(t.id)) ids.push(t.id); }
    return { op: "remove-taus", comp: COMP, tauIds: ids } as unknown as FstEdit;
  }

  if (kind === "absorb") {
    // Dissolve a clip into its previous neighbour: drop it AND grow the neighbour's end to
    // take its place. The neighbour must be SAME-REF and the sliver must be the next same-ref
    // clip in comp order — that is what makes the sliver itself the trim's bound (see the
    // ORDER MATTERS note on buildAbsorbSliverEdits), so growing to the sliver's source end is
    // legal. Growing past it is what the guard rejects.
    const taus = rc.composition.timeline.superTau.taus;
    for (let i = 1; i < taus.length; i++) {
      const s = taus[i].audioSegment, p = taus[i - 1].audioSegment;
      if (!s?.mediaRefId || !p?.mediaRefId || s.mediaRefId !== p.mediaRefId) continue;
      const end = s.offset! + s.duration!;
      if (end <= p.offset! + p.duration!) continue;   // sliver is behind the neighbour in source
      return { op: "absorb", comp: COMP, sliverTauId: taus[i].id, tauId: taus[i - 1].id,
        edge: "end", toSrcTime: end } as unknown as FstEdit;
    }
    return null;
  }

  if (kind === "merge") {
    // Collapse a run of contiguous same-ref clips into one. The fixture carries no such run
    // (it is a built comp — contiguous pieces only appear once an edit splits one), so the
    // caller is expected to manufacture one first; return the head of any run present.
    const taus = rc.composition.timeline.superTau.taus;
    for (let i = 0; i + 1 < taus.length; i++) {
      const a = taus[i].audioSegment, b = taus[i + 1].audioSegment;
      if (!a?.mediaRefId || !b?.mediaRefId || a.mediaRefId !== b.mediaRefId) continue;
      if (Math.abs((a.offset! + a.duration!) - b.offset!) > 1e-6) continue;
      return { op: "merge", comp: COMP, headTauId: taus[i].id } as unknown as FstEdit;
    }
    return null;
  }

  if (kind === "split" || kind === "space") {
    const taus = rc.composition.timeline.superTau.taus, i = 1 + Math.floor(rng() * (taus.length - 1)), a = taus[i].audioSegment;
    if (!a?.mediaRefId || !taus[i - 1].audioSegment?.mediaRefId) return null;
    if (kind === "space") return { op: "space", comp: COMP, at: { before: taus[i].id }, seconds: 0.1 + rng() };
    const at = splitSpot(project, COMP, taus[i].id, asRef(a.offset + a.duration * rng()));
    return typeof at === "number" ? { op: "split", comp: COMP, tauId: taus[i].id, toSrcTime: at, ...(rng() < 0.5 ? { space: 0.5 } : {}) } : null;
  }

  if (kind === "trim") {
    const kept = deriveViewSegments(rc, { threshold: 5 }).filter(
      (s): s is Extract<ReturnType<typeof deriveViewSegments>[number], { type: "kept" }> =>
        s.type === "kept" && s.sourceEnd - s.sourceStart > 4 * MIN,
    );
    if (!kept.length) return null;
    const c = pick(rng, kept);
    const edge = rng() < 0.5 ? "end" : "start";
    const len = c.sourceEnd - c.sourceStart;
    const bite = MIN + rng() * (len - 2 * MIN); // inward amount, leaves >= MIN
    const toSrcTime = edge === "end" ? c.sourceEnd - bite : c.sourceStart + bite;
    return { op: "trim", comp: COMP, tauId: c.tauId, edge, toSrcTime: asRef(toSrcTime) };
  }

  if (kind === "cut") {
    // excise an interior span from a comp clip (in the tau's own offset coordinate)
    const taus = rc.composition.timeline.superTau.taus.filter(
      (t) => t.audioSegment?.mediaRefId && (t.audioSegment.duration ?? 0) > 4 * MIN,
    );
    if (!taus.length) return null;
    const t = pick(rng, taus);
    const off = t.audioSegment!.offset ?? 0;
    const dur = t.audioSegment!.duration!;
    const s0 = off + MIN + rng() * (dur * 0.5);
    const s1 = Math.min(off + dur - MIN, s0 + (MIN + rng() * 0.3));
    if (s1 - s0 < 0.02) return null;
    return { op: "cut", comp: COMP, tauId: t.id, s0: asRef(s0), s1: asRef(s1) };
  }

  // redact one track over a real word span (source-time coordinate)
  const tr = pick(rng, project.tracks);
  const words = tr.formattedWords.filter((w) => w.endTime - w.startTime > 0.1);
  if (!words.length) return null;
  const w = pick(rng, words);
  return { op: "redact", clock: "track", track: trackById(tr.mediaRef.id), s0: asTrack(w.startTime), s1: asTrack(w.endTime) };
}

/** A fresh resolved project off the fixture (independent doc each call). */
export const freshProject = (): ResolvedProject => resolveProject(loadDoc());
