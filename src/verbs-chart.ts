// The `chart` verb (docs/charts.md): `chart bar "…"` and `chart line "…"`, from a cue's arguments to an action. The
// data is written in the cue, as pairs or a small table with ` / ` between rows, or is a CSV next to the script
// (read by the compile, src/compiler/chart-data.ts). The registry (./verb-registry.ts) holds its timing and layer.
import type { AnchorRef } from "./types/timeline";
import type { ChartAction, ChartFormat, ChartKind, ChartPlace, ChartTable, ChartValue } from "./types/chart";

type Args = Partial<Record<string, string>>;

const KEYS = [
  ...["title", "sub", "highlight", "at", "place", "theme", "accent", "dir", "numbers", "zero", "draw", "time"],
] as const;

function pick<T extends string>(args: Args, key: string, allowed: readonly T[]): T | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v))
    throw new Error(`chart ${key}= takes ${allowed.join(" | ")}, got "${v}"`);
  return v as T;
}

/** A clock time: h:mm:ss, or two parts read as `time=` says (m:ss unless told h:mm). Seconds, or undefined. */
function clockSeconds(s: string, two: "h:mm" | "m:ss"): { v: number; clock: ChartFormat["clock"] } | undefined {
  const m = /^(\d+):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return undefined;
  const [a, b, c] = [Number(m[1]), Number(m[2]), m[3] === undefined ? undefined : Number(m[3])];
  if (c !== undefined) return { v: a * 3600 + b * 60 + c, clock: "h:mm:ss" };
  return two === "h:mm" ? { v: a * 3600 + b * 60, clock: "h:mm" } : { v: a * 60 + b, clock: "m:ss" };
}

interface Parsed extends ChartValue {
  prefix: string;
  suffix: string;
  decimals: number;
  commas: boolean;
  clock?: ChartFormat["clock"];
}

/** `"58%"`, `"$1.2M"`, `"12,400"`, `"2:41:10"` → the number and how it is written. Empty → null (a gap). */
export function parseChartValue(written: string, two: "h:mm" | "m:ss" = "m:ss"): Parsed | null {
  const text = written.trim();
  if (text === "" || text === "-" || text === "—") return null;
  const t = clockSeconds(text, two);
  if (t) return { v: t.v, text, prefix: "", suffix: "", decimals: 0, commas: false, clock: t.clock };
  const m = /^(.*?)(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|-?\.\d+)(.*)$/.exec(text);
  if (!m) throw new Error(`chart: "${written}" is not a number ("58%", "$1.2M", "12,400", "2:41")`);
  const [, prefix, num, suffix] = m;
  if (/\d/.test(suffix)) throw new Error(`chart: "${written}" holds more than one number`);
  const plain = num.replace(/,/g, "");
  const dot = plain.indexOf(".");
  return {
    v: Number(plain),
    text,
    prefix,
    suffix,
    decimals: dot < 0 ? 0 : plain.length - dot - 1,
    commas: num.includes(","),
  };
}

/** The table's format: the first prefix and suffix written, the most decimals, commas if any value had them. */
function formatOf(values: Parsed[]): ChartFormat {
  const clock = values.find((v) => v.clock)?.clock;
  if (clock) return { prefix: "", suffix: "", decimals: 0, commas: false, clock };
  return {
    prefix: values.find((v) => v.prefix)?.prefix ?? "",
    suffix: values.find((v) => v.suffix)?.suffix ?? "",
    decimals: Math.max(0, ...values.map((v) => v.decimals)),
    commas: values.some((v) => v.commas),
  };
}

/** A grid of cells (the first row the header when `header`) → a table: first column labels, the rest series. */
function tableOf(cells: string[][], header: boolean, two: "h:mm" | "m:ss", what: string): ChartTable {
  const width = Math.max(...cells.map((r) => r.length));
  if (width < 2) throw new Error(`chart: ${what} needs a label and a value on each row`);
  const head = header ? cells[0] : undefined;
  const body = header ? cells.slice(1) : cells;
  if (!body.length) throw new Error(`chart: ${what} has no rows`);
  const parsed: Parsed[] = [];
  const rows = body.map((r) => ({
    label: r[0].trim(),
    values: Array.from({ length: width - 1 }, (_, i) => {
      const p = parseChartValue(r[i + 1] ?? "", two);
      if (p) parsed.push(p);
      return p ? { v: p.v, text: p.text } : null;
    }),
  }));
  if (!parsed.length) throw new Error(`chart: ${what} has no values`);
  const series = head ? head.slice(1, width).map((s) => s.trim()) : Array.from({ length: width - 1 }, () => "");
  while (series.length < width - 1) series.push("");
  return { series, rows, format: formatOf(parsed) };
}

/**
 * The data as written in the cue. Rows are separated by ` / ` (spaces round it). Either pairs, `label=value`
 * (`"2019=78% / 2020=83%"`, one unnamed series; the last `=` splits, so a label may hold spaces), or a small table,
 * cells separated by `|`, its first row the header: `"Year | Adam | Malcolm / 2019 | 2:58 | 2:49 / …"`.
 */
export function parseInlineChart(data: string, two: "h:mm" | "m:ss" = "m:ss"): ChartTable {
  const rows = data
    .split(/\s+\/\s+/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (!rows.length) throw new Error(`chart needs its data in quotes, "label=value / label=value" (docs/charts.md)`);
  if (rows.some((r) => r.includes("|")))
    return tableOf(
      rows.map((r) => r.split("|")),
      true,
      two,
      "the table",
    );
  const cells = rows.map((r) => {
    const at = r.lastIndexOf("=");
    if (at <= 0) throw new Error(`chart: "${r}" is not label=value (or use a table: "A | B / x | 1")`);
    return [r.slice(0, at), r.slice(at + 1)];
  });
  return tableOf(cells, false, two, "the pairs");
}

/** One CSV line into cells (double quotes round a cell that holds commas; "" inside them is a quote). */
function csvCells(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/** A CSV file's text: a header row (label column, then one column per series), then a row per category. */
export function parseChartCsv(text: string, two: "h:mm" | "m:ss" = "m:ss", name = "the CSV"): ChartTable {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (lines.length < 2) throw new Error(`chart: ${name} needs a header row and at least one row`);
  return tableOf(lines.map(csvCells), true, two, name);
}

/** `highlight=` must name a row (a bar, a point along x) or, on a line chart, a series. Throws, listing them. */
export function checkChartHighlight(a: Pick<ChartAction, "highlight" | "kind" | "table">): void {
  if (a.highlight === undefined || !a.table) return;
  const want = a.highlight.trim().toLowerCase();
  const rows = a.table.rows.map((r) => r.label);
  const series = a.kind === "line" ? a.table.series.filter(Boolean) : [];
  if ([...rows, ...series].some((x) => x.trim().toLowerCase() === want)) return;
  throw new Error(
    `chart highlight="${a.highlight}" is not one of: ${[...rows, ...series].map((x) => `"${x}"`).join(", ")}`,
  );
}

/**
 * `chart bar "On demand=31% / Daily=27%" title="How often teams deploy" highlight="On demand" at=demand`,
 * `chart line "Year | Adam | Malcolm / 2019 | 2:58 | 2:49" time=h:mm place=full`, `chart line race.csv`.
 */
export function chartFromArgs(anchor: AnchorRef, args: Args): ChartAction {
  const known = new Set<string>(["_target", "pad", "dur", ...KEYS]);
  const extra = Object.keys(args).filter((k) => !known.has(k));
  if (extra.length) throw new Error(`chart takes no ${extra.map((k) => `${k}=`).join(", ")} (docs/charts.md)`);
  const target = (args._target ?? "").trim();
  const sp = target.search(/\s/);
  const kindWord = sp < 0 ? target : target.slice(0, sp);
  const data = sp < 0 ? "" : target.slice(sp + 1).trim();
  if (kindWord !== "bar" && kindWord !== "line")
    throw new Error(`chart needs its kind first: chart bar "…" or chart line "…", got "${kindWord}"`);
  const kind: ChartKind = kindWord;
  const two = pick(args, "time", ["h:mm", "m:ss"] as const) ?? "m:ss";
  const isCsv = /\.csv$/i.test(data) && !data.includes("=") && !data.includes("|");
  const table = isCsv ? undefined : parseInlineChart(data, two);
  if (table && kind === "bar" && table.series.length > 1)
    throw new Error(`chart bar takes one value per row; a table with ${table.series.length} series is a line chart`);
  let draw: number | undefined;
  if (args.draw !== undefined) {
    draw = Number(args.draw.replace(/s$/, ""));
    if (!Number.isFinite(draw) || draw <= 0) throw new Error(`chart draw= needs seconds, got "${args.draw}"`);
  }
  const place = pick(args, "place", ["auto", "left", "right", "full"] as const) as ChartPlace | undefined;
  const zero = pick(args, "zero", ["on", "off"] as const);
  if (args.at !== undefined && args.highlight === undefined) throw new Error(`chart at= needs highlight=`);
  checkChartHighlight({ highlight: args.highlight, kind, table });
  return {
    anchor,
    verb: "chart",
    kind,
    ...defined({
      table,
      csv: isCsv ? data : undefined,
      time: isCsv ? two : undefined,
      title: args.title,
      sub: args.sub,
      highlight: args.highlight,
      at: args.at,
      place,
      theme: pick(args, "theme", ["dark", "light"] as const),
      accent: args.accent,
      dir: pick(args, "dir", ["rows", "columns"] as const),
      numbers: pick(args, "numbers", ["sans", "mono"] as const),
      zero: zero === undefined ? undefined : zero === "on",
      draw,
    }),
  };
}

function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
