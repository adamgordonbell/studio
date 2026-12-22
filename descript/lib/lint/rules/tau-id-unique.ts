/**
 * Rule: tau-id-unique (assertion; pure structure, no audio)
 *
 * INVARIANT: a tau id appears exactly ONCE across the document's timelines, of
 * every kind (compositions, transcripts, sequence scenes, pinned layers, restorable scenes). Every edit that targets a tau
 * does so BY ID (replaceTau), so a duplicated id makes the edit land on
 * whichever copy is found first — silently splicing content into the wrong
 * place.
 *
 * That is exactly a real "final cut" corruption (2026-07-17): replaceTau's
 * deterministic piece-id minting re-minted the same ids when the same clip
 * region was split twice, leaving duplicate ids on one lane. Thirteen edits
 * later a 0.12s silence-range resolved to the wrong copy and inserted 232s of
 * duplicated material into that track — audible as wholesale crosstalk drift
 * (caught then by track-sync). This rule catches the corruption at its BIRTH,
 * while it is still one silent latent defect instead of four minutes of drift.
 *
 * ERROR severity, assertion class: a duplicate id is a deterministic defect.
 * Never auto-fixed — re-minting ids is a repair with its own blast radius
 * (markers/anchors reference tau ids); run cli/fix-dup-tau-ids.ts deliberately.
 */

import { defineRule, type Issue } from "../types.js";
import { ALL_SCENES, documentScenes, sceneLabel } from "../../doc-scenes.js";

export interface TauIdUniquePayload {
  tauId: string;
  first: string;
  second: string;
}

export const tauIdUniqueRule = defineRule({
  name: "tau-id-unique",
  description:
    "A tau id must appear exactly once across all timelines. Edits target taus by id, so a duplicate makes replaceTau land on the wrong copy (seen once as a 232s lane-shift). ERROR; repair with cli/fix-dup-tau-ids.ts.",
  class: "assertion",
  autoFix: false, // re-minting ids is a deliberate repair (anchors reference ids) — cli/fix-dup-tau-ids.ts

  check({ doc }) {
    const issues: Issue<"tau-id-unique">[] = [];
    // first sighting of each id → its container label; report every RE-sighting
    const seen = new Map<string, string>();
    for (const entry of documentScenes(doc, ALL_SCENES)) {
      const { taus } = entry;
      const label = sceneLabel(entry);
      for (let i = 0; i < taus.length; i++) {
        const id = taus[i].id;
        if (!id) continue;
        const firstAt = seen.get(id);
        if (firstAt === undefined) {
          seen.set(id, `${label}[${i}]`);
          continue;
        }
        issues.push({
          rule: "tau-id-unique",
          severity: "error",
          message: `tau id ${id.slice(0, 8)} duplicated: ${firstAt} and ${label}[${i}] — edits targeting it land on the wrong copy; repair with fix-dup-tau-ids before editing near either`,
          location: `${label}[${i}]`,
          fixable: false,
          data: { tauId: id, first: firstAt, second: `${label}[${i}]` },
        });
      }
    }
    return issues;
  },
});
