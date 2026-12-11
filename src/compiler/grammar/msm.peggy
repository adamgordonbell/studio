// Motion Script Markup — PEG Grammar
// Strict on structure, loose on vocabulary.

{{
  // Helper: flatten nested arrays
  function flat(arr) {
    return arr.reduce((a, b) => a.concat(Array.isArray(b) ? flat(b) : b), []);
  }
}}

Script
  = _ header:HeaderLine+ blocks:Block+ _ {
      const videos = header.filter(h => !h.output && !h.kit && !h.frame);
      const out = header.find(h => h.output);
      const frame = header.find(h => h.frame);
      const kit = header.find(h => h.kit);
      const script = { videos, blocks };
      if (out) script.output = out.output;
      if (frame) script.frame = frame.frame;
      if (kit) script.kit = kit.kit;
      return script;
    }

HeaderLine
  = VideoDirective / OutputDirective / FrameDirective / KitDirective

// KIT <path to the kit> — the Remotion kit that renders `graphic` cues (word-timed graphics)
KitDirective
  = "KIT" WS+ path:FilePath NL _ {
      return { kit: path };
    }

// OUTPUT 4k | OUTPUT 1080p | OUTPUT 3840x2160 — the rendered size; the layout stays 1920-wide
OutputDirective
  = "OUTPUT" WS+ size:$([0-9a-zA-Z]+) NL _ {
      return { output: size };
    }

// FRAME 9:16 | FRAME 1:1 — the frame's shape, when it is not the first VIDEO's
FrameDirective
  = "FRAME" WS+ shape:$([0-9]+ ":" [0-9]+) NL _ {
      return { frame: shape };
    }

VideoDirective
  = "VIDEO" WS+ name:Identifier WS+ src:FilePath params:VideoParam* NL _ {
      const obj = { name, src };
      for (const p of params) obj[p.key] = p.value;
      return obj;
    }
  / "VIDEO" WS+ src:FilePath params:VideoParam* NL _ {
      const obj = { name: null, src };
      for (const p of params) obj[p.key] = p.value;
      return obj;
    }

VideoParam
  = WS+ key:ParamKey "=" value:FilePath { return { key, value }; }

ParamKey
  = $([a-zA-Z][a-zA-Z0-9\-]*)

FilePath
  = $([^ \t\r\n=]+)

Block
  = items:BlockItem+ {
      return { items: flat(items).filter(x => x !== null) };
    }

BlockItem
  = row:ScriptRow { return row; }
  / cue:Cue { return cue; }
  / Comment { return null; }
  / BlankLine { return null; }

// A script row: one or more audio lines, followed by optional cues
ScriptRow
  = segments:AudioLine+ tail:RowTail* BlankLines? {
      const allSegments = flat(segments);
      const cues = flat(tail).filter(x => x !== null);
      return { type: "row", segments: allSegments, cues };
    }

RowTail
  = cue:Cue { return cue; }
  / Comment { return null; }

// Audio line: NOT a visual prefix, NOT a comment, NOT blank
AudioLine
  = !VisualPrefix !CommentPrefix !BlankLine segments:Segment+ NL {
      return segments;
    }

// Inline markup segments
Segment
  = BoldMarker
  / UnderlineMarker
  / ItalicMarker
  / CodeMarker
  / ExplicitIndex
  / InlineRewrite
  / PlainText

BoldMarker
  = "**" { return { type: "bold-marker" }; }

CodeMarker
  = "`" { return { type: "code-marker" }; }

ExplicitIndex
  = "[" digits:$[0-9]+ "]" { return { type: "explicit-index", index: parseInt(digits, 10) }; }

UnderlineMarker
  = "__" { return { type: "underline-marker" }; }

ItalicMarker
  = "_" { return { type: "italic-marker" }; }

InlineRewrite
  = "[" spoken:$(!"|" !"]" !NL .)+ "|" shown:$(!"]" !NL .)* "]" {
      return { type: "rewrite", spoken, shown };
    }

PlainText
  = text:$((!("**") !("__") !("_") !("`") !("[") !NL .)+) {
      return { type: "text", value: text };
    }

// Unified cue: > [N]: verb args  or  > verb args (implicit [^] anchor)
Cue
  = VisualPrefix "[" anchor:AnchorRef "]:" WS* verb:Identifier WS* rawArgs:RestOfLine NL {
      return { type: "cue", anchor, verb, rawArgs: rawArgs.trim(), location: location() };
    }
  / VisualPrefix !AnchorPrefix !CommentSuffix verb:Identifier WS+ rawArgs:RestOfLine NL {
      return { type: "cue", anchor: "^", verb, rawArgs: rawArgs.trim(), location: location() };
    }
  / VisualPrefix !AnchorPrefix !CommentSuffix verb:Identifier NL {
      return { type: "cue", anchor: "^", verb, rawArgs: "", location: location() };
    }

AnchorRef
  = "^" { return "^"; }
  / Integer

// Comments
Comment
  = "//" RestOfLine NL { return null; }
  / VisualPrefix CommentSuffix RestOfLine NL { return null; }

CommentSuffix = "//" WS*

// Primitives
VisualPrefix = ">" WS*
AnchorPrefix = "[" ("^" / [0-9]+) "]:"
CommentPrefix = "//"

Identifier
  = $([a-zA-Z] [a-zA-Z0-9_-]*)

Integer
  = digits:$[0-9]+ { return parseInt(digits, 10); }

RestOfLine
  = $(!NL .)*

// Whitespace
WS = [ \t]
NL = "\n" / "\r\n" / "\r"
BlankLine = WS* NL
BlankLines = BlankLine+

// Optional whitespace (including newlines)
_ = (WS / NL)*
