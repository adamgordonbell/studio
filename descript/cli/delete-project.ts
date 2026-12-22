/**
 * Delete projects, by full id.
 *
 * Usage: descript delete <id> [id...]
 */
import { getDescriptJWT, api } from "../lib/descript-api.js";
import { commandFlags } from "./flags.js";

async function main(): Promise<void> {
  const ids = commandFlags({}).positional;
  if (ids.length === 0) {
    console.error("Usage: descript delete <id> [id...]");
    process.exit(1);
  }
  const jwt = getDescriptJWT();
  for (const id of ids) {
    try {
      await api("DELETE", `/projects/${id}`, null, jwt);
      console.log(`  Deleted ${id}`);
    } catch (e) {
      console.error(`  Failed to delete ${id}: ${(e as Error).message}`);
    }
  }
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
