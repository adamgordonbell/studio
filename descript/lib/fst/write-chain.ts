/**
 * write-chain.ts — whose turn it is to change the served document. Every write of the FST server takes a
 * place in one line and works in its turn (cli/fst/write-pipeline.ts: apply, record the row, relint), and so
 * does replacing the document.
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
