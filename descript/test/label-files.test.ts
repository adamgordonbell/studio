/**
 * label-files.test.ts — which file is a track's labeling (lib/labels.ts `trackLabelFile`), and
 * what `ensureLabels` writes, adopts and prunes.
 *
 * A labeling is keyed by the track's recording and its words (`<slug>.<rec>-<words>`). Sequence
 * twins (lib/sequence-twins.ts) play the same recordings with their own track scenes: once their
 * words differ, each must keep its own file — when both shared `adam.labels.json`, every re-tile
 * of one twin made the other stale, and labelling ran again and again. The old name-keyed files
 * are adopted without a re-tile when they can only be one recording's.
 *
 * The fixture is ui-edit with a twin (test/ui-edit-twins.ts): "fresh roll" plays the same two
 * recordings uncut, so its tracks' words differ from the original's. The tiler is stubbed (the
 * Python call writes a one-tile labeling that records the words it was given), and so is the
 * ffmpeg decode; no audio is read.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tiled: { out: string; words: number }[] = [];
/** a store and a checkout's old folder of this file's own */
const stores = vi.hoisted(() => {
  const root = `${process.env.TMPDIR ?? "/tmp"}/label-stores-${process.pid}`;
  process.env.STUDIO_LABELS_DIR = `${root}/store`;
  process.env.STUDIO_CHECKOUT_LABELS_DIR = `${root}/checkout`;
  return root;
});
/** the version the stubbed tiler writes into its file; undefined: it says nothing, as before 2026-12-23 */
let tiler: string | undefined;
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  const execFileSync = ((cmd: string, args: string[] = []) => {
    if (cmd === "uv" && args[0] === "--version") return Buffer.from("uv 0.0.0");
    if (cmd === "ffmpeg") {
      fs.writeFileSync(args[args.length - 1], "RIFF");
      return Buffer.from("");
    }
    const o = args.indexOf("-o");
    if (o > 0) {
      const tx = JSON.parse(fs.readFileSync(args[o - 1], "utf8")) as { words: unknown[]; wordsHash: string };
      fs.writeFileSync(args[o + 1], JSON.stringify({ tiler, wordsHash: tiler && tx.wordsHash, labels: [{ kind: "word", w: `${tx.words.length}`, start: 0, end: 1e6 }] }));
      tiled.push({ out: args[o + 1], words: tx.words.length });
      return Buffer.from("");
    }
    throw new Error(`unexpected exec ${cmd} ${args.join(" ")}`);
  }) as typeof real.execFileSync;
  return { ...real, execFileSync };
});

const { EPISODES } = await import("./ui-edit-slice.js");
const { withTwin, TWIN } = await import("./ui-edit-twins.js");
const { resolveProject, sequenceLabel } = await import("../lib/doc-helpers.js");
const { trackMeta } = await import("../lib/audio/resolve-energy.js");
const { ensureLabels, labelsNeedPython, adoptLegacyLabels, pruneLabels } = await import("../cli/ensure-labels.js");
const { currentLabels, labelNotes, labelsDirFor, LABELS_ROOT, CHECKOUT_LABELS, trackLabelFile, readTrackLabels, readTrackLabelsByName, labelWordList } = await import("../lib/labels.js");
type DescriptDocument = import("../lib/types.js").DescriptDocument;
type ResolvedProject = import("../lib/types.js").ResolvedProject;

describe.each(EPISODES)("on %s", (_, on) => {
  let plain: DescriptDocument;
  let twins: DescriptDocument;
  let origRef: string;
  let twinRef: string;
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "label-files-"));
    dirs.push(d);
    return d;
  };
  let audioDir: string;
  const fetcher = async (guid: string) => {
    const f = path.join(audioDir, `${guid}.audio`);
    if (!fs.existsSync(f)) fs.writeFileSync(f, "audio");
    return f;
  };

  beforeAll(() => {
    plain = on.freshDoc();
    twins = withTwin(plain);
    const p = resolveProject(structuredClone(twins));
    twinRef = p.sequences.find((s) => sequenceLabel(s) === TWIN)!.mediaRef.id;
    origRef = p.sequences.find((s) => sequenceLabel(s) !== TWIN)!.mediaRef.id;
    audioDir = tmp();
  }, 60_000);
  afterAll(() => {
    for (const d of [...dirs, stores]) fs.rmSync(d, { recursive: true, force: true });
  });
  beforeEach(() => {
    tiled.length = 0;
    tiler = undefined;
  });

  const scoped = (doc: DescriptDocument, ref: string) => resolveProject(structuredClone(doc), { scope: { sequenceRefIds: [ref] } });
  const track = (p: ResolvedProject, name: string) => {
    const idx = p.tracks.findIndex((t, i) => trackMeta(p, t, i)?.name === name);
    return { t: p.tracks[idx], meta: trackMeta(p, p.tracks[idx], idx)! };
  };
  const fileOf = (p: ResolvedProject, name: string, dir: string) => {
    const { t, meta } = track(p, name);
    return trackLabelFile(p, t, meta, dir);
  };
  const keyedFiles = (dir: string) => fs.readdirSync(dir).filter((n) => /\.labels\.json$/.test(n)).sort();
  /** the twin's "adam" track with its words moved: its one (uncut) clip ends half way */
  function editTwinAdam(doc: DescriptDocument): DescriptDocument {
    const d = structuredClone(doc);
    const p = scoped(d, twinRef);
    const sceneId = track(p, "adam").t.scene.id;
    const taus = d.sequenceScenes!.find((s) => s.id === sceneId)!.timeline.superTau.taus;
    taus[taus.length - 1].audioSegment!.duration! /= 2;
    return d;
  }
  /** the legacy pair as `ensureLabels` wrote it before files were keyed by recording + words */
  function writeLegacy(dir: string, p: ResolvedProject, name: string, marker = "legacy") {
    const { meta } = track(p, name);
    fs.writeFileSync(path.join(dir, `${name}.transcript.json`), JSON.stringify({ track: name, words: labelWordList(meta.words) }, null, 2));
    fs.writeFileSync(path.join(dir, `${name}.labels.json`), JSON.stringify({ labels: [{ kind: "word", w: marker, start: 0, end: 1e6 }] }));
  }

  describe("twins: each track's own labeling", () => {
    it("twins whose words differ get a file each, and each stays current when the other is labelled", async () => {
      tiler = "tile-test";
      const dir = tmp();
      const orig = scoped(twins, origRef);
      const twin = scoped(twins, twinRef);
      // the fixture's twins play the same recordings with different cuts
      expect(fileOf(orig, "adam", dir).key.rec).toBe(fileOf(twin, "adam", dir).key.rec);
      expect(fileOf(orig, "adam", dir).key.id).not.toBe(fileOf(twin, "adam", dir).key.id);

      await ensureLabels(orig, { fetcher, labelsDir: dir, quiet: true });
      expect(tiled.length).toBe(2);
      await ensureLabels(twin, { fetcher, labelsDir: dir, quiet: true });
      expect(tiled.length).toBe(4);
      expect(keyedFiles(dir)).toHaveLength(4);
      // the old slot-per-name made these flip: labelling one twin staled the other
      expect(labelsNeedPython(scoped(twins, origRef), { labelsDir: dir })).toEqual([]);
      expect(labelsNeedPython(scoped(twins, twinRef), { labelsDir: dir })).toEqual([]);
      await ensureLabels(scoped(twins, origRef), { fetcher, labelsDir: dir, quiet: true });
      expect(tiled.length).toBe(4);

      // each reads its own: the stub records the word count it was tiled from
      for (const p of [orig, twin]) {
        const { t, meta } = track(p, "adam");
        expect(readTrackLabels(p, t, meta, dir)!.tiling!.words[0].w).toBe(String(meta.words.length));
        expect(readTrackLabelsByName(p, "adam", dir)!.tiling!.words[0].w).toBe(String(meta.words.length));
        expect(fileOf(p, "adam", dir).state).toBe("current");
        expect(readTrackLabels(p, t, meta, dir)).toMatchObject({ state: "fresh", origin: { tiler: "tile-test" } });
      }
      // unscoped, the name can't say which twin: nothing is read rather than the wrong one
      expect(readTrackLabelsByName(resolveProject(structuredClone(twins)), "adam", dir)).toBeNull();
    });

    on.sliceOnly("an edit to one twin's words stales only that twin; its re-tile leaves the others, and an undo finds the old one", async () => {
      const dir = tmp();
      await ensureLabels(scoped(twins, origRef), { fetcher, labelsDir: dir, quiet: true });
      await ensureLabels(scoped(twins, twinRef), { fetcher, labelsDir: dir, quiet: true });
      const before = keyedFiles(dir);
      const edited = editTwinAdam(twins);
      const twin = scoped(edited, twinRef);
      expect(labelsNeedPython(twin, { labelsDir: dir })).toEqual(["adam"]);
      expect(labelsNeedPython(scoped(edited, origRef), { labelsDir: dir })).toEqual([]);
      // until the re-tile, readers take the twin's own older file for that recording, marked stale
      const stale = fileOf(twin, "adam", dir);
      expect(stale.state).toBe("stale");
      expect(stale.file).toBe(fileOf(scoped(twins, twinRef), "adam", dir).file);

      tiled.length = 0;
      await ensureLabels(twin, { fetcher, labelsDir: dir, quiet: true });
      expect(tiled.map((x) => path.basename(x.out).split(".")[0])).toEqual(["adam"]);
      expect(fileOf(twin, "adam", dir).state).toBe("current");
      // the superseded file stays for an undo; the original twin's are untouched
      const after = keyedFiles(dir);
      expect(after).toHaveLength(5);
      expect(after).toContain(path.basename(fileOf(scoped(edited, origRef), "adam", dir).file!));
      expect(fileOf(scoped(edited, origRef), "adam", dir).state).toBe("current");
      expect(before.filter((f) => !after.includes(f))).toEqual([]);
      tiled.length = 0;
      await ensureLabels(scoped(twins, twinRef), { fetcher, labelsDir: dir, quiet: true }); // the edit undone
      expect(tiled).toEqual([]);
      // a month later nothing has gone back to it
      expect(pruneLabels(resolveProject(structuredClone(edited)), dir, undefined, Date.now() + 31 * 86_400_000)).toEqual([path.basename(stale.file!)]);
    });

    on.sliceOnly("a file another version of the tiler made is used, and named", async () => {
      const dir = tmp();
      const p = scoped(plain, origRef);
      const label = (o = {}) => ensureLabels(p, { fetcher, labelsDir: dir, quiet: true, ...o });
      expect((await label()).oldTiler).toEqual([]);
      expect((await label()).oldTiler).toEqual([]);
      const index = path.join(dir, "index.json");
      fs.writeFileSync(index, fs.readFileSync(index, "utf8").replace(/"tiler": "[^"]+"/, '"tiler": "tile-v0"'));
      tiled.length = 0;
      expect([(await label()).oldTiler.length, tiled.length]).toEqual([1, 0]);
      fs.rmSync(index); // written before the version was
      expect([(await label()).oldTiler.length, tiled.length]).toEqual([2, 0]);
      expect((await label({ force: true })).oldTiler).toEqual([]);
      tiler = "tile-v0"; // the file says so itself, whatever became of the index
      await label({ force: true });
      fs.rmSync(index);
      expect((await label()).oldTiler.length).toBe(2);
    });

    on.sliceOnly("twins whose words are the same share one file, tiled once", async () => {
      // the twin's adam scene cut exactly as the original's
      const d = structuredClone(twins);
      const orig = scoped(d, origRef);
      const twin = scoped(d, twinRef);
      const from = d.sequenceScenes!.find((s) => s.id === track(orig, "adam").t.scene.id)!;
      const to = d.sequenceScenes!.find((s) => s.id === track(twin, "adam").t.scene.id)!;
      to.timeline.superTau.taus = structuredClone(from.timeline.superTau.taus);
      const dir = tmp();
      await ensureLabels(scoped(d, origRef), { fetcher, labelsDir: dir, quiet: true });
      await ensureLabels(scoped(d, twinRef), { fetcher, labelsDir: dir, quiet: true });
      expect(tiled.map((x) => path.basename(x.out).split(".")[0]).sort()).toEqual(["adam", "don", "don"]);
      expect(fileOf(scoped(d, origRef), "adam", dir).file).toBe(fileOf(scoped(d, twinRef), "adam", dir).file);
    });
  });

  describe("a track's labels to work something out from", () => {
    const labelsOf = (p: ResolvedProject, dir: string) => {
      const { t, meta } = track(p, "adam");
      return currentLabels(p, t, meta, dir);
    };

    on.sliceOnly("are today's, or the reason why not: none, older words, no use", async () => {
      const dir = tmp(), p = scoped(plain, origRef);
      expect(labelsOf(p, dir)).toEqual({ is: "missing", why: "no labels" });
      expect(labelNotes(p, dir)).toEqual(['"adam": no labels', '"don": no labels']);
      await ensureLabels(p, { fetcher, labelsDir: dir, quiet: true });
      expect(labelsOf(p, dir)).toMatchObject({ is: "current" });
      expect(labelNotes(p, dir)).toEqual([]);

      const { t } = track(p, "adam");
      const { applyEdits } = await import("../lib/store/apply-edits.js");
      const { patchRecordingEdit, recordedWordKey } = await import("../lib/recording-words.js");
      const w = t.formattedWords[10];
      const respelt = applyEdits(p, [patchRecordingEdit(t, new Map([[recordedWordKey(w), [{ ...w, bare: "zebra", formatted: "zebra" }]]]))]);
      const older = labelsOf(respelt, dir);
      expect(older).toMatchObject({ is: "older", why: "labels made from older words" });
      expect(older.tiling).toBeUndefined(); // nobody has them without asking for the older ones
      expect(labelNotes(respelt, dir)).toEqual(['"adam": labels made from older words']);

      const { file } = fileOf(p, "adam", dir);
      fs.writeFileSync(file!, JSON.stringify({ labels: [{ kind: "word", w: "x", start: 0, end: 5 }] }));
      expect(labelsOf(p, dir)).toMatchObject({ is: "unusable", why: expect.stringMatching(/^labels cover 0–0:05 of/) });
    });

    on.sliceOnly("made in a checkout before there was one store are read, and copied to it", async () => {
      const p = scoped(plain, origRef), dir = labelsDirFor("p-1"), old = path.join(CHECKOUT_LABELS, "p-1");
      expect(dir).toBe(path.join(LABELS_ROOT, "p-1"));
      await ensureLabels(p, { fetcher, labelsDir: old, quiet: true });
      fs.writeFileSync(path.join(old, "trim-candidates-x.json"), "{}");
      const had = fs.readdirSync(old).filter((f) => !f.startsWith("."));
      expect(labelsOf(p, dir)).toMatchObject({ is: "current" });
      expect(fileOf(p, "adam", dir).file!.startsWith(old)).toBe(true);

      tiled.length = 0;
      await ensureLabels(p, { fetcher, projectId: "p-1", quiet: true, preferExisting: true });
      expect(tiled).toEqual([]);
      expect(fileOf(p, "adam", dir).file!.startsWith(dir)).toBe(true);
      expect(fs.readdirSync(dir).filter((f) => !f.startsWith(".")).sort()).toEqual([...had].sort());
      expect(fs.readdirSync(old).filter((f) => !f.startsWith("."))).toEqual(had); // nothing is taken away
    });
  });

  describe("old name-keyed files (<slug>.labels.json)", () => {
    on.sliceOnly("a single-sequence project's are current as they are, and ensureLabels renames them without a re-tile", async () => {
      const dir = tmp();
      const p = resolveProject(structuredClone(plain));
      writeLegacy(dir, p, "adam");
      writeLegacy(dir, p, "don");
      expect(labelsNeedPython(p, { labelsDir: dir })).toEqual([]);
      expect(fileOf(p, "adam", dir)).toMatchObject({ state: "current", legacy: true });
      expect(readTrackLabelsByName(p, "adam", dir)!.state).toBe("unknown-origin"); // the right words, and no word of what tiled them
      expect(readTrackLabelsByName(p, "adam", dir)!.tiling!.words[0].w).toBe("legacy");

      const res = await ensureLabels(p, { fetcher, labelsDir: dir, quiet: true, preferExisting: true });
      expect(tiled).toEqual([]);
      expect(res.retiled).toEqual([]);
      expect(fs.existsSync(path.join(dir, "adam.labels.json"))).toBe(false);
      const adam = fileOf(p, "adam", dir);
      expect(adam).toMatchObject({ state: "current", legacy: false });
      expect(path.basename(adam.file!)).toBe(`${adam.key.stem}.labels.json`);
      expect(fs.existsSync(adam.sidecar!)).toBe(true);
      expect(readTrackLabelsByName(p, "adam", dir)!.tiling!.words[0].w).toBe("legacy");
    });

    on.sliceOnly("over twins, the old file goes to the twin whose words it holds; the other is not current", async () => {
      const dir = tmp();
      const twin = scoped(twins, twinRef);
      writeLegacy(dir, twin, "adam");
      const orig = scoped(twins, origRef);
      // the original twin may read it (same recording) but it is not its labeling
      expect(fileOf(orig, "adam", dir)).toMatchObject({ state: "stale", legacy: true });
      expect(labelsNeedPython(orig, { labelsDir: dir })).toContain("adam");
      expect(fileOf(twin, "adam", dir)).toMatchObject({ state: "current", legacy: true });

      expect(adoptLegacyLabels(orig, dir)).toEqual([fileOf(twin, "adam", dir).key.stem]);
      expect(fileOf(twin, "adam", dir)).toMatchObject({ state: "current", legacy: false });
      expect(fileOf(orig, "adam", dir).state).toBe("stale");
    });

    on.sliceOnly("a name two recordings share is neither read nor adopted", async () => {
      // rename don's voice to adam: two "adam" tracks, on different recordings
      const d = structuredClone(plain);
      const p0 = resolveProject(structuredClone(d));
      const donSpeaker = track(p0, "don").meta.speakerId;
      for (const v of d.voices ?? []) if (v.id === donSpeaker || v.speakerId === donSpeaker) v.name = "adam";
      const p = resolveProject(d);
      const dir = tmp();
      fs.writeFileSync(path.join(dir, "adam.labels.json"), JSON.stringify({ labels: [{ kind: "word", w: "whose?", start: 0, end: 1e6 }] }));
      fs.writeFileSync(path.join(dir, "adam.transcript.json"), JSON.stringify({ track: "adam", words: [] }));
      for (const [idx, t] of p.tracks.entries()) {
        const meta = trackMeta(p, t, idx)!;
        expect(meta.name).toBe("adam");
        expect(readTrackLabels(p, t, meta, dir)).toBeNull();
        expect(trackLabelFile(p, t, meta, dir).file).toBeNull();
      }
      expect(adoptLegacyLabels(p, dir)).toEqual([]);
      expect(fs.existsSync(path.join(dir, "adam.labels.json"))).toBe(true);
    });

    on.sliceOnly("nor one whose old index says it was tiled from another recording", () => {
      const dir = tmp();
      const p = resolveProject(structuredClone(plain));
      writeLegacy(dir, p, "adam");
      const audio = "/x/.labels/.audio-cache/0badf00d-0000-4000-8000-000000000000.audio-1-2.wav";
      fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ tracks: [{ name: "adam", slug: "adam", audio, file: "adam.labels.json", words: 1 }] }));
      expect(fileOf(p, "adam", dir).file).toBeNull();
      expect(adoptLegacyLabels(p, dir)).toEqual([]);
    });

    on.sliceOnly("a stale one is adopted under the words it was made from, then replaced by the re-tile", async () => {
      const dir = tmp();
      const p = resolveProject(structuredClone(plain));
      writeLegacy(dir, p, "adam");
      writeLegacy(dir, p, "don");
      // the words move after the old labeling was made
      const d = structuredClone(plain);
      const sceneId = track(p, "adam").t.scene.id;
      const taus = d.sequenceScenes!.find((s) => s.id === sceneId)!.timeline.superTau.taus;
      taus.splice(taus.length - 1, 1);
      const q = resolveProject(d);
      expect(fileOf(q, "adam", dir)).toMatchObject({ state: "stale", legacy: true });
      expect(readTrackLabelsByName(q, "adam", dir)!.state).toBe("stale");
      expect(labelsNeedPython(q, { labelsDir: dir })).toEqual(["adam"]);
      await ensureLabels(q, { fetcher, labelsDir: dir, quiet: true, preferExisting: true });
      expect(tiled.map((x) => path.basename(x.out).split(".")[0])).toEqual(["adam"]);
      expect(fileOf(q, "adam", dir)).toMatchObject({ state: "current", legacy: false });
      const current = [`${fileOf(q, "adam", dir).key.stem}.labels.json`, `${fileOf(q, "don", dir).key.stem}.labels.json`];
      expect(keyedFiles(dir)).toEqual([...current, `${fileOf(p, "adam", dir).key.stem}.labels.json`].sort());
    });
  });
});
