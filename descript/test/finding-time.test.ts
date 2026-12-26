/**
 * finding-time.test.ts — a finding's time is a value beside its message (lib/lint/finding-time.ts),
 * and nothing that recognises a finding again reads the text: entries stored when the time was
 * written into the message still match.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asComp, asSeq } from "../lib/clock-types.js";
import { probeOfRow, sameFinding } from "../lib/fst/finding-id.js";
import { isIgnored, readIgnores } from "../lib/fst/ignores.js";
import { listMarkSets } from "../lib/fst/marks.js";
import { isResolvedEntry, readResolved, resolvedText, type ResolvedEntry } from "../lib/fst/resolved.js";
import { atComp, atSeq, findingText, placedIn, rowKey, startLabel, timeLabel } from "../lib/lint/finding-time.js";
import type { RuleName } from "../lib/lint/rule-names.js";
import { knownOf, recheck, seenOf, type IdRow, type Seen } from "../lib/problem-loop.js";

describe("a finding's time in words", () => {
  it("a composition time is bare, a sequence time says it is one", () => {
    expect(findingText({ at: atComp(asComp(37)), message: "x" })).toBe("0:37: x");
    expect(findingText({ at: atSeq(asSeq(5717)), message: "x" })).toBe("seq 95:17: x");
    expect(findingText({ message: "x" })).toBe("x");
  });
  it("a stretch gives both ends, one that ends in the same second only one", () => {
    expect(timeLabel(atSeq(asSeq(5717), asSeq(6420)))).toBe("seq 95:17–107:00");
    expect(timeLabel(atComp(asComp(5.1), asComp(5.9)))).toBe("0:05");
    expect(startLabel(atSeq(asSeq(5717), asSeq(6420)))).toBe("seq 95:17");
  });
  it("in a composition: a point has its time there, a stretch keeps its sequence time beside it", () => {
    expect(timeLabel(placedIn(atSeq(asSeq(5717)), asComp(37), asComp(38.2)))).toBe("0:37");
    const stretch = atSeq(asSeq(5717), asSeq(6420));
    expect(timeLabel(placedIn(stretch, asComp(37), asComp(730)))).toBe("0:37–12:10 (seq 95:17–107:00)");
    expect(timeLabel(placedIn(stretch, asComp(37), asComp(5)))).toBe("0:37 (seq 95:17–107:00)"); // played out of order
  });
});

describe("entries stored when the message carried the time", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-old-form-"));
    vi.stubEnv("FST_STATE_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const store = (kind: string, file: string, json: unknown) => {
    fs.mkdirSync(path.join(dir, kind, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(dir, kind, file), JSON.stringify(json));
  };
  /** A finding as a file from before holds it, and the row today's lint has for it: the time out of
   *  the text, and the sequence times 2 s on after a spread. */
  const CASES: { rule: RuleName; speaker: string; s0: number; s1: number; run?: [number, number]; raw?: Record<string, [number, number]>; old: string; shift: number }[] = [
    { rule: "tau-tight-seam", speaker: "both", s0: 5716, s1: 5719, raw: { adam: [5700, 5703] }, old: '95:17: tight seam — adam …"so" → don "yes"… (0.05s seam); pad to 0.3s', shift: 2 },
    { rule: "tau-crosstalk", speaker: "both", s0: 60, s1: 61, raw: { adam: [60, 61], don: [58, 59] }, old: "0:37: crosstalk [yield] — 1.00s both voiced", shift: 2 },
    { rule: "tau-silence", speaker: "", s0: 80, s1: 82, run: [79, 83], raw: { adam: [80, 82] }, old: "0:41: 2.00s silence — shrink", shift: 2 },
    { rule: "tau-filler", speaker: "adam", s0: 12.3, s1: 12.9, run: [12.3, 12.7], old: '0:12: filler "um"', shift: 0 },
    { rule: "tau-cut-sound", speaker: "don", s0: 99.98, s1: 100.02, old: "1:02: After the cut, don's voice", shift: 0 },
  ];
  const row = (c: (typeof CASES)[number]) =>
    probeOfRow({ rule: c.rule, speaker: c.speaker, srcStart: c.s0 + c.shift, srcEnd: c.s1 + c.shift, runStart: c.run && c.run[0] + c.shift, runEnd: c.run && c.run[1] + c.shift, raw: c.raw as never })!;
  const stored = ({ rule, speaker, s0, s1, run, raw }: (typeof CASES)[number]) => ({ rule, speaker, s0, s1, run, raw });

  it.each(CASES)("$rule: the ignore, the resolved row and the question are still that finding's", (c) => {
    store("ignores", "p.json", { ignores: [{ ...stored(c), text: c.old, at: "2026-01-01T00:00:00.000Z" }] });
    store("resolved", "p.json", { resolved: [{ ...stored(c), id: "r1", op: "redact", at: "2026-01-01T00:00:00.000Z", message: c.old }] });
    store("marks", "p/s.json", { set: "s", title: "t", verdicts: ["keep", "cut"], marks: [{ id: "a", text: c.old, finding: stored(c) }] });
    expect(isIgnored(readIgnores("p"), row(c))).toBe(true);
    const [entry] = readResolved("p").filter(isResolvedEntry);
    expect(sameFinding(entry, row(c))).toBe(true);
    const finding = listMarkSets("p")[0].marks[0].finding!;
    expect(sameFinding({ ...finding, rule: finding.rule as RuleName }, row(c))).toBe(true);
    // and not some other finding of the rule
    const other = row({ ...c, s0: c.s0 + 50, s1: c.s1 + 50, run: c.run && [c.run[0] + 50, c.run[1] + 50], raw: c.raw && Object.fromEntries(Object.entries(c.raw).map(([t, [a, b]]) => [t, [a + 50, b + 50]])) });
    expect(isIgnored(readIgnores("p"), other)).toBe(false);
  });

  it("a resolved row shows its finding's time as it is now; an old one its text, its sequence time labelled", () => {
    const e = { rule: "tau-tight-seam", s0: 5716, s1: 5719, op: "spread", at: "" } as unknown as ResolvedEntry;
    expect(resolvedText({ ...e, message: "seq 95:17: tight seam", said: "tight seam" }, asComp(37))).toBe("resolved by spread: 0:37: tight seam");
    expect(resolvedText({ ...e, message: "seq 95:17: tight seam", said: "tight seam" }, null)).toBe("resolved by spread, not in this composition now: tight seam");
    expect(resolvedText({ ...e, message: "95:17: tight seam" }, asComp(37))).toBe("resolved by spread, time as it was then: seq 95:17: tight seam");
    expect(resolvedText({ ...e, rule: "tau-filler", message: '0:12: filler "um"' }, asComp(11))).toBe('resolved by spread, time as it was then: 0:12: filler "um"');
  });
});

describe("a row without a span, found again", () => {
  const said = 'tracks "adam" and "don" out of sync';
  const seq = atSeq(asSeq(5717), asSeq(6420));
  const r = (comp: number, over: Partial<IdRow> = {}): IdRow => {
    const at = atComp(asComp(comp), undefined, seq);
    return { id: `i${comp}`, rule: "track-sync", message: findingText({ at, message: said }), said, at, compTime: at.t, ...over } as IdRow;
  };
  it("is the same row after an edit upstream moved it in the composition", () => {
    expect(rowKey(r(35))).toBe(rowKey(r(37)));
  });
  it("is another row at another place in the sequence, whatever it says", () => {
    expect(rowKey(r(37))).not.toBe(rowKey({ ...r(37), at: atComp(asComp(37), undefined, atSeq(asSeq(100), asSeq(200))) }));
  });
  it("is the row `problems` remembered in the old form, not a NEW one", () => {
    const old: Seen = { compTime: asComp(37), rule: "track-sync", message: `95:17–107:00: ${said}` };
    for (const seen of [old, seenOf(r(37), undefined, 1)]) {
      const out = recheck("a", asComp(35), [r(35)], knownOf([["gone-id", seen]]), "tau-cut-sound").join("\n");
      expect(out).toContain(said);
      expect(out).not.toMatch(/NEW/);
    }
  });
});
