/**
 * outbox-walk.ts — runs drawn at random over test/outbox-harness.ts: edits at any time, the line cut and back,
 * answers lost and posts doubled, saves that fail or land unheard, the page and the server started again.
 *
 * Alone, the document at the end is the one the same edits leave when nothing goes wrong. With somebody else's
 * edits between, every edit is in it or is held for the person to see, and none is gone without a word.
 */
import { heardApart, heardIn } from "../lib/fst/commands/heard.js";
import { capture } from "../lib/fst/commands/capture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { plus } from "../lib/clock-types.js";
import { splitSpot } from "../lib/fst/space-edits.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { shareTape, type Deed } from "../lib/fst/commands/command.js";
import { place } from "../lib/fst/commands/place.js";
import { shown, whyNotNow } from "../lib/fst/page-sync.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { ResolvedProject } from "../lib/types.js";
import { ask, today } from "./commands-harness.js";
import { asMade, digest, Remote, reordered, settledDoc, World, type SaveEnds } from "./outbox-harness.js";
import { parting } from "./undo-harness.js";
import { mulberry32 } from "./seeded-rng.js";

const MOVES = ["edit", "edit", "edit", "undo", "arrives", "arrives", "answers", "answers", "event", "event", "fetch", "fetch", "save", "save", "save fails", "save half", "times out", "times out, lost", "twice", "cut", "back", "tick", "tick", "reload tab", "restart", "health"] as const;
export type Move = (typeof MOVES)[number] | "foreign" | "refused";

export interface Told { edits: number; saved: number; held: number; undone: number }
/** Space put in or changed, or a clip split: no command does either (lib/fst/commands/command.ts). */
function room(p: ResolvedProject, rnd: () => number): { write: Extract<WriteRequest, { kind: "edit" }> } | null {
  const { composition: { name }, taus } = pick(rnd, p.compositions), t = pick(rnd, taus), a = t.audioSegment;
  if (!name || !a) return null;
  const seconds = rnd() < 0.3 ? 0 : 0.1 + rnd() * 2;
  let edit: FstEdit;
  if (!a.mediaRefId) edit = { op: "space", comp: name, at: { gap: t.id }, seconds };
  else if (rnd() < 0.5) edit = { op: "space", comp: name, at: { before: t.id }, seconds };
  else {
    const at = splitSpot(p, name, t.id, plus(a.offset, a.duration * rnd()));
    if (typeof at !== "number") return null;
    edit = { op: "split", comp: name, tauId: t.id, toSrcTime: at, ...(rnd() < 0.5 ? { space: seconds } : {}) };
  }
  try {
    applyEdits(p, buildFstEdits(p, edit));
  } catch {
    return null; // refused on the screen too
  }
  return { write: { kind: "edit", edit } };
}
const pick = <T>(rnd: () => number, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];

/** One run; throws what is wrong with it. */
export async function walk(start: ResolvedProject, seed: number, o: { foreign: boolean; steps?: number; otherKeys?: boolean }): Promise<Told> {
  const rnd = mulberry32(seed), remote = new Remote(settledDoc(start).doc);
  const w = new World(remote, o.otherKeys ? reordered : undefined);
  await w.settles();
  const moves: Move[] = [...MOVES, ...(o.foreign ? (["foreign", "foreign", "refused"] as const) : [])];
  /** what the page did, as it would have come out with nothing in the way */
  let ideal: ResolvedProject = resolveProject(JSON.parse(JSON.stringify(remote.doc)));
  const before: ResolvedProject[] = [];
  const made: string[] = [], undone = new Set<string>();
  const does = new Map<string, Exclude<ReturnType<typeof w.tab.box.waiting.at>, undefined>>();
  const theirs: Deed[] = [];
  const trail: string[] = [];
  const act = async (m: Move): Promise<void> => {
    switch (m) {
      case "edit": {
        const on = shown(w.tab.page), { page } = w.tab;
        if (!on || whyNotNow(page, true) !== null) return;
        // on a screen without an edit that still waits: what comes of both is not what comes of them in turn
        if (!o.foreign && ((page.at === "ahead" && page.apart) || page.at === "behind")) return;
        const a = rnd() < 0.25 ? room(on, rnd) : ask(on, rnd);
        if (!a) return;
        const { edit, body } = asMade(a.write), id = w.tab.edit(edit, body);
        if (id === null) return;
        made.push(id);
        if (!o.foreign && w.tab.box.waiting.length > 0) {
          before.push(ideal);
          ideal = today(ideal, a.write);
        }
        return;
      }
      case "undo": {
        const last = w.tab.box.last("p");
        if (!last || whyNotNow(w.tab.page, true) !== null) return;
        // without foreign edits its place in the ideal run is known: it is the newest one not taken back
        const did = w.tab.undo();
        if (did === null) return;
        undone.add(last.id);
        trail.push(`${did} ${last.id}`);
        if (!o.foreign) ideal = settledDoc(before.pop() ?? ideal);
        return;
      }
      case "arrives": return void (await w.arrives());
      case "answers": return void (await w.answers());
      case "event": return void w.tab.event();
      case "fetch": return void w.tab.fetchArrives();
      case "save": case "save fails": case "save half": case "refused": return void (await w.saves(({ save: "saved", "save fails": "fails", "save half": "half", refused: "refused" } as Record<string, SaveEnds>)[m]));
      case "times out": return w.timesOut(false);
      case "times out, lost": return w.timesOut(true);
      case "twice": return w.twice();
      case "cut": return w.cut();
      case "back": return w.back();
      case "tick": return void w.tab.tick(true);
      case "reload tab": return w.reloadTab();
      case "restart": return w.restarts();
      case "health":
        if (!w.server) return;
        w.server.health = w.server.health.ok ? { ok: false, reason: "expired" } : { ok: true };
        if (w.up) w.tab.box.health(w.server.health);
        return;
      case "foreign": {
        if (!w.server) return;
        const a = ask(w.server.project, rnd);
        if (!a || a.write.kind !== "edit") return;
        const c = capture(w.server.project, a.write, { page: "somebody", n: 1 }, []);
        if (c.is === "command") theirs.push(c.command.does);
        await w.server.foreign(buildFstEdits(w.server.project, a.write.edit));
        return;
      }
    }
  };
  try {
    for (let i = 0; i < (o.steps ?? 40); i++) {
      const m = pick(rnd, moves);
      trail.push(m);
      await act(m);
      await w.rest();
      for (const k of w.tab.box.kept) if (k.left !== "") does.set(k.id, k);
    }
    trail.push("settles");
    await w.settles();
    for (const k of w.tab.box.kept) does.set(k.id, k);
    laws();
  } catch (e) {
    throw new Error(`seed ${seed}: ${(e as Error).message}\n  ${trail.join(", ")}`, { cause: e });
  }
  const held = w.tab.box.heldBack;
  return { edits: made.length, saved: made.length - held.length, held: held.length, undone: undone.size };

  function laws(): void {
    const { server, tab } = w;
    if (!server) throw new Error("no server");
    const end = resolveProject(JSON.parse(JSON.stringify(remote.doc)));
    if (digest(remote.doc) !== digest(server.pipeline.session.doc)) throw new Error("what is saved is not what the server shows");
    if (tab.page.at !== "level" || digest(tab.screen!.doc) !== digest(remote.doc)) throw new Error(`the page (${tab.page.at}) does not show what is saved`);
    if (tab.box.waiting.length > 0) throw new Error("edits still wait");
    const held = new Set(tab.box.heldBack.map((k) => k.id));
    if (!o.foreign) {
      // under other names for the same document, one with no tape to be found by is asked about: never guessed
      // likewise after an undo the server made: by its History row, which can leave the clips in other pieces than
      // the document before the edit, the one on the page
      if ((o.otherKeys || trail.some((t) => t.startsWith("undone "))) && held.size > 0 && tab.box.heldBack.every((k) => !k.does)) return;
      if (held.size > 0) throw new Error(`held, with nobody else there: ${tab.box.heldBack.map((k) => `${k.id} ${k.op}: ${k.held?.error}`).join("; ")}`);
      const apart = heardApart(heardIn(end), heardIn(ideal));
      if (apart) throw new Error(`not what the same edits leave: ${apart}`);
      if (!o.otherKeys && parting(ideal, end)) throw new Error(`it sounds the same as those edits leave, and is not the same document: ${parting(ideal, end)}`);
      return;
    }
    // each edit neither held nor taken back is in it, unless a later one was over the same tape
    const all = made.flatMap((id) => does.get(id) ?? []);
    for (const [i, k] of all.entries()) {
      if (held.has(k.id) || undone.has(k.id) || !k.does || k.does.kind === "revert") continue;
      const later = [...all.slice(i + 1), ...tab.box.heldBack].some((l) => l !== k && l.does && k.does && shareTape(l.does, k.does, 0.05));
      if (later || theirs.some((t) => k.does && shareTape(t, k.does, 0.05))) continue;
      const at = place(end, k.does, undefined);
      if (at.is === "once") throw new Error(`${k.id} (${k.op}) was told as saved, and is not in the document`);
    }
  }
}

/** Many runs, added up. */
export async function walks(docs: readonly (readonly [string, ResolvedProject])[], seeds: number, o: Parameters<typeof walk>[2]): Promise<Told & { wrong: string[] }> {
  const t = { edits: 0, saved: 0, held: 0, undone: 0, wrong: [] as string[] };
  const { log, error } = console; // the pipeline's line for each edit, and each save that is made to fail
  console.log = console.error = () => {};
  try {
    for (let seed = 1; seed <= seeds; seed++) {
      try {
        const r = await walk(docs[seed % docs.length][1], seed, o);
        for (const k of ["edits", "saved", "held", "undone"] as const) t[k] += r[k];
      } catch (e) {
        t.wrong.push((e as Error).message);
      }
    }
  } finally {
    Object.assign(console, { log, error });
  }
  t.wrong.sort((a, b) => a.length - b.length);
  return t;
}
