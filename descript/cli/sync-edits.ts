#!/usr/bin/env tsx
/**
 * sync-edits.ts — Bring a Studio project's Descript cut up to date, if it changed.
 *
 * Reads <dir>/project.yaml (written by studio pull / export-edits), fetches the Descript
 * composition, and rewrites each track's .edits.msm only when its keep ranges differ, so an
 * unchanged cut leaves every file (and Studio's comp-proxy cache, keyed on the file) alone.
 * Studio's compile runs this first, so editing the composition in Descript and re-rendering
 * just works.
 *
 * Usage:
 *   just descript sync-edits <dir> [--force] [--verbose]
 *
 * Cheap when nothing changed: project.yaml records the project's history head at the last sync,
 * and an unmoved head skips the full fetch. --force compares anyway (e.g. after a hand edit).
 *
 * Exit codes (cli/exit.ts): 0 synced or unchanged · 2 no Descript to ask (the edits on disk stand) ·
 * 1 a track's media was replaced in Descript (studio pull again to download it).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { getDescriptJWT, fetchDocument, fetchLiveHead } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { formatTimeTenths } from "../lib/utils.js";
import { editsFileName } from "../lib/extract-edits.js";
import {
  assetGuidOf,
  compositionCuts,
  cutFile,
  findCompositionByIdOrName,
  notCarried,
  recordedTrack,
  type CompositionCuts,
  type SourceCut,
} from "../lib/composition-source.js";
import { commandFlags } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { EXIT, runMain, type Exit } from "./exit.js";

interface ProjectYaml {
  descript?: {
    projectId: string;
    compositionName: string;
    /** stable across renames in Descript; preferred over the name when present */
    compositionId?: string;
    /** the project's history head at the last sync: unchanged head = nothing to fetch */
    syncedHead?: string;
    tracks?: { name: string; file: string; assetGuid: string }[];
  };
}

/** The keep lines of an .edits.msm, without its comment lines (which carry a sync timestamp). When a keep plays
 *  (`# at`, on its own line) is part of the cut: an edit to one source moves the others. */
export function keepLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/** "52 → 54 cuts, 5:46.4 → 5:49.6" for the log. */
export function describeChange(before: string[], after: string[]): string {
  const total = (ls: string[]): number =>
    ls.reduce((s, l) => {
      const [a, b] = l.split("#")[0].split("-").map(Number);
      return s + (b - a);
    }, 0);
  return `${before.length} → ${after.length} kept pieces, ${formatTimeTenths(total(before) / 1000)} → ${formatTimeTenths(total(after) / 1000)}`;
}

/** project.yaml with descript.syncedHead set, everything else as written. */
export function setSyncedHead(yaml: string, ref: string): string {
  if (/^ {2}syncedHead: .*$/m.test(yaml)) return yaml.replace(/^ {2}syncedHead: .*$/m, `  syncedHead: ${ref}`);
  return yaml.replace(/^descript:\n/m, `descript:\n  syncedHead: ${ref}\n`);
}

export async function syncEdits(dir: string, verbose = false, force = false): Promise<Exit> {
  const yamlPath = path.join(dir, "project.yaml");
  if (!fs.existsSync(yamlPath)) {
    console.error(`No project.yaml in ${dir}: not a Descript-backed project`);
    return EXIT.error;
  }
  const meta = (parseYaml(fs.readFileSync(yamlPath, "utf-8")) as ProjectYaml).descript;
  if (!meta?.projectId || !meta.compositionName) {
    console.error(`${yamlPath} has no descript.projectId / compositionName`);
    return EXIT.error;
  }

  // Descript keeps a history: if its head hasn't moved since the last sync, nothing in the project
  // changed, so skip loading it. (A moved head may be an edit to another composition; the keep
  // comparison below decides.)
  let jwt: string;
  try {
    jwt = getDescriptJWT();
    const missing = (meta.tracks ?? []).some(
      (t) => !fs.existsSync(path.join(dir, editsFileName(t.name))),
    );
    if (!force && !missing && meta.syncedHead) {
      const { headRef } = await fetchLiveHead(jwt, meta.projectId);
      if (headRef === meta.syncedHead) {
        console.log(`Descript: "${meta.compositionName}" unchanged`);
        return EXIT.done;
      }
    }
  } catch (err) {
    console.warn(
      `⚠ Descript: couldn't check "${meta.compositionName}" (${(err as Error).message}); using the cut on disk`,
    );
    return EXIT.error;
  }

  let composition, plays: CompositionCuts, headRef: string | undefined;
  // The fetch narrates every step; a compile wants one line, so hold its log unless --verbose.
  const log = console.log;
  if (!verbose) console.log = () => undefined;
  try {
    const fetched = await fetchDocument(jwt, meta.projectId, { readOnly: true });
    const doc = fetched.doc;
    headRef = fetched.headRef;
    const resolved = resolveProject(doc);
    composition = findCompositionByIdOrName(resolved.compositions, {
      id: meta.compositionId,
      name: meta.compositionName,
    });
    plays = compositionCuts(composition, resolved.sequences);
  } catch (err) {
    console.warn(
      `⚠ Descript: couldn't check "${meta.compositionName}" (${(err as Error).message}); using the cut on disk`,
    );
    return EXIT.error;
  } finally {
    console.log = log;
  }

  // Only the tracks this project took (project.yaml), not every track the composition plays.
  const known = meta.tracks ?? [];
  const taken = known.length
    ? known.map((t) => ({ name: t.name, guid: t.assetGuid as string | undefined, on: recordedTrack(plays.cuts, t) }))
    : plays.cuts.flatMap((cut) => cut.tracks.map((track) => ({ name: track.name, guid: undefined, on: { cut, track } })));

  // Media replaced in Descript (re-recorded, re-uploaded): new cuts would land on the old file.
  const replaced = taken.filter((t) => {
    const now = t.on && assetGuidOf(t.on.track.mediaRef);
    return t.guid && now && now !== t.guid;
  });
  if (replaced.length > 0) {
    console.warn(
      `⚠ Descript: the media for ${replaced.map((t) => t.name).join(", ")} changed in "${meta.compositionName}". ` +
        `Run studio pull again to download it; keeping the cut on disk.`,
    );
    return EXIT.refused;
  }

  const syncedAt = new Date().toISOString();
  const changed: string[] = [];
  const written = new Set<SourceCut>();
  for (const { name, on } of taken) {
    if (!on) {
      console.warn(`⚠ Descript: "${meta.compositionName}" no longer plays ${name}; keeping its cut on disk`);
      continue;
    }
    written.add(on.cut);
    const file = editsFileName(name);
    const editsPath = path.join(dir, file);
    const next = cutFile(on.cut, plays, { compositionName: composition.composition.name ?? meta.compositionName, syncedAt }, file);
    const before = fs.existsSync(editsPath) ? keepLines(fs.readFileSync(editsPath, "utf-8")) : [];
    const after = keepLines(next);
    if (before.join("\n") === after.join("\n")) continue;
    fs.writeFileSync(editsPath, next);
    changed.push(`${file} (${describeChange(before, after)})`);
  }
  for (const line of notCarried(plays, written)) console.warn(`⚠ Descript: ${line}`);
  console.log(
    changed.length
      ? `Descript: "${meta.compositionName}" changed, synced ${changed.join("; ")}`
      : `Descript: "${meta.compositionName}" unchanged`,
  );
  let yaml = fs.readFileSync(yamlPath, "utf-8");
  if (headRef) yaml = setSyncedHead(yaml, headRef);
  // Renamed in Descript: found by id, so keep the name in project.yaml current for people reading it.
  const liveName = composition.composition.name;
  if (liveName && liveName !== meta.compositionName) {
    yaml = yaml.replace(/^ {2}compositionName: .*$/m, `  compositionName: "${liveName}"`);
    console.log(`Descript: composition renamed "${meta.compositionName}" → "${liveName}"`);
  }
  fs.writeFileSync(yamlPath, yaml);
  return EXIT.done;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positional: [dir], options } = commandFlags("sync-edits", { booleans: ["verbose", "force"] });
  if (!dir) {
    console.error("Usage: just descript sync-edits <dir>");
    process.exit(EXIT.error);
  }
  runMain(async () => {
    process.exit(await syncEdits(inputPath(dir), "verbose" in options, "force" in options));
  });
}
