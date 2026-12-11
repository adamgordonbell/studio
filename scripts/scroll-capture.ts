import { parseArgs } from "node:util";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { chromium } from "playwright";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    out: { type: "string" },
    duration: { type: "string", default: "8" },
    width: { type: "string", default: "1280" },
    height: { type: "string", default: "720" },
    "scroll-start": { type: "string", default: "0" },
    "scroll-end": { type: "string", default: "1" },
  },
});

if (!values.url || !values.out) {
  console.error("Usage: scroll-capture --url <url> --out <output.mp4> [--duration 8] [--width 1280] [--height 720] [--scroll-start 0] [--scroll-end 1]");
  process.exit(1);
}

const url = values.url;
const out = values.out;
const duration = Number(values.duration);
const width = Number(values.width);
const height = Number(values.height);
const scrollStart = Number(values["scroll-start"]);
const scrollEnd = Number(values["scroll-end"]);

const tmpDir = mkdtempSync(join(tmpdir(), "scroll-capture-"));

try {
  // 1. Screenshot with Playwright
  console.log(`Capturing ${url}...`);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3000); // let animations/images settle

  const scrollHeight = await page.evaluate(() => document.documentElement.scrollHeight);

  const screenshotPath = join(tmpDir, "screenshot.png");
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await browser.close();
  console.log(`Screenshot saved (${scrollHeight}px tall)`);

  // 2. Write Remotion props
  const props = {
    screenshot: "screenshot.png",
    imageHeight: scrollHeight,
    durationSec: duration,
    width,
    height,
    scrollStart,
    scrollEnd,
  };
  const propsPath = join(tmpDir, "props.json");
  writeFileSync(propsPath, JSON.stringify(props));

  // 3. Render with Remotion
  console.log(`Rendering ${duration}s scroll animation...`);
  execSync(
    `npx remotion render src/scroll-capture/index.ts ScrollCapture ${out} --props=${propsPath} --public-dir=${tmpDir}`,
    { stdio: "inherit" },
  );

  console.log(`Done: ${out}`);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
