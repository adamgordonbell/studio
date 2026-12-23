/**
 * say-receipt.ts — where a receipt goes. With `--json` it is one line on stdout and everything else the
 * command says is on stderr; without, its lines end the command's own.
 */
import { receiptLines, type Receipt } from "../lib/receipt.js";
import { asJson } from "./flags.js";

/** Run `act` with stdout kept for the receipt wherever `only` says so, asked at each line. */
export async function keepingStdout<T>(act: () => Promise<T>, only: () => boolean = asJson): Promise<T> {
  const { log } = console;
  console.log = (...said: unknown[]) => (only() ? console.error : log)(...said);
  try {
    return await act();
  } finally {
    console.log = log;
  }
}

/** Times to the millisecond: the rest is how a sum was rounded. */
const toMs = (_: string, v: unknown): unknown => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v);

export function sayReceipt(r: Receipt): void {
  if (asJson()) process.stdout.write(`${JSON.stringify(r, toMs)}\n`);
  else for (const l of receiptLines(r)) console.log(l);
}
