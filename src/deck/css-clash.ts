// A deck's global stylesheet (style.css, styles/) applies to everything on the page, the deck's own components
// included: a component's scoped styles keep its rules from leaking out, not the deck's from leaking in. A
// component that styles `.card` for itself also picks up the deck's `.card` (padding, border, fill), silently, and
// it only shows in the render. So: warn when a component styles a class the deck's global CSS styles too.
// Slidev's UnoCSS does the same with its utilities: a component that names a state `.fixed` or `.hidden` gets
// `position: fixed` or `display: none` with it (temporal-short-c's merged SQL rows all went position: fixed and
// drew on top of each other), so those are named too.
import fs from "node:fs";
import path from "node:path";

/** Class names a stylesheet's selectors style (not those inside declarations, url()s or comments). With `alone`,
 *  only a class that is a whole selector by itself (`.card`, `.card:hover`, `div.card`): not a modifier that needs
 *  another class beside it (`.lane.on`) or a rule scoped under an ancestor (`.scene .dot`), which only reach a
 *  component placed inside that ancestor, usually on purpose. */
export function classesInCss(css: string, alone = false): Set<string> {
  const out = new Set<string>();
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // a selector is the text before a `{`, back to the previous `}`, `{` or `;` (an at-rule's own `{` is skipped
  // because what follows it is the next selector)
  for (const m of text.matchAll(/(?:^|[{};])\s*([^{};@]+)\{/g)) {
    for (const selector of m[1].split(",")) {
      const compounds = selector.trim().split(/\s*[\s>+~]\s*/);
      for (const compound of compounds) {
        const cls = [...compound.replace(/\([^)]*\)/g, "").matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((c) => c[1]);
        if (!alone || (compounds.length === 1 && cls.length === 1)) for (const c of cls) out.add(c);
      }
    }
  }
  return out;
}

function filesUnder(dir: string, ext: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : filesUnder(p, ext);
    return e.name.endsWith(ext) ? [p] : [];
  });
}

/** UnoCSS utilities (Slidev generates them for any class the deck's sources name) that move or hide an element:
 *  position, display and visibility. A component class by one of these names gets the utility's rule. */
export const LAYOUT_UTILITIES = new Set([
  "fixed",
  "absolute",
  "relative",
  "static",
  "sticky",
  "hidden",
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "contents",
  "table",
  "flow-root",
  "visible",
  "invisible",
  "collapse",
]);

export interface CssClash {
  component: string;
  /** classes the deck's global CSS styles too */
  classes: string[];
  /** classes that are UnoCSS layout utilities (LAYOUT_UTILITIES) */
  utilities?: string[];
}

/** Components in `<deckDir>/components` whose own <style> styles a class the deck's global CSS also styles. */
export function deckCssClashes(deckDir: string): CssClash[] {
  const globalCss = [path.join(deckDir, "style.css"), ...filesUnder(path.join(deckDir, "styles"), ".css")]
    .filter((f) => fs.existsSync(f))
    .map((f) => fs.readFileSync(f, "utf8"))
    .join("\n");
  const globals = classesInCss(globalCss, true);
  const clashes: CssClash[] = [];
  for (const file of filesUnder(path.join(deckDir, "components"), ".vue")) {
    const src = fs.readFileSync(file, "utf8");
    const own = new Set<string>();
    for (const m of src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) for (const c of classesInCss(m[1])) own.add(c);
    const shared = [...own].filter((c) => globals.has(c)).sort();
    const utilities = [...own].filter((c) => LAYOUT_UTILITIES.has(c)).sort();
    if (shared.length || utilities.length)
      clashes.push({
        component: path.relative(deckDir, file),
        classes: shared,
        ...(utilities.length ? { utilities } : {}),
      });
  }
  return clashes;
}

export function warnCssClashes(deckDir: string): void {
  for (const c of deckCssClashes(deckDir)) {
    if (c.utilities?.length)
      console.warn(
        `Warning: deck ${c.component} styles ${c.utilities.map((x) => "." + x).join(", ")}, which Slidev's UnoCSS ` +
          `also makes a utility of (.fixed is position: fixed, .hidden is display: none); the utility applies to the ` +
          `component too (rename or prefix the component's class)`,
      );
    if (!c.classes.length) continue;
    const list = c.classes.map((x) => "." + x).join(", ");
    console.warn(
      `Warning: deck ${c.component} styles ${list}, which the deck's global CSS also styles; the global rules apply ` +
        `to the component too (rename or prefix the component's class)`,
    );
  }
}
