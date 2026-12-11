/**
 * client/chain/main.ts — the /chain/<episode> view: FST's second client.
 *
 * A real entry point in the same esbuild program as the editor, not a page with
 * a script glued to it. It shares the leaf modules that already exist:
 * `preview-player.ts` for the Web Audio wiring (equal-power ramps, gain
 * envelopes, node teardown) and `util.ts` for time formatting. The server side
 * likewise runs on `lib/audio/wav-peaks` and `lib/labels`.
 *
 * WHAT IT IS FOR. Lanes are stacked newest-first — the top is what the episode
 * sounds like today, and reading down walks backwards toward the tape. One
 * playhead and one zoom window govern every lane, because every pre-Descript
 * stage shares a timebase (measured: 8573.13 s ±1.2 ms across one episode's five
 * stages). Zoom until words are legible, then step down the stack on a fixed
 * playhead: the lane where the sound changes is the stage that changed it.
 *
 * It earns its keep already. One episode's "compressed" defect had three live
 * explanations — a gate cut, an edit cut, or a bad alignment — and no way to
 * separate them short of building a raw-audio forced aligner. Stacked, it is
 * one glance: the host's own mic is flat zero from 4746.50 s to 4753.35 s at the
 * `gate` lane and continuous at `normalize`. A 6.85-second over-cut. The word
 * survives only as bleed on the guest's mic, which is then re-voiced by Adobe.
 *
 * WORDS COME FROM THE PER-TRACK LABELS, drawn INTO each lane, because the
 * question is whether a word survived on the mic that owns it.
 *
 * Lanes are NOT level-matched. normalize carries +16.3 dB on the guest, the gate
 * mutes whole spans, Adobe re-voices. The contrast between lanes is the signal.
 */

import {
  tileSec,
  tileSpan,
  clearFetchQueue,
  enqueueFetch,
  getTile,
  nearestTile,
  putTile,
  tileBins,
  tileKey,
  zoomBucket,
} from "../peaks.js";
import { fmt } from "../util.js";
import { u } from "../mount.js";

// ── server payloads ─────────────────────────────────────────────────────────

interface Lane {
  speaker: string;
  path: string;
  missing: boolean;
  duration: number;
  peaksReady: boolean;
  /** Headroom the server applies so the lane can't clip. <= 0; 0 means untouched. */
  trimDb: number;
}

interface Stage {
  stage: string;
  edited: boolean;
  lanes: Lane[];
}

interface Manifest {
  episode: string;
  dataToml: string;
  projectId?: string;
  composition?: string;
  stages: Stage[];
}

/** A PeakBin is the tuple [min, max] of the mixed samples in that bin. */
type PeakBin = [number, number];

interface LabelWord {
  w: string;
  start: number;
  end: number;
}

/** A lane's canvas. Waveform bins live in the shared tile cache, not here. */
interface LaneCanvas extends HTMLCanvasElement {
  words?: LabelWord[];
}

// ── constants ───────────────────────────────────────────────────────────────

/**
 * Seconds fetched per request. NOT the length of a play — playback chains these
 * back to back for as long as you let it run (see pump()). It is only the
 * granularity at which audio is pulled, traded off against how fast a seek can
 * start making sound.
 */
const WINDOW_S = 8;

/** Keep at least this much audio scheduled beyond the playhead. */
const PREFETCH_AHEAD_S = 4;

/** Initial zoom: wide enough for a sentence, tight enough to read words. */
const INITIAL_SPAN_S = 12;

/**
 * Lane heights, cycled with [ and ]. Taller reads amplitude detail better;
 * shorter fits more of the stack on screen, and the whole point of the view is
 * seeing stages ABOVE and BELOW the one you're on, so this is a real trade
 * rather than a preference — hence a control instead of a constant.
 */
const LANE_HEIGHTS = [58, 96, 150, 220, 340, 520];
let laneHIdx = 1;
const laneH = (): number => LANE_HEIGHTS[laneHIdx];

// ── spectrogram ─────────────────────────────────────────────────────────────
// `g` puts a spectrogram on the SOLOED lane — the one you are hearing, and the
// one ↑/↓ steps through the stack. That pairing is the whole gesture: hold an
// instant, walk the stages, and watch what each one did to the spectrum. Which
// is what a waveform cannot show — a gate's noise floor, an enhancer inventing
// a top octave, a seam cutting broadband energy mid-syllable all read as
// roughly the same envelope.
//
// ONE lane at a time, like the editor's: it bounds the tile cache, and a
// spectrogram in a 96px lane is a smear. The soloed lane gets SPECTRO_H rather
// than the stack's height so the frequency axis is actually readable without
// pushing every other stage off screen — per-lane heights are fine here (each
// canvas carries its own style.height), unlike the editor's source lanes where
// uniform height is load-bearing for the drag hit-testing.
let spectroOn = false;
const SPECTRO_H = 360;
// One band per device pixel is the intent, and the spectro lane is 360 CSS px on a 2x
// display. 256 is the server's cap; below it the rows get stretched and stair-step.
const SPECTRO_BANDS = 256;
/** The lane a spectrogram is currently drawn on, or null. */
const spectroKey = (): string | null => (spectroOn ? solo : null);
const laneHFor = (key: string | undefined): number =>
  key && key === spectroKey() ? Math.max(SPECTRO_H, laneH()) : laneH();

/** Strip at the top of each lane reserved for words. */
const WORD_STRIP = 14;

/** Where the playhead sits while following playback (fraction across the view). */
const FOLLOW_POS = 0.35;

const EP = (window as unknown as { __CHAIN_EP: string }).__CHAIN_EP;

// ── state ───────────────────────────────────────────────────────────────────

let manifest: Manifest | null = null;
let duration = 0;
let playhead = 0;
let view0 = 0;
let view1 = INITIAL_SPAN_S;

/**
 * The lane you are listening to. ALWAYS exactly one.
 *
 * There is no "play them all" mode, and that is not a simplification: the lanes
 * are the same performance at successive stages, so summing them is ten
 * near-identical copies a few samples and a re-voicing apart. That comb-filters
 * into fuzz — it does not sound like a mix, it sounds broken. Comparison here is
 * SEQUENTIAL (step the solo down the stack on a fixed playhead), never
 * simultaneous.
 */
let solo: string | null = null;

/**
 * Waveforms go through the editor's tile cache (client/peaks.ts) rather than a
 * fetch per lane per viewport.
 *
 * The first cut asked the server for exactly the visible window at exactly the
 * canvas width, which is the "viewport-shaped key that changes every pixel of
 * motion" peaks.ts was written to kill: nothing was ever reusable, so every pan
 * refetched all ten lanes, and a drag flooded the socket pool
 * (ERR_INSUFFICIENT_RESOURCES — every lane blanking at once).
 *
 * Tiles are keyed on an ABSOLUTE source-clock grid at discrete zoom buckets, so
 * panning reuses whatever already covers the new span and a zoom inside a bucket
 * fetches nothing. A late response is still valid data — the key does not depend
 * on the viewport — so superseded work needs no cancelling, only the queue drop
 * that clearFetchQueue already does. Concurrency is capped at 6 in the scheduler.
 *
 * Our tile namespace is "c" (chain): ref = stage, track = speaker, so a lane
 * addresses its own stage's audio and can never collide with the editor's
 * fold/source tiles.
 */
const TILE_PREFIX = "c";

/**
 * How a lane is drawn. Three options, because the default hides the thing this
 * view exists to show.
 *
 *   peak — min/max per bin. Linear amplitude, same as the editor's default.
 *   rms  — average energy per bin (the editor's other mode, shared code path).
 *   db   — peak bins on a LOG scale, floored at DB_FLOOR.
 *
 * Why db matters here: at one episode's "compressed" word the host's mic carries the word
 * at -19.9 dBFS while the guest's is at +6.0. On a linear scale -19.9 is a squiggle
 * one pixel tall next to the guest's full-height trace, so "quiet but present" and
 * "digitally silent" look identical — and telling those two apart IS the
 * question the chain view answers. Measuring proved the gate lane was -inf and
 * the normalize lane was not; the picture couldn't. On a dB scale that gap is
 * plainly visible.
 *
 * peak/rms change what the SERVER computes, so they belong in the tile key. db
 * is a pure client-side transform of peak bins, so it must NOT be in the key —
 * toggling it repaints from cache with zero fetches.
 */
type WaveView = "peak" | "rms" | "db";
let waveView: WaveView = "peak";
const tileMode = (): "peak" | "rms" => (waveView === "rms" ? "rms" : "peak");

/** Amplitudes below this read as silence on the dB scale. */
const DB_FLOOR = -72;

/** Map a signed amplitude to a signed 0..1 height on the current scale. */
function scaleAmp(v: number): number {
  if (waveView !== "db") return v;
  const a = Math.abs(v);
  if (a <= 0) return 0;
  const db = 20 * Math.log10(a);
  if (db <= DB_FLOOR) return 0;
  const h = (db - DB_FLOOR) / -DB_FLOOR; // DB_FLOOR..0 dB → 0..1
  return v < 0 ? -h : h;
}

/** Lanes whose tiles arrived since the last paint — repainted on a short timer. */
let repaintTimer: number | undefined;

/**
 * Transport state.
 *
 * Playback is CONTINUOUS: successive WINDOW_S slices of the same file are
 * scheduled back to back on the AudioContext clock, so pressing space plays
 * until you stop it. The first cut played exactly one 8-second window and
 * halted, which made every act of listening a repeated button press.
 *
 * Joins are sample-contiguous rather than crossfaded. The windows are adjacent
 * slices of ONE file, so butting them together reconstructs the original signal
 * exactly; a crossfade would dip 3 dB every 8 seconds for no reason. Each
 * window is scheduled at the previous one's exact end (`schedCtx +=
 * buf.duration`), using the decoded buffer's own duration so resampling to the
 * context rate can't accumulate drift. De-clicking happens once, at the ends of
 * a session, via the master gain.
 *
 * `playSeq` invalidates in-flight fetches: a seek or lane change bumps it, and
 * any window that lands afterwards is dropped rather than played out of place.
 */
let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let live: AudioBufferSourceNode[] = [];
let playSeq = 0;
let playing = false;
let pumping = false;
/** Source time of the first scheduled sample, and the ctx instant it sounds at. */
let anchorSrc = 0;
let anchorCtx = 0;
/** Source time scheduled up to, and the ctx time the next window starts at. */
let schedSrc = 0;
let schedCtx = 0;
/** Follow the playhead while playing (off once you scrub or zoom by hand). */
let following = true;

const labelCache = new Map<string, { from: number; to: number; words: LabelWord[] }>();

const laneKey = (stage: string, speaker: string): string => `${stage}/${speaker}`;
const cssVar = (n: string): string => getComputedStyle(document.body).getPropertyValue(n);
const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ── boot ────────────────────────────────────────────────────────────────────

async function boot(): Promise<void> {
  manifest = (await (await fetch(u(`/chain/${EP}/manifest`))).json()) as Manifest;
  duration = Math.max(0, ...manifest.stages.flatMap((s) => s.lanes.map((l) => l.duration)));
  setView(0, Math.min(duration, INITIAL_SPAN_S));
  renderLanes();
  // Solo the first live lane so the first press of space is one stage, not ten.
  const first = manifest.stages.flatMap((s) => s.lanes.map((l) => ({ s, l }))).find((x) => !x.l.missing);
  if (first) setSolo(laneKey(first.s.stage, first.l.speaker));
  paintTime();
  applyLaneHeight(); // also does the first redraw
}

function renderLanes(): void {
  const host = el("lanes");
  host.innerHTML = "";
  let n = 0;
  for (const st of manifest!.stages) {
    const box = document.createElement("div");
    box.className = "stage";

    const head = document.createElement("div");
    head.className = "sh";
    head.textContent = st.stage;
    if (st.edited) {
      const tag = document.createElement("span");
      tag.className = "tag";
      // The one lane on a different clock — flagged rather than silently misaligned.
      // Accurate as of 2026-08-01: this stage names a project + composition, but
      // its lane paths are the SAME FILES as `enhance`, so what you see and hear
      // is the enhance audio on the source clock — a duplicate, not the cut. The
      // comp→source mapping the data.toml comment describes was never built.
      tag.textContent = "same files as enhance · comp mapping not built";
      head.appendChild(tag);
    }
    box.appendChild(head);

    for (const ln of st.lanes) {
      const key = laneKey(st.stage, ln.speaker);
      const row = document.createElement("div");
      row.className = "lane" + (ln.missing ? " dead" : "");
      row.dataset.key = key;

      const name = document.createElement("div");
      name.className = "lname";
      const hot = ++n <= 9 ? String(n) : "";
      // A lane held below unity is labelled with the amount. Silently attenuating
      // a lane in a view whose entire purpose is comparing levels between stages
      // would be indistinguishable from the stage itself being quieter.
      const trim = !ln.missing && ln.trimDb < -0.05 ? ` <i>${ln.trimDb.toFixed(1)} dB</i>` : "";
      name.innerHTML =
        `<b>${ln.speaker}</b><span>${ln.missing ? "file missing" : st.stage}` +
        (hot ? ` <kbd>${hot}</kbd>` : "") +
        trim +
        `</span>`;
      name.title = ln.missing
        ? ln.path
        : `${ln.path}${ln.trimDb < -0.05 ? `\n\nplayed at ${ln.trimDb.toFixed(1)} dB — this file peaks above full scale and would clip otherwise` : ""}`;
      // Click a name to hear that stage: solo AND play, since selecting a lane
      // and then hunting for the play button is the same intent in two steps.
      name.onclick = () => {
        if (ln.missing) return;
        setSolo(key);
        void play();
      };
      row.appendChild(name);

      const cv = document.createElement("canvas") as LaneCanvas;
      cv.dataset.key = key;
      cv.style.height = `${laneHFor(key)}px`;
      // Press-and-drag scrubs. Pointer capture means the drag survives leaving
      // the canvas — you can slide up and down the stack mid-drag and keep the
      // same playhead, which is the gesture this whole view exists for.
      cv.onpointerdown = (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        // Touching a lane makes it the one you're hearing. Soloing only on the
        // name (or only at boot) meant scrubbing a lane to inspect it left you
        // still listening to a different stage — the exact confusion this view
        // is meant to remove. Solo does not start playback; it does switch what
        // an already-running playback is playing (handled on pointerup).
        if (!ln.missing) setSolo(key);
        cv.setPointerCapture(e.pointerId);
        scrubbing = true;
        following = false;
        seekTo(cv, e.clientX);
      };
      cv.onpointermove = (e) => {
        if (scrubbing) seekTo(cv, e.clientX);
      };
      cv.onpointerup = (e) => {
        if (!scrubbing) return;
        scrubbing = false;
        try {
          cv.releasePointerCapture(e.pointerId);
        } catch {
          /* already released */
        }
        // Resume from the new spot rather than from where the drag began.
        if (playing) void play();
      };
      cv.onwheel = (e) => {
        if (!e.ctrlKey && !e.metaKey) return; // ⌘/ctrl-scroll (or pinch) = zoom
        e.preventDefault();
        zoom(e.deltaY > 0 ? 1.25 : 0.8);
      };
      row.appendChild(cv);
      box.appendChild(row);
    }
    host.appendChild(box);
  }
}

/** True while a pointer drag owns the playhead. */
let scrubbing = false;

/** Map a client X on a lane canvas to a source time and move the playhead there. */
function seekTo(cv: HTMLCanvasElement, clientX: number): void {
  const r = cv.getBoundingClientRect();
  const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  seek(view0 + f * (view1 - view0), { resume: false });
}

/** Apply the current lane height to every canvas and repaint. */
function applyLaneHeight(): void {
  for (const cv of document.querySelectorAll<LaneCanvas>(".lane canvas")) {
    cv.style.height = `${laneHFor(cv.dataset.key)}px`;
  }
  const l = document.getElementById("laneh");
  if (l) l.textContent = `${laneH()}px`;
  redraw();
}

function setSolo(key: string | null): void {
  solo = key;
  for (const row of document.querySelectorAll<HTMLElement>(".lane")) {
    row.classList.toggle("solo", row.dataset.key === solo);
    row.classList.toggle("muted", solo !== null && row.dataset.key !== solo);
  }
  const l = el("solostate");
  if (l) l.textContent = solo ?? "—";
  // The spectrogram rides the SOLO, so stepping the stack moves it — and the lane it
  // moves to has to grow while the one it left shrinks back.
  if (spectroOn) applyLaneHeight();
}

/** Every playable lane, in stack order. */
function liveLanes(): Array<{ stage: string; speaker: string }> {
  return manifest!.stages.flatMap((s) =>
    s.lanes.filter((l) => !l.missing).map((l) => ({ stage: s.stage, speaker: l.speaker })),
  );
}

/** The single lane to play: the soloed one, else the first live lane. */
function audibleLane(): { stage: string; speaker: string } | null {
  const all = liveLanes();
  return all.find((l) => laneKey(l.stage, l.speaker) === solo) ?? all[0] ?? null;
}

// ── viewport ────────────────────────────────────────────────────────────────

function setView(a: number, b: number): void {
  const span = Math.max(0.4, Math.min(duration || 1, b - a));
  view0 = Math.max(0, Math.min((duration || span) - span, a));
  view1 = view0 + span;
  const s = el("span");
  if (s) s.textContent = span < 1 ? `${span.toFixed(2)}s` : `${span.toFixed(1)}s`;
}

function zoom(factor: number): void {
  const span = (view1 - view0) * factor;
  const anchor = Math.max(view0, Math.min(view1, playhead)); // hold the playhead put
  const frac = (anchor - view0) / (view1 - view0 || 1);
  setView(anchor - span * frac, anchor - span * frac + span);
  redraw();
}

/**
 * Keep the playhead in view. In follow mode the window slides continuously so
 * the playhead stays put at FOLLOW_POS; otherwise it only intervenes when the
 * playhead would leave the window. The earlier version always jumped by 40–60%
 * of a span, which during continuous playback turned into a page-flip every few
 * seconds — exactly the motion that makes it hard to watch one spot across lanes.
 */
function ensureVisible(): boolean {
  const span = view1 - view0;
  if (following && playing) {
    const want = Math.max(0, playhead - span * FOLLOW_POS);
    if (Math.abs(want - view0) < span * 1e-3) return false;
    setView(want, want + span);
    return true;
  }
  if (playhead < view0 + span * 0.05) setView(playhead - span * 0.4, playhead - span * 0.4 + span);
  else if (playhead > view1 - span * 0.05) setView(playhead - span * 0.6, playhead - span * 0.6 + span);
  else return false;
  return true;
}

function seek(t: number, opts: { resume?: boolean } = {}): void {
  playhead = Math.max(0, Math.min(duration, t));
  paintTime();
  if (ensureVisible()) redraw();
  else refreshAll();
  if (opts.resume !== false && playing) void play();
}

function paintTime(): void {
  el("time").textContent = `${fmt(playhead)} / ${fmt(duration)}`;
}

// ── drawing ─────────────────────────────────────────────────────────────────

function redraw(): void {
  // A relayout makes queued-but-unstarted jobs the wrong priority (their span may
  // no longer be visible); in-flight ones are left alone because their tiles are
  // viewport-independent and still worth caching.
  clearFetchQueue();
  drawOverview();
  for (const cv of document.querySelectorAll<LaneCanvas>(".lane canvas")) drawLane(cv);
}

/**
 * A playback/scroll frame: request whatever tiles the new window needs and
 * paint. Deliberately does NOT resize canvases or clear the fetch queue —
 * follow mode runs this every animation frame, and reassigning canvas.width
 * reallocates the backing store each time.
 */
function refreshAll(): void {
  drawOverview();
  for (const cv of document.querySelectorAll<LaneCanvas>(".lane canvas")) {
    ensureTiles(cv);
    paint(cv);
  }
}

/** Coalesce the repaints triggered by tiles landing one after another. */
function scheduleRepaint(): void {
  window.clearTimeout(repaintTimer);
  repaintTimer = window.setTimeout(() => refreshAll(), 24);
}

/** Queue one tile fetch. Deduped against cache + in-flight by the scheduler. */
/** The spectro tile key for a lane tile. Prefix "S" and the band count in `mode`,
 *  matching the editor's convention so both views share peaks.ts's cache + LRU. */
function spectroKeyFor(stage: string, speaker: string, bucket: number, ti: number): string {
  return tileKey("S", stage, speaker, bucket, ti, SPECTRO_BANDS);
}
/** Queue one spectrogram tile. An EMPTY body means the lane's PCM cache is still
 *  decoding — don't cache that, or the lane stays black forever. */
function enqueueSpectroTile(stage: string, speaker: string, bucket: number, ti: number): void {
  const key = spectroKeyFor(stage, speaker, bucket, ti);
  const [s0, s1] = tileSpan(ti, bucket);
  const url =
    `/chain/${EP}/spectro?stage=${encodeURIComponent(stage)}&speaker=${encodeURIComponent(speaker)}` +
    `&s0=${s0}&s1=${s1}&n=${Math.min(1024, tileBins(bucket))}&bands=${SPECTRO_BANDS}`;
  enqueueFetch(url, key, (p) => {
    const cells = p as Uint8Array;
    if (!cells || cells.length === 0) return;
    putTile("S", key, cells);
    scheduleRepaint();
  }, true);
}

function enqueueTile(stage: string, speaker: string, bucket: number, ti: number): void {
  const key = tileKey(TILE_PREFIX, stage, speaker, bucket, ti, tileMode());
  const [s0, s1] = tileSpan(ti, bucket);
  const url =
    `/chain/${EP}/peaks?stage=${encodeURIComponent(stage)}&speaker=${encodeURIComponent(speaker)}` +
    `&s0=${s0}&s1=${s1}&n=${tileBins(bucket)}&mode=${tileMode()}`;
  enqueueFetch(url, key, (p) => {
    const r = p as { peaks?: PeakBin[]; decoding?: boolean };
    // A cold lane answers {decoding:true} while the one-time PCM decode runs.
    // Don't cache that as a tile — it would pin an empty waveform forever.
    if (!r.peaks) return;
    putTile(TILE_PREFIX, key, r.peaks);
    scheduleRepaint();
  });
}

async function labelsFor(speaker: string, s0: number, s1: number): Promise<LabelWord[]> {
  const hit = labelCache.get(speaker);
  if (hit && hit.from <= s0 && hit.to >= s1) return hit.words;
  const pad = s1 - s0;
  const from = Math.max(0, s0 - pad);
  const to = Math.min(duration, s1 + pad);
  try {
    const r = (await (
      await fetch(u(`/chain/${EP}/labels?speaker=${speaker}&s0=${from}&s1=${to}`))
    ).json()) as { words?: LabelWord[] };
    const words = r.words ?? [];
    labelCache.set(speaker, { from, to, words });
    return words;
  } catch {
    return [];
  }
}

/**
 * Size the canvas, make sure the tiles covering the window are requested, and
 * paint immediately from whatever is cached. Synchronous on purpose: a lane
 * never waits on the network to draw, it draws what it has and repaints as
 * tiles land (stale-while-revalidate, via nearestTile).
 */
/** Request any tiles the current window needs that aren't cached already. */
function ensureTiles(cv: LaneCanvas): void {
  const [stage, speaker] = (cv.dataset.key ?? "/").split("/");
  const bucket = zoomBucket((cv.clientWidth || 800) / Math.max(1e-6, view1 - view0));
  const tsec = tileSec(bucket);
  const ti0 = Math.floor(view0 / tsec);
  const ti1 = Math.floor((view1 - 1e-9) / tsec);
  const wantSpectro = cv.dataset.key === spectroKey();
  for (let ti = ti0; ti <= ti1; ti++) {
    if (getTile(TILE_PREFIX, tileKey(TILE_PREFIX, stage, speaker, bucket, ti, tileMode())) === undefined) {
      enqueueTile(stage, speaker, bucket, ti);
    }
    if (wantSpectro && getTile("S", spectroKeyFor(stage, speaker, bucket, ti)) === undefined) {
      enqueueSpectroTile(stage, speaker, bucket, ti);
    }
  }
}

function drawLane(cv: LaneCanvas): void {
  const speaker = (cv.dataset.key ?? "/").split("/")[1];
  const w = cv.clientWidth || 800;
  const wantW = Math.round(w * devicePixelRatio);
  const wantH = Math.round(laneHFor(cv.dataset.key) * devicePixelRatio);
  // Only reassign on a real change — writing canvas.width reallocates and clears.
  if (cv.width !== wantW) cv.width = wantW;
  if (cv.height !== wantH) cv.height = wantH;

  ensureTiles(cv);
  void labelsFor(speaker, view0, view1).then((words) => {
    cv.words = words;
    paint(cv);
  });
  paint(cv);
}

// ── palette + display window ────────────────────────────────────────────────
//
// The cells are dB over a WIDE capture range (-78..-8 dBFS in 0.27 dB steps) and speech
// only ever occupies the middle of it. Painting that range straight onto a palette is
// why the first version looked washed out: the loud parts never reached the top of the
// map and the bottom third was spent on air that should just be black. So the palette is
// not applied to the byte — it is applied to the byte RE-WINDOWED between a black point
// and a white point, which is the "tune the colour" control iZotope gives you and the
// single biggest reason its pictures read better than a straight dump.
//
// Both dials are pure display: they fold into one 256-entry lookup, so moving them is a
// repaint out of the tile cache with no refetch and no re-analysis. That is the whole
// reason the wire format is dB cells instead of a baked image.
//
// On palette choice — inferno is the default because it sweeps black → purple → red →
// orange → yellow → white, so it spends real colour on the range speech lives in instead
// of cividis's two hues. It is still safe for red-green colour blindness: it is strictly
// monotonic in LIGHTNESS, so the ordering is carried by brightness and the hue is only
// ever a bonus cue. Cividis is kept as the strict-CVD option and grey as the honest one.
const PALETTES: Array<{ name: string; stops: number[][] }> = [
  { name: "inferno", stops: [
    [0, 0, 4], [11, 7, 45], [40, 11, 84], [76, 17, 108], [111, 26, 110], [147, 38, 103],
    [181, 54, 85], [212, 80, 58], [236, 113, 26], [250, 159, 12], [251, 192, 40], [252, 255, 164],
  ] },
  { name: "cividis", stops: [
    [6, 8, 16], [0, 32, 76], [0, 67, 110], [45, 101, 111], [93, 135, 107], [152, 171, 92], [253, 231, 55],
  ] },
  { name: "grey", stops: [[0, 0, 0], [255, 255, 255]] },
];

// Byte 0 is the floor (limit - drange), byte 255 is limit — kept in step with
// lib/audio/spectro.ts, which owns the quantiser.
const CELL_LIMIT = -8, CELL_DRANGE = 70;
const cellDb = (v: number): number => CELL_LIMIT - CELL_DRANGE + (v / 255) * CELL_DRANGE;

let palette = 0;
// Defaults chosen off where speech actually sits: band energy peaks near -25 dBFS and a
// clean room floor sits near -65, so black at 48 (~-65 dB) and white at 215 (~-19 dB)
// puts the whole palette across the part of the range that carries information.
let blackPt = 48, whitePt = 215;

const SPECTRO_LUT = new Uint8Array(256 * 3);
function rebuildLut(): void {
  const stops = PALETTES[palette].stops;
  const lo = Math.min(blackPt, whitePt - 1), hi = Math.max(whitePt, lo + 1);
  for (let i = 0; i < 256; i++) {
    const u = Math.max(0, Math.min(1, (i - lo) / (hi - lo)));
    const t = u * (stops.length - 1), j = Math.min(stops.length - 2, Math.floor(t)), f = t - j;
    for (let c = 0; c < 3; c++) SPECTRO_LUT[i * 3 + c] = stops[j][c] + (stops[j + 1][c] - stops[j][c]) * f;
  }
}
rebuildLut();

/** Reflect the dials in the toolbar and repaint from cache — no refetch. */
function spectroDials(): void {
  const l = document.getElementById("spectrodial");
  if (l) {
    l.textContent = spectroOn
      ? `${PALETTES[palette].name} · black ${cellDb(blackPt).toFixed(0)} dB · white ${cellDb(whitePt).toFixed(0)} dB`
      : "";
  }
  rebuildLut();
  redraw();
}

// One reusable scratch canvas: cells are painted at native resolution into ImageData and
// stretched by drawImage, so the browser does the scaling and nothing allocates per tile.
let spectroScratch: HTMLCanvasElement | null = null;

function paintSpectro(
  cv: LaneCanvas, g: CanvasRenderingContext2D, px: (t: number) => number, top: number, h: number,
): void {
  const [stage, speaker] = (cv.dataset.key ?? "/").split("/");
  const bucket = zoomBucket((cv.clientWidth || 800) / Math.max(1e-6, view1 - view0));
  const tsec = tileSec(bucket);
  if (!spectroScratch) spectroScratch = document.createElement("canvas");
  const sc = spectroScratch;
  for (let ti = Math.floor(view0 / tsec); ti <= Math.floor((view1 - 1e-9) / tsec); ti++) {
    const cells = getTile("S", spectroKeyFor(stage, speaker, bucket, ti));
    if (!cells || !cells.length) continue;   // still decoding / in flight — waveform carries the lane
    const nt = Math.floor(cells.length / SPECTRO_BANDS);
    if (nt < 1) continue;
    const [ts, te] = tileSpan(ti, bucket);
    const a0 = Math.max(view0, ts), a1 = Math.min(view1, te);
    if (a1 <= a0) continue;
    const c0 = Math.max(0, Math.floor(((a0 - ts) / (te - ts)) * nt));
    const c1 = Math.min(nt, Math.ceil(((a1 - ts) / (te - ts)) * nt));
    const cols = c1 - c0;
    if (cols <= 0) continue;
    if (sc.width < cols || sc.height < SPECTRO_BANDS) {
      sc.width = Math.max(sc.width, cols);
      sc.height = Math.max(sc.height, SPECTRO_BANDS);
    }
    const sctx = sc.getContext("2d");
    if (!sctx) return;
    const img = sctx.createImageData(cols, SPECTRO_BANDS);
    const d = img.data;
    for (let t = 0; t < cols; t++) {
      const src = (c0 + t) * SPECTRO_BANDS;
      for (let b = 0; b < SPECTRO_BANDS; b++) {
        const v = cells[src + b] | 0;
        // b=0 is the LOWEST band; canvas y grows downward, so flip — spectrograms
        // read low-frequency-at-the-bottom.
        const o = (((SPECTRO_BANDS - 1 - b) * cols) + t) * 4;
        d[o] = SPECTRO_LUT[v * 3];
        d[o + 1] = SPECTRO_LUT[v * 3 + 1];
        d[o + 2] = SPECTRO_LUT[v * 3 + 2];
        d[o + 3] = 255;
      }
    }
    sctx.putImageData(img, 0, 0);
    g.imageSmoothingEnabled = false;
    g.drawImage(sc, 0, 0, cols, SPECTRO_BANDS, px(a0), top, px(a1) - px(a0), h);
  }
}

function paint(cv: LaneCanvas): void {
  const g = cv.getContext("2d")!;
  const W = cv.width;
  const H = cv.height;
  const top = WORD_STRIP * devicePixelRatio;
  const waveH = H - top;
  const mid = top + waveH / 2;
  g.clearRect(0, 0, W, H);

  const px = (t: number): number => ((t - view0) / (view1 - view0)) * W;

  // On a spectrogram lane the WAVEFORM goes and the WORDS stay. The envelope was an
  // overlaid legend for where you are, but it is drawn in the same pixels as the thing
  // you switched views to read — a bright trace straight through the mid-frequencies,
  // which is where a gate's damage and an enhancer's inventions both live. The words
  // are the better legend anyway: they say where you are without covering anything,
  // since the text sits in its own strip above the cells.
  const spec = cv.dataset.key === spectroKey();

  g.font = `${10.5 * devicePixelRatio}px -apple-system, sans-serif`;
  g.textBaseline = "top";
  for (const wd of cv.words ?? []) {
    const x0 = px(wd.start);
    const x1 = px(wd.end);
    if (x1 < 0 || x0 > W) continue;
    // The word's body tint is skipped under a spectrogram — the cells paint over it, so
    // it would be invisible work; the boundary ticks below carry the same information.
    if (!spec) {
      g.fillStyle = cssVar("--wordbg");
      g.fillRect(x0, top, Math.max(1, x1 - x0), waveH);
    }
    g.fillStyle = cssVar("--word");
    if (g.measureText(wd.w).width < x1 - x0 + 6 * devicePixelRatio) {
      g.fillText(wd.w, x0 + devicePixelRatio, 1);
    }
  }

  // Cells are dB bytes, so the palette lives here and a contrast change is a repaint from
  // cache with no refetch — the reason the wire format is cells and not an image.
  if (spec) {
    paintSpectro(cv, g, px, top, waveH);
    // Word EDGES over the cells, faint. Without the body tint there is nothing tying a
    // spectral event to a word, and "which word did the gate eat" is the question this
    // view exists to answer — a hairline at each boundary answers it without hiding a
    // single cell the way a filled tint would.
    g.fillStyle = cssVar("--word");
    g.globalAlpha = 0.28;
    for (const wd of cv.words ?? []) {
      const x0 = px(wd.start);
      if (x0 < 0 || x0 > W) continue;
      g.fillRect(x0, top, Math.max(1, devicePixelRatio), H - top);
    }
    g.globalAlpha = 1;
  }

  // Waveform, tile by tile — skipped entirely on a spectrogram lane (see `spec` above).
  // Each tile owns an absolute span of source time (width varies
  // by bucket — peaks.ts tileSec) and its OWN bin count, so a coarser-bucket fallback still
  // maps correctly: slice against the span the RETURNED tile covers, never the one wanted.
  // That is what keeps a span from going blank while the right-bucket tile is in flight.
  const [stage, speaker] = (cv.dataset.key ?? "/").split("/");
  const bucket = zoomBucket((cv.clientWidth || 800) / Math.max(1e-6, view1 - view0));
  g.fillStyle = cssVar("--wave");
  const tsec = tileSec(bucket);
  const ti0 = Math.floor(view0 / tsec);
  const ti1 = spec ? ti0 - 1 : Math.floor((view1 - 1e-9) / tsec);
  for (let ti = ti0; ti <= ti1; ti++) {
    const near = nearestTile(TILE_PREFIX, stage, speaker, tileMode(), ti, bucket);
    if (!near) continue;
    const bins = near.bins;
    if (!bins.length) continue;
    const [wt0, wt1] = tileSpan(ti, bucket);          // the span we WANT to paint
    const [bs, be] = tileSpan(near.tileIndex, near.bucket);  // the span the bins COVER
    const a0 = Math.max(view0, wt0);
    const a1 = Math.min(view1, wt1);
    if (a1 <= a0) continue;
    const b0 = ((a0 - bs) / (be - bs)) * bins.length;
    const b1 = ((a1 - bs) / (be - bs)) * bins.length;
    const spanPx = px(a1) - px(a0);
    const perBin = spanPx / Math.max(1e-6, b1 - b0);
    for (let b = Math.floor(b0); b < Math.ceil(b1) && b < bins.length; b++) {
      const [lo, hi] = bins[b];
      const x = px(a0) + (b - b0) * perBin;
      const y0 = mid - scaleAmp(hi) * (waveH / 2);
      const y1 = mid - scaleAmp(lo) * (waveH / 2);
      g.fillRect(x, y0, Math.max(1, perBin), Math.max(1, y1 - y0));
    }
  }

  // Playhead: a solid 2px rule the full height of the lane, plus a wedge at the
  // top. At the zoom levels this view is used at, a hairline sits among dozens
  // of waveform spikes of the same width and is genuinely hard to find — which
  // matters when the task is holding one instant fixed while stepping lanes.
  if (playhead >= view0 && playhead <= view1) {
    const x = px(playhead);
    const w = Math.max(2, 2 * devicePixelRatio);
    g.fillStyle = cssVar("--play");
    g.fillRect(x - w / 2, 0, w, H);
    const s = 4 * devicePixelRatio;
    g.beginPath();
    g.moveTo(x - s, 0);
    g.lineTo(x + s, 0);
    g.lineTo(x, s * 1.6);
    g.closePath();
    g.fill();
  }
}

/** Whole-episode strip: where the window sits; click to jump. */
function drawOverview(): void {
  const cv = el<HTMLCanvasElement>("overview");
  const w = cv.clientWidth || 800;
  cv.width = w * devicePixelRatio;
  cv.height = 24 * devicePixelRatio;
  const g = cv.getContext("2d")!;
  g.clearRect(0, 0, cv.width, cv.height);
  if (!duration) return;
  g.fillStyle = cssVar("--wordbg");
  const x0 = (view0 / duration) * cv.width;
  const x1 = (view1 / duration) * cv.width;
  g.fillRect(x0, 0, Math.max(2, x1 - x0), cv.height);
  g.fillStyle = cssVar("--play");
  g.fillRect((playhead / duration) * cv.width, 0, Math.max(1, devicePixelRatio), cv.height);
}

// ── transport ───────────────────────────────────────────────────────────────

/** De-click ramp at the start and end of a play session. */
const RAMP_S = 0.008;

/** Fetch and decode one window of a lane. Null if it isn't playable. */
async function fetchWindow(
  lane: { stage: string; speaker: string },
  s0: number,
  s1: number,
): Promise<AudioBuffer | null> {
  const q = new URLSearchParams({
    stage: lane.stage,
    speaker: lane.speaker,
    s0: String(s0),
    s1: String(s1),
  });
  try {
    const res = await fetch(u(`/chain/${EP}/audio?${q}`));
    // The route answers JSON on error (missing file, bad window) with a 200, so
    // content-type is the discriminator, not res.ok.
    if (!res.ok || (res.headers.get("content-type") ?? "").includes("json")) return null;
    return await ctx!.decodeAudioData(await res.arrayBuffer());
  } catch {
    return null;
  }
}

/** Where the playhead is right now, from the audio clock. */
function currentSrc(): number {
  if (!playing || !ctx) return playhead;
  return Math.max(0, Math.min(duration, anchorSrc + (ctx.currentTime - anchorCtx)));
}

/**
 * Keep audio scheduled ahead of the playhead until stopped or out of file.
 * Single-flight: `pumping` guards re-entry, `seq` retires work from a superseded
 * session so a late window can never be spliced into the current one.
 */
async function pump(seq: number): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    const lane = audibleLane();
    if (!lane) return;
    while (playing && playSeq === seq && schedSrc < duration) {
      if (schedSrc - currentSrc() > PREFETCH_AHEAD_S) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      const s0 = schedSrc;
      const s1 = Math.min(duration, s0 + WINDOW_S);
      if (s1 <= s0) break;
      const buf = await fetchWindow(lane, s0, s1);
      if (!playing || playSeq !== seq) return; // superseded mid-fetch — drop it
      if (!buf || !ctx || !master) break;

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(master);
      // If a fetch ran long we've already passed schedCtx; starting in the past
      // throws, so clamp forward and accept the gap rather than dying.
      const at = Math.max(schedCtx, ctx.currentTime + 0.005);
      try {
        src.start(at);
      } catch {
        break;
      }
      live.push(src);
      src.onended = () => {
        live = live.filter((x) => x !== src);
      };
      schedCtx = at + buf.duration;
      schedSrc = s1;
    }
  } finally {
    pumping = false;
  }
}

async function play(): Promise<void> {
  teardown();
  ctx = ctx ?? new AudioContext();
  await ctx.resume();
  if (!audibleLane()) return;

  const seq = ++playSeq;
  playing = true;
  following = true; // a fresh play re-arms follow; scrubbing turns it back off
  anchorSrc = playhead;
  anchorCtx = ctx.currentTime + RAMP_S;
  schedSrc = playhead;
  schedCtx = anchorCtx;

  master = ctx.createGain();
  master.connect(ctx.destination);
  master.gain.setValueAtTime(0, ctx.currentTime);
  master.gain.linearRampToValueAtTime(1, anchorCtx + RAMP_S);

  el("play").innerHTML = "&#9632; stop";
  void pump(seq);
  requestAnimationFrame(tick);
}

/** Tear down audio nodes without touching UI state. */
function teardown(): void {
  for (const s of live) {
    try {
      s.stop();
    } catch {
      /* already stopped */
    }
    try {
      s.disconnect();
    } catch {
      /* already disconnected */
    }
  }
  live = [];
  try {
    master?.disconnect();
  } catch {
    /* already disconnected */
  }
  master = null;
}

function stop(): void {
  playSeq++; // retire any in-flight window fetch
  playing = false;
  // Ramp the master down before tearing nodes out, or stopping mid-waveform
  // clicks. The nodes outlive the ramp by a hair and are then dropped.
  if (ctx && master) {
    const g = master;
    const t = ctx.currentTime;
    try {
      g.gain.cancelScheduledValues(t);
      g.gain.setValueAtTime(g.gain.value, t);
      g.gain.linearRampToValueAtTime(0, t + RAMP_S);
    } catch {
      /* context closed */
    }
    const dying = live;
    live = [];
    master = null;
    window.setTimeout(() => {
      for (const s of dying) {
        try {
          s.stop();
        } catch {
          /* already stopped */
        }
        try {
          s.disconnect();
        } catch {
          /* already disconnected */
        }
      }
      try {
        g.disconnect();
      } catch {
        /* already disconnected */
      }
    }, RAMP_S * 1000 + 30);
  } else {
    teardown();
  }
  const b = document.getElementById("play");
  if (b) b.innerHTML = "&#9654; play";
}

function tick(): void {
  if (!playing || !ctx) return;
  if (!scrubbing) playhead = currentSrc();
  paintTime();
  ensureVisible();
  refreshAll();
  if (playhead >= duration - 1e-3 && schedSrc >= duration) {
    stop();
    return;
  }
  requestAnimationFrame(tick);
}

// ── keys ────────────────────────────────────────────────────────────────────

document.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement)?.tagName === "INPUT") return;
  const rows = [...document.querySelectorAll<HTMLElement>(".lane")];
  switch (e.key) {
    case " ":
      e.preventDefault();
      playing ? stop() : void play();
      return;
    // preventDefault matters: #lanes scrolls, so an un-swallowed arrow scrolls
    // the list instead of moving the playhead.
    case "ArrowLeft":
      e.preventDefault();
      seek(playhead - (e.shiftKey ? 5 : 1));
      return;
    case "ArrowRight":
      e.preventDefault();
      seek(playhead + (e.shiftKey ? 5 : 1));
      return;
    case "ArrowUp":
    case "ArrowDown": {
      e.preventDefault(); // step the solo up/down the stack — the core gesture
      const i = rows.findIndex((r) => r.dataset.key === solo);
      const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next?.dataset.key) {
        setSolo(next.dataset.key);
        void play();
      }
      return;
    }
    case "+":
    case "=":
      e.preventDefault();
      zoom(0.65);
      return;
    case "-":
    case "_":
      e.preventDefault();
      zoom(1.55);
      return;
    case "g":
    case "G":
      e.preventDefault();
      // Toggle, not a cycle: the lane is already chosen by the solo, and ↑/↓ moves it.
      spectroOn = !spectroOn;
      applyLaneHeight();   // the spectro lane grows/shrinks; also repaints
      spectroDials();
      return;
    // Colour dials. All three are display-only — they rebuild one lookup table and
    // repaint out of the tile cache, so they cost nothing and can be held down.
    case "c":
    case "C":
      e.preventDefault();
      palette = (palette + 1) % PALETTES.length;
      spectroDials();
      return;
    case ",":
    case ".": {
      e.preventDefault();
      // Unshifted moves the black point (what counts as silence), shifted moves the
      // white point (what counts as loud). Black is the one you reach for constantly —
      // it is how you stop looking at room tone — so it gets the bare key.
      const d = (e.key === "." ? 1 : -1) * 4;
      if (e.shiftKey) whitePt = Math.max(blackPt + 8, Math.min(255, whitePt + d));
      else blackPt = Math.max(0, Math.min(whitePt - 8, blackPt + d));
      spectroDials();
      return;
    }
    case "<":
    case ">": {
      e.preventDefault(); // shift+,/. arrives as < / > on most layouts
      whitePt = Math.max(blackPt + 8, Math.min(255, whitePt + (e.key === ">" ? 4 : -4)));
      spectroDials();
      return;
    }
    case "[":
      e.preventDefault();
      laneHIdx = Math.max(0, laneHIdx - 1);
      applyLaneHeight();
      return;
    case "]":
      e.preventDefault();
      laneHIdx = Math.min(LANE_HEIGHTS.length - 1, laneHIdx + 1);
      applyLaneHeight();
      return;
    case "f":
      // Re-arm follow after a scrub, without restarting playback.
      following = true;
      return;
    case "Escape": {
      // Back to the top of the stack (what the episode sounds like today),
      // since "no lane" is not a meaningful state when playback is single-lane.
      const top = rows[0]?.dataset.key;
      if (top) setSolo(top);
      return;
    }
    default:
      break;
  }
  const n = parseInt(e.key, 10);
  if (n >= 1 && n <= 9 && rows[n - 1]?.dataset.key) {
    setSolo(rows[n - 1].dataset.key!);
    void play();
  }
});

el("play").onclick = () => (playing ? stop() : void play());
el("zin").onclick = () => zoom(0.65);
el("zout").onclick = () => zoom(1.55);
const waveSel = el<HTMLSelectElement>("wave");
waveSel.onchange = () => {
  const prev = tileMode();
  waveView = waveSel.value as WaveView;
  // peak↔db is a repaint from the same tiles; only a peak↔rms flip needs data.
  if (tileMode() === prev) refreshAll();
  else redraw();
};

el("taller").onclick = () => {
  laneHIdx = Math.min(LANE_HEIGHTS.length - 1, laneHIdx + 1);
  applyLaneHeight();
};
el("shorter").onclick = () => {
  laneHIdx = Math.max(0, laneHIdx - 1);
  applyLaneHeight();
};
/**
 * Parse a timecode the way a person writes one down.
 *
 * Accepts what the readouts and the findings actually contain: `m:ss.hh` (what
 * fmt() prints, e.g. 79:09.47), `h:mm:ss` (how comp positions get quoted), and
 * bare seconds (what measurements produce, e.g. 4749.469). Returns null on
 * anything else so a typo leaves the playhead alone rather than jumping to 0.
 */
export function parseTimecode(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t)) return null;
  const parts = t.split(":").map(Number);
  if (parts.some((n) => !isFinite(n))) return null;
  // 1 part = seconds, 2 = m:ss, 3 = h:mm:ss. Seconds may carry a fraction.
  const secs = parts.reduce((acc, n) => acc * 60 + n, 0);
  return isFinite(secs) ? secs : null;
}

const gotoBox = el<HTMLInputElement>("goto");
gotoBox.onkeydown = (e) => {
  if (e.key !== "Enter") return;
  const t = parseTimecode(gotoBox.value);
  if (t === null) {
    gotoBox.select();
    return;
  }
  // Centre the window on the target instead of just moving the playhead — a
  // jump to a word you can't see is not navigation.
  const span = view1 - view0;
  setView(t - span / 2, t + span / 2);
  playhead = Math.max(0, Math.min(duration, t));
  paintTime();
  redraw();
  if (playing) void play();
  gotoBox.blur();
};

el("overview").onclick = (e) => {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const t = ((e.clientX - r.left) / r.width) * duration;
  const span = view1 - view0;
  setView(t - span / 2, t + span / 2);
  seek(t, { resume: false });
  redraw();
  if (playing) void play(); // restart the stream at the new spot
};
let resizeTimer: number | undefined;
window.addEventListener("resize", () => {
  // A drag-resize fires this continuously; redraw once the drag settles.
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => redraw(), 150);
});

void boot();
