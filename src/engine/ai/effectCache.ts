import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AI_EFFECT_AST_SCHEMA_VERSION,
  RULEBOOK_VERSION,
  aiEffectAstSchema,
  normalizeCardText,
  type AiEffectAst
} from './effectAst';
import { EFFECT_COMPILER_PROMPT_VERSION, isTransientCompileFailureReason } from './effectCompilerCore';

/**
 * Phase 9.4 — Versioned Hybrid Card Effect Cache.
 *
 * Caches compiled EffectAst CANDIDATES keyed by a composite version key.
 * These statuses describe the AI COMPILE pipeline only and are strictly
 * isolated from `CardVerificationStatus` ('VERIFIED_WORKING' etc.) in
 * hybridMode.ts and from the Phase 9 execution-mode registry
 * (executionMode.ts). A cache entry can NEVER be, and can never become,
 * AUTO_VERIFIED or VERIFIED_WORKING — only deterministic real-GameState
 * verification (Phase 9.6) can promote anything, and it does so in the
 * execution-mode registry, never here.
 *
 * SERVERLESS MEMORY LIFECYCLE LIMITS (documented per Phase 9 spec §8):
 * The default store is a bounded in-memory LRU. On serverless platforms
 * (Vercel Functions) each warm invocation container has its own memory, the
 * cache is NOT shared across concurrent instances, and it is discarded when
 * the instance is recycled — hit rates are best-effort, never a correctness
 * guarantee. Durable pre-compiled results live in the JSON artifact produced
 * by `scripts/precompile-card-effects.ts`, loaded READ-ONLY at runtime via
 * `createReadOnlyJsonArtifactStore`. No new database or infrastructure is
 * introduced; `EffectCacheStore` is the seam for a future persistent adapter.
 */

/** Bumped whenever the interpreter prompt or response schema changes. */
export const EFFECT_CACHE_PROMPT_VERSION = EFFECT_COMPILER_PROMPT_VERSION;

/**
 * AI-compile cache statuses. Deliberately a separate union from
 * `CardVerificationStatus` — compile success is NOT verification.
 */
export type EffectCacheStatus = 'COMPILE_CANDIDATE' | 'COMPILED_UNVERIFIED' | 'NEEDS_MANUAL' | 'INVALIDATED';

/** Statuses a valid compile/pipeline run may store. INVALIDATED is internal. */
export const STORABLE_CACHE_STATUSES: readonly EffectCacheStatus[] = ['COMPILE_CANDIDATE', 'COMPILED_UNVERIFIED', 'NEEDS_MANUAL'];

export interface EffectCacheVersionContext {
  rulebookVersion: string;
  astSchemaVersion: string;
  promptVersion: string;
  modelId: string;
}

/** Current versions, bound to the model that produced the compile. */
export function currentCacheVersionContext(modelId: string): EffectCacheVersionContext {
  return {
    rulebookVersion: RULEBOOK_VERSION,
    astSchemaVersion: AI_EFFECT_AST_SCHEMA_VERSION,
    promptVersion: EFFECT_CACHE_PROMPT_VERSION,
    modelId
  };
}

/** SHA-256 of the normalized mainEffect — the text half of the cache key. */
export function mainEffectSha256(text: string): string {
  return createHash('sha256').update(normalizeCardText(text), 'utf8').digest('hex');
}

export interface CacheKeyInput {
  printId: string;
  /** Raw (unnormalized) printed effect text; normalized before hashing. */
  mainEffect: string;
  context: EffectCacheVersionContext;
}

/**
 * Composite cache key. NEVER the printId alone: the same printId with edited
 * card text, a new AST schema, a new rulebook revision, a new prompt, or a
 * different model must produce a different key (and invalidate the old one).
 */
export function buildCacheKey(input: CacheKeyInput): string {
  const effectHash = mainEffectSha256(input.mainEffect);
  const modelId = input.context.modelId.replace(/[|:]/g, '_');
  return [
    input.printId,
    effectHash,
    input.context.rulebookVersion,
    `ast${input.context.astSchemaVersion}`,
    `prompt${input.context.promptVersion}`,
    `model${modelId}`
  ].join(':');
}

export interface EffectCacheEntry {
  key: string;
  printId: string;
  /** SHA-256 of the normalized mainEffect this entry was compiled from. */
  effectHash: string;
  rulebookVersion: string;
  astSchemaVersion: string;
  promptVersion: string;
  modelId: string;
  /** ISO timestamp of when the entry was stored. */
  compiledAt: string;
  status: EffectCacheStatus;
  /** Schema-valid raw AST for compile successes; null for NEEDS_MANUAL. */
  ast: AiEffectAst | null;
  /** Deterministic failure reasons (empty for compile successes). */
  failureReasons: string[];
}

/**
 * Storage adapter seam. The in-memory LRU implements it today; a future
 * persistent adapter (e.g. database-backed) implements the same interface
 * without touching cache logic.
 */
export interface EffectCacheStore {
  get(key: string): EffectCacheEntry | undefined;
  set(key: string, entry: EffectCacheEntry): void;
  delete(key: string): boolean;
  keys(): string[];
}

/** Bounded in-memory LRU store (Map insertion order = recency order). */
export class InMemoryLruEffectCacheStore implements EffectCacheStore {
  private readonly entries = new Map<string, EffectCacheEntry>();

  constructor(private readonly maxEntries = 512) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be a positive integer');
  }

  get(key: string): EffectCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      // Refresh recency.
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  set(key: string, entry: EffectCacheEntry): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface EffectCacheArtifact {
  format: 'bot-effect-cache';
  artifactVersion: 1;
  rulebookVersion: string;
  astSchemaVersion: string;
  promptVersion: string;
  modelId: string;
  generatedAt: string;
  entries: Record<string, EffectCacheEntry>;
}

const artifactEntrySchema = z.object({
  key: z.string().min(1),
  printId: z.string().min(1),
  effectHash: z.string().min(1),
  rulebookVersion: z.string().min(1),
  astSchemaVersion: z.string().min(1),
  promptVersion: z.string().min(1),
  modelId: z.string().min(1),
  compiledAt: z.string().min(1),
  status: z.enum(['COMPILE_CANDIDATE', 'COMPILED_UNVERIFIED', 'NEEDS_MANUAL', 'INVALIDATED']),
  ast: aiEffectAstSchema.nullable(),
  failureReasons: z.array(z.string())
});

/**
 * Builds a read-only runtime store from a precompiled JSON artifact.
 * Writes are deliberate no-ops: runtime code may READ precompiled results but
 * must never mutate the artifact (it is regenerated by the CLI pipeline).
 */
export function createReadOnlyJsonArtifactStore(artifact: unknown): { store: EffectCacheStore; loaded: number; rejected: number } {
  const parsed = z.object({ entries: z.record(z.string(), artifactEntrySchema) }).safeParse(artifact);
  // Cast is safe: every entry is re-validated against aiEffectAstSchema (and
  // its hash + versions) by EffectCache.get() before it can ever be served.
  const entries: Record<string, EffectCacheEntry> = parsed.success
    ? (parsed.data.entries as unknown as Record<string, EffectCacheEntry>)
    : {};
  let rejected = 0;
  const store: EffectCacheStore = {
    get(key) {
      return entries[key];
    },
    set() {
      /* read-only artifact: runtime writes are ignored by design */
    },
    delete() {
      return false;
    },
    keys() {
      return Object.keys(entries);
    }
  };
  // Count entries that fail the entry schema so callers can audit the artifact.
  const rawEntries = (artifact as { entries?: Record<string, unknown> } | null)?.entries ?? {};
  for (const [key, value] of Object.entries(rawEntries)) {
    if (!artifactEntrySchema.safeParse(value).success) rejected += 1;
    else if (key !== (value as EffectCacheEntry).key) rejected += 1;
  }
  return { store, loaded: Object.keys(entries).length, rejected };
}

/** Serializes cache entries into the artifact JSON shape (CLI side). */
export function serializeEffectCacheArtifact(
  entries: Record<string, EffectCacheEntry>,
  context: EffectCacheVersionContext,
  generatedAt: string
): EffectCacheArtifact {
  return {
    format: 'bot-effect-cache',
    artifactVersion: 1,
    rulebookVersion: context.rulebookVersion,
    astSchemaVersion: context.astSchemaVersion,
    promptVersion: context.promptVersion,
    modelId: context.modelId,
    generatedAt,
    entries
  };
}

export type EffectCacheLookup =
  | { hit: true; entry: EffectCacheEntry }
  | { hit: false; reason: 'MISS' | 'INVALIDATED' | 'INVALIDATED_CORRUPT_AST' | 'INVALIDATED_HASH_MISMATCH' | 'INVALIDATED_VERSION_MISMATCH' | 'CACHE_ERROR'; key: string };

/** Statuses a stored compile result may take — never AUTO_VERIFIED/VERIFIED_WORKING. */
const VALID_COMPILE_STATUSES = new Set<string>(['COMPILE_CANDIDATE', 'COMPILED_UNVERIFIED', 'NEEDS_MANUAL']);

export interface PutCompileInput {
  printId: string;
  mainEffect: string;
  context: EffectCacheVersionContext;
  /** Schema-valid raw AST (status COMPILE_CANDIDATE) from the compiler. */
  ast: AiEffectAst;
  fullySupported: boolean;
  compiledAt?: string;
}

export interface PutFailureInput {
  printId: string;
  mainEffect: string;
  context: EffectCacheVersionContext;
  reasons: string[];
  compiledAt?: string;
}

export class EffectCache {
  constructor(private readonly store: EffectCacheStore) {}

  /**
   * Re-validates EVERYTHING on every read: the stored AST against the Zod
   * schema, the mainEffect hash against the caller's text, and every version
   * component of the key context. Corrupted or stale entries are marked
   * INVALIDATED and reported as a miss. Never throws.
   */
  get(printId: string, mainEffect: string, context: EffectCacheVersionContext): EffectCacheLookup {
    try {
      const key = buildCacheKey({ printId, mainEffect, context });
      const entry = this.store.get(key);
      if (!entry) return { hit: false, reason: 'MISS', key };
      if (entry.status === 'INVALIDATED') return { hit: false, reason: 'INVALIDATED', key };
      if (!VALID_COMPILE_STATUSES.has(entry.status)) {
        this.markInvalidated(entry, 'UNKNOWN_STATUS');
        return { hit: false, reason: 'INVALIDATED', key };
      }
      if (entry.ast !== null) {
        const parsed = aiEffectAstSchema.safeParse(entry.ast);
        if (!parsed.success) {
          this.markInvalidated(entry, 'CORRUPT_AST');
          return { hit: false, reason: 'INVALIDATED_CORRUPT_AST', key };
        }
      } else if (entry.status !== 'NEEDS_MANUAL') {
        // A compile success without an AST is structurally corrupt.
        this.markInvalidated(entry, 'MISSING_AST');
        return { hit: false, reason: 'INVALIDATED_CORRUPT_AST', key };
      }
      if (entry.effectHash !== mainEffectSha256(mainEffect)) {
        this.markInvalidated(entry, 'HASH_MISMATCH');
        return { hit: false, reason: 'INVALIDATED_HASH_MISMATCH', key };
      }
      if (
        entry.rulebookVersion !== context.rulebookVersion ||
        entry.astSchemaVersion !== context.astSchemaVersion ||
        entry.promptVersion !== context.promptVersion ||
        entry.modelId !== context.modelId
      ) {
        this.markInvalidated(entry, 'VERSION_MISMATCH');
        return { hit: false, reason: 'INVALIDATED_VERSION_MISMATCH', key };
      }
      return { hit: true, entry };
    } catch {
      // A broken store must degrade to a cache miss, never break the game.
      return { hit: false, reason: 'CACHE_ERROR', key: '' };
    }
  }

  /**
   * Stores a VALID compile result. Strict Phase 9 rule: the stored status is
   * COMPILE_CANDIDATE (fully supported) or COMPILED_UNVERIFIED (compiled but
   * carrying unresolved fragments) — never AUTO_VERIFIED, never
   * VERIFIED_WORKING. Those statuses do not exist in this module by design.
   */
  putCompile(input: PutCompileInput): EffectCacheEntry {
    const key = buildCacheKey({ printId: input.printId, mainEffect: input.mainEffect, context: input.context });
    const parsed = aiEffectAstSchema.safeParse(input.ast);
    if (!parsed.success) {
      // Fail closed: an AST that does not satisfy the schema is not cacheable.
      // INVALID_SCHEMA is deterministic, so it is always storable.
      const failure = this.putFailure({
        printId: input.printId,
        mainEffect: input.mainEffect,
        context: input.context,
        reasons: ['INVALID_SCHEMA'],
        compiledAt: input.compiledAt
      });
      if (!failure.entry) throw new Error('EffectCache: INVALID_SCHEMA must be storable');
      return failure.entry;
    }
    const status: EffectCacheStatus = input.fullySupported ? 'COMPILE_CANDIDATE' : 'COMPILED_UNVERIFIED';
    if (!VALID_COMPILE_STATUSES.has(status)) {
      throw new Error(`EffectCache refuses to store status "${status}"`);
    }
    const entry: EffectCacheEntry = {
      key,
      printId: input.printId,
      effectHash: mainEffectSha256(input.mainEffect),
      rulebookVersion: input.context.rulebookVersion,
      astSchemaVersion: input.context.astSchemaVersion,
      promptVersion: input.context.promptVersion,
      modelId: input.context.modelId,
      compiledAt: input.compiledAt ?? new Date().toISOString(),
      status,
      ast: parsed.data,
      failureReasons: []
    };
    this.store.set(key, entry);
    return entry;
  }

  /**
   * Stores a deterministic compile failure as NEEDS_MANUAL with its reasons.
   * Transient API failures (TIMEOUT, 429/RATE_LIMITED, NETWORK_ERROR, 5xx)
   * are REFUSED — they say nothing about the card and must be retryable.
   */
  putFailure(input: PutFailureInput): { stored: boolean; entry?: EffectCacheEntry; transient: boolean } {
    const reasons = [...new Set(input.reasons.filter(reason => reason.length > 0))];
    if (reasons.some(reason => isTransientCompileFailureReason(reason))) {
      return { stored: false, transient: true };
    }
    const key = buildCacheKey({ printId: input.printId, mainEffect: input.mainEffect, context: input.context });
    const entry: EffectCacheEntry = {
      key,
      printId: input.printId,
      effectHash: mainEffectSha256(input.mainEffect),
      rulebookVersion: input.context.rulebookVersion,
      astSchemaVersion: input.context.astSchemaVersion,
      promptVersion: input.context.promptVersion,
      modelId: input.context.modelId,
      compiledAt: input.compiledAt ?? new Date().toISOString(),
      status: 'NEEDS_MANUAL',
      ast: null,
      failureReasons: reasons
    };
    this.store.set(key, entry);
    return { stored: true, entry, transient: false };
  }

  /** Explicit invalidation: marks every entry for the printId INVALIDATED and drops it from the active set. */
  invalidate(printId: string): number {
    let count = 0;
    for (const key of this.store.keys()) {
      const entry = this.store.get(key);
      if (entry && entry.printId === printId && entry.status !== 'INVALIDATED') {
        this.markInvalidated(entry, 'EXPLICIT');
        count += 1;
      }
    }
    return count;
  }

  /** Explicit invalidation of a single composite key. */
  invalidateKey(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry || entry.status === 'INVALIDATED') return false;
    this.markInvalidated(entry, 'EXPLICIT');
    return true;
  }

  private markInvalidated(entry: EffectCacheEntry, reason: string): void {
    this.store.set(entry.key, { ...entry, status: 'INVALIDATED', failureReasons: [reason] });
  }
}
