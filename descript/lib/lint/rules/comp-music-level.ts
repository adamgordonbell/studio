/**
 * Rule: comp-music-level (needs how loud the music is beside the voice, as both are heard)
 *
 * A bed that is too loud or too quiet, alone or under the talk; a piece much louder or quieter than the one before it,
 * where the volume line has no change; and voice and music that go over full scale together. The limits:
 * lib/fst/music-limits.ts. What is measured: lib/audio/music-levels.ts.
 *
 * It goes by what is in the composition, so it does not matter whether a score, a command or a drag set the level.
 *
 * Severity: warn. No fix: `descript music level`, or the bed's volume line in Music mode.
 */
import { atComp } from "../finding-time.js";
import { compositionSubject } from "../subject.js";
import { defineRule, type Issue } from "../types.js";
import type { CompT } from "../../clock-types.js";
import { levelFaults, levelKey, unmeasured, type LevelFault } from "../../fst/music-levels.js";
import { musicBeds } from "../../fst/music-view.js";

export type CompMusicLevelPayload = {
  category: LevelFault["kind"];
  compTime: CompT;
  compTimeEnd: CompT;
};

export const compMusicLevelRule = defineRule({
  name: "comp-music-level",
  description: "A music bed is too loud or too quiet beside the voice, jumps in level from one piece to the next, or clips together with the voice.",
  // no docReads: a layer worked out per composition is not in a relint's keys (lint/reuse.ts), and this costs nothing
  needs: ["project", "levels"],

  check(inp) {
    const issues: Issue<"comp-music-level">[] = [];
    for (const rc of inp.project.compositions) for (const bed of musicBeds(inp.project.doc, rc)) {
      const x = inp.levels.get(levelKey(rc.composition.id, bed));
      if (!x || unmeasured(x)) continue;
      for (const f of levelFaults(x)) issues.push({
        rule: "comp-music-level",
        severity: "warn",
        at: atComp(f.start, f.end),
        message: `music: ${f.says}`,
        subject: compositionSubject(rc.composition.id, bed.id),
        which: f.which,
        fixable: false,
        data: { category: f.kind, compTime: f.start, compTimeEnd: f.end },
      });
    }
    return issues;
  },
});
