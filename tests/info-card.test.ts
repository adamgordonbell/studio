/**
 * InfoCard renders under a mocked Remotion (frame rig as in transitions.test.ts): the icon/title/sub
 * card and the photo card both produce markup, the theme's colours land on the sub's marked spans,
 * and the card sits in the img slot's left, right or centre.
 */
import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_THEME } from "../src/themes";
import type { Theme } from "../src/types/timeline";
import { ThemeProvider } from "../src/renderer/ThemeContext";

vi.mock("remotion", async () => {
  const actual = await vi.importActual<typeof import("remotion")>("remotion");
  return {
    ...actual,
    Img: ({ src, style }: { src: string; style?: React.CSSProperties }) =>
      React.createElement("img", { "data-src": src, style }),
    staticFile: (s: string) => s,
    useCurrentFrame: () => 30,
    useVideoConfig: () => ({ fps: 30, width: 1920, height: 1080, durationInFrames: 300 }),
  };
});

// a theme with its own secondary and accent, so the marked spans can be told apart
const CARD_THEME: Theme = {
  ...DEFAULT_THEME,
  fg: "#e2e8f0",
  accent: "#60a5fa",
  secondary: "#fb923c",
  panelBg: "rgba(15, 23, 42, 0.94)",
};

async function render(props: Record<string, unknown>): Promise<string> {
  const { InfoCard } = await import("../src/renderer/components/InfoCard");
  const { componentRegistry } = await import("../src/renderer/componentRegistry");
  expect(componentRegistry["info-card"]).toBeDefined();
  return renderToStaticMarkup(
    React.createElement(
      ThemeProvider,
      { theme: CARD_THEME },
      React.createElement(InfoCard, { durationMs: 3000, ...props }),
    ),
  );
}

describe("InfoCard", () => {
  it("renders icon, title and sub with the theme's colours on the marked spans", async () => {
    const html = await render({
      icon: "📬",
      title: "Queues redeliver",
      sub: "*↻* no ack? _deliver_ it again",
      pos: "left",
    });
    expect(html).toContain("📬");
    expect(html).toContain("Queues redeliver");
    // *↻* → secondary (orange), _deliver_ → accent (blue), the rest muted fg
    expect(html).toMatch(/<span style="color:#fb923c;font-weight:600">↻<\/span>/);
    expect(html).toMatch(/<span style="color:#60a5fa;font-weight:600">deliver<\/span>/);
    expect(html).toContain("background:rgba(15, 23, 42, 0.94)");
    expect(html).toContain("font-family:Montserrat");
    // left slot: pushed to the slot's outer edge
    expect(html).toContain("left:5%");
    expect(html).toContain("justify-content:flex-start");
  });

  it("defaults to the right slot", async () => {
    const html = await render({ title: "Workers restart" });
    expect(html).toContain("right:5%");
    expect(html).toContain("justify-content:flex-end");
  });

  it("photo variant: cover image with the icon + title as a caption", async () => {
    const html = await render({ photo: "resources/trip/plane.jpg", icon: "✈️", title: "back to Toronto" });
    expect(html).toContain('data-src="resources/trip/plane.jpg"');
    expect(html).toContain("object-fit:cover");
    expect(html).toContain("✈️");
    expect(html).toContain("back to Toronto");
    expect(html).toContain("linear-gradient(transparent, rgba(10,14,24,0.9))");
  });

  it("a photo with no caption has no caption bar", async () => {
    const html = await render({ photo: "resources/trip/wiki.png" });
    expect(html).not.toContain("linear-gradient");
  });

  it("an icon that is a path is an image; a pill name is the pill icon", async () => {
    expect(await render({ icon: "resources/img/logo.png", title: "x" })).toContain('data-src="resources/img/logo.png"');
    expect(await render({ icon: "check", title: "x" })).toContain("<svg");
  });
});
