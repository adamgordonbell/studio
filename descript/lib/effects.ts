/**
 * Where effect objects live, and the one walk that finds all of them.
 *
 * Descript's document validator rejects a document in which two effect objects share an
 * `id` — `DocumentInvalidError: Multiple effect objects with the same id` — and it does so
 * at DOCUMENT level, on the edit path. One duplicate anywhere therefore bricks editing
 * across the entire project: every composition, the sequence, every track. The user sees
 * only "There was an error changing the text. Please try again." See docs/descript-errors.md.
 *
 * That makes "did we find every effect?" a load-bearing question, and effects are scattered:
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
 * Everything that reads or remints effect ids goes through `eachEffect` so the set of
 * positions is defined in exactly one place.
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
  if (Array.isArray(node)) {
    node.forEach((v, i) => eachEffect(v, `${path}[${i}]`, visit));
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "effects" && Array.isArray(v)) {
      v.forEach((e, i) => {
        if (e && typeof e === "object") visit(e as EffectLike, `${path}.effects[${i}]`);
      });
    } else if (k.endsWith("Fades") && v && typeof v === "object" && !Array.isArray(v)) {
      for (const [fk, fv] of Object.entries(v as Record<string, unknown>)) {
        if (isEffectLike(fv)) visit(fv, `${path}.${k}.${fk}`);
      }
    }
    eachEffect(v, `${path}.${k}`, visit);
  }
}

/** Effect ids appearing more than once in `doc`, with every path that carries them. */
export function findDuplicateEffectIds(doc: unknown): { id: string; paths: string[] }[] {
  const seen = new Map<string, string[]>();
  eachEffect(doc, "doc", (effect, path) => {
    if (!effect.id) return;
    const at = seen.get(effect.id);
    if (at) at.push(path);
    else seen.set(effect.id, [path]);
  });
  return [...seen.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([id, paths]) => ({ id, paths }));
}
