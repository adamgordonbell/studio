import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { audioArgsProblem, givenProblem, planAudio, replaceSound } from "../src/commands/audio";
import { isHeaderLine } from "../src/compiler/header-line";
import { scaffold } from "../src/commands/new";
import { statusLines } from "../src/commands/status";
import { parse } from "../src/compiler/parse";
import { scriptsOf } from "../src/project";
import { formatTake, parseTake, withTake } from "../src/take";

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `studio-${name}-`));

describe("studio new", () => {
  afterEach(() => delete process.env.STUDIO_SCRIPT);

  it("scaffolds a project whose one script parses and that status can read", () => {
    const dir = path.join(tmp("new"), "my-video");
    scaffold(dir, "acme");
    expect(fs.readFileSync(path.join(dir, "studio.yaml"), "utf-8")).toContain("name: my-video\nbrand: acme\n");
    expect(scriptsOf(dir)).toEqual(["my-video"]);
    expect(parse(fs.readFileSync(path.join(dir, "my-video.md"), "utf-8")).videos.map((v) => v.src)).toEqual([
      "my-video/head",
    ]);
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf-8")).toContain("/media/**/*.mp4");
    expect(statusLines(dir)).toEqual(["no recording: my-video"]);
  });

  it("adds a deck as the frame, sized for 9:16, that the script names", () => {
    const dir = path.join(tmp("new"), "short");
    scaffold(dir, undefined, { deck: true, portrait: true });
    expect(fs.readFileSync(path.join(dir, "studio.yaml"), "utf-8")).toContain("brand: default\n");
    const deck = fs.readFileSync(path.join(dir, "deck/short.md"), "utf-8");
    expect(deck).toMatch(/^theme: studio$/m); // the built-in theme's Slidev name
    expect(deck).toMatch(/aspectRatio: 9\/16\ncanvasWidth: 552/);
    expect(deck).toContain('<Hole id="host"');
    const ast = parse(fs.readFileSync(path.join(dir, "short.md"), "utf-8"));
    expect(ast.videos.map((v) => v.src)).toEqual(["short/head", "deck/short.md"]);
    expect(fs.readFileSync(path.join(dir, "short.md"), "utf-8")).toMatch(/^FRAME 9:16$/m);
  });

  it("refuses a folder with something in it, and a name that is not one", () => {
    const dir = path.join(tmp("new"), "taken");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    expect(() => scaffold(dir)).toThrow(/not empty/);
    expect(() => scaffold(path.join(tmp("new"), "two words"))).toThrow(/not a project name/);
  });
});

describe("the take record, written", () => {
  const take = {
    source: "head.mp4",
    audio: { file: "audio/head_enhanced.auph.wav", by: "auphonic gentle", in: "head.mp4" },
  };

  it("round-trips through formatTake and parseTake", () => {
    expect(parseTake(formatTake(take))).toEqual(take);
    const hr = { source: "head.mp4", picture: { file: "head-hr.mp4", grade: "off", headroom: "25%" } };
    expect(parseTake(formatTake(hr))).toEqual(hr);
  });

  it("replaces only the take: block, wherever it is", () => {
    const yaml = "descript:\n  projectId: x\n\n# record\ntake:\n  source: head.mp4\n\nother:\n  a: 1\n";
    const next = withTake(yaml, take);
    expect(next).toContain("descript:\n  projectId: x\n\n# record\ntake:\n  source: head.mp4\n  audio:\n");
    expect(next).toContain("\nother:\n  a: 1\n");
    expect(parseTake(next)).toEqual(take);
    expect(parseTake(withTake("descript:\n  projectId: x\n", take))).toEqual(take);
  });
});

describe("studio audio", () => {
  const dirWith = (files: string[]) => {
    const dir = tmp("audio");
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), "x");
    }
    return dir;
  };

  it("a pulled take: extract the original, enhance, put it into the recording itself", () => {
    const dir = dirWith(["head.mp4"]);
    const plan = planAudio(dir, { source: "head.mp4" }, {});
    expect(plan.skip).toBeUndefined();
    expect(plan.extract).toBe(true);
    expect(path.relative(dir, plan.target)).toBe("head.mp4");
    expect(path.relative(dir, plan.original)).toBe("audio/head.wav");
    expect(path.relative(dir, plan.enhanced)).toBe("audio/head_enhanced.auph.wav");
  });

  it("a take with a treated picture: the sound goes into that file, the original from the source", () => {
    const dir = dirWith(["head-raw.mp4", "head.mp4"]);
    const plan = planAudio(dir, { source: "head-raw.mp4", picture: { file: "head.mp4" } }, {});
    expect(path.relative(dir, plan.target)).toBe("head.mp4");
    expect(path.relative(dir, plan.original)).toBe("audio/head-raw.wav");
  });

  it("never enhances twice: a recorded take is skipped, and --rerun needs the original still there", () => {
    const done = { source: "head.mp4", audio: { file: "audio/head_enhanced.auph.wav", by: "auphonic gentle" } };
    const gone = dirWith(["head.mp4"]);
    expect(planAudio(gone, done, {}).skip).toMatch(/already enhanced/);
    expect(planAudio(gone, done, { rerun: true }).skip).toMatch(/original sound\) is gone/);
    const kept = dirWith(["head.mp4", "audio/head.wav"]);
    const again = planAudio(kept, done, { rerun: true });
    expect(again.skip).toBeUndefined();
    expect(again.extract).toBe(false);
  });

  it("refuses an argument it does not know, since the command can bill Auphonic", () => {
    expect(audioArgsProblem([])).toBeNull();
    expect(audioArgsProblem(["--dry-run", "--rerun", "--enhanced", "a.wav"])).toBeNull();
    expect(audioArgsProblem(["--help"])).toMatch(/unknown argument --help/);
    expect(audioArgsProblem(["--enhanced"])).toMatch(/needs a file/);
    expect(audioArgsProblem(["--enhanced", "--dry-run"])).toMatch(/needs a file/);
  });

  it("says when an --enhanced file is a DVC pointer with nothing behind it", () => {
    const dir = dirWith(["here.wav", "pointer.wav.dvc"]);
    expect(givenProblem(path.join(dir, "here.wav"))).toBeNull();
    expect(givenProblem(path.join(dir, "pointer.wav"))).toMatch(/DVC pointer.*dvc pull pointer\.wav\.dvc/);
    expect(givenProblem(path.join(dir, "missing.wav"))).toMatch(/does not exist/);
  });

  it("says so when there is no record or the recording is not here", () => {
    expect(planAudio(tmp("audio"), null, {}).skip).toMatch(/no take: record/);
    expect(planAudio(tmp("audio"), { source: "head.mp4" }, {}).skip).toMatch(/not on this machine/);
  });

  it("replaceSound swaps the sound, leaves the picture's bytes, and refuses another take's sound", () => {
    const dir = tmp("sound");
    const ff = (...a: string[]) => execFileSync("ffmpeg", ["-y", "-v", "error", ...a]);
    const video = path.join(dir, "head.mp4");
    ff(
      ...[
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x180:rate=30:duration=2",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2",
      ],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video],
    );
    const tone = path.join(dir, "tone.wav");
    ff("-f", "lavfi", "-i", "sine=frequency=1000:duration=2", "-c:a", "pcm_s24le", tone);
    const long = path.join(dir, "long.wav");
    ff("-f", "lavfi", "-i", "sine=frequency=1000:duration=5", long);
    const md5 = (f: string, map: string) =>
      execFileSync("ffmpeg", ["-v", "error", "-i", f, "-map", map, "-c", "copy", "-f", "md5", "-"], {
        encoding: "utf-8",
      });
    const [picture, sound] = [md5(video, "0:v"), md5(video, "0:a")];

    expect(() => {
      replaceSound(video, long);
    }).toThrow(/not the same take/);
    replaceSound(video, tone);
    expect(md5(video, "0:v")).toBe(picture);
    expect(md5(video, "0:a")).not.toBe(sound);
    expect(fs.existsSync(`${video}.sound-partial.mp4`)).toBe(false);
  });
});

describe("isHeaderLine", () => {
  it("knows the four header keywords and nothing that merely starts like one", () => {
    for (const l of ["VIDEO head head.mp4", "KIT ~/kit", "OUTPUT 4k", "FRAME 9:16"]) expect(isHeaderLine(l)).toBe(true);
    for (const l of ["FRAMEWORK talk", "Video is fun", "> FRAME 9:16", "VIDEOS"]) expect(isHeaderLine(l)).toBe(false);
  });
});
