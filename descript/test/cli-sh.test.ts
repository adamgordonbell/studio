/** cli.sh itself, run: what it refuses before any command is started. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parseEnvFile } from "../lib/env.js";

const cli = fileURLToPath(new URL("../cli.sh", import.meta.url));

it("full-pipeline refuses a flag where its draft goes: it would be lost, and the edit run live", () => {
  expect(() => execFileSync("bash", [cli, "full-pipeline", "--dry-run", "someproject"], { stdio: "pipe", env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" } })).toThrow(/the draft comes first/);
});

it("the env file says the same to the shell as to the TypeScript loader", () => {
  const text = ["A=a # b # c", "B= # only a note", "C=", "C=later", "C=last", "export D = 'x # y' ", 'E="open', "F=no#comment", "G=a\tb  ", "#H=1", "I=two words # z\r", 'J=""', ""].join("\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-file-"));
  try {
    fs.writeFileSync(path.join(dir, ".env"), text);
    const loader = /^_load_env_file\(\) \{\n[^]*?^\}$/m.exec(fs.readFileSync(cli, "utf8"))![0];
    const out = execFileSync("/bin/bash", ["-c", `${loader}\n_load_env_file "$1"; env`, "sh", path.join(dir, ".env")], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    const shell = Object.fromEntries(out.split("\n").filter((l) => /^[A-Z]=/.test(l)).map((l) => [l[0], l.slice(2)]));
    expect(shell).toEqual({ A: "a", C: "later", D: "x # y", E: '"open', F: "no#comment", G: "a\tb", I: "two words" });
    expect(parseEnvFile(text)).toEqual(shell);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
