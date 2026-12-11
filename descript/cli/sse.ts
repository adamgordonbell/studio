/**
 * sse.ts — pure Server-Sent-Events framing + fan-out helpers.
 *
 * Extracted so the wire format ("event: X\ndata: {json}\n\n") is unit-testable
 * without importing fst-serve.ts (which runs main() on import). fst-serve wraps
 * these with its module-level client Set.
 */

/** Minimal writable surface an SSE client needs — a `res.write(chunk)`. */
export interface SseWritable {
  write(chunk: string): boolean;
}

/** Frame one SSE event as its exact wire string. */
export function frameSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Write one event to a client. On throw (EPIPE / write-after-end from a closed
 *  tab), evict the client from `clients` so the next broadcast skips it. Returns
 *  whether the write succeeded. */
export function sseSend<T extends SseWritable>(clients: Set<T>, res: T, event: string, data: unknown): boolean {
  try {
    res.write(frameSse(event, data));
    return true;
  } catch {
    clients.delete(res);
    return false;
  }
}

/** Broadcast one event to every registered client, evicting any that throw. */
export function sseBroadcast<T extends SseWritable>(clients: Set<T>, event: string, data: unknown): void {
  for (const c of [...clients]) sseSend(clients, c, event, data);
}
