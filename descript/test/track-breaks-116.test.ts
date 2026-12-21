/**
 * track-breaks-116.test.ts — the track-speaker-change-break fix on a cleaned episode with clip-final breaks
 * (116/116.debackup): nothing puts a stripped break back, and the strip's undo is exact.
 * The cases and what each proves: track-breaks-cases.ts.
 */
import { vi } from "vitest";
import { backup } from "./exact-fixtures.js";
import { trackBreakSuite, type Energy } from "./track-breaks-cases.js";

// the level remove-continuers reads: set by the case, read by the mock
const energy = vi.hoisted((): Energy => ({ map: new Map() }));
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => energy.map,
}));

trackBreakSuite("a cleaned episode with clip-final breaks", () => backup("116/116.debackup"), energy);
