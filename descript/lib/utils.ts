/**
 * Shared utilities for Descript project tools.
 */

/**
 * Format seconds as "M:SS".
 */
export function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Format seconds as "M:SS.s" (rounded to a tenth).
 */
export function formatTimeTenths(seconds: number): string {
  const t = Math.round(seconds * 10) / 10;
  return `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
}

/**
 * Format seconds as "M:SS.ss". Nothing carries: 59.996 prints "0:60.00".
 */
export function formatTimeHundredths(s: number): string {
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
}

/**
 * Format seconds as "M:SS.sss", or "H:MM:SS.sss" from an hour up; "?" for a negative or
 * non-finite time. Nothing carries: 59.9996 prints "0:60.000".
 */
export function formatTimeMillis(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "?";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${s.toFixed(3).padStart(6, "0")}`;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}
