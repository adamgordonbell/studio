/**
 * Rule: seq-transcript-drift (needs the sequence's transcript file)
 *
 * The pipeline's first invariant: a sequence's combined text and the project's transcript.md
 * say the same thing, turn for turn. The transcript is dumped from the sequence, cleaned, and
 * put back (docs/clean-into-descript.md); drafts are then cut from the transcript and built
 * against the sequence. If the two have drifted, a draft line can be "on tape" in the file and
 * not in the project, or the reverse.
 *
 * Reports every place the two differ, in either direction, comparing speaker and word. A
 * difference that is only spelling is not reported. Things that legitimately move the
 * sequence's text — a spread brings overlapped words back and reorders a turn, a redact drops
 * a word — show up here; the answer is to dump the sequence again and carry the change into
 * the transcript, so the file stays the reference.
 *
 * Its composition-side twin is comp-draft-missing. A sequence with no recorded transcript
 * (build/draft-registry.ts) is not checked.
 */

import { atSeq } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import { asSeq, type SeqT } from "../../clock-types.js";
import { sequenceLabel } from "../../doc-helpers.js";
import { diffWords } from "../../text/word-diff.js";
import { compareWords } from "./comp-draft-missing.js";

export interface SeqTranscriptDriftPayload {
  /** the sequence's combined ref */
  /** where in the sequence, on its own clock */
  seqStart: SeqT;
  /** what the transcript file has here that the sequence does not ("" = nothing) */
  transcriptWords: string;
  /** what the sequence has here that the transcript file does not ("" = nothing) */
  sequenceWords: string;
  wordCount: number;
}

const UNRELATED = 0.5;
const SHOW = 10; // words shown per side in the message
const bare = (tok: string) => tok.slice(tok.indexOf(":") + 1);
const squash = (toks: string[]) => toks.map(bare).join("").replace(/'/g, "");
const show = (toks: string[]) => (toks.length > SHOW ? `${toks.slice(0, SHOW).map(bare).join(" ")} … (${toks.length} words)` : toks.map(bare).join(" "));

export const seqTranscriptDriftRule = defineRule({
  name: "seq-transcript-drift",
  description:
    "A sequence's combined text and its transcript file differ — the two are meant to match turn for turn. One row per place, either direction; spelling-only differences are not reported. Needs the transcript recorded for the sequence (`descript lint --transcript`).",
  needs: ["project", "transcripts"],

  check({ project, transcripts }) {
    const issues: Issue<"seq-transcript-drift">[] = [];
    for (const seq of project.sequences) {
      const label = sequenceLabel(seq);
      const file = transcripts.forSequence(label);
      if (!file) continue;
      const subject = { is: "sequence", id: seq.mediaRef.id } as const;
      // one voice, nobody to compare: a bare transcript (lib/episode/sources.ts),
      // and a label left on some line of it, or on every line, says nothing
      const labelled = new Set(seq.formattedWords.map((w) => w.speaker?.speakerId ?? "")).size > 1;
      // the sequence's words as `speaker:word`, each with its time
      const have: string[] = [];
      const at: SeqT[] = [];
      for (const w of seq.formattedWords) {
        const id = w.speaker?.speakerId;
        const who = labelled && id ? (project.voiceMap.byId.get(id) ?? id).toLowerCase() : "";
        for (const t of compareWords(w.formatted)) {
          have.push(`${who}:${t}`);
          at.push(w.startTime);
        }
      }
      const want: string[] = [];
      for (const turn of file.turns) for (const t of compareWords(turn.text)) want.push(`${labelled ? (turn.speaker ?? "").toLowerCase() : ""}:${t}`);
      const hunks = diffWords(want, have, Math.ceil(Math.max(want.length, have.length) * UNRELATED));
      const end = at.length ? at[at.length - 1] : asSeq(0);
      if (!hunks) {
        issues.push({
          rule: "seq-transcript-drift",
          severity: "warn",
          message: `${file.path} and this sequence differ in more than half their words — is it this sequence's transcript?`,
          subject,
          fixable: false,
          data: { seqStart: asSeq(0), transcriptWords: "", sequenceWords: "", wordCount: 0 },
        });
        continue;
      }
      for (const h of hunks) {
        const inFile = want.slice(h.a0, h.a1);
        const inSeq = have.slice(h.b0, h.b1);
        if (inFile.length && inSeq.length && squash(inFile) === squash(inSeq) && inFile[0].split(":")[0] === inSeq[0].split(":")[0]) continue; // spelling only
        const seqStart = at[h.b0] ?? end;
        const who = (inSeq[0] ?? inFile[0]).split(":")[0];
        const whose = (toks: string[]) => [...new Set(toks.map((t) => t.split(":")[0] || "nobody named"))].join(" and ");
        const what =
          inFile.length && inSeq.length && squash(inFile) === squash(inSeq)
            ? `“${show(inSeq)}” is said by ${whose(inSeq)} in the sequence, and by ${whose(inFile)} in the transcript`
          : inFile.length && inSeq.length
            ? `the transcript has “${show(inFile)}” where the sequence has “${show(inSeq)}”`
            : inFile.length
              ? `the transcript has “${show(inFile)}” and the sequence does not`
              : `the sequence has “${show(inSeq)}” and the transcript does not`;
        issues.push({
          rule: "seq-transcript-drift",
          severity: "warn",
          at: atSeq(seqStart),
          message: `${who || "the unlabelled speaker"}: ${what}`,
          subject,
          which: [inFile, inSeq].map((ws) => ws.join(" ")).join(" → "),
          fixable: false,
          data: {
            seqStart,
            transcriptWords: inFile.map(bare).join(" "),
            sequenceWords: inSeq.map(bare).join(" "),
            wordCount: Math.max(inFile.length, inSeq.length),
          },
        });
      }
    }
    return issues;
  },
});
