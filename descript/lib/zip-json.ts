/** zip-json.ts — a JSON file inside a .debackup (a zip). */
import type JSZip from "jszip";

/** The JSON file `name` of a backup; says so when the backup has none. */
export async function jsonIn<T>(zip: JSZip, name: string): Promise<T> {
  const file = zip.file(name);
  if (!file) throw new Error(`no ${name} in the backup`);
  return JSON.parse(await file.async("string")) as T;
}
