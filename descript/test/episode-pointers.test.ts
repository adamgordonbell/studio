/** episode pointers — the `[descript]` table of an episode's data.toml. */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { unlabelledSource } from "../lib/episode/sources.js";
import path from "node:path";
import { cutFromSources, dataTomlForProject, episodeNamed, findDataToml, loadEpisodePointers, pointersForDraft, recordComposition, recordSourceAudio } from "../lib/episode/pointers.js";
import { dataTomlOfProject } from "../cli/open-episode.js";

const dirs: string[] = [];
function episode(toml: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ep-pointers-"));
  dirs.push(d);
  fs.mkdirSync(path.join(d, "122", "rebuild"), { recursive: true });
  fs.writeFileSync(path.join(d, "122", "data.toml"), toml);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  delete process.env.FST_CHAIN_DIR;
});

const FULL = `
[episode]
format = "pair"

[descript]
project_id = "p-1"

[descript.sequence]
name = "adam and don"
transcript = "rebuild/transcript.md"

[[descript.composition]]
name = "draft6"
draft = "rebuild/draft6.md"

[[descript.composition]]
name = "draft4"
draft = "draft4.md"
transcript = "transcript-cleaned.md"

[[descript.retired]]
project_id = "p-0"
note = "first rebuild"
`;

const TWO = `
[descript]
project_id = "p-1"

[[descript.sequence]]
name = "Adam and Gwyn"
transcript = "transcript.md"

[[descript.sequence]]
name = "Narration"
transcript = "narration.md"
narration = true

[[descript.composition]]
name = "draft6"
draft = "draft6.md"
`;

describe("episode pointers", () => {
  it("reads the project, the sequence's transcript and each composition's draft, paths made absolute", () => {
    const root = episode(FULL);
    const ep = path.join(root, "122");
    const p = loadEpisodePointers(path.join(ep, "data.toml"));
    expect(p.projectId).toBe("p-1");
    // the one [descript.sequence] table: one sequence, its speakers labelled
    expect(p.sources).toEqual([{ sequence: "adam and don", transcript: path.join(ep, "rebuild/transcript.md") }]);
    expect(p.compositions).toEqual([
      // no transcript of its own: held to the sequence's
      { name: "draft6", draft: path.join(ep, "rebuild/draft6.md"), transcript: path.join(ep, "rebuild/transcript.md") },
      { name: "draft4", draft: path.join(ep, "draft4.md"), transcript: path.join(ep, "transcript-cleaned.md") },
    ]);
    expect(p.retired).toEqual([{ projectId: "p-0", note: "first rebuild" }]);
  });

  it("reads a list of sequences, one of them unlabelled (`narration = true`, the older spelling), each with its transcript", () => {
    const root = episode(TWO);
    const ep = path.join(root, "122");
    const p = loadEpisodePointers(path.join(ep, "data.toml"));
    expect(p.sources).toEqual([
      { sequence: "Adam and Gwyn", transcript: path.join(ep, "transcript.md") },
      { sequence: "Narration", unlabelled: true, transcript: path.join(ep, "narration.md") },
    ]);
    // a composition's own transcript defaults to the first with labels
    expect(p.compositions[0].transcript).toBe(path.join(ep, "transcript.md"));
    expect(cutFromSources(p, p.compositions[0])).toBe(true);
  });

  it("reads unlabelled = true as the older narration = true, and a sequence's speakers", () => {
    const load = (toml: string) => loadEpisodePointers(path.join(episode(toml), "122", "data.toml")).sources.map(({ transcript: _, ...s }) => s);
    expect(load(TWO.replace("narration = true", "unlabelled = true"))).toEqual(load(TWO));
    expect(load(TWO.replace("narration = true", 'speakers = ["Adam"]'))).toEqual([{ sequence: "Adam and Gwyn" }, { sequence: "Narration", speakers: ["Adam"] }]);
  });

  it("refuses a list that does not say which sequence is which", () => {
    const load = (toml: string) => () => loadEpisodePointers(path.join(episode(toml), "122", "data.toml"));
    expect(load(TWO.replace("\nnarration = true", "").replace('name = "Narration"\n', ""))).toThrow(/#2 needs both name and transcript/);
    expect(load(TWO.replace('transcript = "transcript.md"', 'transcript = "transcript.md"\nnarration = true'))).toThrow(/two sequences are unlabelled/);
    expect(load(TWO.replace('name = "Narration"', 'name = "Adam and Gwyn"'))).toThrow(/"Adam and Gwyn" is named twice/);
    expect(load(TWO.replace("narration = true", 'narration = "yes"'))).toThrow(/narration is true or false/);
  });

  it("build's record: the first composition goes after the last sequence, not between two", () => {
    const root = episode(TWO.slice(0, TWO.indexOf("[[descript.composition]]")));
    const file = path.join(root, "122", "data.toml");
    expect(recordComposition(file, "p-1", "draft7", path.join(root, "122", "draft7.md"))).toBe("added");
    const p = loadEpisodePointers(file);
    expect(p.compositions.map((c) => c.name)).toEqual(["draft7"]);
    expect(unlabelledSource(p.sources)?.sequence).toBe("Narration");
    expect(fs.readFileSync(file, "utf8").indexOf("draft7")).toBeGreaterThan(fs.readFileSync(file, "utf8").indexOf("narration = true"));
  });

  it("says what to add when data.toml has no [descript] project", () => {
    const root = episode(`[episode]\nformat = "pair"\n`);
    expect(() => loadEpisodePointers(path.join(root, "122", "data.toml"))).toThrow(/no \[descript\] table with a project_id/);
  });

  it("refuses a composition with no transcript to hold its draft to", () => {
    const root = episode(`[descript]\nproject_id = "p"\n[[descript.composition]]\nname = "d"\ndraft = "d.md"\n`);
    expect(() => loadEpisodePointers(path.join(root, "122", "data.toml"))).toThrow(/composition "d" has no transcript/);
  });

  it("finds data.toml from a folder, a file, an episode number, or the folder the command was typed in", () => {
    const root = episode(FULL);
    const file = path.join(root, "122", "data.toml");
    expect(findDataToml(path.join(root, "122"), "/")).toBe(file);
    expect(findDataToml(file, "/")).toBe(file);
    expect(findDataToml(undefined, path.join(root, "122", "rebuild"))).toBe(file);
    expect(() => findDataToml("122", "/")).toThrow(/FST_CHAIN_DIR is not set/);
    process.env.FST_CHAIN_DIR = root;
    expect(findDataToml("122", "/")).toBe(file);
    expect(() => findDataToml("999", "/")).toThrow(/No data.toml for episode 999/);
  });

  it("build's record: adds a new composition after the last one and leaves every other line alone", () => {
    const withComments = FULL.replace('[[descript.retired]]', '# ── retired projects ──\n[[descript.retired]]');
    const root = episode(withComments);
    const file = path.join(root, "122", "data.toml");
    expect(recordComposition(file, "p-1", "draft7", path.join(root, "122", "rebuild", "draft7.md"))).toBe("added");
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain('transcript = "transcript-cleaned.md"\n\n[[descript.composition]]\nname = "draft7"\ndraft = "rebuild/draft7.md"\n\n# ── retired projects ──\n[[descript.retired]]');
    // nothing else moved: taking the new block back out gives the file as it was
    expect(text.replace('\n[[descript.composition]]\nname = "draft7"\ndraft = "rebuild/draft7.md"\n', "")).toBe(withComments);
    expect(loadEpisodePointers(file).compositions.map((c) => c.name)).toEqual(["draft6", "draft4", "draft7"]);
    expect(recordComposition(file, "p-1", "draft7", path.join(root, "122", "rebuild", "draft7.md"))).toBe("unchanged");
  });

  it("build's record: repoints an existing composition's draft, keeping its comment and its transcript", () => {
    const root = episode(FULL.replace('draft = "draft4.md"', 'draft = "draft4.md"   # the July cut'));
    const file = path.join(root, "122", "data.toml");
    expect(recordComposition(file, "p-1", "draft4", path.join(root, "122", "draft4b.md"))).toBe("updated");
    expect(fs.readFileSync(file, "utf8")).toContain('name = "draft4"\ndraft = "draft4b.md"   # the July cut\ntranscript = "transcript-cleaned.md"');
    expect(loadEpisodePointers(file).compositions[0].draft).toBe(path.join(root, "122", "rebuild/draft6.md")); // the other one untouched
  });

  it("build's record: adds the first composition under the sequence, and writes nothing for another project", () => {
    const root = episode(`[descript]\nproject_id = "p-1"\n\n[descript.sequence]\ntranscript = "transcript.md"\n\n# status\n[status]\ndone = []\n`);
    const file = path.join(root, "122", "data.toml");
    const before = fs.readFileSync(file, "utf8");
    expect(recordComposition(file, "p-other", "draft1", path.join(root, "122", "draft1.md"))).toBe("other-project");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(recordComposition(file, "p-1", "draft1", path.join(root, "122", "draft1.md"))).toBe("added");
    expect(fs.readFileSync(file, "utf8")).toBe(`[descript]\nproject_id = "p-1"\n\n[descript.sequence]\ntranscript = "transcript.md"\n\n[[descript.composition]]\nname = "draft1"\ndraft = "draft1.md"\n\n# status\n[status]\ndone = []\n`);
  });

  it("finds a draft's episode from the draft's own path", () => {
    const root = episode(FULL);
    expect(pointersForDraft(path.join(root, "122", "rebuild", "draft6.md"))?.projectId).toBe("p-1");
    expect(pointersForDraft(path.join(os.tmpdir(), "no-such-episode-folder", "draft.md"))).toBeNull();
  });

  it("source_audio: none named reads as empty; the record adds it under project_id once, and never replaces one", () => {
    const root = episode(FULL);
    const file = path.join(root, "122", "data.toml");
    const before = loadEpisodePointers(file);
    expect(before.sourceAudio).toEqual([]);
    expect(recordSourceAudio(file, "p-other", ["/audio/adam.wav"])).toBe("other-project");
    expect(recordSourceAudio(file, "p-1", ["/audio/adam.wav", "/audio/don, take 2.wav"])).toBe("added");
    const after = loadEpisodePointers(file);
    expect(after.sourceAudio).toEqual(["/audio/adam.wav", "/audio/don, take 2.wav"]);
    expect({ ...after, sourceAudio: [] }).toEqual(before); // nothing else moved
    expect(fs.readFileSync(file, "utf8")).toMatch(/project_id = "p-1".*\n# the files this project was made from[^\n]*\nsource_audio = \[\n/);
    expect(recordSourceAudio(file, "p-1", ["/elsewhere/adam.wav"])).toBe("unchanged");
    expect(loadEpisodePointers(file).sourceAudio).toEqual(after.sourceAudio);
  });
});

describe("episodeNamed: an argument that is an episode or a project", () => {
  it("reads the episode, by number, folder or file, relative to where the command was typed", () => {
    const root = episode(FULL);
    process.env.FST_CHAIN_DIR = root;
    const file = path.join(root, "122", "data.toml");
    for (const arg of ["122", path.join(root, "122"), file]) expect(episodeNamed(arg, "/")?.dataToml).toBe(file);
    delete process.env.FST_CHAIN_DIR;
    expect(episodeNamed("./122", root)?.projectId).toBe("p-1");
  });

  it("is null where there is no data.toml: a project's name or id, a folder without one, some other file", () => {
    const root = episode(FULL);
    fs.writeFileSync(path.join(root, "ep122-rebuild"), "a file called what the project is");
    for (const arg of ["ep122-rebuild", "no-such-thing", "999", root]) expect(episodeNamed(arg, root)).toBeNull();
  });

  it("throws the data.toml's own error when it is there and broken, naming the file", () => {
    for (const [toml, error] of [
      ["[descript\nproject_id = ", /data\.toml: .*TOML/s],
      ["[episode]\nformat = \"pair\"\n", /no \[descript\] table with a project_id/],
    ] as const) {
      const root = episode(toml);
      expect(() => episodeNamed(path.join(root, "122"), "/")).toThrow(error);
    }
  });
});

describe("dataTomlForProject: the episode a project is cut in", () => {
  const under = (toml: string, others: Record<string, string> = {}) => {
    const root = episode(toml);
    for (const [name, text] of Object.entries(others)) {
      fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, name, "data.toml"), text);
    }
    process.env.FST_CHAIN_DIR = root;
    return path.join(root, "122", "data.toml");
  };
  const NOT_TOML = '[descript]\nproject_id = "p-1"\nname = \n';

  it("is the file that names it, whatever else is broken beside it", () => {
    expect(dataTomlForProject("p-1")).toBeNull(); // no folder of episodes
    const file = under(FULL, { "121": NOT_TOML, "123": NOT_TOML });
    expect(dataTomlForProject("p-1")).toBe(file);
  });

  it("is null, quietly, when no episode names it: not there, retired, or only mentioned", () => {
    under(FULL, { "121": "[descript\nbroken, about another project", "123": '[episode]\nnotes = "was p-0 once"\n' });
    expect(dataTomlForProject("p-9")).toBeNull();
    expect(dataTomlForProject("p-0")).toBeNull();
  });

  it.each([
    ["not TOML", NOT_TOML, /122\/data\.toml: .*TOML/s],
    ["a table that names the project and does not load", '[descript]\nproject_id = "p-1"\n[[descript.composition]]\nname = "d"\n', /122\/data\.toml: .*needs both name and draft/s],
  ])("a file that may name it is an error with its path: %s", (_, toml, error) => {
    under(toml);
    expect(() => dataTomlForProject("p-1")).toThrow(error);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
    expect(() => dataTomlOfProject("p-1")).toThrow("exit 2");
    expect(said.mock.calls[0][0]).toMatch(error);
    said.mockRestore();
    exit.mockRestore();
  });
});
