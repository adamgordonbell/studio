// Lets a clip script anywhere import "studio-capture" (this folder's lib), however far from Studio it lives.
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(
  "data:text/javascript," +
    encodeURIComponent(`
      const target = ${JSON.stringify(pathToFileURL(new URL("./lib/index.ts", import.meta.url).pathname).href)};
      export async function resolve(spec, ctx, next) {
        if (spec === "studio-capture") return next(target, ctx);
        return next(spec, ctx);
      }
    `),
);
