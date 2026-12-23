/**
 * The legal check (lib/episode/legal-cut.ts) and what `descript pull` does with its verdict. The
 * episode-format tool is stood in for: these run without uv.
 */
import { describe, it, expect } from "vitest";
import { legalCutFiles, narrationRun, pullDecision, runLegalCheck, type Spawn } from "../lib/episode/legal-cut.js";

const says = (status: number | null, stdout: string | null, stderr: string | null = "", error?: Error): Spawn => () => ({ status, stdout, stderr, ...(error ? { error } : {}) });
// what spawnSync returns when the program is not installed: no status, and null output
const noUv = says(null, null, null, new Error("spawnSync uv ENOENT"));
const LEGAL = "LEGAL — all 3 kept lines in draft.md are byte-derivable from transcript.md\n";
const MISPLACED = `${LEGAL}\nWARN — 1 piece(s) out of place (in the transcript, but not near the pieces around them or not under this speaker; the build cannot place them here):\n  line 3 'different' — nearest is far away\n`;
const REORDERED = "\nILLEGAL — 1 ' ... '-join piece(s) in draft.md out of recording order (a backward reorder packed into one line):\n  line 2 'and then'\n";

const names = { draft: "draft.md", transcript: "transcript.md" };
const verdict = (s: Spawn) => legalCutFiles("draft.md", "transcript.md", s);
const pull = (s: Spawn, force = false) => pullDecision(verdict(s), force, names);

describe("runLegalCheck", () => {
  it("says why when uv is not installed, instead of failing on its missing output", () => {
    expect(runLegalCheck("d", "t", noUv)).toEqual({ ran: false, why: "could not run uv (spawnSync uv ENOENT)" });
  });

  it("does not take a usage error or a crash for a verdict", () => {
    expect(runLegalCheck("d", "t", says(2, "", "no such file: d\n"))).toEqual({ ran: false, why: "no such file: d" });
    expect(runLegalCheck("d", "t", says(1, "", "Traceback: boom"))).toEqual({ ran: false, why: "Traceback: boom" });
    expect(runLegalCheck("d", "t", says(1, REORDERED))).toMatchObject({ ran: true, status: 1 });
  });
});

describe("legalCutFiles", () => {
  it("passes a clean cut, and not one with pieces out of place, though the tool exits 0 for both", () => {
    expect(verdict(says(0, LEGAL))).toMatchObject({ ok: true, ran: true, misplaced: [] });
    expect(verdict(says(0, MISPLACED))).toMatchObject({ ok: false, ran: true, misplaced: ["  line 3 'different' — nearest is far away"] });
  });

  it("gives the reason when the report opens with a blank line", () => {
    expect(verdict(says(1, REORDERED)).line).toMatch(/^ILLEGAL — 1 ' ... '-join/);
  });
});

describe("pullDecision: the gate sync uses", () => {
  it("writes a clean cut", () => {
    expect(pull(says(0, LEGAL))).toEqual({ write: true, exit: 0, message: "Written. LEGAL: draft.md is a clean cut of transcript.md" });
  });

  it("does not write a draft with pieces out of place, which sync would then refuse; names them", () => {
    const d = pull(says(0, MISPLACED));
    expect(d).toMatchObject({ write: false, exit: 1 });
    expect(d.message).toMatch(/1 piece\(s\) out of place[\s\S]*line 3 'different'/);
  });

  it("does not write when the check could not run, and says so", () => {
    const d = pull(noUv);
    expect(d).toMatchObject({ write: false, exit: 2 });
    expect(d.message).toMatch(/could not run uv/);
  });

  it("--force writes, and does not call the draft a clean cut", () => {
    for (const s of [says(0, MISPLACED), says(1, REORDERED), noUv]) {
      const d = pull(s, true);
      expect(d).toMatchObject({ write: true, exit: 1 });
      expect(d.message).not.toMatch(/is a clean cut/);
    }
  });
});

describe("narrationRun: a draft's bare paragraphs against the narration's words", () => {
  const tape = "He leans, wait. He leaned on her in their one-on-ones. Senior level things\n\nShe waits for him to lose interest, but he doesn't\n";
  const run = (draft: string) => narrationRun(draft, tape);

  it("punctuation and capitals are the writer's: the words in a row are what is asked", () => {
    expect(run("He leaned on her in their one-on-ones, senior level things.\n")).toMatchObject({ status: 0 });
  });
  it("a line may run across the transcript's paragraph break, and leave words out with ` ... `", () => {
    expect(run("Senior level things. She waits for him ... but he doesn't\n")).toMatchObject({ status: 0 });
  });
  it("a word the narration does not say there fails the line, by its number", () => {
    const r = run("> Sam: any tape\n\nHe leaned heavily on her in their one-on-ones\n");
    expect(r).toMatchObject({ status: 1 });
    expect(r.ran && r.stdout).toMatch(/^ILLEGAL — 1 narration line\(s\)[^\n]*\n  line 3 "He leaned heavily/);
  });
  it("labelled lines are not the narration's, and a line named as heard elsewhere is not asked", () => {
    expect(run("> Sam: words no narration has\n")).toMatchObject({ status: 0 });
    expect(narrationRun("Words from an AI voice\n", tape, new Set([1]))).toMatchObject({ status: 0 });
  });
});
