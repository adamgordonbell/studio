/**
 * label-files.test.ts — which file is a track's labeling (lib/labels.ts `trackLabelFile`), and
 * what `ensureLabels` writes, adopts and prunes.
 *
 * A labeling is keyed by a recording and its words (`<slug>.<rec>-<words>`), so a track's mutes, trims and
 * moves change no key (test/label-edits.test.ts), and sequence twins (lib/sequence-twins.ts), which play the
 * same recordings with their own track scenes, share one file. A file made from only the words a track played,
 * as they were before 2026-12-24, is right while the track plays none that it lacks. The old name-keyed files
 * are adopted without a re-tile when they can only be one recording's.
 *
 * The fixture is ui-edit with a twin (test/ui-edit-twins.ts): "fresh roll" plays the same two
 * recordings uncut, so its tracks play words the original's do not. The tiler is stubbed (the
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
/** the stubbed tiler has none of the recording's sound kept */
let soundIsNew = false;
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
      if (soundIsNew && args.includes("--new-sound")) throw Object.assign(new Error("tile.py"), { status: 3 });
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
const { applyEdits } = await import("../lib/store/apply-edits.js");
const { patchRecordingEdit, recordedWordKey } = await import("../lib/recording-words.js");
const { resolveProject, sequenceLabel } = await import("../lib/doc-helpers.js");
const { trackMeta } = await import("../lib/audio/resolve-energy.js");
const { ensureLabels, labelsNeedPython, adoptLegacyLabels, pruneLabels, labelsAfterWords } = await import("../cli/ensure-labels.js");
const { currentLabels, labelNotes, labelsDirFor, LABELS_ROOT, CHECKOUT_LABELS, trackLabelFile, readTrackLabels, readTrackLabelsByName, labelWordList, recordedWords } = await import("../lib/labels.js");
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
    soundIsNew = false;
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
  /** the document with one of adam's words respelt, in the recording and so for both twins */
  function respell(doc: DescriptDocument): DescriptDocument {
    const p = resolveProject(structuredClone(doc), { scope: { sequenceRefIds: [origRef] } });
    const { t } = track(p, "adam");
    const w = t.formattedWords[10];
    return applyEdits(p, [patchRecordingEdit(t, new Map([[recordedWordKey(w), [{ ...w, bare: "zebra", formatted: "zebra" }]]]))]).doc;
  }
  /** the legacy pair as `ensureLabels` wrote it before files were keyed by recording + words */
  function writeLegacy(dir: string, p: ResolvedProject, name: string, marker = "legacy") {
    const { meta } = track(p, name);
    fs.writeFileSync(path.join(dir, `${name}.transcript.json`), JSON.stringify({ track: name, words: labelWordList(meta.words) }, null, 2));
    fs.writeFileSync(path.join(dir, `${name}.labels.json`), JSON.stringify({ labels: [{ kind: "word", w: marker, start: 0, end: 1e6 }] }));
  }

  describe("twins: each track's own labeling", () => {
    it("twins share one file however each is cut, tiled once from all of the recording's words", async () => {
      tiler = "tile-test";
      const dir = tmp();
      const orig = scoped(twins, origRef);
      const twin = scoped(twins, twinRef);
      expect(track(orig, "adam").meta.words.length).toBeLessThan(track(twin, "adam").meta.words.length);
      expect(fileOf(orig, "adam", dir).key.id).toBe(fileOf(twin, "adam", dir).key.id);

      await ensureLabels(orig, { fetcher, labelsDir: dir, quiet: true });
      await ensureLabels(twin, { fetcher, labelsDir: dir, quiet: true });
      expect(tiled.length).toBe(2);
      expect(keyedFiles(dir)).toHaveLength(2);
      for (const p of [orig, twin]) {
        const { t, meta } = track(p, "adam");
        expect(labelsNeedPython(p, { labelsDir: dir })).toEqual([]);
        // the stub records the word count it was tiled from
        expect(readTrackLabelsByName(p, "adam", dir)!.tilings!.recorded.words[0].w).toBe(String(recordedWords(t).length));
        expect(readTrackLabels(p, t, meta, dir)).toMatchObject({ state: "fresh", origin: { tiler: "tile-test" } });
      }
      // unscoped, the name can't say which twin: nothing is read rather than the wrong one's edits
      expect(readTrackLabelsByName(resolveProject(structuredClone(twins)), "adam", dir)).toBeNull();
      // and labelling both at once does the recording once
      tiled.length = 0;
      await ensureLabels(resolveProject(structuredClone(twins)), { fetcher, labelsDir: dir, quiet: true, force: true });
      expect(tiled.length).toBe(2);
    });

    on.sliceOnly("a word corrected in the recording makes its labels older; the re-tile leaves the others, and an undo finds the old one", async () => {
      const dir = tmp();
      await ensureLabels(scoped(twins, origRef), { fetcher, labelsDir: dir, quiet: true });
      const before = keyedFiles(dir);
      const edited = respell(twins);
      const old = fileOf(scoped(twins, twinRef), "adam", dir).file;
      for (const ref of [origRef, twinRef]) {
        expect(labelsNeedPython(scoped(edited, ref), { labelsDir: dir })).toEqual(["adam"]);
        expect(fileOf(scoped(edited, ref), "adam", dir)).toMatchObject({ state: "stale", file: old }); // what readers have until the re-tile
      }

      tiled.length = 0;
      await ensureLabels(scoped(edited, twinRef), { fetcher, labelsDir: dir, quiet: true });
      expect(tiled.map((x) => path.basename(x.out).split(".")[0])).toEqual(["adam"]);
      for (const ref of [origRef, twinRef]) expect(fileOf(scoped(edited, ref), "adam", dir).state).toBe("current");
      const after = keyedFiles(dir); // the superseded file stays for an undo
      expect(after).toHaveLength(3);
      expect(before.filter((f) => !after.includes(f))).toEqual([]);
      tiled.length = 0;
      await ensureLabels(scoped(twins, twinRef), { fetcher, labelsDir: dir, quiet: true }); // the edit undone
      expect(tiled).toEqual([]);
      // a month later nothing has gone back to it
      expect(pruneLabels(resolveProject(structuredClone(edited)), dir, undefined, Date.now() + 31 * 86_400_000)).toEqual([path.basename(old!)]);
    });

    on.sliceOnly("one made from the words a cut track plays is right for it, and is not pruned", async () => {
      const dir = tmp(), orig = scoped(twins, origRef);
      writeLegacy(dir, orig, "adam");
      const [stem] = adoptLegacyLabels(orig, dir);
      expect(stem).not.toBe(fileOf(orig, "adam", dir).key.stem);
      expect(fileOf(orig, "adam", dir)).toMatchObject({ state: "current", file: path.join(dir, `${stem}.labels.json`) });
      expect(fileOf(scoped(twins, twinRef), "adam", dir).state).toBe("stale"); // which plays words it lacks
      expect(pruneLabels(orig, dir, undefined, Date.now() + 31 * 86_400_000)).toEqual([]);
      // made again, it is made whole under the name that says so
      tiled.length = 0;
      await ensureLabels(orig, { fetcher, labelsDir: dir, quiet: true, force: true });
      const { key, file } = fileOf(orig, "adam", dir);
      expect(path.basename(file!)).toBe(`${key.stem}.labels.json`);
      expect(fileOf(scoped(twins, twinRef), "adam", dir).state).toBe("current");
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

      const respelt = scoped(respell(plain), origRef);
      const older = labelsOf(respelt, dir);
      expect(older).toMatchObject({ is: "older", why: "labels made from older words" });
      expect(older.tilings).toBeUndefined(); // nobody has them without asking for the older ones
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

  describe("after a saved edit of words", () => {
    const said = async (p: ResolvedProject, dir: string, from = fetcher) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await labelsAfterWords(p, "p-1", { fetcher: from, labelsDir: dir });
        return log.mock.calls.map((c) => String(c[0]).trim());
      } finally {
        log.mockRestore();
      }
    };

    on.sliceOnly("the labels it made old are made again, with what the filler pass said of the words that stayed", async () => {
      const dir = tmp(), p = scoped(plain, origRef), respelt = scoped(respell(plain), origRef);
      expect(await said(respelt, dir)).toEqual([]); // never labelled: nothing to refresh
      await ensureLabels(p, { fetcher, labelsDir: dir, quiet: true });
      expect(await said(p, dir)).toEqual([]);
      const { file } = fileOf(p, "adam", dir);
      const had = JSON.parse(fs.readFileSync(file!, "utf8"));
      Object.assign(had.labels[0], { imprint: 0.04, imprintOk: true });
      fs.writeFileSync(file!, JSON.stringify({ ...had, imprintVersion: "imp-v4" }));
      tiled.length = 0;
      expect(await said(respelt, dir)).toEqual(["Labels made again for the new words: adam"]);
      expect(tiled).toHaveLength(1);
      expect(fileOf(respelt, "adam", dir).state).toBe("current");
      expect(readTrackLabelsByName(respelt, "adam", dir)).toMatchObject({ origin: { imprint: undefined }, tilings: { recorded: { words: [{ imprint: 0.04, imprintOk: true }] } } });
    });

    on.sliceOnly("where that is not quick they are left, and the note says how long it takes", async () => {
      const dir = tmp(), p = scoped(plain, origRef), respelt = scoped(respell(plain), origRef);
      await ensureLabels(p, { fetcher, labelsDir: dir, quiet: true });
      const files = keyedFiles(dir);
      const note = /^⚠ adam: labels made from older words(.*) — run `descript label p-1` \(about \d+ min, or \d+ if it was not labelled on this machine in the last 30 days\)$/;
      soundIsNew = true;
      expect(await said(respelt, dir)).toEqual([expect.stringMatching(note)]);
      soundIsNew = false;
      expect(await said(respelt, dir, async () => "/no/such.audio")).toEqual([expect.stringMatching(note)]);
      expect(keyedFiles(dir)).toEqual(files);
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
      expect(readTrackLabelsByName(p, "adam", dir)!.tilings!.recorded.words[0].w).toBe("legacy");

      const res = await ensureLabels(p, { fetcher, labelsDir: dir, quiet: true, preferExisting: true });
      expect(tiled).toEqual([]);
      expect(res.retiled).toEqual([]);
      expect(fs.existsSync(path.join(dir, "adam.labels.json"))).toBe(false);
      const adam = fileOf(p, "adam", dir);
      expect(adam).toMatchObject({ state: "current", legacy: false });
      expect(path.basename(adam.file!)).toBe(`adam.${adam.key.rec}-${adam.words}.labels.json`);
      expect(fs.existsSync(adam.sidecar!)).toBe(true);
      expect(readTrackLabelsByName(p, "adam", dir)!.tilings!.recorded.words[0].w).toBe("legacy");
    });

    on.sliceOnly("over twins, one is current for the twin that plays only its words, and older for the other", async () => {
      const dir = tmp(), orig = scoped(twins, origRef), twin = scoped(twins, twinRef);
      writeLegacy(dir, orig, "adam");
      const each = () => [orig, twin].map((p) => fileOf(p, "adam", dir));
      expect(each()).toMatchObject([{ state: "current", legacy: true }, { state: "stale", legacy: true }]);
      expect(labelsNeedPython(twin, { labelsDir: dir })).toContain("adam");
      expect(adoptLegacyLabels(twin, dir)).toHaveLength(1);
      expect(each()).toMatchObject([{ state: "current", legacy: false }, { state: "stale", legacy: false }]);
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
      const q = resolveProject(respell(plain));
      expect(fileOf(q, "adam", dir)).toMatchObject({ state: "stale", legacy: true });
      expect(readTrackLabelsByName(q, "adam", dir)!.state).toBe("stale");
      expect(labelsNeedPython(q, { labelsDir: dir })).toEqual(["adam"]);
      await ensureLabels(q, { fetcher, labelsDir: dir, quiet: true, preferExisting: true });
      expect(tiled.map((x) => path.basename(x.out).split(".")[0])).toEqual(["adam"]);
      expect(fileOf(q, "adam", dir)).toMatchObject({ state: "current", legacy: false });
      expect(keyedFiles(dir).filter((f) => f.startsWith("adam."))).toEqual([fileOf(q, "adam", dir), fileOf(p, "adam", dir)].map((f) => path.basename(f.file!)).sort());
    });
  });
});
