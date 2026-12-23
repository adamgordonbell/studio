/** `descript compare <draft> --project <x>`: x is read the way every command reads a project (cli/shared.ts). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => [] as unknown[]);
vi.mock("../lib/descript-api.js", async (real) => ({
  ...(await real<object>()),
  getDescriptJWT: () => "h.eyJleHAiOjB9.s",
  createBackup: (_jwt: string, id: unknown) => { asked.push(id); return Promise.reject(new Error("no network in a test")); },
}));

const argv = process.argv;
afterEach(() => { process.argv = argv; vi.restoreAllMocks(); });

it("a --project it cannot read is refused by name, and Descript is asked for nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-project-"));
  const draft = path.join(dir, "draft.md");
  fs.writeFileSync(draft, "> Sam: Hello.\n");
  const said: string[] = [];
  vi.spyOn(console, "error").mockImplementation((x: string) => void said.push(x));
  vi.spyOn(process, "exit").mockImplementation(((c: number) => { throw new Error(`exit ${c}`); }) as never);
  process.argv = ["node", fileURLToPath(new URL("./compare-project.test.ts", import.meta.url)), draft, "--project", "ep12", "--comp", "Cut"];
  const { main } = await import("../cli/compare-composition.js");
  await expect(main()).rejects.toThrow("exit 2");
  expect(asked).toEqual([]);
  expect(said.join("\n")).toContain("Cannot parse project ID from: ep12");
  fs.rmSync(dir, { recursive: true });
});
