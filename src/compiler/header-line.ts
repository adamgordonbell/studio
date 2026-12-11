// A script's header lines: VIDEO, KIT, OUTPUT and FRAME (msm.peggy HeaderLine). Everything that walks a script's
// lines to find its spoken words asks here, so a new header keyword is added in the grammar and in this file only.
// (descript/ is a separate package and keeps its own copy of the pattern in lib/pull-take.ts.)
const HEADER = /^(VIDEO|KIT|OUTPUT|FRAME)\s/;

/** Whether a script line (trimmed or not at the end, but with no leading space) is a header line. */
export const isHeaderLine = (line: string): boolean => HEADER.test(line);
