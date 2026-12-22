/** shared-docs-unchanged.ts — no test file changed a document it shares (vitest setupFiles; test/shared-docs.ts). */
import { afterAll } from "vitest";
import { checkSharedDocs } from "../shared-docs.js";

afterAll(checkSharedDocs);
