import { join } from "node:path";
import { openSession, settle, type Session, type SessionOptions } from "./browser.js";
import { Recorder, split } from "./recorder.js";
import { resetCursor, onCursorEvent } from "./cursor.js";
import { OUT_DIR } from "./env.js";

export interface ClipOptions extends SessionOptions {
  id: string; // c05-release etc → captures/<id>.mp4
  url: string; // first page; loaded and settled BEFORE recording starts
  out?: string;
  split?: boolean; // also write one file per mark
  before?: (s: Session) => Promise<void>; // page prep off-camera (hide widgets, scroll into place)
}

/** Load → prep off-camera → record `body` → encode. The clip starts on a settled page. */
export async function clip(o: ClipOptions, body: (s: Session, rec: Recorder) => Promise<void>) {
  const out = o.out ?? join(OUT_DIR, `${o.id}.mp4`);
  const s = await openSession(o);
  resetCursor();
  try {
    await s.page.goto(o.url, { waitUntil: "domcontentloaded" });
    await settle(s.page, 2500);
    if (o.before) await o.before(s);
    const rec = new Recorder(s.page, s.frame);
    await rec.start();
    onCursorEvent((e) => rec.event(e));
    await body(s, rec);
    onCursorEvent(null);
    const secs = await rec.stop(out);
    console.log(`${out}  ${secs.toFixed(1)}s`);
    if (o.split) split(out);
  } finally {
    await s.close();
  }
  return out;
}
