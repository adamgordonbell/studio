/**
 * last-open.ts — which project was open last, and which composition of each: `.fst-session/last.json`.
 *
 * In: a project and composition opened. Out: the ones to open next time. Owns the file. A file that is
 * missing or unreadable is a first run. Must not know what opening does.
 */
import fs from "node:fs";
import path from "node:path";
import { fstStateDir, writeStateFile } from "../../lib/fst/state-dir.js";

export interface LastOpen {
  projectId?: string;
  comps?: Record<string, string>;
}

const file = (): string => path.join(fstStateDir("session"), "last.json");

export function readLastOpen(): LastOpen {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf-8")) as LastOpen;
  } catch {
    return {};
  }
}

export function rememberOpen(projectId: string, comp: string): void {
  try {
    const { comps } = readLastOpen();
    writeStateFile(file(), JSON.stringify({ projectId, comps: { ...comps, [projectId]: comp } }, null, 2));
  } catch {
    /* the next run opens something else */
  }
}
