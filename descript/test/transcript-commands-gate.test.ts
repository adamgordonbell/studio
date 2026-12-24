/**
 * The commands that write transcript words, each run whole through the real store and its save
 * gate, with only the transport and the login replaced: `replace-sequence-transcript`,
 * `carry-transcript`, `insert-words`, `repair-timings`. The drift here is a pinned layer's: the
 * words change under it and its text stays as it was, which the app rejects the document for. The
 * store keeps a layer's text true, so its refresh is made to miss layers here, as a bug in it would.
 */
import { asRef } from "../lib/clock-types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const transport = vi.hoisted(() => ({ load: vi.fn(), commit: vi.fn() }));
vi.mock("../lib/transport/fetch.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/fetch.js")>()), createBackup: transport.load }));
vi.mock("../lib/transport/projects.js", async (orig) => ({ ...(await orig<typeof import("../lib/transport/projects.js")>()), editProjectInPlace: transport.commit }));
/** What the save gate finds beside what is really there. */
const gate = vi.hoisted(() => ({ finds: [] as string[] }));
vi.mock("../lib/save-gate.js", async (orig) => {
  const real = await orig<typeof import("../lib/save-gate.js")>();
  const more = (message: string) => ({ by: "structure", key: message, message, policy: "new" }) as const;
  return { ...real, saveGate: (...a: Parameters<typeof real.saveGate>) => [...real.saveGate(...a), ...gate.finds.map(more)] };
});
vi.mock("../lib/store/clip-text.js", async (orig) => {
  const real = await orig<typeof import("../lib/store/clip-text.js")>();
  const refreshClips: typeof real.refreshClips = (doc, ...rest) => real.refreshClips({ ...doc, pinScenes: [] }, ...rest);
  return { ...real, refreshClips };
});
vi.mock("../cli/shared.js", async (orig) => ({
  ...(await orig<typeof import("../cli/shared.js")>()),
  resolveProjectId: async () => ({ jwt: "", projectId: "p" }),
}));
vi.stubEnv("FST_CHAIN_DIR", ""); // no real episode's data.toml is read
vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });

import { appWouldReject } from "../lib/app-validate.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { shared } from "./shared-docs.js";
import { tierRolledUp } from "./ui-edit-slice.js";
import { ourCommands } from "./our-files.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-gate-"));
const argv = process.argv;
let printed: string[];
let exits: unknown[];
const out = () => printed.join("\n");

beforeEach(() => {
  printed = [];
  exits = [];
  gate.finds = [];
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
  vi.spyOn(process, "exit").mockImplementation(((code: unknown) => {
    exits.push(code);
    if (exits.length === 1) throw new Error("ended");
  }) as never);
  transport.load.mockReset();
  transport.commit.mockReset().mockResolvedValue({ newHeadRef: "h2", newServerIndex: 2 });
});
afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

const file = (name: string, text: string) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  return p;
};

type Word = ResolvedProject["tracks"][number]["formattedWords"][number];
/** Words of one track a while in, plain ones, with a pause of a second or more before the last. */
function stretch(p: ResolvedProject) {
  const track = p.tracks[0];
  const w = track.formattedWords;
  const alone = (x: Word) => p.tracks.slice(1).every((t) => t.formattedWords.every((o) => o.endTime < x.startTime - 1 || o.startTime > x.endTime + 1));
  const i = w.findIndex((x, n) => n > 20 && x.startTime - w[n - 1].endTime > 1 && [1, 2, 3, 4].every((k) => /^[a-z]{3,}$/.test(w[n - k].bare) && alone(w[n - k])) && alone(x));
  expect(i).toBeGreaterThan(0);
  return { track, words: w.slice(i - 4, i + 1) };
}

/** The document with a layer over `from`–`to` of the track. */
function withLayer(p: ResolvedProject, mediaRefId: string, from: number, to: number): DescriptDocument {
  const comp = p.doc.compositions.find((c) => c.name === COMP)!;
  const doc = applyEdits(p, [{ type: "addAudioPin", compositionId: comp.id, anchorTauId: comp.timeline.superTau.taus[0].id, mediaRefId, offset: asRef(from), duration: to - from }]).doc;
  expect(appWouldReject(doc).filter((r) => r.includes("pin"))).toEqual([]); // valid as loaded
  return doc;
}

interface Scene { doc: DescriptDocument; args: string[] }
/** Each command with an edit that changes the words under a layer, or the same edit with no layer. */
const COMMANDS: Record<string, { apply: string[]; dry: string[]; scene: (layer: boolean) => Scene }> = {
  "replace-sequence-transcript": {
    apply: [], dry: ["--dry-run"],
    scene: (layer) => {
      const p = tierRolledUp();
      const { track, words } = stretch(p);
      const target = words[1];
      const seq = p.sequences[0];
      let changed = 0;
      const said = seq.formattedWords.map((w) => (w.bare === target.bare && !changed && Math.abs(w.endTime - w.startTime - (target.endTime - target.startTime)) < 1e-6 ? (changed++, { ...w, formatted: "zebra" }) : w));
      expect(changed).toBe(1);
      return { doc: layer ? withLayer(p, track.mediaRef.id, words[0].startTime - 0.01, words[3].endTime + 0.01) : p.doc, args: ["p", file("clean.md", renderFormattedWords(said))] };
    },
  },
  "carry-transcript": {
    apply: [], dry: ["--dry-run"],
    scene: (layer) => {
      const p = tierRolledUp();
      const { track, words } = stretch(p);
      const source = applyEdits(p, [setTrackWordsEdit(track, track.formattedWords.map((w) => (w.startTime === words[1].startTime ? { ...w, bare: "zebra", formatted: "zebra" } : w)))]);
      return { doc: layer ? withLayer(p, track.mediaRef.id, words[0].startTime - 0.01, words[3].endTime + 0.01) : p.doc, args: ["p", "--from", file("source.json", JSON.stringify(source.doc))] };
    },
  },
  "insert-words": {
    apply: ["--apply"], dry: [],
    scene: (layer) => {
      const p = tierRolledUp();
      const { track, words } = stretch(p);
      const start = words[4].startTime - 0.6;
      return { doc: layer ? withLayer(p, track.mediaRef.id, words[0].startTime - 0.01, words[4].endTime + 0.01) : p.doc, args: ["p", file("plan.json", JSON.stringify({ [track.scene.name!]: [{ word: "hello", start, end: start + 0.3 }] }))] };
    },
  },
  "repair-timings": {
    apply: [], dry: ["--dry-run"],
    scene: (layer) => {
      const p0 = tierRolledUp();
      const { track, words } = stretch(p0);
      // the four words before the pause packed into a twentieth of a second
      const at = words[0].startTime;
      const packed = track.formattedWords.map((w) => {
        const k = words.slice(0, 4).findIndex((x) => x.startTime === w.startTime);
        return k < 0 ? w : { ...w, startTime: at + k * 0.0125, endTime: at + (k + 1) * 0.0125 } as Word;
      });
      const p = applyEdits(p0, [
        setTrackWordsEdit(track, packed),
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: p0.sequences[0].mediaRef.id },
      ]);
      return { doc: layer ? withLayer(p, track.mediaRef.id, at - 0.01, at + 0.06) : p.doc, args: ["p"] };
    },
  },
};

const NAMES = Object.keys(COMMANDS);
const scene = (name: string, layer: boolean): Scene => shared(`${name}:${layer}`, () => COMMANDS[name].scene(layer), (s) => [s.doc]);

const FILES = ourCommands("cli/replace-sequence-transcript.ts", "cli/carry-transcript.ts", "cli/insert-words.ts", "cli/repair-timings.ts");
async function run(name: string, doc: DescriptDocument, args: string[]) {
  transport.load.mockResolvedValue({ doc: structuredClone(doc), project: { id: "p", name: "fixture" }, headRef: "h1", serverIndex: 1 });
  process.argv = ["node", FILES.path(name), ...args];
  await FILES.load(name);
  await vi.waitFor(() => expect(exits.length > 0 || /dry run: nothing saved|Committed to|Saved to/.test(out())).toBe(true), { timeout: 60_000 });
}

describe.each(NAMES)("%s", (name) => {
  const c = COMMANDS[name];

  it("new drift is refused, --force or not: exit 1, the clip named, nothing committed", async () => {
    const { doc, args } = scene(name, true);
    await run(name, doc, [...args, ...c.apply, "--force"]);
    expect(out()).toMatch(/✗ Scene "[^"]+" tau \w+: text\/alignment drift/);
    expect(out()).toContain("Not saved: 1 new text/alignment drift issue(s)");
    expect(exits[0]).toBe(1);
    expect(transport.commit).not.toHaveBeenCalled();
  }, 90_000);

  it("a dry run asks the save gate: exit 1 on what it finds, nothing committed", async () => {
    gate.finds = ["a rule: two clips have one id"];
    const { doc, args } = scene(name, false);
    await run(name, doc, [...args, ...c.dry]);
    expect(out()).toMatch(/two clips have one id[\s\S]*the save would be refused/);
    expect(exits[0]).toBe(1);
    expect(transport.commit).not.toHaveBeenCalled();
  }, 90_000);

  it("--force saves past what the gate finds, and lists it", async () => {
    gate.finds = ["a rule: two clips have one id"];
    const { doc, args } = scene(name, false);
    await run(name, doc, [...args, ...c.apply, "--force"]);
    expect(out()).toMatch(/Validation warnings \(--force\): 1 errors skipped\n\s+a rule: two clips have one id/);
    expect(transport.commit).toHaveBeenCalledOnce();
  }, 90_000);
});

// the ending the four share (finishWordsEdit), through one of them
it("a problem the project already had does not stop a save", async () => {
  const c = COMMANDS["insert-words"];
  const { doc: clean, args } = scene("insert-words", false);
  const doc = structuredClone(clean);
  // two effects with one id, and a speaker that is not there
  const effect = { id: "twin", type: "com.superpowered.limiter", keyframes: [], isDisabled: false };
  doc.sequenceScenes![0].effects = [effect, structuredClone(effect)] as never;
  doc.compositions[0].timeline.superTau.taus[0].defaultSpeaker = { speakerId: "nobody" };
  await run("insert-words", doc, [...args, ...c.apply]);
  expect(out()).toContain("clean: no new structural errors");
  expect(transport.commit).toHaveBeenCalledOnce();
}, 90_000);

it("insert-words with one word it cannot place says why, saves the others, and exits 3", async () => {
  const { doc, args } = scene("insert-words", false);
  const plan = JSON.parse(fs.readFileSync(args[1], "utf8")) as Record<string, { word: string; start: number; end: number }[]>;
  const [track, [word]] = Object.entries(plan)[0];
  await run("insert-words", doc, ["p", file("half.json", JSON.stringify({ [track]: [word, { ...word, word: "?!" }] })), "--apply"]);
  expect(out()).toMatch(/✗ file \S+ \S+ "\?!"; no place: no letters in it/);
  expect(out()).toMatch(/\+ \S+ \S+ "hello"/);
  expect(out()).toContain("1 word(s) go in, 1 with no place.");
  await vi.waitFor(() => expect(process.exitCode).toBe(3));
  process.exitCode = undefined;
  expect(transport.commit).toHaveBeenCalledOnce();
}, 90_000);
