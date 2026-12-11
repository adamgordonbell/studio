import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CURSOR_INIT_SCRIPT } from "./cursor.js";

/**
 * One clean, read-only, offscreen browser.
 *
 * - Real Google Chrome (channel "chrome"), new headless mode: no window, nothing on your screen,
 *   fresh profile every run (no bookmarks, extensions, notifications, autofill).
 * - Output is 1920x1080 device pixels; `uiScale` is the page zoom (1.25 → a 1536x864 CSS viewport
 *   rendered at 1.25x), the one knob for "consistent zoom" across every clip.
 * - READ-ONLY GUARD: every non-GET/HEAD/OPTIONS request on any host is aborted and logged. The
 *   consoles can't approve, merge, run or edit anything from inside this browser, even if a script
 *   clicks the wrong thing. (Telemetry POSTs die too, which is fine.)
 */
export interface Session {
  /** Device-pixel size of a captured frame (1920x1080, or 3840x2160 when supersampled). */
  frame: { width: number; height: number };
  browser: Browser | null;
  ctx: BrowserContext;
  page: Page;
  blocked: string[];
  close(): Promise<void>;
}

export interface SessionOptions {
  theme?: "dark" | "light";
  uiScale?: number;
  /**
   * Runs on the browser context before the page opens: a site's login cookies (`ctx.addCookies`), or a
   * `ctx.route` that answers its telemetry with a 204 (a route added here wins over the read-only guard
   * for the URLs it matches, so match only what is safe). Keep tokens in memory; nothing here is saved.
   */
  setup?: (ctx: BrowserContext) => Promise<void>;
  /** Extra CSS on every page, after the built-in clean-up: hide a site's chat button, avatar, banners. */
  css?: string;
  /**
   * Supersampling for post-zoom: render the same layout at `supersample`x the pixels (2 → 3840x2160
   * frames of the 1920x1080 layout, i.e. deviceScaleFactor uiScale*2). Default: env CAP_SUPERSAMPLE, else 1.
   */
  supersample?: number;
  /**
   * Persistent profile under capture/profiles/<name>, made once by `npx tsx capture/login.ts <name> <url>`
   * (a visible window: log in, close it). For pages that differ when logged in. Default: fresh, logged out.
   */
  profile?: string;
  allowWrites?: never; // deliberately not supported
}

const W = 1920;
const H = 1080;

// Trackers and the OneTrust cookie banner: block outright (they also add visual noise).
const NOISE = [
  /cdn\.cookielaw\.org/,
  /onetrust\.com/,
  /googletagmanager\.com/,
  /doubleclick\.net/,
  /google\.com\/(rmkt|ccm|pagead|g\/collect)/,
  /analytics\.google\.com/,
  /ads\.linkedin\.com/,
  /sentry\.io/,
  /js\.stripe\.com/,
];

// Write-shaped requests that are only logging/flags beacons — faked as 204, never sent.
const TELEMETRY = [
  /events\.launchdarkly\.com/,
  /collector\.github\.com/,
  /github\.com\/_stats/,
  /api\.github\.com\/_private\/browser\/(stats|errors)/,
];

// POSTs that only READ (GitHub fetches commit badges and check rollups by POST). Let through.
const READ_POSTS = [
  /^https:\/\/github\.com\/commits\/badges$/,
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/commits\/checks-statuses-rollups$/,
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/diffs\/[0-9a-f]+\.\.[0-9a-f]+$/, // loads diff hunks
];

/** CSS that removes things that shouldn't be in a launch film. Selectors are best-effort. */
const CLEAN_CSS = `
  #onetrust-consent-sdk, #onetrust-banner-sdk { display: none !important; }
  /* GitHub: logged-out banners, cookie consent, toasts */
  .js-cookie-consent-banner, cookie-consent-banner, .flash-full, .js-notification-shelf,
  [data-testid="cookie-consent-banner"], .signup-prompt, .js-signup-prompt { display: none !important; }
  /* GitHub logged-out: marketing header (Products / Sign in / Sign up) and "Sign up to comment" box */
  header.header-logged-out, header.HeaderMktg, #issue-comment-box { display: none !important; }
  /* scrollbars off: they flicker in and out on scroll */
  ::-webkit-scrollbar { display: none !important; }
  * { scrollbar-width: none !important; }
  /* no text caret blinking in a focused input */
  input, textarea, [contenteditable] { caret-color: transparent !important; }
`;

export async function openSession(opts: SessionOptions = {}): Promise<Session> {
  const theme = opts.theme ?? "dark";
  const uiScale = opts.uiScale ?? 1.25;
  const ss = supersampleOf(opts);
  const launchArgs = [
    // The screencast grabs the compositor surface at the BROWSER's scale factor; the context's
    // emulated deviceScaleFactor alone yields CSS-px frames (1536x864, upscaled on encode).
    `--force-device-scale-factor=${uiScale * ss}`,
    "--hide-scrollbars",
    "--disable-notifications",
    "--disable-features=Translate,OptimizationHints,MediaRouter",
    "--force-color-profile=srgb",
    "--font-render-hinting=none",
  ];
  const ctxOpts = {
    viewport: { width: Math.round(W / uiScale), height: Math.round(H / uiScale) },
    deviceScaleFactor: uiScale * ss,
    colorScheme: theme,
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
    permissions: [] as string[],
  };
  let browser: Browser | null = null;
  let ctx: BrowserContext;
  if (opts.profile) {
    ctx = await chromium.launchPersistentContext(profileDir(opts.profile), {
      channel: "chrome",
      headless: true,
      args: launchArgs,
      ...ctxOpts,
    });
  } else {
    browser = await chromium.launch({ channel: "chrome", headless: true, args: launchArgs });
    ctx = await browser.newContext(ctxOpts);
  }

  const blocked: string[] = [];
  await ctx.route("**/*", (route) => {
    const r = route.request();
    const url = r.url();
    const write = !["GET", "HEAD", "OPTIONS"].includes(r.method());
    // Telemetry: answer 204 ourselves so the app doesn't toast "HTTP error" at an aborted beacon.
    if (NOISE.some((re) => re.test(url)) || (write && TELEMETRY.some((re) => re.test(url)))) {
      return route.fulfill({ status: 204, body: "" });
    }
    if (write && READ_POSTS.some((re) => re.test(url.split("?")[0]))) return route.continue();
    if (write) {
      blocked.push(`${r.method()} ${url.slice(0, 160)}`);
      return route.abort();
    }
    return route.continue();
  });

  if (opts.setup) await opts.setup(ctx);

  await ctx.addInitScript({ content: CURSOR_INIT_SCRIPT });
  await ctx.addInitScript({
    content: `(() => {
      // tsx/esbuild keepNames wraps functions passed to page.evaluate in __name(); give it one.
      window.__name = window.__name || ((f) => f);
      const css = ${JSON.stringify(CLEAN_CSS + (opts.css ?? ""))};
      const add = () => { const s = document.createElement('style'); s.dataset.capture = 'clean'; s.textContent = css; (document.head || document.documentElement).appendChild(s); };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add); else add();
    })();`,
  });

  const page = ctx.pages()[0] ?? (await ctx.newPage());
  return {
    frame: { width: W * ss, height: H * ss },
    browser,
    ctx,
    page,
    blocked,
    async close() {
      await (browser ? browser.close() : ctx.close());
      if (blocked.length) {
        console.log(`read-only guard blocked ${blocked.length} write request(s):`);
        for (const b of [...new Set(blocked)].slice(0, 20)) console.log("  " + b);
      }
    },
  };
}

export function supersampleOf(opts: SessionOptions = {}): number {
  return opts.supersample ?? Number(process.env.CAP_SUPERSAMPLE ?? 1);
}

export const profileDir = (name: string) => join(dirname(fileURLToPath(import.meta.url)), "../profiles", name);

/** Wait until `text` (string or regex) is visible, polling a live page (runs, tasks). */
export async function waitText(page: Page, text: string | RegExp, timeoutMs = 30 * 60_000) {
  await page.getByText(text).filter({ visible: true }).first().waitFor({ state: "visible", timeout: timeoutMs });
}

/** Wait for network to settle and SPA spinners to go, then a beat. */
export async function settle(page: Page, ms = 1500) {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(ms);
}

/** Hide elements by selector for the rest of the session (chat bubbles, banners found per page). */
export async function hide(page: Page, ...selectors: string[]) {
  await page.addStyleTag({ content: selectors.map((s) => `${s}{display:none!important}`).join("\n") });
}
