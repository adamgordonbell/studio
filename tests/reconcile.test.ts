import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  compositionWords,
  runReconcile,
  alignWords,
  charRatio,
  lineDiff,
  parseReconcileArgs,
  reconcileScript,
  timedWords,
  ReconcileError,
  type TimedWord,
} from "../src/tools/reconcile";
import { parse } from "../src/compiler/parse";
import { extractSpokenWords, normalizeWord } from "../src/compiler/sync";
import { videoHash } from "../src/lib/cache";
import { getOutDir } from "../src/paths";

/** A transcript that says these words, one every 500 ms */
function said(text: string, startMs = 1000, gapMs = 500): TimedWord[] {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => ({ text: w, startMs: startMs + i * gapMs }));
}

/** The words a script speaks, as a transcript (the transcript the script was written against) */
function transcriptOf(script: string): TimedWord[] {
  return said(extractSpokenWords(script).join(" "));
}

const HEADER = "VIDEO host.mp4\n\n> theme tiktok\n\n";

describe("reconcile: aligning words", () => {
  it("finds deletions, insertions and unchanged runs", () => {
    const blocks = alignWords(["a", "b", "c", "d"], ["a", "c", "x", "d"]);
    expect(blocks.map((b) => b.type)).toEqual(["equal", "delete", "equal", "insert", "equal"]);
  });

  it("treats a one-for-one swap of a few words as a hearing difference, not an edit", () => {
    const blocks = alignWords(["we", "use", "Kubernetes", "here"], ["we", "use", "Kubernets", "here"]);
    expect(blocks.map((b) => b.type)).toEqual(["equal", "same", "equal"]);
  });

  it("treats a one-for-one swap of different words as an edit (a re-recorded take)", () => {
    expect(alignWords(["a", "small", "page", "backed"], ["a", "small", "app", "backed"]).map((b) => b.type)).toEqual([
      "equal",
      "replace",
      "equal",
    ]);
    const old = ["And", "the", "approval", "is", "an"];
    const now = ["And", "then", "I", "have", "an"];
    expect(alignWords(old, now).map((b) => b.type)).toEqual(["equal", "replace", "equal"]);
    expect(alignWords(["Docker", "Compose"], ["Dakar", "Compose"]).map((b) => b.type)).toEqual(["same", "equal"]);
  });

  it("treats a merge whose letters mostly agree as a hearing difference", () => {
    const blocks = alignWords(["Adam", "Gordon", "Bell", "here"], ["Adam", "Gord-Bell.", "here"]);
    expect(blocks.map((b) => b.type)).toEqual(["equal", "same", "equal"]);
    expect(charRatio("gordonbell", "gordbell")).toBeGreaterThan(0.6);
  });

  it("treats different words of a different count as a replacement", () => {
    const blocks = alignWords(["I'm", "gonna", "run"], ["I'm", "going", "to", "run"]);
    expect(blocks.map((b) => b.type)).toEqual(["equal", "replace", "equal"]);
  });

  it("does not take a long run of different words for a hearing difference", () => {
    const old = "one two three four five six seven eight".split(" ");
    const now = "alpha beta gamma delta epsilon zeta eta theta".split(" ");
    expect(alignWords(old, now).map((b) => b.type)).toEqual(["replace"]);
  });
});

describe("reconcile: rewriting the script", () => {
  it("is a no-op against the transcript the script matches, hearing differences included", () => {
    const script = HEADER + "Hey I'm **Adam Gordon Bell** here in **Denver** today\n> [1]: name-card\n> [2]: slide 2\n";
    const same = reconcileScript(script, transcriptOf(script));
    expect(same.changed).toBe(false);
    expect(same.script).toBe(script);

    const heard = reconcileScript(script, said("Hey I'm Adam Gord-Bell. here in Denver, today"));
    expect(heard.changed).toBe(false);
    expect(heard.script).toBe(script);
    expect(heard.stats.heard).toBe(2);
    expect(heard.notes.map((n) => n.kind)).toEqual(["heard"]);
  });

  it("removes cut words and keeps the anchors and cues on the words that remain", () => {
    const script =
      HEADER + "Hey I'm **Adam** here in Denver today and **then** it failed\n> [1]: name-card\n> [2]: click\n";
    const { script: out, changed, notes } = reconcileScript(script, said("Hey I'm Adam in Denver and then it failed"));
    expect(changed).toBe(true);
    expect(out).toBe(HEADER + "Hey I'm **Adam** in Denver and **then** it failed\n> [1]: name-card\n> [2]: click\n");
    expect(notes.filter((n) => n.kind !== "heard")).toEqual([]);
  });

  it("writes new words where they are said, outside the anchors around them", () => {
    const script = HEADER + "Hey I'm **Adam** here in **Denver** today\n> [1]: name-card\n> [2]: slide 2\n";
    const { script: out, notes } = reconcileScript(script, said("Well Hey I'm Adam right here in Denver today folks"));
    expect(out).toBe(
      HEADER + "Well Hey I'm **Adam** right here in **Denver** today folks\n> [1]: name-card\n> [2]: slide 2\n",
    );
    expect(notes.filter((n) => n.kind === "new-words").map((n) => n.text)).toEqual([
      expect.stringContaining('"Well"'),
      expect.stringContaining('"right"'),
      expect.stringContaining('"folks"'),
    ]);
  });

  it("puts words said in place of a cut word where it was, not inside its neighbour's anchor", () => {
    const script = HEADER + "Hey I'm **Adam** gonna go to **Denver**\n> [1]: name-card\n> [2]: slide 2\n";
    const { script: out } = reconcileScript(script, said("Hey I'm Adam going to go to Denver"));
    expect(out).toBe(HEADER + "Hey I'm **Adam** going to go to **Denver**\n> [1]: name-card\n> [2]: slide 2\n");
  });

  it("drops the cue on an anchor whose word was cut and reports it rather than moving it", () => {
    const script =
      HEADER +
      "Hey I'm **Adam** here in **Denver** today and **then** it failed\n> [1]: name-card\n> [2]: slide 2\n> [3]: click\n";
    const { script: out, notes } = reconcileScript(
      script,
      said("Hey I'm Adam here in today and then it failed"),
      transcriptOf(script),
    );
    expect(out).toBe(
      HEADER + "Hey I'm **Adam** here in today and **then** it failed\n> [1]: name-card\n> [2]: click\n",
    );
    const cut = notes.filter((n) => n.kind === "anchor-cut");
    expect(cut).toHaveLength(1);
    expect(cut[0].text).toContain('anchor "Denver" cut (line 5, was 0:03.50)');
    expect(cut[0].text).toContain("dropped: > [2]: slide 2");
    expect(() => parse(out)).not.toThrow();
  });

  it("says a cut italic phrase drops its deck click", () => {
    const script = HEADER + "Hey I'm **Adam** here in _Denver_ today\n> [1]: slide 2\n";
    const { script: out, notes } = reconcileScript(script, said("Hey I'm Adam here in today"), transcriptOf(script));
    expect(out).toBe(HEADER + "Hey I'm **Adam** here in today\n> [1]: slide 2\n");
    const cut = notes.filter((n) => n.kind === "anchor-cut");
    expect(cut[0].text).toContain("dropped: its deck click");
    expect(cut[0].text).not.toContain("no cues on it");
  });

  it("keeps a range anchor on its surviving words when its first or last word is cut", () => {
    const script = HEADER + "Hey I'm **Adam Gordon Bell** here in **Denver today**\n> [1]: name-card\n> [2]: slide 2\n";
    const { script: out, notes } = reconcileScript(script, said("Hey I'm Gordon Bell here in Denver"));
    expect(out).toBe(HEADER + "Hey I'm **Gordon Bell** here in **Denver**\n> [1]: name-card\n> [2]: slide 2\n");
    expect(notes.filter((n) => n.kind === "anchor-moved").map((n) => n.text)).toEqual([
      expect.stringContaining('anchor "Adam Gordon Bell" now "Gordon Bell"'),
      expect.stringContaining('anchor "Denver today" now "Denver"'),
    ]);
  });

  it("renumbers the paragraph's cues after a lost anchor, in the compiler's order", () => {
    const script =
      HEADER +
      "**Hey** I'm _Adam_ here in **Denver** and __then__ it failed\n" +
      "> [1]: slide 1\n> [2]: name-card\n> [3]: slide 2\n> [3]: stack resources/denver/\n> [4]: click\n";
    const { script: out } = reconcileScript(script, said("Hey Adam here in Denver and then it failed"));
    expect(out).toBe(
      HEADER +
        "**Hey** _Adam_ here in **Denver** and __then__ it failed\n" +
        "> [1]: slide 1\n> [2]: name-card\n> [3]: slide 2\n> [3]: stack resources/denver/\n> [4]: click\n",
    );
    const { script: out2 } = reconcileScript(script, said("I'm Adam here in and then it failed"));
    expect(out2).toBe(HEADER + "I'm _Adam_ here in and __then__ it failed\n> [1]: name-card\n> [2]: click\n");
  });

  it("handles a word said several times: only the cut one goes, and an anchor on it is reported", () => {
    const script =
      HEADER + "the dog and **the** cat saw the bird\n> [1]: img cat.png\n\nSo **the** end\n> [1]: title End\n";
    const cutOther = reconcileScript(script, said("the dog and the cat saw bird So the end"));
    expect(cutOther.script).toBe(
      HEADER + "the dog and **the** cat saw bird\n> [1]: img cat.png\n\nSo **the** end\n> [1]: title End\n",
    );
    expect(cutOther.notes.filter((n) => n.kind !== "heard")).toEqual([]);

    const cutAnchored = reconcileScript(script, said("the dog and saw the bird So the end"));
    expect(cutAnchored.script).toBe(HEADER + "the dog and saw the bird\n\nSo **the** end\n> [1]: title End\n");
    expect(cutAnchored.notes.filter((n) => n.kind === "anchor-cut").map((n) => n.text)).toEqual([
      expect.stringContaining('anchor "the" cut (line 5)'),
    ]);
  });

  it("reports an anchor whose word now comes earlier as cut, with where it is said, not moved", () => {
    const script = HEADER + "first the cat **sat** on the mat\n> [1]: img cat.png\n";
    const { script: out, notes } = reconcileScript(script, said("first sat the cat on the mat"));
    expect(out).toBe(HEADER + "first sat the cat on the mat\n");
    const cut = notes.filter((n) => n.kind === "anchor-cut");
    expect(cut).toHaveLength(1);
    expect(cut[0].text).toContain('"sat" is said at 0:01.50 now');
  });

  it("drops a paragraph whose every word was cut, with its numbered cues, keeping its directive lines", () => {
    const script =
      HEADER +
      "**Hey** I'm Adam\n> [1]: slide 1\n\n" +
      "**Cause** ever **since** then\n> [1]: jump-hold dur=1.8\n> [2]: title x\n> active main\n\n" +
      "**That's** what today is about\n> [1]: title-card x\n";
    const { script: out, notes } = reconcileScript(script, said("Hey I'm Adam That's what today is about"));
    expect(out).toBe(
      HEADER +
        "**Hey** I'm Adam\n> [1]: slide 1\n\n" +
        "> active main\n\n" +
        "**That's** what today is about\n> [1]: title-card x\n",
    );
    const cut = notes.filter((n) => n.kind === "paragraph-cut");
    expect(cut).toHaveLength(1);
    expect(cut[0].text).toContain("dropped: > [1]: jump-hold dur=1.8");
    expect(cut[0].text).toContain("kept: > active main");
    expect(() => parse(out)).not.toThrow();
  });

  it("removes a rewrite whose words were all cut, and leaves one that was partly cut for a hand edit", () => {
    const script = HEADER + "The thing is [you know|] I was **convinced**\n> [1]: click\n> [2]: title Convinced\n";
    const gone = reconcileScript(script, said("The thing is I was convinced"));
    expect(gone.script).toBe(HEADER + "The thing is I was **convinced**\n> [1]: title Convinced\n");
    const partly = reconcileScript(script, said("The thing is you I was convinced"));
    expect(partly.script).toBe(script);
    expect(partly.notes.map((n) => n.kind)).toEqual(["skipped"]);
  });

  it("leaves a paragraph with explicit [N] indices alone when it would lose an anchor", () => {
    const script = HEADER + "Hey **Adam**[1] in **Denver**[2]\n> [1]: name-card\n> [2]: slide 2\n";
    const { script: out, notes } = reconcileScript(script, said("Hey Adam in"));
    expect(out).toBe(script);
    expect(notes.map((n) => n.kind)).toEqual(["skipped"]);
  });

  it("checks the script against the old transcript when one is given", () => {
    const script = HEADER + "Hey I'm Adam\n";
    expect(() => reconcileScript(script, said("Hey I'm Adam"), said("Hey I'm Bob"))).toThrow(
      /doesn't match the old transcript at word 2: script says 'Adam' \(line 5\), old transcript says 'Bob'/,
    );
    expect(() => reconcileScript(script, said("Hey I'm Adam"), said("Hey I'm Adam here"))).toThrow(ReconcileError);
  });

  it("is idempotent: reconciling its own output against the same transcript changes nothing", () => {
    const script =
      HEADER +
      "**Sometimes** right the stakes are low if a **like** is double counted **But** if you've ever been **charged twice** for something\n" +
      '> [1]: slide 4\n> [2]: LIST "Save" side=right\n> [2]: list "a like"\n> [3]: click\n> [4]: list "a charge"\n';
    const now = said(
      "Sometimes the stakes are low You hit a like button twice it gets double counted or something if you've ever been double charged for something",
    );
    const first = reconcileScript(script, now);
    expect(first.changed).toBe(true);
    expect(first.script).toBe(
      HEADER +
        "**Sometimes** the stakes are low You hit a **like** button twice it gets double counted or something if you've ever been double **charged** for something\n" +
        '> [1]: slide 4\n> [2]: LIST "Save" side=right\n> [2]: list "a like"\n> [3]: list "a charge"\n',
    );
    const second = reconcileScript(first.script, now);
    expect(second.changed).toBe(false);
    expect(second.script).toBe(first.script);
    // and the result speaks the transcript's words
    expect(extractSpokenWords(first.script).map(normalizeWord)).toEqual(now.map((w) => normalizeWord(w.text)));
  });
});

describe("reconcile: inputs and output", () => {
  it("reads words from a timeline or a transcript, skipping entries with no letters", () => {
    expect(
      timedWords({
        tokens: [
          { text: "Hey", startMs: 1 },
          { text: "—", startMs: 2 },
        ],
      }),
    ).toEqual([{ text: "Hey", startMs: 1 }]);
    expect(timedWords([{ text: " I'm", startMs: 5, endMs: 9 }])).toEqual([{ text: "I'm", startMs: 5 }]);
    expect(() => timedWords({ nope: 1 })).toThrow(ReconcileError);
  });

  it("parses the example, the optional old file and the flags", () => {
    expect(parseReconcileArgs(["my-talk"])).toEqual({
      example: "my-talk",
      oldPath: undefined,
      write: false,
    });
    expect(parseReconcileArgs(["my-talk", "old.json", "--write", "--transcript", "new.json"])).toEqual({
      example: "my-talk",
      oldPath: "old.json",
      write: true,
      transcriptPath: "new.json",
    });
    expect(() => parseReconcileArgs(["a", "b", "c"])).toThrow(ReconcileError);
    expect(() => parseReconcileArgs(["a", "--nope"])).toThrow(ReconcileError);
  });

  it("prints a unified diff of the change", () => {
    expect(lineDiff("a\nb\nc\nd\ne\nf\ng", "a\nb\nc\nX\ne\nf\ng", 1)).toBe("@@ -3,3 +3,3 @@\n c\n-d\n+X\n e");
    expect(lineDiff("same", "same")).toBe("");
  });
});

describe("reconcile: a project of several scripts", () => {
  /** Descript-style words: each word 100 ms, back to back from `startMs` */
  const words = (text: string, startMs: number) =>
    text.split(" ").map((w, i) => ({
      text: i === 0 ? w : ` ${w}`,
      startMs: startMs + i * 100,
      endMs: startMs + (i + 1) * 100,
      timestampMs: startMs + i * 100,
      confidence: 1,
    }));

  /**
   * A new-layout project (its own git repo, so each script caches in .studio/<script>/out) with scripts a and b,
   * each cut from its own recording: media/<s>/head.mp4, head.words.json, camera.edits.msm.
   */
  function project() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-reconcile-"));
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, "studio.yaml"), "name: t\n");
    const take = (s: string, text: string, keeps: string) => {
      const dir = path.join(root, "media", s);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "head.mp4"), `video ${s}`);
      const hash = videoHash(path.join(dir, "head.mp4"));
      fs.writeFileSync(
        path.join(dir, "head.words.json"),
        JSON.stringify({ video: "head.mp4", hash, data: words(text, 1000) }),
      );
      fs.writeFileSync(path.join(dir, "camera.edits.msm"), `# edits: keeps\n${keeps}\n`);
      fs.writeFileSync(
        path.join(root, `${s}.md`),
        `VIDEO head ${s}/head.mp4 edits=${s}/camera.edits.msm\n\n> theme tiktok\n\n${text}\n`,
      );
      return { dir, hash };
    };
    // a: nothing cut. b: "really" (1200-1300) cut by Descript; the keep after it starts exactly on "nice"
    take("a", "alpha bravo charlie delta", "1000-1400");
    const b = take("b", "this is really nice", "1000-1200\n1300-1400");
    return { root, b };
  }

  const prevScript = process.env.STUDIO_SCRIPT;
  afterEach(() => {
    if (prevScript === undefined) delete process.env.STUDIO_SCRIPT;
    else process.env.STUDIO_SCRIPT = prevScript;
    vi.restoreAllMocks();
  });

  function run(root: string, script: string, args: string[] = []) {
    process.env.STUDIO_SCRIPT = script;
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
    const recompiled: string[] = [];
    runReconcile([root, ...args], {
      resolveExample: (r) => r,
      recompile: (p) => void recompiled.push(p),
      usage: () => {
        throw new Error("usage");
      },
    });
    vi.restoreAllMocks();
    return { out: out.join("\n"), recompiled };
  }

  it("reconciles the named script against its own cut, keeping the word that starts a keep", () => {
    const { root } = project();
    const { out, recompiled } = run(root, "b", ["--write"]);
    expect(out).toMatch(/^b\.md: 4 words → 3/m);
    expect(fs.readFileSync(path.join(root, "b.md"), "utf-8")).toMatch(/^this is nice$/m);
    expect(fs.readFileSync(path.join(root, "a.md"), "utf-8")).toMatch(/^alpha bravo charlie delta$/m);
    expect(recompiled).toEqual([path.join(root, "b.md")]);
    expect(fs.existsSync(path.join(root, ".studio", "b", "out", "source-transcript.json"))).toBe(true);
    expect(run(root, "a").out).toMatch(/a\.md already matches the transcript/);
  });

  it("reads the words file as it is now, not a cache made from an older one, and restores a deleted cache", () => {
    const { root, b } = project();
    process.env.STUDIO_SCRIPT = "b";
    const cache = path.join(getOutDir(root), "source-transcript.json");
    // a cache built from another words file (a different transcription of the same recording)
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify(words("this was really nice", 1000)));
    fs.writeFileSync(path.join(path.dirname(cache), "source-transcript.videohash"), b.hash);
    expect(compositionWords(root).map((w) => w.text)).toEqual(["this", "is", "nice"]);

    fs.rmSync(cache);
    expect(compositionWords(root).map((w) => w.text)).toEqual(["this", "is", "nice"]);
  });

  it("asks for a script by name when the project has several and none is named", () => {
    const { root } = project();
    delete process.env.STUDIO_SCRIPT;
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    expect(() => {
      runReconcile([root], {
        resolveExample: (r) => r,
        recompile: () => undefined,
        usage: () => {
          throw new Error("usage");
        },
      });
    }).toThrow("exit 1");
    expect(err.mock.calls[0][0]).toMatch(/2 scripts \(a, b\).*name one/);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("reconcile: compile's advice when the cut changed", () => {
  it("names the reconcile command for the script, with what it would do", async () => {
    const { reconcileHint } = await import("../src/commands/pipeline");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-hint-"));
    fs.writeFileSync(path.join(root, "studio.yaml"), "name: t\n");
    fs.writeFileSync(path.join(root, "a.md"), "");
    fs.writeFileSync(path.join(root, "short.md"), "");
    process.env.STUDIO_SCRIPT = "short";
    const script = `${HEADER}One two three four five six seven eight nine ten.\n`;
    const hint = reconcileHint(root, script, said("One two nine ten."));
    expect(hint).toMatch(/6 words cut, 0 added/);
    expect(hint).toContain("studio reconcile short --write");
    delete process.env.STUDIO_SCRIPT;
    // nothing for reconcile to do: the old advice
    expect(reconcileHint(root, script, transcriptOf(script))).toMatch(/Edit smaller sections/);
  });
});
