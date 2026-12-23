/**
 * no-real-editor.ts — no test talks to the editor somebody has open (vitest setupFiles, every tier).
 *
 * That one is a real project on the default port, and a test's edit would be made in it. Every connection
 * a test process opens goes through `Socket.connect`: one to that port is cut off before it is made, and the
 * test that asked fails, whatever its code did with the error. A program a test starts is not seen here:
 * for those the port is set in the environment (vitest.config.ts), and the client refuses to fall back to
 * the default (cli/fst-client.ts `baseUrl`).
 */
import net from "node:net";
import { afterEach, expect } from "vitest";
import { DEFAULT_FST_PORT } from "../../lib/fst/port.js";

type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;
/** Kept on the prototype: files that share a worker share it, and each loads this module anew. */
const ASKED = Symbol.for("studio.askedRealEditor");
const proto = net.Socket.prototype as unknown as { connect: Connect; [ASKED]?: string[] };

/** The port a call of `connect` names: `(port)`, `({ port })`, or node's own `([{ port }, callback])`. */
function portOf([first]: unknown[]): number {
  const to: unknown = Array.isArray(first) ? first[0] : first;
  return Number(typeof to === "object" && to !== null ? (to as { port?: unknown }).port : to);
}

if (!proto[ASKED]) {
  const asked: string[] = (proto[ASKED] = []);
  const { connect } = proto;
  proto.connect = function (...args) {
    if (portOf(args) !== DEFAULT_FST_PORT) return connect.apply(this, args);
    const why = `a test connected to port ${DEFAULT_FST_PORT}, where somebody's own editor runs`;
    asked.push(why);
    setImmediate(() => this.destroy(new Error(why))); // `http` listens for it only after this returns
    return this;
  };
}

/** What was asked for since the last look. */
export const askedRealEditor = (): string[] => proto[ASKED]?.splice(0) ?? [];

afterEach(() => expect(askedRealEditor(), "set FST_URL to a server of the test's own (test/fst-stand-in.ts)").toEqual([]));
