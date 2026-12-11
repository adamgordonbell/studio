/**
 * embed-utils.ts — Shared embedding and caching utilities.
 *
 * Extracted from build-composition.ts to break the circular dependency
 * between build-composition.ts and match-quote.ts.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { loadStudioEnv } from "../env.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Absolute path to the shared embeddings + LLM cache DB. */
export const CACHE_DB_PATH = path.join(__dirname, "..", ".embedding-cache.db");

/**
 * Add the `last_used` column (unix ms) to a cache table if it's missing, and
 * backfill existing rows to "now" so legacy entries get a grace period rather
 * than being treated as ancient on the first prune. Idempotent and cheap once
 * the column exists (a single PRAGMA check, no table scan).
 */
function ensureLastUsedColumn(db: InstanceType<typeof Database>, table: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === "last_used")) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN last_used INTEGER`);
  db.prepare(`UPDATE ${table} SET last_used = ? WHERE last_used IS NULL`).run(Date.now());
}

/** A row from the embeddings SQLite cache. */
interface EmbeddingCacheRow {
  embedding: Buffer;
}

/** A single embedding entry in the OpenAI embeddings API response. */
interface OpenAIEmbeddingEntry {
  index: number;
  embedding: number[];
}

/** Shape of the OpenAI embeddings API response body. */
interface OpenAIEmbeddingResponse {
  data: OpenAIEmbeddingEntry[];
}

const EMBEDDING_MODEL = "text-embedding-3-small";
const MAX_EMBED_WORDS = 2000; // ~8192 token limit, stay well under

function truncateForEmbed(text: string): string {
  const words = text.split(/\s+/);
  if (words.length <= MAX_EMBED_WORDS) return text;
  return words.slice(0, MAX_EMBED_WORDS).join(" ");
}

/**
 * Get or create a SQLite cache for embeddings.
 */
function getEmbeddingCache(): InstanceType<typeof Database> {
  const db = new Database(CACHE_DB_PATH);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS embeddings (
      text_hash TEXT NOT NULL,
      model TEXT NOT NULL,
      embedding BLOB NOT NULL,
      last_used INTEGER,
      PRIMARY KEY (text_hash, model)
    )
  `);
  ensureLastUsedColumn(db, "embeddings");
  return db;
}

export function hashText(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/**
 * Embed texts using OpenAI API, with SQLite caching.
 */
export async function embedTexts(texts: string[]): Promise<Float64Array[]> {
  const db = getEmbeddingCache();
  const now = Date.now();
  const getStmt = db.prepare("SELECT embedding FROM embeddings WHERE text_hash = ? AND model = ?");
  const touchStmt = db.prepare("UPDATE embeddings SET last_used = ? WHERE text_hash = ? AND model = ?");
  const putStmt = db.prepare("INSERT OR REPLACE INTO embeddings (text_hash, model, embedding, last_used) VALUES (?, ?, ?, ?)");

  const results = new Array<Float64Array>(texts.length);
  const uncached: { index: number; text: string; hash: string }[] = [];

  for (let i = 0; i < texts.length; i++) {
    const hash = hashText(texts[i]);
    const row = getStmt.get(hash, EMBEDDING_MODEL) as EmbeddingCacheRow | undefined;
    if (row) {
      results[i] = new Float64Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 8);
      touchStmt.run(now, hash, EMBEDDING_MODEL);
    } else {
      uncached.push({ index: i, text: texts[i], hash });
    }
  }

  if (uncached.length === 0) {
    console.log(`   Embeddings: ${texts.length}/${texts.length} cached`);
  } else {
    console.log(`   Embeddings: ${texts.length - uncached.length}/${texts.length} cached, ${uncached.length} to compute`);
  }

  if (uncached.length > 0) {
    loadStudioEnv();
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is required for embeddings: set it in the environment, ~/.config/studio/.env or the project's .env");
    }

    // Batch in groups of 100 (API limit is 2048 but 100 is safe)
    const BATCH_SIZE = 100;
    for (let b = 0; b < uncached.length; b += BATCH_SIZE) {
      const batch = uncached.slice(b, b + BATCH_SIZE);
      if (uncached.length > BATCH_SIZE) {
        console.log(`   Embedding batch ${Math.floor(b / BATCH_SIZE) + 1}/${Math.ceil(uncached.length / BATCH_SIZE)} (${batch.length} texts)...`);
      }
      const resp = await fetch("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: EMBEDDING_MODEL,
          input: batch.map(u => truncateForEmbed(u.text)),
        }),
      });

      if (!resp.ok) {
        const err = await resp.text();
        throw new Error(`OpenAI embedding API error ${resp.status}: ${err}`);
      }

      const data = await resp.json() as OpenAIEmbeddingResponse;

      // Sort by index to match input order
      const sorted = data.data.sort((a, b) => a.index - b.index);

      for (let j = 0; j < sorted.length; j++) {
        const emb = new Float64Array(sorted[j].embedding);
        const item = batch[j];
        results[item.index] = emb;

        // Cache it
        const buf = Buffer.from(emb.buffer, emb.byteOffset, emb.byteLength);
        putStmt.run(item.hash, EMBEDDING_MODEL, buf, now);
      }
    }
  }

  db.close();
  return results;
}

/**
 * Cosine similarity between two vectors.
 */
export function cosineSim(a: Float64Array, b: Float64Array): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Get or create the LLM response cache (same DB as embeddings).
 */
export function getLLMCache(): InstanceType<typeof Database> {
  const db = new Database(CACHE_DB_PATH);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_calls (
      prompt_hash TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      text_response TEXT,
      thinking_response TEXT,
      last_used INTEGER
    )
  `);
  ensureLastUsedColumn(db, "llm_calls");
  return db;
}

// ─── Cache maintenance (stats + age-based prune) ─────────────────────────────

export interface CacheStats {
  embeddings: { rows: number; bytes: number; oldestMs: number | null };
  llmByModel: { model: string; rows: number; oldestMs: number | null }[];
  fileBytes: number;
}

/** Open the cache with both tables (and the last_used column) ensured. */
export function openCacheDb(): InstanceType<typeof Database> {
  const db = getEmbeddingCache(); // ensures embeddings + column
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_calls (
      prompt_hash TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      text_response TEXT,
      thinking_response TEXT,
      last_used INTEGER
    )
  `);
  ensureLastUsedColumn(db, "llm_calls");
  return db;
}

export function cacheStats(): CacheStats {
  const db = openCacheDb();
  try {
    const emb = db.prepare(
      "SELECT count(*) n, sum(length(embedding)) b, min(last_used) o FROM embeddings",
    ).get() as { n: number; b: number | null; o: number | null };
    const llm = db.prepare(
      "SELECT model, count(*) n, min(last_used) o FROM llm_calls GROUP BY model ORDER BY n DESC",
    ).all() as { model: string; n: number; o: number | null }[];
    let fileBytes = 0;
    try { fileBytes = fs.statSync(CACHE_DB_PATH).size; } catch { /* ignore */ }
    return {
      embeddings: { rows: emb.n, bytes: emb.b ?? 0, oldestMs: emb.o },
      llmByModel: llm.map((r) => ({ model: r.model, rows: r.n, oldestMs: r.o })),
      fileBytes,
    };
  } finally {
    db.close();
  }
}

/**
 * Delete cache rows not used since `cutoffMs`, optionally restricted to a set of
 * LLM models. Returns counts. Pass `dryRun` to only count. Runs VACUUM after a
 * real delete to actually reclaim disk (SQLite won't shrink the file otherwise).
 */
export function pruneCache(opts: {
  cutoffMs: number;
  dryRun?: boolean;
  llmModels?: string[];     // when set, only prune these LLM models
  embeddings?: boolean;     // include embeddings table (default true)
  llm?: boolean;            // include llm_calls table (default true)
}): { embeddingsDeleted: number; llmDeleted: number } {
  const includeEmb = opts.embeddings !== false;
  const includeLlm = opts.llm !== false;
  const db = openCacheDb();
  try {
    let embeddingsDeleted = 0;
    let llmDeleted = 0;

    if (includeEmb) {
      const where = "last_used IS NOT NULL AND last_used < ?";
      embeddingsDeleted = (db.prepare(`SELECT count(*) n FROM embeddings WHERE ${where}`).get(opts.cutoffMs) as { n: number }).n;
      if (!opts.dryRun) db.prepare(`DELETE FROM embeddings WHERE ${where}`).run(opts.cutoffMs);
    }

    if (includeLlm) {
      const modelClause = opts.llmModels?.length
        ? ` AND model IN (${opts.llmModels.map(() => "?").join(",")})`
        : "";
      const where = `last_used IS NOT NULL AND last_used < ?${modelClause}`;
      const params = [opts.cutoffMs, ...(opts.llmModels ?? [])];
      llmDeleted = (db.prepare(`SELECT count(*) n FROM llm_calls WHERE ${where}`).get(...params) as { n: number }).n;
      if (!opts.dryRun) db.prepare(`DELETE FROM llm_calls WHERE ${where}`).run(...params);
    }

    if (!opts.dryRun && (embeddingsDeleted > 0 || llmDeleted > 0)) {
      db.exec("VACUUM");
    }
    return { embeddingsDeleted, llmDeleted };
  } finally {
    db.close();
  }
}
