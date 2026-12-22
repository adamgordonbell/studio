/**
 * clean-into-descript.ts — the head of the pipeline in docs/clean-into-descript.md.
 *
 * Two pure functions that turn a cleaned combined MARKDOWN back into timed per-track STT:
 *
 *   T2  liftCleanToSTT     combined′.md  +  combined-STT  →  combined′-STT
 *   T3  distributeToTracks combined′-STT +  the tracks    →  per-track STT (track A′/B′)
 *
 * Then the caller applies one `setTrackWords` (T4) per changed track + a trailing
 * `rebuildSequenceAlignment` (T5) and verifies `combined″ == combined′` (T6).
 *
 * The lift recovers each cleaned word's TIME by diffing against the timed combined words:
 * a 1:1 correction inherits the matched word's span, a merge (N→1) unions the spans, a split
 * (1→N) subdivides one span, and an EQUAL-length anchor-less run (N:N) zips into N positional
 * corrections — all from plain text alone, no timing needed. The two residual cases: a deletion
 * (N:0) is a legal cut recorded in `deletions` (the gate accepts/rejects by COUNT — a few in-scope
 * edits vs. a discourse-repair flood); an UNEQUAL anchor-less rewrite (N:M) can't be aligned from
 * text, so it falls back to TIMING — distributed across the source span and flagged `redistribute`
 * so a caller can see when text wasn't enough. Only a bare insertion (0:N, no audio) is
 * `unsupported`. Distribute routes each lifted word to its origin track by provenance
 * (speaker→track) and re-inserts DOMINATED words (on a track but never in combined) untouched,
 * preserving the one-way dedup.
 */
import type { FormattedWord, ResolvedSequence, ResolvedTrack, Tau } from "./types.js";
import { asTrackWords, rawStandIns, type SeqWord, type TrackWord } from "./text-layer.js";
import { normalizeWord } from "./text/formatted-word.js";
import { myersDiff, bareFromFormatted, type DiffOp } from "./text/transcript-diff.js";
import { formattedWordsForTrack, seqTimeToSourceTime } from "./resolve-formatted-words.js";
import { outEnd, resolve } from "./coordinate-clock.js";
import { wordSliceIndex, wordsInSpan } from "./word-slice.js";
import { markdownToScript } from "./script.js";
import type { TrackRefId } from "./id-types.js";

const EPS = 1e-6;

/** A token from cleaned markdown: display form + normalized key + trailing whitespace. */
interface CleanTok {
  formatted: string;
  norm: string;
  trailing: string; // carries the "\n" paragraph break
}

/**
 * Tokenize cleaned markdown, PRESERVING trailing whitespace (so paragraph `\n` survives).
 * Standalone-punctuation tokens (normalize to empty, e.g. "..." / "+") fold into the
 * previous word's trailing rather than becoming their own word — mirrors pairTextWithAlignment.
 */
export function tokenizeWithTrailing(text: string): CleanTok[] {
  const out: CleanTok[] = [];
  const re = /(\S+)(\s*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const token = m[1];
    const ws = m[2] ?? "";
    const norm = normalizeWord(token);
    if (!norm) {
      if (out.length) out[out.length - 1].trailing += token + ws;
      continue;
    }
    out.push({ formatted: token, norm, trailing: ws });
  }
  return out;
}

/** A cleaned word with its recovered time + the original combined word(s) it derives from.
 *  `W` is the layer of the words the lift ran on — SeqWord in the pipeline (the lift is
 *  layer-free; the words keep the layer they came in with). */
export interface LiftedWord<W extends FormattedWord = FormattedWord> {
  word: W; // cleaned word, time recovered (still in SEQUENCE time)
  sources: W[]; // original combined word(s) — the provenance T3 routes by
  // equal/correction/merge/split are text-aligned; `redistribute` is the timing fallback (N:M).
  kind: "equal" | "correction" | "merge" | "split" | "redistribute";
  /** The re-spread run this word's time came from (repairDegenerateTimings), if one moved it. */
  respread?: TimingRepair;
}

export interface LiftResult<W extends FormattedWord = FormattedWord> {
  lifted: LiftedWord<W>[];
  words: W[]; // = lifted.map(l => l.word) — the combined′-STT
  deletions: { sources: W[] }[]; // N:0 legal cuts — the gate rejects on COUNT, not here
  unsupported: { before: string[]; after: string[]; reason: string }[]; // 0:N inserts (no audio)
  // Per-cell DEGRADATIONS (speaker mode): a change we can't safely route (a word moved across
  // speakers — reassignment, or a source word mis-tagged near crosstalk) is skipped rather than
  // mis-routed. The ORIGINAL word is kept in `words`, so output == input there → zero new drift.
  // The caller surfaces these as a review list; the human hand-fixes or defers to the compose stage.
  // An edit with a word no clip would play is one too (keepUnplayableEdits).
  skipped: { sources: W[]; after: string[]; reason: string }[];
  /** Degenerate packed runs re-spread by `repairDegenerateTimings` (per speaker stream). */
  timingRepairs?: TimingRepair[];
}

/** Strip leading/trailing SENTENCE punctuation (.,!?;:…"'()[]{}) — but NOT symbol punctuation
 *  that's part of the word like `++` / `#`. Lets us tell a pure case/punctuation respell
 *  (`store` → `Store,`) apart from one that added meaningful chars (`c` → `C++`). */
function coreForm(s: string): string {
  return s.replace(/^[.,!?;:…"'()[\]{}]+|[.,!?;:…"'()[\]{}]+$/g, "").toLowerCase();
}

/** An `equal` cell is normally a true no-op (only case/punct changed). But a bare-collision can
 *  make Myers anchor a MERGE head as equal: `bare("C++") === bare("C")`, so `c plus plus → C++`
 *  becomes equal[c↔C++] + a `plus plus` deletion. Detect that head — the cleaned display added
 *  meaningful (non-sentence) chars beyond its source — so the trailing deletion can fold into a
 *  merge instead of wrongly cutting that audio. */
function isBareCollisionMergeHead(cell: LiftedWord): boolean {
  return cell.kind === "equal" && cell.sources.length === 1 && coreForm(cell.word.formatted) !== coreForm(cell.sources[0].formatted);
}

/** Re-spell a word from a cleaned token. For an `equal` cell keep the STT bare (only
 *  punctuation/caps/paragraph changed); otherwise derive a fresh bare from the new spelling. */
function respell<W extends FormattedWord>(src: W, tok: CleanTok, keepBare: boolean): W {
  return {
    ...src,
    formatted: tok.formatted,
    trailing: tok.trailing,
    bare: keepBare ? src.bare : bareFromFormatted(tok.formatted),
  };
}

/** Merge N combined words into one cleaned word spanning their union. */
function mergeWords<W extends FormattedWord>(before: W[], tok: CleanTok): W {
  const first = before[0];
  const last = before[before.length - 1];
  return {
    ...first,
    bare: bareFromFormatted(tok.formatted),
    formatted: tok.formatted,
    trailing: tok.trailing,
    startTime: first.startTime,
    endTime: last.endTime,
  };
}

/** Split one combined word into N cleaned words, subdividing its span proportional to
 *  display length (naive — the tiler refines later; break #5). */
function splitWord<W extends FormattedWord>(src: W, toks: CleanTok[]): W[] {
  const span = src.endTime - src.startTime;
  const lens = toks.map((t) => Math.max(1, t.formatted.length));
  const total = lens.reduce((s, x) => s + x, 0);
  let t = src.startTime;
  return toks.map((tok, i) => {
    const start = t;
    const end = i === toks.length - 1 ? src.endTime : t + span * (lens[i] / total);
    t = end;
    return {
      ...src,
      bare: bareFromFormatted(tok.formatted),
      formatted: tok.formatted,
      trailing: tok.trailing,
      startTime: start,
      endTime: end,
    };
  });
}

/** Distribute an UNEQUAL anchor-less run (N sources → M cleaned, N≠M) across the sources' union
 *  span, subdividing by display length. Plain text can't align these 1:1 (no shared token AND
 *  unequal counts), so this is the one place the lift leans on TIMING. Flagged `redistribute`. */
function redistribute<W extends FormattedWord>(before: W[], toks: CleanTok[]): W[] {
  const start0 = before[0].startTime;
  const end0 = before[before.length - 1].endTime;
  const span = end0 - start0;
  const lens = toks.map((t) => Math.max(1, t.formatted.length));
  const total = lens.reduce((s, x) => s + x, 0);
  let t = start0;
  return toks.map((tok, i) => {
    const start = t;
    const end = i === toks.length - 1 ? end0 : t + span * (lens[i] / total);
    t = end;
    return {
      ...before[0],
      bare: bareFromFormatted(tok.formatted),
      formatted: tok.formatted,
      trailing: tok.trailing,
      startTime: start,
      endTime: end,
    };
  });
}

// ─── repairDegenerateTimings — the anti-packing pass ─────────────────────────

/** A word shorter than this is timing-suspect; a RUN of them is fabricated (real speech
 *  averages 2–4 words/sec — even clipped function words rarely dip under 60ms). */
export const DEGENERATE_WORD_SECONDS = 0.06;
/** Two adjacent clipped words happen in real speech; three or more packed together don't. */
export const DEGENERATE_RUN_MIN_WORDS = 3;
const NEIGHBOR_MARGIN = 0.02;
/** Cap on the re-spread: slow speech runs ~1.2 words/sec. A huge neighbor window (the speaker
 *  silent for a minute around the run) must NOT stretch 3 words across it — the words were
 *  spoken near their packed location, so the spread stays centered there. */
export const MAX_SPREAD_SECONDS_PER_WORD = 0.8;

export interface TimingRepair {
  index: number; // start index of the run in the word list
  count: number;
  text: string;
  before: [number, number]; // packed span
  after: [number, number]; // re-spread span
}

/** Time already claimed by ANOTHER speaker's words (same clock as the word list). */
export interface OccupiedInterval {
  start: number;
  end: number;
}

/**
 * Re-time DEGENERATE RUNS — ≥3 consecutive words each spanning <60ms, the signature of a
 * split/redistribute cell that confined M cleaned words to a tiny matched-source span (or of an
 * upstream STT packing). The words were really SPOKEN across the window between their well-timed
 * neighbors (crosstalk-slurred or gate-muted audio — the time still passed), so spread them across
 * that window proportional to display length instead of leaving 10-words-in-0.2s fictions that
 * poison every downstream gap computation. Words outside a run are untouched; a run whose
 * neighbor window is no roomier than its packed span is left alone.
 *
 * `occupied` — the OTHER speaker's word intervals (same clock). The combined-sequence model
 * holds ONE speaker per time slice (the roll-up's pick, lib/text/app-rollup.ts): spreading a
 * run onto the other speaker's words EVICTS those words from the combined alignment (observed: the
 * re-spread "and that's the time…" run swallowed the other speaker's whole question). So the
 * window never crosses an occupied interval, and a run whose packed span itself sits on
 * occupied time — a true-crosstalk packing, Descript's own representation of overlap — is
 * left exactly as it is.
 */
// Layer-free: runs on sequence words (the lift) and on track words (repair-timings), and gives
// back words of the layer it was handed.
export function repairDegenerateTimings<W extends FormattedWord>(
  words: W[],
  occupied: OccupiedInterval[] = [],
): { words: W[]; repairs: TimingRepair[] } {
  const out = [...words];
  const repairs: TimingRepair[] = [];
  const isDegenerate = (w: FormattedWord) => w.endTime - w.startTime < DEGENERATE_WORD_SECONDS;
  const occ = [...occupied].sort((a, b) => a.start - b.start);
  const overlapsOccupied = (s: number, e: number) => occ.some((o) => o.end > s + EPS && o.start < e - EPS);
  /** Latest occupied end inside [from, to) — the wall winStart can't cross. */
  const occupiedWallLeft = (from: number, to: number) => {
    let wall = from;
    for (const o of occ) if (o.start < to - EPS && o.end > wall) wall = Math.min(o.end, to);
    return wall;
  };
  /** Earliest occupied start inside (from, to] — the wall winEnd can't cross. */
  const occupiedWallRight = (from: number, to: number) => {
    let wall = to;
    for (const o of occ) if (o.end > from + EPS && o.start < wall) wall = Math.max(o.start, from);
    return wall;
  };

  let i = 0;
  while (i < out.length) {
    if (!isDegenerate(out[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && isDegenerate(out[j])) j++;
    const run = out.slice(i, j);
    if (run.length >= DEGENERATE_RUN_MIN_WORDS) {
      const packedStart = Math.min(...run.map((w) => w.startTime));
      const packedEnd = Math.max(...run.map((w) => w.endTime));
      // A packed span sitting on the other speaker's time is TRUE CROSSTALK — the combined
      // model's representation of overlapping speech. Leave it alone.
      if (overlapsOccupied(packedStart, packedEnd)) {
        i = j;
        continue;
      }
      let winStart = i > 0 ? Math.min(out[i - 1].endTime + NEIGHBOR_MARGIN, packedStart) : packedStart;
      let winEnd = j < out.length ? Math.max(out[j].startTime - NEIGHBOR_MARGIN, packedEnd) : packedEnd;
      // Never spread across the other speaker's words.
      winStart = occupiedWallLeft(winStart, packedStart);
      winEnd = occupiedWallRight(packedEnd, winEnd);
      // Cap the spread at a plausible speaking span, centered on the packed location.
      const maxSpan = run.length * MAX_SPREAD_SECONDS_PER_WORD;
      if (winEnd - winStart > maxSpan) {
        const mid = (packedStart + packedEnd) / 2;
        winStart = Math.max(winStart, Math.min(mid - maxSpan / 2, winEnd - maxSpan));
        winEnd = winStart + maxSpan;
      }
      // Only repair when the (capped) window is actually roomier than the packed span.
      if (winEnd - winStart > packedEnd - packedStart + EPS) {
        const lens = run.map((w) => Math.max(1, w.formatted.length));
        const total = lens.reduce((s, x) => s + x, 0);
        let t = winStart;
        for (let k = 0; k < run.length; k++) {
          const end = k === run.length - 1 ? winEnd : t + (winEnd - winStart) * (lens[k] / total);
          out[i + k] = { ...run[k], startTime: t, endTime: end };
          t = end;
        }
        repairs.push({
          index: i,
          count: run.length,
          text: run.map((w) => w.formatted).join(" "),
          before: [packedStart, packedEnd],
          after: [winStart, winEnd],
        });
      }
    }
    i = j;
  }
  return { words: out, repairs };
}

/** One diff+classify pass over a single stream (all one speaker, or the whole flat transcript).
 *  This is the original speaker-blind lift body; `liftCleanToSTT` calls it once (flat) or once
 *  per speaker (speaker mode) and reconciles the results. */
/**
 * A correction beside its own target word ("Kevin, kevffinn" cleaned to "Kevffinn, Kevffinn")
 * gives Myers two equally short scripts, and it can anchor the clean's FIRST copy on the tape's
 * word — `del kevin · equal · ins Kevffinn` — stranding an insert with no audio that the gate
 * refuses. When an equal sits between a del and an ins and the duplicate it could pair with is on
 * the other side, slide the anchor across so del and ins meet and `flush` sees a 1:1 correction.
 */
function reanchorDuplicates(ops: DiffOp[], a: string[], b: string[]): DiffOp[] {
  const out = [...ops];
  for (let k = 0; k + 2 < out.length; k++) {
    const [x, eq, y] = [out[k], out[k + 1], out[k + 2]];
    if (eq.type !== "equal") continue;
    if (x.type === "del" && y.type === "ins" && b[y.bi] === b[eq.bi]) {
      // del a_i · equal(a_j, b_m) · ins b_n, b_n == b_m  →  del a_i · ins b_m · equal(a_j, b_n)
      out.splice(k, 3, x, { type: "ins", bi: eq.bi }, { type: "equal", ai: eq.ai, bi: y.bi });
    } else if (x.type === "ins" && y.type === "del" && a[eq.ai] === b[x.bi]) {
      // ins b_m · equal(a_j, b_n) · del a_k, a_j == b_m  →  equal(a_j, b_m) · del a_k · ins b_n
      out.splice(k, 3, { type: "equal", ai: eq.ai, bi: x.bi }, y, { type: "ins", bi: eq.bi });
    }
  }
  return out;
}

function liftStream<W extends FormattedWord>(
  combined: W[],
  after: CleanTok[],
  occupied: OccupiedInterval[] = [],
): { lifted: LiftedWord<W>[]; deletions: LiftResult<W>["deletions"]; unsupported: LiftResult<W>["unsupported"]; timingRepairs: TimingRepair[] } {
  const a = combined.map((w) => normalizeWord(w.bare));
  const b = after.map((t) => t.norm);
  const ops = reanchorDuplicates(myersDiff(a, b), a, b);

  const lifted: LiftedWord<W>[] = [];
  const deletions: LiftResult<W>["deletions"] = [];
  const unsupported: LiftResult<W>["unsupported"] = [];
  let pb: W[] = [];
  let pa: CleanTok[] = [];

  const flush = () => {
    if (!pb.length && !pa.length) return;
    if (pb.length === 0) {
      // 0:N — inserted words with no source audio. The one edit with no span to recover.
      unsupported.push({ before: [], after: pa.map((t) => t.formatted), reason: "insert (no audio)" });
    } else if (pa.length === 0) {
      // N:0 — words the clean removed. BUT if the previous cell is a bare-collision merge head
      // (equal[c↔"C++"]), these "deleted" words are the tail of that merge (`c plus plus → C++`):
      // fold them in so the cleaned word spans the full audio instead of cutting `plus plus`.
      const prev = lifted[lifted.length - 1];
      if (prev && isBareCollisionMergeHead(prev)) {
        prev.kind = "merge";
        prev.sources = [...prev.sources, ...pb];
        prev.word = { ...prev.word, bare: bareFromFormatted(prev.word.formatted), endTime: pb[pb.length - 1].endTime };
      } else {
        // A legal deletion: recorded here, dropped from combined′. The gate decides accept/reject
        // by COUNT, not the lift.
        deletions.push({ sources: [...pb] });
      }
    } else if (pb.length === 1 && pa.length === 1) {
      lifted.push({ kind: "correction", sources: [pb[0]], word: respell(pb[0], pa[0], false) });
    } else if (pa.length === 1) {
      lifted.push({ kind: "merge", sources: [...pb], word: mergeWords(pb, pa[0]) });
    } else if (pb.length === 1) {
      for (const w of splitWord(pb[0], pa)) lifted.push({ kind: "split", sources: [pb[0]], word: w });
    } else if (pb.length === pa.length) {
      // N:N anchor-less run → N positional corrections. Text alone fixes the alignment (word i ↔
      // word i) — NO timing needed. e.g. "Tom Verhaeghe" → "Thom Verhave", "my knee" → "in air".
      for (let i = 0; i < pb.length; i++) {
        lifted.push({ kind: "correction", sources: [pb[i]], word: respell(pb[i], pa[i], false) });
      }
    } else {
      // N:M (N≠M) anchor-less — text can't decide the alignment; fall back to timing distribution.
      for (const wd of redistribute(pb, pa)) lifted.push({ kind: "redistribute", sources: [...pb], word: wd });
    }
    pb = [];
    pa = [];
  };

  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      // equal in normalized form — still carry punctuation/caps/paragraph from the clean.
      lifted.push({ kind: "equal", sources: [combined[op.ai]], word: respell(combined[op.ai], after[op.bi], true) });
    } else if (op.type === "ins") {
      pa.push(after[op.bi]);
    } else {
      pb.push(combined[op.ai]);
    }
  }
  flush();

  // Anti-packing pass: a split/redistribute cell can confine M words to a tiny source span
  // (10 words in 0.2s). Re-spread such runs across their same-stream neighbor window —
  // never onto the other speaker's words (they'd be evicted by the rollup dedup).
  const repaired = repairDegenerateTimings(lifted.map((l) => l.word), occupied);
  for (let i = 0; i < lifted.length; i++) lifted[i].word = repaired.words[i];
  for (const r of repaired.repairs) for (let i = r.index; i < r.index + r.count; i++) lifted[i].respread = r;

  return { lifted, deletions, unsupported, timingRepairs: repaired.repairs };
}

/** Case-insensitive speaker key so a `> Host:` label matches a combined word's `speakerId`. */
const spkKey = (s?: string) => (s ?? "").trim().toLowerCase();

/**
 * T2 — LIFT. Diff the cleaned combined markdown against the timed combined words and
 * reconstruct the cleaned words WITH time.
 *
 * If the clean carries `> speaker:` blockquotes (the pipeline format), the lift runs
 * SPEAKER-CONSTRAINED: it partitions both sides by speaker and diffs each stream on its own, so a
 * repeated word can only pair inside its own speaker (disambiguation) and a word that moved across
 * speakers — an intentional reassignment, or a source word mis-tagged near crosstalk — surfaces as
 * a `skipped` degradation (original kept) instead of a silent mis-route. A clean with NO speaker
 * labels (a plain flat transcript) takes the original single-stream path unchanged.
 *
 * Every cleaned word that has audio is lifted; a deletion (N:0) is recorded in `deletions`; a bare
 * insertion (0:N) is `unsupported`; a cross-speaker move is `skipped`.
 */
export function liftCleanToSTT<W extends FormattedWord>(
  combined: W[],
  cleanedMd: string,
  opts: { resolveSpeaker?: (label: string) => string | undefined } = {},
): LiftResult<W> {
  const script = markdownToScript(cleanedMd);
  const speechWithSpeaker = script.segments.filter((s) => s.type === "speech" && s.speaker);

  // Flat mode: no speaker labels → one stream, original behavior (back-compat with plain dumps).
  if (speechWithSpeaker.length === 0) {
    const r = liftStream(combined, tokenizeWithTrailing(cleanedMd));
    return { ...r, words: r.lifted.map((l) => l.word), skipped: [] };
  }

  // A `> Host:` label is a display NAME; the combined words key on `speakerId`. Resolve names → ids
  // (the CLI passes a resolver built from voiceMap); default = identity (label IS the id — unit tests).
  const toId = (label: string) => opts.resolveSpeaker?.(label) ?? label;

  // Speaker mode: partition combined by speakerId and the clean by its `> speaker:` labels.
  const combinedBySpk = new Map<string, W[]>();
  for (const w of combined) {
    const k = spkKey(w.speaker?.speakerId);
    (combinedBySpk.get(k) ?? combinedBySpk.set(k, []).get(k)!).push(w);
  }
  const cleanBySpk = new Map<string, CleanTok[]>();
  for (const seg of speechWithSpeaker) {
    const k = spkKey(toId(seg.speaker!));
    const toks = (cleanBySpk.get(k) ?? cleanBySpk.set(k, []).get(k)!);
    toks.push(...tokenizeWithTrailing(seg.text + "\n"));
  }

  // Diff each speaker's stream independently. Each stream's timing-repair pass gets the OTHER
  // speakers' word intervals as occupied time (the combined model holds one speaker per slice).
  const streams = new Map<string, ReturnType<typeof liftStream<W>>>();
  for (const k of new Set([...combinedBySpk.keys(), ...cleanBySpk.keys()])) {
    const occupied: OccupiedInterval[] = [];
    for (const [k2, ws] of combinedBySpk) {
      if (k2 === k) continue;
      for (const w of ws) occupied.push({ start: w.startTime, end: w.endTime });
    }
    streams.set(k, liftStream(combinedBySpk.get(k) ?? [], cleanBySpk.get(k) ?? [], occupied));
  }

  const lifted: LiftedWord<W>[] = [];
  const deletions: LiftResult<W>["deletions"] = [];
  const unsupported: LiftResult<W>["unsupported"] = [];
  const skipped: LiftResult<W>["skipped"] = [];
  const timingRepairs: TimingRepair[] = [];
  for (const r of streams.values()) timingRepairs.push(...r.timingRepairs);

  // Reconcile CROSS-SPEAKER MOVES: an insert (0:N, no audio) in one stream whose words match a
  // deletion in ANOTHER stream is the same words re-attributed. Don't mis-route and don't drop the
  // audio — skip it and keep the original words (as `equal`) on their real stream.
  const norm = (ws: string[]) => ws.map((x) => normalizeWord(x)).filter(Boolean).join(" ");
  const dels: { key: string; from: string; sources: W[]; taken?: boolean }[] = [];
  for (const [k, r] of streams) for (const d of r.deletions) dels.push({ key: norm(d.sources.map((s) => s.bare)), from: k, sources: d.sources });

  for (const [k, r] of streams) {
    for (const ins of r.unsupported) {
      const want = norm(ins.after);
      const match = want ? dels.find((d) => !d.taken && d.from !== k && d.key === want) : undefined;
      if (match) {
        match.taken = true;
        skipped.push({ sources: match.sources, after: ins.after, reason: `cross-speaker move (${match.from} → ${k})` });
        for (const sw of match.sources) lifted.push({ kind: "equal", sources: [sw], word: sw }); // keep original
      } else {
        unsupported.push(ins); // a genuine 0:N insert
      }
    }
    lifted.push(...r.lifted);
  }
  // Deletions not reconciled into a move remain legal cuts.
  for (const d of dels) if (!d.taken) deletions.push({ sources: d.sources });

  lifted.sort((x, y) => x.word.startTime - y.word.startTime);
  return { lifted, words: lifted.map((l) => l.word), deletions, unsupported, skipped, timingRepairs };
}

// ─── preflightGate — the pre-write decision (T2.5) ────────────────────────────

export interface GateVerdict {
  ok: boolean;
  errors: string[]; // hard rejects — do NOT write
  warnings: string[]; // soft flags — surface, but proceed
  stats: { equal: number; correction: number; merge: number; split: number; redistribute: number; deletions: number; inserts: number; anchorRatio: number };
}

export interface GateOptions {
  /** Reject when deletions exceed this — a flood means discourse-repair (filler/restart/fragment
   *  removal) leaked in, which is a timeline cut, not a text clean. A handful of in-scope corrector
   *  deletions is fine (observed: 1 in-scope vs ~172 discourse). */
  maxDeletions?: number;
  /** Bypass the deletion-flood reject (the caller has confirmed the deletions are in-scope). */
  allowDiscourse?: boolean;
  /** Reject when the fraction of `equal` (anchored) cells falls below this — a low-anchor transform
   *  is a *rewrite*, not a clean: Myers has no dense shared subsequence to align to, so its
   *  change-cells are unbounded guesses. Real cleans sit ~99% anchored. Default 0.5. */
  minAnchorRatio?: number;
}

const DEFAULT_MAX_DELETIONS = 25;
const DEFAULT_MIN_ANCHOR_RATIO = 0.5;
/** Below this many aligned cells the anchor-ratio floor is skipped — too small to judge (unit fixtures). */
const MIN_CELLS_FOR_ANCHOR_CHECK = 30;

/**
 * Pure pre-flight gate over a lift — the pre-write decision from docs/clean-into-descript.md.
 * Hard-rejects on: any `unsupported` cell (a 0:N insert — a cleaned word with no audio to anchor to);
 * a deletion flood (discourse-repair leaked in); and a low anchor ratio (a rewrite Myers can't safely
 * align — too little shared subsequence). Warns on `redistribute > 0` (a local anchor-less run placed
 * by the timing fallback — should be 0 on a real in-scope clean). No I/O.
 */
export function preflightGate(lift: LiftResult, opts: GateOptions = {}): GateVerdict {
  const by = (k: LiftedWord["kind"]) => lift.lifted.filter((l) => l.kind === k).length;
  const equal = by("equal");
  const total = lift.lifted.length; // equal + correction + merge + split + redistribute
  const anchorRatio = total > 0 ? equal / total : 1;
  const stats = {
    equal, correction: by("correction"), merge: by("merge"), split: by("split"),
    redistribute: by("redistribute"), deletions: lift.deletions.length, inserts: lift.unsupported.length,
    anchorRatio,
  };
  const errors: string[] = [];
  const warnings: string[] = [];

  if (lift.unsupported.length > 0) {
    const sample = lift.unsupported.slice(0, 5).map((u) => `"${u.after.join(" ")}" (${u.reason})`).join("; ");
    errors.push(
      `${lift.unsupported.length} unsupported cell(s): a cleaned word has no audio to anchor to (0:N insert). ` +
        `The lift only re-anchors words already spoken. First: ${sample}`,
    );
  }

  const maxDel = opts.maxDeletions ?? DEFAULT_MAX_DELETIONS;
  if (!opts.allowDiscourse && stats.deletions > maxDel) {
    errors.push(
      `${stats.deletions} deletions (> ${maxDel}): looks like discourse-repair (filler/restart/fragment ` +
        `removal) — a timeline cut, out of scope for a text clean. Re-run without discourse-repair, or pass ` +
        `--allow-discourse if these are genuinely in-scope corrector deletions.`,
    );
  }

  const minAnchor = opts.minAnchorRatio ?? DEFAULT_MIN_ANCHOR_RATIO;
  if (total >= MIN_CELLS_FOR_ANCHOR_CHECK && anchorRatio < minAnchor) {
    errors.push(
      `only ${(anchorRatio * 100).toFixed(1)}% of ${total} cells are anchored (equal), below the ` +
        `${(minAnchor * 100).toFixed(0)}% floor: this looks like a rewrite, not a clean. Myers has no dense ` +
        `shared subsequence to align to, so its change-cells (correction/merge/split/redistribute) are ` +
        `unbounded guesses. A clean corrects words between long unchanged runs — re-check the input.`,
    );
  }

  if (stats.redistribute > 0) {
    warnings.push(
      `${stats.redistribute} redistribute cell(s): an unequal anchor-less run was placed by timing fallback ` +
        `(text alone couldn't align it). On a real in-scope clean this should be 0 — inspect the rewrite.`,
    );
  }

  if (lift.timingRepairs && lift.timingRepairs.length > 0) {
    const eg = lift.timingRepairs[0];
    warnings.push(
      `${lift.timingRepairs.length} degenerate packed run(s) re-spread across neighbor windows ` +
        `(e.g. ${eg.count}w "${eg.text.slice(0, 40)}" ${(eg.before[1] - eg.before[0]).toFixed(2)}s → ${(eg.after[1] - eg.after[0]).toFixed(2)}s).`,
    );
  }

  return { ok: errors.length === 0, errors, warnings, stats };
}

export interface TrackUpdate {
  trackMediaRefId: TrackRefId;
  words: TrackWord[]; // the full track′ STT (source time, dominated and unplayed words re-inserted)
}

/** The words a track's clip edges cut through: the clip edge in sequence time, and the word's own
 *  start or end on the track's clock. */
interface CutWords {
  starts: { at: number; own: number }[];
  ends: { at: number; own: number }[];
}

/** A stored sequence time names a clip edge within this (seqTimeToSourceTime's own tolerance). */
const EDGE_EPS = 1e-3;

/** Which clip holds a word its edge cuts through is the slice rule's answer (lib/word-slice.ts). */
function cutWordsOf(taus: Tau[], trackWords: TrackWord[]): CutWords {
  const wordsIn = wordSliceIndex([...trackWords].sort((a, b) => a.startTime - b.startTime));
  const cuts: CutWords = { starts: [], ends: [] };
  for (const seg of resolve(taus)) {
    const held = wordsIn(seg.srcStart, seg.srcEnd);
    if (held.length === 0) continue;
    const first = held[0], last = held[held.length - 1];
    if (first.startTime < seg.srcStart) cuts.starts.push({ at: seg.outStart, own: first.startTime });
    if (last.endTime > seg.srcEnd) cuts.ends.push({ at: outEnd(seg), own: last.endTime });
  }
  return cuts;
}

const ownEdge = (edges: { at: number; own: number }[], t: number): number | undefined => edges.find((e) => Math.abs(e.at - t) < EDGE_EPS)?.own;

/**
 * The sequence → track crossing (lib/text-layer.ts): one cleaned sequence word as a word of the
 * track it came from.
 *
 * Time: back to the track's own clock. The roll-up cuts a word off at its clip's edges; a word
 * starting or ending at an edge that cuts through one of the track's words gets that word's own
 * start or end back (`cuts`). Otherwise a word ending where its clip does has no source time
 * there (a clip's range excludes its end): it ends as far after its start as it did in sequence
 * time; a word that starts before its clip does starts as far before its end. A word with neither
 * end in a clip has no track time at all: keepUnplayableEdits takes such an edit back first.
 *
 * Text: the break at a speaker change belongs to the combined text, not to the track — the
 * roll-up writes it again at every speaker change. Carried down, it would stay on the track as a
 * paragraph break mid-sentence once the other speaker's word is gone. So when `endsTurn` (the
 * next cleaned word goes to another track), a "\n" is replaced by the spacing the track itself
 * has after that word (a break the track really has stays). `trackWords` are that track's words.
 */
export function seqWordToTrack(word: SeqWord, taus: Tau[], endsTurn: boolean, trackWords: TrackWord[], cuts: CutWords = cutWordsOf(taus, trackWords)): TrackWord {
  const ss = seqTimeToSourceTime(word.startTime, taus);
  const se = seqTimeToSourceTime(word.endTime, taus);
  const length = word.endTime - word.startTime;
  const start = ownEdge(cuts.starts, word.startTime) ?? ss ?? (se != null ? se - length : word.startTime);
  const end = ownEdge(cuts.ends, word.endTime) ?? se ?? (ss != null ? ss + length : word.endTime);
  const out = asTrackWords([{ ...word, startTime: start, endTime: end }])[0];
  if (endsTurn && out.trailing.includes("\n")) {
    // the same word on the track: nearest in time (a corrected or re-timed word still sits within a second)
    let own: TrackWord | undefined;
    for (const w of trackWords) {
      const d = Math.abs(w.startTime - out.startTime);
      const better = !own || (w.bare === out.bare) !== (own.bare === out.bare) ? w.bare === out.bare || !own : d < Math.abs(own.startTime - out.startTime);
      if (d < 1 && better) own = w;
    }
    out.trailing = own?.trailing || " ";
  }
  return out;
}

/** Speaker → the track that says their words. */
function tracksBySpeaker(seq: ResolvedSequence): Map<string, ResolvedTrack> {
  const spk = new Map<string, ResolvedTrack>();
  for (const t of seq.tracks) {
    for (const w of t.formattedWords) {
      const s = w.speaker?.speakerId;
      if (s && !spk.has(s)) spk.set(s, t);
    }
  }
  return spk;
}

/** Would a clip of the track play this word, put at this sequence time? The lift can only guess
 *  where a new word falls inside the words it replaces (by length, or re-spread over the pause
 *  around them), and the guess can land in a silence, where the track has no time to give it. */
function playable(word: SeqWord, taus: Tau[], trackWords: TrackWord[], cuts: CutWords): boolean {
  const segs = resolve(taus);
  const starts = (ownEdge(cuts.starts, word.startTime) ?? seqTimeToSourceTime(word.startTime, taus)) != null;
  const ends = (ownEdge(cuts.ends, word.endTime) ?? seqTimeToSourceTime(word.endTime, taus)) != null;
  if (!starts && !ends) return false;
  // One end in a silence: most of the word must play in one clip where the sequence has it.
  if (starts !== ends && !segs.some((s) => wordsInSpan([word], s.outStart, outEnd(s)).length > 0)) return false;
  const own = seqWordToTrack(word, taus, false, trackWords, cuts);
  return segs.some((s) => wordsInSpan([own], s.srcStart, s.srcEnd).length > 0);
}

/**
 * Take back every edit that would put a word where no clip plays it: a word spread across a
 * silence ("tom vera" → "thom van der haege" with a pause between the two), or a short word split
 * into several that were then spread over the pause beside it. No recorded time says where such a
 * word is, so none is made up: the edit's original words stay, and the edit is listed in `skipped`
 * with the reason. The rest of the clean goes ahead.
 *
 * What is taken back together: an edit's words (they share their sources), and a re-spread run
 * (its words were timed as one; putting back part of it would leave the words out of order). An
 * unchanged word in such a run keeps its place, spelling and punctuation and gets its own time back.
 */
export function keepUnplayableEdits(lift: LiftResult<SeqWord>, seq: ResolvedSequence): LiftResult<SeqWord> {
  const spk = tracksBySpeaker(seq);
  const cutsOf = new Map<ResolvedTrack, CutWords>();
  const canPlay = (l: LiftedWord<SeqWord>): boolean => {
    const tracks = new Set(l.sources.map((s) => spk.get(s.speaker?.speakerId ?? "")));
    const [track] = tracks;
    if (tracks.size !== 1 || !track) return true; // not one track's edit: distributeToTracks refuses it
    const taus = track.scene.timeline.superTau.taus;
    let cuts = cutsOf.get(track);
    if (!cuts) cutsOf.set(track, (cuts = cutWordsOf(taus, track.formattedWords)));
    return playable(l.word, taus, track.formattedWords, cuts);
  };

  // An edit's words share their first source; a respread run shares its TimingRepair.
  const edits = new Map<SeqWord, LiftedWord<SeqWord>[]>();
  const runs = new Map<TimingRepair, LiftedWord<SeqWord>[]>();
  for (const l of lift.lifted) {
    (edits.get(l.sources[0]) ?? edits.set(l.sources[0], []).get(l.sources[0])!).push(l);
    if (l.respread) (runs.get(l.respread) ?? runs.set(l.respread, []).get(l.respread)!).push(l);
  }
  const back = new Set<LiftedWord<SeqWord>>();
  const why = new Map<LiftedWord<SeqWord>, string>();
  const takeBack = (first: LiftedWord<SeqWord>, word: string) => {
    const todo = [first];
    for (let l = todo.pop(); l; l = todo.pop()) {
      if (back.has(l)) continue;
      back.add(l);
      why.set(l, word);
      todo.push(...edits.get(l.sources[0])!, ...(l.respread ? runs.get(l.respread)! : []));
    }
  };
  for (const l of lift.lifted) {
    // an unchanged word where it was is no edit, wherever it lies
    if ((l.kind !== "equal" || l.respread) && !back.has(l) && !canPlay(l)) takeBack(l, l.word.formatted);
  }
  if (back.size === 0) return lift;

  const lifted: LiftedWord<SeqWord>[] = [];
  const skipped = [...lift.skipped];
  for (const l of lift.lifted) {
    if (!back.has(l)) {
      lifted.push(l);
      continue;
    }
    const cell = edits.get(l.sources[0])!;
    if (l.kind === "equal") {
      const [src] = l.sources;
      lifted.push({ kind: "equal", sources: l.sources, word: { ...l.word, startTime: src.startTime, endTime: src.endTime } });
    } else if (cell[0] === l) {
      for (const s of l.sources) lifted.push({ kind: "equal", sources: [s], word: s });
      skipped.push({ sources: l.sources, after: cell.map((x) => x.word.formatted), reason: `"${why.get(l)}" would fall in a silence, where no clip plays it and no recorded time says when it was said` });
    }
  }
  lifted.sort((x, y) => x.word.startTime - y.word.startTime);
  const undone = new Set([...back].map((l) => l.respread));
  return { ...lift, lifted, words: lifted.map((l) => l.word), skipped, timingRepairs: lift.timingRepairs?.filter((r) => !undone.has(r)) };
}

/**
 * The recording's words that no clip of this track plays (under a silence, or past the clips'
 * ends), exactly as stored. The alignment holds every word the recording says, and a
 * restore reads them back from it, so a write that replaces the whole list must include them.
 * Their text is the recording's own transcript's, which the write renders again.
 */
function unplayedWords(track: ResolvedTrack): TrackWord[] {
  const key = (bare: string, w: { startTime: number; endTime: number }) => `${bare}|${w.startTime}|${w.endTime}`;
  const played = new Set(track.formattedWords.map((w) => key(w.bare, w)));
  const left = track.alignment.filter((w) => !played.has(key(w.word, w)));
  if (left.length === 0) return [];
  const own = new Map(formattedWordsForTrack(track.transcript?.timeline?.superTau?.taus ?? [], track.alignment).map((w) => [key(w.bare, w), w]));
  return asTrackWords(rawStandIns(left).map((w) => own.get(key(w.bare, w)) ?? w));
}

/**
 * T3 — DISTRIBUTE. Route each lifted word to its origin track by provenance, convert its
 * time to source time, and re-insert that track's DOMINATED words (present on the track but
 * never in the combined view) and the words no clip plays (unplayedWords) untouched. Throws on a cross-speaker merge/split (a cell whose
 * sources span >1 track) — those aren't real cleans. An edit no clip would play is taken back
 * first (keepUnplayableEdits); a caller that lists what was skipped runs that itself, before.
 */
export function distributeToTracks(asLifted: LiftResult<SeqWord>, seq: ResolvedSequence): TrackUpdate[] {
  const lift = keepUnplayableEdits(asLifted, seq);
  const spk = tracksBySpeaker(seq);
  const trackById = new Map(seq.tracks.map((t) => [t.mediaRef.id, t]));
  const cutsById = new Map(seq.tracks.map((t) => [t.mediaRef.id, cutWordsOf(t.scene.timeline.superTau.taus, t.formattedWords)]));
  const routeOf = (cw: FormattedWord): TrackRefId | null => {
    const s = cw.speaker?.speakerId;
    return (s && spk.get(s)?.mediaRef.id) || null;
  };

  // Bucket lifted words by origin track (converting seq time → source time).
  const perTrack = new Map<TrackRefId, TrackWord[]>();
  for (let li = 0; li < lift.lifted.length; li++) {
    const l = lift.lifted[li];
    const routes = new Set(l.sources.map(routeOf));
    if (routes.size !== 1) {
      throw new Error(`distribute: cell "${l.word.formatted}" spans multiple tracks (cross-speaker merge/split is not a clean)`);
    }
    const trackId = [...routes][0];
    if (!trackId) throw new Error(`distribute: no provenance route for "${l.word.formatted}" (no speaker)`);
    const taus = trackById.get(trackId)!.scene.timeline.superTau.taus;
    const next = lift.lifted[li + 1];
    const endsTurn = !!next && !next.sources.some((sw) => routeOf(sw) === trackId);
    const word = seqWordToTrack(l.word, taus, endsTurn, trackById.get(trackId)!.formattedWords, cutsById.get(trackId));
    let arr = perTrack.get(trackId);
    if (!arr) {
      arr = [];
      perTrack.set(trackId, arr);
    }
    arr.push(word);
  }

  // Per affected track: dominated words (in track, not in combined) + the routed cleaned words +
  // the words no clip plays.
  const out: TrackUpdate[] = [];
  for (const track of seq.tracks) {
    const replaced = perTrack.get(track.mediaRef.id);
    if (!replaced) continue;
    const taus = track.scene.timeline.superTau.taus;
    const retained: number[] = [];
    for (const cw of seq.formattedWords) {
      if (routeOf(cw) !== track.mediaRef.id) continue;
      const s = ownEdge(cutsById.get(track.mediaRef.id)!.starts, cw.startTime) ?? seqTimeToSourceTime(cw.startTime, taus);
      if (s !== null) retained.push(s);
    }
    const isRetained = (t: number) => retained.some((r) => Math.abs(r - t) < EPS);
    const dominated = track.formattedWords.filter((w) => !isRetained(w.startTime));
    const words = [...dominated, ...replaced, ...unplayedWords(track)].sort((x, y) => x.startTime - y.startTime);
    out.push({ trackMediaRefId: track.mediaRef.id, words });
  }
  return out;
}
