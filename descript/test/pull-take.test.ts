import { describe, expect, it } from "vitest";
import {
  draftLines,
  scriptWithWords,
  scriptWithHeader,
  withoutScaffold,
  wordTimings,
  wordsFileAction,
  parsePullArgs,
  projectYamlFor,
  scriptWithVideo,
  scriptWithVideos,
  studioYamlWithRecordings,
} from "../lib/pull-take.js";

const DESCRIPT = "descript:\n  projectId: new\n  tracks:\n    - name: Adam Bell\n      file: head.mp4\n";

describe("projectYamlFor", () => {
  it("a first pull: the descript block and a take naming the recording", () => {
    const yaml = projectYamlFor(null, DESCRIPT, "head.mp4");
    expect(yaml.startsWith(DESCRIPT)).toBe(true);
    expect(yaml).toMatch(/\ntake:\n {2}source: head\.mp4\n$/);
  });

  it("a second pull replaces the descript block and keeps the take record as written", () => {
    const old =
      "descript:\n  projectId: old\n  syncedHead: abc\n\n# note\ntake:\n  source: head-raw.mp4\n  audio:\n    file: audio/a.wav\n";
    const yaml = projectYamlFor(old, DESCRIPT, "head.mp4");
    expect(yaml).not.toContain("projectId: old");
    expect(yaml).not.toContain("syncedHead");
    expect(yaml).toContain("# note\ntake:\n  source: head-raw.mp4\n  audio:\n    file: audio/a.wav\n");
    expect(yaml.match(/^take:/gm)).toHaveLength(1);
  });
});

describe("scriptWithVideo", () => {
  it("writes a script when there is none", () => {
    expect(scriptWithVideo(null, "head", "a/head", "a/Adam.edits.msm")).toBe(
      "VIDEO head a/head edits=a/Adam.edits.msm\n\n",
    );
  });

  it("sets edits= on the VIDEO line of that name and keeps the rest", () => {
    const script = "VIDEO head a/head.mp4 crop=1\n\nHello **there**.\n";
    expect(scriptWithVideo(script, "head", "a/head", "a/X.edits.msm")).toBe(
      "VIDEO head a/head.mp4 crop=1 edits=a/X.edits.msm\n\nHello **there**.\n",
    );
  });

  it("adds the line to a script that has no VIDEO of that name: on top, or after its VIDEO lines", () => {
    expect(scriptWithVideo("// notes\n\nHello.\n", "head", "a/head", "a/X.edits.msm")).toBe(
      "VIDEO head a/head edits=a/X.edits.msm\n\n// notes\n\nHello.\n",
    );
    expect(scriptWithVideo("VIDEO deck deck/a.md\n\nHi.\n", "head", "a/head", "a/X.edits.msm")).toBe(
      "VIDEO deck deck/a.md\nVIDEO head a/head edits=a/X.edits.msm\n\nHi.\n",
    );
  });
});

describe("several tracks and aliases", () => {
  it("the first track is head unless named; later ones need a name", () => {
    expect(parsePullArgs(["Adam Bell", "Screen:screen", "--alias", "main=head"])).toEqual({
      tracks: [
        { track: "Adam Bell", name: "head" },
        { track: "Screen", name: "screen" },
      ],
      aliases: [{ name: "main", of: "head" }],
    });
    expect(() => parsePullArgs(["Adam Bell", "Screen"])).toThrow(/needs a name/);
    expect(() => parsePullArgs(["Adam Bell", "--alias", "main=wide"])).toThrow(/no pulled track is named wide/);
    expect(() => parsePullArgs(["A:head", "B:head"])).toThrow(/two tracks/);
  });

  it("a new script gets a VIDEO line per track, in order", () => {
    const r = scriptWithVideos(null, [
      { name: "head", src: "a/head", edits: "a/Adam.edits.msm" },
      { name: "screen", src: "a/screen", edits: "a/Screen.edits.msm" },
    ]);
    expect(r.script).toBe(
      "VIDEO head a/head edits=a/Adam.edits.msm\nVIDEO screen a/screen edits=a/Screen.edits.msm\n\n",
    );
  });

  it("an alias gives an existing VIDEO line the cut of the track it is built from, and is reported when absent", () => {
    const script =
      "VIDEO main a/main.mp4 edits=a/old.edits.msm\nVIDEO head a/head.mp4\nVIDEO deck deck/a.md\n\nHello.\n";
    const r = scriptWithVideos(
      script,
      [{ name: "head", src: "a/head", edits: "a/Adam.edits.msm" }],
      [
        { name: "main", of: "head" },
        { name: "wide", of: "head" },
      ],
    );
    expect(r.script).toBe(
      "VIDEO main a/main.mp4 edits=a/Adam.edits.msm\nVIDEO head a/head.mp4 edits=a/Adam.edits.msm\nVIDEO deck deck/a.md\n\nHello.\n",
    );
    expect(r.aliased).toEqual(["main"]);
    expect(r.missing).toEqual(["wide"]);
  });
});

describe("Descript's transcript", () => {
  const words = [
    { formatted: "Let's", startTime: 0.5, endTime: 0.9 },
    { formatted: "go.", startTime: 0.9, endTime: 1.2 },
    { formatted: "Ready?", startTime: 2, endTime: 2.4 },
    { formatted: "Then", startTime: 3, endTime: 3.2 },
  ];

  it("becomes Studio's word timings: milliseconds, a leading space after the first", () => {
    expect(wordTimings(words).slice(0, 2)).toEqual([
      { text: "Let's", startMs: 500, endMs: 900, timestampMs: 500, confidence: 1 },
      { text: " go.", startMs: 900, endMs: 1200, timestampMs: 900, confidence: 1 },
    ]);
  });

  it("replaces a words file for the same recording when its words are not Descript's", () => {
    const data = wordTimings(words);
    const file = (hash: string, d: unknown) => JSON.stringify({ video: "head.mp4", hash, data: d });
    expect(wordsFileAction(null, "h", data)).toBe("write");
    expect(wordsFileAction(file("h", data), "h", data)).toBe("keep");
    // the same recording, another transcription (a Whisper pass, another take's words copied in): the cut is
    // Descript's, so a word that starts a keep has to have Descript's start
    const other = data.map((w) => ({ ...w, startMs: w.startMs - 80 }));
    expect(wordsFileAction(file("h", other), "h", data)).toBe("replace");
    expect(wordsFileAction(file("old", data), "h", data)).toBe("replace");
    expect(wordsFileAction("not json", "h", data)).toBe("replace");
  });

  it("drafts a sentence a line, only into a script with no words yet", () => {
    expect(draftLines("\nLet's go.  Ready? Then we\nstart, e.g. here.")).toEqual([
      "Let's go.",
      "Ready?",
      "Then we",
      "start, e.g.",
      "here.",
    ]);
    const starter = "VIDEO head a/head edits=a/A.edits.msm\n\n// nothing recorded yet.\n";
    expect(scriptWithWords(starter, ["Let's go.", "Ready?"])).toEqual({
      script: starter + "\nLet's go.\n\nReady?\n",
      drafted: true,
    });
    const written = starter + "\nHello.\n";
    expect(scriptWithWords(written, ["Let's go."])).toEqual({ script: written, drafted: false });
  });
});

describe("a pulled script's start", () => {
  it("drops a lone '.' Descript leaves", () => {
    expect(draftLines("Done. . Next.")).toEqual(["Done.", "Next."]);
  });
  it("drops studio new's nothing-recorded note once the words are in", () => {
    const scaffold =
      "VIDEO head a/head\n\n// a: nothing recorded yet.\n//\n// 1. Record.\n// The words spoken go below (studio pull writes them).\n// mine\n";
    expect(withoutScaffold(scaffold)).toBe("VIDEO head a/head\n\n// mine\n");
    expect(scriptWithWords(scaffold, ["Hi."]).script).toBe("VIDEO head a/head\n\n// mine\n\nHi.\n");
  });
  it("gives a second script the first one's header, without its deck", () => {
    const first = [
      "VIDEO head one/head edits=one/A.edits.msm",
      "VIDEO deck deck/one.md",
      "FRAME 9:16",
      "",
      "// notes",
      "> caption-style subtitle y=83",
      "> active deck pip=head pos=region:host",
      "> slide intro",
      "> theme pulumi-head",
      "",
      "**Words** here.",
      "> [1]: camera static",
    ].join("\n");
    const r = scriptWithHeader("VIDEO head two/head edits=two/B.edits.msm\n\n", { name: "one", text: first });
    expect(r.copied).toEqual(["FRAME 9:16", "> caption-style subtitle y=83", "> theme pulumi-head"]);
    expect(r.script).toMatch(/^VIDEO head two\/head edits=two\/B.edits.msm\nFRAME 9:16\n\n\/\/ The header is one.md's/);
    expect(r.script).not.toMatch(/VIDEO deck|> active|> slide|camera static/);
    expect(scriptWithWords(r.script, ["Hi."]).drafted).toBe(true);
    expect(scriptWithHeader("VIDEO head two/head\n\nHello.\n", { name: "one", text: first }).copied).toEqual([]);
  });
});

describe("where a new VIDEO line goes", () => {
  it("after the ones already there, so the first stays the main picture", () => {
    const r = scriptWithVideos("VIDEO head a/head\n\n// notes\n", [
      { name: "head", src: "a/head", edits: "a/head.edits.msm" },
      { name: "screen", src: "a/screen", edits: "a/wide.edits.msm" },
    ]);
    expect(r.script).toBe(
      "VIDEO head a/head edits=a/head.edits.msm\nVIDEO screen a/screen edits=a/wide.edits.msm\n\n// notes\n",
    );
  });
});

describe("studioYamlWithRecordings", () => {
  const pulled = [
    { name: "launch/head", kind: "camera" as const },
    { name: "launch/screen", kind: "screen" as const },
  ];

  it("a first pull: a recordings block with the take's recording a camera and the other track a screen", () => {
    const yaml = studioYamlWithRecordings("name: launch\nbrand: pulumi\n", pulled);
    expect(yaml).toMatch(
      /^name: launch\nbrand: pulumi\n\n#[^\n]*\nrecordings:\n {2}launch\/head: camera\n {2}launch\/screen: screen\n$/,
    );
  });

  it("a second pull keeps what is listed (a hand correction) and adds what is new, inside the block", () => {
    const yaml = studioYamlWithRecordings(
      "name: launch\nrecordings:\n  launch/screen: camera   # a second camera\n\nbrand: pulumi\n",
      pulled,
    );
    expect(yaml).toBe(
      "name: launch\nrecordings:\n  launch/screen: camera   # a second camera\n  launch/head: camera\n\nbrand: pulumi\n",
    );
  });
});
