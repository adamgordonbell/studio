import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { descriptFolders } from "../src/commands/pipeline";

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-descript-"));
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), body);
  }
  return root;
}

const YAML = "descript:\n  projectId: x\n";

describe("descriptFolders", () => {
  afterEach(() => delete process.env.STUDIO_SCRIPT);

  it("old layout: the project folder, when its project.yaml follows Descript", () => {
    const dir = project({ "script.md": "VIDEO main host.mp4\n\nHi.\n", "project.yaml": YAML });
    expect(descriptFolders(dir)).toEqual([dir]);
    fs.writeFileSync(path.join(dir, "project.yaml"), "name: x\n");
    expect(descriptFolders(dir)).toEqual([]);
  });

  it("new layout: the folder of each of the script's cuts that has a project.yaml", () => {
    const root = project({
      "studio.yaml": "name: x\n",
      "full.md": "VIDEO main full/main edits=full/A.edits.msm\nVIDEO head full/head edits=full/A.edits.msm\n\nHi.\n",
      "agents.md": "VIDEO main agents/main edits=agents/A.edits.msm\n\nHi.\n",
      "media/full/A.edits.msm": "",
      "media/full/project.yaml": YAML,
      "media/agents/A.edits.msm": "",
      "media/agents/project.yaml": YAML,
    });
    process.env.STUDIO_SCRIPT = "full";
    expect(descriptFolders(root)).toEqual([path.join(root, "media/full")]);
    process.env.STUDIO_SCRIPT = "agents";
    expect(descriptFolders(root)).toEqual([path.join(root, "media/agents")]);
  });

  it("new layout: a root project.yaml is not one (the root has no cut beside it)", () => {
    const root = project({
      "studio.yaml": "name: x\n",
      "project.yaml": YAML,
      "v.md": "VIDEO main v/main\n\nHi.\n",
    });
    expect(descriptFolders(root)).toEqual([]);
  });
});
