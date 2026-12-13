// The project's look (docs/themes.md § Look): the colours of photo cards and masked type, from the brand's theme.
// The built-in default theme's look.yaml holds Studio's own values; a brand theme's look.yaml, then studio.yaml's
// `look:` block, are laid over it, key by key, nearest last (as fonts.yaml and studio.yaml's `fonts:` are). Compile
// stamps what differs from the compositor's defaults on each photo-card and type entry (`props.theme`), so a
// project on the default theme gets the composition it always did, and turns on the video-wide glow (`type: glow:`)
// on every type block that does not choose its own contrast.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { CARD_THEME, type CardTheme } from "./compositor/photo-card";
import { isGlow, TYPE_THEME, type TypeTheme } from "./compositor/type";
import { brandOf, isNewLayout, STUDIO_YAML } from "./project";
import { builtinDefault, findThemeDir } from "./theme-dirs";
import type { Composition } from "./types/composition";

/** The look: the photo cards' theme, masked type's, and the video-wide glow (navy | auto | #hex; off: none). */
export interface Look {
  card: CardTheme;
  type: TypeTheme & { glow: string };
}

/** A `look:` block as written: only what it sets. */
export interface LookDeclaration {
  card: Partial<CardTheme>;
  type: Partial<TypeTheme & { glow: string }>;
}

const GRADE_KEYS = ["exposure", "contrast", "saturation", "temperature", "tint"] as const;
const CARD_KEYS: Record<string, keyof CardTheme> = {
  color: "color",
  ramp: "ramp",
  shadow: "shadow",
  grade: "grade",
  vignette: "vignette",
};
const TYPE_KEYS: Record<string, keyof Look["type"]> = {
  color: "color",
  shadow: "shadow",
  "strong-shadow": "strongShadow",
  glow: "glow",
  "glow-color": "glowColor",
};

/** Read a `look:` block (the parsed YAML value). `where` names it in errors. */
export function parseLook(raw: unknown, where: string): LookDeclaration {
  const out: LookDeclaration = { card: {}, type: {} };
  if (raw == null) return out;
  const map = (v: unknown, what: string): Record<string, unknown> => {
    if (v == null) return {};
    if (typeof v !== "object" || Array.isArray(v)) throw new Error(`${where}: ${what} is a map`);
    return v as Record<string, unknown>;
  };
  const text = (v: unknown, what: string): string => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${where}: ${what} is a colour, like "#FFFFFF"`);
    return v.trim();
  };
  for (const [section, body] of Object.entries(map(raw, "look:"))) {
    if (section === "photo-card") {
      for (const [k, v] of Object.entries(map(body, "look.photo-card"))) {
        const key = CARD_KEYS[k];
        if (!key)
          throw new Error(`${where}: look.photo-card.${k} is not a look value (${Object.keys(CARD_KEYS).join(", ")})`);
        if (key === "grade") {
          const g: Record<string, number> = {};
          for (const [gk, gv] of Object.entries(map(v, "look.photo-card.grade"))) {
            if (!(GRADE_KEYS as readonly string[]).includes(gk) || typeof gv !== "number")
              throw new Error(`${where}: look.photo-card.grade takes numbers for ${GRADE_KEYS.join(", ")}`);
            g[gk] = gv;
          }
          out.card.grade = g as CardTheme["grade"];
        } else if (key === "vignette") {
          if (typeof v !== "number" || v < 0 || v > 1)
            throw new Error(`${where}: look.photo-card.vignette is a number from 0 to 1`);
          out.card.vignette = v;
        } else if (key === "ramp") out.card.ramp = v === false ? "off" : text(v, `look.photo-card.ramp`);
        else out.card[key] = text(v, `look.photo-card.${k}`);
      }
    } else if (section === "type") {
      for (const [k, v] of Object.entries(map(body, "look.type"))) {
        const key = TYPE_KEYS[k];
        if (!key)
          throw new Error(`${where}: look.type.${k} is not a look value (${Object.keys(TYPE_KEYS).join(", ")})`);
        if (key === "glow") {
          const g = v === false ? "off" : String(v).trim().toLowerCase();
          if (!isGlow(g))
            throw new Error(`${where}: look.type.glow takes off | navy | auto | #rrggbb, got "${String(v)}"`);
          out.type.glow = g;
        } else out.type[key] = text(v, `look.type.${k}`);
      }
    } else throw new Error(`${where}: look.${section} is not a look section (photo-card, type)`);
  }
  return out;
}

/** The `look:` block of a YAML file, or nothing when the file or the block is not there. */
function declarationIn(file: string): LookDeclaration | undefined {
  if (!existsSync(file)) return undefined;
  const doc = parseYaml(readFileSync(file, "utf-8")) as Record<string, unknown> | null;
  if (doc?.look === undefined) return undefined;
  return parseLook(doc.look, file);
}

/** Declarations laid over each other, nearest last; the grade key by key. */
export function mergeLook(decls: LookDeclaration[]): Look {
  const look: Look = { card: { ...CARD_THEME }, type: { ...TYPE_THEME, glow: "off" } };
  for (const d of decls) {
    look.card = { ...look.card, ...d.card, grade: { ...look.card.grade, ...d.card.grade } };
    look.type = { ...look.type, ...d.type };
  }
  return look;
}

/** The project's look: the built-in default theme's look.yaml, the brand theme's, then studio.yaml's `look:`. */
export function readLook(projectDir: string): Look {
  const builtin = path.join(builtinDefault().dir, "look.yaml");
  const decls = [declarationIn(builtin)];
  if (isNewLayout(projectDir)) {
    const theme = findThemeDir(brandOf(projectDir), projectDir);
    const own = theme && path.join(theme.dir, "look.yaml");
    if (own && path.resolve(own) !== path.resolve(builtin)) decls.push(declarationIn(own));
    decls.push(declarationIn(path.join(projectDir, STUDIO_YAML)));
  }
  return mergeLook(decls.filter((d): d is LookDeclaration => !!d));
}

/** What of a theme differs from the defaults (the grade key by key), or undefined when nothing does. */
function differs<T extends object>(theme: T, defaults: T): Partial<T> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(theme)) {
    const d = (defaults as Record<string, unknown>)[k];
    if (v && typeof v === "object") {
      const sub = differs(v as object, (d ?? {}) as object);
      if (sub) out[k] = sub;
    } else if (v !== d) out[k] = v;
  }
  return Object.keys(out).length ? (out as Partial<T>) : undefined;
}

/**
 * Stamp the look on the composition's photo-card and type entries: `props.theme`, what differs from the defaults;
 * and the video-wide glow as `props.glow` on each type block that sets none of glow=, contrast=, shadow= or stroke=
 * (a block's own choice wins), not style=front or look=condensed, which draw their own.
 */
export function applyLook(composition: Composition, look: Look): Composition {
  const card = differs(look.card, CARD_THEME);
  const { glow, ...typeTheme } = look.type;
  const type = differs(typeTheme, TYPE_THEME);
  if (!card && !type && glow === "off") return composition;
  return {
    ...composition,
    layers: composition.layers.map((layer) => ({
      ...layer,
      entries: layer.entries.map((e) => {
        if (e.component === "photo-card" && card) return { ...e, props: { ...e.props, theme: card } };
        if (e.component !== "type") return e;
        const p = e.props;
        const own =
          p.glow !== undefined || p.contrast !== undefined || p.shadow !== undefined || p.stroke !== undefined;
        const wantsGlow = glow !== "off" && !own && p.style !== "front" && p.look !== "condensed";
        if (!type && !wantsGlow) return e;
        return { ...e, props: { ...p, ...(type ? { theme: type } : {}), ...(wantsGlow ? { glow } : {}) } };
      }),
    })),
  };
}
