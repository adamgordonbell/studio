// `studio status` (`motion status <project>`): where each recording of a project stands.
//
// One block per take (the folder a script's `edits=` cut lives in): the Descript composition it follows, the cut,
// the recording, what was done to its picture and sound (the `take:` record, src/take.ts), and each script's last
// render. Read-only. A line starting ⚠ is something the files and the record disagree on, or a render that would
// come out wrong: a cut that reaches frames the picture was never graded over (black in the render), a script
// that plays a file other than the take's treated picture, a file that is missing.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isNewLayout, loadScript, scriptsOf } from "../project";
import { parseKeeps } from "../compiler/keeps";
import { readTake, uncoveredKeeps, type TakeRecord } from "../take";
import { sourceDurationMs } from "./pipeline";
import { resolveExample } from "./common";
import { lipsyncState } from "../tools/lipsync";

const clock = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const size = (bytes: number): string =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
const day = (d: Date): string =>
  d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** A file as status names it: its size when it is here, else whether DVC holds it or it is gone. */
function file(abs: string, shown: string): { text: string; here: boolean; warn?: string } {
  if (existsSync(abs)) return { text: `${shown}  ${size(statSync(abs).size)}`, here: true };
  if (existsSync(`${abs}.dvc`)) return { text: `${shown}  (in DVC, not on this machine: dvc pull)`, here: false };
  return { text: shown, here: false, warn: `${shown} is missing` };
}

function pictureLine(t: NonNullable<TakeRecord["picture"]>): string {
  const grade =
    t.grade === "cut"
      ? "graded over the cut"
      : t.grade === "full"
        ? "graded, whole take"
        : t.grade === "off" || !t.grade
          ? "not graded"
          : `grade: ${t.grade}`;
  const whiten = !t.whiten || t.whiten === "off" ? "not whitened" : `whitened ${t.whiten}`;
  return `${grade}, ${whiten}${t.headroom ? `, headroom ${t.headroom}` : ""}`;
}

export interface Take {
  dir: string;
  scripts: string[];
  /** absolute path of each file a script plays from this take */
  plays: Set<string>;
  edits: string;
}

/** The takes of a new-layout project, by the folder of each script's cut; and the scripts that have no cut. */
export function takesOf(root: string): { takes: Take[]; bare: string[] } {
  const byDir = new Map<string, Take>();
  const bare: string[] = [];
  const before = process.env.STUDIO_SCRIPT;
  for (const s of scriptsOf(root)) {
    process.env.STUDIO_SCRIPT = s;
    const cut = loadScript(root).ast.videos.filter((v) => v.edits);
    if (!cut.length) bare.push(s);
    for (const v of cut) {
      const edits = path.resolve(root, v.edits!);
      const dir = path.dirname(edits);
      const take = byDir.get(dir) ?? { dir, scripts: [], plays: new Set<string>(), edits };
      if (!take.scripts.includes(s)) take.scripts.push(s);
      take.plays.add(path.resolve(root, v.src));
      byDir.set(dir, take);
    }
  }
  if (before === undefined) delete process.env.STUDIO_SCRIPT;
  else process.env.STUDIO_SCRIPT = before;
  return { takes: [...byDir.values()], bare };
}

/** What `studio status` prints for a project, a line per entry. */
export function statusLines(root: string): string[] {
  const out: string[] = [];
  const warn = (text: string) => out.push(`  ⚠ ${text}`);
  const { takes, bare } = takesOf(root);

  for (const take of takes) {
    const rel = (p: string) => path.relative(take.dir, p);
    const yamlPath = path.join(take.dir, "project.yaml");
    const yaml = existsSync(yamlPath) ? readFileSync(yamlPath, "utf-8") : "";
    const project = /^ {2}projectName:\s*"?(.*?)"?\s*$/m.exec(yaml)?.[1];
    const comp = /^ {2}compositionName:\s*"?(.*?)"?\s*$/m.exec(yaml)?.[1];
    out.push(
      `${path.relative(root, take.dir)}   ${take.scripts.join(", ")}   ` +
        (project ? `Descript "${project}" / "${comp}"` : "not following a Descript composition"),
    );

    const record = readTake(take.dir);
    const msm = existsSync(take.edits) ? readFileSync(take.edits, "utf-8") : "";
    const keeps = parseKeeps(msm);
    const kept = keeps.reduce((n, [a, b]) => n + (b - a), 0);
    const source = record?.source ? path.resolve(take.dir, record.source) : undefined;
    const sourceMs = source && existsSync(source) ? sourceDurationMs(source) : Infinity;
    out.push(
      `  cut       ${keeps.length} keeps, ${clock(kept)}${Number.isFinite(sourceMs) ? ` of ${clock(sourceMs)}` : ""}`,
    );

    if (!record) {
      out.push(`  take      no record (a take: block in ${path.relative(root, yamlPath)}; src/take.ts)`);
      out.push(`  plays     ${[...take.plays].map(rel).join(", ")}`);
    } else {
      if (source) {
        const f = file(source, record.source!);
        out.push(`  source    ${f.text}`);
        if (f.warn) warn(f.warn);
      } else warn("the take names no source: the recording as it came from Descript");

      const pic = record.picture;
      if (pic?.file) {
        const abs = path.resolve(take.dir, pic.file);
        const f = file(abs, pic.file);
        out.push(`  picture   ${f.text}  ${pictureLine(pic)}`);
        if (f.warn) warn(f.warn);
        if (!take.plays.has(abs))
          warn(`no script plays ${pic.file} (they play ${[...take.plays].map(rel).join(", ")})`);
        if (source && take.plays.has(source) && abs !== source)
          warn(`a script plays ${record.source}, the untreated recording`);
        if (pic.grade === "cut" || (pic.headroom && existsSync(`${abs}.keeps.json`))) {
          const sidePath = pic.keeps ? path.resolve(take.dir, pic.keeps) : `${abs}.keeps.json`;
          if (!existsSync(sidePath)) warn(`${rel(sidePath)} is missing: which frames were graded is not known`);
          else {
            const side = JSON.parse(readFileSync(sidePath, "utf-8")) as { processedMs: [number, number][] };
            const missing = uncoveredKeeps(msm, side.processedMs, sourceMs);
            if (missing.length) {
              const total = missing.reduce((n, [a, b]) => n + (b - a), 0);
              warn(
                `the cut uses ${(total / 1000).toFixed(1)} s the picture was not graded over (black in a render): ` +
                  missing.map(([a, b]) => `${clock(a)}–${clock(b)}`).join(", "),
              );
            }
          }
        }
      } else out.push("  picture   as recorded (no treated file)");

      const audio = record.audio;
      if (audio?.file) {
        const f = file(path.resolve(take.dir, audio.file), audio.file);
        out.push(`  audio     ${f.text}  ${audio.by ?? "enhanced"}${audio.in ? `  → ${audio.in}` : ""}`);
        if (f.warn) warn(f.warn);
      } else out.push("  audio     as recorded (not enhanced)");
    }

    for (const v of [...take.plays].sort()) {
      const sync = lipsyncState(v);
      if (!sync) continue;
      out.push(`  lip sync  ${rel(v)}: ${sync.text}`);
      if (sync.unmeasured) warn(`studio lipsync ${take.scripts[0] ?? "<script>"} --write measures ${rel(v)}`);
    }

    for (const s of take.scripts) {
      const render = path.join(root, "out", `${s}.mp4`);
      if (!existsSync(render)) {
        out.push(`  render    ${s}: none yet`);
        continue;
      }
      const at = statSync(render).mtime;
      const outDir = path.join(root, "out");
      const kept = readdirSync(outDir).filter((n) => n.startsWith(`${s}-`) && n.endsWith(".mp4")).length;
      out.push(`  render    out/${s}.mp4  ${day(at)}${kept ? `  (${kept} kept)` : ""}`);
      if (existsSync(take.edits) && statSync(take.edits).mtime > at) warn(`${s}: the cut changed after this render`);
    }
    out.push("");
  }
  if (bare.length) out.push(`no recording: ${bare.join(", ")}`);
  return out;
}

export function cmdStatus(example: string): void {
  const root = resolveExample(example);
  if (!isNewLayout(root)) {
    console.error(
      `✗ status reads a project with a studio.yaml (docs/architecture.md § Video project structure): ${root} has none`,
    );
    process.exit(1);
  }
  console.log(statusLines(root).join("\n"));
}
