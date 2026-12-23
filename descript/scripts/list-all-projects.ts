import { getDescriptJWT, api, getDriveId } from "../lib/descript-api.js";
import { assertProjectList } from "../lib/transport/transport.js";
import type { ProjectInfo } from "../lib/types.js";

async function main() {
  const jwt = getDescriptJWT();
  const all = await api<ProjectInfo[]>("GET", `/drives/${await getDriveId(jwt)}/projects`, null, jwt);
  assertProjectList(all, "list-all");
  const withViewed = all.filter((p) => p.last_viewed_at);
  const noViewed = all.filter((p) => !p.last_viewed_at);
  console.log(`Total from API: ${all.length}  (${withViewed.length} with last_viewed_at, ${noViewed.length} without)\n`);
  if (noViewed.length > 0) {
    console.log("=== Projects WITHOUT last_viewed_at ===");
    for (const p of noViewed) {
      console.log(`  ${(p.name || "Untitled").padEnd(50)}  ${p.id}  created:${p.created_at || "?"}`);
    }
  }
}
void main();
