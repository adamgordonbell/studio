/**
 * clip-name.ts — the name a clip goes by on the command line.
 *
 *   in      a clip's id; or what someone typed for one, and the clips it can mean
 *   out     its short name; or the one clip meant, else the reason there is not exactly one
 *   owns    which spellings name a clip: its id, the start of one, and (only where asked for) its place
 *
 * A number does not name a clip. `edit-comp --list` counts every clip from 0, silences too; `problems`
 * counted the heard ones from 1; and an edit moves both. The id is the same before and after an edit,
 * and the first piece of a split keeps it.
 */
import type { Refusal } from "./address.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Fewer characters than this are not taken for the start of an id. */
const MIN_PREFIX = 6;

/** A clip as it is printed: the start of its id, enough to type back. */
export const clipName = (id: string): string => (UUID.test(id) ? id.slice(0, 8) : id);

/** What names a clip in a file or a flag: its name, or its place in a list. */
export type ClipRef = string | number;

/** An id can be all digits, and JSON takes one for a number: it is a place only when too short to be an id. */
const placeOf = (ref: ClipRef): number | undefined => (new RegExp(`^\\d{1,${MIN_PREFIX - 1}}$`).test(String(ref)) ? Number(ref) : undefined);

/** Which of `clips` is meant, by index. `byIndex`: a number is a place in `clips`, from 0; without it a
 *  number is refused, naming the clips it could have meant (`heard`: the ones `problems` counts). */
export function clipNamed(ref: ClipRef, clips: readonly { id: string }[], o: { byIndex?: boolean; heard?: readonly { id: string }[] } = {}): { index: number } | Refusal {
  const place = placeOf(ref);
  if (place !== undefined) {
    if (o.byIndex) return clips[place] ? { index: place } : { reason: `no clip #${place}: there are ${clips.length} (#0–#${clips.length - 1})` };
    const from0 = clips[place], from1 = (o.heard ?? clips)[place - 1];
    const either = [...(from0 ? [`${clipName(from0.id)} (counting every clip from 0)`] : []), ...(from1 ? [`${clipName(from1.id)} (counting the heard ones from 1)`] : [])];
    return { reason: `${place} is a place in a list, not a clip${either.length ? `: it could be ${either.join(" or ")}` : ""}. Name the clip by its id` };
  }
  const name = String(ref).toLowerCase();
  const exact = clips.findIndex((c) => c.id.toLowerCase() === name);
  if (exact >= 0) return { index: exact };
  const hits = name.length < MIN_PREFIX ? [] : clips.flatMap((c, index) => (c.id.toLowerCase().startsWith(name) ? [index] : []));
  if (hits.length === 1) return { index: hits[0] };
  return { reason: hits.length ? `"${ref}" is the start of ${hits.length} clips' ids: ${hits.map((i) => clips[i].id).join(", ")}` : `no clip "${ref}" here (an earlier edit may have removed it: list again)` };
}
