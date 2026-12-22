/**
 * write-chain.ts — whose turn it is to change the served document. Every write of the FST server
 * takes a place in one line and works in its turn (cli/fst-serve.ts: apply, record the row, relint);
 * replacing the document (/load, /reload, /test/reset) takes a place in the same line.
 */
export class WriteChain {
  private last: Promise<void> = Promise.resolve();

  /** The end of the line as it is now. Compare two reads to see whether a write joined between them. */
  get tail(): Promise<void> {
    return this.last;
  }

  /** Take the next place, at once. `ready` resolves when everything ahead is done; the holder calls
   *  `leave` when it is done itself, whatever happened. */
  enter(): { ready: Promise<void>; leave: () => void } {
    const ready = this.last;
    let leave!: () => void;
    this.last = new Promise<void>((r) => (leave = r));
    return { ready, leave };
  }
}

/** Run `swap` with every write ahead of it applied and saved, and every later one held until it is
 *  done. `saves` gives the line of saves as it is when asked: only a write adds to it, and none can
 *  while the swap has its place, so asking once is enough. Waiting for the two lines without taking a
 *  place let a write in behind the wait: it was applied to the document about to be dropped. */
export async function swapDocument<T>(chain: WriteChain, saves: () => Promise<unknown>, swap: () => Promise<T>): Promise<T> {
  const turn = chain.enter();
  try {
    await turn.ready;
    await saves().catch(() => {});
    return await swap();
  } finally {
    turn.leave();
  }
}
