/**
 * per-head.ts — something worked out from the open document that takes a while (its energy, its lint),
 * kept until the document changes.
 *
 * In: the head, and how to make the value from a document. Out: the value for a document asked about, never
 * for another one: a run started before an edit does not answer a question asked after it, and what it
 * made is not kept. Owns the value for the present head and the last run. Must not know what the value is.
 */
export interface Head<D, P> {
  /** the document: another object is another document */
  readonly doc: D;
  readonly project: P;
}

export class PerHead<D, P, T> {
  private kept: { doc: D; value: T } | null = null;
  private run: { doc: D; done: Promise<T> } | null = null;

  constructor(
    private readonly doc: () => D,
    private readonly project: () => P,
    private readonly make: (head: Head<D, P>) => Promise<T>,
  ) {}

  /** The value for the head, if there already. */
  get cached(): T | null {
    return this.kept?.doc === this.doc() ? this.kept.value : null;
  }

  /** The value for `head`. Asked twice about one document, it is one run; runs about different documents
   *  follow each other, so that two never decode the same audio at once. */
  of(head: Head<D, P>): Promise<T> {
    if (this.kept?.doc === head.doc) return Promise.resolve(this.kept.value);
    if (this.run?.doc === head.doc) return this.run.done;
    const before = this.run?.done;
    const done = (async () => {
      await before?.catch(() => {});
      const value = await this.make(head);
      this.put(head.doc, value);
      return value;
    })();
    const run = { doc: head.doc, done };
    this.run = run;
    void done.catch(() => {}).then(() => {
      if (this.run === run) this.run = null;
    });
    return done;
  }

  /** The value for the head there is when it is handed over: an edit meanwhile means working it out again. */
  async latest(): Promise<T> {
    for (;;) {
      const doc = this.doc();
      const value = this.kept?.doc === doc ? this.kept.value : await this.of({ doc, project: this.project() });
      if (this.doc() === doc) return value;
    }
  }

  /** Keep `value` for `doc`, unless the head has moved on from it. */
  put(doc: D, value: T): void {
    if (this.doc() === doc) this.kept = { doc, value };
  }

  /** Something else it was made from has changed. */
  drop(): void {
    this.kept = null;
  }

  /** Resolves when no run is under way. */
  async quiet(): Promise<void> {
    while (this.run) await this.run.done.catch(() => {});
  }
}
