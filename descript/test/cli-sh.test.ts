/** cli.sh itself, run: what it refuses before any command is started. */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("full-pipeline refuses a flag where its draft goes: it would be lost, and the edit run live", () => {
  const cli = fileURLToPath(new URL("../cli.sh", import.meta.url));
  expect(() => execFileSync("bash", [cli, "full-pipeline", "--dry-run", "someproject"], { stdio: "pipe", env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" } })).toThrow(/the draft comes first/);
});
