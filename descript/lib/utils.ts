/**
 * Shared utilities for Descript project tools.
 */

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
 * Format seconds as "M:SS" (the second it is in, not the nearest one); "-M:SS" below zero.
 */
export function formatTime(seconds: number): string {
  const t = Math.floor(Math.abs(seconds));
  return `${sign(seconds)}${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

/**
 * Format seconds as "H:MM:SS", hours always shown, for whole recordings (the second it is in, not the nearest one).
 */
export function formatTimeHours(seconds: number): string {
  const t = Math.floor(Math.abs(seconds));
  const two = (n: number) => String(n).padStart(2, "0");
  return `${sign(seconds)}${Math.floor(t / 3600)}:${two(Math.floor((t % 3600) / 60))}:${two(t % 60)}`;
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
