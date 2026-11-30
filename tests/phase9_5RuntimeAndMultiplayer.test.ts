import { describe, expect, it, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  attemptRuntimeCardResolution,
  clearRuntimeExecutionMode,
  getRuntimeEffectCache,
  peekRuntimeCompileStatus,
  resetRuntimeFallbackForTests,
  setRuntimeExecutionMode,
  shouldAttemptAiResolution,
  thaiFallbackReason,
  RUNTIME_CACHE_MODEL_ID,
  type RuntimeCompileResponse
} from '../src/engine/ai/runtimeFallback.js';
import { EffectCache, InMemoryLruEffectCacheStore, currentCacheVersionContext, mainEffectSha256 } from '../src/engine/ai/effectCache.js';
import { sha256Hex } from '../src/engine/ai/sha256.js';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst.js';
import {
  areAiContinuousEffectsWellFormed,
  decodeNetMessage,
  encodeNetMessage,
  isGameStateValidForSync,
  isLegalGameStateSync,
  isReactionCommandCurrent
} from '../src/engine/multiplayer.js';
import type { Card, CardInstance, ContinuousPowerEffect, GameState, PlayerState } from '../src/engine/types.js';

// ---------------------------------------------------------------------------
// Fixtures (engine states follow the Phase 9.3 test builders)
// ---------------------------------------------------------------------------

let instanceCounter = 0;

function makeCard(overrides: Partial<Card> = {}): Card {
  instanceCounter += 1;
  return {
    printId: `T-${instanceCounter}`, name: 'ทดสอบ', type: 'Avatar', soi: 1, cost: 1, gem: 1,
    power: 2, symbol: 'ผี', color: 'แดง', rarity: 'C', mainEffect: '', isOnlyOne: false,
    isBias: false, isCollab: false, imageUrl: '',
    ...overrides
  };
}

function instance(card: Card, id: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId: id, card, ownerId, controllerId: ownerId, isRested: false, isFaceUp: true,
    attachedInstances: [], layerModifiers: [], ...overrides
  };
}

interface PlayerFixture {
  id: string;
  deck?: CardInstance[];
  hand?: CardInstance[];
  lifeDeck?: CardInstance[];
  avatarZone?: CardInstance[];
  constructZone?: CardInstance[];
  magicZone?: CardInstance[];
  hell?: CardInstance[];
}

function buildState(
  fixtures: PlayerFixture[],
  options: { landMagicZone?: CardInstance | null } = {}
): GameState {
  const players = Object.fromEntries(fixtures.map((fixture, index) => [fixture.id, {
    id: fixture.id, name: fixture.id, seat: index,
    deck: fixture.deck ?? [], hand: fixture.hand ?? [], lifeDeck: fixture.lifeDeck ?? [],
    avatarZone: fixture.avatarZone ?? [], constructZone: fixture.constructZone ?? [],
    magicZone: fixture.magicZone ?? [], hell: fixture.hell ?? [], darkDimension: [],
    isCritical: false, reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  }]));
  return {
    id: 'phase-9-5-test', mode: 'DUEL', playerOrder: fixtures.map(fixture => fixture.id),
    currentTurnPlayerIndex: 0, currentPhase: 'MAIN', turnNumber: 1, roundNumber: 1,
    players, landMagicZone: options.landMagicZone ?? null, eventLog: []
  };
}

function clause(overrides: Partial<AiEffectClause> & { sourceText: string }): AiEffectClause {
  return { conditions: [], effects: [], continuousEffects: [], unresolved: [], ...overrides } as AiEffectClause;
}

function ast(printId: string, clauses: AiEffectClause[]): AiEffectAst {
  return { status: 'COMPILE_CANDIDATE', printId, clauses, unsupportedReasons: [] };
}

/** A card text the deterministic parser cannot resolve (so the AI path is reachable). */
const UNPARSED_TEXT = 'ปลุกพลังต้องสามปฏิกูลจากนรกทั้งเจ็ดชั้น';

function unverifiedMagicCard(printId = 'BT-9501'): Card {
  return makeCard({ printId, type: 'Magic', subtype: 'Normal', mainEffect: UNPARSED_TEXT });
}

function seedCompileCandidate(cache: EffectCache, card: Card, astValue: AiEffectAst): void {
  cache.putCompile({
    printId: card.printId,
    mainEffect: card.mainEffect,
    context: currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID),
    ast: astValue,
    fullySupported: true
  });
}

// ---------------------------------------------------------------------------
// A. Runtime fallback pipeline
// ---------------------------------------------------------------------------

describe('Phase 9.5 runtime fallback pipeline', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  it('bypasses AI completely for VERIFIED_WORKING cards (zero fetch calls)', async () => {
    const vanilla = makeCard({ type: 'Magic', mainEffect: '' });
    expect(shouldAttemptAiResolution(vanilla)).toBe(false);
    const state = buildState([{ id: 'p1' }, { id: 'p2' }]);
    let fetchCalls = 0;
    const outcome = await attemptRuntimeCardResolution(state, instance(vanilla, 'm1', 'p1'), {
      actorId: 'p1',
      fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(outcome.outcome).toBe('SKIPPED');
    expect(fetchCalls).toBe(0);
    expect(outcome.state).toBe(state);
  });

  it('executes a cache-hit one-shot AST without any network call', async () => {
    const card = unverifiedMagicCard();
    const state = buildState([
      { id: 'p1', deck: [instance(makeCard(), 'deck-1', 'p1'), instance(makeCard(), 'deck-2', 'p1')] },
      { id: 'p2' }
    ]);
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    seedCompileCandidate(cache, card, ast(card.printId, [
      clause({ sourceText: UNPARSED_TEXT, effects: [{ kind: 'draw_self', count: 1 }] })
    ]));
    let fetchCalls = 0;
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1',
      cache,
      fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(outcome.outcome).toBe('EXECUTED');
    if (outcome.outcome === 'EXECUTED') {
      expect(outcome.source).toBe('CACHE');
      expect(outcome.kind).toBe('ONE_SHOT');
      expect(outcome.state.players['p1'].hand).toHaveLength(1);
      expect(outcome.state.players['p1'].deck).toHaveLength(1);
    }
    expect(fetchCalls).toBe(0);
    // A second attempt stays on the cache path.
    const second = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(second.outcome).toBe('EXECUTED');
    expect(fetchCalls).toBe(0);
  });

  it('on a cache miss calls /api/ai/resolve-card, executes, and populates the cache', async () => {
    const card = unverifiedMagicCard('BT-9502');
    const state = buildState([
      { id: 'p1', deck: [instance(makeCard(), 'deck-1', 'p1')] },
      { id: 'p2' }
    ]);
    let fetchCalls = 0;
    const compileResponse: RuntimeCompileResponse = {
      fallback: false,
      compile: {
        printId: card.printId, schemaVersion: '1', ruleVersion: '3.2',
        status: 'COMPILE_CANDIDATE', fullySupported: true,
        clauses: [clause({ sourceText: UNPARSED_TEXT, effects: [{ kind: 'mill_self', count: 1 }] })],
        unsupportedReasons: [], executionMode: 'AUTO_CANDIDATE'
      }
    };
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1',
      fetchCompile: async () => { fetchCalls += 1; return compileResponse; }
    });
    expect(outcome.outcome).toBe('EXECUTED');
    if (outcome.outcome === 'EXECUTED') {
      expect(outcome.source).toBe('NETWORK');
      expect(outcome.state.players['p1'].hell).toHaveLength(1);
    }
    expect(fetchCalls).toBe(1);
    const peek = peekRuntimeCompileStatus(card);
    expect(peek.status).toBe('COMPILE_CANDIDATE');
    // The populated cache now serves the same card without a network call.
    const second = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', fetchCompile: async () => { fetchCalls += 1; return compileResponse; }
    });
    expect(second.outcome).toBe('EXECUTED');
    expect(fetchCalls).toBe(1);
  });

  it('registers continuous auras on a Land Magic source and recomputes the board', async () => {
    const card = makeCard({ printId: 'BT-LAND', type: 'Magic', subtype: 'Land', mainEffect: UNPARSED_TEXT });
    const state = buildState([
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ], { landMagicZone: instance(card, 'land-1', 'p1') });
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    const aura: ContinuousPowerEffect = { layer: 2, powerMod: 100, targetController: 'ANY' };
    seedCompileCandidate(cache, card, ast(card.printId, [
      clause({ sourceText: UNPARSED_TEXT, continuousEffects: [aura] })
    ]));
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'land-1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => ({ fallback: true, reason: 'TIMEOUT' })
    });
    expect(outcome.outcome).toBe('EXECUTED');
    if (outcome.outcome === 'EXECUTED') {
      expect(outcome.kind).toBe('CONTINUOUS');
      expect(outcome.registeredContinuous).toBe(1);
      expect(outcome.state.landMagicZone?.aiCompiledContinuousEffects).toEqual([aura]);
      const modifierIds = outcome.state.players['p1'].avatarZone[0].layerModifiers
        .filter(mod => mod.sourceCardId.startsWith('ai-continuous:')).map(mod => mod.sourceCardId);
      expect(modifierIds).toEqual(['ai-continuous:land-1:0']);
    }
  });

  it('fails closed on a Gemini timeout: zero state mutation and no caching of the failure', async () => {
    const card = unverifiedMagicCard('BT-9503');
    const state = buildState([
      { id: 'p1', hand: [instance(makeCard(), 'cost-1', 'p1')] },
      { id: 'p2' }
    ]);
    let fetchCalls = 0;
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1',
      costInstanceIds: ['cost-1'],
      fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(outcome.outcome).toBe('MANUAL');
    expect(outcome.state).toBe(state);
    expect(outcome.state.players['p1'].hand.some(item => item.instanceId === 'cost-1')).toBe(true);
    expect(thaiFallbackReason('AI_COMPILE_TRANSIENT')).toContain('ตัวแก้ผลด้วยมือ');
    // Transient failures are never cached: the retry hits the network again.
    expect(peekRuntimeCompileStatus(card).status).toBe('NOT_COMPILED');
    await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(fetchCalls).toBe(2);
  });

  it('fails closed on 429 without caching, and on deterministic fallback reasons with caching', async () => {
    const rateLimited = unverifiedMagicCard('BT-9504');
    const rateState = buildState([{ id: 'p1' }, { id: 'p2' }]);
    const rateOutcome = await attemptRuntimeCardResolution(rateState, instance(rateLimited, 'm1', 'p1'), {
      actorId: 'p1', fetchCompile: async () => ({ fallback: true, reason: 'RATE_LIMITED' })
    });
    expect(rateOutcome.outcome).toBe('MANUAL');
    expect(rateOutcome.state).toBe(rateState);
    expect(peekRuntimeCompileStatus(rateLimited).status).toBe('NOT_COMPILED');

    const deterministic = unverifiedMagicCard('BT-9505');
    const deterministicState = buildState([{ id: 'p1' }, { id: 'p2' }]);
    const deterministicOutcome = await attemptRuntimeCardResolution(deterministicState, instance(deterministic, 'm1', 'p1'), {
      actorId: 'p1', fetchCompile: async () => ({ fallback: true, reason: 'MISSING_API_KEY' })
    });
    expect(deterministicOutcome.outcome).toBe('MANUAL');
    expect(peekRuntimeCompileStatus(deterministic).status).toBe('NEEDS_MANUAL');
    // The stored failure now short-circuits without a network call.
    let fetchCalls = 0;
    const second = await attemptRuntimeCardResolution(deterministicState, instance(deterministic, 'm1', 'p1'), {
      actorId: 'p1', fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'MISSING_API_KEY' }; }
    });
    expect(second.outcome).toBe('MANUAL');
    expect(fetchCalls).toBe(0);
  });

  it('rejects an invalid wire AST, caches NEEDS_MANUAL, and never re-fetches', async () => {
    const card = unverifiedMagicCard('BT-9506');
    const state = buildState([{ id: 'p1' }, { id: 'p2' }]);
    let fetchCalls = 0;
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1',
      fetchCompile: async () => {
        fetchCalls += 1;
        return {
          fallback: false,
          compile: {
            printId: card.printId, schemaVersion: '1', ruleVersion: '3.2',
            status: 'COMPILE_CANDIDATE', fullySupported: true,
            // Ungrounded: the clause quotes text that is not printed on the card.
            clauses: [clause({ sourceText: 'ข้อความที่ไม่ได้อยู่บนการ์ด', effects: [{ kind: 'draw_self', count: 1 }] })],
            unsupportedReasons: [], executionMode: 'AUTO_CANDIDATE'
          }
        };
      }
    });
    expect(outcome.outcome).toBe('MANUAL');
    expect(outcome.state).toBe(state);
    expect(peekRuntimeCompileStatus(card).status).toBe('NEEDS_MANUAL');
    const second = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(second.outcome).toBe('MANUAL');
    expect(fetchCalls).toBe(1);
  });

  it('prompts NEEDS_INPUT when a target is missing and fails closed to MANUAL when no legal target exists', async () => {
    const card = unverifiedMagicCard('BT-9507');
    const state = buildState([
      { id: 'p1', avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2', avatarZone: [instance(makeCard(), 'p2-avatar', 'p2')] }
    ]);
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    seedCompileCandidate(cache, card, ast(card.printId, [
      // Requires a player-selected target; the context provides none.
      clause({ sourceText: UNPARSED_TEXT, effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }] })
    ]));
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => ({ fallback: true, reason: 'TIMEOUT' })
    });
    expect(outcome.outcome).toBe('NEEDS_INPUT');
    expect(outcome.state).toBe(state);
    expect(outcome.state.players['p2'].avatarZone[0].instanceId).toBe('p2-avatar');

    const emptyField = buildState([{ id: 'p1' }, { id: 'p2' }]);
    const noTargetOutcome = await attemptRuntimeCardResolution(emptyField, instance(card, 'm1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => ({ fallback: true, reason: 'TIMEOUT' })
    });
    expect(noTargetOutcome.outcome).toBe('MANUAL');
    expect(noTargetOutcome.state).toBe(emptyField);
  });

  it('executes a mixed one-shot + continuous AST on a Land Magic source and rolls back if registration fails', async () => {
    const landCard = makeCard({ printId: 'BT-9508-LAND', type: 'Magic', subtype: 'Land', mainEffect: UNPARSED_TEXT });
    const landInstance = instance(landCard, 'land-mix-1', 'p1');
    const fieldState = buildState([
      { id: 'p1', deck: [instance(makeCard(), 'deck-1', 'p1')], avatarZone: [instance(makeCard(), 'p1-avatar', 'p1')] },
      { id: 'p2' }
    ], { landMagicZone: landInstance });
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    seedCompileCandidate(cache, landCard, ast(landCard.printId, [
      clause({ sourceText: UNPARSED_TEXT, effects: [{ kind: 'draw_self', count: 1 }] }),
      clause({ sourceText: UNPARSED_TEXT, continuousEffects: [{ layer: 2, powerMod: 100, targetController: 'ANY' }] })
    ]));
    const executed = await attemptRuntimeCardResolution(fieldState, landInstance, {
      actorId: 'p1', activationTiming: 'LAND_MAGIC', cache, fetchCompile: async () => ({ fallback: true, reason: 'TIMEOUT' })
    });
    expect(executed.outcome).toBe('EXECUTED');
    if (executed.outcome === 'EXECUTED') {
      expect(executed.kind).toBe('MIXED');
      expect(executed.state.players.p1.hand).toHaveLength(1);
      expect(executed.state.landMagicZone?.aiCompiledContinuousEffects).toHaveLength(1);
    }

    const normalCard = unverifiedMagicCard('BT-9508');
    const emptyState = buildState([{ id: 'p1' }, { id: 'p2' }]);
    seedCompileCandidate(cache, normalCard, ast(normalCard.printId, [
      clause({ sourceText: UNPARSED_TEXT, effects: [{ kind: 'draw_self', count: 1 }] }),
      clause({ sourceText: UNPARSED_TEXT, continuousEffects: [{ layer: 2, powerMod: 100 }] })
    ]));
    const outcome = await attemptRuntimeCardResolution(emptyState, instance(normalCard, 'm1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => ({ fallback: true, reason: 'TIMEOUT' })
    });
    expect(outcome.outcome).toBe('MANUAL');
    expect(outcome.state).toBe(emptyState);
  });

  it('AUTO_DISABLED blocks auto-execution while preserving the compiled cache entry', async () => {
    const card = unverifiedMagicCard('BT-9509');
    const state = buildState([
      { id: 'p1', deck: [instance(makeCard(), 'deck-1', 'p1')] },
      { id: 'p2' }
    ]);
    // The singleton cache so peekRuntimeCompileStatus (UI surface) sees the entry.
    const cache = getRuntimeEffectCache();
    seedCompileCandidate(cache, card, ast(card.printId, [
      clause({ sourceText: UNPARSED_TEXT, effects: [{ kind: 'draw_self', count: 1 }] })
    ]));
    setRuntimeExecutionMode(card.printId, 'AUTO_DISABLED');
    let fetchCalls = 0;
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(outcome.outcome).toBe('MANUAL');
    expect(fetchCalls).toBe(0);
    expect(peekRuntimeCompileStatus(card).status).toBe('COMPILE_CANDIDATE');
    // Rolling back to auto restores execution from the preserved cache entry.
    clearRuntimeExecutionMode(card.printId);
    const restored = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(restored.outcome).toBe('EXECUTED');
    expect(fetchCalls).toBe(0);
  });

  it('routes a cached NEEDS_MANUAL entry straight to manual without a network call', async () => {
    const card = unverifiedMagicCard('BT-9510');
    const state = buildState([{ id: 'p1' }, { id: 'p2' }]);
    const cache = new EffectCache(new InMemoryLruEffectCacheStore());
    cache.putFailure({
      printId: card.printId, mainEffect: card.mainEffect,
      context: currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID), reasons: ['UNGROUNDED_CLAUSE']
    });
    let fetchCalls = 0;
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', cache, fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(outcome.outcome).toBe('MANUAL');
    expect(fetchCalls).toBe(0);
  });

  it('serves a precompiled artifact layer before the live LRU', async () => {
    const card = unverifiedMagicCard('BT-9511');
    const state = buildState([{ id: 'p1', deck: [instance(makeCard(), 'deck-1', 'p1')] }, { id: 'p2' }]);
    const artifactCache = new EffectCache(new InMemoryLruEffectCacheStore());
    seedCompileCandidate(artifactCache, card, ast(card.printId, [
      clause({ sourceText: UNPARSED_TEXT, effects: [{ kind: 'draw_self', count: 1 }] })
    ]));
    const entry = artifactCache.get(card.printId, card.mainEffect, currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID));
    expect(entry.hit).toBe(true);
    const artifact = {
      format: 'bot-effect-cache', artifactVersion: 1,
      ...(currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID)),
      generatedAt: '2026-01-01T00:00:00.000Z',
      entries: entry.hit ? { [entry.entry.key]: entry.entry } : {}
    };
    const { loadPrecompiledEffectArtifact } = await import('../src/engine/ai/runtimeFallback.js');
    loadPrecompiledEffectArtifact(artifact);
    let fetchCalls = 0;
    const outcome = await attemptRuntimeCardResolution(state, instance(card, 'm1', 'p1'), {
      actorId: 'p1', fetchCompile: async () => { fetchCalls += 1; return { fallback: true, reason: 'TIMEOUT' }; }
    });
    expect(outcome.outcome).toBe('EXECUTED');
    expect(fetchCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// B. Cache-key hash compatibility
// ---------------------------------------------------------------------------

describe('Phase 9.5 pure SHA-256 cache keys', () => {
  it('matches node:crypto digests for known vectors', () => {
    for (const text of ['', 'abc', 'จั่วการ์ด 1 ใบ', UNPARSED_TEXT, 'x'.repeat(200)]) {
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
    }
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(mainEffectSha256('  จั่วการ์ด   1 ใบ ')).toBe(mainEffectSha256('จั่วการ์ด 1 ใบ'));
  });
});

// ---------------------------------------------------------------------------
// C. Multiplayer hardening
// ---------------------------------------------------------------------------

function makeLifeInstance(ownerId: string, index: number, faceUp = false): CardInstance {
  const card = makeCard({ name: `LIFE ${ownerId} ${index}`, printId: `${ownerId}-life-${index}`, type: 'Life' });
  return {
    instanceId: `${ownerId}-life-instance-${index}`, ownerId, originalOwnerId: ownerId,
    controllerId: ownerId, isRested: false, isFaceUp: faceUp, attachedInstances: [], layerModifiers: [], card
  };
}

function makeSyncPlayer(id: string, seat: number, lifeDeck: CardInstance[]): PlayerState {
  return {
    id, name: id, seat, deck: [], hand: [], lifeDeck, avatarZone: [], constructZone: [],
    magicZone: [], hell: [], darkDimension: [], isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 }, usedMagicTypesThisTurn: new Set()
  };
}

function makeSyncState(): GameState {
  return {
    id: 'game', mode: 'DUEL', playerOrder: ['player-1', 'player-2'],
    currentTurnPlayerIndex: 0, currentPhase: 'DRAW', turnNumber: 1, roundNumber: 1,
    players: {
      'player-1': makeSyncPlayer('player-1', 0, [makeLifeInstance('player-1', 0)]),
      'player-2': makeSyncPlayer('player-2', 1, [makeLifeInstance('player-2', 0), makeLifeInstance('player-2', 1, true)])
    },
    landMagicZone: null, eventLog: []
  };
}

describe('Phase 9.5 multiplayer hardening', () => {
  it('validates the structural shape of aiCompiledContinuousEffects', () => {
    expect(areAiContinuousEffectsWellFormed([])).toBe(true);
    expect(areAiContinuousEffectsWellFormed([{ layer: 1, powerMod: 200, targetSelf: true }])).toBe(true);
    expect(areAiContinuousEffectsWellFormed([{ layer: 2, powerMod: -100, targetController: 'OPPONENT' }])).toBe(true);
    // Forged payloads fail closed.
    expect(areAiContinuousEffectsWellFormed([{ layer: 2, powerMod: 9999 }])).toBe(false);
    expect(areAiContinuousEffectsWellFormed([{ layer: 2, powerMod: 100, targetSelf: true }])).toBe(false);
    expect(areAiContinuousEffectsWellFormed([{ layer: 1, powerMod: 100 }])).toBe(false);
    expect(areAiContinuousEffectsWellFormed([{ layer: 3, powerMod: 100 }])).toBe(false);
    expect(areAiContinuousEffectsWellFormed(Array.from({ length: 5 }, () => ({ layer: 2, powerMod: 1 })))).toBe(false);
    expect(areAiContinuousEffectsWellFormed([{ layer: 2, powerMod: 1, targetCardType: 'Token' }])).toBe(false);
    expect(areAiContinuousEffectsWellFormed([{ layer: 2, powerMod: 1, grantKeyword: 'x'.repeat(121) }])).toBe(false);
    expect(areAiContinuousEffectsWellFormed('not-an-array')).toBe(false);
  });

  it('isGameStateValidForSync rejects forged AI aura payloads inside a synced state', () => {
    const state = makeSyncState();
    expect(isGameStateValidForSync(state)).toBe(true);
    const forged = structuredClone(state);
    forged.players['player-1'].avatarZone = [
      instance(makeCard(), 'p1-avatar', 'player-1', { aiCompiledContinuousEffects: [{ layer: 2, powerMod: 9999 }] })
    ];
    expect(isGameStateValidForSync(forged)).toBe(false);
    const selfLayerMismatch = structuredClone(state);
    selfLayerMismatch.players['player-1'].avatarZone = [
      instance(makeCard(), 'p1-avatar', 'player-1', { aiCompiledContinuousEffects: [{ layer: 2, powerMod: 10, targetSelf: true }] })
    ];
    expect(isGameStateValidForSync(selfLayerMismatch)).toBe(false);
  });

  it('isLegalGameStateSync rejects AI registrations smuggled into private zones', () => {
    const previous = makeSyncState();
    const incoming = structuredClone(previous);
    incoming.currentPhase = 'MAIN'; // legal DRAW -> MAIN transition by the active player
    expect(isLegalGameStateSync(previous, incoming, 'player-1')).toBe(true);
    const smuggled = structuredClone(incoming);
    smuggled.players['player-2'].hand = [
      instance(makeCard(), 'p2-hand-card', 'player-2', { aiCompiledContinuousEffects: [{ layer: 2, powerMod: 100 }] })
    ];
    expect(isLegalGameStateSync(previous, smuggled, 'player-1')).toBe(false);
    const hellSmuggled = structuredClone(incoming);
    hellSmuggled.players['player-2'].hell = [
      instance(makeCard(), 'p2-hell-card', 'player-2', { aiCompiledContinuousEffects: [{ layer: 2, powerMod: 100 }] })
    ];
    expect(isLegalGameStateSync(previous, hellSmuggled, 'player-1')).toBe(false);
  });

  it('rejects a replayed reaction commandId (anti-replay)', () => {
    const state = makeSyncState();
    state.reactionWindow = {
      id: 'w1', revision: 3, priorityPlayerId: 'player-2', passedPlayerIds: [], chain: [],
      trigger: { type: 'MAGIC_PLAYED', actorId: 'player-1' }, turnOwnerId: 'player-1'
    } as unknown as GameState['reactionWindow'];
    const command = { kind: 'PASS' as const, playerId: 'player-2', windowId: 'w1', expectedRevision: 3, commandId: 'cmd-1' };
    expect(isReactionCommandCurrent(state, command, 'player-2')).toBe(true);
    state.processedCommandIds = ['cmd-1'];
    expect(isReactionCommandCurrent(state, command, 'player-2')).toBe(false);
  });

  it('decodeNetMessage rejects manual override actions smuggling AST payloads', () => {
    const cleanCommand = {
      kind: 'SUBMIT_MANUAL_OVERRIDE' as const, playerId: 'player-1', commandId: 'c1', expectedRevision: 1,
      action: { kind: 'ADJUST_POWER' as const, instanceId: 'a1', delta: 100 }
    };
    expect(decodeNetMessage(encodeNetMessage({ type: 'MANUAL_OVERRIDE_COMMAND', command: cleanCommand }))).not.toBeNull();
    const smuggled = {
      ...cleanCommand,
      action: { ...cleanCommand.action, ast: { status: 'COMPILE_CANDIDATE', clauses: [] } }
    };
    expect(decodeNetMessage(encodeNetMessage({ type: 'MANUAL_OVERRIDE_COMMAND', command: smuggled }))).toBeNull();
    const smuggledQueue = {
      ...cleanCommand,
      action: undefined,
      actions: [{ kind: 'ADJUST_POWER' as const, instanceId: 'a1', delta: 100, continuousEffects: [{ layer: 2, powerMod: 999 }] }]
    };
    expect(decodeNetMessage(encodeNetMessage({ type: 'MANUAL_OVERRIDE_COMMAND', command: smuggledQueue }))).toBeNull();
  });
});
