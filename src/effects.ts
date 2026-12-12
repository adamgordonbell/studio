// Effects on a recording's picture, set in studio.yaml and applied by the native renderer as shaders when it draws
// the picture: nothing is baked into a file, so a change shows at the next still or preview (docs/effects.md).
//
//   effects:
//     head:                                    # a VIDEO name, or a recording as `recordings:` names it
//       grade: { exposure: 0.1, contrast: 1.05, saturation: 1.1, temperature: -0.05, lut: brand/looks/warm.cube }
//       teeth: { strength: 0.6 }
//
// grade: the look on top of the measured white balance and levels (src/tools/grade.ts), which `balance: off` turns
//   off (as `grade=off` on the VIDEO line does). exposure (stops), temperature and tint (−1..1), contrast,
//   saturation (1 = as it is), pivot, lift / gamma / gain (a number, or [r, g, b]), lut (a .cube file, relative to
//   the project) and lut_mix (0..1, default 1).
// teeth: whitening inside the mouth, from the recording's mouth track (src/tools/mouth.ts, made when first needed).
//   strength (0..1), lift (L* at strength 1, default 12), cavity (L* below which nothing is whitened, default 30),
//   feather (px of the source, default 3).
//
// studio.yaml is read as plain text everywhere (src/project.ts recordingKinds): this reads only the effects block,
// with values as `{ k: v, … }` on the effect's line or as `k: v` lines under it.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isNewLayout, STUDIO_YAML } from "./project";
import type { LookEffect } from "./compositor/types";

export interface GradeConfig extends Omit<LookEffect, "type"> {
  /** the measured white balance and levels under the look: auto (as compile decides) or off */
  balance?: "auto" | "off";
}
export interface TeethConfig {
  strength: number;
  lift?: number;
  cavity?: number;
  feather?: number;
  /** 0..1: how far whitening goes to a neutral white rather than prep whiten's (0, the default), which leaves
   *  teeth pink-lavender near strength 1 (docs/effects.md) */
  neutral?: number;
}
export interface EffectsConfig {
  grade?: GradeConfig;
  teeth?: TeethConfig;
}

export const TEETH_DEFAULTS = { lift: 12, cavity: 30, feather: 3 };

type Value = string | number | number[];

function scalar(raw: string): Value {
  const v = raw.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (/^\[.*\]$/.test(v))
    return v
      .slice(1, -1)
      .split(",")
      .map((x) => Number(x.trim()));
  return v !== "" && !Number.isNaN(Number(v)) ? Number(v) : v;
}

/** `{ a: 1, b: [1, 2, 3], c: x }` → its pairs (commas inside brackets stay). */
function flowMap(text: string): Record<string, Value> {
  const body = text.trim().replace(/^\{/, "").replace(/\}$/, "");
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of body) {
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  const out: Record<string, Value> = {};
  for (const p of parts) {
    const i = p.indexOf(":");
    if (i < 0) throw new Error(`studio.yaml effects: "${p.trim()}" is not key: value`);
    out[p.slice(0, i).trim()] = scalar(p.slice(i + 1));
  }
  return out;
}

const num = (where: string, v: Value | undefined, lo: number, hi: number): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || v < lo || v > hi)
    throw new Error(`studio.yaml effects: ${where} wants a number ${lo}..${hi}, not ${JSON.stringify(v)}`);
  return v;
};
const rgb = (where: string, v: Value | undefined, lo: number, hi: number): [number, number, number] | undefined => {
  if (v === undefined) return undefined;
  const a = typeof v === "number" ? [v, v, v] : v;
  if (!Array.isArray(a) || a.length !== 3 || a.some((x) => !(x >= lo && x <= hi)))
    throw new Error(`studio.yaml effects: ${where} wants a number or [r, g, b], each ${lo}..${hi}`);
  return a as [number, number, number];
};

function gradeConfig(where: string, m: Record<string, Value>): GradeConfig {
  const known = [
    "balance",
    "exposure",
    "temperature",
    "tint",
    "contrast",
    "pivot",
    "saturation",
    "lift",
    "gamma",
    "gain",
    "lut",
    "lut_mix",
  ];
  for (const k of Object.keys(m))
    if (!known.includes(k)) throw new Error(`studio.yaml effects: ${where}.grade has no "${k}" (${known.join(", ")})`);
  if (m.balance !== undefined && m.balance !== "auto" && m.balance !== "off")
    throw new Error(`studio.yaml effects: ${where}.grade.balance is auto or off`);
  if (m.lut !== undefined && (typeof m.lut !== "string" || !m.lut.endsWith(".cube")))
    throw new Error(`studio.yaml effects: ${where}.grade.lut wants a .cube file`);
  const g: GradeConfig = {
    balance: m.balance as GradeConfig["balance"],
    exposure: num(`${where}.grade.exposure`, m.exposure, -4, 4),
    temperature: num(`${where}.grade.temperature`, m.temperature, -1, 1),
    tint: num(`${where}.grade.tint`, m.tint, -1, 1),
    contrast: num(`${where}.grade.contrast`, m.contrast, 0, 4),
    pivot: num(`${where}.grade.pivot`, m.pivot, 0, 1),
    saturation: num(`${where}.grade.saturation`, m.saturation, 0, 4),
    lift: rgb(`${where}.grade.lift`, m.lift, -1, 1),
    gamma: rgb(`${where}.grade.gamma`, m.gamma, 0.1, 10),
    gain: rgb(`${where}.grade.gain`, m.gain, 0, 4),
    lut: m.lut as string | undefined,
    lutMix: num(`${where}.grade.lut_mix`, m.lut_mix, 0, 1),
  };
  return Object.fromEntries(Object.entries(g).filter(([, v]) => v !== undefined)) as GradeConfig;
}

function teethConfig(where: string, m: Record<string, Value>): TeethConfig {
  for (const k of Object.keys(m))
    if (!["strength", "lift", "cavity", "feather", "neutral"].includes(k))
      throw new Error(`studio.yaml effects: ${where}.teeth has no "${k}" (strength, lift, cavity, feather, neutral)`);
  const strength = num(`${where}.teeth.strength`, m.strength, 0, 1);
  if (strength === undefined) throw new Error(`studio.yaml effects: ${where}.teeth needs a strength (0..1)`);
  const t: TeethConfig = {
    strength,
    lift: num(`${where}.teeth.lift`, m.lift, 0, 40),
    cavity: num(`${where}.teeth.cavity`, m.cavity, 0, 100),
    feather: num(`${where}.teeth.feather`, m.feather, 0, 50),
    neutral: num(`${where}.teeth.neutral`, m.neutral, 0, 1),
  };
  return Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)) as TeethConfig;
}

/** studio.yaml's `effects:` block, by the names it uses (resolved by the caller: effectsByPath). */
export function parseEffects(yaml: string): Record<string, EffectsConfig> {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^effects:\s*(#.*)?$/.test(l));
  if (start < 0) return {};
  const raw: Record<string, Record<string, Record<string, Value>>> = {};
  let rec: string | undefined;
  let eff: string | undefined;
  let recIndent = -1;
  let effIndent = -1;
  for (const full of lines.slice(start + 1)) {
    const line = full.replace(/\s+#.*$/, "").replace(/\s+$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/^\S/.test(line)) break; // the next top-level key
    const indent = line.length - line.trimStart().length;
    const m = /^["']?([^"':]+?)["']?:\s*(.*)$/.exec(line.trim());
    if (!m) throw new Error(`studio.yaml effects: cannot read "${line.trim()}"`);
    const [, key, rest] = m;
    if (recIndent < 0 || indent <= recIndent) {
      if (rest) throw new Error(`studio.yaml effects: ${key} wants its effects on the lines under it`);
      [rec, recIndent, eff, effIndent] = [key, indent, undefined, -1];
      raw[rec] = {};
    } else if (effIndent < 0 || indent <= effIndent) {
      if (rest && !rest.startsWith("{"))
        throw new Error(`studio.yaml effects: ${rec}.${key} wants { … } or lines under it`);
      [eff, effIndent] = [key, indent];
      raw[rec!][eff] = rest ? flowMap(rest) : {};
    } else {
      raw[rec!][eff!][key] = scalar(rest);
    }
  }
  const out: Record<string, EffectsConfig> = {};
  for (const [name, effs] of Object.entries(raw)) {
    const cfg: EffectsConfig = {};
    for (const [e, m] of Object.entries(effs)) {
      if (e === "grade") cfg.grade = gradeConfig(name, m);
      else if (e === "teeth") cfg.teeth = teethConfig(name, m);
      else throw new Error(`studio.yaml effects: ${name} has no effect "${e}" (grade, teeth)`);
    }
    out[name] = cfg;
  }
  return out;
}

/** The look a grade config draws (LookEffect without its type), or undefined when it changes nothing. */
export function lookOf(g: GradeConfig | undefined): Omit<LookEffect, "type"> | undefined {
  if (!g) return undefined;
  const { balance: _balance, ...look } = g;
  return Object.keys(look).length ? look : undefined;
}

/** What compile stamps on every entry that shows a recording's picture: the look, and teeth with its track. */
export interface PictureEffects {
  look?: Omit<LookEffect, "type">;
  /** `neutral` only when studio.yaml sets it, so a project without it stamps what it did before */
  teeth?: Required<Omit<TeethConfig, "neutral">> & Pick<TeethConfig, "neutral"> & { track: string };
}

/**
 * Stamp each entry that shows a recording (props.src) with its effects (props.look, props.teeth), which
 * evaluate() turns into the picture op's effects (src/compositor/evaluate.ts gradeOf). Sound entries take none.
 */
export function applyEffects<C extends { layers: { entries: { component: string; props: unknown }[] }[] }>(
  composition: C,
  byPath: Record<string, PictureEffects>,
): C {
  if (Object.keys(byPath).length === 0) return composition;
  const layers = composition.layers.map((layer) => ({
    ...layer,
    entries: layer.entries.map((entry) => {
      const props = entry.props as Record<string, unknown>;
      const fx = typeof props.src === "string" && entry.component !== "audio" ? byPath[props.src] : undefined;
      if (!fx || (!fx.look && !fx.teeth)) return entry;
      return {
        ...entry,
        props: { ...props, ...(fx.look ? { look: fx.look } : {}), ...(fx.teeth ? { teeth: fx.teeth } : {}) },
      };
    }),
  }));
  return { ...composition, layers };
}

/** The effects config of each recording, by its path in the composition: a key is a VIDEO name or a recording. */
export function effectsByPath(
  config: Record<string, EffectsConfig>,
  videos: { name?: string | null; src: string }[],
  resolve: (name: string) => string,
): Record<string, EffectsConfig> {
  const out: Record<string, EffectsConfig> = {};
  for (const [key, cfg] of Object.entries(config)) {
    const byName = videos.find((v) => (v.name ?? "default") === key);
    const src = byName ? byName.src : path.normalize(resolve(key));
    if (!byName && !videos.some((v) => path.normalize(v.src) === src))
      console.warn(`⚠ studio.yaml effects: ${key} is not a VIDEO of this script; its effects are not used`);
    out[byName ? byName.src : src] = cfg;
  }
  return out;
}

/** The project's effects (studio.yaml `effects:`), or none for an old-layout project. */
export function readEffects(projectDir: string): Record<string, EffectsConfig> {
  const file = path.join(projectDir, STUDIO_YAML);
  return isNewLayout(projectDir) && existsSync(file) ? parseEffects(readFileSync(file, "utf-8")) : {};
}

/** The recording's proxy, when compile has a current one (src/compiler/proxies.ts): what analysis reads. */
export function currentProxy(projectDir: string, outDir: string, src: string): string | undefined {
  const manifest = path.join(outDir, "proxies", "manifest.json");
  if (!existsSync(manifest)) return undefined;
  const m = (
    JSON.parse(readFileSync(manifest, "utf-8")) as Record<string, { mtime: number; size: number; proxy: string }>
  )[src];
  const abs = path.resolve(projectDir, src);
  if (!m || !existsSync(abs)) return undefined;
  const st = statSync(abs);
  const proxy = path.join(outDir, "proxies", m.proxy);
  return m.size === st.size && Math.abs(m.mtime - st.mtimeMs) < 1 && existsSync(proxy) ? proxy : undefined;
}
