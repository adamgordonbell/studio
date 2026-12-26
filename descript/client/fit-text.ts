// client/fit-text.ts — text cut to the room there is, with an ellipsis where some is left out.
//
// In: the text, a width, and how wide text is drawn. Out: a line, or lines. Must not know a canvas.

type Width = (text: string) => number;

/** The text, or as much of its start as fits before an ellipsis; "" when not even one letter does. */
export function ellipsize(text: string, room: number, width: Width): string {
  if (width(text) <= room) return text;
  const letters = [...text];
  let lo = 0, hi = letters.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (width(letters.slice(0, mid).join("") + "…") <= room) lo = mid;
    else hi = mid - 1;
  }
  return lo ? letters.slice(0, lo).join("").trimEnd() + "…" : "";
}

/** The text over at most `max` lines, broken between words. The last line takes what is left, cut to fit. */
export function wrapText(text: string, room: number, max: number, width: Width): string[] {
  const words = text.split(" "), lines: string[] = [];
  while (words.length && lines.length < max) {
    let n = 1;
    while (n < words.length && width(words.slice(0, n + 1).join(" ")) <= room) n++;
    const last = lines.length === max - 1;
    lines.push(ellipsize((last ? words : words.slice(0, n)).join(" "), room, width));
    words.splice(0, last ? words.length : n);
  }
  return lines;
}
