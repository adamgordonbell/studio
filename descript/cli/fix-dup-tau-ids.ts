#!/usr/bin/env tsx
/**
 * fix-dup-tau-ids.ts — repair duplicate tau ids in a project, in place.
 *
 * Edits target taus BY ID (replaceTau), so a duplicated id makes an edit land on
 * whichever copy is found first — a real "final cut" corruption (2026-07-17):
 * a 0.12s silence-range resolved to the wrong copy of a duplicated id and
 * inserted 232s of material into one lane. The duplicates were minted by the
 * (since-fixed) replaceTau piece-id scheme when the same clip region was split
 * twice. The tau-id-unique lint DETECTS them; this command REPAIRS them.
 *
 * Repair: the FIRST occurrence of each id keeps it (markers/anchors resolve by
 * first match, so their targets are unchanged); every later occurrence gets a
 * fresh deterministic id (seeded off the old id + occurrence, salted until
 * unique). Posted as ONE in-place CRDT commit. Timeline content is untouched —
 * only `id` fields change.
 *
 * Usage:
 *   npx tsx cli/fix-dup-tau-ids.ts <project-id>            # repair
 *   npx tsx cli/fix-dup-tau-ids.ts <project-id> --check    # report only (no write)
 *
 * Prerequisites: NO fst-serve holding this project open — its in-memory head
 * won't know about this commit, and its next persist would fork a branch the
 * server then MERGES (the original track-desync incident class). This command
 * probes the usual ports (FST_PORT or 8772, the test server's, plus any --port N) and REFUSES if one answers; stop the server first
 * (or pass --force if the probe hit is genuinely another project).
 */

import http from "node:http";
import { getDescriptJWT, jwtTimeRemaining, createBackup, editProjectInPlace } from "../lib/descript-api.js";
import { deterministicId } from "../lib/store/apply-edits.js";
import type { DescriptDocument, Tau } from "../lib/types.js";

// The live viewer's port (FST_PORT, default 8772) + the Playwright fixture server; --port N adds more.
const PROBE_PORTS = [parseInt(process.env.FST_PORT ?? "", 10) || 8772, 8913];

function probeServer(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/edit-state", timeout: 500 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

/** Every timeline that owns taus, labeled — same walk as the tau-id-unique lint. */
function timelines(doc: DescriptDocument): { label: string; taus: Tau[] }[] {
  const out: { label: string; taus: Tau[] }[] = [];
  for (const comp of doc.compositions ?? []) {
    out.push({ label: `composition "${comp.name}"`, taus: comp.timeline?.superTau?.taus ?? [] });
  }
  for (const scene of doc.sequenceScenes ?? []) {
    const ref = scene.timeline?.superTau?.taus?.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
    out.push({ label: `track scene ${(scene.id ?? ref ?? "?").slice(0, 8)}`, taus: scene.timeline?.superTau?.taus ?? [] });
  }
  for (const transcript of doc.transcripts ?? []) {
    out.push({ label: `transcript ${(transcript.transcriptVoiceoverRefId ?? "?").slice(0, 8)}`, taus: transcript.timeline?.superTau?.taus ?? [] });
  }
  return out;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const force = args.includes("--force");
  const portAt = args.indexOf("--port");
  if (portAt >= 0) {
    const extra = parseInt(args[portAt + 1] ?? "", 10);
    if (!extra) throw new Error("--port needs a port number");
    PROBE_PORTS.push(extra);
  }
  const project = args.find((a, i) => !a.startsWith("--") && (portAt < 0 || i !== portAt + 1));
  if (!project) {
    console.error("Usage: npx tsx cli/fix-dup-tau-ids.ts <project-id> [--check] [--force] [--port <fst port>]");
    process.exit(1);
  }

  if (!check) {
    for (const port of PROBE_PORTS) {
      if (await probeServer(port)) {
        if (force) {
          console.warn(`⚠️  A server answers on :${port} — proceeding anyway (--force).`);
        } else {
          console.error(
            `ABORT: something answers on http://127.0.0.1:${port}/edit-state — an fst-serve may hold this\n` +
              `project's head in memory. An external commit now would fork a branch its next persist\n` +
              `gets server-MERGED over (the track-desync incident class). Stop the server first, or pass\n` +
              `--force if that port is serving a different project.`,
          );
          process.exit(1);
        }
      }
    }
  }

  console.log(`Authenticating...`);
  const jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);
  console.log(`Fetching live head of ${project} ...`);
  const live = await createBackup(jwt, project, { force: true });
  const original = live.doc;
  const edited = structuredClone(original);

  // Walk the CLONE, renaming every re-sighting of an id. First occurrence keeps it.
  const seen = new Map<string, string>(); // id → where first seen
  const allIds = new Set<string>();
  for (const { taus } of timelines(edited)) for (const t of taus) if (t.id) allIds.add(t.id);
  const renames: { old: string; new: string; where: string }[] = [];
  for (const { label, taus } of timelines(edited)) {
    for (let i = 0; i < taus.length; i++) {
      const id = taus[i].id;
      if (!id) continue;
      const firstAt = seen.get(id);
      if (firstAt === undefined) {
        seen.set(id, `${label}[${i}]`);
        continue;
      }
      let fresh = deterministicId(id + "|dedup" + renames.length);
      for (let salt = 1; allIds.has(fresh); salt++) {
        fresh = deterministicId(id + "|dedup" + renames.length + "|salt" + salt);
      }
      allIds.add(fresh);
      renames.push({ old: id, new: fresh, where: `${label}[${i}] (first copy at ${firstAt} keeps the id)` });
      taus[i].id = fresh;
    }
  }

  if (renames.length === 0) {
    console.log(`\nNo duplicate tau ids — nothing to repair.`);
    return;
  }
  console.log(`\n${renames.length} duplicate occurrence(s) to re-mint:`);
  for (const r of renames) console.log(`   ${r.old.slice(0, 8)} → ${r.new.slice(0, 8)}  at ${r.where}`);

  if (check) {
    console.log(`\n--check: duplicates present — run without --check to repair.`);
    process.exit(1);
  }

  console.log(`\nPosting repair as one in-place commit...`);
  const { newHeadRef, newServerIndex } = await editProjectInPlace(jwt, {
    projectId: project,
    originalDoc: original,
    editedDoc: edited,
    headRef: live.headRef,
    serverIndex: live.serverIndex,
  });
  console.log(`\n--- Repair complete ---`);
  console.log(`headRef:     ${live.headRef.slice(0, 16)}… → ${newHeadRef.slice(0, 16)}…`);
  console.log(`serverIndex: ${live.serverIndex} → ${newServerIndex}`);
  console.log(`Re-run lint (tau-id-unique should be clean) before further edits.`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
