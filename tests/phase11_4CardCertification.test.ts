import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import type { GameEvent } from '../src/engine/gameEvents';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import {
  dispatchTriggersForEvent,
  resolvePendingInteractiveTrigger,
  resolveTriggeredEvent
} from '../src/engine/triggerEngine';
import {
  normalizeCardText,
  validateCompiledAst,
  type AiEffectAst,
  type AiEffectClause
} from '../src/engine/ai/effectAst';
import {
  EffectCache,
  InMemoryLruEffectCacheStore,
  currentCacheVersionContext
} from '../src/engine/ai/effectCache';
import {
  RUNTIME_CACHE_MODEL_ID,
  attemptInteractivePlacementResolution,
  resetRuntimeFallbackForTests
} from '../src/engine/ai/runtimeFallback';
import {
  VERIFIED_AI_CARD_REGISTRY,
  isCardAutoVerified,
  listAutoVerifiedPrintIds,
  modeAfterAiCompile,
  resolveCertifiedExecutionMode
} from '../src/engine/ai/executionMode';

// Load REAL official Thai card catalog directly from cards_clean.json — ZERO invented dummy texts.
const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

const CARD_BY_PRINT_ID = new Map<string, Card>();
for (const card of REAL_CARD_DB) {
  if (!CARD_BY_PRINT_ID.has(card.printId)) {
    CARD_BY_PRINT_ID.set(card.printId, card);
  }
}

function realCard(printId: string): Card {
  const found = CARD_BY_PRINT_ID.get(printId);
  if (!found) throw new Error(`Real card not found in cards_clean.json: ${printId}`);
  return found;
}

function makeInstance(card: Card, instanceId: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    layerModifiers: [],
    attachedInstances: [],
    ...overrides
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
  return {
    id: 'game-p114-cert',
    mode: 'DUEL',
    turnNumber: 2,
    roundNumber: 1,
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    playerOrder: ['p1', 'p2'],
    players: {
      p1: makePlayer('p1', p1Overrides),
      p2: makePlayer('p2', p2Overrides)
    },
    landMagicZone: null,
    limbo: [],
    eventLog: [],
    activeContinuousEffects: [],
    delayedTriggers: [],
    ...stateOverrides
  };
}

function makeFillerCards(count: number, prefix: string, ownerId: string, overrides: Partial<Card> = {}): CardInstance[] {
  const baseCard = realCard('BT01-004');
  return Array.from({ length: count }, (_, idx) =>
    makeInstance(
      { ...baseCard, printId: `${prefix}-P${idx}`, name: `${prefix} ${idx + 1}`, mainEffect: '', ...overrides },
      `${prefix}-${idx + 1}`,
      ownerId
    )
  );
}

function cl(overrides: Partial<AiEffectClause> & { sourceText: string }): AiEffectClause {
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

/**
 * Shared certification helper: asserts that
 * 1) Card comes verbatim from `cards_clean.json` and is NOT already deterministic `VERIFIED_WORKING`
 * 2) AST passes Phase 11.1 Semantic Completeness Gate (`fullySupported === true`, never `INCOMPLETE_TRANSLATION`)
 * 3) Card holds a fresh `AUTO_VERIFIED` certification in `executionMode.ts`
 * 4) Seeds the validated AST into a fresh `EffectCache` for real engine execution.
 */
function prepareCertifiedCard(
  printId: string,
  buildClauses: (normalizedText: string) => AiEffectClause[]
): { card: Card; ast: AiEffectAst; cache: EffectCache } {
  const card = realCard(printId);
  expect(classifyCard(card).status).not.toBe('VERIFIED_WORKING');

  const normalized = normalizeCardText(card.mainEffect ?? '');
  const ast = makeAst(card.printId, buildClauses(normalized));
  const validation = validateCompiledAst(ast, normalized, card.printId);
  expect(validation.ok).toBe(true);
  if (validation.ok) {
    expect(validation.ast.fullySupported).toBe(true);
  }

  const cert = resolveCertifiedExecutionMode(card, ast);
  expect(cert.mode).toBe('AUTO_VERIFIED');
  expect(isCardAutoVerified(card, ast)).toBe(true);

  const cache = new EffectCache(new InMemoryLruEffectCacheStore());
  cache.putCompile({
    printId: card.printId,
    mainEffect: card.mainEffect ?? '',
    context: currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID),
    ast,
    fullySupported: true
  });

  return { card, ast, cache };
}

const CERTIFIED_IN_SUITE = new Set<string>();
function trackCertified(printId: string): string {
  CERTIFIED_IN_SUITE.add(printId);
  return printId;
}

describe('Phase 11.4 — End-to-End Real Card Certification (`AUTO_VERIFIED`)', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  // -------------------------------------------------------------------------
  // 0. Certification Gate Guardrails (Fail-Closed & No Compile-Only Promotion)
  // -------------------------------------------------------------------------
  describe('0. AUTO_VERIFIED Fail-Closed Guardrails', () => {
    it('NEVER grants AUTO_VERIFIED from AST compilation alone, and revokes certification on text drift or INCOMPLETE_TRANSLATION', () => {
      // 1. Compile output alone can NEVER be AUTO_VERIFIED
      expect(modeAfterAiCompile({ fullySupported: true })).toBe('AUTO_CANDIDATE');
      expect(modeAfterAiCompile({ fullySupported: false })).toBe('MANUAL');

      // 2. Unregistered real card with valid Phase 11.1 AST gets AUTO_CANDIDATE, NOT AUTO_VERIFIED
      const uncertifiedCard = realCard('BT08-048'); // ขายแดก !!! — intentionally not in VERIFIED_AI_CARD_REGISTRY
      const uncertifiedText = normalizeCardText(uncertifiedCard.mainEffect ?? '');
      const validUncertifiedAst = makeAst(uncertifiedCard.printId, [
        cl({
          sourceText: uncertifiedText,
          cost: {
            kind: 'discard_from_hand',
            count: 1,
            selector: { controller: 'self', cardTypes: ['Modification Magic'], zones: ['บนมือ'] }
          },
          effects: [{ kind: 'draw_self', count: 2 }]
        })
      ]);
      expect(validateCompiledAst(validUncertifiedAst, uncertifiedText, uncertifiedCard.printId).ok).toBe(true);
      const uncertifiedMode = resolveCertifiedExecutionMode(uncertifiedCard, validUncertifiedAst);
      expect(uncertifiedMode.mode).toBe('AUTO_CANDIDATE');
      expect(isCardAutoVerified(uncertifiedCard, validUncertifiedAst)).toBe(false);

      // 3. Certified card whose text changes automatically drops out of AUTO_VERIFIED (stale hash)
      const certifiedCard = realCard('BT04-044');
      const driftedCard: Card = {
        ...certifiedCard,
        mainEffect: `${certifiedCard.mainEffect} และจั่วการ์ด 1 ใบ`
      };
      const driftedMode = resolveCertifiedExecutionMode(driftedCard);
      expect(driftedMode.mode).toBe('NEEDS_REVIEW');
      expect(driftedMode.reason).toBe('CERTIFICATION_STALE_TEXT_OR_VERSION');
      expect(isCardAutoVerified(driftedCard)).toBe(false);

      // 4. Certified card whose AST fails Phase 11.1 (INCOMPLETE_TRANSLATION) immediately drops to MANUAL
      const incompleteAst = makeAst(certifiedCard.printId, [
        cl({
          sourceText: normalizeCardText(certifiedCard.mainEffect ?? ''),
          // Deliberately omits discard_from_hand cost!
          selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
          effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
        })
      ]);
      const incompleteMode = resolveCertifiedExecutionMode(certifiedCard, incompleteAst);
      expect(incompleteMode.mode).toBe('MANUAL');
      expect(incompleteMode.reason).toBe('INCOMPLETE_TRANSLATION');
      expect(isCardAutoVerified(certifiedCard, incompleteAst)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 1. Ubiquitous Staples / Normal & React Magic (5 real cards)
  // -------------------------------------------------------------------------
  describe('1. Ubiquitous Staples — Normal & React Magic', () => {
    it('[BT04-044] บีมมมมมมมมมม — pays discard cost and destroys chosen opponent Avatar', async () => {
      const id = trackCertified('BT04-044');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          cost: { kind: 'discard_from_hand', count: 1 },
          selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
          effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
        })
      ]);

      const magicInst = makeInstance(card, 'm-beam', 'p1');
      const costCard = makeInstance(realCard('BT01-004'), 'p1-hand-cost', 'p1');
      const opp1 = makeInstance(realCard('BT01-004'), 'p2-av-1', 'p2');
      const opp2 = makeInstance(realCard('BT01-007'), 'p2-av-2', 'p2');
      const state = makeState({ hand: [costCard], magicZone: [magicInst] }, { avatarZone: [opp1, opp2] });

      // Without bindings -> NEEDS_INPUT (Cost prompt)
      const needs = await attemptInteractivePlacementResolution(state, magicInst, { actorId: 'p1', cache });
      expect(needs.outcome).toBe('NEEDS_INPUT');

      // With chosen cost + target -> pays discard cost to Hell & destroys ONLY p2-av-2
      const res = await attemptInteractivePlacementResolution(state, magicInst, {
        actorId: 'p1',
        costInstanceIds: ['p1-hand-cost'],
        selectedTargetIds: ['p2-av-2'],
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        expect(res.state.players.p1.hand).toHaveLength(0);
        expect(res.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-hand-cost');
        expect(res.state.players.p2.avatarZone.map(a => a.instanceId)).toEqual(['p2-av-1']);
        expect(res.state.players.p2.hell.map(c => c.instanceId)).toContain('p2-av-2');
      }
    });

    it('[BT01-036] เมตตาระยะยาว — destroys every opponent Avatar on field while preserving own Avatars', async () => {
      const id = trackCertified('BT01-036');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          effects: [{ kind: 'destroy_avatar', target: 'all_opponent_avatars' }]
        })
      ]);

      const magicInst = makeInstance(card, 'm-wipe', 'p1');
      const ownAv = makeInstance(realCard('BT01-004'), 'p1-av-1', 'p1');
      const opp1 = makeInstance(realCard('BT01-004'), 'p2-av-1', 'p2');
      const opp2 = makeInstance(realCard('BT01-007'), 'p2-av-2', 'p2');
      const state = makeState(
        { avatarZone: [ownAv], magicZone: [magicInst] },
        { avatarZone: [opp1, opp2] }
      );

      const res = await attemptInteractivePlacementResolution(state, magicInst, { actorId: 'p1', cache });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        expect(res.state.players.p1.avatarZone.map(a => a.instanceId)).toEqual(['p1-av-1']);
        expect(res.state.players.p2.avatarZone).toHaveLength(0);
        expect(res.state.players.p2.hell.map(c => c.instanceId)).toEqual(expect.arrayContaining(['p2-av-1', 'p2-av-2']));
      }
    });

    it('[SD01-018] ความยุติธรรมสำหรับนนทก — requires discarding a {symbol เทพ} Avatar and draws 2 cards', async () => {
      const id = trackCertified('SD01-018');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          cost: {
            kind: 'discard_from_hand',
            count: 1,
            selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนมือ'], symbol: 'เทพ' }
          },
          effects: [{ kind: 'draw_self', count: 2 }]
        })
      ]);

      const magicInst = makeInstance(card, 'm-justice', 'p1');
      const godAvatar = makeInstance({ ...realCard('BT01-004'), symbol: 'เทพ' }, 'p1-god-hand', 'p1');
      const nonGodAvatar = makeInstance({ ...realCard('BT01-007'), symbol: 'สัตว์' }, 'p1-beast-hand', 'p1');
      const deckCards = makeFillerCards(3, 'p1-deck', 'p1');

      // Negative All-or-Nothing check: hand has ONLY non-เทพ Avatar -> UNAVAILABLE, deck untouched
      const failState = makeState({ hand: [nonGodAvatar], deck: deckCards, magicZone: [magicInst] });
      const blocked = await attemptInteractivePlacementResolution(failState, magicInst, { actorId: 'p1', cache });
      expect(blocked.outcome).toBe('UNAVAILABLE');
      expect(blocked.state.players.p1.deck).toHaveLength(3);

      // Positive path: discard {symbol เทพ} Avatar -> draws 2 cards
      const okState = makeState({ hand: [godAvatar, nonGodAvatar], deck: deckCards, magicZone: [magicInst] });
      const res = await attemptInteractivePlacementResolution(okState, magicInst, {
        actorId: 'p1',
        costInstanceIds: ['p1-god-hand'],
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        expect(res.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-god-hand');
        expect(res.state.players.p1.hand).toHaveLength(3); // 1 remaining + 2 drawn
        expect(res.state.players.p1.deck).toHaveLength(1);
      }
    });

    it('[BT02-052] เอากล้วยมานี่ย์ !!!!!! — React Magic reduces chosen opponent Avatar POWER by -2 until end of turn', async () => {
      const id = trackCertified('BT02-052');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
          selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
          effects: [{ kind: 'modify_power', target: 'selected_avatar', amount: -2, duration: 'END_OF_TURN' }]
        })
      ]);

      const reactInst = makeInstance(card, 'm-banana', 'p1');
      const oppAttacker = makeInstance({ ...realCard('BT01-007'), power: 5 }, 'p2-atk', 'p2');
      const state = makeState({ magicZone: [reactInst] }, { avatarZone: [oppAttacker] });

      const res = await attemptInteractivePlacementResolution(state, reactInst, {
        actorId: 'p1',
        triggerEvent: 'ATTACK_DECLARED',
        selectedTargetIds: ['p2-atk'],
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        const updatedOpp = res.state.players.p2.avatarZone[0];
        expect(calculateNetPower(updatedOpp)).toBe(3); // 5 - 2
        expect(updatedOpp.layerModifiers.some(m => m.powerMod === -2 && m.expiresAt === 'END_OF_TURN')).toBe(true);
      }
    });

    it('[BT03-047] ไม่เจ้ายังไม่พร้อม — React Magic forces summoned Avatar into Rested state', async () => {
      const id = trackCertified('BT03-047');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' },
          selector: { controller: 'either', cardTypes: ['Avatar'], zones: ['Avatar Zone'] },
          effects: [{ kind: 'set_avatar_rest', target: 'selected_avatar', rested: true }]
        })
      ]);

      const reactInst = makeInstance(card, 'm-not-ready', 'p1');
      const summonedOpp = makeInstance(realCard('BT01-007'), 'p2-new-av', 'p2', { isRested: false });
      const state = makeState({ magicZone: [reactInst] }, { avatarZone: [summonedOpp] });

      const res = await attemptInteractivePlacementResolution(state, reactInst, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        selectedTargetIds: ['p2-new-av'],
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        expect(res.state.players.p2.avatarZone[0].isRested).toBe(true);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 2. Juti (จุติ) with Cost (2 real cards)
  // -------------------------------------------------------------------------
  describe('2. Juti (จุติ) with Cost', () => {
    it('[BT02-019] โอดิน พ่อทุกสถาบัน แห่ง แอสการ์ด — Juti mills 9 cards as Cost, tutors {symbol เทพ} Avatar from Deck, and skips on free summon', async () => {
      const id = trackCertified('BT02-019');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' },
          cost: { kind: 'mill', count: 9 },
          effects: [{ kind: 'search_deck', cardType: 'Avatar', symbol: 'เทพ', count: 1 }]
        })
      ]);

      const odin = makeInstance(card, 'p1-odin', 'p1');
      const topNine = makeFillerCards(9, 'mill-fodder', 'p1', { symbol: 'คน' });
      const targetGod = makeInstance({ ...realCard('BT01-004'), symbol: 'เทพ', mainEffect: '' }, 'p1-deck-god', 'p1');
      const extraDeck = makeFillerCards(2, 'extra-deck', 'p1', { symbol: 'คน' });
      const state = makeState({
        avatarZone: [odin],
        deck: [...topNine, targetGod, ...extraDeck]
      });

      // Free summon (includeJuti: false) MUST NOT mill or search
      const freeSummon = await attemptInteractivePlacementResolution(state, odin, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: false,
        cache
      });
      expect(freeSummon.outcome).toBe('EXECUTED');
      if (freeSummon.outcome === 'EXECUTED') {
        expect(freeSummon.state.players.p1.hell).toHaveLength(0);
        expect(freeSummon.state.players.p1.hand).toHaveLength(0);
      }

      // Paid Juti summon -> mills 9 to Hell, tutors p1-deck-god to hand, remaining 2 cards in Deck
      const jutiRes = await attemptInteractivePlacementResolution(state, odin, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(jutiRes.outcome).toBe('EXECUTED');
      if (jutiRes.outcome === 'EXECUTED') {
        expect(jutiRes.state.players.p1.hell).toHaveLength(9);
        expect(jutiRes.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-deck-god']);
        expect(jutiRes.state.players.p1.deck).toHaveLength(2);
      }
    });

    it('[BT08-024] อีสานสลิงเกอร์ ปิ๊ก — Juti mills 3 cards as Cost and tutors Land Magic "โคกอีสานนูน" from Deck/Hell', async () => {
      const id = trackCertified('BT08-024');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' },
          cost: { kind: 'mill', count: 3 },
          effects: [{
            kind: 'search_deck_or_hell_to_hand',
            cardType: 'Magic',
            name: { kind: 'exact-name', value: 'โคกอีสานนูน', matching: 'EXACT_CARD_NAME' },
            count: 1
          }]
        })
      ]);

      const pik = makeInstance(card, 'p1-pik', 'p1');
      const topThree = makeFillerCards(3, 'pik-mill', 'p1');
      const landCard = makeInstance(
        { ...realCard('SD01-020'), printId: 'BT08-LAND-TEST', name: 'โคกอีสานนูน', type: 'Magic', subtype: 'Land', mainEffect: '' },
        'p1-khok-land',
        'p1'
      );
      const state = makeState({
        avatarZone: [pik],
        deck: [...topThree, landCard]
      });

      const res = await attemptInteractivePlacementResolution(state, pik, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: true,
        cache
      });
      expect(res.outcome).toBe('EXECUTED');
      if (res.outcome === 'EXECUTED') {
        expect(res.state.players.p1.hell).toHaveLength(3);
        expect(res.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-khok-land']);
        expect(res.state.players.p1.deck).toHaveLength(0);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 3. Attack / Kill / Battle Triggers (3 real cards)
  // -------------------------------------------------------------------------
  describe('3. Attack / Kill / Battle Triggers', () => {
    it('[BT02-004] พี่เช 10 ล้อท่าอิฐ — queues interactive discard cost on ATTACK_DECLARED via Phase 11.2b, buffs +2, and enforces ONCE_PER_TURN', () => {
      const id = trackCertified('BT02-004');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', frequency: 'ONCE_PER_TURN', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' },
          cost: { kind: 'discard_from_hand', count: 1 },
          effects: [{ kind: 'modify_power', target: 'source_avatar', amount: 2, duration: 'END_OF_TURN' }]
        })
      ]);

      const trucker = makeInstance(card, 'p1-trucker', 'p1');
      const basePower = calculateNetPower(trucker);
      const handCost = makeInstance(realCard('BT01-007'), 'p1-cost-1', 'p1');
      const handExtra = makeInstance(realCard('BT01-007'), 'p1-cost-2', 'p1');
      const opp = makeInstance(realCard('BT01-004'), 'p2-def', 'p2');
      const state = makeState({ avatarZone: [trucker], hand: [handCost, handExtra] }, { avatarZone: [opp] });

      const attackEv1: GameEvent = {
        type: 'ATTACK_DECLARED',
        attackerId: 'p1-trucker',
        targetId: 'p2-def',
        playerId: 'p1',
        eventId: 'ev-bt02-004-atk-1'
      };
      const queued = dispatchTriggersForEvent(state, attackEv1, { aiCache: cache });
      expect(queued.pendingInteractiveTriggers).toHaveLength(1);
      expect(queued.pendingInteractiveTriggers![0].promptKind).toBe('COST');

      const resolved = resolvePendingInteractiveTrigger(queued, queued.pendingInteractiveTriggers![0].id, {
        actorId: 'p1',
        costInstanceIds: ['p1-cost-1']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-cost-1');
      expect(calculateNetPower(resolved.state.players.p1.avatarZone[0])).toBe(basePower + 2);

      // Second attack in the SAME turn must NOT re-queue (ONCE_PER_TURN enforced)
      const attackEv2: GameEvent = {
        type: 'ATTACK_DECLARED',
        attackerId: 'p1-trucker',
        targetId: 'p2-def',
        playerId: 'p1',
        eventId: 'ev-bt02-004-atk-2'
      };
      const secondDispatch = dispatchTriggersForEvent(resolved.state, attackEv2, { aiCache: cache });
      expect(secondDispatch.pendingInteractiveTriggers).toBeUndefined();
    });

    it('[BT03-008] กาฬสินธุ์แมน — fires ON_KILL_AVATAR when surviving battle and does NOT fire when destroyed in battle (Rulebook p.23)', () => {
      const id = trackCertified('BT03-008');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'ON_KILL_AVATAR', eventSubject: 'SOURCE' },
          effects: [{ kind: 'modify_power', target: 'source_avatar', amount: 1, duration: 'PERMANENT' }]
        })
      ]);

      const hero = makeInstance(card, 'p1-kalasin', 'p1');
      const basePower = calculateNetPower(hero);
      const state = makeState({ avatarZone: [hero] });

      // Mutual destruction (destroyedAttacker: true) -> Rulebook p.23 survival gate blocks trigger!
      const mutualRes = resolveTriggeredEvent(state, {
        type: 'BATTLE_ENDED',
        attackerId: 'p1-kalasin',
        targetId: 'p2-def',
        playerId: 'p1',
        destroyedDefender: true,
        destroyedAttacker: true,
        eventId: 'ev-kalasin-mutual'
      }, undefined, undefined, { aiCache: cache });
      expect(mutualRes.ok).toBe(true);
      expect(mutualRes.resolved).toHaveLength(0);
      expect(calculateNetPower(mutualRes.state.players.p1.avatarZone[0])).toBe(basePower);

      // Clean win (destroyedDefender: true, destroyedAttacker: false) -> POWER +1 PERMANENT!
      const winRes = resolveTriggeredEvent(state, {
        type: 'BATTLE_ENDED',
        attackerId: 'p1-kalasin',
        targetId: 'p2-def',
        playerId: 'p1',
        destroyedDefender: true,
        destroyedAttacker: false,
        eventId: 'ev-kalasin-win'
      }, undefined, undefined, { aiCache: cache });
      expect(winRes.ok).toBe(true);
      expect(winRes.resolved).toHaveLength(1);
      expect(calculateNetPower(winRes.state.players.p1.avatarZone[0])).toBe(basePower + 1);
    });

    it('[SD03-002] นายนิรยบาล พ่อจีจ้า — ATTACK_DECLARED trigger mills 2 cards (ธรณีสูบ) and grants POWER +1 until end of turn', () => {
      const id = trackCertified('SD03-002');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' },
          effects: [
            { kind: 'mill_self', count: 2 },
            { kind: 'modify_power', target: 'source_avatar', amount: 1, duration: 'END_OF_TURN' }
          ]
        })
      ]);

      const warden = makeInstance(card, 'p1-warden', 'p1');
      const basePower = calculateNetPower(warden);
      const deckCards = makeFillerCards(4, 'hell-mill', 'p1');
      const state = makeState({ avatarZone: [warden], deck: deckCards });

      const res = resolveTriggeredEvent(state, {
        type: 'ATTACK_DECLARED',
        attackerId: 'p1-warden',
        targetId: 'p2-def',
        playerId: 'p1',
        eventId: 'ev-sd03-002-atk'
      }, undefined, undefined, { aiCache: cache });

      expect(res.ok).toBe(true);
      expect(res.resolved).toHaveLength(1);
      expect(res.state.players.p1.deck).toHaveLength(2);
      expect(res.state.players.p1.hell).toHaveLength(2);
      expect(res.state.gameEvents?.some(entry => entry.event.type === 'DECK_MILLED' && entry.event.cardInstanceIds.length === 2)).toBe(true);
      expect(calculateNetPower(res.state.players.p1.avatarZone[0])).toBe(basePower + 1);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Last Words (คำสั่งเสีย) Triggers (2 real cards)
  // -------------------------------------------------------------------------
  describe('4. Last Words (คำสั่งเสีย) Triggers', () => {
    it('[BT03-027] แมลงปอมีพิษ — Last Words queues interactive TARGET prompt via Phase 11.2b and destroys chosen Cost <= 4 Avatar', () => {
      const id = trackCertified('BT03-027');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
          selector: { controller: 'either', cardTypes: ['Avatar'], zones: ['บนสนาม'], cost: { comparison: 'at_most', value: 4 } },
          effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
        })
      ]);

      const dragonfly = makeInstance(card, 'p1-dragonfly', 'p1');
      const lowCostOpp = makeInstance({ ...realCard('BT01-007'), cost: 3 }, 'p2-low-cost', 'p2');
      const highCostOpp = makeInstance({ ...realCard('BT02-019'), cost: 6 }, 'p2-high-cost', 'p2');
      const state = makeState(
        { hell: [dragonfly] },
        { avatarZone: [lowCostOpp, highCostOpp] }
      );

      const destroyedEv: GameEvent = {
        type: 'AVATAR_DESTROYED',
        instanceId: 'p1-dragonfly',
        ownerId: 'p1',
        controllerId: 'p1',
        actorId: 'p2',
        eventId: 'ev-bt03-027-lw'
      };
      const queued = dispatchTriggersForEvent(state, destroyedEv, { aiCache: cache });
      expect(queued.pendingInteractiveTriggers).toHaveLength(1);
      expect(queued.pendingInteractiveTriggers![0].promptKind).toBe('TARGET');

      // High-cost (>4) Avatar is illegal; Cost <= 4 Avatar resolves cleanly
      const resolved = resolvePendingInteractiveTrigger(queued, queued.pendingInteractiveTriggers![0].id, {
        actorId: 'p1',
        selectedTargetIds: ['p2-low-cost']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.state.players.p2.avatarZone.map(a => a.instanceId)).toEqual(['p2-high-cost']);
      expect(resolved.state.players.p2.hell.map(c => c.instanceId)).toContain('p2-low-cost');
    });

    it('[BT01-012] ลูกแม่ศรีนวล — Last Words flips 1 face-up LIFE Card back face-down', () => {
      const id = trackCertified('BT01-012');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
          effects: [{ kind: 'flip_life', player: 'self', face: 'down', count: 1 }]
        })
      ]);

      const spirit = makeInstance(card, 'p1-spirit', 'p1');
      const life1 = makeInstance(realCard('SD01-021'), 'p1-life-1', 'p1', { isFaceUp: true });
      const life2 = makeInstance(realCard('SD01-022'), 'p1-life-2', 'p1', { isFaceUp: true });
      const state = makeState({ hell: [spirit], lifeDeck: [life1, life2] });

      const res = resolveTriggeredEvent(state, {
        type: 'AVATAR_DESTROYED',
        instanceId: 'p1-spirit',
        ownerId: 'p1',
        controllerId: 'p1',
        actorId: 'p2',
        eventId: 'ev-bt01-012-lw'
      }, undefined, undefined, { aiCache: cache });

      expect(res.ok).toBe(true);
      expect(res.resolved).toHaveLength(1);
      expect(res.state.players.p1.lifeDeck.filter(l => l.isFaceUp)).toHaveLength(1);
      expect(res.state.players.p1.lifeDeck.filter(l => !l.isFaceUp)).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Construct / Land Magic Lifecycle & Phase Triggers (3 real cards)
  // -------------------------------------------------------------------------
  describe('5. Construct / Land Magic Lifecycle & Phase Triggers', () => {
    it('[BT06-070] ตู้วารีบำบัด — Construct placement safety keeps Draw Phase activated clause from firing on placement', async () => {
      const id = trackCertified('BT06-070');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'ACTIVATED', phase: 'DRAW' },
          cost: { kind: 'sacrifice_avatar', count: 1 },
          effects: [{ kind: 'flip_life', player: 'self', face: 'down', count: 1 }]
        })
      ]);

      const construct = makeInstance(card, 'p1-water-box', 'p1');
      const lifeUp = makeInstance(realCard('SD01-021'), 'p1-life-up', 'p1', { isFaceUp: true });
      const state = makeState({ constructZone: [construct], lifeDeck: [lifeUp] });

      // Placement MUST NOT sacrifice or flip LIFE
      const placed = await attemptInteractivePlacementResolution(state, construct, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(placed.state.players.p1.constructZone.map(c => c.instanceId)).toEqual(['p1-water-box']);
        expect(placed.state.players.p1.lifeDeck[0].isFaceUp).toBe(true);
      }
    });

    it('[BT01-047] เขาไกรลาสเอียง — Land Magic does NOT mill on placement and mills 2 on ATTACK_DECLARED via triggerEngine', async () => {
      const id = trackCertified('BT01-047');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED' },
          effects: [{ kind: 'mill_self', count: 2 }]
        })
      ]);

      const land = makeInstance(card, 'land-kailas-tilt', 'p1');
      const state = makeState(
        { deck: makeFillerCards(4, 'p1-d', 'p1') },
        { deck: makeFillerCards(4, 'p2-d', 'p2') },
        { landMagicZone: land }
      );

      // Placement MUST NOT fire ATTACK_DECLARED mill
      const placed = await attemptInteractivePlacementResolution(state, land, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(placed.state.players.p1.deck).toHaveLength(4);
        expect(placed.state.players.p1.hell).toHaveLength(0);
      }

      // Real ATTACK_DECLARED event fires Land Magic trigger via triggerEngine -> mills 2 cards
      const triggered = resolveTriggeredEvent(state, {
        type: 'ATTACK_DECLARED',
        attackerId: 'p1-atk',
        targetId: 'p2-def',
        playerId: 'p1',
        eventId: 'ev-bt01-047-atk'
      }, undefined, undefined, { aiCache: cache });
      expect(triggered.ok).toBe(true);
      expect(triggered.resolved).toHaveLength(1);
      expect(triggered.state.players.p1.deck).toHaveLength(2);
      expect(triggered.state.players.p1.hell).toHaveLength(2);
    });

    it('[BT01-007] แม่กบ — does NOT fire END_PHASE on placement, buffs +1 on own END_PHASE, and ignores opponent END_PHASE', async () => {
      const id = trackCertified('BT01-007');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'AUTOMATIC', event: 'PHASE_STARTED', phase: 'END' },
          effects: [{ kind: 'modify_power', target: 'source_avatar', amount: 1, duration: 'PERMANENT' }]
        })
      ]);

      const frog = makeInstance(card, 'p1-frog', 'p1');
      const basePower = calculateNetPower(frog);
      const state = makeState({ avatarZone: [frog] });

      // Placement safety
      const placed = await attemptInteractivePlacementResolution(state, frog, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        expect(calculateNetPower(placed.state.players.p1.avatarZone[0])).toBe(basePower);
      }

      // Opponent's End Phase MUST NOT fire
      const oppEnd = resolveTriggeredEvent(state, {
        type: 'PHASE_STARTED',
        phase: 'END',
        playerId: 'p2',
        turnNumber: 2,
        eventId: 'ev-bt01-007-opp-end'
      }, undefined, undefined, { aiCache: cache });
      expect(oppEnd.resolved).toHaveLength(0);
      expect(calculateNetPower(oppEnd.state.players.p1.avatarZone[0])).toBe(basePower);

      // Controller's End Phase -> POWER +1
      const ownEnd = resolveTriggeredEvent(state, {
        type: 'PHASE_STARTED',
        phase: 'END',
        playerId: 'p1',
        turnNumber: 2,
        eventId: 'ev-bt01-007-own-end'
      }, undefined, undefined, { aiCache: cache });
      expect(ownEnd.ok).toBe(true);
      expect(ownEnd.resolved).toHaveLength(1);
      expect(calculateNetPower(ownEnd.state.players.p1.avatarZone[0])).toBe(basePower + 1);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Continuous Effects (ต่อเนื่อง) (3 real cards)
  // -------------------------------------------------------------------------
  describe('6. Continuous Effects (ต่อเนื่อง)', () => {
    it('[BT01-004] หนุมาน — Continuous Layer 1 perSymbolCountPower scales with own {symbol เทพ} Avatars', async () => {
      const id = trackCertified('BT01-004');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{ layer: 1, powerMod: 0, targetSelf: true, perSymbolCountPower: { symbol: 'เทพ', amount: 1 } }]
        })
      ]);

      const hanuman = makeInstance(card, 'p1-hanuman', 'p1');
      const basePower = hanuman.card.power ?? 0;
      const allyGod = makeInstance({ ...realCard('BT01-007'), symbol: 'เทพ', mainEffect: '' }, 'p1-god-ally', 'p1');
      const allyNonGod = makeInstance({ ...realCard('BT01-007'), symbol: 'สัตว์', mainEffect: '' }, 'p1-beast-ally', 'p1');
      const state = makeState({ avatarZone: [hanuman, allyGod, allyNonGod] });

      const placed = await attemptInteractivePlacementResolution(state, hanuman, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        const expectedGodCount = state.players.p1.avatarZone.filter(a => a.card.symbol === 'เทพ').length;
        const recomputed = recomputeContinuousEffects(placed.state);
        expect(calculateNetPower(recomputed.players.p1.avatarZone[0])).toBe(basePower + expectedGodCount);
      }
    });

    it('[SD01-020] เขาไกรลาส — Land Magic Continuous Layer 2 buffs POWER +1 to all {symbol เทพ} Avatars on both sides', async () => {
      const id = trackCertified('SD01-020');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{ layer: 2, powerMod: 1, targetCardType: 'Avatar', targetController: 'ANY', targetSymbol: 'เทพ' }]
        })
      ]);

      const kailas = makeInstance(card, 'land-kailas', 'p1');
      const p1God = makeInstance({ ...realCard('BT01-007'), symbol: 'เทพ', power: 3, mainEffect: '' }, 'p1-god', 'p1');
      const p1Human = makeInstance({ ...realCard('BT01-007'), symbol: 'คน', power: 3, mainEffect: '' }, 'p1-human', 'p1');
      const p2God = makeInstance({ ...realCard('BT01-007'), symbol: 'เทพ', power: 2, mainEffect: '' }, 'p2-god', 'p2');
      const state = makeState(
        { avatarZone: [p1God, p1Human] },
        { avatarZone: [p2God] },
        { landMagicZone: kailas }
      );

      const placed = await attemptInteractivePlacementResolution(state, kailas, { actorId: 'p1', cache });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        const recomputed = recomputeContinuousEffects(placed.state);
        expect(calculateNetPower(recomputed.players.p1.avatarZone[0])).toBe(4); // p1 เทพ: 3 + 1
        expect(calculateNetPower(recomputed.players.p1.avatarZone[1])).toBe(3); // p1 คน: unchanged
        expect(calculateNetPower(recomputed.players.p2.avatarZone[0])).toBe(3); // p2 เทพ: 2 + 1
      }
    });

    it('[BT04-032] พลปืนอาณาจักรของแพง — grants keyword "เตะไข่" ONLY while named ally is on own Avatar Zone', async () => {
      const id = trackCertified('BT04-032');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          timing: { mode: 'CONTINUOUS' },
          continuousEffects: [{
            layer: 1,
            powerMod: 0,
            targetSelf: true,
            grantKeyword: 'เตะไข่',
            requiresAllyNamed: 'ราชาอาณาจักรของแพง พระเจ้านิโคไล'
          }]
        })
      ]);

      const rifleman = makeInstance(card, 'p1-rifleman', 'p1');
      const kingNikolai = makeInstance(
        { ...realCard('BT01-007'), name: 'ราชาอาณาจักรของแพง พระเจ้านิโคไล', mainEffect: '' },
        'p1-king',
        'p1'
      );

      // With named ally -> has keyword เตะไข่
      const withKingState = makeState({ avatarZone: [rifleman, kingNikolai] });
      const placed = await attemptInteractivePlacementResolution(withKingState, rifleman, {
        actorId: 'p1',
        triggerEvent: 'AVATAR_SUMMONED',
        cache
      });
      expect(placed.outcome).toBe('EXECUTED');
      if (placed.outcome === 'EXECUTED') {
        const recomputedWith = recomputeContinuousEffects(placed.state);
        expect(recomputedWith.players.p1.avatarZone[0].grantedKeywords).toContain('เตะไข่');
        expect(avatarHasKeyword(recomputedWith.players.p1.avatarZone[0], 'เตะไข่', recomputedWith.turnNumber)).toBe(true);

        // Once named ally leaves Avatar Zone -> recompute revokes continuous grantedKeywords
        const withoutKingState: GameState = {
          ...recomputedWith,
          players: {
            ...recomputedWith.players,
            p1: {
              ...recomputedWith.players.p1,
              avatarZone: [recomputedWith.players.p1.avatarZone[0]],
              hell: [kingNikolai]
            }
          }
        };
        const recomputedWithout = recomputeContinuousEffects(withoutKingState);
        expect(recomputedWithout.players.p1.avatarZone[0].grantedKeywords ?? []).not.toContain('เตะไข่');
      }
    });
  });

  // -------------------------------------------------------------------------
  // 7. Modal Choice (เลือกปฏิบัติ) & Conditional (ถ้า... / หาก...) (2 real cards)
  // -------------------------------------------------------------------------
  describe('7. Modal Choice (เลือกปฏิบัติ) & Conditional (ถ้า... / หาก...)', () => {
    it('[BT09-056] Skill : Full Drive — executes Option 0 (Deck search) and Option 1 (Hell recovery + conditional draw when Magic in Hell >= 8 vs < 8)', async () => {
      const id = trackCertified('BT09-056');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          effects: [{
            kind: 'modal_choice',
            promptLabel: 'เลือกปฏิบัติ 1 อย่าง',
            options: [
              [cl({
                sourceText: 'นำ Avatar "เรื่องราว" 1 ใบ จาก Deck เราขึ้นมือ จากนั้นสับ Deck',
                effects: [{
                  kind: 'search_deck',
                  cardType: 'Avatar',
                  name: { kind: 'quoted-word', value: 'เรื่องราว', matching: 'DELIMITED_WORD_SEQUENCE' },
                  count: 1
                }]
              })],
              [cl({
                sourceText: 'นำ Avatar "เรื่องราว" 1 ใบ จาก นรกเรา ขึ้นมือ หลังจากนั้น ถ้าในนรกฝ่ายมี Magic 8 ใบหรือมากกว่า เราสามารถจั่วการ์ด 1 ใบ',
                effects: [
                  {
                    kind: 'recover_from_hell',
                    cardType: 'Avatar',
                    name: { kind: 'quoted-word', value: 'เรื่องราว', matching: 'DELIMITED_WORD_SEQUENCE' },
                    count: 1,
                    destination: 'hand'
                  },
                  {
                    kind: 'if_condition',
                    conditions: [{ kind: 'hell_count', controller: 'self', minimum: 8, cardType: 'Magic' }],
                    thenEffects: [{ kind: 'draw_self', count: 1 }]
                  }
                ]
              })]
            ]
          }]
        })
      ]);

      const magicInst = makeInstance(card, 'm-full-drive', 'p1');
      const storyDeckAv = makeInstance({ ...realCard('BT01-007'), name: 'นักรบ เรื่องราว', mainEffect: '' }, 'p1-story-deck', 'p1');
      const storyHellAv = makeInstance({ ...realCard('BT01-007'), name: 'จอมเวทย์ เรื่องราว', mainEffect: '' }, 'p1-story-hell', 'p1');
      const hellMagics8 = makeFillerCards(8, 'hell-m', 'p1', { type: 'Magic', subtype: 'Normal' });
      const deckExtras = makeFillerCards(2, 'deck-ex', 'p1');

      // Option 0: search Deck for Avatar "เรื่องราว"
      const opt0State = makeState({ magicZone: [magicInst], deck: [deckExtras[0], storyDeckAv, deckExtras[1]] });
      const opt0Res = await attemptInteractivePlacementResolution(opt0State, magicInst, {
        actorId: 'p1',
        selectedModalOptionIndex: 0,
        cache
      });
      expect(opt0Res.outcome).toBe('EXECUTED');
      if (opt0Res.outcome === 'EXECUTED') {
        expect(opt0Res.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-story-deck']);
        expect(opt0Res.state.players.p1.deck).toHaveLength(2);
      }

      // Option 1 (TRUE branch: 8 Magic cards in Hell) -> recovers p1-story-hell AND draws 1 card
      const opt1TrueState = makeState({
        magicZone: [magicInst],
        hell: [storyHellAv, ...hellMagics8],
        deck: [...deckExtras]
      });
      const opt1True = await attemptInteractivePlacementResolution(opt1TrueState, magicInst, {
        actorId: 'p1',
        selectedModalOptionIndex: 1,
        cache
      });
      expect(opt1True.outcome).toBe('EXECUTED');
      if (opt1True.outcome === 'EXECUTED') {
        expect(opt1True.state.players.p1.hand).toHaveLength(2); // recovered + 1 drawn
        expect(opt1True.state.players.p1.hand.map(c => c.instanceId)).toContain('p1-story-hell');
        expect(opt1True.state.players.p1.deck).toHaveLength(1);
      }

      // Option 1 (FALSE branch: only 3 Magic cards in Hell) -> recovers p1-story-hell, NO draw
      const opt1FalseState = makeState({
        magicZone: [magicInst],
        hell: [storyHellAv, ...hellMagics8.slice(0, 3)],
        deck: [...deckExtras]
      });
      const opt1False = await attemptInteractivePlacementResolution(opt1FalseState, magicInst, {
        actorId: 'p1',
        selectedModalOptionIndex: 1,
        cache
      });
      expect(opt1False.outcome).toBe('EXECUTED');
      if (opt1False.outcome === 'EXECUTED') {
        expect(opt1False.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-story-hell']);
        expect(opt1False.state.players.p1.deck).toHaveLength(2);
      }
    });

    it('[BT05-053] บ่อนแตก — Conditional (opponent avatarZone >= 5) wipes opponent board when true and blocks cleanly when false', async () => {
      const id = trackCertified('BT05-053');
      const { card, cache } = prepareCertifiedCard(id, text => [
        cl({
          sourceText: text,
          conditions: [{ kind: 'zone_count', controller: 'opponent', zone: 'avatarZone', comparison: 'at_least', value: 5 }],
          effects: [{ kind: 'destroy_avatar', target: 'all_opponent_avatars' }]
        })
      ]);

      const magicInst = makeInstance(card, 'm-bon-taek', 'p1');
      const fourOpp = makeFillerCards(4, 'opp-4', 'p2');
      const fiveOpp = [
        ...makeFillerCards(4, 'opp-5', 'p2'),
        makeInstance({ ...realCard('BT01-007'), type: 'Token', name: 'Token 5', mainEffect: '' }, 'opp-token-5', 'p2')
      ];

      // FALSE branch: opponent controls only 4 Avatars -> UNAVAILABLE, board untouched
      const falseState = makeState({ magicZone: [magicInst] }, { avatarZone: fourOpp });
      const falseRes = await attemptInteractivePlacementResolution(falseState, magicInst, { actorId: 'p1', cache });
      expect(falseRes.outcome).toBe('UNAVAILABLE');
      expect(falseRes.state.players.p2.avatarZone).toHaveLength(4);

      // TRUE branch: opponent controls 5 Avatars (4 + 1 Token) -> destroys ALL opponent Avatars
      const trueState = makeState({ magicZone: [magicInst] }, { avatarZone: fiveOpp });
      const trueRes = await attemptInteractivePlacementResolution(trueState, magicInst, { actorId: 'p1', cache });
      expect(trueRes.outcome).toBe('EXECUTED');
      if (trueRes.outcome === 'EXECUTED') {
        expect(trueRes.state.players.p2.avatarZone).toHaveLength(0);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 8. 1-to-1 Registry Integrity Assertion
  // -------------------------------------------------------------------------
  describe('8. Registry Integrity', () => {
    it('ensures every Phase 11.4 printId in VERIFIED_AI_CARD_REGISTRY was certified by a real GameState E2E test in this suite', () => {
      const registeredInPhase11_4 = listAutoVerifiedPrintIds()
        .filter(id => VERIFIED_AI_CARD_REGISTRY[id]?.verifiedBy === 'tests/phase11_4CardCertification.test.ts')
        .sort();
      const tested = [...CERTIFIED_IN_SUITE].sort();
      expect(registeredInPhase11_4.length).toBe(20);
      expect(tested).toEqual(registeredInPhase11_4);

      for (const printId of listAutoVerifiedPrintIds()) {
        const card = realCard(printId);
        expect(VERIFIED_AI_CARD_REGISTRY[printId]).toBeDefined();
        expect(resolveCertifiedExecutionMode(card).mode).toBe('AUTO_VERIFIED');
      }
    });
  });
});
