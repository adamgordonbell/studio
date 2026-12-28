/**
 * lib/episode/pointers.ts — which Descript things an episode's files are held to.
 *
 * An episode folder's `data.toml` names them in a `[descript]` table:
 *
 *   [descript]
 *   project_id = "<uuid>"                 # the project the episode is being cut in
 *   source_audio = ["<adam.wav>", "<don.wav>"]   # optional: the files it was made from,
 *                                         # wherever they are kept (a Drive folder is fine)
 *
 *   [descript.sequence]
 *   name = "adam and don"                 # optional: default is the multi-track sequence
 *   transcript = "rebuild/transcript.md"  # the file the sequence's text must equal
 *
 *                                         # an episode cut from several sequences lists them:
 *   [[descript.sequence]]
 *   name = "Adam and Gwyn"
 *   transcript = "transcript.md"
 *   [[descript.sequence]]
 *   name = "Narration"
 *   transcript = "narration.md"
 *   unlabelled = true                     # the draft's bare paragraphs are cut from this one (one
 *                                         # sequence at most). `narration = true` is the older spelling
 *   speakers = ["Adam"]                   # optional: who is in it, for a transcript with no labels.
 *                                         # Default: the labels found in the transcript
 *
 *   [[descript.composition]]
 *   name = "draft6"
 *   draft = "rebuild/draft6.md"           # the file the composition must play
 *   transcript = "rebuild/transcript.md"  # optional: a draft cut from some other file than the
 *                                         # sequences' transcripts (default: cut from those)
 *
 *   [[descript.retired]]                  # earlier projects, kept so nobody mistakes one
 *   project_id = "<uuid>"                 # for the current project
 *   note = "first rebuild"
 *
 * The composition being finished for release is named in a table of its own, which `descript settle` reads:
 *
 *   [release]
 *   composition = "draft6"                # one of the [[descript.composition]] names
 *
 * File paths are relative to the folder data.toml is in (absolute and `~/` also work).
 * `descript check` reads this and holds each link to its rule.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseToml } from "smol-toml";

import { type Source, type Sources } from "./sources.js";

export interface CompositionPointer {
  name: string;
  /** absolute */
  draft: string;
  /** absolute: the transcript the draft's tape lines are a legal edit of. The first sequence's,
   *  unless the table names another (`cutFromSources` says which). */
  transcript: string;
}

/** A draft and its composition, as the commands that work on the two are told of them. */
export interface PairNamed {
  /** the episode's folder */
  episode: string;
  projectId: string;
  comp: string;
  /** absolute */
  draft: string;
}
export const pairNamed = (ptr: EpisodePointers, c: CompositionPointer): PairNamed => ({ episode: ptr.episodeDir, projectId: ptr.projectId, comp: c.name, draft: c.draft });

export interface EpisodePointers {
  dataToml: string;
  episodeDir: string;
  projectId: string;
  /** the episode's sequences, each with its transcript file (absolute). Only a single
   *  `[descript.sequence]` table, or none, can leave the file out (undefined). */
  sources: Sources<string | undefined>;
  compositions: CompositionPointer[];
  /** absolute: the files the project was made from (`source_audio`); empty when not named.
   *  Build reads them where it would download (`seedSourceAudio`), checked by size and MD5. */
  sourceAudio: string[];
  retired: { projectId: string; note?: string }[];
  /** the composition `[release]` names, where there is one */
  release?: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const table = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(table) : []);

/**
 * The data.toml an argument means: a data.toml path, a folder holding one, an episode number
 * (`$FST_CHAIN_DIR/<n>/data.toml`, the same folder the chain view reads), or, with no argument,
 * the nearest data.toml at or above `cwd`.
 */
export function findDataToml(arg: string | undefined, cwd: string): string {
  if (arg) {
    const p = path.resolve(cwd, arg.startsWith("~/") ? path.join(os.homedir(), arg.slice(2)) : arg);
    if (fs.existsSync(p)) {
      const f = fs.statSync(p).isDirectory() ? path.join(p, "data.toml") : p;
      if (fs.existsSync(f)) return f;
      throw new Error(`No data.toml in ${p}`);
    }
    if (/^\d+$/.test(arg)) {
      const root = process.env.FST_CHAIN_DIR?.trim();
      if (!root) throw new Error(`"${arg}" looks like an episode number, but FST_CHAIN_DIR is not set. Set it to the folder that holds <episode>/data.toml, or pass the episode folder.`);
      const f = path.join(root.startsWith("~/") ? path.join(os.homedir(), root.slice(2)) : root, arg, "data.toml");
      if (fs.existsSync(f)) return f;
      throw new Error(`No data.toml for episode ${arg} (looked in ${f})`);
    }
    throw new Error(`No such episode folder or data.toml: ${arg}`);
  }
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const f = path.join(d, "data.toml");
    if (fs.existsSync(f)) return f;
    if (d === path.dirname(d)) break;
  }
  throw new Error(`No data.toml at or above ${cwd}. Pass an episode folder or number.`);
}

/** The data.toml under $FST_CHAIN_DIR whose `[descript]` table names this project as its
 *  working project, or null (no such folder, or no episode claims the project). Throws when none
 *  does but one that may is broken (it holds the project's id and is not TOML, or its table names
 *  the project and does not load): null would say the project has no episode, and the caller would
 *  leave that episode's files behind without a word. */
export function dataTomlForProject(projectId: string): string | null {
  const raw = process.env.FST_CHAIN_DIR?.trim();
  if (!raw) return null;
  const root = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  if (!fs.existsSync(root)) return null;
  const broken: string[] = [];
  for (const d of fs.readdirSync(root)) {
    const f = path.join(root, d, "data.toml");
    if (!fs.existsSync(f) || !fs.readFileSync(f, "utf8").includes(projectId)) continue;
    try {
      if (loadEpisodePointers(f).projectId === projectId) return f;
    } catch (e) {
      // the id is in the file: as a table that names no project (quiet: not this episode's), or…
      if (mayName(f, projectId)) broken.push((e as Error).message);
    }
  }
  if (broken.length) throw new Error(`${broken.join("\n")}\nThis file holds project ${projectId}'s id, so it may be the project's episode, and it does not load. Fix it first.`);
  return null;
}

/** Could a data.toml that does not load be the one that names this project? */
function mayName(dataToml: string, projectId: string): boolean {
  try {
    return str(table(parseToml(fs.readFileSync(dataToml, "utf8")).descript).project_id) === projectId;
  } catch {
    return true; // not TOML: it cannot say
  }
}

/** Read the `[descript]` table. Throws, saying what to add, when it is missing or incomplete. */
export function loadEpisodePointers(dataToml: string): EpisodePointers {
  const episodeDir = path.dirname(path.resolve(dataToml));
  const at = (p: string) => (p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : path.resolve(episodeDir, p));
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(fs.readFileSync(dataToml, "utf8"));
  } catch (e) {
    throw new Error(`${dataToml}: ${(e as Error).message}`, { cause: e });
  }
  const d = table(parsed.descript);
  const projectId = str(d.project_id);
  if (!projectId) {
    throw new Error(`${dataToml} has no [descript] table with a project_id.\nAdd:\n  [descript]\n  project_id = "<uuid>"\n  [descript.sequence]\n  transcript = "transcript.md"\n  [[descript.composition]]\n  name = "draft1"\n  draft = "draft1.md"`);
  }
  /** a path given in the file, from the episode's folder */
  const pathAt = (v: unknown): string | undefined => {
    const given = str(v);
    return given ? at(given) : undefined;
  };
  const sources = readSources(dataToml, d.sequence, pathAt);
  const sequenceTranscript = mainSource(sources).transcript;
  const compositions = list(d.composition).map((c, i) => {
    const name = str(c.name);
    const draft = str(c.draft);
    if (!name || !draft) throw new Error(`${dataToml}: [[descript.composition]] #${i + 1} needs both name and draft`);
    const transcript = pathAt(c.transcript) ?? sequenceTranscript;
    if (!transcript) throw new Error(`${dataToml}: composition "${name}" has no transcript, and [descript.sequence] names none`);
    return { name, draft: at(draft), transcript };
  });
  const retired = list(d.retired).flatMap((r) => {
    const projectId = str(r.project_id);
    return projectId ? [{ projectId, note: str(r.note) }] : [];
  });
  const release = str(table(parsed.release).composition);
  const sourceAudio = (Array.isArray(d.source_audio) ? d.source_audio : []).flatMap((f) => pathAt(f) ?? []);
  return { dataToml: path.resolve(dataToml), episodeDir, projectId, sources, compositions, sourceAudio, retired, ...(release ? { release } : {}) };
}

/** `[descript.sequence]` (one) or `[[descript.sequence]]` (each with a name and a transcript, one of
 *  them `unlabelled = true` when the draft's bare paragraphs are cut from it). */
function readSources(dataToml: string, given: unknown, pathAt: (v: unknown) => string | undefined): Sources<string | undefined> {
  const several = Array.isArray(given);
  const bad = (why: string) => new Error(`${dataToml}: ${several ? "[[descript.sequence]]" : "[descript.sequence]"}: ${why}`);
  const all = (several ? given.map(table) : [table(given)]).map((t, i): Source<string | undefined> => {
    const sequence = str(t.name), transcript = pathAt(t.transcript);
    if (several && (!sequence || !transcript)) throw bad(`#${i + 1} needs both name and transcript`);
    const of = sequence ? `"${sequence}": ` : "";
    for (const key of ["unlabelled", "narration"]) if (t[key] !== undefined && typeof t[key] !== "boolean") throw bad(`${of}${key} is true or false`);
    const speakers = t.speakers === undefined ? undefined : Array.isArray(t.speakers) ? t.speakers.flatMap((s) => str(s) ?? []) : [];
    if (speakers?.length === 0) throw bad(`${of}speakers is a list of names`);
    return { ...(sequence ? { sequence } : {}), transcript, ...(speakers ? { speakers } : {}), ...(t.unlabelled || t.narration ? { unlabelled: true } : {}) };
  });
  if (all.length === 0) throw bad("the list is empty");
  for (const [what, of] of [["is named", (s: Source<string | undefined>) => s.sequence], ["is the transcript", (s: Source<string | undefined>) => s.transcript]] as const) {
    const seen = new Set<string | undefined>();
    for (const s of several ? all : []) {
      if (seen.has(of(s))) throw bad(`"${of(s)}" ${what} twice`);
      seen.add(of(s));
    }
  }
  const [one, second] = all.filter((s) => s.unlabelled);
  if (second) throw bad(`two sequences are unlabelled ("${one.sequence}" and "${second.sequence}"): a bare paragraph can be a cut of one only`);
  return all;
}

/** The sequence a command that takes one means when none is named: the first whose lines have labels. */
export const mainSource = <T>(sources: Sources<T>): Source<T> => sources.find((s) => !s.unlabelled) ?? sources[0];

/** Is a composition's draft cut from the episode's sources (the usual case), or from some other
 *  file its table names? The words of a composition can only be compared with the first kind. */
export const cutFromSources = (ptr: EpisodePointers, c: CompositionPointer): boolean => c.transcript === mainSource(ptr.sources).transcript;

/**
 * The episode an argument that may also be a project means, or null when it names no data.toml:
 * then it is a project's name or id. A data.toml that is there and does not load THROWS: taking
 * "122" for a project's name because 122's data.toml has a typo hides the typo.
 */
export function episodeNamed(arg: string, cwd: string): EpisodePointers | null {
  let dataToml: string;
  try {
    dataToml = findDataToml(arg, cwd);
  } catch {
    return null; // nothing there
  }
  // some other file that happens to be called what the project is
  return path.extname(dataToml) === ".toml" ? loadEpisodePointers(dataToml) : null;
}

// ─── build's half: recording a composition's draft ───────────────────────────

/** The nearest data.toml at or above a file's folder, or null. */
export function dataTomlAbove(file: string): string | null {
  for (let d = path.dirname(path.resolve(file)); ; d = path.dirname(d)) {
    const f = path.join(d, "data.toml");
    if (fs.existsSync(f)) return f;
    if (d === path.dirname(d)) return null;
  }
}

/** The `[descript]` table of the data.toml above a draft, when it has one: null otherwise
 *  (no data.toml, no table, or a table that does not load). */
export function pointersForDraft(draft: string): EpisodePointers | null {
  const f = dataTomlAbove(draft);
  if (!f) return null;
  try {
    return loadEpisodePointers(f);
  } catch {
    return null;
  }
}

export type Recorded = "added" | "updated" | "unchanged" | "other-project";

const HEADER = /^\s*\[/;
const quote = (s: string) => JSON.stringify(s); // a TOML basic string

/**
 * Write "composition <name> is built from <draft>" into data.toml's `[descript]` table, which
 * must already name this project ("other-project" when it names a different one: nothing is
 * written). The file is edited as text, one entry at a time, so its comments and layout stay
 * as they were; the result is re-read before it is saved, and a result that does not carry the
 * pairing is an error, not a write.
 */
export function recordComposition(dataToml: string, projectId: string, name: string, draft: string): Recorded {
  const ptr = loadEpisodePointers(dataToml);
  if (ptr.projectId !== projectId) return "other-project";
  const draftAbs = path.resolve(draft);
  const have = ptr.compositions.find((c) => c.name === name);
  if (have && have.draft === draftAbs) return "unchanged";

  const inside = path.relative(ptr.episodeDir, draftAbs);
  const shown = inside.startsWith("..") || path.isAbsolute(inside) ? draftAbs : inside.split(path.sep).join("/");
  const lines = fs.readFileSync(dataToml, "utf8").split("\n");
  // a table's own lines: from its header to its last line that is not blank or a comment
  // (comments above the next header belong to that next table)
  const bodyEnd = (header: number) => {
    let next = lines.findIndex((l, i) => i > header && HEADER.test(l));
    if (next === -1) next = lines.length;
    let end = next - 1;
    while (end > header && (lines[end].trim() === "" || lines[end].trim().startsWith("#"))) end--;
    return end;
  };
  const headers = (re: RegExp) => lines.flatMap((l, i) => (re.test(l) ? [i] : []));
  const comps = headers(/^\s*\[\[descript\.composition\]\]/);

  if (have) {
    const block = comps.find((h) => lines.slice(h, bodyEnd(h) + 1).some((l) => new RegExp(`^\\s*name\\s*=\\s*${quote(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(l)));
    const at = block === undefined ? -1 : lines.findIndex((l, i) => i > block && i <= bodyEnd(block) && /^\s*draft\s*=/.test(l));
    if (at === -1) throw new Error(`${dataToml}: could not find composition "${name}"'s draft line to update`);
    const comment = /\s+#.*$/.exec(lines[at].replace(/"(?:[^"\\]|\\.)*"/, '""'))?.[0] ?? "";
    lines[at] = `${lines[at].slice(0, lines[at].search(/\S/))}draft = ${quote(shown)}${comment}`;
  } else {
    const after = comps.length ? bodyEnd(comps[comps.length - 1])
      : bodyEnd(headers(/^\s*\[{1,2}descript\.sequence\]{1,2}/).at(-1) ?? headers(/^\s*\[descript\]/)[0] ?? -1);
    if (after < 0) throw new Error(`${dataToml}: could not find the [descript] table to add composition "${name}" to`);
    lines.splice(after + 1, 0, "", "[[descript.composition]]", `name = ${quote(name)}`, `draft = ${quote(shown)}`);
  }

  const text = lines.join("\n");
  const tmp = `${dataToml}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  try {
    const after = loadEpisodePointers(tmp).compositions.find((c) => c.name === name);
    // the temp file sits beside data.toml, so relative paths resolve the same
    if (!after || after.draft !== draftAbs) throw new Error(`${dataToml}: the edit for composition "${name}" did not read back; file left as it was`);
    fs.renameSync(tmp, dataToml);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return have ? "updated" : "added";
}

/**
 * Write "this project was made from these files" into data.toml's `[descript]` table, as
 * `source_audio` on the line after `project_id`. Only when the table names this project and
 * has no `source_audio` yet ("unchanged" otherwise: a pointer someone set is never replaced).
 * Edited as text and re-read before it is saved, like `recordComposition`.
 */
export function recordSourceAudio(dataToml: string, projectId: string, files: string[]): Recorded {
  const ptr = loadEpisodePointers(dataToml);
  if (ptr.projectId !== projectId) return "other-project";
  if (ptr.sourceAudio.length > 0 || files.length === 0) return "unchanged";
  const abs = files.map((f) => path.resolve(f));
  const lines = fs.readFileSync(dataToml, "utf8").split("\n");
  const header = lines.findIndex((l) => /^\s*\[descript\]/.test(l));
  const at = lines.findIndex((l, i) => i > header && /^\s*project_id\s*=/.test(l));
  if (header === -1 || at === -1) throw new Error(`${dataToml}: could not find [descript]'s project_id line to add source_audio after`);
  lines.splice(at + 1, 0, "# the files this project was made from; build reads them where it would download", "source_audio = [", ...abs.map((f) => `  ${quote(f)},`), "]");
  const tmp = `${dataToml}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, lines.join("\n"));
  try {
    const after = loadEpisodePointers(tmp).sourceAudio;
    if (after.length !== abs.length || after.some((f, i) => f !== abs[i])) throw new Error(`${dataToml}: the source_audio edit did not read back; file left as it was`);
    fs.renameSync(tmp, dataToml);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return "added";
}
