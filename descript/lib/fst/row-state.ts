/**
 * row-state.ts — moving a finding between the states a row can be in (routes.ts `RowState`), and a History
 * entry's finding as a row. Pure; the browser client imports it.
 */
import { spanAs } from "../lint/finding-span.js";
import { asRef } from "../clock-types.js";
import type { FindingRow, HistoryRow, RowState } from "./routes.js";

/** Dismiss an open row, or bring it back. `at` = when it was dismissed. */
export function setIgnored(row: FindingRow, on: boolean, at?: string): void {
  if (row.resolved) return; // an edit cleared it: there is nothing to dismiss
  const state: RowState = on ? { ignored: true, ...(at ? { ignoredAt: at } : {}) } : { ignored: false };
  delete row.ignoredAt;
  Object.assign(row, state);
}

/** The finding a dismissal in History is about, as the row it was dismissed from. */
export function rowOfDismissal(e: Extract<HistoryRow, { kind: "ignore" }>): FindingRow {
  return {
    rule: e.rule,
    speaker: e.speaker,
    message: e.message,
    ...spanAs(e.rule, e.s0, e.s1),
    ...(e.run ? { runStart: asRef(e.run[0]), runEnd: asRef(e.run[1]) } : {}),
    ...(e.raw ? { raw: e.raw } : {}),
    ignored: true,
    ...(e.at ? { ignoredAt: e.at } : {}),
  };
}
