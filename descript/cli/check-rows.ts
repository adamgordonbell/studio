/**
 * check-rows.ts — what `descript check` says of each link, from what cli/check-episode.ts read.
 * Facts in, rows out; nothing here reads a file, the registry or the project.
 */
import { missingText, type Missing } from "../lib/lint/inputs.js";
import type { GateAction } from "../lib/episode/return-gate.js";
import type { ApartWhy } from "../lib/episode/plays.js";
import { inStep, outOfStep, type Pull } from "../lib/episode/comp-plays.js";
import { describeGuess } from "../lib/build/repeats.js";
import type { GuessedLine } from "../lib/episode/takes.js";
import { takeTimes } from "../lib/build/repeats.js";
import type { RepeatPin } from "../lib/episode/pin-repeats.js";
import { describeHeading } from "../lib/comp-roundtrip/headings.js";
import { byHand, onlyPins, wordsChanged, type Change, type Conflict, type Moved, type ThreeWay } from "../lib/episode/three-way.js";
import { adviceFrom } from "../lib/command-line.js";
import type { WayOut } from "../lib/mend.js";
import type { PairNamed } from "../lib/episode/pointers.js";
import { RECORDS } from "../lib/episode/step-record.js";
import { countWords } from "../lib/episode/step-words.js";

export type Verdict = "ok" | "fail" | "warn" | "skip";
export interface CheckRow {
  verdict: Verdict;
  link: string;
  detail: string;
  lines: string[];
  /** what puts it right, with the command: said again at the end of the report */
  fix?: string;
}

/** What a row names to run: lines to run as they are, of commands `check` may name (lib/command-table.ts). */
const say = adviceFrom("check");
const comp = (at: PairNamed) => ({ composition: at.comp });

const MARK: Record<Verdict, string> = { ok: "ok  ", fail: "FAIL", warn: "warn", skip: "skip" };
const clip = (s: string, n = 140) => (s.length <= n ? s : `${s.slice(0, n / 2)} […] ${s.slice(-n / 2)}`);
export const row = (verdict: Verdict, link: string, detail: string, lines: string[] = [], fix?: string): CheckRow => ({ verdict, link, detail, lines, ...(fix ? { fix } : {}) });

export const SEQUENCE_LINK = "sequence = transcript";
export const compositionLink = (name: string) => `composition = draft (${name})`;

const GATE_VERDICT: Record<GateAction, Verdict> = { proceed: "ok", notice: "warn", reset: "warn", stop: "fail", alarm: "fail" };

/** The return gate's verdict (its message: a headline, then detail lines) and whether it compared the text. */
export function gateRow(verdict: { action: GateAction; message: string }, compared: boolean): CheckRow {
  const [head, ...lines] = verdict.message.split("\n");
  const detail =
    verdict.action === "proceed" ? (compared ? "the stored sequence text is our roll-up" : "no app or server change to the tracks or sequence since our last commit (not compared; --full compares)")
    : verdict.action === "reset" ? `${head} The next command that applies changes does this first.`
    : head;
  return row(GATE_VERDICT[verdict.action], "return gate", detail, lines, /`descript /.test(head) ? head : undefined);
}

/** The tracks whose labels are not today's (`labelNotes`), of `tracks` in all. A note: nothing compared here reads them. */
export const labelsRow = (notes: string[], tracks: number, projectId: string): CheckRow =>
  notes.length
    ? row("warn", "labels current", `${notes.join(", ")}. A build makes them again; so does ${say("label", projectId)}`, [], `${say("label", projectId)} makes them again; so does a build`)
    : row("ok", "labels current", `${tracks} track(s)`);

/** Damage the project has that stops every save, or that a repair mends (lib/mend.ts). */
export const damageRow = (way: WayOut | null, projectId: string): CheckRow => {
  if (!way) return row("ok", "saves go through", "nothing in the project stops a save");
  const { stops, head, repairs, byHand } = way;
  const todo = [
    ...(repairs.length ? [`${say("lint", projectId, { flags: { fix: true, "save-gate": true } })} repairs ${byHand.length ? "what it can" : "it"} (${repairs.join(", ")})`] : []),
    ...(stops ? byHand.map((h) => `by hand: ${h}`) : []),
  ];
  return row(stops ? "fail" : "warn", "saves go through", head, byHand.map((h) => `  by hand: ${h}`), todo.join("; "));
};

/** `name`: the pair as shown. `notRun`: what the comparison lacked, when it could not run. `fix`: `fixSequence`. */
export const sequenceRow = (name: string, differences: string[], notRun: Missing[] | undefined, link: string, fix: string): CheckRow =>
  notRun ? row("skip", link, `${name}: not compared, ${missingText(notRun)}`)
  : differences.length ? row("fail", link, `${name}: ${differences.length} difference(s). ${fix}`, differences.map((d) => `  ${d}`), fix)
  : row("ok", link, name);

/** What puts a sequence and its transcript right. Nothing tells which of them was edited, so both ways are said. */
export const fixSequence = (at: { episode: string; projectId: string; transcript: string; sequence: string }): string =>
  `If words were corrected or moved in Descript, ${say("sync", at.episode)} takes them into the transcript and the drafts. If the transcript was edited, that would undo it: ${say("replace-sequence-transcript", at.projectId, { more: [at.transcript], flags: { sequence: at.sequence } })} puts it on the tracks`;
/** What to run for a composition whose draft cannot be judged yet: neither a pull nor an apply goes through. */
export const fixStale = (episode: string): string => `A transcript is not its sequence's text, and that comes first: ${say("sync", episode)}`;

export interface CompositionFacts {
  at: PairNamed;
  /** the draft's path as shown */
  draft: string;
  /** every composition the project has */
  inProject: string[];
  /** what the missing-words rule lacked, when it could not run */
  notRun?: Missing[];
  /** words the draft has that the composition does not play, one line each */
  missing: string[];
  /** the command that puts a difference right */
  fix: string;
  /** the comparison the other way, words only the composition has: the lines a pull would change;
   *  the draft is cut from another file (its path) than the sequence's transcript (its path);
   *  the transcript is not the sequence's text, so it cannot be judged; or not asked. */
  pull?: Pick<Pull, "changes" | "asText" | "bareIsText" | "unpinned" | "playsOnce" | "apart" | "headings"> & Partial<Pick<Pull, "places">> | { cutFrom: string; notFrom: string } | "transcript differs";
}

export function compositionRow(f: CompositionFacts): CheckRow {
  const link = compositionLink(f.at.comp);
  const name = `"${f.at.comp}" ↔ ${f.draft}`;
  if (!f.inProject.includes(f.at.comp)) return row("fail", link, `no composition "${f.at.comp}" in the project (it has: ${f.inProject.map((n) => JSON.stringify(n)).join(", ")})`);
  if (f.notRun) return row("skip", link, `${name}: not compared, ${missingText(f.notRun)}`);
  if (typeof f.pull === "object" && "cutFrom" in f.pull) {
    return row("skip", link, `${name}: the draft is cut from ${f.pull.cutFrom}, not the sequence's transcript (${f.pull.notFrom}), so extra words the composition plays cannot be checked. Point its \`transcript\` at the sequence's.`);
  }
  if (typeof f.pull === "object" && f.pull.changes.length) {
    // every differing line, both ways round: words only the draft has, and words only the composition plays
    const lines = f.pull.changes.flatMap((ch) => [`  line ${ch.line}`, `    draft: ${clip(ch.before)}`, ...ch.after.map((l) => `    plays: ${clip(l)}`)]);
    lines.push(...pullNotes(f.pull, f.at));
    const words = countWords(f.pull.places ?? []);
    return row("fail", link, `${name}: ${f.pull.changes.length} line(s) where the draft and the composition differ${words && `, ${words}`} (${say("pull", f.at.episode, { flags: comp(f.at), preview: true })} shows them). ${f.fix}`, lines, f.fix);
  }
  const headings = typeof f.pull === "object" ? f.pull.headings.length : 0;
  if (typeof f.pull === "object" && !inStep({ ...f.pull, headings: [] })) {
    return row("fail", link, `${name}: ${outOfStep(f.pull) - headings} line(s) the composition does not play as the draft has them${headings ? `, and ${headings} heading(s) that differ` : ""}`, pullNotes(f.pull, f.at));
  }
  if (f.missing.length) return row("fail", link, `${name}: ${f.missing.length} place(s) where the draft has words the composition does not play. ${f.fix}`, [...f.missing.map((m) => `  ${m}`), ...(typeof f.pull === "object" ? f.pull.headings.map((h) => `  ${describeHeading(h)}`) : [])], f.fix);
  if (typeof f.pull === "object" && headings) return row("fail", link, `${name}: ${headings} heading(s) differ. ${f.fix}`, pullNotes(f.pull, f.at), f.fix);
  if (f.pull === "transcript differs") return row("skip", link, `${name}: not checked until ${SEQUENCE_LINK} holds. ${f.fix}`);
  return row("ok", link, name, typeof f.pull === "object" ? pullNotes(f.pull, f.at) : []);
}

/** The command that puts a draft and its composition back in step, by which of them was edited. `unknown`: no
 *  record of the two in step, so the two ways round, unless the composition was not touched since its build. */
export function fixFor(moved: Moved, rebuildable: boolean, at: PairNamed): string {
  const pull = say("pull", at.episode, { flags: comp(at) }), apply = say("apply", at.episode, { flags: comp(at) });
  switch (moved) {
    case "draft": return `The draft was edited, and the composition was not: ${apply} puts it into the composition`;
    case "composition":
      return rebuildable
        ? `Neither was edited since the build: the build plays these lines otherwise than the draft has them, and ${pull} makes the draft follow it`
        : `The composition was edited, and the draft was not: ${pull} makes the draft follow it`;
    case "both": return `Both were edited, in different places: ${pull} takes the composition's edits into the draft, and then ${apply} puts the draft's in`;
    case "conflict": return `The same place was edited in both: ${pull} lists each, for you to say which stands`;
    case "neither": return `What differs is only which take a line means, and an apply would change nothing: ${pull} writes it`;
    case "unknown":
      return rebuildable
        ? `The composition has not been edited since it was built, so the draft was: ${say("build", at.projectId, { flags: { draft: at.draft, name: at.comp, replace: true } })} applies it, or ${apply} in place`
        : `If the draft was edited, ${apply} puts it into the composition in place. If the composition was edited, ${pull} makes the draft follow it`;
  }
}

/** The draft's lines said again with no `{@t}`, and no line around them that says which take (repeats.ts).
 *  A warning: a build makes its choice, or leaves the line as text. None of them, no row. */
export const repeatsRows = (draft: string, episode: string, repeats: readonly RepeatPin[]): CheckRow[] =>
  repeats.length
    ? [row("warn", "takes pinned", `${draft}: ${repeats.length} line(s) said again on the tape with no {@t}. ${say("pins", episode)} pins each to its last take`, repeats.map((r) => `  line ${r.line}: "${clip(r.text, 80)}" (said at ${takeTimes(r.takes)})`), `${say("pins", episode)} pins each line of ${draft} that is said again to its last take`)]
    : [];

/** What `check`, `pull` and `apply` say of a line whose place is a guess (repeats.ts). */
export const guessNotes = (guessed: readonly GuessedLine[]): string[] => guessed.map((g) => `  line ${g.line}: "${clip(g.text, 80)}" ${describeGuess(g)}`);
/** A warning, as the ones above: the composition plays the place, and a build does. */
export const guessRows = (draft: string, guessed: readonly GuessedLine[]): CheckRow[] =>
  guessed.length ? [row("warn", "places told", `${draft}: ${guessed.length} line(s) with no place near the lines around them`, guessNotes(guessed))] : [];

const SHOW = 12;
/** The first of a list, and how many more there are. */
const some = <T>(xs: readonly T[], line: (x: T) => string): string[] => [...xs.slice(0, SHOW).map(line), ...(xs.length > SHOW ? [`   … and ${xs.length - SHOW} more`] : [])];

/** A change since the draft and the composition were last in step, by its words: what it took out, what it
 *  put in. The line is the draft's. (`handCuts` in lib/episode/live-walk.ts reads these.) */
function changeLine(c: Change): string {
  const { gone, added } = wordsChanged(c), quote = (ws: string[]) => ws.map((w) => `"${clip(w, 110)}"`).join(", ");
  const what = [...(gone.length ? [`cut ${quote(gone)}`] : []), ...(added.length ? [`added ${quote(added)}`] : [])];
  return `   line ${c.line}: ${what.join("; ") || (onlyPins(c) ? "another place on the tape ({@t})" : "written otherwise")}`;
}
export const changeLines = (changes: readonly Change[]): string[] => some(changes, changeLine);

/** The lines both sides changed, with what each has. */
export const conflictLines = (both: readonly Conflict[]): string[] =>
  some(both, (c) => [`   line ${c.line}`, `     was:         ${c.before ? clip(c.before, 150) : "(nothing)"}`, `     draft:       ${c.mine ? clip(c.mine, 150) : "(cut)"}`, `     composition: ${c.theirs ? clip(c.theirs, 150) : "(cut)"}`].join("\n"));

/** Why `apply` will not go on: the composition has changes the draft has not taken in. */
export function editedByHand(s: Pick<ThreeWay, "mine" | "theirs" | "both">, names: { draft: string; at: PairNamed }): string[] {
  const cut = byHand(s), apply = adviceFrom("apply"), { at } = names;
  return [
    `\n"${at.comp}" plays what ${names.draft} does not say, by its build or an edit since, and applying the draft would undo that:`,
    ...(cut.length ? ["  in the composition:", ...changeLines(cut)] : []),
    ...(s.both.length ? ["  edited in the draft and in the composition:", ...conflictLines(s.both)] : []),
    ...(s.mine.length ? ["  edits of the draft, ready to go in after that:", ...changeLines(s.mine)] : []),
    `Nothing changed. ${apply("pull", at.episode, { flags: comp(at) })} takes the composition's edits into the draft and leaves the draft's own; then apply again.\nTo undo them instead, and have the composition play the draft as it is: ${apply("apply", at.episode, { flags: { ...comp(at), restore: true } })}`,
  ];
}

/** How there comes to be a record of the last time the two were in step. */
export const NO_RECORD = `There is no record of the two in step, so nothing tells which. One is kept in ${RECORDS}/ from the next time \`build\`, \`pull\`, \`apply --apply\` or \`check\` leaves or finds them in step.`;

const WHY: Record<ApartWhy, string> = {
  text: "text with no audio",
  struck: "struck, so not heard",
  recording: "plays a recording directly, not through its sequence",
  "no source": "plays no sequence data.toml names",
};

/** What a pull (or a check) found beside the lines whose words differ, a line each: the headings that
 *  differ, clips whose words are no transcript's, lines that are still text, takes no pin can name. Struck clips are a cut, and are not said again. */
export function pullNotes(p: Pick<Pull, "asText" | "bareIsText" | "unpinned" | "playsOnce" | "apart" | "headings">, at: PairNamed): string[] {
  const apart = p.apart.filter((a) => a.why !== "struck" && !a.lines.some((l) => p.asText.includes(l)));
  return [
    ...p.headings.map((h) => `  ${describeHeading(h)}`),
    ...apart.slice(0, SHOW).map((a) => `  clip ${WHY[a.why]}: "${clip(a.text, 100)}" ${a.lines.length ? `(line ${a.lines.join(", ")} of the draft says it)` : a.why === "text" ? "(no line of the draft waits for it)" : a.why === "recording" ? "(no line of the draft says it there, by its speaker and whole: `apply` refuses until one does or the clip is taken out)" : "(not in the draft)"}`),
    ...(apart.length > SHOW ? [`  … and ${apart.length - SHOW} more such clips. If they play a sequence of the episode, name it in data.toml ([[descript.sequence]])`] : []),
    ...(p.asText.length ? [`  line ${p.asText.join(", ")}: text in the composition, so not heard. ${say("apply", at.episode, { flags: comp(at) })} puts its recording in. If a build found no place for it, reword it to words its transcript says in a row, or take it out`] : []),
    ...(p.bareIsText ? ["  bare paragraphs of the draft are text only (no sequence in data.toml is unlabelled): one added, cut or moved is not noticed here, and not applied"] : []),
    ...p.unpinned.map((u) => (u.nowhere
      ? `  line ${u.line}: the composition plays "${clip(u.text, 80)}", but a build finds those words said together nowhere on the tape`
      : `  line ${u.line}: the composition plays another take of "${clip(u.text, 80)}" than the draft means, and no {@t} says which`)),
    ...p.playsOnce.map((u) => `  line ${u.line}: a line near it plays some of the audio of "${clip(u.text, 80)}" too. That is in step, but a build would play it once`),
  ];
}

/** The report as printed: each link with its first lines, the count, then each composition's stage; and at
 *  the end, for whoever reads only that, what to run for each link and the count again. */
export function formatCheck(rows: CheckRow[], stages: string[]): string[] {
  const out = [""];
  for (const r of rows) {
    out.push(`${MARK[r.verdict]}  ${r.link.padEnd(30)}  ${r.detail}`, ...r.lines.slice(0, SHOW).map((l) => `        ${l.trim()}`));
    if (r.lines.length > SHOW) out.push(`        … and ${r.lines.length - SHOW} more`);
  }
  const count = (v: Verdict) => rows.filter((r) => r.verdict === v).length;
  const [fails, skips] = [count("fail"), count("skip")];
  const skipped = skips ? `; ${skips} not checked` : "";
  out.push(`\n${fails ? `${fails} link(s) broken` : "Every link checked holds"}${skipped}.`, ...stages.map((s) => `state  ${s}`));
  const fixes = rows.flatMap((r) => (r.fix ? [`  ${r.link}: ${r.fix}`] : []));
  const broken = rows.filter((r) => r.verdict === "fail").map((r) => r.link).join(", ");
  if (fixes.length || stages.length) out.push(...(fixes.length ? ["\nTo do:", ...fixes] : []), `\n${fails ? `${fails} link(s) broken: ${broken}` : "Every link checked holds"}${skipped}.`);
  return out;
}

/** 1 when a link does not hold; 3 when none failed but one was not checked, which is not a link
 *  that holds: only --offline, which asks for the skips, may pass with them; else 0. */
export function checkExit(rows: CheckRow[], offline: boolean): 0 | 1 | 3 {
  if (rows.some((r) => r.verdict === "fail")) return 1;
  return rows.some((r) => r.verdict === "skip") && !offline ? 3 : 0;
}
