import type { CDPSession, Page } from "playwright";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * CDP screencast recorder.
 *
 * Chrome pushes a JPEG every time the compositor produces a frame (up to 60/s while things move,
 * nothing while the page is still), each with a timestamp. We keep every frame with its time and
 * hand ffmpeg a concat list with exact per-frame durations, resampled to constant 30 fps. Unlike
 * Playwright's recordVideo (VP8 at ~1 Mbit/s, 25 fps, visibly soft), this is full-quality 1080p and
 * the timing is real.
 *
 * Extras:
 *  - mark(name): a named time, written to <id>.marks.json, so Studio cues can be cut per anchor
 *    (`shot` always plays a clip from its start; see split()).
 *  - speed(f): frames after this play f× faster (waiting for a stage to finish → 8× time-lapse).
 */
export class Recorder {
  private cdp!: CDPSession;
  private dir = mkdtempSync(join(tmpdir(), "cap-"));
  private frames: { file: string; t: number; speed: number }[] = [];
  private pending: Promise<void>[] = [];
  private curSpeed = 1;
  private stopped = false;
  private t0 = 0;
  private stopT = 0;
  private marks: { name: string; t: number }[] = [];
  private events: CursorEvent[] = [];
  private firstFrameSize: { width: number; height: number } | null = null;

  /** `size`: device-pixel frame size to ask the screencast for and to encode at. */
  constructor(
    private page: Page,
    private size = { width: 1920, height: 1080 },
  ) {}

  /** A cursor/camera event with wall-clock times (Date.now()/1000); written to <id>.events.json. */
  event(e: CursorEvent) {
    this.events.push(e);
  }

  async start() {
    this.cdp = await this.page.context().newCDPSession(this.page);
    this.cdp.on("Page.screencastFrame", (f: any) => {
      this.cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      if (this.stopped) return;
      const t = f.metadata.timestamp as number;
      if (!this.t0) this.t0 = t;
      const file = join(this.dir, `${String(this.frames.length).padStart(6, "0")}.jpg`);
      this.frames.push({ file, t, speed: this.curSpeed });
      const buf = Buffer.from(f.data, "base64");
      if (!this.firstFrameSize) this.firstFrameSize = jpegSize(buf);
      this.pending.push(Promise.resolve().then(() => writeFileSync(file, buf)));
    });
    await this.cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: Number(process.env.CAP_JPEG_Q ?? 95),
      maxWidth: this.size.width,
      maxHeight: this.size.height,
      everyNthFrame: 1,
    });
    // force a first frame even on a static page
    await this.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await this.page.waitForTimeout(150);
  }

  private now() {
    return Date.now() / 1000;
  }

  mark(name: string) {
    const last = this.frames.at(-1)?.t ?? this.now();
    this.marks.push({ name, t: Math.max(last, this.now()) });
  }

  speed(f: number) {
    this.curSpeed = f;
  }

  /** Stop and encode to `out` (H.264 at the frame size, 30 fps CFR, yuv420p). Returns output seconds. */
  async stop(out: string): Promise<number> {
    this.stopT = this.now();
    this.stopped = true;
    await this.cdp.send("Page.stopScreencast").catch(() => {});
    await Promise.all(this.pending);
    if (!this.frames.length) throw new Error("no frames captured");

    // Timestamps from CDP are wall-clock seconds; our marks use Date.now() — same clock base.
    const lines = ["ffconcat version 1.0"];
    let outT = 0;
    const outTimeOf = new Map<number, number>(); // input time → output time, for marks
    for (let i = 0; i < this.frames.length; i++) {
      const f = this.frames[i];
      const next = this.frames[i + 1]?.t ?? this.stopT;
      const d = Math.max(0.001, (next - f.t) / f.speed);
      outTimeOf.set(f.t, outT);
      lines.push(`file '${f.file}'`, `duration ${d.toFixed(4)}`);
      outT += d;
    }
    lines.push(`file '${this.frames.at(-1)!.file}'`);
    const list = join(this.dir, "list.ffconcat");
    writeFileSync(list, lines.join("\n"));

    mkdirSync(dirname(out), { recursive: true });
    const r = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        list,
        "-vf",
        `fps=30,scale=${this.size.width}:${this.size.height}:flags=lanczos:in_range=pc:out_range=tv,format=yuv420p`,
        "-c:v",
        "libx264",
        "-preset",
        "slow",
        "-crf",
        "14",
        "-tune",
        "stillimage",
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-movflags",
        "+faststart",
        "-r",
        "30",
        "-t",
        outT.toFixed(3),
        out,
      ],
      { stdio: "inherit" },
    );
    if (r.status !== 0) throw new Error("ffmpeg failed");

    // marks → output seconds (map each mark to the output time of the frame on screen then)
    const toOut = (t: number) => {
      let best = 0;
      for (const f of this.frames) if (f.t <= t) best = outTimeOf.get(f.t)! + (t - f.t) / f.speed;
      return Math.min(best, outT);
    };
    const marks = this.marks.map((m) => ({ name: m.name, sec: +toOut(m.t).toFixed(3) }));
    const ff = this.firstFrameSize;
    if (ff && (ff.width !== this.size.width || ff.height !== this.size.height)) {
      console.warn(
        `screencast delivered ${ff.width}x${ff.height}, asked for ${this.size.width}x${this.size.height} (upscaled on encode)`,
      );
    }
    writeFileSync(
      out.replace(/\.mp4$/, ".marks.json"),
      JSON.stringify({ duration: +outT.toFixed(3), frames: this.frames.length, frameSize: ff, marks }, null, 2),
    );
    // cursor events → same output clock as the marks
    const vp = this.page.viewportSize()!;
    const r3 = (v: number) => +v.toFixed(3);
    const events = this.events.map(({ t, start, ...rest }) => ({
      t: r3(toOut(t)),
      ...(start !== undefined ? { start: r3(toOut(start)) } : {}),
      ...rest,
    }));
    writeFileSync(
      out.replace(/\.mp4$/, ".events.json"),
      JSON.stringify({ duration: r3(outT), viewport: vp, frameSize: ff ?? this.size, marks, events }, null, 2),
    );
    rmSync(this.dir, { recursive: true, force: true });
    return outT;
  }
}

/** One logged cursor action. Times are wall-clock seconds while recording, output seconds in the file. */
export interface CursorEvent {
  type: "glide" | "hover" | "click" | "navClick" | "scroll";
  /** When the cursor arrives / presses (scroll: when it ends). */
  t: number;
  /** When the move (or scroll) began. */
  start?: number;
  /** Cursor position in CSS px (viewport coordinates) at `t`. */
  x?: number;
  y?: number;
  /** Target element's bounding box in CSS px at `t`. */
  box?: { x: number; y: number; width: number; height: number } | null;
  /** scroll: pixels scrolled. */
  dy?: number;
}

/** Width/height from a JPEG's SOF marker. */
function jpegSize(b: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    const len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

/**
 * Cut <id>.mp4 at its marks into <id>.<mark>.mp4 pieces (each runs to the next mark), because a
 * Studio `shot` always plays its clip from the start. Re-encodes for frame-exact cuts.
 */
export function split(out: string) {
  const meta = JSON.parse(readFileSync(out.replace(/\.mp4$/, ".marks.json"), "utf8")) as {
    duration: number;
    marks: { name: string; sec: number }[];
  };
  const ms = meta.marks;
  for (let i = 0; i < ms.length; i++) {
    const s = ms[i].sec;
    const e = ms[i + 1]?.sec ?? meta.duration;
    if (e - s < 0.2) continue;
    const piece = out.replace(/\.mp4$/, `.${ms[i].name}.mp4`);
    spawnSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-ss",
        String(s),
        "-i",
        out,
        "-t",
        String(e - s),
        "-c:v",
        "libx264",
        "-preset",
        "slow",
        "-crf",
        "14",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        piece,
      ],
      { stdio: "inherit" },
    );
    console.log(`  ${piece}  (${(e - s).toFixed(1)}s)`);
  }
}
