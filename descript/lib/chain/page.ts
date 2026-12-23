/**
 * lib/chain/page.ts — the /chain/<episode> page: FST's second view.
 *
 * THE INTERACTION. Lanes are stacked newest-first — the top is what the episode
 * sounds like today, and reading down walks backwards toward the tape. One
 * playhead and one zoom window govern every lane, because every pre-Descript
 * stage shares a timebase (measured: 8573.13 s ±1.2 ms across one episode's five
 * stages). Zoom in until words are legible, then step down the stack on a fixed
 * playhead: the lane where the sound changes is the stage that changed it.
 *
 * WORDS COME FROM THE PER-TRACK LABELS, not the combined alignment, and are
 * drawn INTO each lane. When the question is "did this word survive on the mic
 * that owns it", a lane has to show its own mic's words against its own audio.
 *
 * Lanes deliberately sound DIFFERENT — normalize carries +16.3 dB on the guest, the
 * gate mutes whole spans, Adobe re-voices. That contrast is the signal, so no
 * loudness compensation is applied anywhere.
 *
 * Playback is per-window: a click fetches WINDOW_S seconds around the playhead
 * for the audible lanes and plays them through Web Audio. Nothing streams a
 * multi-hour file; the longest fetch is a few seconds of audio.
 *
 * This module is the SHELL ONLY — chrome, CSS, and the mount points. The client
 * is client/chain/main.ts, a real entry point in the same esbuild program as
 * the editor (served at /chain.js), so the two views share leaf modules rather
 * than copies: preview-player.ts for the Web Audio wiring, util.ts for time
 * formatting, CHROME_CSS here for the look, and lib/audio/wav-peaks +
 * lib/labels on the server.
 */

import type { ChainManifest } from "./manifest.js";
import { CHROME_CSS } from "../ui/chrome-css.js";

/** Chain-only styling, layered on the shared FST chrome. */
const CSS = CHROME_CSS + `
  /* Canvas colours are read via getComputedStyle, so they must be real custom
     properties. Derived from the chrome's tokens so the two views stay in step;
     the playhead borrows FST's focus amber (never red — not a channel that
     reads here), and word bands are the accent at low alpha. */
  :root{--wave:#7c5cff;--word:#9aa3b4;--wordbg:rgba(124,92,255,.13);
        --play:#ffd24e;--dim:#8b93a3}
  body{display:flex;flex-direction:column;height:100vh;overflow:hidden}
  #bar small{color:var(--mut);font-weight:400}
  #overview{height:24px;background:#0e1014;border:1px solid #1b1f29;border-radius:6px;cursor:crosshair}
  #lanes{flex:1 1 auto;overflow:auto;padding:6px 14px 18px;min-height:0}
  .stage{margin-bottom:10px}
  .stage .sh{display:flex;align-items:center;gap:8px;color:var(--mut);font-size:10px;
    text-transform:uppercase;letter-spacing:.5px;margin:0 0 3px}
  .stage .sh .tag{font-size:10px;text-transform:none;letter-spacing:0;padding:1px 6px;
    border-radius:4px;background:#241d0e;color:#ffd24e;border:1px solid #6e5a2a}
  .lane{display:flex;margin-bottom:2px;background:#0e1014;border:1px solid #1b1f29;
    border-radius:6px;overflow:hidden}
  .lane.solo{border-color:var(--accent)}
  .lane.muted{opacity:.34}
  .lane .lname{width:118px;flex:none;padding:4px 8px;display:flex;flex-direction:column;
    justify-content:center;border-right:1px solid #1b1f29;cursor:pointer;user-select:none}
  .lane .lname b{font-size:12px}
  .lane .lname span{color:var(--mut);font-size:10px}
  /* Headroom trim badge — a lane quieter than its file is stated, never implied. */
  .lane .lname i{font-style:normal;color:#ffd24e}
  #solostate{color:var(--accent);font-weight:600}
  /* Height is set per-canvas from the client (LANE_HEIGHTS, [ and ]), so no
     fixed height here — a CSS value would silently win over the control. */
  .lane canvas{flex:1;display:block;cursor:crosshair;touch-action:none}
  #laneh{color:var(--mut);font-variant-numeric:tabular-nums}
  /* Empty until g turns the spectrogram on — the dials are meaningless without it. */
  #spectrodial:not(:empty){color:var(--mut);font-variant-numeric:tabular-nums;
    border:1px solid var(--line);border-radius:4px;padding:1px 6px}
  #trouble:not([hidden]){padding:8px 14px;background:#241d0e;color:#ffd24e;border-bottom:1px solid #6e5a2a}
  .lane.dead{opacity:.45}
  .lane.dead .lname b{color:var(--mut);text-decoration:line-through}

`;

/** `mount` is the proxy path prefix ("/audio-editor") or "" at the origin root;
 *  it becomes <base href>, which client/mount.ts reads back. The chain view lives
 *  at a real path (/chain/<ep>), so the client cannot derive it from location. */
export function renderChainHtml(m: ChainManifest, mount = ""): string {
  const base = `${mount}/`;
  const nLanes = m.stages.reduce((a, s) => a + s.lanes.length, 0);
  const dead = m.stages.flatMap((s) => s.lanes).filter((l) => l.missing).length;
  return `<!doctype html>
<html><head><meta charset="utf-8"><base href="${base}">
<title>ep${m.episode} audio chain</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>${CSS}</style>
</head><body>
<div id="bar">
  <span class="grp">
    <h1>Audio Chain</h1>
    <small>ep${m.episode} · ${nLanes} lanes${dead ? `, ${dead} missing` : ""}${m.composition ? ` · ${m.composition}` : ""}</small>
  </span>
  <span class="divider"></span>
  <span class="grp">
    <button id="play" title="play / stop (space)">&#9654; play</button>
    <span class="seg"><button id="zout" title="zoom out (−)">&minus;</button><button id="zin" title="zoom in (+)">+</button></span>
    <span class="lab">window</span><span id="span"></span>
  </span>
  <span class="divider"></span>
  <span class="grp">
    <span class="lab">wave</span>
    <select id="wave" title="how lanes are drawn — dB makes quiet-but-present distinguishable from silent">
      <option value="peak">peak</option>
      <option value="rms">rms</option>
      <option value="db">dB</option>
    </select>
  </span>
  <span class="divider"></span>
  <span class="grp">
    <span class="lab">height</span>
    <span class="seg"><button id="shorter" title="shorter lanes ([)">&minus;</button><button id="taller" title="taller lanes (])">+</button></span>
    <span id="laneh"></span>
  </span>
  <span class="divider"></span>
  <span class="grp">
    <span class="lab">go to</span>
    <input id="goto" placeholder="79:09.47" title="m:ss, m:ss.hh, h:mm:ss, or raw seconds — Enter to jump">
  </span>
  <span class="divider"></span>
  <span id="time">0:00.00</span>
  <span class="lab">hearing</span><span id="solostate">…</span>
  <span id="spectrodial"></span>
  <span id="hint">plays until stopped · drag a lane to scrub ·
    <kbd>&uarr;</kbd>/<kbd>&darr;</kbd> step stage · <kbd>1</kbd>–<kbd>9</kbd> pick ·
    <kbd>&larr;</kbd>/<kbd>&rarr;</kbd> 1s · <kbd>+</kbd>/<kbd>&minus;</kbd> zoom ·
    <kbd>[</kbd>/<kbd>]</kbd> height · <kbd>g</kbd> spectrogram · <kbd>f</kbd> re-follow ·
    <kbd>c</kbd> palette · <kbd>,</kbd>/<kbd>.</kbd> black point (shift: white)</span>
</div>
<div id="trouble" role="alert" hidden></div>
<div class="panel"><canvas id="overview"></canvas></div>
<div id="lanes"></div>
<div id="footer">
  <span class="lab">manifest</span><span id="status">${m.dataToml}</span>
  <span id="hint">lanes are meant to sound different — nothing is level-matched</span>
</div>
<script>window.__CHAIN_EP=${JSON.stringify(m.episode)};</script>
<script type="module" src="${base}chain.js"></script>
</body></html>`;
}
