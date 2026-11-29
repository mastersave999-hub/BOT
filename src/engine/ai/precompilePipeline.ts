import type { Card } from '../types';
import { classifyCard } from '../hybridMode';
import { normalizeCardText } from './effectAst';
import {
  EffectCache,
  InMemoryLruEffectCacheStore,
  buildCacheKey,
  currentCacheVersionContext,
  mainEffectSha256,
  type EffectCacheEntry,
  type EffectCacheVersionContext
} from './effectCache';
import { isTransientCompileFailureReason, type CompileCardEffectResult } from './effectCompilerCore';

/**
 * Phase 9.4 — controlled pre-compile pipeline core.
 *
 * Pure, dependency-injected logic shared by the CLI wrapper
 * (`scripts/precompile-card-effects.ts`) and the tests. It NEVER runs the
 * whole 2,000-card catalog automatically: the default batch is small
 * (`limit = 10`), already-VERIFIED_WORKING cards are skipped, targets are
 * deduplicated by printId + normalized mainEffect hash, and every result is
 * stored through the Phase 9.4 hybrid cache — which can only ever record
 * COMPILE_CANDIDATE / COMPILED_UNVERIFIED / NEEDS_MANUAL, never
 * AUTO_VERIFIED or VERIFIED_WORKING.
 */

export const DEFAULT_PRECOMPILE_LIMIT = 10;
export const DEFAULT_PRECOMPILE_DELAY_MS = 1_000;
export const DEFAULT_PRECOMPILE_CONCURRENCY = 1;

export interface PrecompileTarget {
  card: Card;
  printId: string;
  effectText: string;
  effectHash: string;
  cacheKey: string;
}

export interface PrecompileDeps {
  /** Loads the full card catalog (cards_clean.json). */
  loadCatalog(): Card[];
  /**
   * Compile attempt for one card. Injected so tests run without Gemini and
   * the CLI binds the real shared compile core.
   */
  compile(card: Card, effectText: string): Promise<CompileCardEffectResult>;
  now?(): string;
}

export interface PrecompileOptions {
  /** Maximum cards compiled per run. Default 10 — never the whole catalog. */
  limit?: number;
  /** Compile only these printIds (still filtered/deduplicated like everything else). */
  printIds?: string[];
  /** List targets and cache hits without calling the compiler. */
  dryRun?: boolean;
  /** Delay in ms before each compile start (rate limiting). Default 1000. */
  delayMs?: number;
  /** Parallel compile attempts. Default 1. */
  concurrency?: number;
  /** Entries completed by a previous interrupted run (--resume). */
  checkpoint?: Record<string, EffectCacheEntry>;
  /** Entries from an existing precompiled artifact, treated as cache hits. */
  artifactEntries?: Record<string, EffectCacheEntry>;
  /** Model identifier — part of the composite cache key. */
  modelId: string;
  /** Called after every completed card so the CLI can persist the checkpoint. */
  onProgress?(checkpoint: Record<string, EffectCacheEntry>): void;
}

export interface PrecompileReport {
  dryRun: boolean;
  modelId: string;
  context: EffectCacheVersionContext;
  catalogSize: number;
  verifiedWorkingSkipped: number;
  noEffectTextSkipped: number;
  duplicatesRemoved: number;
  printIdFilteredOut: number;
  targets: Array<{ printId: string; cacheKey: string; effectHash: string }>;
  cacheHits: Array<{ printId: string; cacheKey: string; status: EffectCacheEntry['status'] }>;
  checkpointResumed: number;
  compiled: number;
  compiledUnverified: number;
  needsManual: number;
  transientFailures: Array<{ printId: string; reason: string }>;
  entries: Record<string, EffectCacheEntry>;
  checkpoint: Record<string, EffectCacheEntry>;
}

/** Selects pre-compile targets: not VERIFIED_WORKING, has effect text, deduplicated. */
export function selectPrecompileTargets(
  catalog: Card[],
  context: EffectCacheVersionContext,
  printIds?: string[]
): {
  targets: PrecompileTarget[];
  verifiedWorkingSkipped: number;
  noEffectTextSkipped: number;
  duplicatesRemoved: number;
  printIdFilteredOut: number;
} {
  const requested = printIds && printIds.length > 0 ? new Set(printIds) : null;
  const targets: PrecompileTarget[] = [];
  const seen = new Set<string>();
  let verifiedWorkingSkipped = 0;
  let noEffectTextSkipped = 0;
  let duplicatesRemoved = 0;
  let printIdFilteredOut = 0;

  for (const card of catalog) {
    if (requested && !requested.has(card.printId)) continue;
    // Phase 9 rule: never re-compile cards the deterministic adapter already
    // executes completely (VERIFIED_WORKING per classifyCard()).
    if (classifyCard(card).status === 'VERIFIED_WORKING') {
      verifiedWorkingSkipped += 1;
      continue;
    }
    const effectText = normalizeCardText(card.mainEffect ?? '');
    if (!effectText) {
      noEffectTextSkipped += 1;
      continue;
    }
    const effectHash = mainEffectSha256(effectText);
    const cacheKey = buildCacheKey({ printId: card.printId, mainEffect: effectText, context });
    // Deduplicate by printId + content hash: identical rows compile once, and
    // the same printId with DIFFERENT text stays a separate target because its
    // hash (and therefore its cache key) differs.
    const dedupeKey = `${card.printId}:${effectHash}`;
    if (seen.has(dedupeKey)) {
      duplicatesRemoved += 1;
      continue;
    }
    seen.add(dedupeKey);
    targets.push({ card, printId: card.printId, effectText, effectHash, cacheKey });
  }

  if (requested) {
    const found = new Set(targets.map(target => target.printId));
    printIdFilteredOut = [...requested].filter(printId => !found.has(printId)).length;
  }

  return { targets, verifiedWorkingSkipped, noEffectTextSkipped, duplicatesRemoved, printIdFilteredOut };
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

export async function runPrecompile(deps: PrecompileDeps, options: PrecompileOptions): Promise<PrecompileReport> {
  const limit = Math.max(1, options.limit ?? DEFAULT_PRECOMPILE_LIMIT);
  const delayMs = options.delayMs ?? DEFAULT_PRECOMPILE_DELAY_MS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_PRECOMPILE_CONCURRENCY);
  const context = currentCacheVersionContext(options.modelId);
  const now = deps.now ?? ((): string => new Date().toISOString());

  const catalog = deps.loadCatalog();
  const selection = selectPrecompileTargets(catalog, context, options.printIds);

  // Seed the re-validating cache with the existing artifact and the previous
  // run's checkpoint. Every seeded entry is re-validated by EffectCache.get()
  // (Zod schema + hash + versions) before it may count as a hit.
  const store = new InMemoryLruEffectCacheStore();
  for (const entry of Object.values(options.artifactEntries ?? {})) store.set(entry.key, entry);
  for (const entry of Object.values(options.checkpoint ?? {})) store.set(entry.key, entry);
  const cache = new EffectCache(store);

  const entries: Record<string, EffectCacheEntry> = {};
  const checkpoint: Record<string, EffectCacheEntry> = {};
  const cacheHits: PrecompileReport['cacheHits'] = [];
  const transientFailures: PrecompileReport['transientFailures'] = [];
  let checkpointResumed = 0;
  const pending: PrecompileTarget[] = [];

  for (const target of selection.targets) {
    const lookup = cache.get(target.printId, target.effectText, context);
    if (lookup.hit) {
      const entry = lookup.entry;
      entries[entry.key] = entry;
      checkpoint[entry.key] = entry;
      cacheHits.push({ printId: target.printId, cacheKey: target.cacheKey, status: entry.status });
      if (options.checkpoint?.[target.cacheKey]) checkpointResumed += 1;
      continue;
    }
    pending.push(target);
  }

  const bounded = pending.slice(0, limit);

  if (!options.dryRun) {
    let nextIndex = 0;
    let lastStart = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < bounded.length) {
        const index = nextIndex;
        nextIndex += 1;
        const target = bounded[index];
        const wait = Math.max(0, lastStart + delayMs - Date.now());
        if (wait > 0) await sleep(wait);
        lastStart = Date.now();
        const result = await deps.compile(target.card, target.effectText);
        if (result.ok && result.ast) {
          const entry = cache.putCompile({
            printId: target.printId,
            mainEffect: target.effectText,
            context,
            ast: result.ast,
            fullySupported: result.fullySupported === true,
            compiledAt: now()
          });
          entries[entry.key] = entry;
          checkpoint[entry.key] = entry;
        } else {
          const stored = cache.putFailure({
            printId: target.printId,
            mainEffect: target.effectText,
            context,
            reasons: [result.reason ?? 'UNKNOWN_ERROR'],
            compiledAt: now()
          });
          if (stored.stored && stored.entry) {
            entries[stored.entry.key] = stored.entry;
            checkpoint[stored.entry.key] = stored.entry;
          } else {
            // Transient API failure: NOT cached, NOT checkpointed — the next
            // run retries this card (Phase 9 cache rule).
            transientFailures.push({ printId: target.printId, reason: result.reason });
          }
        }
        options.onProgress?.(checkpoint);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, bounded.length) }, worker));
  }

  const storedEntries = Object.values(entries);

  return {
    dryRun: options.dryRun ?? false,
    modelId: options.modelId,
    context,
    catalogSize: catalog.length,
    verifiedWorkingSkipped: selection.verifiedWorkingSkipped,
    noEffectTextSkipped: selection.noEffectTextSkipped,
    duplicatesRemoved: selection.duplicatesRemoved,
    printIdFilteredOut: selection.printIdFilteredOut,
    targets: selection.targets.map(target => ({ printId: target.printId, cacheKey: target.cacheKey, effectHash: target.effectHash })),
    cacheHits,
    checkpointResumed,
    compiled: storedEntries.filter(entry => entry.status === 'COMPILE_CANDIDATE').length,
    compiledUnverified: storedEntries.filter(entry => entry.status === 'COMPILED_UNVERIFIED').length,
    needsManual: storedEntries.filter(entry => entry.status === 'NEEDS_MANUAL').length,
    transientFailures,
    entries,
    checkpoint
  };
}
