// esbuild JS-API wrapper for the FST client bundle. Imported by cli/fst-serve.ts
// (build-at-boot + rebuild-per-request) and runnable directly via `npm run build:client`.
// esbuild strips types and bundles — it does NOT typecheck. Typechecking is the separate
// `npm run check:client` gate (the strict client/tsconfig.check.json, which now covers main.ts too).
import { build, type BuildOptions } from "esbuild";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// The client bundles. `app` is the FST editor; `chain` is the per-stage audio
// view (/chain/<episode>) — a second entry point rather than a second codebase,
// so both share client/util.ts, preview-player.ts and preview-schedule.ts.
export const ENTRIES = {
  app: { entry: ["client", "main.ts"], out: "app.js" },
  worker: { entry: ["client", "page-worker.ts"], out: "page-worker.js" },
  chain: { entry: ["client", "chain", "main.ts"], out: "chain.js" },
} as const;

export type BundleName = keyof typeof ENTRIES;

const OUTFILE = path.join(root, "client", "dist", "app.js");

const baseOptions: BuildOptions = {
  entryPoints: [path.join(root, "client", "main.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  outfile: OUTFILE,
  sourcemap: true,
  minify: false,
  logLevel: "silent", // surface errors through the thrown exception, not stderr
};

// Writes client/dist/app.js{,.map} to disk. Used at boot and by `npm run build:client`
// (and served directly on the --no-client-build path).
export async function buildClient(): Promise<void> {
  for (const name of Object.keys(ENTRIES) as BundleName[]) {
    await build(optionsFor(name));
  }
}

function optionsFor(name: BundleName): BuildOptions {
  const e = ENTRIES[name];
  return {
    ...baseOptions,
    entryPoints: [path.join(root, ...e.entry)],
    outfile: path.join(root, "client", "dist", e.out),
  };
}

// In-memory build: returns the js + map buffers without touching disk. The /app.js route
// serves these so a concurrent rebuild can never truncate the bytes a request is reading
// (esbuild's outfile write is non-atomic — two overlapping disk builds tear the file).
export async function buildClientBundle(
  name: BundleName = "app",
): Promise<{ js: Buffer; map: Buffer }> {
  const out = ENTRIES[name].out;
  const result = await build({ ...optionsFor(name), write: false });
  const files = result.outputFiles ?? [];
  const js = files.find((f) => f.path.endsWith(out));
  const map = files.find((f) => f.path.endsWith(out + ".map"));
  if (!js || !map) throw new Error(`buildClientBundle: esbuild produced no ${out}/${out}.map`);
  return { js: Buffer.from(js.contents), map: Buffer.from(map.contents) };
}

// Direct invocation: `tsx scripts/build-client.ts` (the build:client npm script).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildClient()
    .then(() => console.log("built client/dist/{app,chain}.js"))
    .catch((e: unknown) => {
      console.error(e);
      process.exit(1);
    });
}
