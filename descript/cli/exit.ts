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
import type { ExitCode } from "../lib/command-table.js";
import { Refused } from "../lib/refused.js";
import { filledIn, receiptOnly } from "./flags.js";
import { keepingStdout } from "./say-receipt.js";

export const EXIT = { done: 0, refused: 1, error: 2, partial: 3, gate: 4 } as const satisfies Record<string, ExitCode>;
export type Exit = ExitCode;

/** Each code in a few words, for `descript help <command>`: of a command that only reads, then of one that writes. */
export const EXIT_MEANS: Record<Exit, { reads: string; writes: string }> = {
  0: { reads: "read, nothing wrong", writes: "done, or nothing to do" },
  1: { reads: "found something wrong", writes: "refused, nothing written (a dry run: a save would be)" },
  2: { reads: "the command or a file could not be read", writes: "the command could not be read, or something failed" },
  3: { reads: "not all could be checked", writes: "part done, part not: the output says which" },
  4: { reads: "stopped by the return gate", writes: "stopped by the return gate, nothing written" },
};

/** The code for so many parts done and so many not. */
export const exitFor = ({ done, not }: { done: number; not: number }): Exit => (not === 0 ? EXIT.done : done > 0 ? EXIT.partial : EXIT.refused);

/** The code for what a command threw. */
export const exitOf = (e: unknown): Exit => (e instanceof Refused ? EXIT.refused : EXIT.error);

/** Run a command to its end: what it throws is printed, and says the code. */
export function runMain(main: () => Promise<unknown>): void {
  keepingStdout(main, receiptOnly).catch((e: unknown) => {
    console.error(e instanceof Error ? filledIn(e.message) : e);
    process.exit(exitOf(e));
  });
}
