/**
 * mend.ts — what the save gate (lib/save-gate.ts) refuses, put right by the rules' own repairs.
 *
 *   in      an edit and what it made; or a project with damage from before
 *   out     the project mended, the edits that did it, and what was mended in a few words; or what
 *           is left for a person, with what to do about it
 *   owns    when a repair is taken: only where the gate then has nothing against the result that it had
 *           nothing against before. A repair that makes another problem is not used
 *   not     the repairs (lib/lint/repairs.ts), and when to offer them: nothing here runs on its own
 */
import { commandLine } from "./command-line.js";
import { runRule, saveGateNoNewRules, saveGateRules, type GateRule, type Issue, type Rule } from "./lint/index.js";
import { repairEdits } from "./lint/repairs.js";
import { notBefore } from "./no-new.js";
import { problemOf, refusedOf, saveProblems, type SaveProblem } from "./save-gate.js";
import { applyEdits } from "./store/apply-edits.js";
import type { Edit } from "./store/types.js";
import type { DescriptDocument, ResolvedProject } from "./types.js";

const RULES: readonly Rule<GateRule>[] = [...saveGateRules, ...saveGateNoNewRules];

/** Worked out once for a document that nobody changes any more: the editor's are that. */
function perDocument<T>(work: (doc: DescriptDocument) => T): (doc: DescriptDocument) => T {
  const kept = new WeakMap<DescriptDocument, T>();
  return (doc) => {
    const had = kept.get(doc);
    if (had !== undefined) return had;
    const made = work(doc);
    kept.set(doc, made);
    return made;
  };
}
const findings = perDocument((doc) => RULES.flatMap((r) => runRule(r, doc)).filter((i) => problemOf(i).policy !== "report"));
const problems = perDocument(saveProblems);

const s = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const DONE: Readonly<Record<GateRule, (n: number) => string>> = {
  "tau-text-drift": (n) => s(n, "clip's text set to its words", "clips' texts set to their words"),
  "doc-duplicate-id": (n) => s(n, "id that two things had given to one of them", "ids that two things had given to one of them"),
  "comp-components-unordered": (n) => s(n, "list of cards or headings put in order", "lists of cards or headings put in order"),
  "comp-video-card-no-source": (n) => s(n, "video card given its picture", "video cards given their pictures"),
  "seq-alignment-source-schema": (n) => s(n, "sequence's words tied to their clips again", "sequences' words tied to their clips again"),
};

export interface Mended {
  project: ResolvedProject;
  /** the repairs, in the order they were made */
  edits: Edit[];
  /** what was mended, a phrase for each rule */
  mended: string[];
}

/** One rule's repair of these findings, on the project as it is; null when it has none for them. */
function repaired(rule: Rule<GateRule>, project: ResolvedProject, issues: readonly Issue<GateRule>[]): Mended | null {
  const mine = issues.filter((i) => i.rule === rule.name && i.fixable);
  const edits = repairEdits(rule, project, mine);
  if (edits.length === 0) return null;
  return { project: applyEdits(project, edits, { share: true }), edits, mended: [DONE[rule.name](mine.length)] };
}
const and = (a: Mended, b: Mended): Mended => ({ project: b.project, edits: [...a.edits, ...b.edits], mended: [...a.mended, ...b.mended] });

/** What the gate's rules find in `now` and not in `was`. */
const madeBy = (was: DescriptDocument, now: DescriptDocument): Issue<GateRule>[] => notBefore(findings(now), findings(was), problemOf);

/** An edit made damage that its rules can mend: the edit with the mend. Null when it made none, or when the
 *  mend would not make it one the gate lets by; then it is the gate's to refuse. `opened`: the project as
 *  the gate holds a save to it. */
export function mendEdit(was: ResolvedProject, now: ResolvedProject, opened: DescriptDocument): Mended | null {
  const made = madeBy(was.doc, now.doc);
  if (!made.some((i) => i.fixable)) return null;
  let out: Mended = { project: now, edits: [], mended: [] };
  for (const rule of RULES) out = ((m) => (m ? and(out, m) : out))(repaired(rule, out.project, made));
  const { doc } = out.project;
  return out.edits.length > 0 && madeBy(was.doc, doc).length === 0 && refusedOf(saveProblems(doc), problems(opened)).length === 0 ? out : null;
}

/** The damage a project has: what stops every save, and what the app may trip over though saves go on. */
export interface Damage {
  stops: SaveProblem[];
  other: SaveProblem[];
}
export const damageOf = perDocument((doc): Damage => {
  const all = findings(doc).map(problemOf);
  return { stops: all.filter((p) => p.policy === "always"), other: all.filter((p) => p.policy === "new") };
});

/** Every repair the project's own damage has, each kept only when it makes nothing else wrong. Null: there is none. */
export function repairProject(project: ResolvedProject): (Mended & { left: SaveProblem[] }) | null {
  let out: Mended = { project, edits: [], mended: [] };
  let had = problems(project.doc);
  for (const rule of RULES) {
    const next = repaired(rule, out.project, findings(out.project.doc));
    if (!next) continue;
    const now = saveProblems(next.project.doc);
    if (refusedOf(now, had, { oldFindingsOk: true }).length > 0) continue;
    [out, had] = [and(out, next), now];
  }
  if (out.edits.length === 0) return null;
  const { stops, other } = damageOf(out.project.doc);
  return { ...out, left: [...stops, ...other] };
}
/** The same, worked out once for a document: what a Repair would do, for a notice that says it beforehand. */
export const repairPlan = ((kept: WeakMap<DescriptDocument, ReturnType<typeof repairProject>>) => (project: ResolvedProject) => {
  if (!kept.has(project.doc)) kept.set(project.doc, repairProject(project));
  return kept.get(project.doc) ?? null;
})(new WeakMap());

/** The command that repairs a project's damage. */
export const repairCommand = (projectId: string): string => commandLine("lint", projectId, { flags: { fix: true, gate: true } });

/** What a person does about a problem that no repair clears. */
export function byHand({ by, subject, id }: SaveProblem, doc: DescriptDocument, projectId: string): string {
  switch (by) {
    case "doc-duplicate-id": {
      const clip = [...doc.compositions, ...(doc.sequenceScenes ?? []), ...doc.transcripts, ...(doc.pinScenes ?? [])].some((sc) => sc.timeline.superTau.taus.some((t) => t.id === id));
      return clip
        ? `two clips have the id ${id}: close the project in the editor and run \`npx tsx cli/fix-dup-tau-ids.ts ${projectId}\``
        : `two scenes or recordings have the id ${id}: go back to a version from before that, in Descript's version history`;
    }
    case "comp-video-card-no-source": return `no track of the project has a picture for the card: give one its video with ${commandLine("set-video", projectId)}, or go back to a version that has it`;
    case "tau-text-drift": return `the clip says words its recording does not have there: correct them in Descript${subject?.is === "clip" && subject.of.is === "composition" ? ", or cut the clip and put it back" : ""}`;
    case "comp-components-unordered":
    case "seq-alignment-source-schema":
    case "structure":
    case "app": return "go back to a version from before it, in Descript's version history";
  }
}
