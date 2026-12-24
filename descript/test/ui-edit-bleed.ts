/**
 * ui-edit-bleed.ts — the ui-edit fixture with two true bleeds, for the editor's browser specs.
 *
 * The fixture's two cuts through the other speaker's "Yeah" are not mutes as shipped: both
 * "Yeah"s are in the sequence text as their speakers' words, and nothing says they are not speech
 * (tau-cut-sound offers no mute over a word the sequence carries as that speaker's). It still
 * calls a word a bleed when the OTHER track has the same word within 0.3 s: the word heard on both
 * microphones, the sequence able to keep it from there. So this adds that other copy, and nothing
 * else: one "Yeah" on each track, just after the other speaker's, in the clip that plays there
 * (its text and its recording's alignment). Each copy starts after the cut it twins, so the cut
 * lands in no word on its track and that track stays the clean one. The audio is the fixture's own.
 *
 * With the copies, adam's "Yeah" has no spread left to place, so its row offers the mute (the
 * Redact button, `tr.redact`); don's still has a spread, which is offered instead.
 * `test/ui-edit-bleed.test.ts` holds it to exactly that one mute row.
 */
import { readFileSync, renameSync, writeFileSync } from "fs";
import { gunzipSync, gzipSync } from "zlib";
import path from "path";

export const UI_EDIT_FIXTURE = path.join(__dirname, "fixtures", "ui-edit", "document.json.gz");

/** The two copies: on `track` (the recording), the word, its span, and the word it follows. */
export const BLEED_TWINS = [
  // adam's "Yeah" at 5725.294–5725.393 (a cut lands in it); don's copy after his "on?\""
  { track: "3c5b535d-", word: "Yeah", startTime: 5725.4, endTime: 5725.5, after: 5725.093 },
  // don's "Yeah" at 5758.229–5758.389; adam's copy after his "like,"
  { track: "c4166bc1-", word: "Yeah", startTime: 5758.4, endTime: 5758.55, after: 5758.106 },
] as const;

type Word = { word: string; startTime: number; endTime: number; speaker?: unknown };
type Tau = { text?: { string: string }; audioSegment?: { mediaRefId?: string; offset: number; duration: number } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = any;

/** The fixture document with the two copies added. Pure: the input is not changed. */
export function withBleeds(input: Doc): Doc {
  const doc = structuredClone(input);
  for (const tw of BLEED_TWINS) {
    const media = findMedia(doc, tw.track);
    const al: Word[] = media.voiceover.metadata.alignment;
    const prev = al.findIndex((w) => Math.abs(w.startTime - tw.after) < 1e-6);
    if (prev < 0) throw new Error(`ui-edit-bleed: no word at ${tw.after} on ${tw.track}`);
    al.splice(prev + 1, 0, { word: tw.word, startTime: tw.startTime, endTime: tw.endTime, speaker: al[prev].speaker });
    // every clip that plays it, the track scene's and the recording's own transcript's: the word
    // goes into its text after the same word
    const plays = (t: Tau) => {
      const a = t.audioSegment;
      return (
        !!t.text && !!a && a.mediaRefId === media.id && a.offset <= tw.startTime && tw.endTime <= a.offset + a.duration
      );
    };
    const taus: Tau[] = [...doc.sequenceScenes, ...doc.transcripts].flatMap(
      (s: Doc) => s.timeline?.superTau?.taus ?? [],
    );
    const playing = taus.filter(plays);
    if (playing.length !== 2)
      throw new Error(
        `ui-edit-bleed: ${playing.length} clips on ${tw.track} play ${tw.startTime}, expected the track's and the transcript's`,
      );
    for (const tau of playing) insertAfter(tau, al, prev, tw.word);
  }
  return doc;
}

/** Put `word` into the clip's text after the alignment word `al[prev]`: at the place the text has
 *  that word and the two before it, the one nearest its count from the clip's start (a long clip
 *  repeats a phrase, and its text need not hold every alignment word). */
function insertAfter(tau: Tau, al: Word[], prev: number, word: string): void {
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9']/g, "");
  const want = al.slice(prev - 2, prev + 1).map((w) => norm(w.word));
  const lo = tau.audioSegment!.offset;
  const expected = al.slice(0, prev + 1).filter((w) => w.startTime >= lo).length - 1; // `al[prev]`'s word index
  const tokens = tau.text!.string.split(/(\s+)/); // words at even indexes, separators at odd
  let best = -1;
  for (let i = 4; i < tokens.length; i += 2) {
    if (!want.every((w, k) => norm(tokens[i - 4 + 2 * k]) === w)) continue;
    if (best < 0 || Math.abs(i / 2 - expected) < Math.abs(best / 2 - expected)) best = i;
  }
  if (best < 0 || Math.abs(best / 2 - expected) > 20)
    throw new Error(`ui-edit-bleed: "${want.join(" ")}" not found near word ${expected} of the clip text`);
  tokens.splice(best + 2, 0, `${word}.`, " ");
  tau.text!.string = tokens.join("");
}

function findMedia(doc: Doc, prefix: string): Doc {
  const seen = new Set<unknown>();
  const walk = (x: Doc): Doc | undefined => {
    if (!x || typeof x !== "object" || seen.has(x)) return undefined;
    seen.add(x);
    if (typeof x.id === "string" && x.id.startsWith(prefix) && x.voiceover?.metadata?.alignment) return x;
    for (const v of Object.values(x)) {
      const r = walk(v);
      if (r) return r;
    }
    return undefined;
  };
  const m = walk(doc.mediaLibrary);
  if (!m) throw new Error(`ui-edit-bleed: no recording ${prefix}`);
  return m;
}

/**
 * Write a document made from the fixture to `ui-edit/generated-<name>.json.gz` (git-ignored) and
 * return its path. It sits beside the fixture because the offline server reads a document's audio
 * from beside it, and the decode cache is keyed by the audio's path (lib/audio/wav-peaks.ts): from
 * here every variant, worker and run shares the fixture's own decode. A temp directory per worker
 * decoded both 2 h 50 min tracks again each time (1.3 GB of cache).
 * Written whole and renamed, so workers starting together never read half a file, and each
 * worktree writes only its own.
 */
export function writeGeneratedFixture(name: string, doc: unknown): string {
  const out = path.join(path.dirname(UI_EDIT_FIXTURE), `generated-${name}.json.gz`);
  const tmp = `${out}.${process.pid}.tmp`;
  writeFileSync(tmp, gzipSync(JSON.stringify(doc)));
  renameSync(tmp, out);
  return out;
}

/** The fixture with the bleeds, on disk for the offline server. Returns the path. */
export const writeBleedFixture = (): string =>
  writeGeneratedFixture("bleed", withBleeds(JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString())));

/** The fixture with two clips of its composition under one id, which stops every save. */
export function writeDamagedFixture(): string {
  const doc = JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString()) as { compositions: { name: string; timeline: { superTau: { taus: { id: string }[] } } }[] };
  const { taus } = doc.compositions.find((c) => c.name === "ui-edit-fixture")!.timeline.superTau;
  taus[5].id = taus[2].id;
  return writeGeneratedFixture("damaged-ui", doc);
}
