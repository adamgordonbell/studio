import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

/**
 * Terminal clips: asciinema records (a real session, timing kept), agg renders, ffmpeg frames it
 * at 1920x1080 on the launch film's violet. Fast-forward = agg --speed + --idle-time-limit.
 *
 * Why not vhs: vhs replays a typed script in its own ttyd, which suits `pulumi up` but cannot
 * capture a real Claude Code session (C2) as it happened. asciinema does both, offscreen
 * (--headless, or inside a detached tmux for interactive TUIs), and is already installed.
 */

// Deep violet background, light lavender text, brand-ish ANSI palette (blue/orange safe).
// Order: bg, fg, then ANSI 0..15.
export const THEME = [
  "231f33",
  "e6e3f5",
  "2e2932",
  "ff8a7a",
  "84f1ac",
  "fcd34d",
  "9077f3",
  "c3bdff",
  "7dd3fc",
  "e6e3f5",
  "6a6675",
  "ffb4a8",
  "b5f8cd",
  "fde68a",
  "a697fc",
  "dedbff",
  "bae6fd",
  "ffffff",
].join(",");
export const BG = "0x231f33";
/** A folder of fonts for terminal clips (CAPTURE_FONT_DIR) and the family to use from it (CAPTURE_FONT_FAMILY). */
const FONT_DIR = process.env.CAPTURE_FONT_DIR;
const FONT_FAMILY = process.env.CAPTURE_FONT_FAMILY ?? "Monaspace Neon,Menlo";

export const QUIET_ENV = {
  PULUMI_SKIP_UPDATE_CHECK: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  NO_UPDATE_NOTIFIER: "1",
  PS1: "$ ",
};

/** Record a non-interactive command offscreen. */
export function recordHeadless(
  cast: string,
  cmd: string,
  o: { cols?: number; rows?: number; cwd?: string; env?: Record<string, string> } = {},
) {
  mkdirSync(dirname(cast), { recursive: true });
  const r = spawnSync(
    "asciinema",
    ["rec", "--headless", "--overwrite", "-q", "--window-size", `${o.cols ?? 100}x${o.rows ?? 28}`, "-c", cmd, cast],
    { cwd: o.cwd, env: { ...process.env, ...QUIET_ENV, ...o.env }, stdio: "inherit" },
  );
  if (r.status !== 0) throw new Error(`asciinema exited ${r.status}`);
}

/**
 * Record an interactive TUI (Claude Code) offscreen: asciinema runs inside a detached tmux session
 * of a fixed size; `drive` sends keys and waits. Nothing appears on screen.
 */
export async function recordTmux(
  cast: string,
  cmd: string,
  drive: (t: {
    keys: (s: string, enter?: boolean) => void;
    screen: () => string;
    waitIdle: (quietMs: number, maxMs: number) => Promise<void>;
  }) => Promise<void>,
  o: { cols?: number; rows?: number; cwd?: string; env?: Record<string, string> } = {},
) {
  mkdirSync(dirname(cast), { recursive: true });
  const name = `cap-${process.pid}`;
  const envPrefix = Object.entries({ ...QUIET_ENV, ...o.env })
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(" ");
  execFileSync("tmux", [
    "new-session",
    "-d",
    "-s",
    name,
    "-x",
    String(o.cols ?? 110),
    "-y",
    String(o.rows ?? 30),
    "-c",
    o.cwd ?? process.cwd(),
    `env ${envPrefix} asciinema rec --overwrite -q -c ${JSON.stringify(cmd)} ${JSON.stringify(cast)}`,
  ]);
  const t = {
    keys: (s: string, enter = false) => {
      execFileSync("tmux", ["send-keys", "-t", name, "-l", s]);
      if (enter) execFileSync("tmux", ["send-keys", "-t", name, "Enter"]);
    },
    screen: () => execFileSync("tmux", ["capture-pane", "-p", "-t", name]).toString(),
    waitIdle: async (quietMs: number, maxMs: number) => {
      const t0 = Date.now();
      let last = "",
        since = Date.now();
      while (Date.now() - t0 < maxMs) {
        await new Promise((r) => setTimeout(r, 1000));
        const s = t.screen();
        if (s !== last) {
          last = s;
          since = Date.now();
        } else if (Date.now() - since >= quietMs) return;
      }
    },
  };
  try {
    await drive(t);
  } finally {
    spawnSync("tmux", ["kill-session", "-t", name]);
  }
}

/**
 * Render a cast to <out>.mp4: agg (brand font Monaspace Neon, violet theme) → GIF → ffmpeg,
 * scaled to fit 1840x1000 and centred on 1920x1080 violet, 30 fps H.264.
 */
export function render(
  cast: string,
  out: string,
  o: { speed?: number; idle?: number; fontSize?: number; lastFrame?: number } = {},
) {
  if (!existsSync(cast)) throw new Error(`no cast: ${cast}`);
  const dir = mkdtempSync(join(tmpdir(), "term-"));
  const gif = join(dir, "t.gif");
  const fontArgs =
    FONT_DIR && existsSync(FONT_DIR)
      ? ["--font-dir", FONT_DIR, "--font-family", FONT_FAMILY]
      : ["--font-family", process.env.CAPTURE_FONT_FAMILY ?? "Menlo"];
  execFileSync(
    "agg",
    [
      ...fontArgs,
      "--theme",
      THEME,
      "--font-size",
      String(o.fontSize ?? 28),
      "--line-height",
      "1.3",
      "--speed",
      String(o.speed ?? 1),
      "--idle-time-limit",
      String(o.idle ?? 1.5),
      "--last-frame-duration",
      String(o.lastFrame ?? 2),
      "--fps-cap",
      "30",
      "--no-loop",
      "-q",
      cast,
      gif,
    ],
    { stdio: "inherit" },
  );
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-i",
      gif,
      "-vf",
      `fps=30,scale=1840:1000:force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=${BG},format=yuv420p`,
      "-c:v",
      "libx264",
      "-preset",
      "slow",
      "-crf",
      "14",
      "-movflags",
      "+faststart",
      out,
    ],
    { stdio: "inherit" },
  );
  console.log(out);
}

/** A shell snippet that "types" a command (visible, ~35 chars/s) and then runs it. */
export function typed(cmd: string, prompt = "\\033[38;2;195;189;255m$\\033[0m ") {
  const script = join(mkdtempSync(join(tmpdir(), "typed-")), "run.sh");
  writeFileSync(
    script,
    `#!/bin/bash\nprintf "${prompt}"\ns=${JSON.stringify(cmd)}\nfor ((i=0;i<\${#s};i++)); do printf "%s" "\${s:$i:1}"; sleep 0.028; done\nsleep 0.4; printf "\\n"\n${cmd}\nsleep 2\n`,
    { mode: 0o755 },
  );
  return script;
}
