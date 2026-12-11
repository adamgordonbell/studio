/* eslint-disable */
// @ts-nocheck — ported from the graphics kit's scripts/plan-zoom.mjs (Nov 2026), where it
// was tuned against the launch-video captures. Logic unchanged; untyped on purpose.
//
// Screen-Studio-style auto zoom: a capture's <id>.events.json (+ optional <id>.zoom.json) → keyframes.
//
// events.json comes from the capture tool (capture/): cursor actions with output-clock times, cursor x/y
// and target boxes in CSS px, plus the clip's marks.
//
//
// Rules (Screen Studio's, roughly):
//  - Start wide.
//  - A click (click / navClick) always zooms; a hover zooms when the cursor rests on it >= `minDwell`.
//  - Zoom in to ~2x on the target box (clamped to the frame), starting `lead` s before the action and
//    landing ~0.1 s before it.
//  - Actions close together (< `mergeGap` s, no scroll or mark between) share one zoom; the camera
//    follows gently (dead-zone: it pans only when the next target would leave the view).
//  - Zoom out after `idle` s without cursor action, at the next mark, at a scroll, when a plain glide
//    leaves the view, or shortly after a navClick (the page changes under the zoom).
//  - Transitions never shorter than `minTransition`; a zoom-out followed by a zoom-in within `bridge` s
//    becomes one pan instead.
//
// Overrides, <id>.zoom.json next to the events (all optional; times in output seconds, boxes in CSS px):
//  {
//    "scale": 2.0,                                  // target zoom (auto picks 1.8..scale to fit the targets)
//    "skip":  [{"t": 2.8}, {"from": 4, "to": 6}, {"mark": "title"}],   // ignore actions there
//    "wide":  [{"from": 12, "to": 14}],             // force wide (no zoom) in a range
//    "hold":  [{"from": 13, "to": 19}],             // keep one zoom through the range (no zoom-out)
//    "zooms": [{"from": 3, "to": 6, "box": {"x":100,"y":80,"width":300,"height":40}, "scale": 2.2}],
//                                                   // explicit zoom: replaces auto zooms that overlap it
//    "idle": 2, "lead": 0.75, "transition": 0.7, "mergeGap": 2.5, "minDwell": 1, "breakAtMarks": true
//  }
// A {"mark": name} range runs from that mark to the next one.
import type { ZoomKeyframe } from "./camera";

export function plan(ev: any, ov: any = {}): { duration: number; keyframes: ZoomKeyframe[] } {
  const P = {
    scale: 2.0,
    minScale: 1.8,
    idle: 2.0,
    lead: 0.85, // zoom-in starts this long before the action...
    transition: 0.75, // ...and takes this long (lands ~0.1 s early)
    minTransition: 0.6,
    follow: 0.9, // pan duration while zoomed
    out: 0.9, // zoom-out duration
    mergeGap: 2.5,
    minDwell: 1.0,
    bridge: 1.0,
    navHold: 0.6, // stay zoomed this long after a navClick
    margin: 0.1, // dead-zone margin, as a share of the view
    followShare: 0.35, // while zoomed, drift this share of the way toward each new target
    pad: 0.04, // padding around target boxes, as a share of the frame
    breakAtMarks: true,
    ...ov,
  };
  P.transition = Math.max(P.transition, P.minTransition);
  P.out = Math.max(P.out, P.minTransition);
  P.follow = Math.max(P.follow, P.minTransition);

  const { width: VW, height: VH } = ev.viewport;
  const dur = ev.duration;
  const marks = ev.marks ?? [];
  const markRange = (name) => {
    const i = marks.findIndex((m) => m.name === name);
    if (i < 0) throw new Error(`zoom.json: no mark "${name}"`);
    return { from: marks[i].sec, to: marks[i + 1]?.sec ?? dur };
  };
  const range = (r) => (r.mark ? markRange(r.mark) : r.t !== undefined ? { from: r.t - 0.3, to: r.t + 0.3 } : r);
  const inAny = (t, rs) => (rs ?? []).map(range).some((r) => t >= r.from && t <= r.to);

  // normalised boxes (0..1 of the frame)
  const nbox = (b) => ({ x: b.x / VW, y: b.y / VH, w: b.width / VW, h: b.height / VH });
  const pointBox = (e) => ({ x: e.x / VW - 0.02, y: e.y / VH - 0.02, w: 0.04, h: 0.04 });
  const union = (a, b) => {
    const x = Math.min(a.x, b.x),
      y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  };
  const fitScale = (b) => Math.min(1 / (b.w + 2 * P.pad), 1 / (b.h + 2 * P.pad));
  const clampC = (c, s) => Math.min(1 - 0.5 / s, Math.max(0.5 / s, c));
  const view = (cx, cy, s) => ({ cx: clampC(cx, s), cy: clampC(cy, s), s });
  const inView = (b, v, m = P.margin) => {
    const w = 1 / v.s,
      x0 = v.cx - w / 2,
      y0 = v.cy - w / 2;
    return b.x >= x0 + m * w && b.x + b.w <= x0 + w - m * w && b.y >= y0 + m * w && b.y + b.h <= y0 + w - m * w;
  };
  // smallest pan that brings box b inside the view's dead zone
  const nudge = (b, v) => {
    const w = 1 / v.s,
      m = P.margin * w;
    let { cx, cy } = v;
    const x0 = cx - w / 2,
      y0 = cy - w / 2;
    if (b.w > w - 2 * m) cx = b.x + b.w / 2;
    else if (b.x < x0 + m) cx += b.x - (x0 + m);
    else if (b.x + b.w > x0 + w - m) cx += b.x + b.w - (x0 + w - m);
    if (b.h > w - 2 * m) cy = b.y + b.h / 2;
    else if (b.y < y0 + m) cy += b.y - (y0 + m);
    else if (b.y + b.h > y0 + w - m) cy += b.y + b.h - (y0 + w - m);
    return view(cx, cy, v.s);
  };

  const events = (ev.events ?? []).slice().sort((a, b) => a.t - b.t);
  const nextActivity = (i) => {
    const n = events[i + 1];
    return n ? (n.start ?? n.t) : dur;
  };
  // breakers: scrolls and marks (a hold range suppresses them)
  const breakers = [
    ...events.filter((e) => e.type === "scroll").map((e) => e.start ?? e.t),
    ...(P.breakAtMarks ? marks.map((m) => m.sec) : []),
  ]
    .filter((t) => !inAny(t, ov.hold))
    .sort((a, b) => a - b);
  const breakerBetween = (a, b) => breakers.find((t) => t > a && t <= b);

  // triggers: clicks always; hovers that rest >= minDwell, or that lead straight into a trigger
  // (a run of hovers over neighbouring lines is one resting place). Walk backwards for that.
  const triggers = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!["click", "navClick", "hover"].includes(e.type)) continue;
    if (inAny(e.t, ov.skip) || inAny(e.t, ov.wide)) continue;
    if (e.type === "hover" && nextActivity(i) - e.t < P.minDwell && !inAny(e.t, ov.hold)) {
      const nxt = triggers[0];
      const leads =
        nxt && nxt.i === i + 1 && nxt.t - e.t <= P.mergeGap && breakerBetween(e.t, nxt.start ?? nxt.t) === undefined;
      if (!leads) continue;
    }
    triggers.unshift({ ...e, i, b: e.box ? nbox(e.box) : pointBox(e) });
  }

  // clusters
  const clusters = [];
  for (const tr of triggers) {
    const c = clusters.at(-1);
    const last = c?.items.at(-1);
    const held = c && inAny(tr.t, ov.hold) && inAny(last.t, ov.hold);
    if (
      c &&
      (held ||
        (tr.t - last.t <= P.mergeGap &&
          breakerBetween(last.t, tr.start ?? tr.t) === undefined &&
          last.type !== "navClick"))
    ) {
      c.items.push(tr);
    } else clusters.push({ items: [tr] });
  }

  // explicit zooms replace overlapping auto clusters
  const explicit = (ov.zooms ?? []).map((z) => {
    const r = range(z);
    const b = z.box ? nbox(z.box) : null;
    return { explicit: true, from: r.from, to: r.to, b, scale: z.scale };
  });
  const auto = clusters.filter((c) => {
    const a = c.items[0].t,
      z = c.items.at(-1).t;
    return !explicit.some((x) => x.from <= z + P.idle && x.to >= a - P.lead);
  });

  // each cluster → a list of camera states over time
  const shots = [];
  for (const c of auto) {
    const first = c.items[0];
    const all = c.items.map((it) => it.b).reduce(union);
    const sFit = fitScale(all);
    const s = Math.max(P.minScale, Math.min(P.scale, sFit));
    // whole cluster fits → frame it all; else start on the first target and follow
    const start =
      sFit >= s
        ? view(all.x + all.w / 2, all.y + all.h / 2, s)
        : view(
            first.b.x + first.b.w / 2,
            first.b.y + first.b.h / 2,
            Math.max(P.minScale, Math.min(P.scale, fitScale(first.b))),
          );
    const tIn = Math.max(0, first.t - P.lead);
    const states = [{ t: tIn, v: start, d: P.transition }];
    let v = start;
    let lastAct = first.t;
    let end = null;
    for (let k = 1; k < c.items.length; k++) {
      const it = c.items[k];
      // gentle follow: drift a share of the way toward the target, then make sure it is in view
      let nv = view(
        start.cx + (it.b.x + it.b.w / 2 - start.cx) * P.followShare,
        start.cy + (it.b.y + it.b.h / 2 - start.cy) * P.followShare,
        v.s,
      );
      if (!inView(it.b, nv)) nv = nudge(it.b, nv);
      if (Math.hypot(nv.cx - v.cx, nv.cy - v.cy) > 0.004) {
        v = nv;
        states.push({ t: Math.max(it.start ?? it.t - P.follow, states.at(-1).t + P.minTransition), v, d: P.follow });
      }
      lastAct = it.t;
    }
    const lastItem = c.items.at(-1);
    // plain glides during the zoom: follow if they stay near, else zoom out when they leave
    for (const e of events) {
      if (e.type !== "glide" || e.t <= first.t) continue;
      if (e.start > lastAct + P.idle) break;
      const p = pointBox(e);
      if (inView(p, v, 0)) lastAct = Math.max(lastAct, e.t);
      else {
        end = e.start;
        break;
      }
    }
    end ??= lastAct + P.idle;
    if (lastItem.type === "navClick") end = Math.min(end, lastItem.t + P.navHold);
    const br = breakerBetween(lastItem.t, end);
    if (br !== undefined) end = br;
    if (inAny(lastItem.t, ov.hold)) {
      const h = (ov.hold ?? []).map(range).find((r) => lastItem.t >= r.from && lastItem.t <= r.to);
      end = Math.max(end, h.to);
    }
    end = Math.max(end, first.t + 0.4); // stay at least a moment after landing
    shots.push({ tIn, end, states });
  }
  for (const x of explicit) {
    const s = x.scale ?? (x.b ? Math.max(P.minScale, Math.min(P.scale, fitScale(x.b))) : P.scale);
    const v = x.b ? view(x.b.x + x.b.w / 2, x.b.y + x.b.h / 2, s) : view(0.5, 0.5, s);
    shots.push({ tIn: x.from, end: x.to, states: [{ t: x.from, v, d: P.transition }] });
  }
  shots.sort((a, b) => a.tIn - b.tIn);

  // shots → keyframes; bridge short gaps with a pan, keep transitions >= minTransition apart
  const kfs = [];
  const push = (t, v, d) => {
    const prev = kfs.at(-1);
    if (prev && t < prev.t + P.minTransition) t = prev.t + P.minTransition;
    if (t >= dur - 0.05) return;
    kfs.push({
      t: +t.toFixed(3),
      dur: +d.toFixed(3),
      scale: +v.s.toFixed(3),
      x: +v.cx.toFixed(4),
      y: +v.cy.toFixed(4),
    });
  };
  shots.forEach((sh, i) => {
    for (const st of sh.states) if (st.t < sh.end) push(st.t, st.v, st.d);
    const next = shots[i + 1];
    if (next && next.tIn - sh.end < P.bridge) return; // the next shot's first state pans there directly
    // land, then hold at least the transition time before going out
    const landed = sh.states[0].t + sh.states[0].d;
    const tOut = Math.max(sh.end, landed + 0.3);
    // a zoom-out that can't finish before the clip ends would be cut mid-move: end on the zoom instead
    if (tOut + P.out > dur) return;
    push(tOut, { cx: 0.5, cy: 0.5, s: 1 }, P.out);
  });
  return { duration: dur, viewport: ev.viewport, frameSize: ev.frameSize, params: P, keyframes: kfs };
}
