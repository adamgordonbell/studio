/**
 * say-receipt.ts — where a receipt goes. With `--json` it is one line on stdout and everything else the
 * command says is on stderr; without, its lines end the command's own.
 */
import { asJson, receiptLines, type Receipt } from "../lib/receipt.js";

/** With `--json`, keep stdout for the receipt. Gives back the way it was. */
export function keepStdout(): () => void {
  const { log } = console;
  if (asJson()) console.log = console.error;
  return () => void (console.log = log);
}

export function sayReceipt(r: Receipt): void {
  if (asJson()) process.stdout.write(`${JSON.stringify(r)}\n`);
  else for (const l of receiptLines(r)) console.log(l);
}
