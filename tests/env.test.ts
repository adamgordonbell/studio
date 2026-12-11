import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { envFiles, loadEnv, parseEnv, projectRootFor } from "../src/env";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), "studio-env-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the key loader", () => {
  it("reads KEY=VALUE lines: comments, export, quotes, and nothing else", () => {
    const text = [
      "# a comment",
      "",
      "A=1",
      "export B=two",
      'C="three  words # kept"',
      "D='single'",
      "E=bare # trailing comment",
      "F=",
      "  G = spaced  ",
      "not an assignment",
      "H=$HOME/x",
    ].join("\n");
    expect(parseEnv(text)).toEqual([
      ["A", "1"],
      ["B", "two"],
      ["C", "three  words # kept"],
      ["D", "single"],
      ["E", "bare"],
      ["F", ""],
      ["G", "spaced"],
      ["H", "$HOME/x"],
    ]);
  });

  it("the environment wins, then the machine's file, then the project's .env", () => {
    const dir = tmp();
    const machine = path.join(dir, "machine.env");
    const project = path.join(dir, "project");
    mkdirSync(project);
    writeFileSync(machine, "ONE=machine\nTWO=machine\nEMPTY=\n");
    writeFileSync(path.join(project, ".env"), "ONE=project\nTWO=project\nTHREE=project\nEMPTY=project\n");
    const env: NodeJS.ProcessEnv = { STUDIO_ENV_FILE: machine, ONE: "process", BLANK: "" };

    const set = loadEnv({ projectRoot: project, env });
    expect(env).toMatchObject({ ONE: "process", TWO: "machine", THREE: "project", EMPTY: "project" });
    expect(set.map((s) => s.key)).toEqual(["TWO", "THREE", "EMPTY"]);
    // a second call changes nothing
    expect(loadEnv({ projectRoot: project, env })).toEqual([]);
  });

  it("a missing file is not an error, and the machine's file defaults to ~/.config/studio/.env", () => {
    const env: NodeJS.ProcessEnv = { STUDIO_ENV_FILE: path.join(tmp(), "none.env") };
    expect(loadEnv({ projectRoot: tmp(), env })).toEqual([]);
    expect(envFiles(undefined, {})).toEqual([path.join(os.homedir(), ".config", "studio", ".env")]);
    expect(envFiles("/p", { STUDIO_ENV_FILE: "/k" })).toEqual(["/k", path.join("/p", ".env")]);
  });

  it("finds the project a command line names, else the one the command was typed in", () => {
    const dir = tmp();
    const project = path.join(dir, "video");
    mkdirSync(path.join(project, "media", "short"), { recursive: true });
    writeFileSync(path.join(project, "studio.yaml"), "brand: none\n");
    writeFileSync(path.join(project, "short.md"), "");
    const elsewhere = tmp();

    expect(projectRootFor(["render", project, "--fast"], elsewhere)).toBe(project);
    expect(projectRootFor(["still", "12", path.join(project, "short.md")], elsewhere)).toBe(project);
    expect(projectRootFor(["status"], path.join(project, "media", "short"))).toBe(project);
    expect(projectRootFor(["render", "no-such-thing"], elsewhere)).toBeUndefined();
  });
});
