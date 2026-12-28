/**
 * lint/added-gap.ts — how a hole that is a pause we put in is shown. One place, to change when what becomes of
 * those pauses changes.
 *
 * `descript export-wav` puts room sound from the tape beside it under such a pause, so in that file it is no
 * hole, and the editor plays it the same way. An export from the app leaves it silent. No imports: the browser takes it.
 */
export const ADDED_GAP = {
  tier: "info",
  says: "a pause that was put in: `descript export-wav` and the editor put room sound under it, an export from the app leaves it silent",
} as const;
