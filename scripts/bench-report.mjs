// The report of one `just bench` run (scripts/bench.sh): reads <run>/cases.jsonl and each case's STUDIO_TRACE file,
// adds the key stages, writes the run's JSON and prints the markdown table; with BENCH_COLUMN set, fills that
// column of docs/performance-baselines.md's results table (just bench --write).
//   [BENCH_COLUMN=<header prefix>] node scripts/bench-report.mjs <run dir> <machine line> <commit> <stamp> <out.json>
import fs from "node:fs";
import path from "node:path";

const [run, machine, commit, stamp, outFile] = process.argv.slice(2);

// The trace spans worth a column: summed over the trace (a stage that runs more than once adds up).
const STAGES = [
  "proxy",
  "cut audio",
  "face bounds",
  "deck",
  "deck face boxes",
  "person matte",
  "draw list",
  "studio-render",
  "finish output",
  "photo cards",
  "grade",
];

function stagesOf(file) {
  if (!fs.existsSync(file)) return {};
  let events;
  try {
    events = JSON.parse(fs.readFileSync(file, "utf-8")).traceEvents ?? [];
  } catch {
    return {};
  }
  // A stage's time is the union of its spans: a span and the same-named one inside it (render's span around its
  // `$ studio-render` process) count once.
  const spans = {};
  for (const e of events) {
    if (e.tid !== 0 && e.cat === "process") continue; // background subprocesses overlap the main track
    if (STAGES.includes(e.name)) (spans[e.name] ??= []).push([e.ts, e.ts + e.dur]);
  }
  const out = {};
  for (const [name, list] of Object.entries(spans)) {
    list.sort((a, b) => a[0] - b[0]);
    let total = 0;
    let [s, end] = list[0];
    for (const [a, b] of list.slice(1)) {
      if (a <= end) end = Math.max(end, b);
      else {
        total += end - s;
        [s, end] = [a, b];
      }
    }
    out[name] = (total + end - s) / 1e6;
  }
  for (const k of Object.keys(out)) out[k] = Math.round(out[k] * 10) / 10;
  return out;
}

const cases = fs
  .readFileSync(path.join(run, "cases.jsonl"), "utf-8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .map((c) => ({ ...c, stages: stagesOf(path.join(run, `${c.case}.trace.json`)) }));

const result = { stamp, commit, machine, cases };
fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + "\n");

const fmt = (s) => (s >= 100 ? `${Math.round(s)} s` : `${s.toFixed(1)} s`);
console.log(`\n| Case | Time | Key stages | Note |\n|---|---|---|---|`);
for (const c of cases) {
  const time = c.status === "ok" ? fmt(c.seconds) : c.status;
  const st = Object.entries(c.stages)
    .filter(([, v]) => v >= 0.5)
    .map(([k, v]) => `${k} ${fmt(v)}`)
    .join(", ");
  console.log(`| ${c.case} | ${time} | ${st || "—"} | ${c.note.replace(/\|/g, "/")} |`);
}
console.log(`\nmachine: ${machine}\ncommit: ${commit}\nJSON: ${outFile}`);

// ---- --write: this run's column of the doc's table ----
const column = process.env.BENCH_COLUMN;
if (column) {
  const doc = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "docs", "performance-baselines.md");
  const lines = fs.readFileSync(doc, "utf-8").split("\n");
  const start = lines.findIndex((l) => l.startsWith("<!-- bench:table"));
  const end = lines.findIndex((l) => l.startsWith("<!-- /bench:table"));
  if (start < 0 || end < 0) throw new Error(`${doc}: no bench:table markers`);
  const cells = (l) => l.split("|").slice(1, -1).map((c) => c.trim());
  const row = (c) => `| ${c.join(" | ")} |`;
  const header = cells(lines[start + 1]);
  const col = header.findIndex((h, i) => i > 0 && h.toLowerCase().startsWith(column.toLowerCase()));
  if (col < 0) throw new Error(`no column starting "${column}" in ${doc} (${header.slice(1).join("; ")})`);
  const cellOf = (c) => {
    if (c.status === "skipped") return "skip";
    if (c.status === "failed") return "fail";
    if (c.preview) return `${c.preview.fps} fps, ${c.preview.dropped} dropped`;
    return fmt(c.seconds) + (c.device ? ` (${c.device})` : "");
  };
  for (let i = start + 3; i < end; i++) {
    const c = cells(lines[i]);
    const hit = cases.find((x) => x.case === c[0]);
    if (hit) c[col] = cellOf(hit);
    else if (c[0] === "commit") c[col] = `${commit} (${stamp.slice(0, 8)})`;
    else continue;
    lines[i] = row(c);
  }
  // the machine line, in the list under the table
  const name = header[col].replace(/\s*\(.*$/, "");
  const m0 = lines.findIndex((l) => l.startsWith("<!-- bench:machines"));
  const m1 = lines.findIndex((l) => l.startsWith("<!-- /bench:machines"));
  const at = lines.slice(m0, m1).findIndex((l) => l.startsWith(`- **${name}`));
  const entry = `- **${header[col]}:** ${machine}`;
  if (m0 >= 0 && at >= 0) lines[m0 + at] = entry;
  else if (m0 >= 0) lines.splice(m1, 0, entry);
  fs.writeFileSync(doc, lines.join("\n"));
  console.log(`wrote the "${header[col]}" column of ${path.relative(process.cwd(), doc)}`);
}
