/** step-command.ts — one of this package's commands run for another, its output passed on. Its exit code. */
import { spawnSync } from "node:child_process";

export const stepCommand = (file: string, ...args: string[]): number => spawnSync("npx", ["tsx", file, ...args], { stdio: "inherit" }).status ?? 2;
