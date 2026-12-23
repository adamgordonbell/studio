/**
 * cli/exit.ts — what a command's exit code says of the edit it was asked for. The one table:
 *
 *   0  done       all of it, or there was nothing to do
 *   1  refused    nothing was written: the save gate, the server or the project said no (a dry run:
 *                 the save would be refused). For a command that reads: it found an error to report
 *   2  error      the command could not be read, or something failed
 *   3  partial    some of it was done and the rest was not, or nobody can say: what is printed says which
 *   4  gate       the return gate stopped it, nothing written (cli/return-gate.ts)
 */
import { Refused } from "../lib/refused.js";
import { receiptOnly } from "./flags.js";
import { keepingStdout } from "./say-receipt.js";

export const EXIT = { done: 0, refused: 1, error: 2, partial: 3, gate: 4 } as const;
export type Exit = (typeof EXIT)[keyof typeof EXIT];

/** The code for so many parts done and so many not. */
export const exitFor = ({ done, not }: { done: number; not: number }): Exit => (not === 0 ? EXIT.done : done > 0 ? EXIT.partial : EXIT.refused);

/** The code for what a command threw. */
export const exitOf = (e: unknown): Exit => (e instanceof Refused ? EXIT.refused : EXIT.error);

/** Run a command to its end: what it throws is printed, and says the code. */
export function runMain(main: () => Promise<unknown>): void {
  keepingStdout(main, receiptOnly).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(exitOf(e));
  });
}
