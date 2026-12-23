/**
 * track-sync-check — try a scenario against the track-sync rule without a whole episode.
 *
 * Builds two synthetic track clocks from a compact spec, runs the REAL `syncSpans`, and
 * prints the relative-offset trace plus the verdict. Runs in milliseconds, no network,
 * no project.
 *
 *   npx tsx scripts/track-sync-check.ts --a 20:insert:2 --b 25:insert:2   # paired spread → clean
 *   npx tsx scripts/track-sync-check.ts --a 20:insert:2                   # unpaired insert → FLAGGED
 *   npx tsx scripts/track-sync-check.ts --a 40:cut:10                      # hard cut → FLAGGED
 *   npx tsx scripts/track-sync-check.ts --a 20:redact:1.5                  # redact → clean
 *
 * An event is `<seqTime>:<kind>:<len>`, repeatable, in seconds. The three kinds are the
 * three physically distinct things that happen to a track scene:
 *
 *   insert  a spacer of `len`, source CONTINUOUS across it (next tau resumes at the
 *           previous tau's source end). The track's seq→src offset drops by len.
 *           This is what an FST spread injects.
 *   redact  a spacer of `len`, source JUMPS by len (silence in place). The offset is
 *           unchanged — the spacer is already length-preserving.
 *   cut     a hard cut: `len` of source dropped with no timeline gap. Offset += len.
 *           (A negative len re-plays material.)
 *
 * Both spacer kinds render as a HOLE in the clock — the difference is only where the
 * source resumes, which is the whole reason a structural spacer predicate can't tell
 * them apart and this rule doesn't try.
 */

import { clockShift } from "../lib/coordinate-clock.js";
import { asSeq, asTrack } from "../lib/clock-types.js";
import { syncSpans } from "../lib/lint/rules/track-sync.js";
import type { TrackSeg } from "../lib/coordinate-clock.js";
import { formatTime } from "../lib/utils.js";

type Kind = "insert" | "redact" | "cut";
interface Event {
  at: number;
  kind: Kind;
  len: number;
}

/** Build a track clock: a run of audio segs interrupted by the given events. */
export function buildTrack(events: Event[], total: number): TrackSeg[] {
  const evs = [...events].sort((x, y) => x.at - y.at);
  const segs: TrackSeg[] = [];
  let seq = asSeq(0); // sequence position of the next seg
  let off = 0; // current seq→src offset (src − seq)
  for (const e of evs) {
    if (e.at > seq) segs.push({ outStart: seq, refId: "r", srcStart: asTrack(seq + off), srcEnd: asTrack(e.at + off), speed: 1 });
    if (e.kind === "cut") {
      seq = asSeq(e.at);
      off += e.len; // source skips ahead; no timeline gap
    } else {
      seq = asSeq(e.at + e.len); // the spacer occupies [at, at+len] as a hole
      if (e.kind === "insert") off -= e.len; // source continuous across the hole
      // redact: source jumped by len, which exactly cancels the hole — off unchanged
    }
  }
  if (total > seq) segs.push({ outStart: seq, refId: "r", srcStart: asTrack(seq + off), srcEnd: asTrack(total + off), speed: 1 });
  return segs;
}

function parseEvent(s: string): Event {
  const [at, kind, len] = s.split(":");
  if (kind !== "insert" && kind !== "redact" && kind !== "cut") {
    throw new Error(`bad kind "${kind}" in "${s}" — expected insert | redact | cut`);
  }
  const e: Event = { at: Number(at), kind, len: Number(len) };
  if (!Number.isFinite(e.at) || !Number.isFinite(e.len)) throw new Error(`bad event "${s}" — expected <seq>:<kind>:<len>`);
  return e;
}

function main() {
  const argv = process.argv.slice(2);
  const a: Event[] = [];
  const b: Event[] = [];
  let total = 600;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--a") a.push(parseEvent(argv[++i]));
    else if (argv[i] === "--b") b.push(parseEvent(argv[++i]));
    else if (argv[i] === "--total") total = Number(argv[++i]);
    else throw new Error(`unknown arg "${argv[i]}" — use --a/--b <seq>:<kind>:<len>, --total <s>`);
  }
  const A = buildTrack(a, total);
  const B = buildTrack(b, total);

  const fmt = (evs: Event[]) => (evs.length ? evs.map((e) => `${e.at}s ${e.kind} ${e.len}s`).join(", ") : "(no edits)");
  console.log(`track A: ${fmt(a)}`);
  console.log(`track B: ${fmt(b)}`);
  console.log(`total:   ${total}s\n`);

  // Relative-offset trace: one line per level change, so the shape is visible at a glance.
  console.log("REL(t) = srcA − srcB, one line per change (holes omitted — REL is unknown there):");
  const offOf = (segs: TrackSeg[], t: number) => {
    for (const s of segs) if (t >= s.outStart && t < s.outStart + (s.srcEnd - s.srcStart) / s.speed) return -clockShift(s.outStart, s.srcStart);
    return null;
  };
  let last: number | null = null;
  for (let t = 0; t <= total; t += 0.1) {
    const oa = offOf(A, t);
    const ob = offOf(B, t);
    if (oa == null || ob == null) continue;
    const rel = oa - ob;
    if (last != null && Math.abs(rel - last) < 1e-6) continue;
    console.log(`  ${formatTime(t).padStart(8)}  REL=${rel >= 0 ? "+" : ""}${rel.toFixed(3)}${Math.abs(rel) > 0.25 ? "   (out of sync)" : ""}`);
    last = rel;
  }

  const spans = syncSpans(A, B);
  console.log(`\nVERDICT: ${spans.length === 0 ? "CLEAN — nothing reported" : `${spans.length} span(s) reported`}`);
  for (const s of spans) {
    console.log(`  ${formatTime(s.s0)}–${formatTime(s.s1)} (${(s.s1 - s.s0).toFixed(1)}s) — relative offset up to ${Math.abs(s.maxRel).toFixed(2)}s`);
  }
}

// Only when run directly — `buildTrack` is imported by test/lint-track-sync.test.ts so the
// tests and this harness build their fixtures from exactly the same code.
if (require.main === module) main();
