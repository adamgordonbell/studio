import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join, basename } from "path";

// Widget-boundary guard for the FST client module split (module-split ground
// rules). Parses the import specifiers of every client/ source and asserts the architecture:
//   - a widget imports ONLY the sanctioned leaf set (store/time/registry/peaks/util/preview-*)
//     plus ../../lib/** — never another widget, never main.ts, never edits-controller;
//   - edits-controller (widget-neutral) imports no widget and not main.ts;
//   - ONLY main.ts imports a widget or edits-controller (it is the boot/registration entry).
// This deliberately OVERLAPS the eslint no-restricted-imports boundary rules (eslint.config.ts,
// the client/ blocks) — defense in depth: vitest runs in CI/pre-commit where a lint step might not,
// and a green test suite is the module split's acceptance gate.

const ROOT = join(__dirname, "..");
const CLIENT = join(ROOT, "client");
const WIDGETS = join(CLIENT, "widgets");

// The one sanctioned import surface for a widget: the leaf modules (all one level up from widgets/)
// plus the shared lib/ engine. NOT another widget, main.ts, or edits-controller.
const WIDGET_ALLOWED = new Set([
  "../store.js",
  "../time.js",
  "../registry.js",
  "../peaks.js",
  "../util.js",
  "../dom.js",
  "../mount.js",   // leaf: the proxy path prefix every server request is built from
  "../preview-player.js",
  "../preview-schedule.js",
  "../aud-policy.js",
  "../keymap.js",
  "../hint.js",
  "../api.js",
  "../click-guard.js",
  "../trim-drag.js",
  "../marker-lane.js",
  "../lane-geometry.js",
  "../tile-painter.js",
  "../label-painter.js",
  "../layers.js",
  "../paint.js",
  "../reality-schedule.js",
  "../reality-buffers.js",
  "../reality-render.js",
]);
const isLibImport = (spec: string): boolean => spec.startsWith("../../lib/");

/** Extract every import specifier from a source file (`import … from "x"` and bare `import "x"`). */
function importSpecs(file: string): string[] {
  const src = readFileSync(file, "utf-8");
  const specs: string[] = [];
  const fromRe = /^\s*import\b[^\n]*?from\s*['"]([^'"]+)['"]/gm; // matches `import type {…} from "x"` too
  const bareRe = /^\s*import\s+['"]([^'"]+)['"]/gm;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(src)) !== null) specs.push(m[1]);
  while ((m = bareRe.exec(src)) !== null) specs.push(m[1]);
  return specs;
}

/** Every .ts source under client/, skipping the built bundle + deps. */
function clientSources(): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      if (name === "dist" || name === "node_modules") continue;
      const full = join(d, name);
      if (statSync(full).isDirectory()) { walk(full); continue; }
      if (/\.ts$/.test(name)) out.push(full);
    }
  };
  walk(CLIENT);
  return out;
}

const widgetFiles = readdirSync(WIDGETS).filter((n) => n.endsWith(".ts")).map((n) => join(WIDGETS, n));
const importsAWidget = (spec: string): boolean => /(^|\/)widgets\/[^/]+\.js$/.test(spec);
const importsEditsController = (spec: string): boolean => /(^|\/)edits-controller(\.js)?$/.test(spec);
const importsMain = (spec: string): boolean => /(^|\/)main(\.js)?$/.test(spec);

describe("FST client widget boundaries", () => {
  it("has widget files to check", () => {
    expect(widgetFiles.length).toBeGreaterThan(0);
  });

  it("widgets import only the sanctioned leaf set (+ ../../lib/**)", () => {
    const violations: string[] = [];
    for (const file of widgetFiles) {
      for (const spec of importSpecs(file)) {
        if (WIDGET_ALLOWED.has(spec) || isLibImport(spec)) continue;
        violations.push(`${basename(file)} → ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("no widget imports another widget, main.ts, or edits-controller", () => {
    const violations: string[] = [];
    for (const file of widgetFiles) {
      for (const spec of importSpecs(file)) {
        // a sibling widget from within widgets/ is a bare "./name.js"
        if (/^\.\/[^/]+\.js$/.test(spec) || importsAWidget(spec) || importsMain(spec) || importsEditsController(spec)) {
          violations.push(`${basename(file)} → ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("edits-controller imports no widget and not main.ts", () => {
    const specs = importSpecs(join(CLIENT, "edits-controller.ts"));
    const bad = specs.filter((s) => importsAWidget(s) || importsMain(s));
    expect(bad).toEqual([]);
  });

  it("only main.ts imports a widget or edits-controller", () => {
    const offenders: string[] = [];
    for (const file of clientSources()) {
      if (basename(file) === "main.ts") continue;
      for (const spec of importSpecs(file)) {
        if (importsAWidget(spec) || importsEditsController(spec)) {
          offenders.push(`${basename(file)} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
