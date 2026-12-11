import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { avatarHasKeyword, executeCardAbility } from '../src/engine/abilityEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { moveCardBetweenZones, validateAvatarZone, validateGameState } from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { deriveLegalActivatedAbilities, deriveLegalAvatarActions } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { getEligibleReactionCards, openReactionWindow, passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';
import { executeDrawPhase, finishEndPhaseTurn, transitionGamePhase } from '../src/engine/turnEngine';

function dispatchAndDrainTriggers(state: GameState, event: Parameters<typeof dispatchTriggersForEvent>[1]): GameState {
  let cur = dispatchTriggersForEvent(state, event);
  for (let i = 0; i < 6 && cur.reactionWindow; i += 1) {
    const res = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
    if (!res.ok) break;
    cur = res.state;
  }
  return cur;
}

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string): Card {
  const card = REAL_CARD_DB.find(item => item.printId === printId);
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId}`);
  return structuredClone(card);
}

function makeInstance(
  printId: string,
  instanceId: string,
  ownerId = 'p1',
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card: getRealCard(printId),
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeBlankPlayer(id: string, seat = 0): PlayerState {
  return {
    id,
    name: id === 'p1' ? 'Player 1' : 'Player 2',
    seat,
    hand: [],
    deck: [],
    lifeDeck: [],
    hell: [],
    darkDimension: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    isCritical: false,
    reactMagicBudget: {
      ownTurnRemaining: 1,
      opponentTurnRemaining: 1
    },
    usedMagicTypesThisTurn: new Set()
  };
}

function makeState(
  p1: Partial<PlayerState> = {},
  p2: Partial<PlayerState> = {},
  overrides: Partial<GameState> = {}
): GameState {
  const base: GameState = {
    id: 'test-hoan-krasae-control',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 1,
    players: {
      p1: { ...makeBlankPlayer('p1', 0), ...p1 },
      p2: { ...makeBlankPlayer('p2', 1), ...p2 }
    },
    eventLog: [],
    gameEvents: [],
    stateRevision: 1,
    processedCommandIds: [],
    ...overrides
  };
  return recomputeContinuousEffects(base);
}

describe('Hoan Krasae Control Batch Upgrade + Gemini 3.5 Flash Lite', () => {
  describe('Gemini model migration & Deck Builder AUTO classification', () => {
    it('replaces deprecated gemini-2.5-flash-lite with gemini-3.5-flash-lite in resolve-card route', () => {
      const routeSource = readFileSync(
        new URL('../src/app/api/ai/resolve-card/route.ts', import.meta.url),
        'utf8'
      );
      expect(routeSource).not.toContain('gemini-2.5-flash-lite');
      expect(routeSource).toContain('gemini-3.5-flash-lite');
    });

    it('classifies all 8 newly upgraded cards (and reprint PRMO-014) as VERIFIED_WORKING (AUTO)', () => {
      const upgradedIds = [
        'BT10-031',
        'BT07-027',
        'BT12-042',
        'CC03-008',
        'BT07-061',
        'CC01-046',
        'BT02-043',
        'PRMO-014',
        'BT11-068'
      ];
      for (const printId of upgradedIds) {
        const card = getRealCard(printId);
        const result = classifyCard(card);
        expect(result.status, `${printId} (${card.name}) should be VERIFIED_WORKING: ${result.reason}`).toBe('VERIFIED_WORKING');
      }
    });

    it('confirms previously AUTO deck cards remain non-MANUAL', () => {
      const alreadyAutoNative = [
        'BT06-024',
        'BT07-025',
        'BT07-026',
        'BT07-072',
        'BT06-068',
        'BT07-075',
        'BT11-075',
        'SD01-021',
        'SD01-023'
      ];
      for (const printId of alreadyAutoNative) {
        const card = getRealCard(printId);
        expect(classifyCard(card).status, `${printId} should remain VERIFIED_WORKING`).toBe('VERIFIED_WORKING');
      }
    });
  });

  describe('BT10-031 (พี่หน่วงเพชรฆาตโซเชียล)', () => {
    it('blocks activation when no opponent Avatar exists on our Magic Zone, and enforces OPT', () => {
      const bt10 = makeInstance('BT10-031', 'p1-bt10', 'p1');
      const ownAvatarInMagic = makeInstance('BT07-025', 'p1-own-mz', 'p1');
      const stateNoOpp = makeState({ avatarZone: [bt10], magicZone: [ownAvatarInMagic] });
      expect(deriveLegalActivatedAbilities(stateNoOpp, 'p1', bt10).filter(a => a.canActivate)).toHaveLength(0);

      const oppAvatarInMagic = makeInstance('SD01-002', 'p2-captured', 'p2', { controllerId: 'p1' });
      const deckTargets = [
        makeInstance('BT06-024', 'd-nuang', 'p1'), // พี่หน่วง
        makeInstance('SD01-002', 'd-other1', 'p1'),
        makeInstance('SD01-002', 'd-other2', 'p1'),
        makeInstance('SD01-002', 'd-other3', 'p1'),
        makeInstance('SD01-002', 'd-other4', 'p1'),
        makeInstance('SD01-002', 'd-6', 'p1')
      ];
      const state = makeState({
        avatarZone: [bt10],
        magicZone: [oppAvatarInMagic],
        deck: deckTargets
      });

      const legal = deriveLegalActivatedAbilities(state, 'p1', bt10).filter(a => a.canActivate);
      expect(legal).toHaveLength(1);
      expect(legal[0].costSpec?.kind).toBe('banish_from_magic_zone');
      expect(legal[0].costSpec?.candidateIds).toEqual(['p2-captured']);

      const act = activateRegisteredCardTextAbility(state, bt10.instanceId, 0, {
        actorId: 'p1',
        costInstanceIds: ['p2-captured']
      });
      expect(act.ok).toBe(true);
      expect(act.state.players.p1.magicZone.some(c => c.instanceId === 'p2-captured')).toBe(false);
      expect(act.state.players.p2.darkDimension.some(c => c.instanceId === 'p2-captured')).toBe(true);
      expect(act.state.pendingModalChoice?.kind).toBe('BT10_031_CHOICE');

      // Choose Option 1: scout top 5, take "พี่หน่วง", put remaining on bottom of Deck
      const opt1 = resolveModalChoice(
        act.state,
        'p1',
        1,
        act.state.pendingModalChoice!.expectedRevision,
        'cmd-bt10-opt1'
      );
      expect(opt1.ok).toBe(true);
      expect(opt1.state.pendingDeckChoice?.kind).toBe('SCOUT');
      expect(opt1.state.pendingDeckChoice?.selectableInstanceIds).toEqual(['d-nuang']);
      expect(opt1.state.pendingDeckChoice?.unselectedDeckPosition).toBe('bottom');

      const scoutRes = resolveDeckChoice(
        opt1.state,
        'p1',
        ['d-nuang'],
        opt1.state.pendingDeckChoice!.expectedRevision,
        'cmd-bt10-scout'
      );
      expect(scoutRes.ok).toBe(true);
      expect(scoutRes.state.players.p1.hand.some(c => c.instanceId === 'd-nuang')).toBe(true);
      expect(scoutRes.state.players.p1.deck[0].instanceId).toBe('d-6');
      expect(scoutRes.state.players.p1.deck).toHaveLength(5);
      expect(validateGameState(scoutRes.state)).toBeNull();

      // OPT lock prevents activating a second time this turn even with another captured Avatar
      const withAnotherCaptured = makeState(
        {
          ...scoutRes.state.players.p1,
          magicZone: [makeInstance('SD01-002', 'p2-captured-2', 'p2', { controllerId: 'p1' })]
        },
        scoutRes.state.players.p2,
        { triggerUsage: scoutRes.state.triggerUsage }
      );
      expect(deriveLegalActivatedAbilities(withAnotherCaptured, 'p1', bt10).filter(a => a.canActivate)).toHaveLength(0);
    });

    it('supports Option 2: moving an opponent Hell Avatar onto our Magic Zone', () => {
      const bt10 = makeInstance('BT10-031', 'p1-bt10', 'p1');
      const captured = makeInstance('SD01-002', 'p2-captured', 'p2', { controllerId: 'p1' });
      const oppHell1 = makeInstance('SD01-002', 'p2-hell-1', 'p2');
      const oppHell2 = makeInstance('BT07-026', 'p2-hell-2', 'p2');
      const state = makeState(
        { avatarZone: [bt10], magicZone: [captured] },
        { hell: [oppHell1, oppHell2] }
      );

      const act = activateRegisteredCardTextAbility(state, bt10.instanceId, 0, {
        actorId: 'p1',
        costInstanceIds: ['p2-captured']
      });
      expect(act.ok).toBe(true);
      const opt2 = resolveModalChoice(
        act.state,
        'p1',
        2,
        act.state.pendingModalChoice!.expectedRevision,
        'cmd-bt10-opt2'
      );
      expect(opt2.ok).toBe(true);
      expect(opt2.state.pendingModalChoice?.kind).toBe('BT10_031_HELL_TO_MAGIC');

      const pick = resolveModalChoice(
        opt2.state,
        'p1',
        2,
        opt2.state.pendingModalChoice!.expectedRevision,
        'cmd-bt10-pick-hell'
      );
      expect(pick.ok).toBe(true);
      expect(pick.state.players.p1.magicZone.some(c => c.instanceId === 'p2-hell-2')).toBe(true);
      expect(pick.state.players.p2.hell.some(c => c.instanceId === 'p2-hell-2')).toBe(false);
      expect(validateGameState(pick.state)).toBeNull();
    });
  });

  describe('BT07-027 (พี่วัฒน์ BGN)', () => {
    it('requires exact GEM payment (พอดี), enforces OPT by card name, handles discard-to-5 & GEM tie', () => {
      const bgn1 = makeInstance('BT07-027', 'p1-bgn-1', 'p1');
      const bgn2 = makeInstance('BT07-027', 'p1-bgn-2', 'p1');
      const makeGemCard = (id: string, owner: string, gem: number) =>
        makeInstance('SD01-002', id, owner, { card: { ...getRealCard('SD01-002'), gem } });

      const base = makeState(
        {
          avatarZone: [bgn1, bgn2],
          hand: [
            makeGemCard('p1-h1', 'p1', 1),
            makeGemCard('p1-h2', 'p1', 1),
            makeGemCard('p1-h3', 'p1', 1),
            makeGemCard('p1-h4', 'p1', 1),
            makeGemCard('p1-h5', 'p1', 1),
            makeGemCard('p1-h6', 'p1', 3)
          ]
        },
        {
          hand: [makeGemCard('p2-h1', 'p2', 1)],
          deck: [
            makeGemCard('p2-d1', 'p2', 1),
            makeGemCard('p2-d2', 'p2', 1),
            makeGemCard('p2-d3', 'p2', 1),
            makeGemCard('p2-d4', 'p2', 1)
          ]
        }
      );

      // Overpaid GEM (exactGemPaid: false) must NOT trigger พอดี จุติ
      const notExactState = dispatchAndDrainTriggers(base, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn1.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: false,
        eventId: 'ev-bgn-not-exact'
      });
      expect(notExactState.pendingModalChoice).toBeUndefined();
      expect(notExactState.players.p2.hand).toHaveLength(1);

      // Exact GEM triggers: P1 has 6 cards -> opens BT07_027_DISCARD_TO_5
      const exactState = dispatchAndDrainTriggers(base, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn1.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: true,
        eventId: 'ev-bgn-exact'
      });
      expect(exactState.pendingModalChoice?.kind).toBe('BT07_027_DISCARD_TO_5');

      // Multiplayer zero-leak: opponent must NOT see P1's hand labels in discard modal
      const sanitizedForP2 = redactLifeCardsForViewer(exactState, 'p2');
      expect(sanitizedForP2.pendingModalChoice?.options.every(o => o.label === 'การ์ดบนมือ (ซ่อน)')).toBe(true);

      // P1 discards p1-h6 (GEM 3) -> P1 hand total GEM = 5, P2 draws 4 to 5 cards (GEM 5) -> TIE -> no reward modal!
      const afterDiscard = resolveModalChoice(
        exactState,
        'p1',
        6,
        exactState.pendingModalChoice!.expectedRevision,
        'cmd-bgn-discard'
      );
      expect(afterDiscard.ok).toBe(true);
      expect(afterDiscard.state.players.p1.hand).toHaveLength(5);
      expect(afterDiscard.state.players.p2.hand).toHaveLength(5);
      expect(afterDiscard.state.pendingModalChoice).toBeUndefined();

      // Second copy of พี่วัฒน์ BGN in the SAME turn is blocked by # OPT-by-name rule
      const secondCopyState = dispatchAndDrainTriggers(afterDiscard.state, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn2.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: true,
        eventId: 'ev-bgn-second-copy'
      });
      expect(secondCopyState.pendingModalChoice).toBeUndefined();
    });

    it('awards Option 1 (bottom 2 of Deck to Hand + <2 edge cases + zero-leak), Option 2 (permanent +2 POWER to all current Avatars only), and Option 3 (steal until owner next Draw Phase end)', () => {
      const bgn = makeInstance('BT07-027', 'p1-bgn', 'p1');
      const ally1 = makeInstance('SD01-002', 'p1-ally-1', 'p1');
      const lateAlly = makeInstance('SD01-002', 'p1-ally-late', 'p1');
      const p2Av = makeInstance('SD01-002', 'p2-av', 'p2');
      const makeGemCard = (id: string, owner: string, gem: number) =>
        makeInstance('SD01-002', id, owner, { card: { ...getRealCard('SD01-002'), gem } });

      // P1 has total GEM 0, P2 has total GEM 10 -> P1 wins reward
      const base = makeState(
        {
          avatarZone: [bgn, ally1],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`p1-h${i}`, 'p1', 0)),
          deck: [
            makeGemCard('p1-top', 'p1', 1),
            makeGemCard('p1-bot-2', 'p1', 1),
            makeGemCard('p1-bot-1', 'p1', 1)
          ]
        },
        {
          avatarZone: [p2Av],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`p2-h${i}`, 'p2', 2)),
          deck: [makeGemCard('p2-draw', 'p2', 1)]
        }
      );

      const triggeredState = dispatchAndDrainTriggers(base, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: true,
        eventId: 'ev-bgn-reward'
      });
      expect(triggeredState.pendingModalChoice?.kind).toBe('BT07_027_REWARD_CHOICE');
      expect(triggeredState.pendingModalChoice?.playerId).toBe('p1');
      const triggered = { state: triggeredState };

      // Branch A1: Option 1 moves exact bottom 2 cards of winner's Deck directly into Hand (no target modal)
      const opt1 = resolveModalChoice(triggered.state, 'p1', 1, triggered.state.pendingModalChoice!.expectedRevision, 'bgn-opt1');
      expect(opt1.ok).toBe(true);
      expect(opt1.state.pendingModalChoice).toBeUndefined();
      expect(opt1.state.players.p1.hand).toHaveLength(7);
      expect(opt1.state.players.p1.hand.some(c => c.instanceId === 'p1-bot-1')).toBe(true);
      expect(opt1.state.players.p1.hand.some(c => c.instanceId === 'p1-bot-2')).toBe(true);
      expect(opt1.state.players.p1.deck.map(c => c.instanceId)).toEqual(['p1-top']);
      expect(validateGameState(opt1.state)).toBeNull();

      // Multiplayer Zero-Leak: opponent must NOT see identities of bottom-deck cards moved to P1's Hand
      const opt1SanitizedForP2 = redactLifeCardsForViewer(opt1.state, 'p2');
      expect(opt1SanitizedForP2.players.p1.hand.every(c => c.card.printId === 'hidden-private-card' && !c.isFaceUp)).toBe(true);
      const deckToHandMoveEvents = (opt1SanitizedForP2.gameEvents ?? [])
        .map(entry => entry.event)
        .filter(ev => ev.type === 'CARD_MOVED' && ev.from === 'p1:deck' && ev.to === 'p1:hand');
      expect(deckToHandMoveEvents).toHaveLength(2);
      expect(deckToHandMoveEvents.every(ev => ev.type === 'CARD_MOVED' && ev.instanceId === undefined)).toBe(true);

      // Branch A2: Option 1 edge case with only 1 card left in Deck -> moves that 1 card safely without crashing
      const oneCardBase = makeState(
        {
          avatarZone: [bgn],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`p1-1c-h${i}`, 'p1', 0)),
          deck: [makeGemCard('p1-only-deck-card', 'p1', 1)]
        },
        {
          avatarZone: [p2Av],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`p2-1c-h${i}`, 'p2', 2)),
          deck: []
        }
      );
      const trig1Card = dispatchAndDrainTriggers(oneCardBase, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: true,
        eventId: 'ev-bgn-1card'
      });
      expect(trig1Card.pendingModalChoice?.kind).toBe('BT07_027_REWARD_CHOICE');
      const opt1Single = resolveModalChoice(trig1Card, 'p1', 1, trig1Card.pendingModalChoice!.expectedRevision, 'bgn-opt1-single');
      expect(opt1Single.ok).toBe(true);
      expect(opt1Single.state.players.p1.deck).toHaveLength(0);
      expect(opt1Single.state.players.p1.hand).toHaveLength(6);
      expect(opt1Single.state.players.p1.hand.some(c => c.instanceId === 'p1-only-deck-card')).toBe(true);
      expect(validateGameState(opt1Single.state)).toBeNull();

      // Branch A3: Option 1 edge case with 0 cards left in Deck -> Option 1 is disabled (no crash, other options still legal)
      const zeroCardBase = makeState(
        {
          avatarZone: [bgn],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`p1-0c-h${i}`, 'p1', 0)),
          deck: []
        },
        {
          avatarZone: [],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`p2-0c-h${i}`, 'p2', 2)),
          deck: []
        }
      );
      const trig0Card = dispatchAndDrainTriggers(zeroCardBase, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: true,
        eventId: 'ev-bgn-0card'
      });
      expect(trig0Card.pendingModalChoice?.kind).toBe('BT07_027_REWARD_CHOICE');
      expect(trig0Card.pendingModalChoice?.options.find(o => o.index === 1)?.legal).toBe(false);
      expect(trig0Card.pendingModalChoice?.options.find(o => o.index === 2)?.legal).toBe(true);

      // Branch B: Option 2 immediately buffs ALL Avatars currently on Avatar Zone by +2 POWER (no target modal),
      // persists across turn transitions, and does NOT buff an Avatar summoned afterward!
      const opt2 = resolveModalChoice(triggered.state, 'p1', 2, triggered.state.pendingModalChoice!.expectedRevision, 'bgn-opt2');
      expect(opt2.ok).toBe(true);
      expect(opt2.state.pendingModalChoice).toBeUndefined();
      const bgnAfterOpt2 = opt2.state.players.p1.avatarZone.find(av => av.instanceId === 'p1-bgn')!;
      const ally1AfterOpt2 = opt2.state.players.p1.avatarZone.find(av => av.instanceId === 'p1-ally-1')!;
      expect(calculateNetPower(bgnAfterOpt2)).toBe(bgn.card.power + 2);
      expect(calculateNetPower(ally1AfterOpt2)).toBe(ally1.card.power + 2);

      // Persists across P1 End Phase -> P2 turn -> P2 End Phase -> P1 next turn
      const afterP1EndForOpt2 = finishEndPhaseTurn({ ...opt2.state, currentPhase: 'END' });
      const afterP2EndForOpt2 = finishEndPhaseTurn({ ...afterP1EndForOpt2, currentPhase: 'END' });
      const bgnNextTurn = afterP2EndForOpt2.players.p1.avatarZone.find(av => av.instanceId === 'p1-bgn')!;
      const ally1NextTurn = afterP2EndForOpt2.players.p1.avatarZone.find(av => av.instanceId === 'p1-ally-1')!;
      expect(calculateNetPower(bgnNextTurn)).toBe(bgn.card.power + 2);
      expect(calculateNetPower(ally1NextTurn)).toBe(ally1.card.power + 2);

      // Avatar summoned AFTER Option 2 resolution must NOT receive the +2 POWER buff
      const withLateSummon = recomputeContinuousEffects({
        ...afterP2EndForOpt2,
        players: {
          ...afterP2EndForOpt2.players,
          p1: {
            ...afterP2EndForOpt2.players.p1,
            avatarZone: [...afterP2EndForOpt2.players.p1.avatarZone, lateAlly]
          }
        }
      });
      const lateAllyOnField = withLateSummon.players.p1.avatarZone.find(av => av.instanceId === 'p1-ally-late')!;
      expect(calculateNetPower(lateAllyOnField)).toBe(lateAlly.card.power);
      expect(validateGameState(withLateSummon)).toBeNull();

      // AI bot evaluation for BT07_027_REWARD_CHOICE resolves cleanly without expecting a target modal for Options 1 & 2
      const aiOpt2Base = makeState(
        {
          avatarZone: [bgn, ally1],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`ai-h${i}`, 'p1', 0)),
          deck: [makeGemCard('ai-d1', 'p1', 1), makeGemCard('ai-d2', 'p1', 1)]
        },
        {
          avatarZone: [],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`opp-h${i}`, 'p2', 2)),
          deck: []
        }
      );
      const aiOpt2Trig = dispatchAndDrainTriggers(aiOpt2Base, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: true,
        eventId: 'ev-bgn-ai-opt2'
      });
      const aiOpt2Result = runAiTurnStep(aiOpt2Trig, 'p1');
      expect(aiOpt2Result.kind).toBe('APPLIED');
      expect(aiOpt2Result.state.pendingModalChoice).toBeUndefined();
      expect(calculateNetPower(aiOpt2Result.state.players.p1.avatarZone.find(av => av.instanceId === 'p1-bgn')!)).toBe(bgn.card.power + 2);
      expect(calculateNetPower(aiOpt2Result.state.players.p1.avatarZone.find(av => av.instanceId === 'p1-ally-1')!)).toBe(ally1.card.power + 2);

      // AI bot with 1 Avatar + 2 cards in Deck and no stealable opponent -> picks Option 1 (bottom 2 of Deck to Hand)
      const aiOpt1Base = makeState(
        {
          avatarZone: [bgn],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`ai1-h${i}`, 'p1', 0)),
          deck: [makeGemCard('ai1-top', 'p1', 1), makeGemCard('ai1-bot-2', 'p1', 1), makeGemCard('ai1-bot-1', 'p1', 1)]
        },
        {
          avatarZone: [],
          hand: [0, 1, 2, 3, 4].map(i => makeGemCard(`opp1-h${i}`, 'p2', 2)),
          deck: []
        }
      );
      const aiOpt1Trig = dispatchAndDrainTriggers(aiOpt1Base, {
        type: 'AVATAR_SUMMONED',
        instanceId: bgn.instanceId,
        playerId: 'p1',
        paidCost: true,
        exactGemPaid: true,
        eventId: 'ev-bgn-ai-opt1'
      });
      const aiOpt1Result = runAiTurnStep(aiOpt1Trig, 'p1');
      expect(aiOpt1Result.kind).toBe('APPLIED');
      expect(aiOpt1Result.state.pendingModalChoice).toBeUndefined();
      expect(aiOpt1Result.state.players.p1.hand.some(c => c.instanceId === 'ai1-bot-1')).toBe(true);
      expect(aiOpt1Result.state.players.p1.hand.some(c => c.instanceId === 'ai1-bot-2')).toBe(true);
      expect(aiOpt1Result.state.players.p1.deck.map(c => c.instanceId)).toEqual(['ai1-top']);

      // Branch C: Option 3 steals P2's Avatar, persists through P1's End Phase, returns at end of P2's next Draw Phase
      const opt3 = resolveModalChoice(triggered.state, 'p1', 3, triggered.state.pendingModalChoice!.expectedRevision, 'bgn-opt3');
      expect(opt3.ok).toBe(true);
      expect(opt3.state.players.p1.avatarZone.some(av => av.instanceId === 'p2-av')).toBe(true);
      expect(opt3.state.players.p2.avatarZone.some(av => av.instanceId === 'p2-av')).toBe(false);

      // End P1's turn -> must STILL be controlled by P1!
      const afterP1End = finishEndPhaseTurn({ ...opt3.state, currentPhase: 'END' });
      expect(afterP1End.players.p1.avatarZone.some(av => av.instanceId === 'p2-av')).toBe(true);
      expect(afterP1End.playerOrder[afterP1End.currentTurnPlayerIndex]).toBe('p2');

      // P2 executes Draw Phase -> control returns to P2 at end of P2's Draw Phase!
      const afterP2Draw = executeDrawPhase(afterP1End);
      expect(afterP2Draw.players.p2.avatarZone.some(av => av.instanceId === 'p2-av')).toBe(true);
      expect(afterP2Draw.players.p1.avatarZone.some(av => av.instanceId === 'p2-av')).toBe(false);
      expect(validateGameState(afterP2Draw)).toBeNull();
    });
  });

  describe('BT12-042 (เกดุ ฮีโร่วัยเยาว์) & BT11-068 (หนึ่งเดียวเพื่อทุกอย่าง)', () => {
    it('equips BT11-068 from top 7 on Juti (counting {mod}), enforces attack lock & # power lock, and deals 3 LIFE damage on battle kill', () => {
      const gedu = makeInstance('BT12-042', 'p1-gedu', 'p1');
      const oneForAll = makeInstance('BT11-068', 'p1-ofa', 'p1');
      const filler = [0, 1, 2, 3, 4, 5].map(i => makeInstance('SD01-002', `d-${i}`, 'p1'));
      const oppWeak = makeInstance('SD01-002', 'p2-weak', 'p2', {
        card: { ...getRealCard('SD01-002'), power: 1 }
      });
      const p2Life = [1, 2, 3, 4, 5].map(i => makeInstance('SD01-002', `p2-life-${i}`, 'p2', { isFaceUp: false }));

      // Before equipping BT11-068: Gedu CANNOT attack
      const unequipped = makeState(
        { avatarZone: [gedu], deck: [...filler.slice(0, 3), oneForAll, ...filler.slice(3)] },
        { avatarZone: [oppWeak], lifeDeck: p2Life },
        { currentPhase: 'BATTLE' }
      );
      expect(declareAttack(unequipped, 'p1-gedu')).toBeNull();

      // If {mod} was already used this turn, Juti cannot equip BT11-068
      const alreadyUsedMod = makeState(
        {
          avatarZone: [gedu],
          deck: [oneForAll, ...filler],
          usedMagicTypesThisTurn: new Set(['Modification'])
        },
        { avatarZone: [oppWeak], lifeDeck: p2Life }
      );
      const jutiBlocked = executeCardAbility(alreadyUsedMod, 'p1', gedu, 'SUMMON_JUTI');
      expect(jutiBlocked.state.players.p1.avatarZone[0].attachedInstances).toHaveLength(0);

      // Fresh turn Juti: scouts top 7, equips BT11-068, marks Modification used, unlocks attack!
      const jutiOk = executeCardAbility(
        { ...unequipped, currentPhase: 'MAIN' },
        'p1',
        gedu,
        'SUMMON_JUTI'
      );
      const equippedGedu = jutiOk.state.players.p1.avatarZone[0];
      expect(equippedGedu.attachedInstances.map(a => a.instanceId)).toEqual(['p1-ofa']);
      expect(jutiOk.state.players.p1.usedMagicTypesThisTurn.has('Modification')).toBe(true);
      // Base power + 1 from BT11-068 (not double-counted!)
      expect(calculateNetPower(equippedGedu)).toBe(gedu.card.power + 1);

      // # Power increase lock: +3 buff from another card is ignored, -1 debuff still applies!
      const buffedGedu: CardInstance = {
        ...equippedGedu,
        layerModifiers: [
          ...equippedGedu.layerModifiers,
          { layer: 1, powerMod: 3, sourceCardId: 'other-card-buff' },
          { layer: 1, powerMod: -1, sourceCardId: 'enemy-debuff' }
        ]
      };
      expect(calculateNetPower(buffedGedu)).toBe(gedu.card.power + 1 - 1);

      // Battle kill trigger: Gedu destroys oppWeak -> exiles BT11-068 to darkDimension & deals 3 LIFE damage!
      const battleState = { ...jutiOk.state, currentPhase: 'BATTLE' as const };
      const declaredState = declareAttack(battleState, 'p1-gedu', {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: 'p2-weak'
      });
      expect(declaredState).not.toBeNull();
      const resolved = resolveDeclaredBattle(declaredState!);
      expect(resolved.ok).toBe(true);
      const postGedu = resolved.state.players.p1.avatarZone.find(av => av.instanceId === 'p1-gedu')!;
      expect(postGedu.attachedInstances).toHaveLength(0);
      expect(resolved.state.players.p1.darkDimension.some(c => c.instanceId === 'p1-ofa')).toBe(true);
      const faceUpLife = resolved.state.players.p2.lifeDeck.filter(c => c.isFaceUp).length;
      expect(faceUpLife).toBe(3);
      expect(validateGameState(resolved.state)).toBeNull();
    });

    it('scales BT11-068 POWER bonus (+1 -> +2 auto -> +3 modal) on host exit and resets on 0 Avatars', () => {
      const ofa = makeInstance('BT11-068', 'p1-ofa', 'p1', { oneForAllTransfers: 0 });
      const av1 = makeInstance('SD01-002', 'p1-av1', 'p1', { attachedInstances: [ofa] });
      const av2 = makeInstance('SD01-002', 'p1-av2', 'p1');
      const state1 = makeState({ avatarZone: [av1, av2] });
      expect(calculateNetPower(state1.players.p1.avatarZone[0])).toBe(av1.card.power + 1);

      // Host av1 leaves field with exactly 1 other Avatar (av2) -> auto-transfers (+2 POWER!)
      const moved1 = moveCardBetweenZones(state1, {
        instanceId: 'p1-av1',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true
      });
      expect(moved1.ok).toBe(true);
      const s2 = recomputeContinuousEffects(moved1.state);
      const av2After = s2.players.p1.avatarZone.find(av => av.instanceId === 'p1-av2')!;
      expect(av2After.attachedInstances.map(c => c.instanceId)).toEqual(['p1-ofa']);
      expect(av2After.attachedInstances[0].oneForAllTransfers).toBe(1);
      expect(calculateNetPower(av2After)).toBe(av2.card.power + 2);

      // Add 2 more Avatars, then remove av2 -> opens BT11_068_TRANSFER_TARGET modal while holding BT11-068 in magicZone
      const av3 = makeInstance('SD01-002', 'p1-av3', 'p1');
      const av4 = makeInstance('SD01-002', 'p2-av4', 'p2');
      const s3 = makeState(
        { ...s2.players.p1, avatarZone: [av2After, av3] },
        { avatarZone: [av4] }
      );
      const moved2 = moveCardBetweenZones(s3, {
        instanceId: 'p1-av2',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true
      });
      expect(moved2.ok).toBe(true);
      expect(moved2.state.pendingModalChoice?.kind).toBe('BT11_068_TRANSFER_TARGET');
      expect(validateGameState(moved2.state)).toBeNull();

      // Choose av3 -> transfers with +3 POWER!
      const chosen = resolveModalChoice(
        moved2.state,
        'p1',
        1,
        moved2.state.pendingModalChoice!.expectedRevision,
        'cmd-ofa-transfer'
      );
      expect(chosen.ok).toBe(true);
      const av3After = chosen.state.players.p1.avatarZone.find(av => av.instanceId === 'p1-av3')!;
      expect(av3After.attachedInstances[0].oneForAllTransfers).toBe(2);
      expect(calculateNetPower(av3After)).toBe(av3.card.power + 3);

      // Remove last Avatar (clear p2-av4 too) -> 0 other Avatars -> BT11-068 goes to Hell with transfer count cleared
      const sSolo = makeState({ ...chosen.state.players.p1, avatarZone: [av3After] }, { avatarZone: [] });
      const movedLast = moveCardBetweenZones(sSolo, {
        instanceId: 'p1-av3',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true
      });
      expect(movedLast.ok).toBe(true);
      const hellOfa = movedLast.state.players.p1.hell.find(c => c.instanceId === 'p1-ofa')!;
      expect(hellOfa).toBeDefined();
      expect(hellOfa.oneForAllTransfers).toBeUndefined();
      expect(validateGameState(movedLast.state)).toBeNull();
    });

    it('derives DECLARE_ATTACK only when BT11-068 is equipped (via Juti, manual equip, or variant printId) and resolves LIFE/Avatar combat', () => {
      const gedu = makeInstance('BT12-042', 'p1-gedu-legal', 'p1');
      const oneForAll = makeInstance('BT11-068', 'p1-ofa-legal', 'p1');
      const oneForAllUr = makeInstance('BT11-068', 'p1-ofa-ur', 'p1', {
        card: { ...getRealCard('BT11-068'), printId: 'BT11-068-UR' }
      });
      const filler = [0, 1, 2, 3, 4, 5].map(i => makeInstance('SD01-002', `d-leg-${i}`, 'p1'));
      const p2Life = [1, 2, 3, 4, 5].map(i => makeInstance('SD01-023', `p2-leg-life-${i}`, 'p2', { isFaceUp: false }));

      // 1) Without BT11-068: deriveLegalAvatarActions MUST return [] (never allow/bait attack)
      const unequippedBattle = makeState(
        { avatarZone: [gedu], deck: [oneForAll, ...filler] },
        { lifeDeck: p2Life },
        { currentPhase: 'BATTLE' }
      );
      const unequippedOnField = unequippedBattle.players.p1.avatarZone[0];
      expect(unequippedOnField.cannotAttackContinuous).toBe(true);
      expect(deriveLegalAvatarActions(unequippedBattle, 'p1', unequippedOnField)).toEqual([]);
      expect(declareAttack(unequippedBattle, gedu.instanceId, { type: 'LIFE', playerId: 'p2' })).toBeNull();

      // 2) Equipped via Juti: deriveLegalAvatarActions includes DECLARE_ATTACK and direct LIFE attack resolves
      const jutiState = executeCardAbility(
        { ...unequippedBattle, currentPhase: 'MAIN' },
        'p1',
        gedu,
        'SUMMON_JUTI'
      ).state;
      const battleAfterJuti = { ...jutiState, currentPhase: 'BATTLE' as const };
      const geduAfterJuti = battleAfterJuti.players.p1.avatarZone[0];
      expect(geduAfterJuti.cannotAttackContinuous).toBeFalsy();
      expect(deriveLegalAvatarActions(battleAfterJuti, 'p1', geduAfterJuti).map(a => a.kind)).toContain('DECLARE_ATTACK');
      const lifeDeclared = declareAttack(battleAfterJuti, geduAfterJuti.instanceId, { type: 'LIFE', playerId: 'p2' });
      expect(lifeDeclared).not.toBeNull();
      const lifeResolved = resolveDeclaredBattle(lifeDeclared!);
      expect(lifeResolved.ok).toBe(true);
      expect(lifeResolved.state.players.p2.lifeDeck.filter(c => c.isFaceUp)).toHaveLength(1);

      // 3) Equipped manually via Modification play (including BT11-068-UR variant): clears continuous lock & allows attack
      expect(checkModificationEquip(oneForAllUr.card, unequippedOnField.card, unequippedOnField, 'p1').legal).toBe(true);
      const manuallyEquippedState = recomputeContinuousEffects({
        ...unequippedBattle,
        players: {
          ...unequippedBattle.players,
          p1: {
            ...unequippedBattle.players.p1,
            avatarZone: [
              {
                ...unequippedOnField,
                attachedInstances: [{ ...oneForAllUr, controllerId: 'p1', isFaceUp: true }]
              }
            ]
          }
        }
      });
      const geduAfterManual = manuallyEquippedState.players.p1.avatarZone[0];
      expect(geduAfterManual.cannotAttackContinuous).toBeFalsy();
      expect(calculateNetPower(geduAfterManual)).toBe(gedu.card.power + 1);
      expect(deriveLegalAvatarActions(manuallyEquippedState, 'p1', geduAfterManual).map(a => a.kind)).toContain('DECLARE_ATTACK');
      const manualDeclared = declareAttack(manuallyEquippedState, geduAfterManual.instanceId, { type: 'LIFE', playerId: 'p2' });
      expect(manualDeclared).not.toBeNull();
      const manualResolved = resolveDeclaredBattle(manualDeclared!);
      expect(manualResolved.ok).toBe(true);
      expect(manualResolved.state.players.p2.lifeDeck.filter(c => c.isFaceUp)).toHaveLength(1);
    });
  });

  describe('CC03-008 (เอาไมส์ ฮีโร่แห่งความหวั่นไหว)', () => {
    it('has โล่มนุษย์, enforces max-1 control limit, and reduces POWER by -1 on controller End Phase', () => {
      const allMight1 = makeInstance('CC03-008', 'p1-am1', 'p1');
      const allMight2 = makeInstance('CC03-008', 'p1-am2', 'p1');
      expect(avatarHasKeyword(allMight1, 'โล่มนุษย์')).toBe(true);
      expect(validateAvatarZone({ avatarZone: [allMight1, allMight2] })).not.toBeNull();

      const state = makeState({ avatarZone: [allMight1] }, {}, { currentPhase: 'END', currentTurnPlayerIndex: 0 });
      const basePower = calculateNetPower(state.players.p1.avatarZone[0]);

      // Controller's End Phase -> POWER -1
      const afterOwnEnd = finishEndPhaseTurn(state);
      expect(calculateNetPower(afterOwnEnd.players.p1.avatarZone[0])).toBe(basePower - 1);

      // Opponent's End Phase -> does NOT reduce P1's CC03-008 again
      const afterOppEnd = finishEndPhaseTurn({ ...afterOwnEnd, currentPhase: 'END' });
      expect(calculateNetPower(afterOppEnd.players.p1.avatarZone[0])).toBe(basePower - 1);
    });
  });

  describe('BT07-061 (ขอจบรายการแต่เพียงเท่านี้)', () => {
    it('requires ยานรายการ เถียงทันหน่วง & threatened พี่หน่วง, sends Construct to Hell and bounces พี่หน่วง to Hand instead of destruction', () => {
      const nuang = makeInstance('BT06-024', 'p1-nuang', 'p1'); // พี่หน่วง
      const otherAv = makeInstance('SD01-002', 'p1-other', 'p1');
      const studio = makeInstance('BT07-072', 'p1-studio', 'p1'); // ยานรายการ เถียงทันหน่วง
      const endShow = makeInstance('BT07-061', 'p1-end-show', 'p1');

      // Negative 1: missing Construct -> NOT eligible
      const noConstruct = makeState({ avatarZone: [nuang], hand: [endShow] });
      const winNoConstruct = openReactionWindow(
        noConstruct,
        { type: 'AVATAR_WOULD_BE_DESTROYED', actorId: 'p2', targetInstanceId: 'p1-nuang', sourceCardType: 'Magic' },
        { type: 'RESOLVE_EFFECT_DESTROY', actorId: 'p2', targetInstanceId: 'p1-nuang' }
      );
      expect(getEligibleReactionCards(winNoConstruct, 'p1').some(c => c.instanceId === 'p1-end-show')).toBe(false);

      // Negative 2: non-พี่หน่วง Avatar threatened -> NOT eligible
      const wrongTarget = makeState({ avatarZone: [otherAv], constructZone: [studio], hand: [endShow] });
      const winWrongTarget = openReactionWindow(
        wrongTarget,
        { type: 'AVATAR_WOULD_BE_DESTROYED', actorId: 'p2', targetInstanceId: 'p1-other', sourceCardType: 'Magic' },
        { type: 'RESOLVE_EFFECT_DESTROY', actorId: 'p2', targetInstanceId: 'p1-other' }
      );
      expect(getEligibleReactionCards(winWrongTarget, 'p1').some(c => c.instanceId === 'p1-end-show')).toBe(false);

      // Positive: Construct present + พี่หน่วง threatened -> bounces พี่หน่วง to hand and cancels destruction!
      const ready = makeState({ avatarZone: [nuang], constructZone: [studio], hand: [endShow] });
      const win = openReactionWindow(
        ready,
        { type: 'AVATAR_WOULD_BE_DESTROYED', actorId: 'p2', targetInstanceId: 'p1-nuang', sourceCardType: 'Magic' },
        { type: 'RESOLVE_EFFECT_DESTROY', actorId: 'p2', targetInstanceId: 'p1-nuang' }
      );
      expect(getEligibleReactionCards(win, 'p1').some(c => c.instanceId === 'p1-end-show')).toBe(true);

      const played = queueReactionCard(win, 'p1', 'p1-end-show');
      expect(played.ok).toBe(true);
      let cur = played.state;
      for (let i = 0; i < 6 && cur.reactionWindow; i += 1) {
        const passed = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
        expect(passed.ok).toBe(true);
        cur = passed.state;
      }
      expect(cur.players.p1.constructZone.some(c => c.instanceId === 'p1-studio')).toBe(false);
      expect(cur.players.p1.hell.some(c => c.instanceId === 'p1-studio')).toBe(true);
      expect(cur.players.p1.hand.some(c => c.instanceId === 'p1-nuang')).toBe(true);
      expect(cur.players.p1.hell.some(c => c.instanceId === 'p1-nuang')).toBe(false);
      expect(validateGameState(cur)).toBeNull();
    });
  });

  describe('CC01-046 (ขอให้ทั้งตัวมีแต่---)', () => {
    it('only targets a battling Avatar in Avatar-vs-Avatar combat, sets Layer 0 base POWER to 0 while keeping buffs, and expires leaving Battle Phase', () => {
      const attacker = makeInstance('SD01-002', 'p1-atk', 'p1', {
        card: { ...getRealCard('SD01-002'), power: 5 },
        layerModifiers: [{ layer: 1, powerMod: 2, sourceCardId: 'perm-buff' }]
      });
      const defender = makeInstance('SD01-002', 'p2-def', 'p2', {
        card: { ...getRealCard('SD01-002'), power: 4 }
      });
      const bystander = makeInstance('SD01-002', 'p2-idle', 'p2');
      const reactCard = makeInstance('CC01-046', 'p2-cc01-046', 'p2');

      // Negative: LIFE attack is NOT Avatar-vs-Avatar battle
      const lifeBattle = makeState(
        { avatarZone: [attacker] },
        { avatarZone: [defender, bystander], hand: [reactCard] },
        {
          currentPhase: 'BATTLE',
          battleContext: {
            attackerId: 'p1',
            attackerInstanceId: 'p1-atk',
            targetType: 'LIFE',
            targetPlayerId: 'p2',
            snapshotPower: 7
          }
        }
      );
      const lifeWin = openReactionWindow(lifeBattle, {
        type: 'LIFE_ATTACK',
        actorId: 'p1',
        sourceInstanceId: 'p1-atk',
        targetPlayerId: 'p2'
      });
      expect(getEligibleReactionCards(lifeWin, 'p2').some(c => c.instanceId === 'p2-cc01-046')).toBe(false);

      // Positive: Avatar-vs-Avatar combat
      const avBattle = makeState(
        { avatarZone: [attacker] },
        { avatarZone: [defender, bystander], hand: [reactCard] },
        {
          currentPhase: 'BATTLE',
          battleContext: {
            attackerId: 'p1',
            attackerInstanceId: 'p1-atk',
            targetType: 'AVATAR',
            targetPlayerId: 'p2',
            targetInstanceId: 'p2-def',
            snapshotPower: 7
          }
        }
      );
      const avWin = openReactionWindow(avBattle, {
        type: 'COMBAT_STARTED',
        actorId: 'p1',
        sourceInstanceId: 'p1-atk',
        targetInstanceId: 'p2-def',
        targetPlayerId: 'p2'
      });
      expect(getEligibleReactionCards(avWin, 'p2').some(c => c.instanceId === 'p2-cc01-046')).toBe(true);

      // Negative: selecting non-battling bystander must be rejected
      const badTarget = queueReactionCard(avWin, 'p2', 'p2-cc01-046', 'p2-idle');
      expect(badTarget.ok).toBe(false);

      // Positive: target attacker -> base 5 becomes 0, +2 buff preserved => net POWER 2, snapshotPower updated to 2!
      const played = queueReactionCard(avWin, 'p2', 'p2-cc01-046', 'p1-atk');
      expect(played.ok).toBe(true);
      let cur = played.state;
      for (let i = 0; i < 6 && cur.reactionWindow; i += 1) {
        const passed = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
        expect(passed.ok).toBe(true);
        cur = passed.state;
      }
      const postAtk = cur.players.p1.avatarZone.find(av => av.instanceId === 'p1-atk')!;
      expect(calculateNetPower(postAtk)).toBe(2);
      expect(cur.battleContext?.snapshotPower).toBe(2);

      // Leaving Battle Phase -> END expires basePowerSet=0 so net POWER returns to 5 + 2 = 7!
      const afterBattlePhase = transitionGamePhase({ ...cur, battleContext: undefined }, 'p1', 'END');
      expect(afterBattlePhase.currentPhase).toBe('END');
      const restoredAtk = afterBattlePhase.players.p1.avatarZone.find(av => av.instanceId === 'p1-atk')!;
      expect(calculateNetPower(restoredAtk)).toBe(7);
    });
  });

  describe('BT02-043 & PRMO-014 (ฉุบสั่งตาย)', () => {
    it('runs RPS with zero-leak hidden caster pick, tie replay, winner destruction, Magic cleanup, and AI-safe resolution', () => {
      for (const printId of ['BT02-043', 'PRMO-014'] as const) {
        const rpsCard = makeInstance(printId, 'p1-rps', 'p1');
        const p1Av = makeInstance('SD01-002', 'p1-av', 'p1');
        const p2Av = makeInstance('SD01-002', 'p2-av', 'p2');
        const state = makeState(
          { avatarZone: [p1Av], magicZone: [rpsCard] },
          { avatarZone: [p2Av] }
        );

        const started = resolveEffectPlan(state, {
          actorId: 'p1',
          sourceInstanceId: 'p1-rps',
          effects: [{ kind: 'bt02_043_rps_destroy', playerId: 'p1', sourceInstanceId: 'p1-rps' }]
        });
        expect(started.ok).toBe(true);
        expect(started.state.pendingModalChoice?.kind).toBe('BT02_043_RPS_CASTER');

        // Round 1: Caster chooses Rock (1)
        const r1Caster = resolveModalChoice(
          started.state,
          'p1',
          1,
          started.state.pendingModalChoice!.expectedRevision,
          `${printId}-r1-c`
        );
        expect(r1Caster.ok).toBe(true);
        expect(r1Caster.state.pendingModalChoice?.kind).toBe('BT02_043_RPS_OPPONENT');

        // Zero-leak: opponent MUST NOT see rpsCasterChoice!
        const p2View = redactLifeCardsForViewer(r1Caster.state, 'p2');
        expect(p2View.pendingModalChoice?.kind).toBe('BT02_043_RPS_OPPONENT');
        expect(p2View.pendingModalChoice?.rpsCasterChoice).toBeUndefined();

        // Round 1: Opponent also chooses Rock (1) -> TIE -> reopens Round 2 for Caster!
        const r1Tie = resolveModalChoice(
          r1Caster.state,
          'p2',
          1,
          r1Caster.state.pendingModalChoice!.expectedRevision,
          `${printId}-r1-o`
        );
        expect(r1Tie.ok).toBe(true);
        expect(r1Tie.state.pendingModalChoice?.kind).toBe('BT02_043_RPS_CASTER');
        expect(r1Tie.state.pendingModalChoice?.rpsRound).toBe(2);

        // Round 2: Caster chooses Paper (3), Opponent chooses Rock (1) -> Caster wins!
        const r2Caster = resolveModalChoice(
          r1Tie.state,
          'p1',
          3,
          r1Tie.state.pendingModalChoice!.expectedRevision,
          `${printId}-r2-c`
        );
        expect(r2Caster.ok).toBe(true);
        const r2Opp = resolveModalChoice(
          r2Caster.state,
          'p2',
          1,
          r2Caster.state.pendingModalChoice!.expectedRevision,
          `${printId}-r2-o`
        );
        expect(r2Opp.ok).toBe(true);
        expect(r2Opp.state.pendingModalChoice?.kind).toBe('BT02_043_DESTROY_TARGET');
        expect(r2Opp.state.pendingModalChoice?.playerId).toBe('p1');

        // Caster chooses to destroy P2's Avatar -> P2 Avatar goes to Hell AND ฉุบสั่งตาย moves to Hell!
        const p2OptionIndex = Number(
          Object.entries(r2Opp.state.pendingModalChoice!.optionCardIds!).find(([, id]) => id === 'p2-av')![0]
        );
        const destroyed = resolveModalChoice(
          r2Opp.state,
          'p1',
          p2OptionIndex,
          r2Opp.state.pendingModalChoice!.expectedRevision,
          `${printId}-destroy`
        );
        expect(destroyed.ok).toBe(true);
        expect(destroyed.state.players.p2.avatarZone).toHaveLength(0);
        expect(destroyed.state.players.p2.hell.some(c => c.instanceId === 'p2-av')).toBe(true);
        expect(destroyed.state.players.p1.magicZone.some(c => c.instanceId === 'p1-rps')).toBe(false);
        expect(destroyed.state.players.p1.hell.some(c => c.instanceId === 'p1-rps')).toBe(true);
        expect(validateGameState(destroyed.state)).toBeNull();
      }

      // AI vs AI smoke test: must resolve cleanly in <= 4 steps without infinite tie loop
      const aiRps = makeInstance('BT02-043', 'p1-ai-rps', 'p1');
      const aiState = resolveEffectPlan(
        makeState(
          { avatarZone: [makeInstance('SD01-002', 'p1-a', 'p1')], magicZone: [aiRps] },
          { avatarZone: [makeInstance('SD01-002', 'p2-a', 'p2')] }
        ),
        {
          actorId: 'p1',
          sourceInstanceId: 'p1-ai-rps',
          effects: [{ kind: 'bt02_043_rps_destroy', playerId: 'p1', sourceInstanceId: 'p1-ai-rps' }]
        }
      ).state;

      let cur = aiState;
      for (let step = 0; step < 5 && cur.pendingModalChoice; step += 1) {
        const actor = cur.pendingModalChoice.authorizedViewerId;
        const out = runAiTurnStep(cur, actor);
        expect(out.kind).toBe('APPLIED');
        cur = out.state;
      }
      expect(cur.pendingModalChoice).toBeUndefined();
      expect(cur.players.p1.hell.some(c => c.instanceId === 'p1-ai-rps')).toBe(true);
    });
  });
});
