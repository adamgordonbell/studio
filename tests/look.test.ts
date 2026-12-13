import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { applyLook, mergeLook, parseLook, readLook } from "../src/look";
import { CARD_THEME, cardTheme } from "../src/compositor/photo-card";
import { CONTRAST, contrastFor, TYPE_THEME, glowOf, type TypeProps } from "../src/compositor/type";
import { builtinDefault } from "../src/theme-dirs";
import { VERB_REGISTRY } from "../src/verb-registry";
import type { AnchorRef } from "../src/types/timeline";
import type { Composition } from "../src/types/composition";

const anchor = { phrase: 0, index: 0 } as unknown as AnchorRef;

describe("the look (docs/themes.md § Look)", () => {
  it("the built-in default theme's look.yaml holds the compositor's defaults", () => {
    const file = path.join(builtinDefault().dir, "look.yaml");
    const look = mergeLook([parseLook((parseYaml(readFileSync(file, "utf-8")) as { look: unknown }).look, file)]);
    expect(look.card).toEqual(CARD_THEME);
    expect({ ...look.type, glow: undefined }).toEqual({ ...TYPE_THEME, glow: undefined });
    expect(look.type.glow).toBe("off");
  });

  it("reads a look: block, and refuses what is not a look value", () => {
    const d = parseLook(
      {
        "photo-card": { color: "#EEEEEE", ramp: "off", grade: { exposure: -0.3, tint: 4 }, vignette: 0.5 },
        type: { "strong-shadow": "rgba(0,0,0,0.9)", glow: "Auto", "glow-color": "#102030" },
      },
      "t",
    );
    expect(d.card).toEqual({ color: "#EEEEEE", ramp: "off", grade: { exposure: -0.3, tint: 4 }, vignette: 0.5 });
    expect(d.type).toEqual({ strongShadow: "rgba(0,0,0,0.9)", glow: "auto", glowColor: "#102030" });
    expect(parseLook({ type: { glow: false } }, "t").type.glow).toBe("off");
    expect(() => parseLook({ "photo-card": { colour: "#fff" } }, "t")).toThrow(/colour/);
    expect(() => parseLook({ "photo-card": { vignette: 2 } }, "t")).toThrow(/vignette/);
    expect(() => parseLook({ "photo-card": { grade: { gamma: 2 } } }, "t")).toThrow(/grade/);
    expect(() => parseLook({ type: { glow: "blue" } }, "t")).toThrow(/glow/);
    expect(() => parseLook({ caption: {} }, "t")).toThrow(/look.caption/);
  });

  it("lays declarations over each other, nearest last, the grade key by key", () => {
    const look = mergeLook([
      { card: { grade: { exposure: -0.2 } as never, color: "#111111" }, type: { glow: "navy" } },
      { card: { color: "#222222" }, type: {} },
    ]);
    expect(look.card.color).toBe("#222222");
    expect(look.card.grade).toEqual({ ...CARD_THEME.grade, exposure: -0.2 });
    expect(look.type.glow).toBe("navy");
  });

  it("reads the brand theme's look.yaml, then studio.yaml's look:", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "look-"));
    mkdirSync(path.join(dir, "theme"));
    writeFileSync(path.join(dir, "theme", "look.yaml"), 'look:\n  photo-card:\n    color: "#ABCDEF"\n    ramp: off\n');
    writeFileSync(
      path.join(dir, "studio.yaml"),
      'name: x\nbrand: acme\nlook:\n  photo-card:\n    ramp: "#999999"\n  type:\n    glow: auto\n',
    );
    const look = readLook(dir);
    expect(look.card.color).toBe("#ABCDEF");
    expect(look.card.ramp).toBe("#999999");
    expect(look.type.glow).toBe("auto");
  });

  it("stamps only what differs, and the video-wide glow on blocks that choose no contrast of their own", () => {
    const comp = {
      layers: [
        {
          entries: [
            { component: "photo-card", props: { lines: ["A"] } },
            { component: "type", props: { lines: [] } },
            { component: "type", props: { lines: [], glow: "#123456" } },
            { component: "type", props: { lines: [], contrast: "s1" } },
            { component: "type", props: { lines: [], style: "front" } },
            { component: "title", props: {} },
          ],
        },
      ],
    } as unknown as Composition;
    // the default look changes nothing
    expect(applyLook(comp, mergeLook([]))).toBe(comp);
    const look = mergeLook([{ card: { ramp: "#C8C8C8" }, type: { glow: "auto", color: "#FFFFFF" } }]);
    const [card, plain, own, s1, front, title] = applyLook(comp, look).layers[0].entries.map(
      (e) => e.props as Record<string, unknown>,
    );
    expect(card.theme).toEqual({ ramp: "#C8C8C8" });
    expect(plain).toMatchObject({ glow: "auto", theme: { color: "#FFFFFF" } });
    expect(own.glow).toBe("#123456");
    expect(s1.glow).toBeUndefined();
    expect(front.glow).toBeUndefined();
    expect(title.theme).toBeUndefined();
  });

  it("a card and a type block draw in the theme's colours; a block's glow=off wins over a video-wide glow", () => {
    expect(cardTheme({ theme: { ramp: "#AAAAAA", grade: { exposure: -0.2 } } } as never)).toMatchObject({
      ramp: "#AAAAAA",
      color: CARD_THEME.color,
      grade: { ...CARD_THEME.grade, exposure: -0.2 },
    });
    const theme = { ...TYPE_THEME, strongShadow: "rgba(9,9,9,0.9)", glowColor: "#010203" };
    expect(contrastFor(100, "s1strong", theme).shadow?.color).toBe("rgba(9,9,9,0.9)");
    expect(contrastFor(100, "s3", theme).shadow?.color).toBe("#010203");
    expect(contrastFor(100, "s3", theme, "rgba(1,1,1,0.5)").shadow?.color).toBe("rgba(1,1,1,0.5)");
    expect(glowOf({ glow: "off" } as TypeProps)).toBeUndefined();
    const a = VERB_REGISTRY.type.toAction(anchor, { _target: "A / B", glow: "off", contrast: "s1" }) as unknown as {
      glow?: string;
    };
    expect(a.glow).toBe("off");
  });

  it("the strong shadow is heavier than S1 and still soft: grown before its blur, not an outline", () => {
    const strong = contrastFor(200, "s1strong", TYPE_THEME).shadow!;
    const s1 = contrastFor(200, "s1", TYPE_THEME).shadow!;
    expect(strong.spread).toBeGreaterThan(0);
    expect(strong.sigma).toBeGreaterThan(strong.spread!);
    expect(strong.sigma).toBeGreaterThan(s1.sigma);
    expect(contrastFor(200, "s1strong", TYPE_THEME).stroke).toBeUndefined();
    expect(CONTRAST.veryBright).toBe(0.8);
  });
});
