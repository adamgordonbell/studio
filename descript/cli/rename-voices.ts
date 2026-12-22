#!/usr/bin/env tsx
/**
 * Rename voices (speaker labels) in a live Descript project.
 *
 * Usage: descript rename-voices <project> old1:new1[,old2:new2 ...]
 *
 * Fixes projects created before `create --speakers` was used: track-derived voice
 * names like "host_cleaned" become clean labels ("Host") so `dump --sequence`
 * emits `> Host:` and replace-sequence-transcript's voiceMap lookup resolves.
 */
import {
  ensureFreshJwt,
  editProjectInPlace,
  fetchDocument,
} from "../lib/descript-api.js";
import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";

async function main(): Promise<void> {
  const [input, mapArg] = commandFlags({}).positional;
  if (!input || !mapArg) {
    console.error("Usage: descript rename-voices <project> old1:new1[,old2:new2]");
    process.exit(1);
  }
  const renames = new Map(
    mapArg.split(",").map((pair) => {
      const [oldName, newName] = pair.split(":");
      if (!oldName || !newName) throw new Error(`Bad pair: ${pair}`);
      return [oldName.trim().toLowerCase(), newName.trim()] as const;
    }),
  );

  const { jwt, projectId } = await resolveProjectId(input);
  const fetched = await fetchDocument(jwt, projectId);
  const serverDoc = fetched.doc as unknown as Record<string, unknown>;
  if (!fetched.headRef) throw new Error("No headRef from fetched document");

  const originalDoc = JSON.parse(JSON.stringify(serverDoc));
  const editedDoc = JSON.parse(JSON.stringify(serverDoc));
  const voices = editedDoc.voices as Array<{ id: string; name: string }>;
  if (!voices?.length) throw new Error("Document has no voices");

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
    console.log("No matching voices; nothing to do.");
    console.log("Voices present:", voices.map((v) => v.name).join(", "));
    return;
  }

  const result = await editProjectInPlace(ensureFreshJwt(jwt), {
    projectId,
    originalDoc,
    editedDoc,
    headRef: fetched.headRef,
    serverIndex: fetched.serverIndex,
  });
  console.log(`Committed (serverIndex -> ${result.newServerIndex}). ${changed} voice(s) renamed.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
