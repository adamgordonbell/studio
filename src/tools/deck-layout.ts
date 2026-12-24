// Deck layout: deck content in the caption lane, and deck content under a hole (the camera or a shot covers it,
// so it never shows). Read from the last compile's deck capture, so it needs no render.
//
//   src/tools/helpers/deck-layout.py   the measurement (edges in the lane and inside each hole, per deck state)
//   this file                finds the script's compile output and the sheet's place
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callerPath, resolveExample, UsageError } from "../commands/common";
import { getOutDir } from "../paths";
import { venvPythonOrExit } from "../lib/python";

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** motion deck-layout <example> [--lane <top>,<bottom>] [--settle <s>] [--sheet <file.jpg>] [--json] */
export function cmdDeckLayout(args: string[]): void {
  const target = args[0];
  if (!target || target.startsWith("--")) throw new UsageError();
  const rest = args.slice(1);
  const s = rest.indexOf("--sheet");
  let sheet: string | undefined;
  if (s >= 0) {
    if (!rest[s + 1]) throw new UsageError();
    sheet = callerPath(rest[s + 1]);
    rest.splice(s, 2);
  }
  const outDir = getOutDir(resolveExample(target));
  if (!existsSync(path.join(outDir, "composition.json"))) {
    console.error(`✗ No compile to read. Run \`motion compile ${target}\` first.`);
    process.exit(1);
  }
  if (!sheet && !rest.includes("--json")) sheet = path.join(outDir, "deck-layout.jpg");
  const pyArgs = [path.join(STUDIO_ROOT, "src/tools/helpers/deck-layout.py"), outDir, ...rest];
  if (sheet) {
    mkdirSync(path.dirname(sheet), { recursive: true });
    pyArgs.push("--sheet", sheet);
  }
  try {
    execFileSync(venvPythonOrExit(STUDIO_ROOT), pyArgs, { stdio: "inherit" });
  } catch (err) {
    const status = (err as { status?: number }).status;
    process.exit(typeof status === "number" ? status : 1);
  }
}
