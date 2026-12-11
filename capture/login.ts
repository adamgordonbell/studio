// ONE-TIME, run by hand (opens a visible Chrome window — the only headed step):
//   npx tsx capture/login.ts <name> <url>      e.g.  npx tsx capture/login.ts github https://github.com/login
// Log in to the site in that window, then close it. The session is kept in capture/profiles/<name>
// (git-ignored), and a clip uses it with `profile: "<name>"`. Only needed for pages that differ when
// logged in; captures are logged out by default.
import { chromium } from "playwright";
import { profileDir } from "./lib/browser.js";

const [name, url] = process.argv.slice(2);
if (!name || !url) {
  console.error("usage: npx tsx capture/login.ts <name> <url>");
  process.exit(2);
}

const ctx = await chromium.launchPersistentContext(profileDir(name), {
  channel: "chrome",
  headless: false,
  viewport: null,
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(url);
console.log(`Log in, then close the window. The session goes in ${profileDir(name)}.`);
await new Promise((r) => ctx.on("close", r));
