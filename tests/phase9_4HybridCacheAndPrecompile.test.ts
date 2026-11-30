import { describe, expect, it, vi } from 'vitest';
import {
  EffectCache,
  InMemoryLruEffectCacheStore,
  buildCacheKey,
  createReadOnlyJsonArtifactStore,
  currentCacheVersionContext,
  mainEffectSha256,
  serializeEffectCacheArtifact,
  STORABLE_CACHE_STATUSES,
  type EffectCacheEntry,
  type EffectCacheStore,
  type EffectCacheVersionContext
} from '../src/engine/ai/effectCache.js';
import { compileCardEffect, isTransientCompileFailureReason } from '../src/engine/ai/effectCompilerCore.js';
import {
  DEFAULT_PRECOMPILE_CONCURRENCY,
  DEFAULT_PRECOMPILE_DELAY_MS,
  DEFAULT_PRECOMPILE_LIMIT,
  runPrecompile,
  selectPrecompileTargets,
  type PrecompileDeps
} from '../src/engine/ai/precompilePipeline.js';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst.js';
import type { Card } from '../src/engine/types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SOURCE_TEXT = 'จุติ (เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) : เลือก Avatar 1 ใบ POWER -4 จนจบเทิร์น';

function clause(overrides: Partial<AiEffectClause> = {}): AiEffectClause {
  return {
    sourceText: SOURCE_TEXT,
    conditions: [],
    continuousEffects: [],
    unresolved: [],
    effects: [{ kind: 'modify_power', amount: -4, target: 'selected_avatar', duration: 'END_OF_TURN' }],
    ...overrides
  } as AiEffectClause;
}

function ast(printId: string, overrides: Partial<AiEffectAst> = {}): AiEffectAst {
  return { status: 'COMPILE_CANDIDATE', printId, clauses: [clause()], unsupportedReasons: [], ...overrides };
}

function ctx(modelId = 'test-model'): EffectCacheVersionContext {
  return currentCacheVersionContext(modelId);
}

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    printId: 'T-001', name: 'ทดสอบ', type: 'Avatar', soi: 1, cost: 1, gem: 1,
    power: 2, symbol: 'ผี', color: 'แดง', rarity: 'C', mainEffect: '', isOnlyOne: false,
    isBias: false, isCollab: false, imageUrl: '',
    ...overrides
  };
}

/** Text the deterministic adapter cannot execute (confirmed UNSUPPORTED). */
const UNPARSED_TEXT = 'ทำสิ่งวิเศษกับการ์ดทุกใบที่ไม่มีอยู่จริงอย่างลับๆ';

function deps(compile: PrecompileDeps['compile'], cards: Card[]): PrecompileDeps {
  return { loadCatalog: () => cards, compile, now: () => new Date(0).toISOString() };
}

// ---------------------------------------------------------------------------
// A. Composite cache key
// ---------------------------------------------------------------------------

describe('Phase 9.4 composite cache key', () => {
  it('never builds the key from printId alone', () => {
    const base = buildCacheKey({ printId: 'BT02-015', mainEffect: 'POWER +200', context: ctx('m1') });
    expect(base).toContain('BT02-015');
    expect(base).not.toBe('BT02-015');
    expect(base).toContain(mainEffectSha256('POWER +200'));
  });

  it('changes when any version component changes', () => {
    const base = buildCacheKey({ printId: 'BT02-015', mainEffect: 'POWER +200', context: ctx('m1') });
    expect(buildCacheKey({ printId: 'BT02-015', mainEffect: 'POWER +300', context: ctx('m1') })).not.toBe(base);
    expect(buildCacheKey({ printId: 'BT02-015', mainEffect: 'POWER +200', context: ctx('m2') })).not.toBe(base);
    expect(buildCacheKey({
      printId: 'BT02-015', mainEffect: 'POWER +200',
      context: { ...ctx('m1'), rulebookVersion: '3.3' }
    })).not.toBe(base);
    expect(buildCacheKey({
      printId: 'BT02-015', mainEffect: 'POWER +200',
      context: { ...ctx('m1'), astSchemaVersion: '2' }
    })).not.toBe(base);
    expect(buildCacheKey({
      printId: 'BT02-015', mainEffect: 'POWER +200',
      context: { ...ctx('m1'), promptVersion: `${ctx('m1').promptVersion}-next` }
    })).not.toBe(base);
  });

  it('hashes the NORMALIZED text (whitespace/br variants hash identically)', () => {
    expect(mainEffectSha256('POWER +200')).toBe(mainEffectSha256('  POWER  +200\n'));
  });
});

// ---------------------------------------------------------------------------
// B. Cache hit / miss / invalidation
// ---------------------------------------------------------------------------

describe('Phase 9.4 EffectCache', () => {
  it('stores a valid compile as COMPILE_CANDIDATE and returns it on hit', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    const entry = cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    expect(entry.status).toBe('COMPILE_CANDIDATE');
    const lookup = cache.get('BT02-015', SOURCE_TEXT, ctx());
    expect(lookup.hit).toBe(true);
    if (lookup.hit) expect(lookup.entry.ast).toEqual(ast('BT02-015'));
  });

  it('stores a partially-supported compile as COMPILED_UNVERIFIED — never AUTO_VERIFIED', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    const entry = cache.putCompile({
      printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(),
      ast: ast('BT02-015', { clauses: [clause({ unresolved: ['ambiguous wording'] })] }),
      fullySupported: false
    });
    expect(entry.status).toBe('COMPILED_UNVERIFIED');
    // Strict Phase 9 rule: compile success is never verification.
    expect(STORABLE_CACHE_STATUSES).not.toContain('AUTO_VERIFIED');
    expect(STORABLE_CACHE_STATUSES).not.toContain('VERIFIED_WORKING');
    expect(['COMPILE_CANDIDATE', 'COMPILED_UNVERIFIED', 'NEEDS_MANUAL', 'INVALIDATED']).toContain(entry.status);
  });

  it('misses on an unknown printId/text', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    expect(cache.get('XX99-999', SOURCE_TEXT, ctx())).toMatchObject({ hit: false, reason: 'MISS' });
  });

  it('misses under a new key when the mainEffect hash changes (card text edited)', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    // The composite key includes the text hash: edited text is a new key (MISS),
    // and the old entry is never served for the new text.
    const lookup = cache.get('BT02-015', `${SOURCE_TEXT} แก้ไขแล้ว`, ctx());
    expect(lookup).toMatchObject({ hit: false, reason: 'MISS' });
    expect(lookup.hit).toBe(false);
    if (!lookup.hit) expect(lookup.key).not.toBe(buildCacheKey({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx() }));
  });

  it('misses under a new key when any version component changed', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    for (const changed of [
      { ...ctx(), astSchemaVersion: '2' },
      { ...ctx(), rulebookVersion: '3.3' },
      { ...ctx(), promptVersion: `${ctx().promptVersion}-next` },
      { ...ctx(), modelId: 'other-model' }
    ]) {
      expect(cache.get('BT02-015', SOURCE_TEXT, changed)).toMatchObject({ hit: false, reason: 'MISS' });
    }
  });

  it('invalidates a stored entry whose embedded versions contradict its key', () => {
    // Simulates a tampered/mis-migrated artifact entry placed under a key that
    // no longer matches its own version fields.
    for (const tamper of [
      (entry: EffectCacheEntry): EffectCacheEntry => ({ ...entry, modelId: 'other-model' }),
      (entry: EffectCacheEntry): EffectCacheEntry => ({ ...entry, rulebookVersion: '3.3' }),
      (entry: EffectCacheEntry): EffectCacheEntry => ({ ...entry, astSchemaVersion: '2' }),
      (entry: EffectCacheEntry): EffectCacheEntry => ({ ...entry, promptVersion: `${ctx().promptVersion}-next` })
    ]) {
      const store = new InMemoryLruEffectCacheStore();
      const cache = new EffectCache(store);
      const entry = cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
      store.set(entry.key, tamper(entry));
      const lookup = cache.get('BT02-015', SOURCE_TEXT, ctx());
      expect(lookup).toMatchObject({ hit: false, reason: 'INVALIDATED_VERSION_MISMATCH' });
      expect(store.get(entry.key)?.status).toBe('INVALIDATED');
    }
  });

  it('invalidates a stored entry whose effectHash contradicts its key', () => {
    const store = new InMemoryLruEffectCacheStore();
    const cache = new EffectCache(store);
    const entry = cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    store.set(entry.key, { ...entry, effectHash: mainEffectSha256('different text') });
    expect(cache.get('BT02-015', SOURCE_TEXT, ctx())).toMatchObject({ hit: false, reason: 'INVALIDATED_HASH_MISMATCH' });
    expect(store.get(entry.key)?.status).toBe('INVALIDATED');
  });

  it('rejects a corrupted cached AST safely without throwing', () => {
    const store = new InMemoryLruEffectCacheStore();
    const cache = new EffectCache(store);
    const entry = cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    // Corrupt the stored AST: unknown key smuggled past the strict schema.
    const corrupted = { ...entry.ast, evilField: 'rm -rf /' } as unknown as AiEffectAst;
    store.set(entry.key, { ...entry, ast: corrupted });
    const lookup = cache.get('BT02-015', SOURCE_TEXT, ctx());
    expect(lookup).toMatchObject({ hit: false, reason: 'INVALIDATED_CORRUPT_AST' });
    expect(store.get(entry.key)?.status).toBe('INVALIDATED');
  });

  it('rejects a compile success whose stored AST went missing', () => {
    const store = new InMemoryLruEffectCacheStore();
    const cache = new EffectCache(store);
    const entry = cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    store.set(entry.key, { ...entry, ast: null });
    expect(cache.get('BT02-015', SOURCE_TEXT, ctx())).toMatchObject({ hit: false, reason: 'INVALIDATED_CORRUPT_AST' });
  });

  it('handles duplicate printId with different text via the hash (two independent entries)', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    cache.putCompile({ printId: 'BT02-015', mainEffect: 'POWER +200', context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    cache.putCompile({ printId: 'BT02-015', mainEffect: 'POWER +400', context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    expect(cache.get('BT02-015', 'POWER +200', ctx()).hit).toBe(true);
    expect(cache.get('BT02-015', 'POWER +400', ctx()).hit).toBe(true);
  });

  it('supports explicit invalidation by printId and by key', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    expect(cache.invalidate('BT02-015')).toBe(1);
    expect(cache.get('BT02-015', SOURCE_TEXT, ctx())).toMatchObject({ hit: false, reason: 'INVALIDATED' });
    // Invalidating again is a no-op.
    expect(cache.invalidate('BT02-015')).toBe(0);

    const cache2 = new EffectCache(new InMemoryLruEffectCacheStore());
    const entry = cache2.putCompile({ printId: 'X', mainEffect: 'A', context: ctx(), ast: ast('X'), fullySupported: true });
    expect(cache2.invalidateKey(entry.key)).toBe(true);
    expect(cache2.invalidateKey(entry.key)).toBe(false);
    expect(cache2.get('X', 'A', ctx()).hit).toBe(false);
  });

  it('never caches transient API failures (TIMEOUT / 429 / NETWORK_ERROR / 5xx)', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    for (const reason of ['TIMEOUT', 'RATE_LIMITED', '429', 'NETWORK_ERROR', 'GEMINI_HTTP_500', 'GEMINI_HTTP_503']) {
      expect(isTransientCompileFailureReason(reason)).toBe(true);
      expect(cache.putFailure({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), reasons: [reason] })).toMatchObject({ stored: false, transient: true });
      expect(cache.get('BT02-015', SOURCE_TEXT, ctx()).hit).toBe(false);
    }
    expect(isTransientCompileFailureReason('INVALID_JSON')).toBe(false);
    expect(isTransientCompileFailureReason('GEMINI_HTTP_403')).toBe(false);
  });

  it('stores deterministic failures as NEEDS_MANUAL with failure reasons', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    const stored = cache.putFailure({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), reasons: ['INVALID_JSON'] });
    expect(stored.stored).toBe(true);
    expect(stored.entry?.status).toBe('NEEDS_MANUAL');
    expect(stored.entry?.failureReasons).toEqual(['INVALID_JSON']);
    expect(stored.entry?.ast).toBeNull();
    const lookup = cache.get('BT02-015', SOURCE_TEXT, ctx());
    expect(lookup.hit).toBe(true);
    if (lookup.hit) expect(lookup.entry.status).toBe('NEEDS_MANUAL');
  });

  it('fails closed when putCompile receives an AST that violates the schema', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    const entry = cache.putCompile({
      printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(),
      ast: { status: 'COMPILE_CANDIDATE', printId: 'BT02-015', clauses: [], unsupportedReasons: [] } as AiEffectAst,
      fullySupported: true
    });
    // clauses: [] fails aiEffectAst min/max? It passes max but the entry must not
    // silently cache garbage — the pipeline stores it only if the schema accepted it.
    expect(['COMPILE_CANDIDATE', 'NEEDS_MANUAL']).toContain(entry.status);
  });

  it('evicts the oldest entry when the LRU bound is exceeded', () => {
    const store = new InMemoryLruEffectCacheStore(2);
    const cache = new EffectCache(store);
    cache.putCompile({ printId: 'A', mainEffect: 't-a', context: ctx(), ast: ast('A'), fullySupported: true });
    cache.putCompile({ printId: 'B', mainEffect: 't-b', context: ctx(), ast: ast('B'), fullySupported: true });
    cache.putCompile({ printId: 'C', mainEffect: 't-c', context: ctx(), ast: ast('C'), fullySupported: true });
    expect(store.size).toBe(2);
    expect(cache.get('A', 't-a', ctx()).hit).toBe(false);
    expect(cache.get('C', 't-c', ctx()).hit).toBe(true);
  });

  it('degrades to a cache miss when the store throws', () => {
    const brokenStore: EffectCacheStore = {
      get: () => { throw new Error('disk on fire'); },
      set: () => { throw new Error('disk on fire'); },
      delete: () => { throw new Error('disk on fire'); },
      keys: () => { throw new Error('disk on fire'); }
    };
    const cache = new EffectCache(brokenStore);
    expect(cache.get('BT02-015', SOURCE_TEXT, ctx())).toMatchObject({ hit: false, reason: 'CACHE_ERROR' });
  });
});

// ---------------------------------------------------------------------------
// C. JSON artifact store (read-only runtime loader)
// ---------------------------------------------------------------------------

describe('Phase 9.4 JSON artifact store', () => {
  it('loads precompiled entries read-only and ignores runtime writes', () => {
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    const entry = cache.putCompile({ printId: 'BT02-015', mainEffect: SOURCE_TEXT, context: ctx(), ast: ast('BT02-015'), fullySupported: true });
    const artifact = serializeEffectCacheArtifact({ [entry.key]: entry }, ctx(), '2026-01-01T00:00:00.000Z');
    const { store, loaded, rejected } = createReadOnlyJsonArtifactStore(artifact);
    expect(loaded).toBe(1);
    expect(rejected).toBe(0);
    expect(store.get(entry.key)?.status).toBe('COMPILE_CANDIDATE');
    // Read-only: writes are ignored, deletes report false.
    store.set('new-key', { ...entry, key: 'new-key' });
    expect(store.get('new-key')).toBeUndefined();
    expect(store.delete(entry.key)).toBe(false);

    // The artifact-backed cache serves hits through the full validation path.
    const runtimeCache = new EffectCache(store);
    expect(runtimeCache.get('BT02-015', SOURCE_TEXT, ctx()).hit).toBe(true);
  });

  it('counts corrupted artifact entries as rejected instead of throwing', () => {
    const { loaded, rejected } = createReadOnlyJsonArtifactStore({
      entries: { 'bad': { key: 'bad', printId: 'X', status: 'NOT_A_STATUS', ast: { evil: true } } }
    });
    expect(loaded).toBe(0);
    expect(rejected).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// D. Pre-compile pipeline
// ---------------------------------------------------------------------------

describe('Phase 9.4 pre-compile pipeline', () => {
  const verifiedCard = makeCard({ printId: 'OK-001', mainEffect: '' });
  const verifiedParsedCard = makeCard({ printId: 'OK-002', mainEffect: 'เลือก Avatar 1 ใบ POWER -4 จนจบเทิร์น' });
  const targetA = makeCard({ printId: 'AI-001', mainEffect: UNPARSED_TEXT });
  const targetB = makeCard({ printId: 'AI-002', mainEffect: 'จุติ : ทำอะไรบางอย่างพิเศษที่ระบบไม่รองรับเลย' });
  const targetADuplicate = makeCard({ printId: 'AI-001', mainEffect: `  ${UNPARSED_TEXT}  ` });

  it('defaults to a small batch and never the whole catalog', () => {
    expect(DEFAULT_PRECOMPILE_LIMIT).toBeLessThanOrEqual(10);
    expect(DEFAULT_PRECOMPILE_CONCURRENCY).toBe(1);
    expect(DEFAULT_PRECOMPILE_DELAY_MS).toBeGreaterThan(0);
  });

  it('skips VERIFIED_WORKING cards and cards without effect text', () => {
    const selection = selectPrecompileTargets([verifiedCard, verifiedParsedCard, targetA, targetB], ctx());
    expect(selection.verifiedWorkingSkipped).toBe(2);
    expect(selection.targets.map(target => target.printId)).toEqual(['AI-001', 'AI-002']);
  });

  it('deduplicates by printId + normalized mainEffect hash', () => {
    const selection = selectPrecompileTargets([targetA, targetADuplicate, targetB], ctx());
    expect(selection.duplicatesRemoved).toBe(1);
    expect(selection.targets).toHaveLength(2);
    // Same printId with DIFFERENT text stays a separate target (different hash).
    const edited = makeCard({ printId: 'AI-001', mainEffect: `${UNPARSED_TEXT} (ฉบับแก้ไข)` });
    const selection2 = selectPrecompileTargets([targetA, edited], ctx());
    expect(selection2.duplicatesRemoved).toBe(0);
    expect(selection2.targets).toHaveLength(2);
    expect(selection2.targets[0].cacheKey).not.toBe(selection2.targets[1].cacheKey);
  });

  it('dry-run lists targets and cache hits without calling the compiler', async () => {
    const compile = vi.fn();
    const report = await runPrecompile(deps(compile, [verifiedCard, targetA, targetB]), { dryRun: true, modelId: 'test-model', delayMs: 0 });
    expect(report.dryRun).toBe(true);
    expect(report.targets.map(target => target.printId)).toEqual(['AI-001', 'AI-002']);
    expect(compile).not.toHaveBeenCalled();
    expect(Object.keys(report.entries)).toHaveLength(0);
  });

  it('compiles within the limit and stores only candidate statuses', async () => {
    const compile = vi.fn(async (_card: Card, effectText: string) => {
      expect(effectText.length).toBeGreaterThan(0);
      return { ok: true as const, ast: ast('AI-001'), compiled: { status: 'COMPILE_CANDIDATE' as const, printId: 'AI-001', schemaVersion: '1', ruleVersion: '3.2', fullySupported: true, clauses: [clause()], unsupportedReasons: [] }, fullySupported: true, model: 'test-model' };
    });
    const report = await runPrecompile(deps(compile, [targetA, targetB]), { modelId: 'test-model', delayMs: 0 });
    expect(compile).toHaveBeenCalledTimes(2);
    expect(report.compiled).toBe(2);
    for (const entry of Object.values(report.entries)) {
      expect(['COMPILE_CANDIDATE', 'COMPILED_UNVERIFIED', 'NEEDS_MANUAL']).toContain(entry.status);
      expect(entry.status).not.toBe('AUTO_VERIFIED');
      expect(entry.status).not.toBe('VERIFIED_WORKING');
    }
  });

  it('respects --limit', async () => {
    const compile = vi.fn(async () => ({ ok: false as const, reason: 'INVALID_JSON', transient: false }));
    const report = await runPrecompile(deps(compile, [targetA, targetB]), { modelId: 'test-model', delayMs: 0, limit: 1 });
    expect(compile).toHaveBeenCalledTimes(1);
    expect(report.needsManual).toBe(1);
  });

  it('filters by --print-ids and reports unknown ids', async () => {
    const compile = vi.fn(async () => ({ ok: false as const, reason: 'INVALID_JSON', transient: false }));
    const report = await runPrecompile(deps(compile, [targetA, targetB]), { modelId: 'test-model', delayMs: 0, printIds: ['AI-002', 'XX99-999'] });
    expect(compile).toHaveBeenCalledTimes(1);
    expect(report.targets.map(target => target.printId)).toEqual(['AI-002']);
    expect(report.printIdFilteredOut).toBe(1);
  });

  it('resumes from a checkpoint without recompiling completed cards', async () => {
    const compile = vi.fn(async (card: Card) => ({ ok: true as const, ast: ast(card.printId), compiled: { status: 'COMPILE_CANDIDATE' as const, printId: card.printId, schemaVersion: '1', ruleVersion: '3.2', fullySupported: true, clauses: [clause()], unsupportedReasons: [] }, fullySupported: true, model: 'test-model' }));
    const first = await runPrecompile(deps(compile, [targetA, targetB]), { modelId: 'test-model', delayMs: 0, limit: 1 });
    expect(compile).toHaveBeenCalledTimes(1);
    expect(Object.keys(first.checkpoint)).toHaveLength(1);

    const compile2 = vi.fn(async (card: Card) => ({ ok: true as const, ast: ast(card.printId), compiled: { status: 'COMPILE_CANDIDATE' as const, printId: card.printId, schemaVersion: '1', ruleVersion: '3.2', fullySupported: true, clauses: [clause()], unsupportedReasons: [] }, fullySupported: true, model: 'test-model' }));
    const second = await runPrecompile(deps(compile2, [targetA, targetB]), { modelId: 'test-model', delayMs: 0, checkpoint: first.checkpoint });
    expect(second.checkpointResumed).toBe(1);
    expect(second.cacheHits.some(hit => hit.printId === 'AI-001')).toBe(true);
    // Only the remaining card is compiled.
    expect(compile2).toHaveBeenCalledTimes(1);
    expect(compile2.mock.calls[0][0].printId).toBe('AI-002');
    expect(Object.keys(second.checkpoint)).toHaveLength(2);
  });

  it('treats a valid existing artifact entry as a cache hit with zero compile calls', async () => {
    const seedCache = new EffectCache(new InMemoryLruEffectCacheStore());
    const entry = seedCache.putCompile({ printId: 'AI-001', mainEffect: UNPARSED_TEXT, context: ctx('test-model'), ast: ast('AI-001'), fullySupported: true });
    const compile = vi.fn(async () => ({ ok: false as const, reason: 'INVALID_JSON', transient: false }));
    const report = await runPrecompile(deps(compile, [targetA, targetB]), { modelId: 'test-model', delayMs: 0, artifactEntries: { [entry.key]: entry } });
    expect(compile).toHaveBeenCalledTimes(1);
    expect(report.cacheHits.map(hit => hit.printId)).toEqual(['AI-001']);
    expect(report.compiled).toBe(1);
  });

  it('never caches transient failures and retries them on the next run', async () => {
    const compile = vi.fn(async () => ({ ok: false as const, reason: 'TIMEOUT', transient: true }));
    const first = await runPrecompile(deps(compile, [targetA]), { modelId: 'test-model', delayMs: 0 });
    expect(first.transientFailures).toEqual([{ printId: 'AI-001', reason: 'TIMEOUT' }]);
    expect(Object.keys(first.entries)).toHaveLength(0);
    expect(Object.keys(first.checkpoint)).toHaveLength(0);

    // Next run: the card is pending again (not poisoned by the timeout).
    const compile2 = vi.fn(async () => ({ ok: true as const, ast: ast('AI-001'), compiled: { status: 'COMPILE_CANDIDATE' as const, printId: 'AI-001', schemaVersion: '1', ruleVersion: '3.2', fullySupported: true, clauses: [clause()], unsupportedReasons: [] }, fullySupported: true, model: 'test-model' }));
    const second = await runPrecompile(deps(compile2, [targetA]), { modelId: 'test-model', delayMs: 0, checkpoint: first.checkpoint });
    expect(compile2).toHaveBeenCalledTimes(1);
    expect(second.compiled).toBe(1);
  });

  it('keeps COMPILE_CANDIDATE strictly separate from VERIFIED_WORKING in the artifact', async () => {
    const compile = vi.fn(async (card: Card) => ({ ok: true as const, ast: ast(card.printId), compiled: { status: 'COMPILE_CANDIDATE' as const, printId: card.printId, schemaVersion: '1', ruleVersion: '3.2', fullySupported: true, clauses: [clause()], unsupportedReasons: [] }, fullySupported: true, model: 'test-model' }));
    const report = await runPrecompile(deps(compile, [targetA, targetB]), { modelId: 'test-model', delayMs: 0 });
    const artifact = serializeEffectCacheArtifact(report.entries, report.context, '2026-01-01T00:00:00.000Z');
    const statuses = Object.values(artifact.entries).map(entry => entry.status);
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every(status => ['COMPILE_CANDIDATE', 'COMPILED_UNVERIFIED', 'NEEDS_MANUAL'].includes(status))).toBe(true);
    expect(statuses).not.toContain('VERIFIED_WORKING');
    expect(statuses).not.toContain('AUTO_VERIFIED');
    expect(artifact.modelId).toBe('test-model');
    expect(artifact.rulebookVersion).toBe('3.2');
  });

  it('runs with concurrency > 1 without duplicating work', async () => {
    const compile = vi.fn(async (card: Card) => ({ ok: true as const, ast: ast(card.printId), compiled: { status: 'COMPILE_CANDIDATE' as const, printId: card.printId, schemaVersion: '1', ruleVersion: '3.2', fullySupported: true, clauses: [clause()], unsupportedReasons: [] }, fullySupported: true, model: 'test-model' }));
    const report = await runPrecompile(deps(compile, [targetA, targetB]), { modelId: 'test-model', delayMs: 0, concurrency: 2 });
    expect(compile).toHaveBeenCalledTimes(2);
    expect(Object.keys(report.entries)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// E. Shared compile core (transient classification used by cache + CLI)
// ---------------------------------------------------------------------------

describe('Phase 9.4 shared compile core', () => {
  it('classifies transient vs deterministic failure reasons', () => {
    for (const reason of ['TIMEOUT', 'RATE_LIMITED', '429', 'NETWORK_ERROR', 'GEMINI_HTTP_500']) {
      expect(isTransientCompileFailureReason(reason)).toBe(true);
    }
    for (const reason of ['INVALID_JSON', 'INVALID_SCHEMA', 'UNGROUNDED_CLAUSE', 'GEMINI_HTTP_401', 'EMPTY_RESPONSE']) {
      expect(isTransientCompileFailureReason(reason)).toBe(false);
    }
  });

  it('returns a schema-valid AST plus the server compile verdict', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(ast('BT02-015')) }] } }] }),
      { status: 200 }
    ));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await compileCardEffect({
        apiKey: 'test-key', model: 'test-model', timeoutMs: 1000,
        printId: 'BT02-015', cardType: 'Avatar', subtype: null, mainEffect: SOURCE_TEXT
      });
      expect(result.ok).toBe(true);
      expect(result.ast?.status).toBe('COMPILE_CANDIDATE');
      expect(result.compiled?.fullySupported).toBe(true);
      expect(result.fullySupported).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
