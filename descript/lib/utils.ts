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
