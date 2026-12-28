/** ids-file.ts — the row ids a flag names in a file. In: the file, and the flag for its error. Out: the ids, as written. */
import fs from "node:fs";

/** The ids a file names: a JSON list of ids, or of things with an `id` (`list … --mutes --json` gives those). */
export function idsIn(file: string, flag: string): string[] {
  const said = `${flag} ${file} is not a JSON list of ids, or of objects with an id`;
  let list: unknown;
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${said}: ${(e as Error).message}`);
  }
  if (!Array.isArray(list)) throw new Error(said);
  return list.map((x: unknown) => {
    const id = typeof x === "object" && x !== null && "id" in x ? x.id : x;
    if (typeof id !== "string" || !id) throw new Error(said);
    return id;
  });
}
