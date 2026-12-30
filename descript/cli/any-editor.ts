/**
 * any-editor.ts — is a project open in an editor server on this machine, whatever port that is on?
 *
 *   in      a project id
 *   out     nothing, or a refusal that says where it is open
 *   owns    finding the servers: the node processes that listen here and answer /status as an editor does
 *   not     the editor this command would work through (editor-or-direct.ts), which is the first one asked
 *
 * For a command that only saves to Descript itself: a save behind an open editor blocks its page.
 */
import { execFile } from "node:child_process";
import { Refused } from "../lib/refused.js";
import { editorHolding } from "./editor-or-direct.js";

const ANSWER_MS = 3000;

/** The ports node processes listen on here; none where it cannot be asked, or in a test. */
export const nodePorts = (): Promise<number[]> => process.env.VITEST ? Promise.resolve([]) : new Promise((done) => {
  execFile("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-c", "node", "-Fn"], { timeout: 5000 }, (_, out) =>
    done([...new Set([...String(out).matchAll(/^n.*:(\d+)$/gm)].map((m) => Number(m[1])))]));
});

/** The addresses of the editor servers that have the project open. */
export async function editorsWith(projectId: string, ports: () => Promise<number[]> = nodePorts): Promise<string[]> {
  const asked = await Promise.all((await ports()).map(async (port): Promise<string[]> => {
    const url = `http://127.0.0.1:${port}`;
    try {
      const said = (await (await fetch(`${url}/status`, { signal: AbortSignal.timeout(ANSWER_MS) })).json()) as { projectId?: unknown; serverSession?: unknown } | null;
      return said?.serverSession !== undefined && said.projectId === projectId ? [url] : [];
    } catch {
      return []; // not an editor
    }
  }));
  return asked.flat();
}

/** Refuses when an editor has the project open. `instead`: how it is done there. */
export async function refuseWhereOpen(projectId: string, instead: string, ports?: () => Promise<number[]>): Promise<void> {
  const where = (await editorHolding(projectId)) ? [""] : (await editorsWith(projectId, ports)).map((url) => ` at ${url}`);
  if (where.length) throw new Refused(`Nothing was saved: the editor${where[0]} has this project open, and a save behind it would block its page. ${instead}`);
}
