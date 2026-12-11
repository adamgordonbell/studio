/**
 * Verbatim eval: a per-group breakdown of where each draft line lands, for poking at the
 * matcher (the pass/fail version is ../verbatim.test.ts).
 *
 *   npx tsx test/build-composition/verbatim/eval.ts [--fixture identical.json] [--one-speaker] [--llm] [-v]
 *
 * Runs the fixture's lines twice through the production cascade (draft order, priorEnd threaded
 * as build-composition's Stage 2b does): once bare, once with each line anchored at its true start
 * (what a take-picker writes as `{@t}`). Scores each line: right (on the picked take), wrong-take
 * (on another take of the same line), wrong (somewhere else), miss. -v lists the non-right lines.
 */
import fs from "node:fs";
import path from "node:path";
import { splitHyphenatedWords } from "../../../lib/build-composition";
import { locateOne, buildAlignmentBySpeaker, TODAY_CASCADE, type Step, type Strategy, type MatchContext } from "../../../lib/build/match-cascade";
import { splitHyphens } from "../../../lib/build/match-quote";
import { asAudioTime, type AlignmentWord, type SpeakerId } from "../../../lib/types";

interface RawWord { word: string; startTime: number; endTime: number; speakerId?: string }
interface Line { text: string; start: number; end: number; tag: string; takes: [number, number][] }

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const align = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "alignment-116.json"), "utf-8"));
const raw: RawWord[] = align.combined;
const lines: Line[] = JSON.parse(fs.readFileSync(path.join(__dirname, flag("--fixture") ? args[args.indexOf("--fixture") + 1] : "fixture.json"), "utf-8")).lines;
const speakerId = align.speakerMapping.matt.speakerId as SpeakerId;

const recording: AlignmentWord[] = raw.map((w) => ({
  word: w.word, startTime: asAudioTime(w.startTime), endTime: asAudioTime(w.endTime),
  speaker: w.speakerId ? { speakerId: w.speakerId as SpeakerId } : undefined,
}));
const words = splitHyphenatedWords(buildAlignmentBySpeaker([{ speakerId, alignment: recording }], { oneSpeaker: flag("--one-speaker") }).get(speakerId)!);
const alignmentBySpeaker = new Map([[speakerId, words]]);

const stub: Strategy = { name: "llm-stub", async match() { return { kind: "no-match", reason: "miss" }; } };
const cascade: readonly Step[] = flag("--llm") ? TODAY_CASCADE : [...TODAY_CASCADE.slice(0, -1), { ...TODAY_CASCADE.at(-1)!, strategy: stub }];

function score(line: Line, m: { startTime: number; endTime: number } | null): string {
  if (!m) return "miss";
  if (Math.abs(m.startTime - line.start) < 0.6 && Math.abs(m.endTime - line.end) < 0.6) return "right";
  const overlap = (s: number, e: number) => Math.max(0, Math.min(e, m.endTime) - Math.max(s, m.startTime));
  for (const [s, e] of line.takes) {
    const ts = raw[s].startTime, te = raw[e].endTime;
    if (ts !== line.start && overlap(ts, te) > 0.5 * (te - ts)) return "wrong-take";
  }
  return overlap(line.start, line.end) > 0 ? "partial" : "wrong";
}

const group = (tag: string) =>
  tag.startsWith("identical") ? (tag.startsWith("identical-1of") ? "identical-first" : "identical-later")
  : tag.includes("moved") ? "moved" : tag.split("+")[0];

async function run(name: string, anchored: boolean) {
  let priorEnd: number | undefined;
  const tally: Record<string, Record<string, number>> = {};
  const bad: string[] = [];
  for (const line of lines) {
    const query = {
      text: splitHyphens(line.text), speakerId,
      preferredTime: priorEnd === undefined ? undefined : asAudioTime(priorEnd),
      anchor: anchored ? asAudioTime(line.start) : undefined,
    };
    const ctx = { alignment: words, alignmentBySpeaker, priorEnd: query.preferredTime } as MatchContext;
    const r = await locateOne(query, ctx, cascade);
    const m = r.kind === "matched" ? r.match : null;
    const s = score(line, m);
    const g = (tally[group(line.tag)] ??= {});
    g[s] = (g[s] ?? 0) + 1;
    if (s !== "right") bad.push(`   ${s.padEnd(10)} ${line.tag.padEnd(18)} @${line.start.toFixed(0)}s → ${m ? m.startTime.toFixed(0) + "s" : "-"}  ${line.text.slice(0, 70)}`);
    if (m) priorEnd = m.endTime;
  }
  console.log(`\n== ${name}`);
  for (const [g, t] of Object.entries(tally)) {
    const n = Object.values(t).reduce((a, b) => a + b, 0);
    console.log(`  ${g.padEnd(15)} ${String(t.right ?? 0).padStart(3)}/${n} right   ` + Object.entries(t).filter(([k]) => k !== "right").map(([k, v]) => `${k} ${v}`).join(", "));
  }
  if (flag("-v")) console.log(bad.join("\n"));
}

// A rejection here is unhandled, so node still prints it and exits non-zero.
void (async () => {
  console.log(`${lines.length} lines; ${flag("--one-speaker") ? "one speaker" : "speaker-filtered"}; LLM tier ${flag("--llm") ? "ON" : "stubbed"}`);
  await run("bare", false);
  await run("anchored {@t}", true);
})();
