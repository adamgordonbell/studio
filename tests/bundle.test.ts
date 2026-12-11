import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundleKey, rendererBundle } from "../src/render/bundle";
import { remotionRenderCommand } from "../src/render/remotion";

function checkout(): string {
  const root = mkdtempSync(path.join(tmpdir(), "bundle-key-"));
  mkdirSync(path.join(root, "src", "renderer"), { recursive: true });
  writeFileSync(path.join(root, "src", "renderer", "index.ts"), "export const a = 1;\n");
  writeFileSync(path.join(root, "package-lock.json"), "{}\n");
  return root;
}

describe("the renderer's cached bundle", () => {
  it("is keyed by the code, the packages and the Remotion config", () => {
    const root = checkout();
    const key = bundleKey(root);
    expect(bundleKey(root)).toBe(key);
    writeFileSync(path.join(root, "src", "renderer", "index.ts"), "export const a = 2;\n");
    const edited = bundleKey(root);
    expect(edited).not.toBe(key);
    writeFileSync(path.join(root, "src", "other.ts"), "");
    const added = bundleKey(root);
    expect(added).not.toBe(edited);
    writeFileSync(path.join(root, "package-lock.json"), '{"v":2}\n');
    const installed = bundleKey(root);
    expect(installed).not.toBe(added);
    writeFileSync(path.join(root, "remotion.config.ts"), "// box\n");
    expect(bundleKey(root)).not.toBe(installed);
  });

  it("is off with STUDIO_BUNDLE_CACHE=0", () => {
    expect(rendererBundle("/nowhere", checkout(), { STUDIO_BUNDLE_CACHE: "0" })).toBeNull();
  });

  it("is what the render command renders from, serving the project itself", () => {
    const o = { output: "out.mp4", propsPath: "c.json", publicDir: "/proj" };
    expect(remotionRenderCommand(o)).toContain('render src/renderer/index.ts Timeline "out.mp4"');
    expect(remotionRenderCommand(o)).toContain('--public-dir="/proj"');
    const built = remotionRenderCommand({ ...o, bundle: "/cache/bundles/k-p" });
    expect(built).toContain('render "/cache/bundles/k-p" Timeline "out.mp4"');
    expect(built).not.toContain("--public-dir");
  });
});
