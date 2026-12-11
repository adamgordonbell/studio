// What each slide is built from, as the bundler knows it: written into the build as studio-deps.json, where
// Studio reads it to decide which slides an edit can have changed (studio src/deck/hash.ts). This is the real
// import graph, so it covers what reading the slide's text can't: components imported in script, images and
// styles a component imports, layouts.
import { defineConfig } from "vite";

/** Slidev's module id for slide n: <file>__slidev_<n>.md */
const SLIDE = /__slidev_(\d+)\.md$/;
/** Not a slide's own: packages, Slidev's hubs (the slide list, the nav, config) and other virtual modules. */
const shared = (id: string) => id.includes("/node_modules/") || id.startsWith("/@") || id.startsWith("\0");
const file = (id: string) => id.replace(/[?#].*$/, "");

export default defineConfig({
  // The build's CSS is left as written. Vite 8 minifies with Lightning CSS, which drops a `translate` property
  // from a rule that also sets `transform`: a card stack's cards (centred with translate, moved with transform)
  // sat half off the slide. Nothing downloads these files, so their size doesn't matter.
  build: { cssMinify: false },
  plugins: [
    {
      name: "studio-deps",
      apply: "build",
      generateBundle() {
        const slides: Record<string, string[]> = {};
        // every file of the deck's own in the bundle: a component is only bundled when something uses it
        const modules = [...new Set([...this.getModuleIds()].filter((id) => !shared(id)).map(file))]
          .filter((f) => !SLIDE.test(f) && f.startsWith("/"))
          .sort();
        const walk = (id: string, seen: Set<string>) => {
          if (seen.has(id) || shared(id)) return seen;
          seen.add(id);
          const info = this.getModuleInfo(id);
          for (const dep of [...(info?.importedIds ?? []), ...(info?.dynamicallyImportedIds ?? [])]) walk(dep, seen);
          return seen;
        };
        for (const id of this.getModuleIds()) {
          const m = SLIDE.exec(id);
          if (!m) continue;
          const deps = new Set([...walk(id, new Set())].map(file).filter((f) => !SLIDE.test(f) && f.startsWith("/")));
          slides[m[1]] = [...deps].sort();
        }
        this.emitFile({
          type: "asset",
          fileName: "studio-deps.json",
          source: JSON.stringify({ version: 1, slides, modules }, null, 1),
        });
      },
    },
  ],
});
