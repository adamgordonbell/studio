/**
 * The walk (episode-walk.test.ts) with its edits drawn at random (lib/episode/walk-edits.ts, episode-walk-edits.ts). A step is one or
 * two edits, of any side, and then the command that makes the other side follow: `apply` for the draft,
 * `pull` for the composition. The laws (episode-walk-laws.ts) are asked after each.
 *
 * Wider, by hand (1400 is not walked): WALK_SEEDS=1000-1400 WALK_STEPS=3 npx vitest run test/episode-walk-random.test.ts
 * A seed that breaks a law is walked again without each of its steps, and the shortest walk is what is said.
 */
import { appendFileSync } from "node:fs";
import { beforeAll, describe, it } from "vitest";
import { findComp } from "../lib/comp-edits.js";
import { markersByTau } from "../lib/comp-roundtrip/pull.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { diffWords } from "../lib/text/word-diff.js";
import { unlabelledSource } from "../lib/episode/sources.js";
import { build, COMP, episode125, labelledSources, pull, takeNarrationOut, tausOf, withNarration, type Episode } from "./episode-walk-harness.js";
import { COMPOSITION, DRAFT, pick, type Rand, type Step } from "../lib/episode/walk-edits.js";
import { SEQUENCE } from "./episode-walk-edits.js";
import { twoConversations } from "./episode-shapes.js";
import { applyHeld, buildPlaysTheSame, everyReader, pullHeld, pullIsMinimal, recordTells } from "./episode-walk-laws.js";
import { mulberry32 } from "./seeded-rng.js";

const [FIRST, END = FIRST + 1] = (process.env.WALK_SEEDS ?? "1-5").split("-").map(Number);
const STEPS = Number(process.env.WALK_STEPS ?? 2);
const LOG = process.env.WALK_LOG;

/** What an edit did, line by line and clip by clip, for the message of a walk that breaks a law. */
function changeOf(before: Episode, after: Episode): string {
  const clips = (ep: Episode) => tausOf(ep.doc).map((t) => `${t.audioSegment ? `${t.audioSegment.offset.toFixed(2)}+${t.audioSegment.duration.toFixed(2)}` : "text"}${t.isBlocked ? " struck" : ""} "${t.text.string.trim()}"`);
  const marks = (ep: Episode) => { const rc = findComp(resolveProject(structuredClone(ep.doc)), COMP), by = markersByTau(rc); return rc.taus.flatMap((t) => (by.get(t.id) ?? []).map((m) => `marker "${m.text}" at ${m.location} of "${t.text.string.slice(0, 40)}"`)); };
  const diff = (a: string[], b: string[]) => (diffWords(a, b) ?? []).flatMap((h) => [`   @ after ${a[h.a0 - 1]?.slice(0, 60)}`, ...a.slice(h.a0, h.a1).map((x) => `   - ${x}`), ...b.slice(h.b0, h.b1).map((x) => `   + ${x}`)]);
  return [...diff(before.draft.split("\n\n"), after.draft.split("\n\n")), ...diff(clips(before), clips(after)), ...diff(marks(before), marks(after))].join("\n");
}

describe("an episode under edits drawn at random", () => {
  let guests: Episode, built: Episode, spread: Episode, unrecorded: Episode, record: (ep: Episode) => Episode;
  beforeAll(async () => {
    const e = await episode125();
    built = await build(e);
    guests = await build(await twoConversations());
    spread = SEQUENCE["spread a crosstalk"](built, () => 0);
    spread = { ...spread, draft: (await pull(spread)).draft };
    const doc = structuredClone(e.doc), put = takeNarrationOut(doc);
    unrecorded = await build({ doc, sources: labelledSources(e.sources), draft: e.draft });
    record = (ep) => (ep.voices || unlabelledSource(ep.sources) ? ep : withNarration(ep, put));
  });

  const draw = (from: Record<string, Step>, ep: Episode, r: Rand, did: string[]): Episode => {
    const name = pick(r, Object.keys(from)), after = from[name](ep, r);
    did.push(after === ep ? `(${name})` : `${name}\n${changeOf(ep, after)}\n`);
    return after;
  };
  async function step(ep: Episode, r: Rand, did: string[]): Promise<Episode> {
    const was = ep;
    const kind = r(), more = r() < 0.3;
    if (kind < 0.08) {
      ep = !ep.voices && !unlabelledSource(ep.sources) && r() < 0.6 ? (did.push("record the narration"), record(ep)) : draw(SEQUENCE, ep, r, did);
    } else {
      const own = kind < 0.54 ? DRAFT : COMPOSITION;
      ep = draw(own, ep, r, did);
      if (more) ep = draw(r() < 0.7 ? own : own === DRAFT ? COMPOSITION : DRAFT, ep, r, did);
    }
    // mostly the side that was edited is the one followed; the other way takes the edit back
    const follow = kind < 0.54 === r() < 0.85 ? "apply" : "pull";
    did.push(`=> ${follow}`);
    if (follow === "apply") {
      // a record there is, but for a sequence that was edited: `sync` carries it then
      const { after, refused } = await applyHeld(ep, ep.sources === was.sources ? was.draft : undefined);
      if (!refused) { did.push(`\n${changeOf(ep, after)}\n`); return after; }
      did.push(`refused (${refused[0].slice(0, 160)}), pulled`);
      if (LOG) appendFileSync(LOG, `REFUSED ${did.slice(did.lastIndexOf(";") + 1).map((x) => x.split("\n")[0]).join(", ")} :: ${refused.join(" / ").slice(0, 600)}\n`);
    }
    const pulled = await pullHeld(ep);
    if (ep.draft === was.draft && ep.sources === was.sources) await pullIsMinimal(was, ep, pulled);
    did.push(`\n${changeOf(ep, pulled)}\n`);
    if (!pulled.waits) return pulled;
    did.push("=> apply what waits");
    const { after, refused } = await applyHeld(pulled);
    if (refused) throw new Error(`what waits is refused: ${refused.join("; ")}`);
    return after;
  }
  /** Step n of a seed draws the same whatever came before it, so a step can be left out. */
  async function walk(seed: number, steps: readonly number[]): Promise<{ did: string[]; error?: Error }> {
    const [start, said] = seed % 7 === 3 ? [guests, "(two conversations, no bare line)"] : seed % 4 === 0 ? [unrecorded, "(no narration recorded)"] : seed % 4 === 1 ? [spread, "(a crosstalk spread)"] : [built, ""];
    let ep = start;
    const did: string[] = [said];
    try {
      for (const n of steps) {
        did.push(`${n}:`);
        ep = await step(ep, mulberry32(seed * 1000 + n), did);
        await everyReader(ep);
        did.push(";");
      }
      await buildPlaysTheSame(ep);
      did.push("the record:");
      await recordTells(ep, mulberry32(seed * 1000 + 999));
    } catch (e) {
      return { did, error: e instanceof Error ? e : new Error(String(e)) };
    }
    return { did };
  }

  for (let seed = FIRST; seed < END; seed++) {
    it(`seed ${seed}`, async () => {
      let steps = Array.from({ length: STEPS }, (_, i) => i), found = await walk(seed, steps);
      if (!found.error) return;
      for (const n of [...steps]) {
        const fewer = steps.filter((x) => x !== n), again = fewer.length ? await walk(seed, fewer) : { did: [] };
        if ("error" in again && again.error) { steps = fewer; found = again; }
      }
      const said = `seed ${seed}, steps ${steps.join(",")}: ${found.did.join(" ")}\n${found.error?.message}`;
      if (LOG) appendFileSync(LOG, `FAILED ${said}\n${found.error?.stack?.split("\n").filter((l) => / at /.test(l)).slice(0, 3).join("\n")}\n----\n`);
      throw new Error(said);
    }, 120_000);
  }
});
