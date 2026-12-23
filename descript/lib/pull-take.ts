/**
 * The text edits `studio pull` makes to a new-layout project (cli/pull-take.ts does the Descript part).
 * Kept apart so they can be tested without Descript.
 */
import { setVideoEdits } from "./script-video-edits.js";
import { mustGet } from "./maps.js";

/**
 * The project.yaml for a pulled take: the fresh descript: block, then whatever else the old file had (its take:
 * record, comments), or a new take: naming the recording when it had none.
 */
export function projectYamlFor(existing: string | null, descriptBlock: string, source: string): string {
  const rest: string[] = [];
  let inDescript = false;
  for (const line of (existing ?? "").split("\n")) {
    // a comment at the left margin belongs to the block under it
    if (/^\S/.test(line)) inDescript = line.startsWith("descript:");
    if (!inDescript) rest.push(line);
  }
  let tail = rest.join("\n").trim();
  if (!/^take:/m.test(tail))
    tail =
      (tail ? tail + "\n\n" : "") +
      "# What was done to this recording (studio status reads it; studio audio writes audio:).\n" +
      `take:\n  source: ${source}`;
  return descriptBlock.trimEnd() + "\n\n" + tail + "\n";
}

/**
 * studio.yaml with a `recordings:` line for each pulled recording: its kind, `camera` for the take's recording (the
 * first track) and `screen` for the others (Studio's src/project.ts recordingKinds reads it: a camera is graded at
 * render, a screen never). A recording already listed keeps the kind written there, so a hand correction (a second
 * camera) survives the next pull. The block is added at the end when there is none.
 */
export function studioYamlWithRecordings(
  yaml: string,
  recordings: { name: string; kind: "camera" | "screen" }[],
): string {
  const lines = yaml.replace(/\n*$/, "").split("\n");
  let start = lines.findIndex((l) => /^recordings:\s*(#.*)?$/.test(l));
  if (start < 0) {
    lines.push(
      "",
      "# What each recording is: a camera is graded at render (white balance and levels), a screen never.",
      "recordings:",
    );
    start = lines.length - 1;
  }
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || /^\s/.test(lines[end]))) end++;
  while (end > start + 1 && !lines[end - 1].trim()) end--; // blank lines before the next key stay outside
  const listed = new Set(
    lines
      .slice(start + 1, end)
      .map((l) => /^\s+["']?([^"':#]+?)["']?:/.exec(l)?.[1])
      .filter(Boolean),
  );
  const add = recordings.filter((r) => !listed.has(r.name)).map((r) => `  ${r.name}: ${r.kind}`);
  return [...lines.slice(0, end), ...add, ...lines.slice(end)].join("\n") + "\n";
}

/**
 * The script with a VIDEO line for the pulled recording: an existing line of that name gets `edits=` (and is
 * otherwise kept), else the line is added after the VIDEO lines there are (above everything when there are none); a project with no script yet gets one.
 */
export function scriptWithVideo(script: string | null, name: string, src: string, edits: string): string {
  const videoLine = `VIDEO ${name} ${src} edits=${edits}`;
  if (script === null) return `${videoLine}\n\n`;
  const set = setVideoEdits(script, [{ name, edits }]);
  if (set.updated.length) return set.script;
  // after the VIDEO lines already there (the first is the script's main picture: a pull does not change which)
  const lines = script.split("\n");
  const last = lines.map((l) => l.startsWith("VIDEO ")).lastIndexOf(true);
  if (last >= 0) return [...lines.slice(0, last + 1), videoLine, ...lines.slice(last + 1)].join("\n");
  return `${videoLine}\n${script.startsWith("\n") ? "" : "\n"}${script}`;
}

/** What the words after the composition ask for: `"<track>[:name]"…` and `--alias <video>=<name>`. */
export function parsePullArgs(args: string[]): {
  tracks: { track: string; name: string }[];
  aliases: { name: string; of: string }[];
} {
  const tracks: { track: string; name: string }[] = [];
  const aliases: { name: string; of: string }[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--alias") {
      const [name, of] = (args[++i] ?? "").split("=");
      if (!name || !of) throw new Error(`--alias takes <video>=<name>, got "${args[i] ?? ""}"`);
      aliases.push({ name, of });
      continue;
    }
    const sep = args[i].lastIndexOf(":");
    const name = sep > 0 ? args[i].slice(sep + 1) : tracks.length ? "" : "head";
    if (!name)
      throw new Error(`"${args[i]}" needs a name ("${args[i]}:screen"): only the first track is head by default`);
    tracks.push({ track: sep > 0 ? args[i].slice(0, sep) : args[i], name });
  }
  for (const a of aliases)
    if (!tracks.some((t) => t.name === a.of))
      throw new Error(`--alias ${a.name}=${a.of}: no pulled track is named ${a.of}`);
  const names = tracks.map((t) => t.name);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Error(`two tracks are named ${twice}`);
  return { tracks, aliases };
}

/**
 * scriptWithVideo for every pulled track (new lines in the order given), then each alias: an existing VIDEO line
 * of the alias's name takes the cut of the track it is built from. An alias with no line is reported, not added:
 * what file it plays is the script's to say.
 */
export function scriptWithVideos(
  script: string | null,
  videos: { name: string; src: string; edits: string }[],
  aliases: { name: string; of: string }[] = [],
): { script: string; aliased: string[]; missing: string[] } {
  let out = script;
  for (const v of videos) out = scriptWithVideo(out, v.name, v.src, v.edits);
  const cuts = new Map(videos.map((v) => [v.name, v.edits]));
  const set = setVideoEdits(
    out ?? "",
    aliases.map((a) => ({ name: a.name, edits: mustGet(cuts, a.of, "pulled cut") })),
  );
  return { script: set.script, aliased: set.updated, missing: set.missing };
}

/** A word as Descript times it (seconds, in the recording's own time). */
export interface TimedWord {
  formatted: string;
  startTime: number;
  endTime: number;
}

/**
 * Descript's words for a recording as Studio's word timings (the `data` of <name>.words.json, the same shape a
 * Whisper pass writes): milliseconds, each word after the first led by a space.
 */
export function wordTimings(
  words: TimedWord[],
): { text: string; startMs: number; endMs: number; timestampMs: number; confidence: number }[] {
  return words
    .filter((w) => w.formatted.trim())
    .map((w, i) => {
      const startMs = Math.round(w.startTime * 1000);
      return {
        text: (i ? " " : "") + w.formatted.trim(),
        startMs,
        endMs: Math.round(w.endTime * 1000),
        timestampMs: startMs,
        confidence: 1,
      };
    });
}

/**
 * What studio pull does with <name>.words.json, given the file there now (its text, or null) and Descript's word
 * timings for the recording: the keep ranges are cut on Descript's words, so the words compile and reconcile map
 * through them have to be Descript's too. Another transcription of the same recording (a Whisper pass, an older
 * Descript transcript, another take's words file copied in) puts a word that starts a keep a few ms before it, and
 * the keep drops it. So the file is kept only when it already holds these words for this recording.
 */
export function wordsFileAction(
  existing: string | null,
  hash: string,
  data: ReturnType<typeof wordTimings>,
): "write" | "keep" | "replace" {
  if (existing === null) return "write";
  let have: { hash?: string; data?: unknown };
  try {
    have = JSON.parse(existing) as { hash?: string; data?: unknown };
  } catch {
    return "replace";
  }
  return have.hash === hash && JSON.stringify(have.data) === JSON.stringify(data) ? "keep" : "replace";
}

/**
 * The cut's text (the kept clips' text as Descript shows it, punctuation and all) as script lines: one sentence
 * each. Descript's own line breaks end a sentence too.
 */
export function draftLines(text: string): string[] {
  return text
    .split("\n")
    .flatMap((para) => para.split(/(?<=[.?!]["')\]]*)\s+/))
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => /[\p{L}\p{N}]/u.test(l)); // a "." Descript leaves on its own is not a sentence
}

/**
 * The script with the cut's words under it, when it has none of its own yet (only VIDEO/KIT/OUTPUT lines,
 * comments and blanks). A script someone has written into is returned as it is.
 */
export function scriptWithWords(script: string, lines: string[]): { script: string; drafted: boolean } {
  const written = script
    .split("\n")
    .some((l) => l.trim() && !/^(VIDEO|KIT|OUTPUT|FRAME)\b/.test(l) && !l.startsWith("//") && !l.startsWith(">"));
  if (written || !lines.length) return { script, drafted: false };
  return { script: withoutScaffold(script).trimEnd() + "\n\n" + lines.join("\n\n") + "\n", drafted: true };
}

/**
 * The script without `studio new`'s "nothing recorded yet" comment and its numbered steps, which a pull has now
 * done (src/commands/new.ts writes them: from "// <name>: nothing recorded yet." to "// The words spoken go below").
 */
export function withoutScaffold(script: string): string {
  const lines = script.split("\n");
  const from = lines.findIndex((l) => /^\/\/ .*: nothing recorded yet\.$/.test(l));
  if (from < 0) return script;
  const to = lines.findIndex((l, i) => i > from && l.startsWith("// The words spoken go below"));
  if (to < 0) return script;
  return [...lines.slice(0, from), ...lines.slice(to + 1)].join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * A new script's header from the project's other script (`from`, its name and text): its FRAME, KIT and OUTPUT
 * lines and the directives above its first words, after the new script's VIDEO lines. The other script's own
 * pictures stay its own: its other VIDEO lines (a deck), and its `active` and `slide` lines, which name them, are
 * left out, so the new script compiles before it has a deck. A script that has more than VIDEO lines is returned
 * as it is.
 */
export function scriptWithHeader(
  script: string,
  from: { name: string; text: string },
): { script: string; copied: string[] } {
  if (script.split("\n").some((l) => l.trim() && !l.startsWith("VIDEO "))) return { script, copied: [] };
  const src = from.text.split("\n");
  const heads = src.filter((l) => /^(FRAME|KIT|OUTPUT)\s/.test(l));
  const directives: string[] = [];
  for (const l of src) {
    if (!l.trim() || /^(VIDEO|FRAME|KIT|OUTPUT)\s/.test(l) || l.startsWith("//")) continue;
    if (!l.startsWith(">")) break; // the first words: directives after them are cues
    if (/^>\s*(active|slide)\b/.test(l)) continue;
    directives.push(l);
  }
  const copied = [...heads, ...directives];
  if (!copied.length) return { script, copied };
  const note = `// The header is ${from.name}.md's, without its deck, active and slide lines: those name its own pictures.`;
  const videos = script.trimEnd();
  return {
    script: [videos, ...heads, "", note, "", ...directives].join("\n").replace(/\n{3,}/g, "\n\n") + "\n",
    copied,
  };
}
