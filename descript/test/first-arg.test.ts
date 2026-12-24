/** An episode where a command takes a project, and the reverse: said for what it is, with the line to type. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { episodeForProject, noEpisode } from "../cli/first-arg.js";
import { commandFlags } from "../cli/flags.js";

const PROJECT = "11111111-2222-4333-8444-555555555555", OTHER = "99999999-2222-4333-8444-555555555555";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "first-arg-"));
const episode = path.join(root, "122");

beforeAll(() => {
  fs.mkdirSync(episode);
  fs.writeFileSync(path.join(episode, "data.toml"), `[descript]\nproject_id = "${PROJECT}"\n`);
  vi.stubEnv("FST_CHAIN_DIR", root);
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true });
});

describe("a project given to a command that takes an episode", () => {
  it("is found its episode, and the line is the one typed, with it", () => {
    commandFlags("check", { booleans: ["offline"] }, [PROJECT, "--offline"]);
    expect(noEpisode(PROJECT, "No such episode")).toBe(`check takes an episode, and ${PROJECT} is a project. Its episode is ${episode}: descript check ${episode} --offline`);
  });
  it("by its URL too; and one no episode names is told what to give", () => {
    commandFlags("sync", { booleans: ["dry-run"] }, [PROJECT]);
    expect(noEpisode(`https://web.descript.com/${PROJECT}`, "")).toContain(`Its episode is ${episode}`);
    expect(noEpisode(OTHER, "")).toMatch(/^sync takes an episode, and 9{8}.* is a project\. No data\.toml names it/);
  });
  it("anything else keeps what looking for it said, with what the command takes", () => {
    commandFlags("pull", { booleans: ["dry-run"] }, ["nowhere"]);
    expect(noEpisode("nowhere", "No such episode folder or data.toml: nowhere")).toMatch(/^No such episode folder or data\.toml: nowhere\npull takes an episode: its folder/);
  });
});

describe("an episode given to a command that takes a project", () => {
  it.each([["its number", "122"], ["its folder", episode], ["its data.toml", path.join(episode, "data.toml")]])("%s", (_, typed) => {
    commandFlags("info", {}, [typed]);
    expect(episodeForProject(typed)).toBe(`info takes a project, and ${typed} is an episode. Its project is ${PROJECT}: descript info ${PROJECT}`);
  });
  it("what may be a project's name, or its id, is left alone", () => {
    for (const typed of ["Episode 122", PROJECT, "123", "a/b"]) expect(episodeForProject(typed)).toBeUndefined();
  });
});
