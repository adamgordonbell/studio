import React from "react";

/**
 * A recording's grade (src/tools/grade.ts, `motion grade`): white balance and levels as one straight line per
 * colour channel, the `lightgrade` curve. On 8-bit values, out = (in × gain − black) × scale + 6, clipped to
 * 0..255: grey-world gains, then the 0.5th luma percentile to near-black and the 99.5th to near-white.
 */
export interface Grade {
  /** per-channel white-balance gains, r g b */
  gain: [number, number, number];
  /** the black point, in 8-bit levels after the gains */
  black: number;
  /** the stretch from black to white */
  scale: number;
}

/**
 * The curve as an SVG feComponentTransfer `linear` function per channel, on 0..1 values: slope = gain × scale,
 * intercept = (6 − black × scale) / 255. The filter clamps to 0..1 as lutrgb's clip does.
 */
export function gradeChannels(g: Grade): { slope: number; intercept: number }[] {
  return g.gain.map((gain) => ({ slope: gain * g.scale, intercept: (6 - g.black * g.scale) / 255 }));
}

/** One id per distinct grade, so every video with the same grade shares one filter. */
export function gradeFilterId(g: Grade): string {
  return `grade-${[...g.gain, g.black, g.scale].map((n) => n.toFixed(4).replace(/[-.]/g, (c) => (c === "-" ? "m" : "p"))).join("_")}`;
}

/** The CSS filter that applies a grade to an element, or undefined for none. */
export function gradeFilter(g: Grade | undefined): string | undefined {
  return g ? `url(#${gradeFilterId(g)})` : undefined;
}

/** Every distinct grade the composition's entries carry (props.grade). */
export function gradesIn(propsList: Record<string, unknown>[]): Grade[] {
  const out = new Map<string, Grade>();
  for (const p of propsList) {
    const g = p.grade as Grade | undefined;
    if (g) out.set(gradeFilterId(g), g);
  }
  return [...out.values()];
}

/**
 * The filters, once each, at the composition's root. sRGB: lutrgb works on the gamma-encoded values, and an SVG
 * filter would otherwise convert to linear light first.
 */
export const GradeDefs: React.FC<{ grades: Grade[] }> = ({ grades }) =>
  grades.length ? (
    <svg width={0} height={0} style={{ position: "absolute" }} aria-hidden>
      {grades.map((g) => {
        const [r, gr, b] = gradeChannels(g);
        return (
          <filter key={gradeFilterId(g)} id={gradeFilterId(g)} colorInterpolationFilters="sRGB">
            <feComponentTransfer>
              <feFuncR type="linear" slope={r.slope} intercept={r.intercept} />
              <feFuncG type="linear" slope={gr.slope} intercept={gr.intercept} />
              <feFuncB type="linear" slope={b.slope} intercept={b.intercept} />
            </feComponentTransfer>
          </filter>
        );
      })}
    </svg>
  ) : null;
