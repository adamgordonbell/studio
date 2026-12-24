#!/usr/bin/env tsx
/**
 * `descript help` — the queryable command index, generated from cli/commands.ts
 * (the single source of truth). This replaced the hand-maintained usage() blob in
 * cli.sh so the top-level help can't drift from the actual command set.
 *
 *   descript help              grouped index of every command
 *   descript help <cmd>        one command: what it takes, how it saves, its exit codes and what may
 *                              come next (its row, lib/command-table.ts), then its file's docstring
 *   descript help --search X   filter the index to commands matching X (name/summary)
 *
 * `descript <cmd> --help` is intercepted by cli.sh and routed here as `help <cmd>`,
 * so a stray --help never executes the command.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, GROUP_ORDER, findCommand, type Command } from "./commands.js";
import { CONTRACTS, FIRST_ARG, projectHow, savesHow } from "../lib/command-table.js";
import { EXIT, EXIT_MEANS, type Exit } from "./exit.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function printIndex(filter?: string): void {
  const f = filter?.toLowerCase();
  const match = (c: Command) => !f || c.name.includes(f) || c.summary.toLowerCase().includes(f) || (c.aliases ?? []).some((a) => a.includes(f));
  const shown = COMMANDS.filter(match);

  console.log("Descript CLI — backup, edit, and manage Descript projects\n");
  console.log("Usage: descript <command> [args]   ·   descript <command> --help   ·   descript help [--search X]\n");

  const groups = [...GROUP_ORDER, ...new Set(COMMANDS.map((c) => c.group).filter((g) => !GROUP_ORDER.includes(g as never)))];
  const width = Math.max(...shown.map((c) => c.name.length + (c.aliases?.length ? c.aliases.join(",").length + 3 : 0)), 4);

  for (const g of groups) {
    const cs = shown.filter((c) => c.group === g);
    if (cs.length === 0) continue;
    console.log(`${g}:`);
    for (const c of cs) {
      const label = c.aliases?.length ? `${c.name} (${c.aliases.join(",")})` : c.name;
      console.log(`  ${label.padEnd(width + 2)}  ${c.summary}`);
    }
    console.log("");
  }
  if (f && shown.length === 0) console.log(`(no commands match "${filter}")\n`);
}

/** Pull the leading /** ... *\/ block from a TS/py file as the command's detail. */
function readDocstring(file: string): string | null {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) return null;
  const src = fs.readFileSync(abs, "utf-8");
  const block = src.match(/\/\*\*([\s\S]*?)\*\//);
  if (block) {
    return block[1].split("\n").map((l) => l.replace(/^\s*\*?\s?/, "").replace(/\s+$/, "")).join("\n").trim();
  }
  // Python: leading triple-quoted docstring
  const py = src.match(/^(?:#![^\n]*\n)?(?:"""|''')([\s\S]*?)(?:"""|''')/);
  return py ? py[1].trim() : null;
}

/** The command's row, a line for each thing it says. */
function rowLines(c: Command): string[] {
  const row = CONTRACTS[c.name];
  const means = (x: Exit): string => {
    const { reads, writes } = EXIT_MEANS[x];
    return row.saves === "read-only" ? reads : row.onlyWith && x === 1 ? `${reads}, or ${writes}` : writes;
  };
  const howNamed = projectHow(row);
  return [
    `takes:  ${FIRST_ARG[row.first]}`,
    ...(howNamed === undefined ? [] : [`project: ${howNamed}`]),
    `saves:  ${c.name} ${savesHow(row)}`,
    `exits:  ${row.exits.map((x) => `${x} ${means(x)}`).join(" · ")}`,
    ...(row.next.length ? [`next:   ${row.next.join(", ")}`] : []),
  ];
}

function printDetail(c: Command): void {
  const label = c.aliases?.length ? `${c.name} (aka ${c.aliases.join(", ")})` : c.name;
  console.log(`descript ${label}  —  ${c.summary}`);
  console.log(`group: ${c.group}   ·   source: ${c.file}`);
  console.log(`${rowLines(c).join("\n")}\n`);
  if (c.file === "inline") {
    console.log("(implemented inline in cli.sh)");
    return;
  }
  const doc = readDocstring(c.file);
  console.log(doc ?? "(no docstring — run the command with no/invalid args for its usage)");
}

function main(): void {
  const args = process.argv.slice(2);
  const searchIdx = args.indexOf("--search");
  if (searchIdx >= 0) return printIndex(args[searchIdx + 1]);

  const name = args.find((a) => !a.startsWith("--"));
  if (!name) return printIndex();

  const cmd = findCommand(name);
  if (!cmd) {
    console.error(`Unknown command: ${name}\n`);
    printIndex(name); // show substring near-matches
    process.exit(EXIT.error);
  }
  printDetail(cmd);
}

main();
