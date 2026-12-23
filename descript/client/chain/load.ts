/**
 * client/chain/load.ts — what the chain page asks of the server, or why it did not get it.
 *
 * A chain route says what is wrong in a JSON body `{error, detail}` with status 200 (lib/chain/serve.ts
 * `fail`), so neither the status nor a parsed body says it went well. Every failure comes back as an Error
 * whose message can be shown.
 */
const NO_ANSWER = "no answer from the server";

async function ask(url: string): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(url);
  } catch {
    throw new Error(NO_ANSWER);
  }
  if (!r.ok) throw new Error(`the server answered ${r.status}`);
  return r;
}
const isJson = (r: Response): boolean => (r.headers.get("content-type") ?? "").includes("json");

async function jsonOf(r: Response): Promise<object> {
  const body = (await r.json().catch(() => null)) as (object & { error?: string; detail?: string }) | null;
  if (!body) throw new Error("the server's answer cannot be read");
  if (body.error !== undefined) throw new Error(body.detail || body.error);
  return body;
}

export const loadJson = async <T extends object>(url: string): Promise<T> => (await jsonOf(await ask(url))) as T;

export async function loadSound(url: string): Promise<ArrayBuffer> {
  const r = await ask(url);
  if (isJson(r)) {
    await jsonOf(r);
    throw new Error("the server sent no audio");
  }
  return r.arrayBuffer();
}
