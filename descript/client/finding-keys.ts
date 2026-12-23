// client/finding-keys.ts — what a key does to the armed finding and its question.
//
// In: the key pressed and what is armed. Out: the command, or null when the key is not ours, so it
// falls through to the bindings after these (main.ts KEYMAP). It must not know the store, the page,
// or how a command is carried out. The keys tab reads the same rows, so what it lights is what fires.
import type { RowOffer } from "../lib/fst/row-offer.js";
import type { CommandArgs } from "./registry.js";

export interface FindingState {
  /** what the armed finding lets you do; null = nothing armed */
  armed: RowOffer | null;
  /** the current row carries a question */
  question: boolean;
  /** source tracks that can be soloed over the armed stretch, by name (none = no such stretch) */
  solo: readonly string[];
  frozen: boolean;
}
type Triage = Extract<keyof CommandArgs, "problems.dismissArmed" | "problems.actArmed" | "problems.silenceArmed">;
export type FindingCommand = { id: Triage } | { id: "problems.answerMark"; choice: number } | { solo: number };

export interface FindingKey {
  key: string;
  hint(s: FindingState): string;
  /** it would do something now: the keys tab lights it */
  lit(s: FindingState): boolean;
  command(key: string, s: FindingState): FindingCommand | null;
}

const letter = (key: string, letters: string): boolean => key.length === 1 && letters.includes(key.toLowerCase());
const onArmed = (letters: string, id: Triage) => (key: string, s: FindingState): FindingCommand | null => (s.armed && letter(key, letters) ? { id } : null);
const solo = (k: number): FindingKey => ({
  key: String(k + 1),
  hint: (s) => `solo ${s.solo[k] || `track ${k + 1}`} and play the armed stretch (Space stops)`,
  lit: (s) => k < s.solo.length,
  command: (key, s) => (key === String(k + 1) && k < s.solo.length ? { solo: k } : null),
});

/** In order: a digit answers a question before it solos a track. */
export const FINDING_KEYS = {
  answer: {
    key: "1-9", hint: () => "tick that answer on the current row's question", lit: (s) => s.question,
    command: (key, s) => (s.question && /^[1-9]$/.test(key) ? { id: "problems.answerMark", choice: Number(key) } : null),
  },
  solo1: solo(0),
  solo2: solo(1),
  dismiss: { key: "x / i", hint: () => "ignore armed finding + next", lit: (s) => !!s.armed?.dismiss, command: onArmed("xi", "problems.dismissArmed") },
  act: { key: "f", hint: (s) => s.armed?.main?.label ?? "fix the armed finding (its first button)", lit: (s) => !!s.armed?.main && (!s.frozen || s.armed.main.kind === "dismiss"), command: onArmed("f", "problems.actArmed") },
  silence: {
    key: "m", hint: () => "silence armed filler in place (pause stays)",
    lit: (s) => !s.frozen && !!s.armed?.actions.some((a) => a.kind === "silence-filler"), command: onArmed("m", "problems.silenceArmed"),
  },
} satisfies Record<string, FindingKey>;

/** A press with ⌘, ⌃ or ⌥ belongs to the browser or the system. */
export function findingCommand(k: FindingKey, e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">, s: FindingState): FindingCommand | null {
  return e.metaKey || e.ctrlKey || e.altKey ? null : k.command(e.key, s);
}
