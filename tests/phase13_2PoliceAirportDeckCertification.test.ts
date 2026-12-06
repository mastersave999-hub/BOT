import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { classifyCard } from '../src/engine/hybridMode';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { confirmAttackTarget, declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { resolveTopDeckGuess } from '../src/engine/effectResolver';
import { getEffectiveGemValue, validateGemPayment } from '../src/engine/gemPayment';
import { isHospitalRestrictedThisTurn, moveCardBetweenZones, payGemAndPlayFromHand } from '../src/engine/gameRules';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { getReactionEligibility, passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import { findDestructionReplacementCandidates, resolveDestructionReplacement } from '../src/engine/replacement';
import { resolvePendingInteractiveTrigger } from '../src/engine/triggerEngine';
import { executeDrawPhase } from '../src/engine/turnEngine';
import { normalizeCardText, validateCompiledAst } from '../src/engine/ai/effectAst';
import { EffectCache, InMemoryLruEffectCacheStore } from '../src/engine/ai/effectCache';
import { analyzeAstClauseRequirements, isActivatedAstClause } from '../src/engine/ai/astEngineAdapter';
import {
  VERIFIED_AI_CARD_REGISTRY,
  listAutoVerifiedPrintIds,
  resolveCertifiedExecutionMode
} from '../src/engine/ai/executionMode';
import {
  attemptActivatedClauseExecution,
  attemptInteractivePlacementResolution,
  resetRuntimeFallbackForTests
} from '../src/engine/ai/runtimeFallback';
import {
  VERIFIED_STATIC_AST_REGISTRY,
  getVerifiedStaticAst,
  listVerifiedStaticAstPrintIds,
  resolveCardUiExecutionStatus,
  toRawAiEffectAst
} from '../src/engine/ai/verifiedStaticAsts';
import { CardDetailModal } from '../src/components/game/CardDetailModal';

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

function makeInstance(
  card: Card,
  instanceId: string,
  ownerId: string,
  overrides: Partial<CardInstance> = {}
): CardInstance {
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

function makeFillerAvatar(
  instanceId: string,
  ownerId: string,
  overrides: Partial<Card> = {},
  instanceOverrides: Partial<CardInstance> = {}
): CardInstance {
  const baseCard: Card = {
    ...realCard('BT01-007'),
    name: 'นักรบทดสอบ',
    mainEffect: '',
    symbol: 'คน',
    color: 'แดง',
    cost: 2,
    power: 2,
    type: 'Avatar',
    subtype: null,
    ...overrides
  };
  return makeInstance(baseCard, instanceId, ownerId, instanceOverrides);
}

function makeLifeCards(ownerId: string, faceUpCount: number): CardInstance[] {
  const lifeBase = realCard('KD02-023');
  return Array.from({ length: 5 }, (_, idx) =>
    makeInstance(lifeBase, `${ownerId}-life-${idx}`, ownerId, {
      isFaceUp: idx < faceUpCount
    })
  );
}

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id.toUpperCase(),
    seat: id === 'p1' ? 0 : 1,
    deck: Array.from({ length: 12 }, (_, idx) => makeFillerAvatar(`${id}-deck-${idx}`, id)),
    hand: [],
    lifeDeck: makeLifeCards(id, 0),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    hasPerformedNormalSummon: false,
    isDefeated: false,
    ...overrides
  };
}

function makeState(
  p1Overrides: Partial<PlayerState> = {},
  p2Overrides: Partial<PlayerState> = {},
  stateOverrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'phase13-2-airport-police',
    mode: 'DUEL',
    turnNumber: 3,
    roundNumber: 2,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: {
      p1: makePlayer('p1', p1Overrides),
      p2: makePlayer('p2', p2Overrides)
    },
    landMagicZone: null,
    limbo: [],
    eventLog: [],
    gameEvents: [],
    activeContinuousEffects: [],
    delayedTriggers: [],
    stateRevision: 1,
    ...stateOverrides
  };
}

const POLICE_AIRPORT_V2_ENGINE_VERIFIED_IDS = [
  'B2SA-008', 'BT01-041', 'BT02-054', 'BT05-054', 'BT07-035', 'CC01-048', 'CC01-052', 'CC02-040',
  'CC03-019', 'CC03-020', 'CC03-044', 'CC03-051', 'CC03-058', 'PRMO-049', 'KD02-023', 'KD02-024',
  'SD02-021', 'SD02-022',
  // Upgraded to Tier 1 in Phase 13.2 & Phase 13.2b:
  'BT07-034', 'BT10-045', 'BT01-042'
] as const;

const CERTIFIED_IN_PHASE_13_2 = [
  'CC01-042',
  'PRMO-050',
  'BT07-074',
  'BT07-008',
  'BT05-038'
] as const;

const MANUAL_DECK_IDS: readonly string[] = [] as const;

const throwingFetchCompile = async (printId: string) => {
  throw new Error(`Zero-API violation: unexpected network fetch for ${printId}`);
};

describe('Phase 13.2 — Real Deck Certification #1 ("ตำรวจลาดตระเวนสนามบิน V.2") & Equipped Inspection UX', () => {
  let emptyCache: EffectCache;

  beforeEach(() => {
    resetRuntimeFallbackForTests();
    emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(32));
  });

  // =========================================================================
  // 1. Full 26-Card Deck Readiness & 81-Card 1-to-1 Registry Consistency
  // =========================================================================
  describe('1. Full 26-Card Deck Readiness & Registry Integrity', () => {
    it('confirms 26/26 unique cards (100%) execute synchronously at 0ms / Zero-API with 0 MANUAL cards', () => {
      let autoCount = 0;
      let manualCount = 0;

      for (const id of POLICE_AIRPORT_V2_ENGINE_VERIFIED_IDS) {
        const card = realCard(id);
        expect(classifyCard(card).status, `${id} should be VERIFIED_WORKING`).toBe('VERIFIED_WORKING');
        const uiStatus = resolveCardUiExecutionStatus(card);
        expect(uiStatus.tier).toBe('ENGINE_VERIFIED');
        expect(uiStatus.isAuto).toBe(true);
        autoCount += 1;
      }

      for (const id of CERTIFIED_IN_PHASE_13_2) {
        const card = realCard(id);
        const staticAst = getVerifiedStaticAst(card);
        expect(staticAst, `${id} must have a valid static AST`).not.toBeNull();
        expect(resolveCertifiedExecutionMode(card, toRawAiEffectAst(staticAst!)).mode).toBe('AUTO_VERIFIED');
        const uiStatus = resolveCardUiExecutionStatus(card);
        expect(uiStatus.tier).toBe('AUTO_VERIFIED');
        expect(uiStatus.isAuto).toBe(true);
        autoCount += 1;
      }

      for (const id of MANUAL_DECK_IDS) {
        const card = realCard(id);
        expect(classifyCard(card).status).toBe('UNSUPPORTED');
        expect(getVerifiedStaticAst(card)).toBeNull();
        const uiStatus = resolveCardUiExecutionStatus(card);
        expect(uiStatus.tier).toBe('MANUAL');
        expect(uiStatus.isAuto).toBe(false);
        manualCount += 1;
      }

      expect(autoCount).toBe(26);
      expect(manualCount).toBe(0);
      expect(autoCount + manualCount).toBe(26);
    });

    it('ensures VERIFIED_AI_CARD_REGISTRY and VERIFIED_STATIC_AST_REGISTRY match 1-to-1 with 81 entries', () => {
      const registryIds = listAutoVerifiedPrintIds().sort();
      const staticIds = listVerifiedStaticAstPrintIds().sort();
      expect(registryIds).toHaveLength(81);
      expect(staticIds).toHaveLength(81);
      expect(staticIds).toEqual(registryIds);

      const phase13_2Registered = registryIds
        .filter(id => VERIFIED_AI_CARD_REGISTRY[id]?.verifiedBy === 'phase13_2')
        .sort();
      expect(phase13_2Registered).toEqual([...CERTIFIED_IN_PHASE_13_2].sort());
    });
  });

  // =========================================================================
  // 2. Five Newly AUTO_VERIFIED Cards — E2E Real GameState (0ms / Zero-API)
  // =========================================================================
  describe('2. Five Newly AUTO_VERIFIED Cards (Real GameState, Empty Cache)', () => {
    it('CC01-042 (พรของอิศวร): executes Option 0 (fillHandTo 5), Option 1 (destroy upTo 2 — picks 1 or 2), and Option 2 (recover 2 ANY from Hell)', async () => {
      const spell0 = makeInstance(realCard('CC01-042'), 'cc01-042-0', 'p1');
      const fillerHandA = makeFillerAvatar('h-a', 'p1');
      const fillerHandB = makeFillerAvatar('h-b', 'p1');
      const state0 = makeState({ hand: [spell0, fillerHandA, fillerHandB] });

      // Option 0: 2 other cards in hand -> draw 3 to reach 5
      const res0 = await attemptInteractivePlacementResolution(state0, spell0, {
        actorId: 'p1',
        selectedModalOptionIndex: 0,
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(res0.outcome).toBe('EXECUTED');
      expect(res0.state.players.p1.hand.some(c => c.instanceId === 'cc01-042-0')).toBe(true);
      // 3 cards originally in hand (spell0 counted excluded only in preflight; hand had 3 before spell cleanup -> draws up to 5)
      expect(res0.state.players.p1.hand.length).toBeGreaterThanOrEqual(5);

      // Option 0 preflight marks legal: false when hand already has >= 5 other cards (while Option 1 has a legal target)
      const fullHand = Array.from({ length: 5 }, (_, idx) => makeFillerAvatar(`full-${idx}`, 'p1'));
      const fullState = makeState(
        { hand: [spell0, ...fullHand] },
        { avatarZone: [makeFillerAvatar('opp-legal-1', 'p2')] }
      );
      const fullReq = analyzeAstClauseRequirements(fullState, getVerifiedStaticAst(spell0.card)!, 0, {
        actorId: 'p1',
        sourceInstanceId: spell0.instanceId,
        sourceCardType: 'Magic'
      });
      expect(fullReq.status).toBe('NEEDS_INPUT');
      expect(fullReq.modalPrompt?.options[0]?.legal).toBe(false);

      // Option 1: upTo 2 enemy Avatars — inspect minCount = 1, requiredCount = 2; destroy ONLY 1 or 2 targets
      const opp1 = makeFillerAvatar('opp-av-1', 'p2');
      const opp2 = makeFillerAvatar('opp-av-2', 'p2');
      const opp3 = makeFillerAvatar('opp-av-3', 'p2');
      const spell1 = makeInstance(realCard('CC01-042'), 'cc01-042-1', 'p1');
      const state1 = makeState(
        { magicZone: [spell1] },
        { avatarZone: [opp1, opp2, opp3] }
      );
      const req1Prompt = analyzeAstClauseRequirements(state1, getVerifiedStaticAst(spell1.card)!, 0, {
        actorId: 'p1',
        sourceInstanceId: spell1.instanceId,
        sourceCardType: 'Magic',
        selectedModalOptionIndex: 1
      });
      expect(req1Prompt.status).toBe('NEEDS_INPUT');
      expect(req1Prompt.targetPrompt?.minCount).toBe(1);
      expect(req1Prompt.targetPrompt?.requiredCount).toBe(2);

      const res1Single = await attemptInteractivePlacementResolution(state1, spell1, {
        actorId: 'p1',
        selectedModalOptionIndex: 1,
        selectedTargetIds: ['opp-av-2'],
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(res1Single.outcome).toBe('EXECUTED');
      expect(res1Single.state.players.p2.avatarZone.map(a => a.instanceId)).toEqual(['opp-av-1', 'opp-av-3']);
      expect(res1Single.state.players.p2.hell.map(a => a.instanceId)).toContain('opp-av-2');

      const res1Double = await attemptInteractivePlacementResolution(state1, spell1, {
        actorId: 'p1',
        selectedModalOptionIndex: 1,
        selectedTargetIds: ['opp-av-1', 'opp-av-3'],
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(res1Double.outcome).toBe('EXECUTED');
      expect(res1Double.state.players.p2.avatarZone.map(a => a.instanceId)).toEqual(['opp-av-2']);

      // Option 2: recover 2 ANY cards (Avatar + Magic/Construct) from Hell to hand
      const hellMagic = makeInstance(realCard('CC01-048'), 'hell-mod-1', 'p1');
      const hellAvatar = makeFillerAvatar('hell-av-1', 'p1');
      const hellExtra = makeFillerAvatar('hell-av-2', 'p1');
      const spell2 = makeInstance(realCard('CC01-042'), 'cc01-042-2', 'p1');
      const state2 = makeState({
        magicZone: [spell2],
        hell: [hellMagic, hellAvatar, hellExtra]
      });
      const res2 = await attemptInteractivePlacementResolution(state2, spell2, {
        actorId: 'p1',
        selectedModalOptionIndex: 2,
        selectedTargetIds: ['hell-mod-1', 'hell-av-1'],
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(res2.outcome).toBe('EXECUTED');
      expect(res2.state.players.p1.hand.map(c => c.instanceId)).toEqual(
        expect.arrayContaining(['hell-mod-1', 'hell-av-1'])
      );
      expect(res2.state.players.p1.hell.map(c => c.instanceId)).toEqual(['hell-av-2']);
    });

    it('PRMO-050 (โรงบาล): discards 1 card Cost, recovers Cost <= 3 Avatar from Hell, and blocks same-name summon & abilities this turn', async () => {
      const hospital = makeInstance(realCard('PRMO-050'), 'hosp-1', 'p1');
      const handCost = makeFillerAvatar('cost-card', 'p1');
      const policeCopy = makeInstance(realCard('BT07-008'), 'police-in-hand', 'p1');
      const hellCost3 = makeInstance(realCard('BT07-008'), 'hell-police-1', 'p1'); // Cost 2 <= 3
      const hellTooCostly = makeInstance(realCard('BT07-008'), 'hell-high-cost', 'p1', {
        card: { ...realCard('BT07-008'), cost: 5, name: 'หุ่นยักษ์แพง' }
      });

      const state = makeState(
        {
          hand: [handCost, policeCopy],
          hell: [hellCost3, hellTooCostly]
        },
        {},
        { landMagicZone: hospital }
      );

      const result = await attemptActivatedClauseExecution(state, hospital, 0, {
        actorId: 'p1',
        costInstanceIds: ['cost-card'],
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(result.outcome).toBe('EXECUTED');
      expect(result.state.players.p1.hell.map(c => c.instanceId)).toContain('cost-card');
      expect(result.state.players.p1.hand.map(c => c.instanceId)).toContain('hell-police-1');
      expect(isHospitalRestrictedThisTurn(result.state, 'p1', realCard('BT07-008').name)).toBe(true);

      // Same-name copy cannot be summoned or activate abilities this turn
      const summonAttempt = payGemAndPlayFromHand(result.state, 'p1', 'police-in-hand', []);
      expect(summonAttempt.ok).toBe(false);

      const copyOnField = makeInstance(realCard('BT07-008'), 'police-on-field', 'p1');
      const fieldState: GameState = {
        ...result.state,
        players: {
          ...result.state.players,
          p1: {
            ...result.state.players.p1,
            avatarZone: [copyOnField]
          }
        }
      };
      const reqRestricted = analyzeAstClauseRequirements(fieldState, getVerifiedStaticAst(copyOnField.card)!, 0, {
        actorId: 'p1',
        sourceInstanceId: copyOnField.instanceId,
        sourceCardType: 'Avatar'
      });
      expect(reqRestricted.status).toBe('UNAVAILABLE');
      expect(reqRestricted.code).toBe('HOSPITAL_RESTRICTED');
    });

    it('BT07-074 (ไม่นะ มณโท !): resolves automatically at 0ms in executeDrawPhase (1 match) and queues PendingInteractiveTrigger (2+ matches)', () => {
      const lifeCard = makeInstance(realCard('BT07-074'), 'bt07-074-life', 'p1', { isFaceUp: true });
      const lowCostA = makeFillerAvatar('hell-low-1', 'p1', { name: 'พลทหาร 1', cost: 2 });
      const highCost = makeFillerAvatar('hell-high', 'p1', { name: 'บอสแพง', cost: 4 });

      // Single legal Cost <= 2 Avatar -> immediate automatic summon during Draw Phase
      const singleState = makeState(
        {
          lifeDeck: [lifeCard, ...makeLifeCards('p1', 0).slice(1)],
          pendingLifeEffects: ['bt07-074-life'],
          hell: [lowCostA, highCost]
        },
        {},
        { currentPhase: 'DRAW' }
      );
      const afterSingleDraw = executeDrawPhase(singleState);
      expect(afterSingleDraw.currentPhase).toBe('MAIN');
      expect(afterSingleDraw.players.p1.avatarZone.map(a => a.instanceId)).toContain('hell-low-1');
      expect(afterSingleDraw.players.p1.hell.map(a => a.instanceId)).toEqual(['hell-high']);

      // Multiple legal Cost <= 2 Avatars -> PendingInteractiveTrigger queue + interactive choice resolution
      const lowCostB = makeFillerAvatar('hell-low-2', 'p1', { name: 'พลทหาร 2', cost: 1 });
      const multiState = makeState(
        {
          lifeDeck: [lifeCard, ...makeLifeCards('p1', 0).slice(1)],
          pendingLifeEffects: ['bt07-074-life'],
          hell: [lowCostA, lowCostB, highCost]
        },
        {},
        { currentPhase: 'DRAW' }
      );
      const afterMultiDraw = executeDrawPhase(multiState);
      expect(afterMultiDraw.pendingInteractiveTriggers).toHaveLength(1);
      const pending = afterMultiDraw.pendingInteractiveTriggers![0];
      expect(pending.card.printId).toBe('BT07-074');
      expect(pending.promptKind).toBe('TARGET');

      const resolved = resolvePendingInteractiveTrigger(afterMultiDraw, pending.id, {
        actorId: 'p1',
        selectedTargetIds: ['hell-low-2']
      });
      expect(resolved.ok).toBe(true);
      expect(resolved.status).toBe('RESOLVED');
      expect(resolved.state.players.p1.avatarZone.map(a => a.instanceId)).toContain('hell-low-2');
      expect(resolved.state.players.p1.hell.map(a => a.instanceId)).toContain('hell-low-1');
      expect(resolved.state.pendingInteractiveTriggers).toBeUndefined();
    });

    it('BT07-008 (ตำรวจไซบอร์ค จ่านิ่ง): opponent draws 1 (works from 0-card hand), opens zero-leak reveal modal, and places chosen card on Deck top', async () => {
      const sgt = makeInstance(realCard('BT07-008'), 'bt07-008-1', 'p1');
      const oppDeckTop = makeFillerAvatar('opp-deck-top', 'p2', { name: 'การ์ดใบบนสุดอีกฝ่าย' });
      const oppDeckSecond = makeFillerAvatar('opp-deck-2', 'p2', { name: 'การ์ดใบที่สองอีกฝ่าย' });
      const state = makeState(
        { avatarZone: [sgt] },
        { hand: [], deck: [oppDeckTop, oppDeckSecond] }
      );

      // Even with empty opponent hand at activation time, preflight passes because Clause draws 1 for opponent
      const res = await attemptActivatedClauseExecution(state, sgt, 0, {
        actorId: 'p1',
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(res.outcome).toBe('EXECUTED');
      // Single-card hand is resolved deterministically onto Deck top without opening a modal
      expect(res.state.players.p2.deck[0].instanceId).toBe('opp-deck-top');
      expect(res.state.players.p2.hand).toHaveLength(0);

      // Multi-card hand branch: opponent starts with 1 hidden card + draws 1 -> opens OPPONENT_HAND_REVEAL_TO_DECK_TOP
      const sgt2 = makeInstance(realCard('BT07-008'), 'bt07-008-2', 'p1');
      const oppSecret = makeFillerAvatar('opp-secret', 'p2', { name: 'ความลับในมืออีกฝ่าย' });
      const state2 = makeState(
        { avatarZone: [sgt2] },
        { hand: [oppSecret], deck: [oppDeckTop, oppDeckSecond] }
      );
      const res2 = await attemptActivatedClauseExecution(state2, sgt2, 0, {
        actorId: 'p1',
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(res2.outcome).toBe('EXECUTED');
      expect(res2.state.pendingModalChoice?.kind).toBe('OPPONENT_HAND_REVEAL_TO_DECK_TOP');
      expect(res2.state.pendingModalChoice?.authorizedViewerId).toBe('p2');
      expect(res2.state.pendingModalChoice?.options).toHaveLength(2);

      // Zero-leak multiplayer redaction: p1 cannot read option card names while p2 sees real names
      const redactedForP1 = redactLifeCardsForViewer(res2.state, 'p1');
      expect(redactedForP1.pendingModalChoice?.options.some(o => o.label.includes('ความลับในมืออีกฝ่าย'))).toBe(false);
      const viewForP2 = redactLifeCardsForViewer(res2.state, 'p2');
      expect(viewForP2.pendingModalChoice?.options.some(o => o.label.includes('ความลับในมืออีกฝ่าย'))).toBe(true);

      // Opponent resolves modal picking the first legal option (index 1 -> 'opp-secret') -> placed face-down on Deck top
      const modalDone = resolveModalChoice(
        res2.state,
        'p2',
        res2.state.pendingModalChoice!.options[0].index,
        res2.state.pendingModalChoice!.expectedRevision
      );
      expect(modalDone.ok).toBe(true);
      expect(modalDone.state.players.p2.deck[0].instanceId).toBe('opp-secret');
      expect(modalDone.state.players.p2.deck[0].isFaceUp).toBe(false);
      expect(modalDone.state.players.p2.hand.map(c => c.instanceId)).toEqual(['opp-deck-top']);
    });

    it('BT05-038 (ผู้โดยสาร Super Air): registers continuous replacement + untargetable aura (no broken activate button) only while Super Air is on Avatar Zone', async () => {
      const passenger = makeInstance(realCard('BT05-038'), 'bt05-038-1', 'p1');
      const staticAst = getVerifiedStaticAst(passenger.card)!;
      expect(staticAst.clauses.some(isActivatedAstClause)).toBe(false);
      expect(validateCompiledAst(toRawAiEffectAst(staticAst), normalizeCardText(passenger.card.mainEffect), 'BT05-038').ok).toBe(true);

      const superAir = makeFillerAvatar('super-air-1', 'p1', { name: 'เครื่องบิน Super Air', cost: 5, power: 5, symbol: 'หุ่นยนต์' });
      const attacker = makeFillerAvatar('opp-atk', 'p2', { name: 'ผู้โจมตี', power: 6 });

      const baseState = makeState(
        { avatarZone: [passenger, superAir] },
        { avatarZone: [attacker] },
        { currentTurnPlayerIndex: 1, currentPhase: 'BATTLE' }
      );
      const placed = await attemptInteractivePlacementResolution(baseState, passenger, {
        actorId: 'p1',
        cache: emptyCache,
        fetchCompile: throwingFetchCompile
      });
      expect(placed.outcome).toBe('EXECUTED');
      const withAuras = recomputeContinuousEffects(placed.state);

      // Untargetable while Super Air is on own Avatar Zone
      const blockedAttack = declareAttack(withAuras, attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p1',
        instanceId: passenger.instanceId
      });
      expect(blockedAttack).toBeNull();

      // Destruction replacement candidate for "เครื่องบิน Super Air"
      const candidates = findDestructionReplacementCandidates(withAuras, superAir, 'p1');
      expect(candidates.some(c => c.substituteInstanceId === passenger.instanceId)).toBe(true);

      const withPendingReplacement: GameState = {
        ...withAuras,
        pendingDestructionReplacement: {
          targetCardId: superAir.instanceId,
          targetOwnerId: 'p1',
          decisionPlayerId: 'p1',
          actorId: 'p2',
          destination: 'hell',
          effectMove: true,
          cause: 'EFFECT',
          candidates,
          expectedRevision: withAuras.stateRevision
        }
      };
      const replaced = resolveDestructionReplacement(withPendingReplacement, 'p1', {
        choice: 'SUBSTITUTE',
        substituteInstanceId: passenger.instanceId
      });
      expect(replaced.ok).toBe(true);
      expect(replaced.state.players.p1.avatarZone.map(a => a.instanceId)).toEqual(['super-air-1']);
      expect(replaced.state.players.p1.hell.map(a => a.instanceId)).toContain('bt05-038-1');

      // Once Super Air is absent, a surviving BT05-038 IS attackable
      const noSuperAirState = recomputeContinuousEffects({
        ...withAuras,
        players: {
          ...withAuras.players,
          p1: { ...withAuras.players.p1, avatarZone: withAuras.players.p1.avatarZone.filter(a => a.instanceId === passenger.instanceId) }
        }
      });
      const allowedAttack = declareAttack(noSuperAirState, attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p1',
        instanceId: passenger.instanceId
      });
      expect(allowedAttack).not.toBeNull();
    });
  });

  // =========================================================================
  // 3. Tier 1 VERIFIED_WORKING Upgrades (BT07-034, BT10-045)
  // =========================================================================
  describe('3. Tier 1 VERIFIED_WORKING Upgrades (BT07-034 & BT10-045)', () => {
    it('BT07-034 (ตำรวจนอกเครื่องแบบ ไซเฮย์): opens top-deck guess, summons self on hit and discards self on miss', () => {
      const saihey = makeInstance(realCard('BT07-034'), 'bt07-034-1', 'p1');
      const oppTopMagic = makeInstance(realCard('CC01-048'), 'opp-top-magic', 'p2');
      const oppSecond = makeFillerAvatar('opp-second', 'p2');

      const stateHit = makeState(
        { hand: [saihey] },
        { deck: [oppTopMagic, oppSecond] }
      );
      const handAbilities = deriveLegalActivatedAbilities(stateHit, 'p1', saihey, 'hand');
      expect(handAbilities.some(a => a.canActivate)).toBe(true);
      const actHit = activateRegisteredCardTextAbility(stateHit, saihey.instanceId, handAbilities[0].abilityIndex, {
        actorId: 'p1'
      });
      expect(actHit.ok).toBe(true);
      expect(actHit.state.pendingTopDeckGuess?.targetPlayerId).toBe('p2');

      const hitResolved = resolveTopDeckGuess(actHit.state, 'p1', 'Magic', actHit.state.pendingTopDeckGuess!.expectedRevision);
      expect(hitResolved.ok).toBe(true);
      expect(hitResolved.state.players.p1.avatarZone.map(a => a.instanceId)).toContain('bt07-034-1');
      expect(hitResolved.state.players.p2.hell.map(c => c.instanceId)).toContain('opp-top-magic');

      // Miss branch: wrong type -> keeps opp top deck card intact & discards Saihey to Hell
      const saiheyMiss = makeInstance(realCard('BT07-034'), 'bt07-034-miss', 'p1');
      const stateMiss = makeState(
        { hand: [saiheyMiss] },
        { deck: [oppTopMagic, oppSecond] }
      );
      const actMiss = activateRegisteredCardTextAbility(stateMiss, saiheyMiss.instanceId, handAbilities[0].abilityIndex, {
        actorId: 'p1'
      });
      expect(actMiss.ok).toBe(true);
      const missResolved = resolveTopDeckGuess(actMiss.state, 'p1', 'Avatar', actMiss.state.pendingTopDeckGuess!.expectedRevision);
      expect(missResolved.ok).toBe(true);
      expect(missResolved.state.players.p1.hell.map(c => c.instanceId)).toContain('bt07-034-miss');
      expect(missResolved.state.players.p2.deck[0].instanceId).toBe('opp-top-magic');
    });

    it('BT10-045 (นักข่าวสาว เดย์วัน): conditional GEM 5 colorless override, used-as-cost scout, face-up opp top-deck aura + redaction, and untargetable aura', () => {
      const dayOne = makeInstance(realCard('BT10-045'), 'dayone-1', 'p1');
      const policeTarget = makeFillerAvatar('police-summon', 'p1', {
        name: 'ตำรวจลับ',
        cost: 5,
        color: 'แดง',
        power: 5
      });
      const nonPoliceTarget = makeFillerAvatar('other-summon', 'p1', {
        name: 'นักรบทั่วไป',
        cost: 5,
        color: 'แดง'
      });

      // Conditional # GEM override: 5 colorless for "ตำรวจ" Avatar, normal 1 for non-"ตำรวจ"
      expect(getEffectiveGemValue(dayOne, policeTarget)).toBe(5);
      expect(getEffectiveGemValue(dayOne, nonPoliceTarget)).toBe(1);
      const paymentCheck = validateGemPayment([policeTarget, dayOne], policeTarget, [dayOne.instanceId], policeTarget.card.cost ?? 0);
      expect(paymentCheck.valid).toBe(true);
      expect(paymentCheck.total).toBe(5);

      // Paying Cost with BT10-045 to summon "ตำรวจ" emits DECK_SCOUTED event on opponent deck top
      const oppTop = makeFillerAvatar('opp-deck-top', 'p2', { name: 'การ์ดบนสุดของคู่แข่ง' }, { isFaceUp: false });
      const oppHidden2 = makeFillerAvatar('opp-deck-2', 'p2', { name: 'การ์ดลับใบที่สอง' }, { isFaceUp: false });
      const summonState = makeState(
        { hand: [policeTarget, dayOne] },
        { deck: [oppTop, oppHidden2] }
      );
      const played = payGemAndPlayFromHand(summonState, 'p1', policeTarget.instanceId, [dayOne.instanceId]);
      expect(played.ok).toBe(true);
      expect((played.state.gameEvents ?? []).some(e => e.event.type === 'DECK_SCOUTED' && e.event.viewerId === 'p1')).toBe(true);

      // Continuous effects when BT10-045 is on Avatar Zone alongside "ตำรวจ"
      const dayOneField = makeInstance(realCard('BT10-045'), 'dayone-field', 'p1');
      const policeField = makeFillerAvatar('police-field', 'p1', { name: 'ตำรวจลาดตระเวน', cost: 2 });
      const attacker = makeFillerAvatar('opp-attacker', 'p2', { name: 'คู่แข่งจู่โจม', power: 4 });
      const auraState = recomputeContinuousEffects(makeState(
        { avatarZone: [dayOneField, policeField] },
        { avatarZone: [attacker], deck: [oppTop, oppHidden2] },
        { currentTurnPlayerIndex: 1, currentPhase: 'BATTLE' }
      ));

      expect(auraState.players.p2.topDeckFaceUp).toBe(true);
      expect(auraState.players.p2.deck[0].isFaceUp).toBe(true);
      expect(auraState.players.p2.deck[1].isFaceUp).toBe(false);
      const p1View = redactLifeCardsForViewer(auraState, 'p1');
      expect(p1View.players.p2.deck[0].card.printId).not.toBe('hidden-private-card');
      expect(p1View.players.p2.deck[0].card.name).toBe('การ์ดบนสุดของคู่แข่ง');
      expect(p1View.players.p2.deck[1].card.printId).toBe('hidden-private-card');

      // Cannot be attacked while own "ตำรวจ" is on Avatar Zone; lifted when "ตำรวจ" leaves
      expect(declareAttack(auraState, attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p1',
        instanceId: dayOneField.instanceId
      })).toBeNull();

      const withoutPolice = recomputeContinuousEffects({
        ...auraState,
        players: {
          ...auraState.players,
          p1: { ...auraState.players.p1, avatarZone: [dayOneField] }
        }
      });
      expect(withoutPolice.players.p2.topDeckFaceUp).toBeFalsy();
      expect(declareAttack(withoutPolice, attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p1',
        instanceId: dayOneField.instanceId
      })).not.toBeNull();
    });
  });

  // =========================================================================
  // 4. Equipped / Attached Card Inspection UX Fix (CardDetailModal)
  // =========================================================================
  describe('4. Equipped Card Inspection UX (CardDetailModal)', () => {
    it('renders clickable "การ์ดที่สวมใส่อยู่ (Equipped Cards)" list for both own and opponent Avatars plus host-return banner', () => {
      const shabuMod = makeInstance(realCard('CC01-048'), 'mod-shabu', 'p1');
      const ownHost = makeFillerAvatar('own-host', 'p1', { name: 'ตำรวจจ่านิ่ง (เรา)' }, {
        attachedInstances: [shabuMod]
      });
      const oppHost = makeFillerAvatar('opp-host', 'p2', { name: 'มังกรอีกฝ่าย' }, {
        attachedInstances: [shabuMod]
      });

      const ownAvatarHtml = renderToStaticMarkup(
        React.createElement(CardDetailModal, {
          cardInstance: ownHost,
          onClose: () => {},
          onSelectCard: () => {}
        })
      );
      expect(ownAvatarHtml).toContain('การ์ดที่สวมใส่อยู่ (Equipped Cards)');
      expect(ownAvatarHtml).toContain(shabuMod.card.name);

      const oppAvatarHtml = renderToStaticMarkup(
        React.createElement(CardDetailModal, {
          cardInstance: oppHost,
          onClose: () => {},
          onSelectCard: () => {}
        })
      );
      expect(oppAvatarHtml).toContain('การ์ดที่สวมใส่อยู่ (Equipped Cards)');
      expect(oppAvatarHtml).toContain(shabuMod.card.name);

      const inspectedModHtml = renderToStaticMarkup(
        React.createElement(CardDetailModal, {
          cardInstance: shabuMod,
          onClose: () => {},
          onSelectCard: () => {},
          equippedHostAvatar: oppHost
        })
      );
      expect(inspectedModHtml).toContain('← กลับไปดู Avatar ที่สวมใส่');
      expect(inspectedModHtml).toContain('มังกรอีกฝ่าย');
    });
  });

  // =========================================================================
  // 5. Phase 13.2b — Tier 1 Deterministic Support for BT01-042 ริกกี้ นักปลอมแปลง
  // =========================================================================
  describe('5. Phase 13.2b — BT01-042 ริกกี้ นักปลอมแปลง (100% Auto Police Deck)', () => {
    it('opens AVATAR_DESTROYED_IN_BATTLE only when an own Avatar is destroyed in combat, opponent has a rested Avatar, and Avatar Zone has room', () => {
      const rickyHand = makeInstance(realCard('BT01-042'), 'bt01-042-hand', 'p2');
      const p1Attacker = makeFillerAvatar('p1-atk', 'p1', { name: 'ผู้โจมตี 5', power: 5 }, { isRested: false });
      const p1Rested = makeFillerAvatar('p1-rested', 'p1', { name: 'ตัวนอน 4', power: 4 }, { isRested: true });
      const p2Defender = makeFillerAvatar('p2-def', 'p2', { name: 'ผู้ตั้งรับ 2', power: 2 }, { isRested: false });

      // Note: attacker rests AFTER combat resolves, so p1Attacker itself becomes rested when battle ends!
      // Case A: p2Defender is destroyed by battle -> AVATAR_DESTROYED_IN_BATTLE opens for p2
      const baseState = makeState(
        { avatarZone: [p1Attacker, p1Rested] },
        { hand: [rickyHand], avatarZone: [p2Defender] },
        { currentTurnPlayerIndex: 0, currentPhase: 'BATTLE' }
      );
      const declared = declareAttack(baseState, p1Attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: p2Defender.instanceId
      });
      expect(declared).not.toBeNull();
      const battled = resolveDeclaredBattle(declared!);
      expect(battled.ok).toBe(true);
      expect(battled.state.reactionWindow).toBeDefined();
      expect(battled.state.reactionWindow?.trigger.type).toBe('AVATAR_DESTROYED_IN_BATTLE');
      expect(battled.state.reactionWindow?.priorityPlayerId).toBe('p2');
      expect(getReactionEligibility(battled.state, 'p2', rickyHand.card).eligible).toBe(true);

      // Case B: When Avatar Zone is initially 4/4 (max capacity) and 1 defender dies in battle, 1 slot frees up (3/4),
      // leaving legal room for BT01-042 to steal the rested attacker:
      const fullZoneAvatars = Array.from({ length: 4 }, (_, idx) =>
        makeFillerAvatar(`p2-slot-${idx}`, 'p2', { name: `เต็ม-${idx}`, power: 2 })
      );
      const fullDeclared = declareAttack(
        makeState(
          { avatarZone: [p1Attacker, p1Rested] },
          { hand: [rickyHand], avatarZone: fullZoneAvatars },
          { currentTurnPlayerIndex: 0, currentPhase: 'BATTLE' }
        ),
        p1Attacker.instanceId,
        { type: 'AVATAR', playerId: 'p2', instanceId: fullZoneAvatars[0].instanceId }
      );
      expect(fullDeclared).not.toBeNull();
      const fullBattled = resolveDeclaredBattle(fullDeclared!);
      expect(fullBattled.ok).toBe(true);
      expect(fullBattled.state.players.p2.avatarZone).toHaveLength(3);

      // Case C: Non-rested opponent only -> BT01-042 not eligible
      const uprightOnlyState = makeState(
        { avatarZone: [makeFillerAvatar('p1-up', 'p1', { name: 'ตั้งอยู่', power: 4 }, { isRested: false })] },
        { hand: [rickyHand], avatarZone: [] },
        {
          currentTurnPlayerIndex: 0,
          currentPhase: 'BATTLE',
          reactionWindow: {
            id: 'w-no-rested',
            trigger: { type: 'AVATAR_DESTROYED_IN_BATTLE', actorId: 'p1', destroyedControllerIds: ['p2'] },
            turnOwnerId: 'p1',
            priorityPlayerId: 'p2',
            passedPlayerIds: [],
            chain: [],
            revision: 1
          }
        }
      );
      expect(getReactionEligibility(uprightOnlyState, 'p2', rickyHand.card).eligible).toBe(false);

      // Case D: Full 4/4 Avatar Zone after destruction blocks BT01-042 eligibility
      const fullAfterDestructionState = makeState(
        { avatarZone: [p1Rested] },
        {
          hand: [rickyHand],
          avatarZone: Array.from({ length: 4 }, (_, idx) => makeFillerAvatar(`p2-f-${idx}`, 'p2'))
        },
        {
          currentTurnPlayerIndex: 0,
          currentPhase: 'BATTLE',
          reactionWindow: uprightOnlyState.reactionWindow
        }
      );
      expect(getReactionEligibility(fullAfterDestructionState, 'p2', rickyHand.card).eligible).toBe(false);
    });

    it('steals 1 rested opponent Avatar (auto on 1 target, selective on 2+), attaches self as Modification Magic without Hell duplication, and inspects in CardDetailModal', () => {
      const rickyHand = makeInstance(realCard('BT01-042'), 'bt01-042-play', 'p2');
      const p1Attacker = makeFillerAvatar('p1-atk-steal', 'p1', { name: 'ขุนศึก 5', power: 5 }, { isRested: false });
      const p1RestedTarget = makeFillerAvatar('p1-rested-target', 'p1', { name: 'เป้าหมายนอน', power: 4 }, { isRested: true });
      const p2Defender = makeFillerAvatar('p2-def-steal', 'p2', { name: 'เหยื่อ 1', power: 1 }, { isRested: false });

      // Scenario 1: Two rested opponent Avatars (p1Attacker rested after attack + p1RestedTarget) -> rejects without target, succeeds with selected target
      const multiState = makeState(
        { avatarZone: [p1Attacker, p1RestedTarget] },
        { hand: [rickyHand], avatarZone: [p2Defender] },
        { currentTurnPlayerIndex: 0, currentPhase: 'BATTLE' }
      );
      const declaredMulti = declareAttack(multiState, p1Attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: p2Defender.instanceId
      })!;
      const battledMulti = resolveDeclaredBattle(declaredMulti);
      expect(battledMulti.ok).toBe(true);
      expect(battledMulti.state.players.p1.avatarZone.every(a => a.isRested)).toBe(true);

      const missingTarget = queueReactionCard(battledMulti.state, 'p2', rickyHand.instanceId);
      expect('reason' in missingTarget).toBe(true);

      const queuedMulti = queueReactionCard(battledMulti.state, 'p2', rickyHand.instanceId, p1RestedTarget.instanceId);
      expect('reason' in queuedMulti).toBe(false);
      if ('reason' in queuedMulti) return;

      // Both players pass priority to resolve the chain entry
      const pass1 = passReactionPriority(queuedMulti.state, 'p1');
      expect(pass1.ok).toBe(true);
      const pass2 = passReactionPriority(pass1.state, 'p2');
      expect(pass2.ok).toBe(true);

      const resolvedState = pass2.state;
      // Target moved to p2's avatarZone preserving originalOwnerId === 'p1'
      const stolenOnP2 = resolvedState.players.p2.avatarZone.find(a => a.instanceId === p1RestedTarget.instanceId);
      expect(stolenOnP2).toBeDefined();
      expect(stolenOnP2?.ownerId).toBe('p1');
      expect(stolenOnP2?.originalOwnerId).toBe('p1');
      expect(stolenOnP2?.controllerId).toBe('p2');
      expect(resolvedState.players.p1.avatarZone.some(a => a.instanceId === p1RestedTarget.instanceId)).toBe(false);

      // BT01-042 is attached onto stolenOnP2 as Modification Magic and NOT duplicated to Hell/MagicZone
      expect(stolenOnP2?.attachedInstances).toHaveLength(1);
      const attachedRicky = stolenOnP2!.attachedInstances[0];
      expect(attachedRicky.instanceId).toBe(rickyHand.instanceId);
      expect(attachedRicky.card.type).toBe('Magic');
      expect(attachedRicky.card.subtype).toBe('Modification');
      expect(attachedRicky.originalCardBeforeTransform?.subtype).toBe('React');
      expect(resolvedState.players.p2.magicZone.some(c => c.instanceId === rickyHand.instanceId)).toBe(false);
      expect(resolvedState.players.p2.hell.some(c => c.instanceId === rickyHand.instanceId)).toBe(false);

      // Renders cleanly inside CardDetailModal Equipped Cards + host-return banner
      const hostHtml = renderToStaticMarkup(
        React.createElement(CardDetailModal, {
          cardInstance: stolenOnP2!,
          onClose: () => {},
          onSelectCard: () => {}
        })
      );
      expect(hostHtml).toContain('การ์ดที่สวมใส่อยู่ (Equipped Cards)');
      expect(hostHtml).toContain('ริกกี้ นักปลอมแปลง');

      // Scenario 2: Only 1 rested opponent Avatar (attacker itself after combat) -> auto-picks target with undefined targetInstanceId
      const singleRestedState = makeState(
        { avatarZone: [p1Attacker] },
        { hand: [makeInstance(realCard('BT01-042'), 'bt01-042-single', 'p2')], avatarZone: [p2Defender] },
        { currentTurnPlayerIndex: 0, currentPhase: 'BATTLE' }
      );
      const declaredSingle = declareAttack(singleRestedState, p1Attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: p2Defender.instanceId
      })!;
      const battledSingle = resolveDeclaredBattle(declaredSingle);
      const queuedSingle = queueReactionCard(battledSingle.state, 'p2', 'bt01-042-single');
      expect('reason' in queuedSingle).toBe(false);
      if ('reason' in queuedSingle) return;
      const singlePass1 = passReactionPriority(queuedSingle.state, 'p1');
      const singlePass2 = passReactionPriority(singlePass1.state, 'p2');
      const stolenSingle = singlePass2.state.players.p2.avatarZone.find(a => a.instanceId === p1Attacker.instanceId);
      expect(stolenSingle).toBeDefined();
      expect(stolenSingle?.attachedInstances.map(a => a.instanceId)).toEqual(['bt01-042-single']);
    });

    it('bounces host Avatar to original owner hand when attached BT01-042 is destroyed, and detaches cleanly with zero double-bounce if host leaves first', () => {
      const rickyHand = makeInstance(realCard('BT01-042'), 'bt01-042-destroy', 'p2');
      const p1Attacker = makeFillerAvatar('p1-atk-d', 'p1', { name: 'ตัวโดนแย่ง', power: 5 }, { isRested: false });
      const p2Defender = makeFillerAvatar('p2-def-d', 'p2', { name: 'เหยื่อ', power: 1 }, { isRested: false });

      const base = makeState(
        { avatarZone: [p1Attacker] },
        { hand: [rickyHand], avatarZone: [p2Defender] },
        { currentTurnPlayerIndex: 0, currentPhase: 'BATTLE' }
      );
      const declared = declareAttack(base, p1Attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: p2Defender.instanceId
      })!;
      const battled = resolveDeclaredBattle(declared);
      const queued = queueReactionCard(battled.state, 'p2', rickyHand.instanceId);
      if ('reason' in queued) throw new Error(queued.reason);
      const pPass1 = passReactionPriority(queued.state, 'p1');
      const stolenState = passReactionPriority(pPass1.state, 'p2').state;

      // Branch A: Destroying attached BT01-042 sends BT01-042 to p2's Hell (restored to React) and bounces host Avatar to original owner (p1)'s hand
      const destroyMod = moveCardBetweenZones(stolenState, {
        instanceId: rickyHand.instanceId,
        actorId: 'p1',
        destination: 'hell',
        destinationPlayerId: 'p2',
        effectMove: true,
        cause: 'EFFECT'
      });
      expect(destroyMod.ok).toBe(true);
      expect(destroyMod.state.players.p2.avatarZone.some(a => a.instanceId === p1Attacker.instanceId)).toBe(false);
      const returnedToP1Hand = destroyMod.state.players.p1.hand.find(c => c.instanceId === p1Attacker.instanceId);
      expect(returnedToP1Hand).toBeDefined();
      expect(returnedToP1Hand?.controllerId).toBe('p1');
      const rickyInP2Hell = destroyMod.state.players.p2.hell.find(c => c.instanceId === rickyHand.instanceId);
      expect(rickyInP2Hell).toBeDefined();
      expect(rickyInP2Hell?.card.subtype).toBe('React');

      // Branch B: Destroying the stolen host Avatar FIRST sends host to p1's Hell and detaches BT01-042 cleanly to p2's Hell (NO bounce to hand!)
      const destroyHostFirst = moveCardBetweenZones(stolenState, {
        instanceId: p1Attacker.instanceId,
        actorId: 'p1',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true,
        cause: 'EFFECT'
      });
      expect(destroyHostFirst.ok).toBe(true);
      expect(destroyHostFirst.state.players.p1.hell.some(c => c.instanceId === p1Attacker.instanceId)).toBe(true);
      expect(destroyHostFirst.state.players.p1.hand.some(c => c.instanceId === p1Attacker.instanceId)).toBe(false);
      const detachedRicky = destroyHostFirst.state.players.p2.hell.find(c => c.instanceId === rickyHand.instanceId);
      expect(detachedRicky).toBeDefined();
      expect(detachedRicky?.card.subtype).toBe('React');
    });
  });
});
