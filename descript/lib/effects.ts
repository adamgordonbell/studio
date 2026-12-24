/**
 * Where effect objects live, and the one walk that finds all of them.
 *
 * A clip added or split takes copies of effects, and each copy needs an id of its own, so "did we
 * find every effect?" matters. (Older app builds refused every edit in a project over one shared
 * effect id: docs/descript-errors.md.) Effects are scattered:
 *
 *   compositions[].effects                                   comp-level chain
 *   compositions[].timeline.superTau.effects
 *   compositions[].timeline.superTau.taus[].audioSegment.effects   per-clip (volume …)
 *   compositions[].timeline.cards.components[].effects
 *   compositions[].timeline.cards.components[].videoFades.headTransitionEffect  ← NOT an array
 *   transcripts[]…      same three shapes
 *   sequenceScenes[]…   same, plus the compressor + limiter `apply-effects` writes
 *
 * The `*Fades` records are the trap: a bare effect object under a named key rather than an
 * `effects` array, so any walk keyed on the array name silently skips it. On a real episode a single
 * composition copy duplicated 1 audioSegment volume effect AND 25 card transition effects;
 * only the first was found at first pass.
 *
 * Every shared id in a stored document, an effect's included, is found and repaired by the app's own
 * table of ids instead (lib/duplicate-ids.ts).
 */


/** An effect object as it appears on disk. `id` is absent on some hand-built ones. */
export interface EffectLike {
  id?: string;
  type?: string;
  keyframes?: unknown[];
}

function isEffectLike(v: unknown): v is EffectLike {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.type === "string" && Array.isArray(o.keyframes);
}

/**
 * Visit every effect object in `node`, in document order, with a dotted path.
 *
 * Two positions, both required:
 *   - items of any `effects: [...]` array
 *   - effect-shaped values inside any `*Fades` record (videoFades, audioFades)
 */
export function eachEffect(
  node: unknown,
  path: string,
  visit: (effect: EffectLike, path: string) => void,
): void {
  if (!node || typeof node !== "object") return;
  // Only what can hold an effect is gone into: most of a document's values are a word's times and text.
  if (Array.isArray(node)) {
    node.forEach((v, i) => { if (v && typeof v === "object") eachEffect(v, `${path}[${i}]`, visit); });
    return;
  }
  for (const k of Object.keys(node)) {
    const v = (node as Record<string, unknown>)[k];
    if (!v || typeof v !== "object") continue;
    if (k === "effects" && Array.isArray(v)) {
      v.forEach((e, i) => {
        if (e && typeof e === "object") visit(e as EffectLike, `${path}.effects[${i}]`);
      });
    } else if (k.endsWith("Fades") && !Array.isArray(v)) {
      for (const [fk, fv] of Object.entries(v as Record<string, unknown>)) {
        if (isEffectLike(fv)) visit(fv, `${path}.${k}.${fk}`);
      }
    }
    eachEffect(v, `${path}.${k}`, visit);
  }
}
