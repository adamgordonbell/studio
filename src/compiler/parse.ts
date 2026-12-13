// Parser wrapper: Peggy parse + validation + error formatting

import { parse as peggyParse, SyntaxError } from "./grammar/msm-parser.js";
import type { ScriptAST, ScriptRow } from "./ast";
import { strayCueText } from "../verb-registry";

export class ParseError extends Error {
  constructor(
    message: string,
    public line: number,
    public column: number,
  ) {
    super(message);
    this.name = "ParseError";
  }
}

/** Count anchors (marker pairs + rewrite segments) in a ScriptRow */
function countAnchors(row: ScriptRow): number {
  let count = 0;
  let boldCount = 0,
    italicCount = 0,
    underlineCount = 0;
  for (const seg of row.segments) {
    if (seg.type === "bold-marker") boldCount++;
    else if (seg.type === "italic-marker") italicCount++;
    else if (seg.type === "underline-marker") underlineCount++;
    else if (seg.type === "rewrite") count++;
  }
  count += Math.floor(boldCount / 2) + Math.floor(italicCount / 2) + Math.floor(underlineCount / 2);
  return count;
}

/** Validate that each marker type has even count (paired open/close) */
function validateMarkerPairing(ast: ScriptAST): void {
  for (const block of ast.blocks) {
    for (const item of block.items) {
      if (item.type !== "row") continue;
      const counts: Record<string, number> = { "bold-marker": 0, "italic-marker": 0, "underline-marker": 0 };
      for (const seg of item.segments) {
        if (seg.type in counts) counts[seg.type]++;
      }
      for (const [type, count] of Object.entries(counts)) {
        if (count % 2 !== 0) {
          const name = type.replace("-marker", "");
          throw new ParseError(`Unclosed ${name} marker: odd number of ${name} markers (${count}) in phrase`, 1, 1);
        }
      }
    }
  }
}

/** Collect explicit anchor indices from segments (from **word**[N] syntax) */
function collectExplicitIndices(row: ScriptRow): Set<number> {
  const indices = new Set<number>();
  for (const seg of row.segments) {
    if (seg.type === "explicit-index") {
      indices.add(seg.index);
    }
  }
  return indices;
}

/** Validate anchor references: cue [N] must not exceed anchor count or explicit indices */
function validateAnchors(ast: ScriptAST): void {
  for (const block of ast.blocks) {
    for (const item of block.items) {
      if (item.type !== "row") continue;
      const anchorCount = countAnchors(item);
      const explicitIndices = collectExplicitIndices(item);
      // Valid anchors: auto-numbered (1..anchorCount) plus any explicit indices
      const maxExplicit = explicitIndices.size > 0 ? Math.max(...explicitIndices) : 0;
      const maxValid = Math.max(anchorCount, maxExplicit);
      for (const cue of item.cues) {
        if (cue.anchor === "^") continue; // phrase-start anchor — always valid
        if (cue.anchor > maxValid) {
          const loc = cue.location;
          throw new ParseError(
            `Cue references anchor [${cue.anchor}] but phrase only has ${anchorCount} anchor(s)`,
            loc.start.line,
            loc.start.column,
          );
        }
        if (cue.anchor < 1) {
          const loc = cue.location;
          throw new ParseError(`Cue anchor [${cue.anchor}] must be >= 1`, loc.start.line, loc.start.column);
        }
      }
    }
  }
}

/** Refuse text after a cue's arguments: a cue line has no trailing comment (a note goes on its own `> //` line) */
function validateCueArgs(ast: ScriptAST): void {
  for (const block of ast.blocks) {
    for (const item of block.items) {
      for (const cue of item.type === "row" ? item.cues : [item]) {
        const stray = strayCueText(cue.verb, cue.rawArgs);
        if (stray === undefined) continue;
        const anchor = cue.anchor === "^" ? "" : `[${cue.anchor}]: `;
        throw new ParseError(
          `Stray text after the arguments of "> ${anchor}${cue.verb}": "${stray}". ` +
            `A cue line takes no notes; put a note on its own "> //" line, and quote an argument with spaces ("…")`,
          cue.location.start.line,
          cue.location.start.column,
        );
      }
    }
  }
}

/** Warn about formatting markers inside rewrites (they become literal text) */
function validateRewriteContent(ast: ScriptAST): void {
  for (const block of ast.blocks) {
    for (const item of block.items) {
      if (item.type !== "row") continue;
      for (const seg of item.segments) {
        if (seg.type !== "rewrite") continue;
        for (const field of [seg.spoken, seg.shown] as string[]) {
          if (field.includes("**") || field.includes("__") || field.includes("`")) {
            throw new ParseError(
              `Formatting markers inside [spoken|shown] rewrite become literal text — move them outside the brackets`,
              1,
              1,
            );
          }
        }
      }
    }
  }
}

/** Parse a Motion Script Markup string into an AST */
export function parse(input: string): ScriptAST {
  try {
    const ast = peggyParse(input);
    validateMarkerPairing(ast);
    validateRewriteContent(ast);
    validateAnchors(ast);
    validateCueArgs(ast);
    return ast;
  } catch (err) {
    if (err instanceof SyntaxError) {
      const pegErr = err;
      const loc = pegErr.location;
      throw new ParseError(pegErr.message, loc.start.line, loc.start.column);
    }
    throw err;
  }
}
