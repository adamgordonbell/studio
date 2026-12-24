/**
 * Our port of the app's validator (lib/app-validate.ts) against the app's own code, on every
 * fixture, every case in app-validate-cases.ts, and some random changes (ORACLE_ROUNDS of them per episode). Skipped unless
 * DESCRIPT_APP_BUNDLES names a copy of the app's bundles (test/app-oracle.ts). Run it when the
 * port changes, and against a new build when the app moves on.
 */
import { describe, it, expect } from "vitest";
import { APP_BUNDLES, appVerdict } from "./app-oracle.js";
import { CASES, FIXTURE_VERDICTS, copyDoc } from "./app-validate-cases.js";
import { backupDoc } from "./fixture-docs.js";
import { loadDoc, mulberry32 } from "./fst-commit-fuzz-util.js";
import { asRef } from "../lib/clock-types.js";
import { appWouldReject } from "../lib/app-validate.js";
import type { DescriptDocument, Tau } from "../lib/types.js";

const fixture = async (name: string): Promise<DescriptDocument> => (name === "ui-edit" ? loadDoc() : backupDoc(name));

/** One random change to one clip or component. */
function mutate(doc: DescriptDocument, rng: () => number): string {
  const pick = <T>(xs: T[]): T => xs[Math.floor(rng() * xs.length)];
  const d = doc as DescriptDocument & { restorableScenes?: DescriptDocument["sequenceScenes"] };
  const scene = pick([...d.compositions, ...d.compositions, ...(d.transcripts ?? []), ...(d.sequenceScenes ?? []), ...(d.restorableScenes ?? [])]);
  const t: Tau = pick(scene.timeline.superTau.taus);
  const a = t.audioSegment;
  const marks = (scene.timeline.noAudioTrack?.components ?? []) as { tauAnchor: { tauId: string; location: number }; offsetFromBaseTime: number; sortTiebreaker: number }[];
  const text = (f: (s: string) => string) => (t.text = { ...t.text, string: f(t.text.string) });
  const changes: Record<string, () => void> = {
    offset: () => a && (a.offset = asRef(Math.max(0, a.offset + (rng() - 0.5) * 0.5))),
    duration: () => a && (a.duration = Math.max(0, a.duration + (rng() - 0.5) * 0.5)),
    tinyDuration: () => a && (a.duration += (rng() - 0.5) * 1e-4),
    dash: () => text((s) => s.replace(" ", pick([" — ", "-", "… ", " 'n' ", "\u00a0", "\u200b", "/", "&", " 😀 "]))),
    strange: () => text((s) => s.replace(/\S+/, (w) => pick([`${w}é`, `"${w}"`, `${w}'`, `$${w}`, `${w}\u200b`, "日本", "...", `${w}_`]))),
    speed: () => a && (a.speed = pick([0.5, 1.5, 2])),
    blocked: () => (t.isBlocked = !t.isBlocked),
    video: () => a && (a.channels = "video"),
    markerMove: () => marks.length && (pick(marks).tauAnchor.location += pick([-3, -1, 1, 4])),
    markerOffset: () => marks.length && (pick(marks).offsetFromBaseTime += (rng() - 0.5) * 4),
    markerTie: () => marks.length && Object.assign(pick(marks), { tauAnchor: { ...pick(marks).tauAnchor } }),
    tiebreaker: () => marks.length && (pick(marks).sortTiebreaker = rng()),
    wordTag: () => {
      const al = doc.mediaLibrary.mediaRefs.find((r) => r.id === a?.mediaRefId)?.voiceover?.metadata?.alignment;
      const w = a && al?.find((x) => x.endTime > a.offset);
      if (w) w.tag = { category: "sound", label: "noise" };
    },
  };
  const name = pick(Object.keys(changes));
  changes[name]();
  return name;
}

describe.skipIf(!APP_BUNDLES)("the port and the app agree [needs DESCRIPT_APP_BUNDLES]", () => {
  it.each(Object.keys(FIXTURE_VERDICTS))("on %s", async (name) => {
    const doc = await fixture(name);
    const app = appVerdict(doc);
    expect(app).toBe(FIXTURE_VERDICTS[name]);
    if (app) expect(appWouldReject(doc)[0]).toContain(app.replace(/\.$/, ""));
    else expect(appWouldReject(doc)).toEqual([]);
  });

  it("on each case", { timeout: 170_000 }, async () => {
    const base = await backupDoc("116/116.debackup");
    const wrong: unknown[] = [];
    for (const c of CASES) {
      const doc = copyDoc(base);
      c.change(doc as never);
      const app = appVerdict(doc);
      const ours = appWouldReject(doc)[0];
      const start = c.app?.replace(/\.$/, "");
      if (c.app ? !(app?.startsWith(c.app) && ours?.startsWith(start!)) : app || ours) wrong.push({ case: c.name, expected: c.app, app, ours });
      await new Promise((r) => setImmediate(r));
    }
    expect(wrong).toEqual([]);
  });

  it("on random changes", { timeout: 170_000 }, async () => {
    const rounds = Number(process.env.ORACLE_ROUNDS ?? 40);
    const wrong: unknown[] = [];
    let rejected = 0;
    for (const name of ["120/120-full.debackup", "116/116.debackup"]) {
      const base = await backupDoc(name);
      for (let seed = 1; seed <= rounds; seed++) {
        const doc = copyDoc(base);
        const rng = mulberry32(seed);
        const change = mutate(doc, rng);
        const app = appVerdict(doc);
        const ours = appWouldReject(doc)[0];
        if (app) rejected++;
        if (!!app !== !!ours || (app && !ours.startsWith(app.replace(/\.$/, "")))) wrong.push({ name, seed, change, app, ours });
        if (seed % 10 === 0) await new Promise((r) => setImmediate(r));
      }
    }
    expect(wrong).toEqual([]);
    expect(rejected).toBeGreaterThan(rounds / 4); // the changes are not all harmless
  });
});
