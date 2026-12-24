/**
 * Delete projects, by full id. One that could not be deleted does not stop the rest (exit 3, or 1 when none was).
 *
 * Usage: descript delete <id> [id...]
 */
import { fileURLToPath } from "node:url";
import { getDescriptJWT, api } from "../lib/descript-api.js";
import { commandFlags } from "./flags.js";
import { EXIT, exitFor, runMain } from "./exit.js";

export async function main(): Promise<void> {
  const ids = commandFlags("delete", {}).positional;
  if (ids.length === 0) {
    console.error("Usage: descript delete <id> [id...]");
    process.exit(EXIT.error);
  }
  const jwt = getDescriptJWT();
  let done = 0;
  for (const id of ids) {
    try {
      await api("DELETE", `/projects/${id}`, null, jwt);
      console.log(`  Deleted ${id}`);
      done++;
    } catch (e) {
      console.error(`  Failed to delete ${id}: ${(e as Error).message}`);
    }
  }
  process.exitCode = exitFor({ done, not: ids.length - done });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
