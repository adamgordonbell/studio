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
 * unique). A scene whose only clip of an id is renamed keeps its markers, cards and
 * pins on that clip. Every kind of scene is looked at, pinned layers included, which
 * the lint rule does not do yet. Saved as ONE commit, through the save gate, after a
 * backup. Timeline content is untouched:
 * only ids change.
 *
 * Usage:
 *   npx tsx cli/fix-dup-tau-ids.ts <project-id>            # repair
 *   npx tsx cli/fix-dup-tau-ids.ts <project-id> --check    # report only (no write)
 *
 * Prerequisites: NO fst-serve holding this project open — its in-memory head
 * won't know about this commit, and its next persist would fork a branch the
 * server then MERGES (the original track-desync incident class). This command
 * probes the usual ports (FST_PORT or 8772, the test server's, plus any --port N) and REFUSES if one answers; stop the server first
 * (or pass --force if the probe hit is genuinely another project). --force also saves
 * past the save gate's findings, listing them: a renamed clip whose text had already
 * drifted reads as a new finding.
 */

import http from "node:http";
import { fileURLToPath } from "node:url";
import { getDescriptJWT, jwtTimeRemaining } from "../lib/descript-api.js";
import { deterministicId } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { documentScenes } from "../lib/app-validate.js";
import type { DescriptDocument, SceneBase, Tau, TauAnchor, Transcript } from "../lib/types.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { finishLiveEdit } from "./live-edit.js";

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

/** What to call a scene in a report. */
function sceneLabel({ list, scene }: ReturnType<typeof documentScenes>[number]): string {
  const id = (scene.id ?? "?").slice(0, 8);
  switch (list) {
    case "compositions": return `composition "${scene.name}"`;
    case "transcripts": return `transcript ${((scene as Partial<Transcript>).transcriptVoiceoverRefId ?? "?").slice(0, 8)}`;
    case "sequenceScenes": return `track scene ${id}`;
    case "pinScenes": return `pinned layer "${scene.name}" ${id}`;
    case "restorableScenes": return `restorable scene ${id}`;
  }
}

/** Give every clip whose id an earlier clip has an id of its own, in place, in scenes of every
 *  kind. Where the scene is left with no clip of the old id, the markers, cards and pins it
 *  anchored to that clip follow it; where the first copy is in the same scene, they stay with it. */
export function remintDuplicateTauIds(doc: DescriptDocument): { old: string; new: string; where: string }[] {
  const scenes = documentScenes(doc);
  const seen = new Map<string, string>(); // id → where first seen
  const allIds = new Set<string>();
  const tausOf = (scene: SceneBase): Tau[] => scene.timeline?.superTau?.taus ?? [];
  for (const { scene } of scenes) for (const t of tausOf(scene)) if (t.id) allIds.add(t.id);
  const renames: { old: string; new: string; where: string }[] = [];
  for (const s of scenes) {
    const taus = tausOf(s.scene);
    const label = sceneLabel(s);
    const moved = new Map<string, string>();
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
      if (!moved.has(id)) moved.set(id, fresh);
    }
    if (moved.size === 0) continue;
    for (const t of taus) moved.delete(t.id);
    for (const track of Object.values(s.scene.timeline) as { components?: { tauAnchor?: TauAnchor }[] }[]) {
      if (!Array.isArray(track?.components)) continue;
      for (const c of track.components) {
        const to = c.tauAnchor && moved.get(c.tauAnchor.tauId);
        if (to) c.tauAnchor!.tauId = to;
      }
    }
  }
  return renames;
}

async function main(): Promise<void> {
  const { positional: [project], options } = commandFlags({ values: ["port"], booleans: ["check", "force"] });
  const check = "check" in options;
  const force = "force" in options;
  const extra = orFlagExit(() => numFlag(options, "port", { min: 1, max: 65535, int: true }));
  if (extra !== undefined) PROBE_PORTS.push(extra);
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
  const store = new ProjectStore(jwt);
  const { project: loaded } = await store.load(project, { force: true });
  const renames = remintDuplicateTauIds(loaded.doc);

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

  // the doubled ids it cannot help finding in the project are what it is here to repair
  if (!(await finishLiveEdit({ store, projectId: project, project: resolveProject(loaded.doc), apply: true, forcePastGate: force, oldFindingsOk: true }))) return;
  console.log(`\n--- Repair complete ---`);
  console.log(`Re-run lint (tau-id-unique should be clean) before further edits.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
