/**
 * lib/ui/chrome-css.ts — the CSS shared by every FST-family page.
 *
 * Extracted from cli/fst-html.ts so a second page (the /chain audio view) looks
 * like FST instead of inventing its own palette and controls. This is the
 * common chrome only — design tokens, the top bar, buttons, selects, kbd, the
 * panel/canvas frame and the footer. Everything specific to the editor (the
 * problems table, the sidebar rail, redact affordances) stays in fst-html.ts.
 *
 * Colour rule, inherited and load-bearing: severity and state are never carried
 * by hue alone (amber + a ⚠ glyph, blue dot + brightness), because red/green is
 * not a channel that reads for this user.
 */
export const CHROME_CSS = `
  :root{--bg:#0b0d11;--fg:#d8dbe0;--mut:#8b93a3;--accent:#7c5cff}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.4 -apple-system,Segoe UI,sans-serif}
  #bar{display:flex;gap:14px;align-items:center;padding:8px 14px;background:#10131a;border-bottom:1px solid #1b1f29;flex-wrap:wrap;flex:0 0 auto}
  h1{font-size:14px;margin:0 8px 0 0}
  #bar h1{font-size:13px;font-weight:600;color:#7c879b;letter-spacing:.3px;margin:0 4px 0 0}
  .lab{color:var(--mut);font-size:11px;margin-right:4px}
  button{background:#1b1f29;color:var(--fg);border:1px solid #2c313c;border-radius:7px;padding:5px 9px;cursor:pointer}
  button.on{background:var(--accent);border-color:var(--accent);color:#fff}
  button:disabled{opacity:.4;cursor:default}
  select{background:#0e1014;color:var(--fg);border:1px solid #333949;border-radius:7px;padding:5px 8px}
  .panel{padding:8px 14px;flex:0 0 auto;position:relative}
  .ph{display:flex;gap:10px;align-items:center;color:var(--mut);font-size:11px;margin-bottom:4px}
  canvas{width:100%;display:block}
  kbd{background:#222631;border:1px solid #333949;border-radius:3px;padding:0 4px}
  .grp{display:inline-flex;gap:8px;align-items:center}
  .divider{width:1px;height:22px;background:#2c313c;flex:0 0 auto}
  .seg{display:inline-flex;border:1px solid #2c313c;border-radius:7px;overflow:hidden}
  .seg button{border:none;border-radius:0;border-left:1px solid #2c313c;padding:5px 10px}
  .seg button:first-child{border-left:none}
  #play{font-weight:600;padding:5px 12px}
  #time{font-size:19px;font-weight:600;color:var(--fg);font-variant-numeric:tabular-nums;letter-spacing:.5px}
  #time .tot{font-size:13px;font-weight:400;color:var(--mut)}
  #goto{width:74px;background:#0e1014;color:var(--fg);border:1px solid #333949;border-radius:7px;padding:5px 8px;font-variant-numeric:tabular-nums}
  #goto:focus{outline:none;border-color:var(--accent)}
  #hint{margin-left:auto;color:var(--mut);font-size:11px}
  .ptime{font-size:11px;color:var(--accent);flex:0 0 auto;font-variant-numeric:tabular-nums}
  #footer{display:flex;gap:14px;align-items:center;padding:6px 14px;background:#0d1016;border-top:1px solid #1b1f29;flex-wrap:wrap;flex:0 0 auto}
  #footer .seg button{padding:4px 9px}
  #footer .lab{font-size:11px}
  #status{color:var(--mut);font-size:12px;font-variant-numeric:tabular-nums}
  @keyframes spin{to{transform:rotate(360deg)}}
  .spinner{width:18px;height:18px;border:2px solid #2c313c;border-top-color:var(--accent);border-radius:50%;animation:spin .7s linear infinite;display:inline-block;vertical-align:middle}
`;
