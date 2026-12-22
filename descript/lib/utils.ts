/**
 * Shared utilities for Descript project tools.
 */

import type { Clocked } from "./clock-types.js";

/**
 * Whole minutes and the rest in seconds, printed to `digits` decimals. Seconds that round up to
 * 60 carry into the minute, so 59.996 at two decimals is 1 and "0.00", never 0 and "60.00".
 * For a time or length of zero or more; the callers print the sign.
 */
export function minutesAndSeconds(seconds: number, digits: number): [minutes: number, seconds: string] {
  const m = Math.floor(seconds / 60);
  const s = (seconds % 60).toFixed(digits);
  return Number(s) >= 60 ? [m + 1, (0).toFixed(digits)] : [m, s];
}

const sign = (seconds: number): string => (seconds < 0 ? "-" : "");

/**
 * Read a typed time: seconds, m:ss(.s) or h:mm:ss(.s); what follows a colon is under 60. Seconds,
 * or null for anything else. For a field on a page, where a typo is not an exception.
 */
export function readTime(s: string): number | null {
  const m = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(s.trim());
  if (!m) return null;
  const [h, min, sec] = m.slice(1).map((x) => Number(x ?? 0));
  if ((m[1] && min >= 60) || (m[2] && sec >= 60)) return null;
  return (h * 60 + min) * 60 + sec;
}

/** `readTime` on the clock `as` claims for it (`parseTime(at, asSeq)`). Throws on anything that is not a time. */
export function parseTime(s: string): number;
export function parseTime<T extends Clocked>(s: string, as: (t: number) => T): T;
export function parseTime(s: string, as?: (t: number) => number): number {
  const t = readTime(s);
  if (t === null) throw new Error(`not a time: "${s}" (h:mm:ss.s, m:ss.s or seconds; under 60 after a colon)`);
  return as ? as(t) : t;
}

/** Read a typed stretch, two times with a dash between: "6:13.79-6:14.58" → [373.79, 374.58]. Throws unless it runs forward. */
export function parseSpan(s: string): [number, number];
export function parseSpan<T extends Clocked>(s: string, as: (t: number) => T): [T, T];
export function parseSpan(s: string, as: (t: number) => number = (t) => t): [number, number] {
  const parts = s.trim().split("-");
  if (parts.length !== 2) throw new Error(`span wants s0-s1 (h:mm:ss.s, m:ss.s or seconds), got "${s}"`);
  const a = as(parseTime(parts[0])), b = as(parseTime(parts[1]));
  if (!(b > a)) throw new Error(`span needs s1 > s0, got ${a}–${b}`);
  return [a, b];
}

/**
 * Format seconds as "M:SS" (the second it is in, not the nearest one); "-M:SS" below zero.
 */
export function formatTime(seconds: number): string {
  const t = Math.floor(Math.abs(seconds));
  return `${sign(seconds)}${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

/**
 * Format seconds as "M:SS.s" (rounded to a tenth); "-M:SS.s" below zero.
 */
export function formatTimeTenths(seconds: number): string {
  const [m, s] = minutesAndSeconds(Math.round(Math.abs(seconds) * 10) / 10, 1);
  return `${sign(seconds)}${m}:${s.padStart(4, "0")}`;
}

/**
 * Format seconds as "M:SS.ss" (rounded to a hundredth); "-M:SS.ss" below zero.
 */
export function formatTimeHundredths(seconds: number): string {
  const [m, s] = minutesAndSeconds(Math.abs(seconds), 2);
  return `${sign(seconds)}${m}:${s.padStart(5, "0")}`;
}

/**
 * Format seconds as "M:SS.sss" (rounded to a millisecond), or "H:MM:SS.sss" from an hour up;
 * "?" for a negative or non-finite time.
 */
export function formatTimeMillis(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "?";
  const [total, s] = minutesAndSeconds(seconds, 3);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${s.padStart(6, "0")}`;
  return `${m}:${s.padStart(6, "0")}`;
}
