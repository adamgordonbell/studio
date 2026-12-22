/**
 * Rule: tau-id-unique (assertion; pure structure, no audio)
 *
 * INVARIANT: a tau id appears exactly ONCE across the document's timelines
 * (compositions + sequence scenes + transcripts). Every edit that targets a tau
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
import type { CompView } from "../comp-view.js";
import type { DescriptDocument, Tau } from "../../types.js";

/** Every timeline that owns taus, labeled for the message. */
function timelines(doc: DescriptDocument, comps: readonly CompView[]): { label: string; taus: Tau[] }[] {
  const out: { label: string; taus: Tau[] }[] = [];
  for (const { name, taus } of comps) {
    out.push({ label: `composition "${name}"`, taus });
  }
  for (const scene of doc.sequenceScenes ?? []) {
    const ref = scene.timeline?.superTau?.taus?.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
    out.push({ label: `track scene ${(scene.id ?? ref ?? "?").slice(0, 8)}`, taus: scene.timeline?.superTau?.taus ?? [] });
  }
  for (const transcript of doc.transcripts ?? []) {
    out.push({ label: `transcript ${(transcript.transcriptVoiceoverRefId ?? "?").slice(0, 8)}`, taus: transcript.timeline?.superTau?.taus ?? [] });
  }
  return out;
}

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

  check({ doc, comps }) {
    const issues: Issue<"tau-id-unique">[] = [];
    // first sighting of each id → its container label; report every RE-sighting
    const seen = new Map<string, string>();
    for (const { label, taus } of timelines(doc, comps)) {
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
