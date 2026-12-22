/**
 * List recent projects, newest first.
 *
 * Usage: descript list [--limit N] [--all]
 */
import { getDescriptJWT, listProjects } from "../lib/descript-api.js";
import { commandFlags } from "./flags.js";

async function main(): Promise<void> {
  const { options } = commandFlags({ values: ["limit"], booleans: ["all"] });
  const limit = "all" in options ? 9999 : parseInt(options.limit ?? "10", 10);
  const projects = await listProjects(getDescriptJWT(), { limit });
  projects.forEach((p, i) => {
    const age = Math.round((Date.now() - new Date(p.updated_at || p.created_at || "").getTime()) / 3600000);
    console.log(`  ${String(i + 1).padStart(3)}. ${(p.name || "Untitled").padEnd(50).substring(0, 50)}  ${age < 24 ? `${age}h` : `${Math.round(age / 24)}d`} ago  ${p.id}`);
  });
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
