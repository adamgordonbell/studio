// AST types for Motion Script Markup
// Output of the Peggy parser, input to the resolver.

/** Source location from the parser */
export interface Location {
  start: { offset: number; line: number; column: number };
  end: { offset: number; line: number; column: number };
}

/** Parsed inline markup — replaces the regex extractWords() approach */
export type AudioSegment =
  | { type: "text"; value: string }
  | { type: "bold-marker" }
  | { type: "italic-marker" }
  | { type: "underline-marker" }
  | { type: "code-marker" }
  | { type: "rewrite"; spoken: string; shown: string }
  | { type: "explicit-index"; index: number };

/** Named video source declaration */
export interface VideoDeclaration {
  name: string | null; // null for unnamed (backward compat: `VIDEO host.mp4`)
  src: string;
  mask?: string; // path to mask video (.webm) or PIP bounds (.json)
  cuts?: string; // path to .cuts file (drop ranges)
  edits?: string; // path to .edits.msm file (keep ranges)
  query?: string; // deck only (src is a Slidev .md): query string for the deck URL
  pad?: string; // deck only: seconds from its word an implied click fires (src/deck/scene-defaults.ts)
  grade?: string; // `off`: play the recording ungraded even with a <video>.grade.json (src/tools/grade.ts)
}

/** Top-level AST */
export interface ScriptAST {
  videos: VideoDeclaration[];
  /** `OUTPUT 4k`: the rendered size (`4k`, `1080p`, `WxH`); absent = 1080p. The layout stays 1920-wide. */
  output?: string;
  /** `FRAME 9:16`: the frame's shape (`W:H`); absent = the first VIDEO's. The long edge stays the layout's. */
  frame?: string;
  /** `KIT <path>`: the Remotion kit that renders `graphic` cues (see src/graphic/). */
  kit?: string;
  blocks: Block[];
}

/** A block of items */
export interface Block {
  items: BlockItem[];
}

type BlockItem = ScriptRow | CueNode;

/** A phrase line with its attached cues */
export interface ScriptRow {
  type: "row";
  segments: AudioSegment[];
  cues: CueNode[];
}

/** A verb cue: > [N]: verb args, > [^]: verb args, or > verb args (implicit [^]) */
export interface CueNode {
  type: "cue";
  anchor: number | "^";
  verb: string;
  rawArgs: string;
  location: Location;
}
