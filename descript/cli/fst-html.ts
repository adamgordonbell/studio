/**
 * fst-html.ts — the HTML/CSS chrome template for the Folded Source Timeline
 * front-end. The actual client is the esbuild bundle in client/, served by
 * fst-serve.ts at /app.js and booted from window.__FST_BOOT. This file emits
 * only the page shell (head, styles, top bar, source panel scaffold) plus the
 * boot object + module script tag; all interactivity lives in the bundle.
 */

import { HESITATIONS } from "../lib/remove-fillers-edits.js";

export interface FstHtmlOptions {
  project: string;
  projectId: string;
  projects: { id: string; name: string }[];
  comps: string[];
  srcNames: string[];
  defaultComp: string;
  allowWrite?: boolean;
  offlineEdits?: boolean;
  serverSession?: string;
  // Load-time alarms (server-merge desync risk) — rendered as a banner with a
  // dismiss that POSTs /ack-merges once the owner has verified the project.
  warnings?: { id: string; message: string }[];
  // Data-quality notices (today: truncated per-track labelings). Same amber banner,
  // but NOT dismissible: unlike a merge, there's nothing for the owner to verify —
  // the remedy is to re-run the labeller, and until then the notice is still true.
  // Kept separate from `warnings` so /ack-merges never acks one of these.
  notices?: { id: string; message: string }[];
  /** The return gate stopped this project on load: the client blocks behind a notice. */
  returnGate?: { action: "stop" | "alarm"; message: string } | null;
  /** Path prefix this is proxied under ("/audio-editor"), or "" when serving the
   *  origin root. Emitted as <base href> — client/mount.ts reads it back from there. */
  mount?: string;
}

export function renderFstHtml(opts: FstHtmlOptions): string {
  const base = `${opts.mount ?? ""}/`;
  const chrome = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Folded Source Timeline</title><base href="${base}">
<style>
  :root{--bg:#0b0d11;--fg:#d8dbe0;--mut:#8b93a3;--accent:#7c5cff}
  *{box-sizing:border-box} html{scrollbar-color:#3a4150 #0c0f14} *{scrollbar-width:thin} body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.4 -apple-system,Segoe UI,sans-serif;display:flex;flex-direction:column;height:100vh;overflow:hidden;padding-right:46px}
  body.sbopen{padding-right:294px}   /* rail 46 + open panel 248 — content is PUSHED, never covered */
  #bar{display:flex;gap:14px;align-items:center;padding:8px 14px;background:#10131a;border-bottom:1px solid #1b1f29;flex-wrap:wrap;flex:0 0 auto}
  /* amber + ⚠ glyph, never red — colorblind-safe. Left rule for a second, non-hue cue. */
  #mergewarn{display:none;flex:0 0 auto;padding:9px 14px;background:#2a2008;border-bottom:1px solid #5a4410;border-left:4px solid #e0a000;color:#ffd77a;font-size:12px}
  #mergewarn.on{display:block}
  #mergewarn .wglyph{font-weight:700;margin-right:7px}
  #mergewarn div+div{margin-top:3px}
  h1{font-size:14px;margin:0 8px 0 0}
  .lab{color:var(--mut);font-size:11px;margin-right:4px}
  button{background:#1b1f29;color:var(--fg);border:1px solid #2c313c;border-radius:7px;padding:5px 9px;cursor:pointer}
  button.on{background:var(--accent);border-color:var(--accent);color:#fff}
  select{background:#0e1014;color:var(--fg);border:1px solid #333949;border-radius:7px;padding:5px 8px}
  .panel{padding:8px 14px;flex:0 0 auto}
  .ph{display:flex;gap:10px;align-items:center;color:var(--mut);font-size:11px;margin-bottom:4px}
  canvas{width:100%;display:block}
  .crumb{display:none;align-items:center;gap:7px;position:relative;font-size:13px;min-width:0}
  .sectioned .crumb{display:flex} .sectioned #foldlab{display:none} .sectioned #stat{margin-left:auto;white-space:nowrap}
  .crumb button{background:none;border:0;color:var(--mut);font-size:13px;padding:2px 6px;border-radius:5px}
  .crumb button:hover,.crumb button:focus-visible{background:#222a3a;color:var(--fg)}
  .crumb .crumball{margin-left:-6px} .crumbsep{color:#4a5160} .crumbwhere{white-space:nowrap;font-variant-numeric:tabular-nums;margin-left:4px}
  .crumb .crumbhere{display:flex;gap:6px;color:var(--fg);font-weight:600;min-width:0} .crumbmore{color:#7fb0ff}
  .crumbname,.sect{overflow:hidden;text-overflow:ellipsis;white-space:nowrap} .crumbname{max-width:44ch}
  .secmenu{position:absolute;left:52px;top:calc(100% + 4px);z-index:70;width:430px;max-width:80vw;max-height:70vh;overflow-y:auto;background:#161b26;border:1px solid #3d4658;border-radius:8px;padding:6px 0;box-shadow:0 10px 30px #000a}
  .cutmenu{position:fixed;z-index:90;min-width:132px;background:#161b26;border:1px solid #3d4658;border-radius:8px;padding:4px 0;box-shadow:0 10px 30px #000a;outline:none}
  .cutmenu button{display:block;width:100%;padding:5px 14px;border:0;border-radius:0;background:none;color:#d5dae5;text-align:left;font-size:12.5px}
  .cutmenu button:hover:not([aria-disabled]),.cutmenu button:focus:not([aria-disabled]){background:#3d6fb8;color:#fff;outline:none} .cutmenu button[aria-disabled]{color:#6b7384;cursor:default}
  .secmenu .secrow{display:flex;gap:10px;width:100%;padding:4px 12px;border-radius:0;color:#d5dae5;text-align:left;font-size:12.5px}
  .secmenu .secrow.on{background:#3d6fb8;color:#fff;font-weight:600} .secmenu .secrow:focus{outline:2px solid #7fb0ff;outline-offset:-2px}
  .secn{width:18px;text-align:right;opacity:.55} .sect{flex:1} .sectime{min-width:40px;text-align:right;opacity:.7;font-variant-numeric:tabular-nums}
  .sectip{position:fixed;z-index:60;max-width:340px;pointer-events:none;background:#1b2130;border:1px solid #3d4658;border-radius:6px;padding:6px 10px;color:var(--fg);font-size:12px;line-height:17px}
  .sectip b{display:block;overflow-wrap:anywhere} .sectip span{color:#98a2b5}
  #src.focused{box-shadow:inset 0 0 0 2px #ffd24e}
  #srcfoc{color:#ffd24e;font-size:11px;margin-left:8px}
  .waitbadge{font-size:12px;font-weight:600;border:0;border-radius:9px;padding:2px 9px;cursor:pointer;font-variant-numeric:tabular-nums;white-space:nowrap}
  .waitbadge[data-tone=blue]{background:#1c3f6e;color:#bcd9ff} .waitbadge[data-tone=orange]{background:#d08b2c;color:#12161e}
  .waitbox{position:fixed;z-index:9000;top:52px;left:50%;transform:translateX(-50%);width:460px;max-width:92vw;max-height:70vh;overflow-y:auto;background:#12161e;border:1px solid #3d4658;border-radius:9px;box-shadow:0 10px 40px #000a;color:#e6e8ec;font-size:13px;line-height:1.45;outline:none}
  .waithead{display:flex;padding:12px 16px;font-weight:600;color:#f0b357} .waithead[data-tone=blue]{color:#bcd9ff} .waitx{margin-left:auto;background:none;border:0;color:#98a2b5;font-size:16px;line-height:1;cursor:pointer}
  .waitrow{padding:10px 16px;border-top:1px solid #252b38} .waitwhat{padding:0 0 2px;display:flex;gap:10px} .waitbox>.waitwhat{padding:5px 16px} .waitbox>.waitwhat:last-child{padding-bottom:14px}
  .waitat{margin-left:auto;color:#98a2b5;white-space:nowrap;font-variant-numeric:tabular-nums} .waitwhy{color:#b9c2d3}
  .waitways{display:flex;gap:8px;margin-top:8px} .waitways button{background:#1c3f6e;color:#dbeaff;border:0;border-radius:6px;padding:5px 12px;cursor:pointer} .waitways button:last-child{background:#2a3040;color:#d5dae5} .waitways button:disabled{opacity:.4;cursor:default}
  #hint{margin-left:auto;color:var(--mut);font-size:11px}
  #hint.bad::before{content:"⚠ "}
  kbd{background:#222631;border:1px solid #333949;border-radius:3px;padding:0 4px}
  .panel{position:relative}
  /* Music mode: the lanes that cut are out of sight and out of reach, and as wide as they were */
  #musicpanel{display:none} .musicmode #musicpanel{display:block}
  .musicmode #foldpanel,.musicmode #srcpanel{position:absolute;left:0;right:0;top:0;visibility:hidden;pointer-events:none;z-index:-1}
  .musicmode #thrgrp,.musicmode #collapse,.musicmode .zooms,.musicmode #rmsBtn,.musicmode #selbar{display:none!important}
  /* what an edit says stands in the lane's own heading: a longer bar would push the lane down under the pointer */
  .musicmode #bar{position:relative} .musicmode #hint{position:absolute;right:14px;top:calc(100% + 7px);z-index:2}
  #musicMode.on{background:#b86a1c;border-color:#e0913b}
  /* whether the music is heard: a loudspeaker with waves, or with a cross in a dashed box. Only in Music mode: while cutting, the strip says it */
  #musicOn{display:none;background:#12161e;border:1px dashed #98a2b5;color:#e6e8ec} .musicmode #musicOn{display:inline-block}
  #musicOn.on{background:#1b1f29;border:1px solid #e0913b;color:#ffc98a}
  #musicstrip{width:100%;height:20px;margin-top:2px}
  .laneresize{position:absolute;right:14px;width:12px;cursor:ns-resize;z-index:5;border-radius:3px;
    background:linear-gradient(to bottom,transparent calc(100% - 26px),rgba(124,135,155,.35) calc(100% - 26px));opacity:.55}
  .laneresize::after{content:"";position:absolute;left:3px;right:3px;bottom:8px;height:6px;
    border-top:2px solid #aeb6c4;border-bottom:2px solid #aeb6c4}
  .laneresize:hover,.laneresize.drag{opacity:1;background:rgba(124,135,155,.28)}
  @keyframes spin{to{transform:rotate(360deg)}}
  .spinner{width:18px;height:18px;border:2px solid #2c313c;border-top-color:var(--accent);border-radius:50%;animation:spin .7s linear infinite;display:inline-block;vertical-align:middle}
  #busy{position:absolute;inset:0;display:none;align-items:center;justify-content:center;gap:10px;background:rgba(11,13,17,0.66);color:var(--fg);font-size:13px;z-index:5}
  #busy.on{display:flex}
  #problems{display:none;border-top:1px solid #1b1f29;background:#0c0f14}
  #problems.on{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
  #probhead{display:flex;gap:9px;align-items:center;flex-wrap:wrap;padding:7px 14px;border-bottom:1px solid #1b1f29}
  #probtitle{font-size:12px;color:var(--fg);margin-right:4px}
  #relintBtn{font-size:13px;font-weight:600;padding:6px 14px;border:1px solid #2c5a3a;border-radius:7px;background:#16241b;color:#7fd6a0;cursor:pointer}
  #relintBtn:hover{background:#1d3024;color:#a6ecc1} #relintBtn:disabled{opacity:.5;cursor:default}
  #removeAllBtn{font-size:12px;font-weight:600;padding:4px 11px;border:1px solid #4a4030;border-radius:7px;background:#211b10;color:#ffd24e;cursor:pointer;margin-left:auto}
  #removeAllBtn:hover{background:#2c2415}
  #removeAllBtn.armed{border-color:#7a3a30;background:#301410;color:#ff9a8a}
  #removeAllBtn:disabled{opacity:.4;cursor:default}
  tr.queued{opacity:.45;transition:opacity .15s}
  tr.queued td{text-decoration:line-through}
  tr.queued .redactact,tr.queued .ignoreact{pointer-events:none;text-decoration:none}
  .chip{font-size:11px;padding:2px 9px;border:1px solid #2c313c;border-radius:11px;background:#11141b;color:var(--fg);cursor:pointer;user-select:none}
  .chip.off{opacity:.45;text-decoration:line-through}
  .chip.redactchip{border-color:#5a3a6e;background:#241430;color:#d8a8ff}
  .chip.continuerchip{border-color:#2a4a6e;background:#0e1824;color:#7db8ff}
  .chip .cct{color:var(--mut);margin-left:5px}
  .chip.onchip{border-color:#3d6ea5;background:#132030;color:#8fc7ff}
  .segctl{display:inline-flex;border:1px solid #2c313c;border-radius:7px;overflow:hidden;margin-right:4px}
  .segctl .segbtn{font-size:11px;padding:2px 9px;background:#11141b;color:var(--mut);cursor:pointer;user-select:none;border-left:1px solid #2c313c}
  .segctl .segbtn:first-child{border-left:none}
  .segctl .segbtn.on{background:#132030;color:#8fc7ff;font-weight:600}
  .segctl .segbtn .cct{color:var(--mut);margin-left:5px;font-weight:400}
  .ignoreact:disabled{opacity:.35;cursor:not-allowed}
  .whynot{color:var(--mut);font-size:10px;margin-left:6px}
  .tdtag.lowconf{margin-left:4px;border-color:#6e5a2a;background:#241d0e;color:#ffd24e}
  .tdtag.spedtag{margin-left:6px;border-color:#2a4a6e;background:#0e1824;color:#7db8ff}
  .tdtag.bytag{margin-left:4px;border:1px solid #6b5426;background:#241d0e;color:#d9a94e;font-variant-numeric:tabular-nums}
  .tdtag.bytag.undone{border-style:dashed;background:none}
  #probtable tr.run{cursor:pointer} #probtable tr.inrun .c-time{padding-left:14px;border-left:2px solid #2a4a6e}
  .tdtag.rescconf{margin-left:4px;border-color:#2a4a6e;background:#0e1824;color:#7db8ff}
  #probscroll{flex:1 1 auto;overflow:auto;min-height:0}
  #probtable{width:100%;border-collapse:collapse;font-size:12px}
  #probtable th{position:sticky;top:0;background:#0c0f14;text-align:left;padding:6px 12px;color:var(--mut);font-weight:600;font-size:11px;border-bottom:1px solid #1b1f29;cursor:pointer;white-space:nowrap}
  #probtable th:hover{color:var(--fg)}
  #probtable td{padding:5px 12px;border-bottom:1px solid #14171e;vertical-align:baseline}
  #probtable tr.jump{cursor:pointer} #probtable tr.jump:hover td{background:#161a22}
  #probtable tr.current td{background:#1d2436;box-shadow:inset 2px 0 0 var(--accent)}
  #probtable tr.tombstone td{opacity:.55} #probtable tr.tombstone .c-msg .tsmsg{text-decoration:line-through}
  .tdtag.tsdone{margin-left:4px;background:#1d3550;color:#8fc7ff;text-decoration:none}
  /* the last /lint load failed: these rows are from before it */
  #problems.stale #probbody{opacity:.45}
  tr.resolvedrow{opacity:.5} tr.resolvedrow:hover{opacity:.85}
  /* mid-undo: the row is the PREVIOUS lint's verdict, not the current one. Dashed-left +
     italic message so it reads as "being re-checked", never as a fact you can act on. */
  tr.provisional{opacity:.35;border-left:2px dashed #6f7684} tr.provisional .c-msg{font-style:italic}
  .sevg{font-size:10px}
  body.frozen .redactact,body.frozen #undoBtn,body.frozen #redoBtn,body.frozen #removeAllBtn,body.frozen #selbar{opacity:.35;pointer-events:none}
  #selbar{position:fixed;z-index:60;display:flex;gap:4px;background:#161a22;border:1px solid #2c313c;border-radius:7px;padding:3px 4px;box-shadow:0 4px 14px rgba(0,0,0,.5)}
  #selbar button{background:#1d2436;border:1px solid #2c313c;color:#dde3ee;border-radius:5px;font:12px -apple-system,sans-serif;padding:3px 9px;cursor:pointer;white-space:nowrap}
  #selbar button:hover{border-color:#5a96e6}
  #selbar button.selx{padding:3px 6px;color:#8a94a6}
  td.c-time{white-space:nowrap;color:var(--accent);font-variant-numeric:tabular-nums}
  td.c-type{white-space:nowrap}
  .tddot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#d9a94e}
  .tdtag{font-size:10px;color:var(--mut);background:#1b1f29;border-radius:4px;padding:1px 6px}
  tr.seam .tdtag{background:#5a2a1a;color:#ffb38a}
  tr.redact .tdtag{background:#3a1f4a;color:#d8a8ff}
  tr.redact .tddot{background:#b66bff}
  tr.continuer .tdtag{background:#13324a;color:#7db8ff}
  tr.continuer .tddot{background:#4a9be6}
  .ptime{font-size:11px;color:var(--accent);flex:0 0 auto;font-variant-numeric:tabular-nums}
  #time{font-size:19px;font-weight:600;color:var(--fg);font-variant-numeric:tabular-nums;letter-spacing:.5px}
  #time .tot{font-size:13px;font-weight:400;color:var(--mut)}
  #goto{width:74px;background:#0e1014;color:var(--fg);border:1px solid #333949;border-radius:7px;padding:5px 8px;font-variant-numeric:tabular-nums}
  #goto:focus{outline:none;border-color:var(--accent)}
  /* lean single top bar + status footer */
  #bar h1{font-size:13px;font-weight:600;color:#7c879b;letter-spacing:.3px;margin:0 4px 0 0}
  .grp{display:inline-flex;gap:8px;align-items:center}
  .divider{width:1px;height:22px;background:#2c313c;flex:0 0 auto}
  .seg{display:inline-flex;border:1px solid #2c313c;border-radius:7px;overflow:hidden}
  .seg button{border:none;border-radius:0;border-left:1px solid #2c313c;padding:5px 10px}
  .seg button:first-child{border-left:none}
  #play{font-weight:600;padding:5px 12px}
  #footer{display:flex;gap:14px;align-items:center;padding:6px 14px;background:#0d1016;border-top:1px solid #1b1f29;flex-wrap:wrap;flex:0 0 auto}
  #footer .seg button{padding:4px 9px}
  #footer .lab{font-size:11px}
  #status{color:var(--mut);font-size:12px;font-variant-numeric:tabular-nums}
  /* right-hand rail + tabbed sidebar (VS Code activity-bar style): one slide-out, vertical
     tabs for keys / layers — the ONLY toggles (the footer layers/? buttons are gone).
     The rail is always visible; body padding keeps content clear. */
  #rail{position:fixed;top:0;right:0;bottom:0;width:46px;background:#0a0d12;border-left:1px solid #1b1f29;
    z-index:42;display:flex;flex-direction:column;align-items:center;padding-top:10px;gap:8px}
  #rail button{width:38px;height:38px;padding:0;font-size:21px;line-height:1;background:transparent;border:1px solid transparent;border-radius:8px;color:#7c879b;cursor:pointer}
  #rail button:hover{background:#141821;color:var(--fg)}
  #rail button.on{background:#18202e;border-color:#2c3a52;color:#cfe0ff}
  #sidebar{position:fixed;top:0;right:46px;height:100vh;width:248px;background:#0c0f14;border-left:1px solid #1b1f29;
    transform:translateX(100%);transition:transform .16s ease;z-index:40;display:flex;flex-direction:column;box-shadow:-8px 0 24px rgba(0,0,0,.35)}
  #sidebar.open{transform:translateX(0)}
  #sbhead{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid #1b1f29}
  #sbhead b{font-size:12px;color:#7c879b;letter-spacing:.3px}
  #sbclose{padding:2px 8px;font-size:14px}
  #layerlist{overflow:auto;padding:6px 0}
  /* keys tab (the LIVE keyboard surface) */
  #keylist{overflow:auto;padding:8px 10px;font-size:12px;line-height:1.6}
  .krow{display:flex;align-items:baseline;gap:7px;padding:3px 2px;border-radius:6px}
  .krow kbd{white-space:nowrap}
  .krow .ktext{color:var(--mut)}
  .krow .kdot{color:#6ea8ff;width:10px;flex:none}   /* blue dot + brightness = availability (colourblind-safe) */
  .krow.koff{opacity:.38}
  .krow.koff .kdot{color:#555}
  .khow{margin:0 0 12px}
  .khowto{color:var(--mut);line-height:1.45;padding:3px 2px}
  .khowto b{color:var(--fg,#ddd);font-weight:600}
  .kstatic .gh{font-size:10px;color:var(--mut);text-transform:uppercase;letter-spacing:.5px;margin:10px 0 4px}
  .lgroup{padding:8px 12px 4px}
  .lgroup .gh{font-size:10px;color:var(--mut);text-transform:uppercase;letter-spacing:.5px;margin:2px 0 6px}
  .lrow{display:flex;align-items:center;gap:8px;padding:4px 4px;border-radius:6px;cursor:pointer;user-select:none}
  .lrow:hover{background:#11141b}
  .lrow input{accent-color:var(--accent);cursor:pointer}
  .lrow .sw{width:11px;height:11px;border-radius:3px;flex:0 0 auto}
  .lrow .ln{font-size:12px;color:var(--fg)}
  .lrow .lk{font-size:10px;color:var(--mut);margin-left:auto}
  /* inline editing */
  #editbadge{font-size:10px;font-weight:700;letter-spacing:.4px;color:#1a1208;background:#ffd24e;border-radius:5px;padding:2px 7px}
  button.redactact{margin-top:4px;font-size:11px;padding:3px 9px;border:1px solid #5a3a6e;background:#2a1838;color:#e6c4ff;border-radius:6px;cursor:pointer}
  button.redactact:hover{background:#3a2150;color:#fff}
  /* question chips (lib/fst/marks.ts): the action buttons' shape, but a DASHED outline — they
     record an answer and edit nothing. Ticked = ☑/◉ glyph + solid fill + bold, never colour alone. */
  button.qact{margin-top:4px;margin-right:4px;font-size:11px;padding:3px 9px;border:1px dashed #4a6f96;background:#0f151e;color:#a9c3dd;border-radius:6px;cursor:pointer}
  button.qact:hover{background:#18222f;color:#fff}
  button.qact.on{border-style:solid;border-color:#8fc7ff;background:#1d4f7a;color:#fff;font-weight:600}
  input.qnote{margin-top:4px;width:14em;font:inherit;font-size:11px;background:#101216;color:#d6dae0;border:1px dashed #4a6f96;border-radius:6px;padding:2px 6px}
  .tdtag.qbadge{margin-left:4px;border:1px solid #4a6f96;color:#8fc7ff;font-weight:700;cursor:help}
  .tdtag.qbadge.done{border-style:dashed;color:#9aa3b2}
  button.ignoreact{margin-top:4px;margin-left:6px;font-size:11px;padding:3px 9px;border:1px solid #3a4150;background:#161a22;color:#8a93a6;border-radius:6px;cursor:pointer}
  button.ignoreact:hover{background:#222835;color:#c6cdda}
  tr.ignoredrow{opacity:.45} tr.ignoredrow:hover{opacity:.8}
  /* The one link OFF this page: the per-stage audio chain (/chain/<episode>). It is a
     separate app with no state in common, so it opens in its own tab and is styled as a
     link, not a button — nothing here acts on the project. */
  #chainLink{font-size:12px;color:var(--mut);text-decoration:none;border:1px solid #2a3140;border-radius:6px;padding:4px 9px}
  #chainLink:hover{color:var(--fg);border-color:#3d4658;background:#11141b}
  #undoBtn,#redoBtn{font-size:13px;padding:6px 12px;border:1px solid #4a4030;border-radius:7px;background:#211b10;color:#ffd24e;cursor:pointer}
  #undoBtn:hover,#redoBtn:hover{background:#2c2415} #undoBtn:disabled,#redoBtn:disabled{opacity:.4;cursor:default}
</style></head><body>
<div id="mergewarn"></div>
<div id="bar">
  <span class="grp">
    <h1>Folded Source Timeline</h1>
    <select id="pickProject" title="project"></select>
    <select id="pickComp" title="composition"></select>
    <a id="chainLink" target="_blank" rel="noopener" style="display:none">chain &#8599;</a>
  </span>
  <span class="divider"></span>
  <span class="grp">
    <button id="play" title="play / pause (space)">&#9654; play</button>
    <span id="time">0:00.00 <span class="tot">/ 0:00.00</span></span>
    <select id="speed" title="playback speed"><option value="1">1&times;</option><option value="1.5">1.5&times;</option><option value="2">2&times;</option><option value="2.5">2.5&times;</option></select>
    <input id="goto" type="text" placeholder="m:ss" autocomplete="off" title="go to time, e.g. 45:39 or 2735"><button id="gotoBtn">go</button>
  </span>
  <button id="musicMode" title="music mode (b): move beds, set their level and length, and push the speech apart over them. Nothing in it cuts speech">&#9835; music mode</button>
  <button id="musicOn"></button>
  <span class="grp" style="margin-left:auto">
    <span id="editbadge" style="display:none">&#9998; EDITING</span>
    <span id="hint"></span>
  </span>
</div>
<div class="panel" id="foldpanel">
  <div class="ph"><b id="hdr"></b><span id="foldlab" style="color:var(--accent)">folded edit &middot; cuts re-inserted</span><span id="stat"></span></div>
  <canvas id="fold" height="260"></canvas>
  <canvas id="musicstrip" height="20" style="display:none"></canvas>
  <div id="busy"><span class="spinner"></span><span id="busymsg">loading&hellip;</span></div>
</div>
<div class="panel" id="srcpanel">
  <div class="ph"><b>SOURCE CONTEXT</b><span id="srcname">&mdash;</span><span id="srcfoc"></span></div>
  <canvas id="src" height="150"></canvas>
</div>
<div class="panel" id="musicpanel">
  <div class="ph"><b>MUSIC</b><span id="musicstat"></span></div>
  <canvas id="music" height="400"></canvas>
</div>
<div id="problems" class="on">
  <div id="probhead"><span id="probtitle">problems</span><span id="typefilter"></span><button id="removeAllBtn" style="display:none"></button></div>
  <div id="probscroll">
    <table id="probtable">
      <thead><tr>
        <th data-sort="sev" style="width:16px"></th>
        <th data-sort="time">time</th>
        <th data-sort="type">type</th>
        <th data-sort="msg">message</th>
      </tr></thead>
      <tbody id="probbody"></tbody>
    </table>
  </div>
</div>
<div id="rail">
  <button id="railKeys" title="keyboard shortcuts — what works right now">&#9000;</button>
  <button id="railLayers" title="overlay layers — word boundaries, snap/label posts, raw edits">&#9776;</button>
</div>
<div id="sidebar">
  <div id="sbhead"><b id="sbtitle">KEYS &mdash; AVAILABLE NOW</b><button id="sbclose" title="close">&times;</button></div>
  <div id="keylist"></div>
  <div id="layerlist" style="display:none"></div>
</div>
<div id="footer">
  <button id="relintBtn" title="re-fetch the edited composition and re-run lint (reuses decoded audio — use after editing in Descript)">&#8635; refresh</button>
  <button id="undoBtn" title="undo the last edit made in the editor (&#8984;Z). What a command did is taken back in History." style="display:none">&#8634; undo</button>
  <button id="redoBtn" title="make again what undo took back (&#8984;&#8679;Z)" style="display:none">&#8631; redo</button>
  <span id="status"></span>
  <span class="grp" style="margin-left:auto">
    <span id="thrgrp" class="grp" style="gap:6px"><span class="lab">removed&le;</span>
      <span class="seg">
        <button class="thr" data-t="1">1s</button><button class="thr" data-t="3">3s</button><button class="thr on" data-t="5">5s</button><button class="thr" data-t="10">10s</button><button class="thr" data-t="30">30s</button>
      </span></span>
    <button id="collapse" title="collapse removed gaps — show only what plays (kept + silence), like Descript playback">collapse</button>
    <span class="divider"></span>
    <span class="seg zooms">
      <button class="zoom" data-z="10" title="zoom out">&#9472;</button><button class="zoom on" data-z="32" title="zoom medium">&#8801;</button><button class="zoom" data-z="90" title="zoom in">&#8803;</button>
    </span>
    <span id="zoomval" class="lab" title="horizontal zoom — top lane / source lane (px per second)">top 32 &middot; src 32 px/s</span>
    <span class="divider"></span>
    <button id="rmsBtn" title="waveform shape: min/max peaks vs RMS energy contour">rms</button>
  </span>
</div>`;
  // A corner badge marks which client is up. Only one client remains (the esbuild
  // bundle), so it is a static label — nothing to switch to.
  const uiBadge =
    `<a id="uiBadge" title="Folded Source Timeline — bundled client" ` +
    `style="position:fixed;bottom:10px;right:10px;z-index:9999;` +
    `font:600 11px/1 system-ui,sans-serif;letter-spacing:.08em;color:#fff;` +
    `background:#2b6cb0;padding:5px 9px;border-radius:999px;` +
    `text-decoration:none;opacity:.85">FST</a>`;
  // The injected values the client reads from window.__FST_BOOT.
  const boot = JSON.stringify({
    project: opts.project,
    projectId: opts.projectId,
    projects: opts.projects,
    comps: opts.comps,
    srcNames: opts.srcNames,
    defaultComp: opts.defaultComp,
    allowWrite: !!opts.allowWrite,
    offlineEdits: !!opts.offlineEdits,
    serverSession: opts.serverSession ?? "",
    warnings: opts.warnings ?? [],
    notices: opts.notices ?? [],
    returnGate: opts.returnGate ?? null,
    hesitations: [...HESITATIONS], // build-time lexicon, not from opts
  });
  return (
    chrome +
    `\n<script>window.__FST_BOOT = ${boot};</script>\n` +
    `<script type="module" src="${base}app.js"></script>${uiBadge}</body></html>`
  );
}
