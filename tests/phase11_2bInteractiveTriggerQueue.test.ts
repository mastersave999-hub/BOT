import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import type { GameEvent } from '../src/engine/gameEvents';
import { classifyCard } from '../src/engine/hybridMode';
import { declareDuo } from '../src/engine/combatKeywords';
import { executeDrawPhase } from '../src/engine/turnEngine';
import {
  collectInteractiveTriggers,
  dismissPendingInteractiveTrigger,
  dispatchTriggersForEvent,
  resolvePendingInteractiveTrigger,
  resolveTriggeredEvent
} from '../src/engine/triggerEngine';
import { EffectCache, InMemoryLruEffectCacheStore, currentCacheVersionContext } from '../src/engine/ai/effectCache';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst';
import {
  RUNTIME_CACHE_MODEL_ID,
  getRuntimeEffectCache,
  prewarmTriggerCandidates,
  resetRuntimeFallbackForTests,
  type RuntimeCompileResponse
} from '../src/engine/ai/runtimeFallback';

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    printId: 'P112B-BASE',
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
    id: 'game-p112b',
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

const OPP_AVATAR_SELECTOR = {
  controller: 'opponent' as const,
  cardTypes: ['Avatar'],
  zones: ['บนสนาม' as const]
};

describe('Phase 11.2b — Interactive Trigger Queue, Deck AST Pre-warm & UI Lifecycle Event Wiring', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  // -------------------------------------------------------------------------
  // 1. Interactive Target Trigger (NEEDS_INPUT + LIFO Ordering + Ownership)
  // -------------------------------------------------------------------------
  describe('1. Interactive Target Trigger (NEEDS_INPUT)', () => {
    it('enqueues PendingInteractiveTrigger on DECK_MILLED and destroys the player-chosen Avatar on resolution', () => {
      const milledCard = makeCard({
        printId: 'P112B-MILL-TARGET',
        name: 'วิญญาณธรณีสูบ',
        type: 'Avatar',
        mainEffect: 'เมื่อการ์ดใบนี้ถูกธรณีสูบตกนรก : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
      });
      expect(classifyCard(milledCard).status).not.toBe('VERIFIED_WORKING');

      const oppTarget1 = makeInstance(makeCard({ printId: 'P112B-OPP-1', name: 'เป้าหมาย A' }), 'opp-av-1', 'p2');
      const oppTarget2 = makeInstance(makeCard({ printId: 'P112B-OPP-2', name: 'เป้าหมาย B' }), 'opp-av-2', 'p2');
      const milledInstance = makeInstance(milledCard, 'milled-1', 'p1');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, milledCard, makeAst(milledCard.printId, [
        clause({
          sourceText: milledCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED' },
          selector: OPP_AVATAR_SELECTOR,
          effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
        })
      ]));

      const state = makeState(
        { hell: [milledInstance] },
        { avatarZone: [oppTarget1, oppTarget2] }
      );
      const millEvent: GameEvent = {
        type: 'DECK_MILLED',
        playerId: 'p1',
        cardInstanceIds: ['milled-1'],
        eventId: 'ev-mill-target-1'
      };

      const afterDispatch = dispatchTriggersForEvent(state, millEvent, { aiCache: cache });
      expect(afterDispatch.pendingInteractiveTriggers).toHaveLength(1);
      const queued = afterDispatch.pendingInteractiveTriggers![0];
      expect(queued.promptKind).toBe('TARGET');
      expect(queued.controllerId).toBe('p1');
      expect(queued.sourceInstanceId).toBe('milled-1');
      expect(queued.eventType).toBe('DECK_MILLED');
      // Board must remain untouched until player confirms target
      expect(afterDispatch.players.p2.avatarZone.map(a => a.instanceId)).toEqual(['opp-av-1', 'opp-av-2']);

      // Controller ownership enforcement: opponent cannot resolve p1's queued trigger
      const wrongActor = resolvePendingInteractiveTrigger(afterDispatch, queued.id, {
        actorId: 'p2',
        selectedTargetIds: ['opp-av-2']
      });
      expect(wrongActor.ok).toBe(false);
      expect(wrongActor.status).toBe('REJECTED');
      expect(wrongActor.state.players.p2.avatarZone).toHaveLength(2);
      expect(wrongActor.state.pendingInteractiveTriggers).toHaveLength(1);

      // Controller selects opp-av-2 -> destroys opp-av-2, removes trigger from queue
      const resolved = resolvePendingInteractiveTrigger(afterDispatch, queued.id, {
        actorId: 'p1',
        selectedTargetIds: ['opp-av-2']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.state.pendingInteractiveTriggers).toBeUndefined();
      expect(resolved.state.players.p2.avatarZone.map(a => a.instanceId)).toEqual(['opp-av-1']);
      expect(resolved.state.players.p2.hell.map(c => c.instanceId)).toContain('opp-av-2');
    });

    it('preserves Rulebook Ver. 3.2 p. 23 LIFO ordering for simultaneous Last Words (Opponent resolves before Turn Player)', () => {
      const lwCardP1 = makeCard({
        printId: 'P112B-LW-P1',
        name: 'นักรบคำสั่งเสีย P1',
        mainEffect: 'คำสั่งเสีย : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
      });
      const lwCardP2 = makeCard({
        printId: 'P112B-LW-P2',
        name: 'นักรบคำสั่งเสีย P2',
        mainEffect: 'คำสั่งเสีย : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
      });
      expect(classifyCard(lwCardP1).status).not.toBe('VERIFIED_WORKING');
      expect(classifyCard(lwCardP2).status).not.toBe('VERIFIED_WORKING');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      for (const card of [lwCardP1, lwCardP2]) {
        seedCache(cache, card, makeAst(card.printId, [
          clause({
            sourceText: card.mainEffect,
            timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED' },
            selector: OPP_AVATAR_SELECTOR,
            effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
          })
        ]));
      }

      const p1Dead = makeInstance(lwCardP1, 'p1-dead', 'p1');
      const p2Dead = makeInstance(lwCardP2, 'p2-dead', 'p2');
      const p1Alive = makeInstance(makeCard({ printId: 'P112B-P1-ALIVE', name: 'P1 ตัวรอด' }), 'p1-alive', 'p1');
      const p2Alive = makeInstance(makeCard({ printId: 'P112B-P2-ALIVE', name: 'P2 ตัวรอด' }), 'p2-alive', 'p2');

      const base = makeState(
        { avatarZone: [p1Alive], hell: [p1Dead] },
        { avatarZone: [p2Alive], hell: [p2Dead] },
        { currentTurnPlayerIndex: 0 } // p1 is Turn Player
      );

      // Simultaneous battle destruction: Turn Player's event fires first, then Opponent's
      const afterP1 = dispatchTriggersForEvent(base, {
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

      // Rulebook p. 23 LIFO: Turn Player triggers first -> Opponent triggers second -> Opponent resolves FIRST, Turn Player resolves LAST
      expect(afterBoth.pendingInteractiveTriggers).toHaveLength(2);
      expect(afterBoth.pendingInteractiveTriggers![0].controllerId).toBe('p2');
      expect(afterBoth.pendingInteractiveTriggers![1].controllerId).toBe('p1');
    });
  });

  // -------------------------------------------------------------------------
  // 2. Interactive Cost Trigger + All-or-Nothing Preflight (Rulebook pp. 12–13)
  // -------------------------------------------------------------------------
  describe('2. Interactive Cost Trigger + All-or-Nothing Preflight', () => {
    const costTriggerCard = makeCard({
      printId: 'P112B-COST-LIFE',
      name: 'ผู้พิทักษ์ประตูชีวิต',
      type: 'Avatar',
      mainEffect: 'เมื่อ LIFE Card ถูกหงาย, ทิ้งการ์ดบนมือ 1 ใบ : สร้าง Token "หุ่นเหล็ก" (POWER 2) 1 ใบ'
    });

    const costAst = makeAst(costTriggerCard.printId, [
      clause({
        sourceText: costTriggerCard.mainEffect,
        timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED' },
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{ kind: 'create_token', name: 'หุ่นเหล็ก', power: 2, color: 'ไร้สี', count: 1 }]
      })
    ]);

    it('enqueues COST prompt when hand has >= 1 card and resolves discard + token creation atomically', () => {
      expect(classifyCard(costTriggerCard).status).not.toBe('VERIFIED_WORKING');
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, costTriggerCard, costAst);

      const source = makeInstance(costTriggerCard, 'src-life-1', 'p1');
      const handCard = makeInstance(makeCard({ printId: 'P112B-HAND-1', name: 'การ์ดบนมือ' }), 'hand-1', 'p1');
      const state = makeState({ avatarZone: [source], hand: [handCard] });

      const res = resolveTriggeredEvent(state, {
        type: 'LIFE_REVEALED',
        playerId: 'p1',
        actorId: 'p1',
        instanceId: 'life-1',
        eventId: 'ev-life-cost-ok'
      }, undefined, undefined, { aiCache: cache });

      expect(res.ok).toBe(true);
      expect(res.pendingInteractive).toHaveLength(1);
      expect(res.state.pendingInteractiveTriggers).toHaveLength(1);
      const trigger = res.state.pendingInteractiveTriggers![0];
      expect(trigger.promptKind).toBe('COST');
      expect(res.state.players.p1.hand).toHaveLength(1); // Not yet discarded

      const resolved = resolvePendingInteractiveTrigger(res.state, trigger.id, {
        actorId: 'p1',
        costInstanceIds: ['hand-1']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.state.pendingInteractiveTriggers).toBeUndefined();
      expect(resolved.state.players.p1.hand).toHaveLength(0);
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('hand-1');
      expect(resolved.state.players.p1.avatarZone.some(a => a.card.name === 'หุ่นเหล็ก' && a.card.power === 2)).toBe(true);
    });

    it('aborts cleanly with 0 prompts queued and untouched GameState when hand is empty (All-or-Nothing)', () => {
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, costTriggerCard, costAst);

      const source = makeInstance(costTriggerCard, 'src-life-2', 'p1');
      const state = makeState({ avatarZone: [source], hand: [] });

      const res = resolveTriggeredEvent(state, {
        type: 'LIFE_REVEALED',
        playerId: 'p1',
        actorId: 'p1',
        instanceId: 'life-2',
        eventId: 'ev-life-cost-empty'
      }, undefined, undefined, { aiCache: cache });

      expect(res.ok).toBe(true);
      expect(res.pendingInteractive).toBeUndefined();
      expect(res.state.pendingInteractiveTriggers).toBeUndefined();
      expect(res.state.players.p1.avatarZone).toHaveLength(1);
      expect(res.state.players.p1.hell).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Interactive Modal Trigger ("เลือกปฏิบัติ")
  // -------------------------------------------------------------------------
  describe('3. Interactive Modal Trigger (เลือกปฏิบัติ)', () => {
    it('enqueues MODAL prompt and executes strictly the player-chosen option', () => {
      const modalConstruct = makeCard({
        printId: 'P112B-MODAL-C',
        name: 'แท่นบูชาสองทาง',
        type: 'Construct',
        power: 0,
        mainEffect:
          'เมื่อ Construct ใบนี้ถูกทำลาย : เลือกปฏิบัติ 1 อย่าง ดังนี้ 1) สร้าง Token "หุ่นแดง" (POWER 2) 1 ใบ 2) สร้าง Token "หุ่นฟ้า" (POWER 1) 1 ใบ'
      });
      expect(classifyCard(modalConstruct).status).not.toBe('VERIFIED_WORKING');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, modalConstruct, makeAst(modalConstruct.printId, [
        clause({
          sourceText: modalConstruct.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'CONSTRUCT_DESTROYED' },
          effects: [{
            kind: 'modal_choice',
            promptLabel: 'เลือกปฏิบัติ 1 อย่าง',
            options: [
              [{
                sourceText: 'สร้าง Token "หุ่นแดง" (POWER 2) 1 ใบ',
                conditions: [],
                effects: [{ kind: 'create_token', name: 'หุ่นแดง', power: 2, color: 'แดง', count: 1 }],
                continuousEffects: [],
                unresolved: []
              }],
              [{
                sourceText: 'สร้าง Token "หุ่นฟ้า" (POWER 1) 1 ใบ',
                conditions: [],
                effects: [{ kind: 'create_token', name: 'หุ่นฟ้า', power: 1, color: 'ฟ้า', count: 1 }],
                continuousEffects: [],
                unresolved: []
              }]
            ]
          }]
        })
      ]));

      const destroyedConstruct = makeInstance(modalConstruct, 'c-modal-1', 'p1');
      const state = makeState({ hell: [destroyedConstruct] });
      const event: GameEvent = {
        type: 'CONSTRUCT_LEFT',
        instanceId: 'c-modal-1',
        name: modalConstruct.name,
        playerId: 'p1',
        destroyed: true,
        eventId: 'ev-construct-modal-1'
      };

      const queuedState = dispatchTriggersForEvent(state, event, { aiCache: cache });
      expect(queuedState.pendingInteractiveTriggers).toHaveLength(1);
      const trigger = queuedState.pendingInteractiveTriggers![0];
      expect(trigger.promptKind).toBe('MODAL');

      // Choose Option 0 -> creates หุ่นแดง ONLY
      const opt0 = resolvePendingInteractiveTrigger(queuedState, trigger.id, {
        actorId: 'p1',
        selectedModalOptionIndex: 0
      });
      expect(opt0.ok).toBe(true);
      expect(opt0.status).toBe('RESOLVED');
      expect(opt0.state.players.p1.avatarZone.map(a => a.card.name)).toEqual(['หุ่นแดง']);

      // Choose Option 1 -> creates หุ่นฟ้า ONLY
      const opt1 = resolvePendingInteractiveTrigger(queuedState, trigger.id, {
        actorId: 'p1',
        selectedModalOptionIndex: 1
      });
      expect(opt1.ok).toBe(true);
      expect(opt1.status).toBe('RESOLVED');
      expect(opt1.state.players.p1.avatarZone.map(a => a.card.name)).toEqual(['หุ่นฟ้า']);

      // Dismissing removes from queue cleanly (and rejects non-controller)
      const wrongDismiss = dismissPendingInteractiveTrigger(queuedState, trigger.id, 'p2');
      expect(wrongDismiss.pendingInteractiveTriggers).toHaveLength(1);
      const dismissed = dismissPendingInteractiveTrigger(queuedState, trigger.id, 'p1');
      expect(dismissed.pendingInteractiveTriggers).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Phase 11.1 Fail-Closed & Zero Double-Firing
  // -------------------------------------------------------------------------
  describe('4. Phase 11.1 Fail-Closed & Zero Double-Firing', () => {
    it('NEVER enqueues an INCOMPLETE_TRANSLATION AST (Phase 11.1 fail-closed)', () => {
      const incompleteCard = makeCard({
        printId: 'P112B-INCOMPLETE',
        name: 'การ์ดแปลตกหล่น',
        mainEffect: 'คำสั่งเสีย : จั่วการ์ด 1 ใบ และทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
      });
      expect(classifyCard(incompleteCard).status).not.toBe('VERIFIED_WORKING');

      // Incomplete cached AST: omits draw_self(1), only has destroy_avatar
      const incompleteAst = makeAst(incompleteCard.printId, [
        clause({
          sourceText: incompleteCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED' },
          selector: OPP_AVATAR_SELECTOR,
          effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
        })
      ]);

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, incompleteCard, incompleteAst, true);

      const dead = makeInstance(incompleteCard, 'dead-inc-1', 'p1');
      const opp = makeInstance(makeCard({ printId: 'P112B-OPP-INC', name: 'ศัตรู' }), 'opp-inc-1', 'p2');
      const state = makeState({ hell: [dead] }, { avatarZone: [opp] });
      const event: GameEvent = {
        type: 'AVATAR_DESTROYED',
        instanceId: 'dead-inc-1',
        ownerId: 'p1',
        controllerId: 'p1',
        actorId: 'p2',
        eventId: 'ev-inc-1'
      };

      expect(collectInteractiveTriggers(state, event, { aiCache: cache })).toEqual([]);
      const dispatched = dispatchTriggersForEvent(state, event, { aiCache: cache });
      expect(dispatched.pendingInteractiveTriggers).toBeUndefined();
      expect(dispatched.players.p2.avatarZone).toHaveLength(1);
    });

    it('NEVER enqueues a duplicate interactive trigger for a VERIFIED_WORKING card even when seeded in AI cache', () => {
      const verifiedCard = makeCard({
        printId: 'BT01-041-UR',
        name: 'การ์ดยืนยันแล้ว',
        type: 'Avatar',
        mainEffect: 'คำสั่งเสีย : จั่วการ์ด 1 ใบ'
      });
      expect(classifyCard(verifiedCard).status).toBe('VERIFIED_WORKING');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, verifiedCard, makeAst(verifiedCard.printId, [
        clause({
          sourceText: verifiedCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED' },
          selector: OPP_AVATAR_SELECTOR,
          effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
        })
      ]));

      const dead = makeInstance(verifiedCard, 'dead-ver-1', 'p1');
      const opp = makeInstance(makeCard({ printId: 'P112B-OPP-V', name: 'ศัตรู' }), 'opp-ver-1', 'p2');
      const state = makeState({ hell: [dead] }, { avatarZone: [opp] });
      const event: GameEvent = {
        type: 'AVATAR_DESTROYED',
        instanceId: 'dead-ver-1',
        ownerId: 'p1',
        controllerId: 'p1',
        actorId: 'p2',
        eventId: 'ev-ver-1'
      };

      expect(collectInteractiveTriggers(state, event, { aiCache: cache })).toEqual([]);
      const dispatched = dispatchTriggersForEvent(state, event, { aiCache: cache });
      expect(dispatched.pendingInteractiveTriggers).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // 5. Pre-warm Filter, Deduplication & Fail-Silent Behavior
  // -------------------------------------------------------------------------
  describe('5. Deck AST Pre-warm Filter & Deduplication', () => {
    it('compiles strictly ONCE per unique unverified uncached trigger card and skips VERIFIED, cached, and non-trigger cards', async () => {
      const unverifiedTrigger = makeCard({
        printId: 'P112B-PREWARM-1',
        name: 'นักรบธรณีสูบ',
        mainEffect: 'เมื่อการ์ดใบนี้ถูกธรณีสูบตกนรก : จั่วการ์ด 1 ใบ'
      });
      const alreadyCachedTrigger = makeCard({
        printId: 'P112B-PREWARM-CACHED',
        name: 'นักรบแคชแล้ว',
        mainEffect: 'คำสั่งเสีย : สร้าง Token "หุ่นจิ๋ว" (POWER 1) 1 ใบ'
      });
      const verifiedCard = makeCard({
        printId: 'BT01-041-UR',
        name: 'การ์ดยืนยันแล้ว',
        mainEffect: 'คำสั่งเสีย : จั่วการ์ด 1 ใบ'
      });
      const vanillaCard = makeCard({
        printId: 'P112B-VANILLA',
        name: 'ทหารธรรมดา',
        mainEffect: ''
      });
      const nonTriggerActivatedCard = makeCard({
        printId: 'P112B-NON-TRIGGER',
        name: 'จอมเวทย์สั่งใช้',
        mainEffect: 'จ่าย 1 Gem : จั่วการ์ด 1 ใบ'
      });

      expect(classifyCard(unverifiedTrigger).status).not.toBe('VERIFIED_WORKING');
      expect(classifyCard(alreadyCachedTrigger).status).not.toBe('VERIFIED_WORKING');
      expect(classifyCard(verifiedCard).status).toBe('VERIFIED_WORKING');

      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      seedCache(cache, alreadyCachedTrigger, makeAst(alreadyCachedTrigger.printId, [
        clause({
          sourceText: alreadyCachedTrigger.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED' },
          effects: [{ kind: 'create_token', name: 'หุ่นจิ๋ว', power: 1, color: 'ไร้สี', count: 1 }]
        })
      ]));

      const fetchedPrintIds: string[] = [];
      const fetchCompile = async (printId: string): Promise<RuntimeCompileResponse> => {
        fetchedPrintIds.push(printId);
        return {
          fallback: false,
          compile: {
            status: 'COMPILE_CANDIDATE',
            printId,
            clauses: [
              clause({
                sourceText: unverifiedTrigger.mainEffect,
                timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED' },
                effects: [{ kind: 'draw_self', count: 1 }]
              })
            ],
            unsupportedReasons: [],
            fullySupported: true
          }
        };
      };

      // Pass 3 copies of unverifiedTrigger + 2 copies of cached + verified + vanilla + non-trigger
      const summary = await prewarmTriggerCandidates(
        [
          unverifiedTrigger,
          { ...unverifiedTrigger },
          { ...unverifiedTrigger },
          alreadyCachedTrigger,
          { ...alreadyCachedTrigger },
          verifiedCard,
          vanillaCard,
          nonTriggerActivatedCard
        ],
        { cache, fetchCompile, concurrency: 2 }
      );

      expect(fetchedPrintIds).toEqual(['P112B-PREWARM-1']);
      expect(summary.compiled).toBe(1);
      expect(summary.skippedVerified).toBe(1);
      expect(summary.skippedCached).toBe(1);
      expect(summary.skippedNonTrigger).toBe(2); // vanilla + non-trigger activated
      expect(summary.failed).toBe(0);
    });

    it('fails silently on network/timeout errors without throwing', async () => {
      const failingCard = makeCard({
        printId: 'P112B-PREWARM-FAIL',
        name: 'การ์ดเน็ตหลุด',
        mainEffect: 'คำสั่งเสีย : สร้าง Token "เงา" (POWER 1) 1 ใบ'
      });
      const cache = new EffectCache(new InMemoryLruEffectCacheStore());
      const summary = await prewarmTriggerCandidates([failingCard], {
        cache,
        fetchCompile: async () => {
          throw new Error('Simulated network outage');
        }
      });

      expect(summary.compiled).toBe(0);
      expect(summary.failed).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // 6. DUO_ENTERED & START_MAIN_PHASE Event Wiring
  // -------------------------------------------------------------------------
  describe('6. DUO_ENTERED & START_MAIN_PHASE Event Wiring', () => {
    it('emits DUO_ENTERED via declareDuo() and triggers a cached AI Duo effect through triggerEngine', () => {
      const duoLeader = makeCard({
        printId: 'P112B-DUO-LEADER',
        name: 'ผู้บัญชาการคู่หู',
        type: 'Avatar',
        mainEffect: '[Link ผู้ช่วยคู่หู]\nเมื่อเข้าสู่สถานะคู่หู ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
      });
      const duoPartner = makeCard({
        printId: 'P112B-DUO-PARTNER',
        name: 'ผู้ช่วยคู่หู',
        type: 'Avatar',
        mainEffect: ''
      });
      expect(classifyCard(duoLeader).status).not.toBe('VERIFIED_WORKING');

      // Seed the singleton runtime cache because declareDuo() -> appendGameEvents() -> dispatchTriggersForEvent()
      seedCache(getRuntimeEffectCache(), duoLeader, makeAst(duoLeader.printId, [
        clause({
          sourceText: '[Link ผู้ช่วยคู่หู]\nเมื่อเข้าสู่สถานะคู่หู ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ',
          timing: { mode: 'AUTOMATIC', event: 'DUO_ENTERED' },
          selector: OPP_AVATAR_SELECTOR,
          effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
        })
      ]));

      const leaderInst = makeInstance(duoLeader, 'duo-a', 'p1');
      const partnerInst = makeInstance(duoPartner, 'duo-b', 'p1');
      const oppTarget = makeInstance(makeCard({ printId: 'P112B-DUO-OPP', name: 'ศัตรูคู่หู' }), 'opp-duo-1', 'p2');

      const state = makeState(
        { avatarZone: [leaderInst, partnerInst] },
        { avatarZone: [oppTarget] }
      );

      const paired = declareDuo(state, 'duo-a', 'duo-b');
      expect(paired).not.toBeNull();
      expect(paired!.gameEvents?.some(entry => entry.event.type === 'DUO_ENTERED' && entry.event.instanceId === 'duo-a')).toBe(true);
      expect(paired!.pendingInteractiveTriggers).toHaveLength(1);
      expect(paired!.pendingInteractiveTriggers![0].eventType).toBe('DUO_ENTERED');
      expect(paired!.pendingInteractiveTriggers![0].promptKind).toBe('TARGET');

      const resolved = resolvePendingInteractiveTrigger(paired!, paired!.pendingInteractiveTriggers![0].id, {
        actorId: 'p1',
        selectedTargetIds: ['opp-duo-1']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.state.players.p2.avatarZone).toHaveLength(0);
      expect(resolved.state.players.p2.hell.map(c => c.instanceId)).toContain('opp-duo-1');
    });

    it('emits PHASE_STARTED(MAIN) in executeDrawPhase(), fires controller START_MAIN_PHASE AI trigger, and does NOT fire on opponent turn', () => {
      const startMainCard = makeCard({
        printId: 'P112B-START-MAIN',
        name: 'หอคอยรุ่งอรุณ',
        type: 'Construct',
        power: 0,
        mainEffect: 'ก่อนเริ่ม Main Phase ของเรา : สร้าง Token "ยามเช้า" (POWER 1) 1 ใบ'
      });
      expect(classifyCard(startMainCard).status).not.toBe('VERIFIED_WORKING');

      seedCache(getRuntimeEffectCache(), startMainCard, makeAst(startMainCard.printId, [
        clause({
          sourceText: startMainCard.mainEffect,
          timing: { mode: 'AUTOMATIC', event: 'BEFORE_MAIN_PHASE', phase: 'MAIN' },
          effects: [{ kind: 'create_token', name: 'ยามเช้า', power: 1, color: 'ไร้สี', count: 1 }]
        })
      ]));

      const construct = makeInstance(startMainCard, 'c-start-main', 'p1');
      const makeDeck = (prefix: string, owner: string) => [
        makeInstance(makeCard({ printId: `${prefix}-1`, name: 'จั่ว 1' }), `${prefix}-1`, owner),
        makeInstance(makeCard({ printId: `${prefix}-2`, name: 'จั่ว 2' }), `${prefix}-2`, owner),
        makeInstance(makeCard({ printId: `${prefix}-3`, name: 'จั่ว 3' }), `${prefix}-3`, owner)
      ];

      // Case A: p1's Draw Phase -> transitions to MAIN, emits PHASE_STARTED(MAIN), fires p1's Construct trigger
      const p1DrawState = makeState(
        { constructZone: [construct], deck: makeDeck('d-p1', 'p1') },
        { deck: makeDeck('d-p2', 'p2') },
        { currentPhase: 'DRAW', currentTurnPlayerIndex: 0 }
      );
      const afterP1Draw = executeDrawPhase(p1DrawState);
      expect(afterP1Draw.currentPhase).toBe('MAIN');
      expect(afterP1Draw.gameEvents?.some(entry => entry.event.type === 'PHASE_STARTED' && entry.event.phase === 'MAIN' && entry.event.playerId === 'p1')).toBe(true);
      expect(afterP1Draw.reactionWindow?.chain?.some(entry => entry.sourceCardId === 'c-start-main')).toBe(true);

      // Case B: p2's Draw Phase -> p1's controller-only START_MAIN_PHASE trigger MUST NOT fire
      const p2DrawState = makeState(
        { constructZone: [construct], deck: makeDeck('d2-p1', 'p1') },
        { deck: makeDeck('d2-p2', 'p2') },
        { currentPhase: 'DRAW', currentTurnPlayerIndex: 1 }
      );
      const afterP2Draw = executeDrawPhase(p2DrawState);
      expect(afterP2Draw.currentPhase).toBe('MAIN');
      expect(afterP2Draw.gameEvents?.some(entry => entry.event.type === 'PHASE_STARTED' && entry.event.phase === 'MAIN' && entry.event.playerId === 'p2')).toBe(true);
      expect(afterP2Draw.reactionWindow?.chain?.some(entry => entry.sourceCardId === 'c-start-main')).toBeFalsy();
      expect(afterP2Draw.pendingInteractiveTriggers).toBeUndefined();
    });
  });
});
