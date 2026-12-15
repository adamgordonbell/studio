#!/usr/bin/env node
// What reached the screen, from a glass recording of a studio-preview --stamp window:
//   node scripts/glass/report.mjs <glass.tsv> --fps <composition fps> [--ref <dir of frame-NNNNNN.png>
//        --stats <the window's stats.json>] [--json <out>]
// Each change of the stamp is a frame put on screen; it stayed until the next. Measured, over the play (from the
// first frame that follows another to the last):
//   cadence  how many display refreshes each frame stayed, against refresh rate / fps (4 at 30 fps on 120 Hz)
//   uneven   frames that stayed 3/4 of a refresh or more off their time (a 3/5 judder is two of them). The capture's
//            display times jitter by a few ms, so this sees a missed refresh only roughly; the preview's own stats
//            (screen.cadence, from presentedTime) count refreshes exactly
//   held     frames that stayed twice their time or more (the picture stopped), and the longest, ms
//   skipped  frame numbers never shown; back: the number went backwards
//   stale    with --ref (the same frames drawn by --dump-frames, any scale) and --stats (where the picture sits in
//            the window): a frame whose picture on screen looks more like the reference's previous frame than its
//            own (a coarse luma grid of each, correlated), where those two differ: an old picture shown as new.
//   unlike   frames whose picture on screen looks like neither (correlation under 0.6 with its own reference, which has a pattern to match)
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const opt = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : undefined;
};
const file = argv[0];
const fps = Number(opt("--fps"));
if (!file || !fps) {
  console.error("usage: report.mjs <glass.tsv> --fps <n> [--ref <png dir>] [--json <out>]");
  process.exit(2);
}
const lines = fs.readFileSync(file, "utf-8").split("\n").filter(Boolean);
const hz = Number(/hz=([\d.]+)/.exec(lines.find((l) => l.startsWith("# glass")) ?? "")?.[1] ?? 120);
const rows = lines
  .filter((l) => !l.startsWith("#"))
  .map((l) => l.split("\t"))
  .map((c, i) => [c, i])
  .filter(([c]) => c[1] === "0" && Number(c[2]) >= 0)
  .map(([c], idx) => ({ t: Number(c[0]), stamp: Number(c[2]), hash: c[3], idx }))
  .sort((a, b) => a.t - b.t);

// shows: one per stamp change (a repaint of the same frame keeps its show, and its last picture)
const shows = [];
for (const r of rows) {
  const last = shows[shows.length - 1];
  if (last && last.stamp === r.stamp) {
    last.hash = r.hash;
    last.idx = r.idx;
    last.repaints++;
  } else shows.push({ ...r, repaints: 0 });
}
// the play: from the first show that follows its predecessor to the last such
const first = shows.findIndex((s, i) => i > 0 && s.stamp === shows[i - 1].stamp + 1);
let lastI = shows.length - 1;
while (lastI > 0 && shows[lastI].stamp !== shows[lastI - 1].stamp + 1) lastI--;
const play = first > 0 ? shows.slice(first - 1, lastI + 1) : [];

const refresh = 1e9 / hz;
const expect = Math.round(hz / fps);
// --ref: a coarse luma grid of each reference frame, and of the picture in each screen frame (glass's .gray)
let ref = null;
let screenGrid = null;
const refDir = opt("--ref");
const statsFile = opt("--stats");
if (refDir && statsFile) {
  const st = JSON.parse(fs.readFileSync(statsFile, "utf-8"));
  const [W, H] = st.size;
  const gx = 12, gy = Math.max(4, Math.round((12 * H) / W));
  const nums = fs.readdirSync(refDir).map((f) => /^frame-(\d+)\.png$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  ref = new Map();
  if (nums.length) {
    const raw = execFileSync("ffmpeg", ["-v", "error", "-start_number", String(nums[0]), "-i", path.join(refDir, "frame-%06d.png"),
      "-vf", `scale=${gx}:${gy}:flags=area`, "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 1 << 30 });
    for (let i = 0; i * gx * gy < raw.length; i++) ref.set(nums[0] + i, z(raw.subarray(i * gx * gy, (i + 1) * gx * gy)));
  }
  // the picture's place in the capture: the window's content is the capture's bottom (a title bar above it)
  const head = lines.find((l) => l.startsWith("# glass")) ?? "";
  const num = (k) => Number(new RegExp(`${k}=([\\d.]+)`).exec(head)?.[1]);
  const [Wc, Hc, T] = [num("w"), num("h"), num("thumb")];
  const [iw, ih] = st.window, bar = st.bar;
  const ah = ih - bar, k = Math.min(iw / W, ah / H);
  const [fw, fh] = [W * k, H * k];
  const x0 = (iw - fw) / 2, y0 = Hc - ih + (ah - fh) / 2;
  const tw = Math.floor(Wc / T), th = Math.floor(Hc / T);
  const thumbs = fs.readFileSync(file + ".gray");
  screenGrid = (idx) => {
    const t = thumbs.subarray(idx * tw * th, (idx + 1) * tw * th);
    const g = new Float64Array(gx * gy);
    for (let cy = 0; cy < gy; cy++)
      for (let cx = 0; cx < gx; cx++) {
        // the thumbnail pixels inside the cell (an eighth in from its edges)
        const ax = (x0 + ((cx + 0.125) * fw) / gx) / T, bx = (x0 + ((cx + 0.875) * fw) / gx) / T;
        const ay = (y0 + ((cy + 0.125) * fh) / gy) / T, by = (y0 + ((cy + 0.875) * fh) / gy) / T;
        let sum = 0, n = 0;
        for (let y = Math.floor(ay); y <= Math.min(Math.ceil(by), th - 1); y++)
          for (let x = Math.floor(ax); x <= Math.min(Math.ceil(bx), tw - 1); x++) {
            sum += t[y * tw + x];
            n++;
          }
        g[cy * gx + cx] = n ? sum / n : 0;
      }
    return z(g);
  };
}
/** z-scored, so a correlation is a mean of products (the screen's colour and the reference's needn't match) */
function z(v) {
  const a = Array.from(v), n = a.length;
  const m = a.reduce((x, y) => x + y, 0) / n;
  const sd = Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / n) || 1;
  const out = a.map((x) => (x - m) / sd);
  out.sd = sd;
  return out;
}
const corr = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0) / a.length;
const cadence = {};
let uneven = 0, held = 0, longestMs = 0, skipped = 0, back = 0, stale = 0, samePicture = 0, refMissing = 0, unlike = 0;
const at = { uneven: [], held: [], skipped: [], stale: [], unlike: [] };
for (let i = 0; i < play.length; i++) {
  const s = play[i];
  if (i > 0) {
    const p = play[i - 1];
    const d = s.stamp - p.stamp;
    if (d > 1) {
      skipped += d - 1;
      at.skipped.push(p.stamp + 1);
    }
    if (d < 1) back++;
    if (s.hash === p.hash) samePicture++;
    if (ref) {
      const a = ref.get(p.stamp), b = ref.get(s.stamp);
      if (!a || !b) refMissing++;
      else {
        const g = screenGrid(s.idx);
        const own = corr(g, b), prev = corr(g, a);
        // a near-flat reference (a fade, a plain slide) has no pattern to match: only judged with one
        if (own < 0.6 && b.sd > 4) {
          unlike++;
          at.unlike.push(s.stamp);
          if (process.env.GLASS_DEBUG) console.error(`unlike f${s.stamp}: own ${own.toFixed(2)} prev ${prev.toFixed(2)} ref sd ${b.sd.toFixed(1)}`);
        }
        if (corr(a, b) < 0.97 && prev > own + 0.02) {
          stale++;
          at.stale.push(s.stamp);
        }
      }
    }
  }
  // the first frame's time includes the wait before play
  if (i > 0 && i < play.length - 1) {
    const ms = (play[i + 1].t - s.t) / 1e6;
    const n = Math.round((play[i + 1].t - s.t) / refresh);
    cadence[n] = (cadence[n] ?? 0) + 1;
    // ScreenCaptureKit's display times jitter by a few ms (they are not the panel's refreshes): uneven is a frame
    // off its time by three quarters of a refresh or more. presentedTime (the preview's stats, screen.cadence) is
    // the exact count.
    if (Math.abs(ms * 1e6 - expect * refresh) >= 0.75 * refresh) {
      uneven++;
      at.uneven.push(s.stamp);
    }
    if (n >= 2 * expect) {
      held++;
      at.held.push(s.stamp);
    }
    longestMs = Math.max(longestMs, ms);
  }
}
const firstOf = (v) => v.slice(0, 12);
const out = {
  hz, fps, refreshesPerFrame: expect,
  frames: play.length, from: play[0]?.stamp, to: play[play.length - 1]?.stamp,
  seconds: play.length > 1 ? Math.round((play[play.length - 1].t - play[0].t) / 1e7) / 100 : 0,
  cadence, uneven, held, longestMs: Math.round(longestMs * 10) / 10, skipped, back,
  samePicture, stale: ref ? stale : null, unlike: ref ? unlike : null, refMissing: ref ? refMissing : null,
  at: { uneven: firstOf(at.uneven), held: firstOf(at.held), skipped: firstOf(at.skipped), stale: firstOf(at.stale), unlike: firstOf(at.unlike) },
};
const j = opt("--json");
if (j) fs.writeFileSync(j, JSON.stringify(out, null, 2) + "\n");
const hist = Object.entries(cadence).map(([n, c]) => `${c}×${n}`).join(" ");
console.log(
  `on screen f${out.from}–f${out.to} (${out.frames} frames, ${out.seconds} s at ${hz} Hz): cadence ${hist} (want ${expect}); ` +
    `uneven ${uneven}, held ${held} (longest ${out.longestMs} ms), skipped ${skipped}, back ${back}` +
    (ref ? `, stale ${stale}, unlike ${unlike}` : `, same picture as the last ${samePicture} (no --ref: unverified)`),
);
