import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import type { GameEvent } from '../src/engine/gameEvents';
import { classifyCard } from '../src/engine/hybridMode';
import { collectTriggers, dispatchTriggersForEvent, resolveTriggeredEvent } from '../src/engine/triggerEngine';
import { EffectCache, InMemoryLruEffectCacheStore, currentCacheVersionContext } from '../src/engine/ai/effectCache';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst';
import {
  RUNTIME_CACHE_MODEL_ID,
  attemptInteractivePlacementResolution,
  prepareAiTriggerAstForEvent,
  resetRuntimeFallbackForTests
} from '../src/engine/ai/runtimeFallback';

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    printId: 'P112-BASE',
    name: 'Test Card',
    type: 'Avatar',
    subtype: null,
    color: 'แดง',
    rarity: 'C',
    cost: 2,
    gem: 1,
    power: 3,
    symbol: 'นักรบ',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: '',
    ...overrides
  };
}

function makeInstance(card: Card, instanceId: string, ownerId: string): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    layerModifiers: [],
    attachedInstances: []
  };
}

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id,
    seat: id === 'p1' ? 0 : 1,
    deck: [],
    hand: [],
    lifeDeck: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...overrides
  };
}

function makeState(
  p1Overrides: Partial<PlayerState> = {},
  p2Overrides: Partial<PlayerState> = {},
  stateOverrides: Partial<GameState> = {}
): GameState {
  const p1 = makePlayer('p1', p1Overrides);
  const p2 = makePlayer('p2', p2Overrides);
  return {
    id: 'game-p112',
    mode: 'DUEL',
    turnNumber: 2,
    roundNumber: 1,
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    playerOrder: ['p1', 'p2'],
    players: { p1, p2 },
    landMagicZone: null,
    limbo: [],
    eventLog: [],
    activeContinuousEffects: [],
    delayedTriggers: [],
    ...stateOverrides
  };
}

function clause(overrides: Partial<AiEffectClause> & { sourceText: string }): AiEffectClause {
  return {
    conditions: [],
    effects: [],
    continuousEffects: [],
    unresolved: [],
    ...overrides
  };
}

function makeAst(printId: string, clauses: AiEffectClause[]): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId,
    clauses,
    unsupportedReasons: []
  };
}

function seedCache(cache: EffectCache, card: Card, ast: AiEffectAst, fullySupported = true): void {
  cache.putCompile({
    printId: card.printId,
    mainEffect: card.mainEffect ?? '',
    context: currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID),
    ast,
    fullySupported
  });
}

describe('Phase 11.2 — Unified AI Trigger Bridge', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  // -------------------------------------------------------------------------
  // 1. Construct / Land Magic / Normal Magic Placement Safety
  // -------------------------------------------------------------------------
  describe('1. Placement vs. Event-Trigger Filtering for ALL Card Types', () => {
    it('does NOT fire a Construct END_PHASE trigger on placement, and fires it ONLY on controller End Phase via triggerEngine', async () => {
      const card = makeCard({
        printId: 'P112-C-END',
        name: 'หอคอยยามค่ำ',
        type: 'Construct',
        power: 0,
        mainEffect: 'ในช่วง End Phase : สร้าง Token "หุ่นยาม" (POWER 1) 1 ใบ'
      });
      expect(classifyCard(card).status).not.toBe('VERIFIED_WORKING');

      const construct = makeInstance(card, 'c-end-1', 'p1');
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'PHASE_STARTED', phase: 'END' },
          effects: [{ kind: 'create_token', name: 'หุ่นยาม', power: 1, count: 1 }]
        })
      ]));

      const state = makeState({ constructZone: [construct] });

      // Placement MUST NOT execute the END_PHASE trigger clause
      const placed = await attemptInteractivePlacementResolution(state, construct, {
        actorId: 'p1',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(placed.state.players.p1.avatarZone).toHaveLength(0);
      }

      // Trigger fires strictly when PHASE_STARTED (END) is resolved for controller p1
      const endPhaseEvent: GameEvent = {
        type: 'PHASE_STARTED',
        phase: 'END',
        playerId: 'p1',
        turnNumber: 2,
        eventId: 'ev-end-p1'
      };
      const resolved = resolveTriggeredEvent(state, endPhaseEvent, undefined, undefined, { aiCache: cache });
      expect(resolved.ok).toBe(true);
      expect(resolved.resolved).toEqual(['c-end-1:ai-ast:c-end-1:0']);
      expect(resolved.state.players.p1.avatarZone).toHaveLength(1);
      expect(resolved.state.players.p1.avatarZone[0].card.name).toBe('หุ่นยาม');
    });

    it('does NOT fire a Construct CONSTRUCT_DESTROYED trigger on placement, and fires ONLY on destroyed CONSTRUCT_LEFT', async () => {
      const card = makeCard({
        printId: 'P112-C-DEST',
        name: 'โรงงานเศษเหล็ก',
        type: 'Construct',
        power: 0,
        mainEffect: 'เมื่อ Construct ใบนี้ถูกทำลาย : สร้าง Token "ซากจักรกล" (POWER 2) 1 ใบ'
      });
      expect(classifyCard(card).status).not.toBe('VERIFIED_WORKING');

      const construct = makeInstance(card, 'c-dest-1', 'p1');
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'CONSTRUCT_DESTROYED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'create_token', name: 'ซากจักรกล', power: 2, count: 1 }]
        })
      ]));

      const placedState = makeState({ constructZone: [construct] });
      const placement = await attemptInteractivePlacementResolution(placedState, construct, {
        actorId: 'p1',
        cache
      });
      expect(placement.outcome).toBe('EXECUTED');
      if (placement.outcome === 'EXECUTED') {
        expect(placement.state.players.p1.avatarZone).toHaveLength(0);
      }

      // Non-destruction bounce (destroyed: false) must NOT trigger
      const bouncedState = makeState({ hell: [construct] });
      const bounceEvent: GameEvent = {
        type: 'CONSTRUCT_LEFT',
        instanceId: 'c-dest-1',
        name: card.name,
        playerId: 'p1',
        destroyed: false,
        eventId: 'ev-c-bounce'
      };
      expect(collectTriggers(bouncedState, bounceEvent, { aiCache: cache })).toHaveLength(0);

      // Actual destruction (destroyed: true) triggers from Hell and creates token
      const destroyEvent: GameEvent = {
        type: 'CONSTRUCT_LEFT',
        instanceId: 'c-dest-1',
        name: card.name,
        playerId: 'p1',
        destroyed: true,
        eventId: 'ev-c-dest'
      };
      const resolved = resolveTriggeredEvent(bouncedState, destroyEvent, undefined, undefined, { aiCache: cache });
      expect(resolved.ok).toBe(true);
      expect(resolved.resolved).toEqual(['c-dest-1:ai-ast:c-dest-1:0']);
      expect(resolved.state.players.p1.avatarZone).toHaveLength(1);
      expect(resolved.state.players.p1.avatarZone[0].card.name).toBe('ซากจักรกล');
    });

    it('does NOT fire a Normal Magic DECK_MILLED trigger on normal cast, and fires ONLY when milled', async () => {
      const card = makeCard({
        printId: 'P112-M-MILL',
        name: 'คัมภีร์ธรณีสูบ',
        type: 'Magic',
        subtype: 'Normal',
        power: 0,
        mainEffect: 'เมื่อการ์ดใบนี้ถูกธรณีสูบตกนรก : สร้าง Token "ผีเฝ้าสุสาน" (POWER 1) 1 ใบ'
      });
      expect(classifyCard(card).status).not.toBe('VERIFIED_WORKING');

      const magic = makeInstance(card, 'm-mill-1', 'p1');
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'create_token', name: 'ผีเฝ้าสุสาน', power: 1, count: 1 }]
        })
      ]));

      const castState = makeState({ hand: [magic] });
      const castOutcome = await attemptInteractivePlacementResolution(castState, magic, {
        actorId: 'p1',
        cache
      });
      expect(castOutcome.outcome).toBe('EXECUTED');
      if (castOutcome.outcome === 'EXECUTED') {
        expect(castOutcome.state.players.p1.avatarZone).toHaveLength(0);
      }

      // Now milled into Hell -> fires via triggerEngine
      const milledState = makeState({ hell: [magic] });
      const millEvent: GameEvent = {
        type: 'DECK_MILLED',
        playerId: 'p1',
        cardInstanceIds: ['m-mill-1'],
        eventId: 'ev-mill-1'
      };
      const resolved = resolveTriggeredEvent(milledState, millEvent, undefined, undefined, { aiCache: cache });
      expect(resolved.ok).toBe(true);
      expect(resolved.resolved).toEqual(['m-mill-1:ai-ast:m-mill-1:0']);
      expect(resolved.state.players.p1.avatarZone).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Non-Avatar & Lifecycle Triggers via triggerEngine.ts
  // -------------------------------------------------------------------------
  describe('2. Non-Avatar & Lifecycle Triggers via triggerEngine.ts', () => {
    it('bridges ON_KILL_AVATAR, LIFE_REVEALED, and ONCE_PER_TURN CONSTRUCT_DESTROYED triggers synchronously', () => {
      const killerCard = makeCard({
        printId: 'P112-KILLER',
        name: 'นักล่าแห่งเงา',
        type: 'Avatar',
        power: 5,
        mainEffect: 'เมื่อ Avatar ใบนี้ทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้ : สร้าง Token "วิญญาณผู้กล้า" (POWER 2) 1 ใบ'
      });
      const landCard = makeCard({
        printId: 'P112-LAND-LIFE',
        name: 'วิหารแห่งชีวิต',
        type: 'Magic',
        subtype: 'Land',
        power: 0,
        mainEffect: 'เมื่อ LIFE Card ถูกหงาย : สร้าง Token "เทวทูตพิทักษ์" (POWER 1) 1 ใบ'
      });
      const watcherConstructCard = makeCard({
        printId: 'P112-C-WATCH',
        name: 'หอสังเกตการณ์ช่างกล',
        type: 'Construct',
        power: 0,
        mainEffect: 'เทิร์นละครั้ง เมื่อ Construct ถูกทำลาย : สร้าง Token "ช่างซ่อม" (POWER 1) 1 ใบ'
      });
      expect(classifyCard(killerCard).status).not.toBe('VERIFIED_WORKING');
      expect(classifyCard(landCard).status).not.toBe('VERIFIED_WORKING');
      expect(classifyCard(watcherConstructCard).status).not.toBe('VERIFIED_WORKING');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, killerCard, makeAst(killerCard.printId, [
        clause({
          sourceText: killerCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'ON_KILL_AVATAR', eventSubject: 'SOURCE' },
          effects: [{ kind: 'create_token', name: 'วิญญาณผู้กล้า', power: 2, count: 1 }]
        })
      ]));
      seedCache(cache, landCard, makeAst(landCard.printId, [
        clause({
          sourceText: landCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED' },
          effects: [{ kind: 'create_token', name: 'เทวทูตพิทักษ์', power: 1, count: 1 }]
        })
      ]));
      seedCache(cache, watcherConstructCard, makeAst(watcherConstructCard.printId, [
        clause({
          sourceText: watcherConstructCard.mainEffect,
          timing: { mode: 'AUTOMATIC', frequency: 'ONCE_PER_TURN', event: 'CONSTRUCT_DESTROYED' },
          effects: [{ kind: 'create_token', name: 'ช่างซ่อม', power: 1, count: 1 }]
        })
      ]));

      const killer = makeInstance(killerCard, 'av-killer', 'p1');
      const watcher = makeInstance(watcherConstructCard, 'c-watcher', 'p1');
      const land = makeInstance(landCard, 'land-1', 'p1');

      const baseState = makeState(
        { avatarZone: [killer], constructZone: [watcher] },
        {},
        { landMagicZone: land }
      );

      // A. ON_KILL_AVATAR fires when attacker kills defender and survives
      const killRes = resolveTriggeredEvent(baseState, {
        type: 'BATTLE_ENDED',
        attackerId: 'av-killer',
        targetId: 'opp-av-1',
        playerId: 'p1',
        destroyedDefender: true,
        destroyedAttacker: false,
        eventId: 'ev-kill-1'
      }, undefined, undefined, { aiCache: cache });
      expect(killRes.ok).toBe(true);
      expect(killRes.resolved).toEqual(['av-killer:ai-ast:av-killer:0']);
      expect(killRes.state.players.p1.avatarZone.some(c => c.card.name === 'วิญญาณผู้กล้า')).toBe(true);

      // B. LIFE_REVEALED fires Land Magic AI trigger
      const lifeRes = resolveTriggeredEvent(baseState, {
        type: 'LIFE_REVEALED',
        instanceId: 'life-1',
        playerId: 'p2',
        actorId: 'p1',
        eventId: 'ev-life-1'
      }, undefined, undefined, { aiCache: cache });
      expect(lifeRes.ok).toBe(true);
      expect(lifeRes.resolved).toEqual(['land-1:ai-ast:land-1:0']);
      expect(lifeRes.state.players.p1.avatarZone.some(c => c.card.name === 'เทวทูตพิทักษ์')).toBe(true);

      // C. ONCE_PER_TURN CONSTRUCT_DESTROYED fires once and respects per-turn usage cap
      const firstDestroy = resolveTriggeredEvent(baseState, {
        type: 'CONSTRUCT_LEFT',
        instanceId: 'other-c-1',
        name: 'กำแพงไม้',
        playerId: 'p1',
        destroyed: true,
        eventId: 'ev-watch-1'
      }, undefined, undefined, { aiCache: cache });
      expect(firstDestroy.ok).toBe(true);
      expect(firstDestroy.resolved).toEqual(['c-watcher:ai-ast:c-watcher:0']);

      const secondDestroy = resolveTriggeredEvent(firstDestroy.state, {
        type: 'CONSTRUCT_LEFT',
        instanceId: 'other-c-2',
        name: 'กำแพงหิน',
        playerId: 'p1',
        destroyed: true,
        eventId: 'ev-watch-2'
      }, undefined, undefined, { aiCache: cache });
      expect(secondDestroy.ok).toBe(true);
      expect(secondDestroy.resolved).toEqual([]);
    });

    it('queues simultaneous คำสั่งเสีย triggers from Hell in LIFO order (Turn Player queued first / resolves last)', () => {
      const p1LastWordsCard = makeCard({
        printId: 'P112-LW-P1',
        name: 'นักรบแห่งแสง',
        type: 'Avatar',
        mainEffect: 'คำสั่งเสีย : สร้าง Token "แสงสุดท้าย" (POWER 1) 1 ใบ'
      });
      const p2LastWordsCard = makeCard({
        printId: 'P112-LW-P2',
        name: 'นักรบแห่งเงา',
        type: 'Avatar',
        mainEffect: 'คำสั่งเสีย : สร้าง Token "เงาสุดท้าย" (POWER 1) 1 ใบ'
      });

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, p1LastWordsCard, makeAst(p1LastWordsCard.printId, [
        clause({
          sourceText: p1LastWordsCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'create_token', name: 'แสงสุดท้าย', power: 1, count: 1 }]
        })
      ]));
      seedCache(cache, p2LastWordsCard, makeAst(p2LastWordsCard.printId, [
        clause({
          sourceText: p2LastWordsCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'create_token', name: 'เงาสุดท้าย', power: 1, count: 1 }]
        })
      ]));

      const p1Dead = makeInstance(p1LastWordsCard, 'p1-dead', 'p1');
      const p2Dead = makeInstance(p2LastWordsCard, 'p2-dead', 'p2');
      const state = makeState({ hell: [p1Dead] }, { hell: [p2Dead] });

      // Turn player (p1) destroyed event dispatched first, then opponent (p2)
      const afterP1 = dispatchTriggersForEvent(state, {
        type: 'AVATAR_DESTROYED',
        instanceId: 'p1-dead',
        ownerId: 'p1',
        controllerId: 'p1',
        actorId: 'p2',
        eventId: 'ev-lw-p1'
      }, { aiCache: cache });
      const afterBoth = dispatchTriggersForEvent(afterP1, {
        type: 'AVATAR_DESTROYED',
        instanceId: 'p2-dead',
        ownerId: 'p2',
        controllerId: 'p2',
        actorId: 'p1',
        eventId: 'ev-lw-p2'
      }, { aiCache: cache });

      const chain = afterBoth.reactionWindow?.chain ?? [];
      expect(chain).toHaveLength(2);
      // LIFO stack: chain[0] is Turn Player (resolves LAST), chain[1] is Opponent (pops/resolves FIRST)
      expect(chain[0].controllerId).toBe('p1');
      expect(chain[1].controllerId).toBe('p2');
    });

    it('supports async cache-miss pre-compilation via prepareAiTriggerAstForEvent without mutating GameState', async () => {
      const card = makeCard({
        printId: 'P112-ASYNC-1',
        name: 'ผลึกพยากรณ์',
        type: 'Construct',
        power: 0,
        mainEffect: 'เมื่อ LIFE Card ถูกหงาย : สร้าง Token "ผลึกน้อย" (POWER 1) 1 ใบ'
      });
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      const construct = makeInstance(card, 'c-async-1', 'p1');
      const state = makeState({ constructZone: [construct] });

      // Before compile: synchronous bridge sees cache miss -> 0 matches
      const lifeEvent: GameEvent = {
        type: 'LIFE_REVEALED',
        instanceId: 'life-x',
        playerId: 'p2',
        actorId: 'p1',
        eventId: 'ev-async-life'
      };
      expect(collectTriggers(state, lifeEvent, { aiCache: cache })).toHaveLength(0);

      // Async cache-miss hook populates cache cleanly
      const prep = await prepareAiTriggerAstForEvent(card, {
        cache,
        fetchCompile: async () => ({
          fallback: false,
          compile: {
            status: 'COMPILE_CANDIDATE',
            printId: card.printId,
            fullySupported: true,
            clauses: [
              clause({
                sourceText: card.mainEffect,
                timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED' },
                effects: [{ kind: 'create_token', name: 'ผลึกน้อย', power: 1, count: 1 }]
              })
            ],
            unsupportedReasons: []
          }
        })
      });
      expect(prep.ok).toBe(true);

      // Now synchronous triggerEngine fires immediately from cache
      const res = resolveTriggeredEvent(state, lifeEvent, undefined, undefined, { aiCache: cache });
      expect(res.ok).toBe(true);
      expect(res.state.players.p1.avatarZone).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Rulebook Ver. 3.2 Trigger Invariants
  // -------------------------------------------------------------------------
  describe('3. Rulebook Ver. 3.2 Trigger Invariants', () => {
    it('Zone Legality (p. 9): Avatar relocated into magicZone MUST NOT fire normal field triggers', () => {
      const card = makeCard({
        printId: 'P112-ZONE-AV',
        name: 'เทพพิทักษ์สนาม',
        type: 'Avatar',
        power: 4,
        mainEffect: 'เมื่อ LIFE Card ถูกหงาย : สร้าง Token "ลูกศิษย์" (POWER 1) 1 ใบ'
      });
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED' },
          effects: [{ kind: 'create_token', name: 'ลูกศิษย์', power: 1, count: 1 }]
        })
      ]));

      const lifeEvent: GameEvent = {
        type: 'LIFE_REVEALED',
        instanceId: 'life-z',
        playerId: 'p2',
        actorId: 'p1',
        eventId: 'ev-zone-1'
      };

      // Relocated into magicZone -> blocked!
      const relocatedAvatar = makeInstance(card, 'av-reloc', 'p1');
      const magicZoneState = makeState({ magicZone: [relocatedAvatar] });
      expect(collectTriggers(magicZoneState, lifeEvent, { aiCache: cache })).toHaveLength(0);

      // In proper avatarZone -> fires!
      const normalAvatar = makeInstance(card, 'av-normal', 'p1');
      const avatarZoneState = makeState({ avatarZone: [normalAvatar] });
      expect(collectTriggers(avatarZoneState, lifeEvent, { aiCache: cache })).toHaveLength(1);
    });

    it('Battle Survival (pp. 7, 23): Avatar destroyed in mutual combat MUST NOT fire ON_KILL_AVATAR / BATTLE_ENDED triggers', () => {
      const card = makeCard({
        printId: 'P112-MUTUAL-AV',
        name: 'ขุนพลบ้าเลือด',
        type: 'Avatar',
        power: 5,
        mainEffect: 'เมื่อ Avatar ใบนี้ทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้ : สร้าง Token "ถ้วยรางวัล" (POWER 1) 1 ใบ'
      });
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'ON_KILL_AVATAR', eventSubject: 'SOURCE' },
          effects: [{ kind: 'create_token', name: 'ถ้วยรางวัล', power: 1, count: 1 }]
        })
      ]));

      const attacker = makeInstance(card, 'av-att', 'p1');
      const state = makeState({ avatarZone: [attacker] });

      // Mutual combat destruction: both destroyedAttacker and destroyedDefender are true
      const mutualBattleEvent: GameEvent = {
        type: 'BATTLE_ENDED',
        attackerId: 'av-att',
        targetId: 'av-def',
        playerId: 'p1',
        destroyedAttacker: true,
        destroyedDefender: true,
        eventId: 'ev-mutual-battle'
      };
      const matches = collectTriggers(state, mutualBattleEvent, { aiCache: cache });
      expect(matches).toHaveLength(0);

      const resolved = resolveTriggeredEvent(state, mutualBattleEvent, undefined, undefined, { aiCache: cache });
      expect(resolved.ok).toBe(true);
      expect(resolved.resolved).toEqual([]);
      expect(resolved.state.players.p1.avatarZone).toHaveLength(1); // No token created
    });

    it('Phase Trigger Controller Default (p. 24): END_PHASE without explicit player fires ONLY on controller turn', () => {
      const card = makeCard({
        printId: 'P112-PHASE-DEFAULT',
        name: 'นาฬิกาทรายศักดิ์สิทธิ์',
        type: 'Construct',
        power: 0,
        mainEffect: 'ในช่วง End Phase : สร้าง Token "เม็ดทราย" (POWER 1) 1 ใบ'
      });
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          // Intentionally omit actorRelation to verify Rulebook v3.2 p. 24 default -> SELF
          timing: { mode: 'AUTOMATIC', event: 'PHASE_STARTED', phase: 'END' },
          effects: [{ kind: 'create_token', name: 'เม็ดทราย', power: 1, count: 1 }]
        })
      ]));

      const construct = makeInstance(card, 'c-clock', 'p1');
      const state = makeState({ constructZone: [construct] });

      // Opponent End Phase (p2) -> MUST NOT fire
      const oppEnd: GameEvent = {
        type: 'PHASE_STARTED',
        phase: 'END',
        playerId: 'p2',
        turnNumber: 2,
        eventId: 'ev-opp-end'
      };
      expect(collectTriggers(state, oppEnd, { aiCache: cache })).toHaveLength(0);

      // Controller End Phase (p1) -> FIRES
      const ownEnd: GameEvent = {
        type: 'PHASE_STARTED',
        phase: 'END',
        playerId: 'p1',
        turnNumber: 2,
        eventId: 'ev-own-end'
      };
      const res = resolveTriggeredEvent(state, ownEnd, undefined, undefined, { aiCache: cache });
      expect(res.ok).toBe(true);
      expect(res.resolved).toEqual(['c-clock:ai-ast:c-clock:0']);
      expect(res.state.players.p1.avatarZone).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Zero Double-Firing Precedence
  // -------------------------------------------------------------------------
  describe('4. Zero Double-Firing Precedence', () => {
    it('does NOT double-fire when a VERIFIED_WORKING card also has a cached AI AST for the same event', () => {
      const verifiedCard = makeCard({
        printId: 'P112-VERIFIED',
        name: 'ผู้พิทักษ์มาตรฐาน',
        type: 'Avatar',
        power: 3,
        mainEffect: 'คำสั่งเสีย: จั่วการ์ด 1 ใบ'
      });
      expect(classifyCard(verifiedCard).status).toBe('VERIFIED_WORKING');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      // Even if a matching AI AST is seated in cache, deterministic handler must run strictly once
      seedCache(cache, verifiedCard, makeAst(verifiedCard.printId, [
        clause({
          sourceText: verifiedCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'draw_self', count: 1 }]
        })
      ]));

      const av = makeInstance(verifiedCard, 'v-av-1', 'p1');
      const deckCards = [
        makeInstance(makeCard({ printId: 'D1' }), 'd1', 'p1'),
        makeInstance(makeCard({ printId: 'D2' }), 'd2', 'p1')
      ];
      const state = makeState({ hell: [av], deck: deckCards });

      const destroyEvent: GameEvent = {
        type: 'AVATAR_DESTROYED',
        instanceId: 'v-av-1',
        ownerId: 'p1',
        controllerId: 'p1',
        actorId: 'p2',
        eventId: 'ev-verified-lw'
      };
      const matches = collectTriggers(state, destroyEvent, { aiCache: cache });
      expect(matches).toHaveLength(1);
      expect(matches[0].ability.id).not.toContain('ai-ast:');

      const resolved = resolveTriggeredEvent(state, destroyEvent, undefined, undefined, { aiCache: cache });
      expect(resolved.ok).toBe(true);
      // Strictly 1 card drawn, never 2!
      expect(resolved.state.players.p1.hand).toHaveLength(1);
    });

    it('does NOT double-fire when source.triggerAbilities is explicitly registered alongside a cached AI AST', () => {
      const card = makeCard({
        printId: 'P112-EXPLICIT-TRIG',
        name: 'แท่นบูชาพิเศษ',
        type: 'Construct',
        power: 0,
        mainEffect: 'เมื่อ LIFE Card ถูกหงาย : สร้าง Token "ดวงไฟ" (POWER 1) 1 ใบ'
      });
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED' },
          effects: [{ kind: 'create_token', name: 'ดวงไฟ', power: 1, count: 1 }]
        })
      ]));

      const construct = makeInstance(card, 'c-explicit', 'p1');
      construct.triggerAbilities = [{
        id: 'explicit-life',
        eventType: 'LIFE_REVEALED',
        effects: [{ kind: 'draw', playerId: 'p1', count: 1 }]
      }];

      const state = makeState({
        constructZone: [construct],
        deck: [makeInstance(makeCard({ printId: 'D1' }), 'd1', 'p1')]
      });

      const lifeEvent: GameEvent = {
        type: 'LIFE_REVEALED',
        instanceId: 'life-ex',
        playerId: 'p2',
        actorId: 'p1',
        eventId: 'ev-explicit-life'
      };
      const matches = collectTriggers(state, lifeEvent, { aiCache: cache });
      expect(matches).toHaveLength(1);
      expect(matches[0].ability.id).toBe('explicit-life');
    });
  });

  // -------------------------------------------------------------------------
  // 5. Phase 11.1 Fail-Closed Guard
  // -------------------------------------------------------------------------
  describe('5. Phase 11.1 Fail-Closed Guard', () => {
    it('strictly blocks a cached AST with INCOMPLETE_TRANSLATION in both triggerEngine and runtimeFallback with zero state mutation', async () => {
      const card = makeCard({
        printId: 'P112-INCOMPLETE',
        name: 'คำสาปสองชั้น',
        type: 'Construct',
        power: 0,
        // Two semantic actions: draw + destroy opponent avatar
        mainEffect: 'เมื่อ LIFE Card ถูกหงาย : จั่วการ์ด 1 ใบ และทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
      });
      expect(classifyCard(card).status).not.toBe('VERIFIED_WORKING');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      // Silently incomplete AST: only draw_self(1), omits destroy_avatar, unresolved: []
      const incompleteAst = makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED' },
          effects: [{ kind: 'draw_self', count: 1 }]
        })
      ]);
      seedCache(cache, card, incompleteAst, true);

      const construct = makeInstance(card, 'c-inc', 'p1');
      const state = makeState(
        { constructZone: [construct], deck: [makeInstance(makeCard({ printId: 'D1' }), 'd1', 'p1')] },
        { avatarZone: [makeInstance(makeCard({ printId: 'OPP1' }), 'opp-1', 'p2')] }
      );

      // A. triggerEngine.ts fail-closed check
      const lifeEvent: GameEvent = {
        type: 'LIFE_REVEALED',
        instanceId: 'life-inc',
        playerId: 'p2',
        actorId: 'p1',
        eventId: 'ev-inc-life'
      };
      expect(collectTriggers(state, lifeEvent, { aiCache: cache })).toHaveLength(0);
      const res = resolveTriggeredEvent(state, lifeEvent, undefined, undefined, { aiCache: cache });
      expect(res.resolved).toEqual([]);
      expect(res.state.players.p1.hand).toHaveLength(0);
      expect(res.state.players.p2.avatarZone).toHaveLength(1);

      // B. runtimeFallback.ts fail-closed check
      const runtimeRes = await attemptInteractivePlacementResolution(state, construct, {
        actorId: 'p1',
        triggerEvent: 'LIFE_REVEALED',
        cache
      });
      expect(runtimeRes.outcome).toBe('MANUAL');
      if (runtimeRes.outcome === 'MANUAL') {
        expect(runtimeRes.code).toBe('INCOMPLETE_TRANSLATION');
        expect(runtimeRes.state).toBe(state);
      }
    });

    it('strictly blocks a cached AST marked COMPILED_UNVERIFIED (fullySupported: false) with zero state mutation', () => {
      const card = makeCard({
        printId: 'P112-UNVERIFIED',
        name: 'แท่นหินยังไม่ยืนยัน',
        type: 'Construct',
        power: 0,
        mainEffect: 'เมื่อ LIFE Card ถูกหงาย : สร้าง Token "โกเลม" (POWER 2) 1 ใบ'
      });
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, card, makeAst(card.printId, [
        clause({
          sourceText: card.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED' },
          effects: [{ kind: 'create_token', name: 'โกเลม', power: 2, count: 1 }]
        })
      ]), false); // fullySupported = false -> COMPILED_UNVERIFIED

      const construct = makeInstance(card, 'c-unv', 'p1');
      const state = makeState({ constructZone: [construct] });

      const lifeEvent: GameEvent = {
        type: 'LIFE_REVEALED',
        instanceId: 'life-unv',
        playerId: 'p2',
        actorId: 'p1',
        eventId: 'ev-unv-life'
      };
      expect(collectTriggers(state, lifeEvent, { aiCache: cache })).toHaveLength(0);
      const res = resolveTriggeredEvent(state, lifeEvent, undefined, undefined, { aiCache: cache });
      expect(res.resolved).toEqual([]);
      expect(res.state.players.p1.avatarZone).toHaveLength(0);
    });
  });
});
