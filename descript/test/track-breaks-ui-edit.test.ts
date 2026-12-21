/**
 * track-breaks-ui-edit.test.ts — the track-speaker-change-break fix on a project cleaned before the replace fix
 * (ui-edit): nothing puts a stripped break back, and the strip's undo is exact.
 * The cases and what each proves: track-breaks-cases.ts.
 */
import { vi } from "vitest";
import { uiEdit } from "./exact-fixtures.js";
import { trackBreakSuite, laterSilenceSuite, type Energy } from "./track-breaks-cases.js";

// the level remove-continuers reads: set by the case, read by the mock
const energy = vi.hoisted((): Energy => ({ map: new Map() }));
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => energy.map,
}));

const start = trackBreakSuite("a project cleaned before the replace fix", async () => uiEdit(), energy);
laterSilenceSuite(start);
