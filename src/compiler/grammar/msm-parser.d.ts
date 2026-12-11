import type { ScriptAST } from "../ast";

export interface PeggySyntaxError extends Error {
  location: {
    start: { offset: number; line: number; column: number };
    end: { offset: number; line: number; column: number };
  };
  found: string | null;
  expected: Array<{ type: string; text?: string; description?: string }>;
}

export function parse(input: string, options?: { startRule?: string }): ScriptAST;
export const SyntaxError: { new (message: string, expected: any, found: any, location: any): PeggySyntaxError };
