#!/usr/bin/env tsx
/**
 * Take a .debackup with no commits, generate CRDT commits from the document,
 * and write a new .debackup with those commits.
 */
import fs from "node:fs";
import JSZip from "jszip";
import { generateCommits } from "../lib/split-doc-for-commits.js";
import { cleanCommitMetadata } from "../lib/descript-api.js";
import type { DescriptDocument } from "../lib/types.js";
import { jsonIn } from "../lib/zip-json.js";

async function main() {
  const input = process.argv[2];
  const output = process.argv[3] || input.replace(".debackup", "-with-commits.debackup");

  const buf = fs.readFileSync(input);
  const zip = await JSZip.loadAsync(buf);

  const doc = await jsonIn<DescriptDocument>(zip, "document.json");
  const proj = await jsonIn<unknown>(zip, "project.json");

  console.log(`Generating commits from document...`);
  const commits = generateCommits(doc);
  cleanCommitMetadata(commits);
  console.log(`Generated ${commits.length} commits`);

  const outZip = new JSZip();
  outZip.file("document.json", JSON.stringify(doc));
  outZip.file("project.json", JSON.stringify(proj));
  outZip.file("commits.json", JSON.stringify(commits));
  outZip.file("backup.json", JSON.stringify({ version: 1 }));

  const outBuf = await outZip.generateAsync({ type: "nodebuffer" });
  fs.writeFileSync(output, outBuf);
  console.log(`Written: ${output} (${(outBuf.length / 1e6).toFixed(1)} MB)`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
