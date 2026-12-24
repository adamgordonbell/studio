/**
 * Rename a live Descript project via API.
 * Usage: npx tsx descript/scripts/rename-live.ts <project-id> <new-name>
 */
import { getDescriptJWT, api } from "../lib/descript-api.js";
import { programFlags } from "../cli/flags.js";
import type { ProjectInfo } from "../lib/types.js";

async function main() {
  const [projectId, newName] = programFlags({}).positional;
  if (!projectId || !newName) {
    console.error("Usage: rename-live.ts <project-id> <new-name>");
    process.exit(1);
  }

  const jwt = getDescriptJWT();

  // Try PATCH first, fall back to PUT
  try {
    const result = await api<ProjectInfo>("PATCH", `/projects/${projectId}`, { name: newName }, jwt);
    console.log(`Renamed to: "${result.name}" (${result.id})`);
  } catch (e) {
    console.error(`PATCH failed: ${(e as Error).message}`);
    console.log("Trying PUT...");
    const result = await api<ProjectInfo>("PUT", `/projects/${projectId}`, { name: newName }, jwt);
    console.log(`Renamed to: "${result.name}" (${result.id})`);
  }
}
void main();
