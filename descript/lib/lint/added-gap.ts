/**
 * lint/added-gap.ts — how a hole that is a pause we put in is shown. One place, to change when what becomes of
 * those pauses changes.
 *
 * `descript export-wav` puts room sound from the tape beside it under such a pause, so in that file it is no
 * hole. The editor plays it silent, and so does an export from the app. No imports: the browser takes it.
 */
export const ADDED_GAP = {
  tier: "info",
  says: "a pause that was put in: filled at export by `descript export-wav`, silent in an export from the app",
} as const;
