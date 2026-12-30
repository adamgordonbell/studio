/** lint-comp-music.test.ts — the two rules about music: a bed that repeats itself, and a long stretch between two. How
 *  much is too much: music-variety.test.ts. */
import { beforeAll, describe, expect, it } from "vitest";
import type { NoteFrames } from "../lib/audio/note-frames.js";
import { musicBeds } from "../lib/fst/music-view.js";
import type { MusicSounds } from "../lib/fst/music-variety.js";
import { findingTier } from "../lib/fst/tier.js";
import { LintReuse, runLint } from "../lib/lint/index.js";
import { notRunText } from "../lib/lint/inputs.js";
import { compMusicGapRule } from "../lib/lint/rules/comp-music-gap.js";
import { compMusicRepeatsRule } from "../lib/lint/rules/comp-music-repeats.js";
import { must } from "../lib/maps.js";
import { sound } from "./music-tones.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

describe("under a composition", () => {
  const project = withMusic(readUiEdit()), beds = musicBeds(project.doc, must(project.compositions.find((c) => c.composition.name === MUSIC_COMP), "the composition"));
  const sounds = new Map<string, NoteFrames>();
  // at 120 bpm: a bar of the fixture is two of these
  beforeAll(async () => { for (const l of beds.flatMap((b) => b.layers)) if (!sounds.has(l.ref)) sounds.set(l.ref, await sound(l.file.includes("riff") ? "ABABABABABABABAB" : "CDEFGH")); });
  const lint = (music: MusicSounds | undefined, reuse?: LintReuse) => runLint(project.doc, [compMusicRepeatsRule], { music }, reuse ? { reuse } : {});

  it("is a check row, at the time it starts", () => {
    const issues = lint(sounds).issuesByRule.get("comp-music-repeats") ?? [], long = beds[1];
    expect(issues.length).toBeGreaterThan(0);
    for (const i of issues) expect([findingTier(i), i.at?.clock, i.message.startsWith("music: ")]).toEqual(["check", "comp", true]);
    expect(issues.some((i) => i.at?.t === long.start && i.message.includes("same bar"))).toBe(true);
    expect(new Set(issues.map((i) => JSON.stringify([i.subject, i.which]))).size, "each is told from the others").toBe(issues.length);
  });
  it("without the recordings the rule says it did not look; without music there is nothing to say", () => {
    const missing = must(lint(undefined).notRun.get("comp-music-repeats"), "what it lacked");
    expect(notRunText("comp-music-repeats", missing)).toBe(`not run: comp-music-repeats: no bars to compare for ${MUSIC_COMP} (its recording is not at hand)`);
    expect(runLint(readUiEdit(), [compMusicRepeatsRule]).notRun.size).toBe(0);
  });
  it("a relint keeps its findings until the recordings change", () => {
    const reuse = new LintReuse(), first = lint(sounds, reuse), again = lint(sounds, reuse);
    expect(again.issuesByRule).toEqual(first.issuesByRule);
    expect(again.reuse).toMatchObject({ rules: 1, rerunComps: 0 });
    expect(lint(new Map([...sounds].map(([k, s]) => [k, { ...s, key: `${s.key} again` }])), reuse).reuse?.rules).toBe(0);
  });
  it("more than 90 s without music between two beds is an info row", () => {
    const gaps = (doc: typeof project.doc) => runLint(doc, [compMusicGapRule]).issuesByRule.get("comp-music-gap") ?? [];
    expect(gaps(project.doc)).toEqual([]);
    const far = structuredClone(project.doc), comp = must(far.compositions.find((c) => c.name === MUSIC_COMP), "the composition"), last = beds[2];
    for (const p of comp.timeline.pins?.components ?? []) if ("sceneId" in p && last.layers.some((l) => l.id === p.sceneId)) (p as { offsetFromBaseTime?: number }).offsetFromBaseTime = 100;
    const [gap] = gaps(far);
    expect(gap.message).toMatch(/^\d+ s without music between two beds$/);
    expect(findingTier(gap)).toBe("info");
  });
});
