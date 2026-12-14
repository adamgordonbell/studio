// The virtual clock a deck is captured on. The page never sees the wall clock: this script, run in the page
// before any of the deck's, replaces timers, requestAnimationFrame, Date and performance.now with a clock the
// capture advances, and every CSS/Web animation is paused and seeked to that clock before each frame is taken.
// So a frame is exactly what the deck shows k/fps seconds after a click, however long the capture took.
// It also reports what the capture needs from the page: whether anything is still moving (busy), and where each
// region is (regions).
import type { RegionMap } from "../regions/regions";

export interface Busy {
  anims: number;
  rafs: number;
  timeouts: { in: number; src: string }[];
  intervals: { every: number; src: string }[];
}
export interface Nav {
  go(slide: number, click: number): unknown;
  total?: unknown;
  clicksTotal?: unknown;
}
// What the page exposes: the clock from CLOCK, and Slidev's navigation
export interface DeckWindow {
  __vt: {
    advance(dt: number): Promise<void>;
    flush(): Promise<void>;
    seek(): void;
    go(nav: Nav, slide: number, click: number): Promise<void>;
    busy(): Busy;
    regions(): RegionMap;
  };
  __nav?: Nav;
  __slidev__?: { nav?: Nav };
}

// Runs in the page before any deck script. Exposes window.__vt.
export const CLOCK = `(() => {
  const RealDate = Date, epoch = RealDate.now(), realTimeout = setTimeout;
  let now = 0, seq = 1;
  const timers = new Map(), rafs = new Map();
  const src = (fn) => String(fn).replace(/\\s+/g, ' ').slice(0, 90);
  window.setTimeout = (fn, ms, ...a) => { const id = seq++; timers.set(id, { at: now + Math.max(0, +ms || 0), fn, a, every: 0, src: src(fn) }); return id; };
  window.setInterval = (fn, ms, ...a) => { const id = seq++; const every = Math.max(1, +ms || 0); timers.set(id, { at: now + every, fn, a, every, src: src(fn) }); return id; };
  window.clearTimeout = window.clearInterval = (id) => { timers.delete(id); };
  window.requestAnimationFrame = (fn) => { const id = seq++; rafs.set(id, fn); return id; };
  window.cancelAnimationFrame = (id) => { rafs.delete(id); };
  performance.now = () => now;
  // Math.random, seeded (mulberry32): particles and other "random" motion draw the same numbers on every capture
  let seed = 0x5eed;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  window.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(epoch + now); }
    static now() { return epoch + now; }
  };
  const flush = () => new Promise((r) => realTimeout(r, 0));
  // A view transition is running while any of the browser's ::view-transition-* animations is short of its end.
  const vtRunning = () => document.getAnimations().some((a) => {
    const pe = a.effect && a.effect.pseudoElement;
    return pe && pe.startsWith('::view-transition') && (a.currentTime ?? 0) < (a.effect.getComputedTiming().endTime ?? 0);
  });
  // each region's box in the last frame with no view transition running: where a morph's corner starts from
  let lastBoxes = {};
  // The slide the deck is on (go). An animation inside another slide's page (the slide leaving under a transition)
  // stops where it is at the change: a long CSS push on the slide going out would otherwise keep the page busy, and
  // the next slide's first segment would be captured frame by frame to its next click. The page element itself is
  // left running: Slidev's slide transition is on it.
  let current = null;
  const away = (a) => {
    if (current === null) return false;
    const t = a.effect && a.effect.target;
    const page = t && t.closest ? t.closest('.slidev-page') : null;
    return !!page && page !== t && page.dataset.slidevNo !== undefined && +page.dataset.slidevNo !== current;
  };
  const seek = () => {
    for (const a of document.getAnimations()) {
      if (a.__vt === undefined) { a.__vt = now; a.pause(); }
      if (away(a)) { a.__frozen = true; continue; }
      // back on its slide: it carries on from where it stopped
      if (a.__frozen) { a.__frozen = false; a.__vt = now - (a.currentTime ?? 0); }
      a.currentTime = now - a.__vt;
      // a view transition ends (and its overlay of pictures goes) only when its animations finish, and a paused
      // one never does by itself
      const pe = a.effect && a.effect.pseudoElement;
      if (pe && pe.startsWith('::view-transition') && a.currentTime >= (a.effect.getComputedTiming().endTime ?? 0)) a.finish();
    }
  };
  const call = (fn, a) => { try { fn(...a); } catch (e) { console.error('[vt]', e); } };
  window.__vt = {
    now: () => now,
    // advance the clock by dt ms, firing timers in order and then one animation frame
    async advance(dt) {
      const end = now + dt;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        const [id, t] = next;
        now = Math.max(now, t.at);
        if (t.every) t.at += t.every; else timers.delete(id);
        call(t.fn, t.a);
        await flush(); seek();
      }
      now = end;
      const due = [...rafs.values()]; rafs.clear();
      for (const fn of due) call(fn, [now]);
      await flush(); seek();
    },
    seek,
    flush,
    // Go to a slide and click, and come back once Slidev has landed there. A view transition
    // (\`transition: view-transition\`) makes the navigation wait for a 50 ms timer, which on this clock fires only
    // when the clock moves, and then for the browser to take its picture of the old slide, which takes a real
    // frame: so while the navigation is pending, the clock runs on (off the record) and real time passes.
    async go(nav, slide, click) {
      let done = false, err;
      // from here the slide being left is "away": its animations stop where they are (seek)
      current = slide;
      Promise.resolve(nav.go(slide, click)).then(() => { done = true; }, (e) => { done = true; err = e; });
      // an ordinary navigation lands in real time (a slide's code loading), with the clock where it is
      for (let i = 0; !done && i < 3000; i++) {
        const vt = [...timers.values()].some((t) => t.src.includes('startViewTransition'));
        if (vt) await window.__vt.advance(10);
        await new Promise((r) => realTimeout(r, vt ? 16 : 1));
      }
      if (err) throw err;
      if (!done) throw new Error('slide ' + slide + ':' + click + ' never finished arriving');
    },
    // where each visible [data-studio-region] is (see the header and RegionBox)
    regions() {
      const out = {};
      const W = window.innerWidth, H = window.innerHeight;
      const morphing = vtRunning();
      for (const el of document.querySelectorAll('[data-studio-region]')) {
        const b = el.getBoundingClientRect();
        if (b.width < 1 || b.height < 1 || !el.offsetParent) continue;
        let o = 1, blur = 0;
        for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
          const cs = getComputedStyle(e);
          o *= +cs.opacity;
          // filter: blur(px) on the region or anything around it blurs the video in it
          const m = /blur\\(([\\d.]+)px\\)/.exec(cs.filter);
          if (m) blur += parseFloat(m[1]);
        }
        if (o < 0.01) continue;
        // the corner: a plain percentage stays one (a 50% circle stays elliptical-correct); px, or the
        // calc(px + %) a transition between the two reports, resolves to px of the element's width
        // (an elliptical corner "a b" keeps its first radius; a calc() is one value with spaces in it)
        const rs0 = getComputedStyle(el).borderTopLeftRadius;
        const rs = rs0.startsWith('calc(') ? rs0.slice(0, rs0.indexOf(')') + 1) : rs0.split(' ')[0];
        let r = 0;
        if (/^[\\d.]+%$/.test(rs)) r = rs;
        else for (const m of rs.matchAll(/([+-]?)\\s*([\\d.]+)(px|%)/g)) {
          const v = parseFloat(m[2]) * (m[1] === '-' ? -1 : 1);
          r += m[3] === '%' ? (v / 100) * el.offsetWidth : v;
        }
        if (typeof r === 'number') r = r * (b.width / el.offsetWidth || 1) / W;
        const k = (v) => Math.round(v * 1e5) / 1e5;
        // the same region on two slides mid-transition (slide 9's head fading out, slide 10's fading in): the
        // video sits in the more opaque one's box, and stays as visible as the two together, since it's on both
        const id = el.dataset.studioRegion, prev = out[id];
        const box = { x: k(b.left / W), y: k(b.top / H), w: k(b.width / W), h: k(b.height / H), r: typeof r === 'number' ? k(r) : r, o: k(o) };
        const bl = k(blur * (b.width / el.offsetWidth || 1) / W);
        if (bl > 0) box.b = bl;
        if (el.dataset.studioFit === 'frame') box.fit = 'frame';
        // a hole drawn as a cut-out (<Hole cutout>): the line above which only the person shows, a fraction of the box
        const cut = parseFloat(getComputedStyle(el).getPropertyValue('--studio-cut'));
        if (cut > 0.001) box.cut = k(Math.min(1, cut));
        const mix = getComputedStyle(el).mixBlendMode;
        if (mix && mix !== 'normal') box.m = mix;
        // a <Clip>: the file it wants played in this region
        if (el.dataset.studioClip) { box.src = el.dataset.studioClip; if (el.dataset.studioClipLoop !== undefined) box.loop = true; }
        // a <Hole>: the add-on draws each as a region of its own (global-top.vue); region:* means only these
        if (el.classList.contains('studio-hole')) box.hole = true;
        // A view transition (\`transition: view-transition\`) with the region named (\`view-transition-name\`): the
        // element already sits in the new slide's box, and what moves is the browser's ::view-transition-group.
        // The video follows the group's box; its corner goes from the old box's to the new one's as the move does.
        const vtName = getComputedStyle(el).viewTransitionName;
        if (morphing && vtName && vtName !== 'none') {
          const pe = '::view-transition-group(' + vtName + ')';
          const g = getComputedStyle(document.documentElement, pe);
          const gw = parseFloat(g.width), gh = parseFloat(g.height);
          if (gw > 0 && gh > 0) {
            // the group is laid out at the element's own size and placed by its transform, which carries the
            // deck's scale (Slidev scales a 980-wide slide to the page) about the group's transform-origin
            const m = new DOMMatrix(g.transform === 'none' ? undefined : g.transform);
            const [ox, oy] = g.transformOrigin.split(' ').map(parseFloat);
            const at = (x, y) => [ox + m.a * (x - ox) + m.c * (y - oy) + m.e, oy + m.b * (x - ox) + m.d * (y - oy) + m.f];
            const [x0, y0] = at(0, 0), [x1, y1] = at(gw, gh);
            const anim = document.getAnimations().find((a) => a.effect && a.effect.pseudoElement === pe && a.effect.getKeyframes().some((f) => f.transform || f.width));
            const p = anim ? Math.max(0, Math.min(1, anim.effect.getComputedTiming().progress ?? 1)) : 1;
            const asW = (rr, w) => typeof rr === 'number' ? rr : (parseFloat(rr) / 100) * w;
            const from = lastBoxes[id];
            const rTo = asW(box.r, box.w), rFrom = from ? asW(from.r, from.w) : rTo;
            Object.assign(box, { x: k(Math.min(x0, x1) / W), y: k(Math.min(y0, y1) / H), w: k(Math.abs(x1 - x0) / W), h: k(Math.abs(y1 - y0) / H) });
            box.r = p >= 1 && typeof r !== 'number' ? r : k(rFrom + (rTo - rFrom) * p);
          }
        } else lastBoxes[id] = box;
        if (prev) { const sum = k(Math.min(1, prev.o + box.o)); out[id] = prev.o >= box.o ? { ...prev, o: sum } : { ...box, o: sum }; }
        else out[id] = box;
      }
      return out;
    },
    // what is keeping the page from being idle
    busy() {
      const anims = document.getAnimations().filter((a) => {
        if (a.__frozen || away(a)) return false;
        const end = a.effect?.getComputedTiming().endTime ?? 0;
        return now - (a.__vt ?? now) < end;
      }).length;
      const timeouts = [...timers.values()].filter((t) => !t.every).map((t) => ({ in: Math.round(t.at - now), src: t.src }));
      const intervals = [...timers.values()].filter((t) => t.every).map((t) => ({ every: t.every, src: t.src }));
      return { anims, rafs: rafs.size, timeouts, intervals };
    },
  };
})();`;
