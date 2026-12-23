/** The pages build for a browser: nothing they import reaches a node module. The type checker and every
 *  node test pass when one does; the server then answers /app.js with an error and the page stays empty. */
import { expect, it } from "vitest";
import { buildClientBundle, ENTRIES, type BundleName } from "../scripts/build-client.js";

it.each(Object.keys(ENTRIES) as BundleName[])("%s", async (name) => {
  expect((await buildClientBundle(name)).js.length).toBeGreaterThan(1000);
});
