#!/usr/bin/env tsx
/**
 * Rename voices (speaker labels) in a live Descript project.
 *
 * Usage: descript rename-voices <project> old1:new1[,old2:new2 ...] [--dry-run] [--force]
 *
 * Fixes projects created before `create --speakers` was used: track-derived voice
 * names like "host_cleaned" become clean labels ("Host") so `dump --sequence`
 * emits `> Host:` and replace-sequence-transcript's voiceMap lookup resolves.
 *
 * Saves unless --dry-run, through the save gate, after a backup of the project as it was. --force
 * loads a project with structural errors, and saves past the gate's findings, listing them.
 */
import { fileURLToPath } from "node:url";
import { resolveProject } from "../lib/doc-helpers.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags } from "./flags.js";
import { finishLiveEdit } from "./live-edit.js";
import { resolveProjectId } from "./shared.js";
import { EXIT, runMain } from "./exit.js";

async function main(): Promise<void> {
  const { positional: [input, mapArg], options } = commandFlags("rename-voices", { booleans: ["dry-run", "force"] });
  if (!input || !mapArg) {
    console.error("Usage: descript rename-voices <project> old1:new1[,old2:new2] [--dry-run] [--force]");
    process.exit(EXIT.error);
  }
  const renames = new Map(
    mapArg.split(",").map((pair) => {
      const [oldName, newName] = pair.split(":");
      if (!oldName || !newName) throw new Error(`Bad pair: ${pair}`);
      return [oldName.trim().toLowerCase(), newName.trim()] as const;
    }),
  );
  const force = "force" in options;

  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project } = await store.load(projectId, { force });
  const { doc } = project;
  const voices = doc.voices ?? [];
  if (!voices.length) throw new Error("Document has no voices");

  let changed = 0;
  for (const v of voices) {
    const next = renames.get(v.name.trim().toLowerCase());
    if (next && next !== v.name) {
      console.log(`  voice ${v.id.substring(0, 8)}: "${v.name}" -> "${next}"`);
      v.name = next;
      changed++;
    }
  }
  if (!changed) {
    store.discard(projectId);
    console.log("No matching voices; nothing to do.");
    console.log("Voices present:", voices.map((v) => v.name).join(", "));
    return;
  }

  // names no clip by its id: what the project already had does not stop it
  if (!(await finishLiveEdit({ store, projectId, project: resolveProject(doc), apply: !("dry-run" in options), toSave: "run without --dry-run to save", forcePastGate: force, oldFindingsOk: true, inPlace: [`${changed} voice(s) renamed`] }))) return;
  console.log(`Saved. ${changed} voice(s) renamed.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
