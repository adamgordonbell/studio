/** The rules of the server that the Descript in memory keeps (memory-descript.ts), asked through our own transport. */
import { beforeEach, expect, it, vi } from "vitest";
import { commitDebug } from "../lib/commit-note.js";
import { fetchDocument } from "../lib/transport/fetch.js";
import { editProjectInPlace } from "../lib/transport/projects.js";
import { copyMediaAssets } from "../lib/transport/assets.js";
import { fetchCommitLog, resetCommitLogMemo } from "../lib/transport/history.js";
import { api } from "../lib/transport/transport.js";
import type { DescriptDocument } from "../lib/types.js";
import { MemoryDescript } from "./memory-descript.js";
import { jwt } from "./walk-stand-ins.js";

const token = jwt();
const doc = (name: string) => ({ documentVersion: "1", projectId: "p", name, mediaLibrary: { mediaRefs: [{ id: "r", assetGuid: "guid" }] }, compositions: [] }) as unknown as DescriptDocument;
const nameOf = async () => ((await fetchDocument(token, "p")).doc as unknown as { name: string }).name;

beforeEach(() => {
  resetCommitLogMemo();
  const descript = new MemoryDescript(() => "sound");
  descript.put("p", "a project", doc("one"));
  descript.put("q", "another", { ...doc("q"), mediaLibrary: { mediaRefs: [] } } as unknown as DescriptDocument);
  vi.stubGlobal("fetch", descript.fetch);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

const save = async (to: string) => {
  const at = await fetchDocument(token, "p");
  return editProjectInPlace(token, { projectId: "p", originalDoc: at.doc, editedDoc: doc(to), headRef: at.headRef ?? "", serverIndex: at.serverIndex, note: { ops: ["test"] } });
};

it("a save is read back, and is in the log", async () => {
  await save("two");
  expect(await nameOf()).toBe("two");
  expect((await fetchCommitLog(token, "p")).commits).toMatchObject([{ edit: { message: "studio: test" }, server: { index: 0, main: true } }]);
});

it("a commit on an older base is taken, and no document has it", async () => {
  const before = await fetchDocument(token, "p");
  await save("two");
  const stale = { graph: { ref: "stale", baseRef: before.headRef, delta: 'jdp1:{"name":["one","late"]}' }, debug: commitDebug() };
  expect(await api("POST", "/projects/p/collab/commits", { index: 0, commits: [stale] }, token)).toEqual({ index: 2 });
  expect(await nameOf()).toBe("two");
  expect((await fetchCommitLog(token, "p")).commits.at(-1)?.server?.main).toBe(false);
  await expect(api("POST", "/projects/p/collab/commits", { index: 0, commits: [{ graph: stale.graph }] }, token)).rejects.toThrow(/400/);
});

it("a project has the sound that was copied into it", async () => {
  const artifacts = () => api("GET", "/projects/q/media_assets/guid/artifacts", null, token);
  await expect(artifacts()).rejects.toThrow(/404/);
  expect(await copyMediaAssets(token, "q", "p", doc("").mediaLibrary.mediaRefs)).toMatchObject({ copied: 1, failed: 0 });
  await expect(artifacts()).resolves.toHaveLength(1);
});

it("what it does not know it does not answer, and nothing else is reached", async () => {
  await expect(api("GET", "/users/me/drives", null, token)).rejects.toThrow(/add it to test\/memory-descript/);
  await expect(fetch("https://example.com")).rejects.toThrow(/no network/);
});
