// The deck in a browser, on the virtual clock: what the capture drives. A deck with over content is two pages
// in one browser (the slide without its over content, and the over content alone on a transparent page); every
// click and clock step goes to both before either takes its picture, and the pictures are taken in parallel.
import { chromium, type Page } from "playwright";
import fs from "node:fs";
import zlib from "node:zlib";
import { CLOCK, type Busy, type DeckWindow } from "./clock";
import type { DeckClick, FaceBox } from "./materialize";
import { behindFrame, overFrame } from "./segments";
import type { RegionMap } from "../regions/regions";

// A browser on the deck, driven by the virtual clock
export interface Live {
  /** go to a state; `face`: the face box its slide is given as --face-x/y/w/h (face-vars.ts), none to unset it */
  go(slide: number, click: number, face?: FaceBox): Promise<void>;
  advance(ms: number): Promise<void>;
  settle(): Promise<void>;
  busy(): Promise<Busy>;
  /**
   * the frame's picture(s): `file`, and its over and behind twins (overFrame, behindFrame) when the deck has that
   * content. `shows` says whether a slide on screen has any (marks): when it says not, the twin is written blank
   * rather than grabbed, so a slide without over or behind content costs one screenshot a frame, not three.
   */
  shot(file: string, shows?: { over: boolean; behind: boolean }): Promise<void>;
  /** the regions on screen, and whether over and behind content is anywhere in the page (`over`, `behind`) and on a
   *  slide that shows (`overShown`, `behindShown`) */
  marks(): Promise<{ regions: RegionMap; over: boolean; behind: boolean; overShown: boolean; behindShown: boolean }>;
  /** the visible text on the page, each run's type size in the frame's pixels and its box (fractions of the frame) */
  text(): Promise<TextRun[]>;
  close(): Promise<void>;
}

/** A run of visible text: its words (cut short), its type size in the frame's pixels, its box as frame fractions. */
export interface TextRun {
  text: string;
  px: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The clicks don't fit the deck: a slide the deck doesn't have, or a click past a slide's last. */
export class DeckClicksError extends Error {
  constructor(public readonly problems: string[]) {
    const tooMany = problems.some((p) => p.includes("the script reaches click"));
    super(
      `Clicks don't fit the deck:\n  ${problems.join("\n  ")}` +
        (tooMany
          ? "\n  Bold phrases click a slide until it runs out of clicks, and Studio only knows how many it has from" +
            " `clicks:` or `steps:` in its frontmatter: on a slide without either, every later bold phrase in the" +
            " scene clicks. Give that slide `clicks: <n>`, or write the paragraph's clicks yourself."
          : ""),
    );
    this.name = "DeckClicksError";
  }
}

/**
 * The over page: nothing paints but what's marked <Over>. Hidden boxes don't paint their backgrounds, so with the
 * page's default background cleared the frame is transparent everywhere else, and visibility keeps the layout, so
 * the over content lands exactly where it sits on the slide.
 */
const OVER_CSS =
  "* { visibility: hidden !important; } [data-studio-over], [data-studio-over] * { visibility: visible !important; } " +
  // the root's background paints the whole canvas even when the root is hidden, and body's moves up to it
  "html, body { background: transparent !important; }";
/** The behind page: the same as the over page, for what's marked <Behind> (drawn behind the person in a hole). */
const BEHIND_CSS =
  "* { visibility: hidden !important; } [data-studio-behind], [data-studio-behind] * { visibility: visible !important; } " +
  "html, body { background: transparent !important; }";
/** The slide's page, in a deck with over or behind content: that content is left to its own page, so nothing
 *  translucent paints twice. */
const UNDER_CSS =
  "[data-studio-over], [data-studio-over] *, [data-studio-behind], [data-studio-behind] * { visibility: hidden !important; }";
/** A region's look (outline, fill, label) is for previewing the deck alone; in a render it's a bare hole, so a
 *  frame where Studio's video isn't in it yet (a slide fading out under the next) shows the slide. */
const REGION_CSS =
  "[data-studio-region] { outline: none !important; background: transparent !important; } " +
  "[data-studio-region] > * { visibility: hidden !important; }";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Buffer): number => {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** The CSS a click's face box sets on its slide (face-vars.ts): the four variables, in % of the canvas. */
export const faceCss = (box: FaceBox): string =>
  `--face-x: ${box.x}%; --face-y: ${box.y}%; --face-w: ${box.w}%; --face-h: ${box.h}%;`;

/** A fully transparent PNG, w × h: a frame of an alpha pass with nothing on it. */
export function blankPng(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  // every row: filter byte 0 and w transparent pixels
  const raw = Buffer.alloc((w * 4 + 1) * h);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export interface OpenDeckOptions {
  /** where the deck is served */
  url: string;
  /** the entry file, for messages */
  entry: string;
  clicks: DeckClick[];
  width: number;
  height: number;
  /** Device pixels per CSS pixel: 2 captures a 1920x1080 layout as 3840x2160 (OUTPUT 4k). Default 1. */
  scale?: number;
  query: string;
  withOver: boolean;
  /** the deck has <Behind> content: a third page captures it alone (behindFrame) */
  withBehind?: boolean;
}

/** Open the deck in a browser on the virtual clock, check every click fits it, and hand back the controls. */
export async function openDeck({
  url,
  entry,
  clicks,
  width: W,
  height: H,
  scale = 1,
  query,
  withOver,
  withBehind = false,
}: OpenDeckOptions): Promise<Live> {
  // Animations on the main thread. Chrome runs transform, opacity and filter animations on its compositor thread,
  // and a screenshot could be taken before that thread had taken up an animation this clock had just paused and
  // seeked: now and then the first frame after a click showed an element where it ends up, not where its
  // transition starts (a panel flashing in for one frame before sliding in). Which frames, changed run to run.
  const browser = await chromium.launch({ args: ["--disable-threaded-animation"] });
  // One page of the deck on the virtual clock. `over`: the page that shows only the over content.
  const open = async (mode: "slide" | "over" | "behind") => {
    const over = mode !== "slide";
    const page: Page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: scale });
    const pageErrors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error" && !over) console.error("page:", m.text());
    });
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.addInitScript(CLOCK);
    await page.goto(`${url}/${query ? `?${query}` : ""}`);
    // Slidev's go-to-slide dialog hides by sliding up 5rem; its slide list is taller than that, so the
    // bottom of it hangs into the top right of every frame. Nobody presses g in a render: remove it.
    // Style tags after load, so they come after the theme's own !important rules (an init script's tag is
    // dropped when the parser builds the document).
    await page.addStyleTag({
      content:
        "#slidev-goto-dialog { display: none !important; } " +
        (mode === "over" ? OVER_CSS : mode === "behind" ? BEHIND_CSS : withOver || withBehind ? UNDER_CSS : "") +
        REGION_CSS,
    });
    const advance = (ms: number) => page.evaluate((ms) => (window as unknown as DeckWindow).__vt.advance(ms), ms);
    // let the app boot: drive the virtual clock alongside real time until Slidev's nav exists
    // (a build has only the add-on's __nav; the dev server has __slidev__)
    const hasNav = () =>
      page.evaluate(() => {
        const w = window as unknown as DeckWindow;
        return !!(w.__nav ?? w.__slidev__?.nav);
      });
    for (let i = 0; i < 400; i++) {
      await advance(20);
      if (i > 50 && (await hasNav())) break;
      await page.waitForTimeout(10);
    }
    if (!(await hasNav()))
      throw new Error(
        `deck ${entry}: Slidev never started, or the deck doesn't expose its nav to the renderer. ` +
          `A deck needs the Studio add-on (\`addons: [studio]\` in its headmatter) or a setup/root.ts that sets ` +
          `window.__nav = useNav().` +
          (pageErrors.length ? ` Page errors:\n  ${pageErrors.join("\n  ")}` : ""),
      );
    const cdp = await page.context().newCDPSession(page);
    // the transparent page background, on the session that takes the screenshots
    if (over) await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    // Every slide exists and every click is within its slide's click count, before rendering anything
    const need = new Map<number, number>();
    for (const c of clicks) need.set(c.slide, Math.max(need.get(c.slide) ?? 0, c.click));
    const problems: string[] = [];
    for (const [slide, click] of need) {
      const { total, clicksTotal } = await page.evaluate(
        async ([slide, click]) => {
          const w = window as unknown as DeckWindow;
          const nav = (w.__nav ?? w.__slidev__?.nav)!;
          // no named helpers in here: tsx wraps them in __name(), which the page doesn't have
          await w.__vt.go(nav, slide, 0);
          await w.__vt.flush();
          const t = nav.total as { value?: unknown } | number;
          let n = 0;
          // A slide that counts its clicks from its v-click elements (no `clicks:` in its frontmatter) knows the
          // count only once it has mounted, and under a slide transition that is after the one before it has
          // left: give the clock up to 3 s before calling the count short.
          for (let i = 0; ; i++) {
            const ct = nav.clicksTotal as { value?: unknown } | number;
            n = Number(typeof ct === "object" ? ct.value : ct);
            if (n >= click || i >= 30) break;
            await w.__vt.advance(100);
          }
          return { total: Number(typeof t === "object" ? t.value : t), clicksTotal: n };
        },
        [slide, click] as const,
      );
      if (slide > total) problems.push(`slide ${slide}: the deck has ${total} slides`);
      else if (click > clicksTotal)
        problems.push(`slide ${slide} has ${clicksTotal} clicks, the script reaches click ${click}`);
    }
    // Back to the deck's first slide, where the capture expects a page it has not been to (render.ts): left on the
    // last slide checked, a video opened on that slide leaving (its card and its regions in the first two frames).
    if (need.size)
      await page.evaluate(async () => {
        const w = window as unknown as DeckWindow;
        await w.__vt.go((w.__nav ?? w.__slidev__?.nav)!, 1, 0);
        await w.__vt.flush();
      });
    return {
      page,
      problems,
      advance,
      go: (s: number, c: number, face?: FaceBox) =>
        page.evaluate(
          async ([s, c, css]) => {
            const w = window as unknown as DeckWindow;
            // the face box, per slide: a rule on the slide's page, so the slide leaving under a transition keeps
            // the box it had (a rule, not an inline style, which Vue would patch over)
            const faces = ((window as unknown as { __faces?: Record<number, string> }).__faces ??= {});
            faces[s] = css;
            let tag = document.getElementById("studio-face-vars");
            if (!tag) {
              tag = document.createElement("style");
              tag.id = "studio-face-vars";
              document.head.appendChild(tag);
            }
            tag.textContent = Object.entries(faces)
              .filter(([, v]) => v)
              .map(([n, v]) => `[data-slidev-no="${n}"] { ${v} }`)
              .join("\n");
            // Slidev mounts slides ahead of time, hidden, inside its transition group. One mounted while a slide
            // transition is current gets that transition's entering classes, and they never come off: a hidden
            // element's animation never runs, so it never ends. Shown later, the slide would play that stale
            // transition (a flash nobody asked for, seen on Slidev 53). No hidden slide is mid-transition.
            for (const el of Array.from(document.querySelectorAll(".slidev-page"))) {
              if (getComputedStyle(el).display !== "none") continue;
              for (const c of Array.from(el.classList))
                if (/-(enter|leave)-(from|active|to)$/.test(c)) el.classList.remove(c);
            }
            await w.__vt.go((w.__nav ?? w.__slidev__?.nav)!, s, c);
            await w.__vt.flush();
            w.__vt.seek();
          },
          [s, c, face ? faceCss(face) : ""] as const,
        ),
      grab: async (file: string) => {
        const shot = await cdp.send(
          "Page.captureScreenshot",
          // optimizeForSpeed: a faster encode of the same pixels (the PNG is lossless either way, just bigger)
          {
            ...(over ? { format: "png" as const } : { format: "jpeg" as const, quality: 92 }),
            optimizeForSpeed: true,
            // headless Chrome screenshots at CSS size whatever deviceScaleFactor says; a clip with a scale is
            // what makes it hand back scale x the pixels (with deviceScaleFactor set, rasterised at that scale)
            ...(scale !== 1 ? { clip: { x: 0, y: 0, width: W, height: H, scale } } : {}),
          },
        );
        fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
      },
    };
  };
  // the over page goes through everything the slide's page does, at the same clock times
  const [under, over, behind] = await Promise.all([
    open("slide"),
    withOver ? open("over") : undefined,
    withBehind ? open("behind") : undefined,
  ]).catch(async (e: unknown) => {
    await browser.close();
    throw e;
  });
  const pages = [under, ...(over ? [over] : []), ...(behind ? [behind] : [])];
  const each = async (f: (p: typeof under) => Promise<unknown>) => {
    await Promise.all(pages.map(f));
  };
  let blank: Buffer | undefined;
  if (under.problems.length) {
    await browser.close();
    throw new DeckClicksError(under.problems);
  }
  return {
    go: (s, c, face) => each((p) => p.go(s, c, face)),
    advance: (ms) => each((p) => p.advance(ms)),
    // run the clock until everything has finished, off the record
    settle: () =>
      each(async (p) => {
        for (let i = 0; i < 300; i++) await p.advance(20);
      }),
    // the two pages run the same deck on the same clock: the slide's page speaks for both
    busy: () => under.page.evaluate(() => (window as unknown as DeckWindow).__vt.busy()),
    shot: async (file, shows) => {
      // an alpha page with nothing on the slides on screen is blank: written, not grabbed
      const twin = async (p: typeof under | undefined, to: string, grab: boolean | undefined) => {
        if (!p) return;
        if (grab ?? true) await p.grab(to);
        else fs.writeFileSync(to, (blank ??= blankPng(Math.round(W * scale), Math.round(H * scale))));
      };
      await Promise.all([
        under.grab(file),
        twin(over, overFrame(file), shows?.over),
        twin(behind, behindFrame(file), shows?.behind),
      ]);
    },
    marks: () =>
      under.page.evaluate(() => {
        // on a slide that shows: Slidev keeps neighbouring slides mounted, hidden with display: none, and a slide
        // leaving under a transition still shows. Content outside any slide (a global layer) counts as shown.
        // (No named helpers in here: tsx wraps them in __name(), which the page doesn't have.)
        const [overShown, behindShown] = ["[data-studio-over]", "[data-studio-behind]"].map((sel) =>
          Array.from(document.querySelectorAll(sel)).some((el) => {
            const page = el.closest(".slidev-page");
            return !page || page.checkVisibility();
          }),
        );
        return {
          regions: (window as unknown as DeckWindow).__vt.regions(),
          over: !!document.querySelector("[data-studio-over]"),
          behind: !!document.querySelector("[data-studio-behind]"),
          overShown,
          behindShown,
        };
      }),
    text: () =>
      under.page.evaluate(() => {
        const W = window.innerWidth;
        const H = window.innerHeight;
        const runs: { text: string; px: number; x: number; y: number; w: number; h: number }[] = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const text = (n.textContent ?? "").replace(/\s+/g, " ").trim();
          const el = n.parentElement;
          if (!text || !el || el.closest("#slidev-goto-dialog, script, style, noscript")) continue;
          if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          const r = range.getBoundingClientRect();
          if (r.width < 1 || r.height < 1 || r.right <= 0 || r.bottom <= 0 || r.left >= W || r.top >= H) continue;
          // the type's size on screen: its CSS size times the scale its ancestors' transforms apply (Slidev scales
          // the slide canvas to the window)
          const box = el.getBoundingClientRect();
          const scale = el.offsetWidth
            ? box.width / el.offsetWidth
            : el.offsetHeight
              ? box.height / el.offsetHeight
              : 1;
          const px = parseFloat(getComputedStyle(el).fontSize) * scale;
          runs.push({ text: text.slice(0, 40), px, x: r.left / W, y: r.top / H, w: r.width / W, h: r.height / H });
        }
        return runs;
      }),
    close: () => browser.close(),
  };
}
