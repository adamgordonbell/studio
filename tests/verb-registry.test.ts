import { describe, it, expect } from "vitest";
import { DECK_PAD_MS, VERB_REGISTRY, applyVerbAlias, num } from "../src/verb-registry";
import type { AnchorRef } from "../src/types/timeline";

const anchor: AnchorRef = { phraseIdx: 0, wordIdx: 0 };

describe("VERB_REGISTRY", () => {
  it("caption-style takes plate=dark|light and refuses anything else", () => {
    expect(VERB_REGISTRY.captionStyle.toAction(anchor, { _target: "tiktok", plate: "dark" })).toMatchObject({
      style: "tiktok",
      plate: "dark",
    });
    expect(VERB_REGISTRY.captionStyle.toAction(anchor, { _target: "clean" })).not.toHaveProperty("plate");
    expect(() => VERB_REGISTRY.captionStyle.toAction(anchor, { _target: "clean", plate: "grey" })).toThrow(/plate=/);
  });
  it("has toAction and a timing declaration for every registered verb", () => {
    for (const [verb, def] of Object.entries(VERB_REGISTRY)) {
      expect(typeof def.toAction).toBe("function");
      expect(["none", "pad", "pad+dur"]).toContain(def.timing);
      const args =
        verb === "info-card"
          ? { title: "t" }
          : verb === "mark"
            ? { _target: "box", rect: "0,0,1,1" }
            : verb === "title-style"
              ? { _target: "Chapter 1", style: "chapter" }
              : {
                  _target:
                    verb === "camera"
                      ? "push"
                      : verb === "chart"
                        ? "bar A=1 / B=2"
                        : verb === "stat"
                          ? "3x"
                          : verb === "slide"
                            ? "7"
                            : verb === "click"
                              ? "1"
                              : verb === "step"
                                ? "approve"
                                : verb === "switch"
                                  ? "fade"
                                  : verb === "sync"
                                    ? "1.5"
                                    : verb === "focus"
                                      ? "50% 50%"
                                      : verb === "photo-card"
                                        ? "test.png A / B"
                                        : "test.png",
                };
      const action = def.toAction(anchor, args);
      expect(action.verb).toBe(verb);
      expect(action.anchor).toBe(anchor);
    }
  });

  it("no toAction reads pad= or dur= itself: timing is the compiler's (resolve.ts stampTiming)", () => {
    for (const [verb, def] of Object.entries(VERB_REGISTRY)) {
      const args =
        verb === "info-card"
          ? { title: "t" }
          : verb === "mark"
            ? { _target: "box", rect: "0,0,1,1" }
            : verb === "title-style"
              ? { _target: "Chapter 1", style: "chapter" }
              : {
                  _target:
                    verb === "camera"
                      ? "push"
                      : verb === "chart"
                        ? "bar A=1 / B=2"
                        : verb === "stat"
                          ? "3x"
                          : verb === "slide"
                            ? "7"
                            : verb === "click"
                              ? "1"
                              : verb === "step"
                                ? "approve"
                                : verb === "switch"
                                  ? "fade"
                                  : verb === "sync"
                                    ? "1.5"
                                    : verb === "focus"
                                      ? "50% 50%"
                                      : verb === "photo-card"
                                        ? "x.png A / B"
                                        : verb === "screenshot"
                                          ? "x.png"
                                          : "x",
                };
      const action = def.toAction(anchor, { ...args, pad: "-0.2", dur: "2" }) as unknown as Record<string, unknown>;
      expect(action.padStart, verb).toBeUndefined();
      expect(action.padEnd, verb).toBeUndefined();
      expect(action.dur, verb).toBeUndefined();
    }
  });

  it("deck verbs declare the early default pad the compiler applies", () => {
    expect(VERB_REGISTRY.slide.defaultPadMs).toBe(DECK_PAD_MS);
    expect(VERB_REGISTRY.click.defaultPadMs).toBe(DECK_PAD_MS);
    const withDefault = Object.entries(VERB_REGISTRY).filter(([, d]) => d.defaultPadMs !== undefined);
    expect(withDefault.map(([v]) => v).sort()).toEqual(["beat", "click", "slide", "step"]);
  });

  it("slide parses N and N:K and takes deck", () => {
    expect(VERB_REGISTRY.slide.toAction(anchor, { _target: "7" })).toEqual({
      anchor,
      verb: "slide",
      slide: 7,
      click: 0,
    });
    expect(VERB_REGISTRY.slide.toAction(anchor, { _target: "7:2", deck: "b" })).toMatchObject({
      slide: 7,
      click: 2,
      deck: "b",
    });
    expect(() => VERB_REGISTRY.slide.toAction(anchor, { _target: "7:x y" })).toThrow(/N, N:K, name/);
    expect(() => VERB_REGISTRY.slide.toAction(anchor, { _target: "" })).toThrow(/N, N:K, name/);
  });

  it("slide and step take names (a slide's name: and steps: frontmatter)", () => {
    expect(VERB_REGISTRY.slide.toAction(anchor, { _target: "release:approve" })).toMatchObject({
      slideName: "release",
      stepName: "approve",
    });
    expect(VERB_REGISTRY.slide.toAction(anchor, { _target: "release" })).toMatchObject({
      slideName: "release",
      click: 0,
    });
    expect(VERB_REGISTRY.slide.toAction(anchor, { _target: "release:3" })).toMatchObject({
      slideName: "release",
      click: 3,
    });
    expect(VERB_REGISTRY.step.toAction(anchor, { _target: "approve" })).toMatchObject({
      verb: "step",
      stepName: "approve",
    });
    expect(() => VERB_REGISTRY.step.toAction(anchor, {})).toThrow(/step name/);
  });

  it("click defaults to one click and rejects a non-positive count", () => {
    expect(VERB_REGISTRY.click.toAction(anchor, {})).toMatchObject({ verb: "click", count: 1 });
    expect(VERB_REGISTRY.click.toAction(anchor, { _target: "2" })).toMatchObject({ count: 2 });
    expect(() => VERB_REGISTRY.click.toAction(anchor, { _target: "0" })).toThrow(/positive/);
  });

  it("info-card takes its fields by key, defaults nothing, and refuses the unknown", () => {
    const def = VERB_REGISTRY["info-card"];
    expect(def.timing).toBe("pad+dur");
    expect(def.defaultDurationMs).toBe(3000);
    expect(def.layer).toBe(VERB_REGISTRY.img.layer);
    expect(
      def.toAction(anchor, { icon: "📬", title: "Queues redeliver", sub: "*↻* no ack? deliver it again", pos: "left" }),
    ).toEqual({
      anchor,
      verb: "info-card",
      icon: "📬",
      title: "Queues redeliver",
      sub: "*↻* no ack? deliver it again",
      pos: "left",
    });
    expect(
      def.toAction(anchor, { photo: "./resources/trip/plane.jpg", icon: "✈️", title: "back", anim: "slide-down" }),
    ).toEqual({
      anchor,
      verb: "info-card",
      icon: "✈️",
      title: "back",
      photo: "resources/trip/plane.jpg",
      anim: "slide-down",
    });
    expect(() => def.toAction(anchor, { _target: "Queues", title: "x" })).toThrow(/positional/);
    expect(() => def.toAction(anchor, { title: "x", pos: "top" })).toThrow(/pos "top"/);
    expect(() => def.toAction(anchor, { title: "x", anim: "zoom" })).toThrow(/anim "zoom"/);
    expect(() => def.toAction(anchor, { title: "x", size: "big" })).toThrow(/size=big/);
    expect(() => def.toAction(anchor, {})).toThrow(/needs title=/);
  });

  it("shot toAction passes src and pos", () => {
    const action = VERB_REGISTRY.shot.toAction(anchor, { _target: "clip.mp4", pos: "full" });
    expect(action).toEqual({ anchor, verb: "shot", src: "clip.mp4", pos: "full" });
  });

  it("list toAction strips leading emoji from text", () => {
    const action = VERB_REGISTRY.list.toAction(anchor, { _target: "✅ First item" });
    expect(action).toMatchObject({ verb: "list", text: "First item" });
  });

  it("list toAction preserves text without emoji", () => {
    const action = VERB_REGISTRY.list.toAction(anchor, { _target: "No emoji here" });
    expect(action).toMatchObject({ verb: "list", text: "No emoji here" });
  });

  it("numeric fields are coerced per verb from the string args", () => {
    expect(VERB_REGISTRY.img.toAction(anchor, { _target: "pic.png", zoom: "1.5" })).toMatchObject({ zoom: 1.5 });
    expect(VERB_REGISTRY.camera.toAction(anchor, { _target: "static", zoom: "1.25", origin: "59% 53%" })).toEqual({
      anchor,
      verb: "camera",
      preset: "static",
      zoom: 1.25,
      origin: "59% 53%",
    });
    expect(VERB_REGISTRY.camera.toAction(anchor, { _target: "slowZoom", amount: "0.10" })).toMatchObject({
      amount: 0.1,
    });
    expect(VERB_REGISTRY.camera.toAction(anchor, { _target: "slowZoom", breathe: "off", period: "20" })).toMatchObject({
      breathe: false,
      period: 20,
    });
    expect(() => VERB_REGISTRY.camera.toAction(anchor, { _target: "slowZoom", breathe: "no" })).toThrow(
      'camera breathe= needs on or off, got "no"',
    );
    expect(VERB_REGISTRY.jump.toAction(anchor, { amount: "0.25" })).toMatchObject({ amount: 0.25 });
    expect(VERB_REGISTRY.sfx.toAction(anchor, { _target: "ding.mp3", vol: "0.5" })).toMatchObject({ vol: 0.5 });
    expect(VERB_REGISTRY.speedometer.toAction(anchor, { value: "50" })).toMatchObject({ value: 50 });
    expect(VERB_REGISTRY.confetti.toAction(anchor, { intensity: "2" })).toMatchObject({ intensity: 2 });
    expect(VERB_REGISTRY["title-card"].toAction(anchor, { _target: "T", fade: "3000", rings: "off" })).toEqual({
      anchor,
      verb: "title-card",
      text: "T",
      rings: false,
      fadeMs: 3000,
    });
  });

  it("a numeric field that isn't a plain number is an error, not a guess", () => {
    expect(() => VERB_REGISTRY.img.toAction(anchor, { _target: "pic.png", zoom: "1.5x" })).toThrow(
      /img zoom= needs a number, got "1.5x"/,
    );
    expect(() => VERB_REGISTRY.speedometer.toAction(anchor, { value: "50%" })).toThrow(/speedometer value=/);
    expect(() => VERB_REGISTRY.camera.toAction(anchor, { _target: "static", zoom: "" })).toThrow(/camera zoom=/);
  });

  it("toAction defaults src to empty string when _target missing", () => {
    const action = VERB_REGISTRY.shot.toAction(anchor, {});
    expect(action).toMatchObject({ verb: "shot", src: "" });
  });
});

describe("num", () => {
  it("returns undefined for an absent key and a number otherwise", () => {
    expect(num({}, "zoom", "img")).toBeUndefined();
    expect(num({ zoom: "1.25" }, "zoom", "img")).toBe(1.25);
    expect(num({ pad: "-0.2" }, "pad", "img")).toBe(-0.2);
  });

  it("names the verb and key in the error", () => {
    expect(() => num({ zoom: "big" }, "zoom", "img")).toThrow(/img zoom= needs a number, got "big"/);
  });
});

describe("applyVerbAlias", () => {
  it("returns null for unknown verb", () => {
    expect(applyVerbAlias("nonexistent", {})).toBeNull();
  });

  it("resolves fullscreen + mp4 to shot with pos=full", () => {
    const result = applyVerbAlias("fullscreen", { _target: "clip.mp4" });
    expect(result).toMatchObject({ verb: "shot", args: { pos: "full", _target: "clip.mp4" } });
  });

  it("resolves fullscreen + png to img with pos=full", () => {
    const result = applyVerbAlias("fullscreen", { _target: "pic.png" });
    expect(result).toMatchObject({ verb: "img", args: { pos: "full", _target: "pic.png" } });
  });

  it("preserves caller args over defaults", () => {
    const result = applyVerbAlias("fullscreen", { _target: "clip.mp4", pos: "left" });
    expect(result?.args.pos).toBe("left");
  });
});
