/** A JSON file inside a .debackup (lib/zip-json.ts). */
import JSZip from "jszip";
import { expect, it } from "vitest";
import { jsonIn } from "../lib/zip-json.js";

it("reads the file, and names the one a backup does not have", async () => {
  const zip = new JSZip().file("project.json", '{"name":"Ep"}');
  expect(await jsonIn(zip, "project.json")).toEqual({ name: "Ep" });
  await expect(jsonIn(zip, "document.json")).rejects.toThrow("no document.json in the backup");
});
