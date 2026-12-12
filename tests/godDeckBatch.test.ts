import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { avatarHasKeyword, executeCardAbility } from '../src/engine/abilityEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import {
  applySummonCostHooks,
  isHospitalRestrictedThisTurn,
  moveCardBetweenZones,
  validateAvatarSummonRules,
  validateGameState,
  validateMagicPlay
} from '../src/engine/gameRules';
import { canPayCost, validateGemPayment } from '../src/engine/gemPayment';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities, deriveLegalHandActions } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { openReactionWindow, passReactionPriority } from '../src/engine/reactionEngine';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';
import { executeDrawPhase, finishEndPhaseTurn } from '../src/engine/turnEngine';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string, rarity?: string): Card {
  const card = REAL_CARD_DB.find(
    item => item.printId === printId && (!rarity || item.rarity === rarity)
  );
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId} (${rarity ?? 'any'})`);
  return structuredClone(card);
}

function makeInstance(
  printId: string,
  instanceId: string,
  ownerId = 'p1',
  overrides: Partial<CardInstance> = {},
  rarity?: string
): CardInstance {
  return {
    instanceId,
    card: getRealCard(printId, rarity),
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
    id: 'test-god-deck-batch',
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

function dispatchAndDrainTriggers(state: GameState, event: Parameters<typeof dispatchTriggersForEvent>[1]): GameState {
  let cur = dispatchTriggersForEvent(state, event);
  for (let i = 0; i < 6 && cur.reactionWindow; i += 1) {
    const res = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
    if (!res.ok) break;
    cur = res.state;
  }
  return cur;
}

describe('God Deck (# เทพ 50+5) Batch AUTO Upgrade', () => {
  describe('Full 50+5 Deck AUTO Classification & Print Variant Audit', () => {
    const UPGRADED_BASE_IDS = [
      'PRMO-050',
      'PRMO-063',
      'CC03-002',
      'CC03-001',
      'CC03-003',
      'BT10-001',
      'BT09-001',
      'CC03-042'
    ];

    const ALREADY_AUTO_IDS = [
      // Main Deck (8)
      'CC03-058',
      'KD01-012',
      'KD01-013',
      'PRMO-003',
      'PRMO-018',
      'PRMO-035',
      'PRMO-068',
      'PRMO-155',
      // Life Cards (5)
      'BT05-071',
      'BT05-073',
      'KD01-025',
      'KD02-025',
      'KD03-023'
    ];

    it('classifies ALL 8 upgraded cards and EVERY print variant in cards_clean.json as VERIFIED_WORKING (AUTO)', () => {
      for (const baseId of UPGRADED_BASE_IDS) {
        const variants = REAL_CARD_DB.filter(c => c.printId === baseId);
        expect(variants.length, `Expected at least 1 row for ${baseId}`).toBeGreaterThan(0);
        for (const variant of variants) {
          const result = classifyCard(variant);
          expect(
            result.status,
            `${variant.printId} (${variant.rarity}) ${variant.name} failed AUTO: ${result.reason ?? 'unknown'}`
          ).toBe('VERIFIED_WORKING');
        }
      }
    });

    it('classifies ALL 13 remaining cards in the 50+5 # เทพ deck (0 MANUAL across all 21 base IDs) as VERIFIED_WORKING', () => {
      for (const baseId of ALREADY_AUTO_IDS) {
        const variants = REAL_CARD_DB.filter(c => c.printId === baseId);
        expect(variants.length, `Expected at least 1 row for ${baseId}`).toBeGreaterThan(0);
        for (const variant of variants) {
          const result = classifyCard(variant);
          expect(
            result.status,
            `${variant.printId} (${variant.rarity}) ${variant.name} failed AUTO: ${result.reason ?? 'unknown'}`
          ).toBe('VERIFIED_WORKING');
        }
      }
    });

    it('supports suffixed printId variants (-SCR / -SR / -UR / -PR / -R / -C / -CBR)', () => {
      const suffixedPairs: Array<[string, string, string?]> = [
        ['CC03-001', 'CC03-001-SCR', 'SCR'],
        ['CC03-002', 'CC03-002-SCR', 'SCR'],
        ['BT10-001', 'BT10-001-SCR', 'SCR'],
        ['CC03-003', 'CC03-003-SR', 'SR'],
        ['BT09-001', 'BT09-001-CBR', 'CBR'],
        ['BT09-001', 'BT09-001-PR', 'PR'],
        ['CC03-042', 'CC03-042-SCR', 'SCR'],
        ['PRMO-050', 'PRMO-050-R', 'R'],
        ['PRMO-063', 'PRMO-063-C', 'C']
      ];
      for (const [baseId, suffixedId, rarity] of suffixedPairs) {
        const card = { ...getRealCard(baseId, rarity), printId: suffixedId };
        const result = classifyCard(card);
        expect(result.status, `${suffixedId} failed: ${result.reason ?? ''}`).toBe('VERIFIED_WORKING');
      }
    });
  });

  describe('PRMO-050 (โรงบาล)', () => {
    it('discards 1 hand card, recovers a Cost <= 3 Avatar from Hell, locks its summon & ability this turn, and clears next turn', () => {
      const hospital = makeInstance('PRMO-050', 'hosp-1', 'p1');
      const discardFuel = makeInstance('PRMO-063', 'fuel-1', 'p1');
      const indraInHell = makeInstance('CC03-003', 'indra-hell', 'p1'); // Cost 3
      const naraiInHell = makeInstance('CC03-002', 'narai-hell', 'p1'); // Cost 6 (ineligible)
      const secondIndraInHand = makeInstance('CC03-003', 'indra-hand-2', 'p1');

      const state = makeState(
        {
          hand: [discardFuel, secondIndraInHand],
          hell: [indraInHell, naraiInHell],
          deck: [makeInstance('PRMO-063', 'd1', 'p1'), makeInstance('PRMO-063', 'd2', 'p1')]
        },
        {
          deck: [makeInstance('PRMO-063', 'p2d1', 'p2'), makeInstance('PRMO-063', 'p2d2', 'p2')]
        },
        { landMagicZone: hospital }
      );

      const abilities = deriveLegalActivatedAbilities(state, 'p1', hospital, 'landMagicZone');
      expect(abilities.length).toBe(1);
      expect(abilities[0].canActivate).toBe(true);
      expect(abilities[0].costSpec?.kind).toBe('discard_from_hand');

      const actRes = activateRegisteredCardTextAbility(state, 'hosp-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['fuel-1']
      });
      expect(actRes.ok).toBe(true);
      expect(actRes.state.pendingHellChoice).toBeDefined();
      expect(actRes.state.pendingHellChoice?.candidateInstanceIds).toContain('indra-hell');
      expect(actRes.state.pendingHellChoice?.candidateInstanceIds).not.toContain('narai-hell');

      const pickRes = resolveHellChoice(
        actRes.state,
        'p1',
        ['indra-hell'],
        actRes.state.pendingHellChoice!.expectedRevision,
        'cmd-hosp-pick'
      );
      expect(pickRes.ok).toBe(true);
      expect(pickRes.state.players.p1.hand.some(c => c.instanceId === 'indra-hell')).toBe(true);
      expect(isHospitalRestrictedThisTurn(pickRes.state, 'p1', indraInHell.card.name)).toBe(true);
      expect(validateAvatarSummonRules(pickRes.state, 'p1', secondIndraInHand)).toBeTruthy();

      // Clears on next turn
      const endedState = finishEndPhaseTurn({ ...pickRes.state, currentPhase: 'END' });
      const drawState = executeDrawPhase(endedState, 'p2');
      expect(isHospitalRestrictedThisTurn(drawState, 'p1', indraInHell.card.name)).toBe(false);
    });
  });

  describe('PRMO-063 (นางลักษมี)', () => {
    it('allows GEM Cost payment ONLY for {Symbol เทพ} Avatars and blocks non-God Avatars / Constructs', () => {
      const lakshmi = makeInstance('PRMO-063', 'lakshmi-1', 'p1'); // Red GEM 4
      const redGem2 = makeInstance('CC03-003', 'red-gem-2', 'p1'); // Red GEM 2
      const narai = makeInstance('CC03-002', 'narai-1', 'p1'); // Red {เทพ} Cost 6
      const nonGodAvatar = makeInstance('BT10-031', 'non-god-av', 'p1'); // Non-God Avatar
      const constructCard = makeInstance('PRMO-035', 'construct-1', 'p1'); // Construct (or pick any Construct)
      const hand = [lakshmi, redGem2, narai, nonGodAvatar, constructCard];

      expect(validateGemPayment(hand, narai, ['lakshmi-1', 'red-gem-2'], 6).valid).toBe(true);
      expect(validateGemPayment(hand, nonGodAvatar, ['lakshmi-1'], nonGodAvatar.card.cost).valid).toBe(false);
      // Confirm canPayCost rejects using only Lakshmi for a non-God Avatar
      expect(canPayCost([lakshmi, nonGodAvatar], nonGodAvatar, Math.min(4, Math.max(1, nonGodAvatar.card.cost)))).toBe(false);
      // Confirm Construct also cannot use Lakshmi as Cost
      const anyConstruct = REAL_CARD_DB.find(c => c.type === 'Construct' && c.cost >= 1 && c.cost <= 4);
      if (anyConstruct) {
        const conInst: CardInstance = {
          instanceId: 'con-test',
          card: structuredClone(anyConstruct),
          ownerId: 'p1',
          originalOwnerId: 'p1',
          controllerId: 'p1',
          isFaceUp: true,
          isRested: false,
          attachedInstances: [],
          layerModifiers: []
        };
        expect(validateGemPayment([lakshmi, conInst], conInst, ['lakshmi-1'], conInst.card.cost).valid).toBe(false);
      }
    });

    it('grants +3 POWER until End of Turn when paid as Cost for "พระนารายณ์", stacks with 2 copies (+6), and does NOT buff other {เทพ} Avatars', () => {
      const lakshmi1 = makeInstance('PRMO-063', 'lakshmi-1', 'p1');
      const lakshmi2 = makeInstance('PRMO-063', 'lakshmi-2', 'p1');
      const narai = makeInstance('CC03-002', 'narai-1', 'p1'); // Base POWER 5
      const indra = makeInstance('CC03-003', 'indra-1', 'p1'); // Base POWER 2

      const state = makeState(
        {
          avatarZone: [narai, indra],
          deck: [makeInstance('PRMO-063', 'd1', 'p1'), makeInstance('PRMO-063', 'd2', 'p1')]
        },
        {
          deck: [makeInstance('PRMO-063', 'p2d1', 'p2'), makeInstance('PRMO-063', 'p2d2', 'p2')]
        }
      );

      // 1 copy for Narai -> +3 (5 -> 8)
      const after1 = applySummonCostHooks(state, 'p1', [lakshmi1], narai).state;
      expect(calculateNetPower(after1.players.p1.avatarZone.find(a => a.instanceId === 'narai-1')!)).toBe(8);

      // 2 copies for Narai -> +6 (5 -> 11)
      const after2 = applySummonCostHooks(state, 'p1', [lakshmi1, lakshmi2], narai).state;
      expect(calculateNetPower(after2.players.p1.avatarZone.find(a => a.instanceId === 'narai-1')!)).toBe(11);

      // 1 copy for Indra -> still 2 (no buff)
      const afterIndra = applySummonCostHooks(state, 'p1', [lakshmi1], indra).state;
      expect(calculateNetPower(afterIndra.players.p1.avatarZone.find(a => a.instanceId === 'indra-1')!)).toBe(2);

      // Buff expires at End of Turn
      const endedState = finishEndPhaseTurn({ ...after2, currentPhase: 'END' });
      expect(calculateNetPower(endedState.players.p1.avatarZone.find(a => a.instanceId === 'narai-1')!)).toBe(5);
    });
  });

  describe('CC03-002 (พระนารายณ์ ผู้คุ้มครอง)', () => {
    it('has โล่มนุษย์ and gains effect-destruction immunity via [Link พระอิศวร ผู้เมตตา] while still destroyable by battle', () => {
      const shiva = makeInstance('CC03-001', 'shiva-1', 'p1');
      const narai = makeInstance('CC03-002', 'narai-1', 'p1');
      const state = makeState({ avatarZone: [shiva, narai] });

      const liveNarai = state.players.p1.avatarZone.find(a => a.instanceId === 'narai-1')!;
      expect(avatarHasKeyword(liveNarai, 'โล่มนุษย์')).toBe(true);
      expect(liveNarai.preventionShields?.some(s => s.id.startsWith('god-link-protection:'))).toBe(true);

      // Effect destruction is prevented
      const effDestroy = moveCardBetweenZones(state, {
        instanceId: 'narai-1',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true,
        cause: 'EFFECT',
        preventionContext: { sourceCardType: 'Magic' }
      });
      expect(effDestroy.ok).toBe(true);
      expect(effDestroy.state.players.p1.avatarZone.some(a => a.instanceId === 'narai-1')).toBe(true);

      // Battle destruction still destroys Narai
      const battleDestroy = moveCardBetweenZones(state, {
        instanceId: 'narai-1',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true,
        cause: 'BATTLE'
      });
      expect(battleDestroy.ok).toBe(true);
      expect(battleDestroy.state.players.p1.hell.some(c => c.instanceId === 'narai-1')).toBe(true);

      // Removing Shiva removes the Link protection
      const withoutShiva = recomputeContinuousEffects({
        ...state,
        players: {
          ...state.players,
          p1: {
            ...state.players.p1,
            avatarZone: [liveNarai]
          }
        }
      });
      const effDestroyNoLink = moveCardBetweenZones(withoutShiva, {
        instanceId: 'narai-1',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true,
        cause: 'EFFECT',
        preventionContext: { sourceCardType: 'Magic' }
      });
      expect(effDestroyNoLink.ok).toBe(true);
      expect(effDestroyNoLink.state.players.p1.hell.some(c => c.instanceId === 'narai-1')).toBe(true);

      // Blanking Narai removes the Link protection
      const blankedState = recomputeContinuousEffects({
        ...state,
        players: {
          ...state.players,
          p1: {
            ...state.players.p1,
            avatarZone: [shiva, { ...liveNarai, abilitiesBlankedUntilTurnNumber: state.turnNumber }]
          }
        }
      });
      expect(
        blankedState.players.p1.avatarZone
          .find(a => a.instanceId === 'narai-1')!
          .preventionShields?.some(s => s.id.startsWith('god-link-protection:'))
      ).toBe(false);
    });
  });

  describe('CC03-001 (พระอิศวร ผู้เมตตา)', () => {
    it('Juti summons "พระนารายณ์ ผู้คุ้มครอง" from Deck (or modal when in both Hand & Deck) with EOT effect-destruction shield', () => {
      const shiva = makeInstance('CC03-001', 'shiva-1', 'p1');
      const naraiHand = makeInstance('CC03-002', 'narai-hand', 'p1');
      const naraiDeck = makeInstance('CC03-002', 'narai-deck', 'p1');
      const fillerDeck = makeInstance('PRMO-063', 'filler-1', 'p1');

      const stateBoth = makeState(
        {
          avatarZone: [shiva],
          hand: [naraiHand],
          deck: [naraiDeck, fillerDeck]
        },
        {
          deck: [makeInstance('PRMO-063', 'p2d1', 'p2')]
        }
      );

      // Trigger Juti when Narai is in both Hand and Deck -> modal opens
      const afterJuti = dispatchAndDrainTriggers(stateBoth, {
        type: 'AVATAR_SUMMONED',
        instanceId: 'shiva-1',
        playerId: 'p1',
        paidCost: true,
        eventId: 'ev-shiva-juti-1'
      });
      expect(afterJuti.pendingModalChoice?.kind).toBe('CC03_001_SUMMON_NARAI');
      expect(afterJuti.pendingModalChoice?.options.length).toBe(2);

      // Pick Deck option (index 2)
      const resolved = resolveModalChoice(
        afterJuti,
        'p1',
        2,
        afterJuti.pendingModalChoice!.expectedRevision,
        'cmd-pick-narai-deck'
      );
      expect(resolved.ok).toBe(true);
      const summonedNarai = resolved.state.players.p1.avatarZone.find(a => a.instanceId === 'narai-deck');
      expect(summonedNarai).toBeDefined();
      expect(
        summonedNarai?.preventionShields?.some(s => s.id.startsWith('cc03-001-juti-shield:') && s.expiresAt === 'END_OF_TURN')
      ).toBe(true);
      // Even if Shiva leaves field, the Juti EOT shield still protects Narai this turn
      const noShivaState = recomputeContinuousEffects({
        ...resolved.state,
        players: {
          ...resolved.state.players,
          p1: {
            ...resolved.state.players.p1,
            avatarZone: [summonedNarai!]
          }
        }
      });
      const blockedEffect = moveCardBetweenZones(noShivaState, {
        instanceId: 'narai-deck',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true,
        cause: 'EFFECT',
        preventionContext: { sourceCardType: 'Avatar' }
      });
      expect(blockedEffect.state.players.p1.avatarZone.some(a => a.instanceId === 'narai-deck')).toBe(true);

      // After End of Turn, the Juti EOT shield expires
      const endedState = finishEndPhaseTurn({ ...noShivaState, currentPhase: 'END' });
      const expiredDestroy = moveCardBetweenZones(endedState, {
        instanceId: 'narai-deck',
        actorId: 'p2',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true,
        cause: 'EFFECT',
        preventionContext: { sourceCardType: 'Avatar' }
      });
      expect(expiredDestroy.state.players.p1.hell.some(c => c.instanceId === 'narai-deck')).toBe(true);
    });

    it('[Link พระนารายณ์ ผู้คุ้มครอง] OPT destroys any field card and optionally buffs 1 OTHER own Avatar +2 POWER until EOT', () => {
      const shiva = makeInstance('CC03-001', 'shiva-1', 'p1');
      const narai = makeInstance('CC03-002', 'narai-1', 'p1');
      const oppAvatar = makeInstance('CC03-003', 'opp-av-1', 'p2');
      const land = makeInstance('PRMO-050', 'land-1', 'p2');

      // Blocked without Narai Link
      const noLinkState = makeState({ avatarZone: [shiva] }, { avatarZone: [oppAvatar] });
      const noLinkAbilities = deriveLegalActivatedAbilities(noLinkState, 'p1', shiva, 'avatarZone');
      expect(noLinkAbilities[0]?.canActivate).toBe(false);

      // Legal with Narai Link
      const linkState = makeState(
        { avatarZone: [shiva, narai] },
        { avatarZone: [oppAvatar] },
        { landMagicZone: land }
      );
      const linkAbilities = deriveLegalActivatedAbilities(linkState, 'p1', shiva, 'avatarZone');
      expect(linkAbilities[0]?.canActivate).toBe(true);

      const act = activateRegisteredCardTextAbility(linkState, 'shiva-1', 0, { actorId: 'p1' });
      expect(act.ok).toBe(true);
      expect(act.state.pendingModalChoice?.kind).toBe('CC03_001_DESTROY_TARGET');

      // Find option targeting opp-av-1
      const oppOptEntry = Object.entries(act.state.pendingModalChoice!.optionCardIds ?? {}).find(
        ([, id]) => id === 'opp-av-1'
      );
      expect(oppOptEntry).toBeDefined();

      const afterDestroy = resolveModalChoice(
        act.state,
        'p1',
        Number(oppOptEntry![0]),
        act.state.pendingModalChoice!.expectedRevision,
        'cmd-shiva-destroy'
      );
      expect(afterDestroy.ok).toBe(true);
      expect(afterDestroy.state.players.p2.hell.some(c => c.instanceId === 'opp-av-1')).toBe(true);
      expect(afterDestroy.state.pendingModalChoice?.kind).toBe('CC03_001_BUFF_ALLY');
      // Shiva itself cannot be in buff options
      expect(Object.values(afterDestroy.state.pendingModalChoice!.optionCardIds ?? {})).not.toContain('shiva-1');
      expect(Object.values(afterDestroy.state.pendingModalChoice!.optionCardIds ?? {})).toContain('narai-1');

      const naraiBuffIdx = Object.entries(afterDestroy.state.pendingModalChoice!.optionCardIds ?? {}).find(
        ([, id]) => id === 'narai-1'
      )![0];
      const afterBuff = resolveModalChoice(
        afterDestroy.state,
        'p1',
        Number(naraiBuffIdx),
        afterDestroy.state.pendingModalChoice!.expectedRevision,
        'cmd-shiva-buff'
      );
      expect(afterBuff.ok).toBe(true);
      expect(calculateNetPower(afterBuff.state.players.p1.avatarZone.find(a => a.instanceId === 'narai-1')!)).toBe(7);

      // OPT blocks second activation this turn
      const secondCheck = deriveLegalActivatedAbilities(afterBuff.state, 'p1', shiva, 'avatarZone');
      expect(secondCheck[0]?.canActivate).toBe(false);
    });
  });

  describe('CC03-003 (พระอินทร์ ผู้ช่วยเหลือ)', () => {
    it('Field OPT banishes 1 {เทพ} in Hell, Scouts 3, adds up to 1 {เทพ} Avatar to Hand and shuffles Deck; blocked by Overdose', () => {
      const indra = makeInstance('CC03-003', 'indra-1', 'p1');
      const hellGod = makeInstance('PRMO-063', 'hell-god-1', 'p1');
      const deckGodAvatar = makeInstance('CC03-001', 'deck-shiva', 'p1');
      const deckMagic = makeInstance('CC03-042', 'deck-magic', 'p1');
      const deckGodAvatar2 = makeInstance('CC03-002', 'deck-narai', 'p1');
      const deckBottom = makeInstance('PRMO-050', 'deck-land', 'p1');

      const state = makeState({
        avatarZone: [indra],
        hell: [hellGod],
        deck: [deckGodAvatar, deckMagic, deckGodAvatar2, deckBottom]
      });

      // Overdose scout lock check
      const lockedState = {
        ...state,
        players: {
          ...state.players,
          p1: {
            ...state.players.p1,
            activeActionLocks: { blockAvatarScout: true }
          }
        }
      };
      expect(deriveLegalActivatedAbilities(lockedState, 'p1', indra, 'avatarZone')[0]?.canActivate).toBe(false);

      const abilities = deriveLegalActivatedAbilities(state, 'p1', indra, 'avatarZone');
      expect(abilities[0]?.canActivate).toBe(true);
      expect(abilities[0]?.costSpec?.kind).toBe('banish_from_hell');

      const act = activateRegisteredCardTextAbility(state, 'indra-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['hell-god-1']
      });
      expect(act.ok).toBe(true);
      expect(act.state.players.p1.darkDimension.some(c => c.instanceId === 'hell-god-1')).toBe(true);
      expect(act.state.pendingDeckChoice?.kind).toBe('SCOUT');
      expect(act.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['deck-shiva', 'deck-magic', 'deck-narai']);
      expect(act.state.pendingDeckChoice?.selectableInstanceIds).toEqual(['deck-shiva', 'deck-narai']);
      expect(act.state.pendingDeckChoice?.unselectedDeckPosition).toBe('shuffle');

      const picked = resolveDeckChoice(
        act.state,
        'p1',
        ['deck-shiva'],
        act.state.pendingDeckChoice!.expectedRevision,
        'cmd-indra-scout'
      );
      expect(picked.ok).toBe(true);
      expect(picked.state.players.p1.hand.some(c => c.instanceId === 'deck-shiva')).toBe(true);
      expect(picked.state.players.p1.deck.length).toBe(3);
      expect(validateGameState(picked.state)).toBeNull();
    });

    it('Hell End Phase banishes self after a {เทพ} battle kill to recover another {เทพ} Avatar (discarding 1 only if {only})', () => {
      const indraInHell = makeInstance('CC03-003', 'indra-hell', 'p1');
      const otherIndraInHell = makeInstance('CC03-003', 'indra-hell-2', 'p1');
      const onlyGodInHell = makeInstance('CC03-001', 'shiva-hell', 'p1');
      onlyGodInHell.card.isOnlyOne = true; // Verify {only} branch explicitly
      const nonOnlyGodInHell = makeInstance('CC03-002', 'narai-hell', 'p1');
      nonOnlyGodInHell.card.isOnlyOne = false;
      const attackerGod = makeInstance('CC03-001', 'attacker-god', 'p1'); // POWER 7
      const defenderOpp = makeInstance('CC03-003', 'defender-opp', 'p2', { isRested: true }); // POWER 2
      const handFuel = makeInstance('PRMO-063', 'hand-fuel', 'p1');

      const battleState = makeState(
        {
          avatarZone: [attackerGod],
          hell: [indraInHell, otherIndraInHell, onlyGodInHell, nonOnlyGodInHell],
          hand: [handFuel],
          deck: [makeInstance('PRMO-063', 'd1', 'p1')]
        },
        {
          avatarZone: [defenderOpp],
          deck: [makeInstance('PRMO-063', 'p2d1', 'p2')]
        },
        { currentPhase: 'BATTLE' }
      );

      // Blocked before battle kill & wrong phase
      expect(deriveLegalActivatedAbilities(battleState, 'p1', indraInHell, 'hell')[0]?.canActivate).toBe(false);

      // Perform battle where {เทพ} destroys opponent Avatar
      const declaredState = declareAttack(battleState, 'attacker-god', {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: 'defender-opp'
      });
      expect(declaredState).not.toBeNull();
      const resolvedBattle = resolveDeclaredBattle(declaredState!);
      expect(resolvedBattle.state.players.p1.battleDestroyedOpponentAvatarSymbolsThisTurn?.some(s => s.includes('เทพ'))).toBe(true);

      // Enter END phase
      const endPhaseState: GameState = { ...resolvedBattle.state, currentPhase: 'END', reactionWindow: undefined };
      const hellAbilities = deriveLegalActivatedAbilities(endPhaseState, 'p1', indraInHell, 'hell');
      expect(hellAbilities.length).toBe(1);
      expect(hellAbilities[0].canActivate).toBe(true);

      // Branch A: Recover {only} Avatar -> must discard 1 card from Hand
      const actA = activateRegisteredCardTextAbility(endPhaseState, 'indra-hell', hellAbilities[0].abilityIndex, { actorId: 'p1' });
      expect(actA.ok).toBe(true);
      expect(actA.state.players.p1.darkDimension.some(c => c.instanceId === 'indra-hell')).toBe(true);
      expect(actA.state.pendingModalChoice?.kind).toBe('CC03_003_HELL_RECOVER');
      // Must exclude other "พระอินทร์ ผู้ช่วยเหลือ"
      expect(Object.values(actA.state.pendingModalChoice!.optionCardIds ?? {})).not.toContain('indra-hell-2');

      const onlyIdx = Object.entries(actA.state.pendingModalChoice!.optionCardIds ?? {}).find(
        ([, id]) => id === 'shiva-hell'
      )![0];
      const pickOnly = resolveModalChoice(
        actA.state,
        'p1',
        Number(onlyIdx),
        actA.state.pendingModalChoice!.expectedRevision,
        'cmd-indra-only'
      );
      expect(pickOnly.ok).toBe(true);
      expect(pickOnly.state.players.p1.hand.some(c => c.instanceId === 'shiva-hell')).toBe(true);
      expect(pickOnly.state.pendingModalChoice?.kind).toBe('CC03_003_ONLY_DISCARD');

      const discardIdx = Object.entries(pickOnly.state.pendingModalChoice!.optionCardIds ?? {}).find(
        ([, id]) => id === 'hand-fuel'
      )![0];
      const afterDiscard = resolveModalChoice(
        pickOnly.state,
        'p1',
        Number(discardIdx),
        pickOnly.state.pendingModalChoice!.expectedRevision,
        'cmd-indra-discard'
      );
      expect(afterDiscard.ok).toBe(true);
      expect(afterDiscard.state.players.p1.hell.some(c => c.instanceId === 'hand-fuel')).toBe(true);
      expect(afterDiscard.state.pendingModalChoice).toBeUndefined();

      // Branch B: Recover non-{only} Avatar -> NO discard modal!
      const nonOnlyIdx = Object.entries(actA.state.pendingModalChoice!.optionCardIds ?? {}).find(
        ([, id]) => id === 'narai-hell'
      )![0];
      const pickNonOnly = resolveModalChoice(
        actA.state,
        'p1',
        Number(nonOnlyIdx),
        actA.state.pendingModalChoice!.expectedRevision,
        'cmd-indra-non-only'
      );
      expect(pickNonOnly.ok).toBe(true);
      expect(pickNonOnly.state.players.p1.hand.some(c => c.instanceId === 'narai-hell')).toBe(true);
      expect(pickNonOnly.state.pendingModalChoice).toBeUndefined();
    });
  });

  describe('BT10-001 (พระพิฆเนศ)', () => {
    it('opens reaction window on opponent Magic/Avatar ability, sacrifices 1 OTHER {เทพ} Avatar to negate, enforces OPT, and blocks Construct abilities', () => {
      const ganesha = makeInstance('BT10-001', 'ganesha-1', 'p1');
      const indra = makeInstance('CC03-003', 'indra-sac', 'p1');
      const oppMagic = makeInstance('CC03-042', 'opp-magic-1', 'p2');
      const oppConstruct = makeInstance(
        REAL_CARD_DB.find(c => c.type === 'Construct')!.printId,
        'opp-con-1',
        'p2'
      );

      // 1) Opponent plays Magic -> reaction window opens for P1
      const baseState = makeState(
        { avatarZone: [ganesha, indra] },
        { magicZone: [oppMagic], constructZone: [oppConstruct] },
        { currentTurnPlayerIndex: 1 }
      );
      const withWindow = openReactionWindow(
        baseState,
        { type: 'MAGIC_PLAYED', actorId: 'p2', sourceInstanceId: 'opp-magic-1' },
        { type: 'RESOLVE_MAGIC', actorId: 'p2', sourceCard: oppMagic, payload: {} }
      );
      expect(withWindow.reactionWindow).toBeDefined();
      expect(withWindow.reactionWindow?.priorityPlayerId).toBe('p1');

      const abilities = deriveLegalActivatedAbilities(withWindow, 'p1', ganesha, 'avatarZone');
      expect(abilities.length).toBe(1);
      expect(abilities[0].canActivate).toBe(true);
      expect(abilities[0].costSpec?.kind).toBe('sacrifice_avatar');
      expect(abilities[0].costSpec?.candidateIds).toEqual(['indra-sac']); // Cannot sacrifice self!

      const negated = activateRegisteredCardTextAbility(withWindow, 'ganesha-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['indra-sac']
      });
      expect(negated.ok).toBe(true);
      expect(negated.state.players.p1.hell.some(c => c.instanceId === 'indra-sac')).toBe(true);
      expect(negated.state.players.p2.hell.some(c => c.instanceId === 'opp-magic-1')).toBe(true);
      expect(negated.state.gameEvents?.some(entry => entry.event.type === 'ACTION_CANCELLED')).toBe(true);

      // 2) OPT blocks second activation in same turn
      const secondWindow = openReactionWindow(
        { ...negated.state, reactionWindow: undefined, players: { ...negated.state.players, p1: { ...negated.state.players.p1, avatarZone: [ganesha, makeInstance('CC03-002', 'narai-sac-2', 'p1')] } } },
        { type: 'MAGIC_PLAYED', actorId: 'p2', sourceInstanceId: 'opp-magic-2' },
        undefined,
        { forceOpen: true }
      );
      expect(deriveLegalActivatedAbilities(secondWindow, 'p1', ganesha, 'avatarZone')[0]?.canActivate).toBe(false);

      // 3) Blocked when Ganesha is the ONLY {เทพ} Avatar
      const soloState = makeState({ avatarZone: [ganesha] }, { magicZone: [oppMagic] }, { currentTurnPlayerIndex: 1 });
      const soloWindow = openReactionWindow(
        soloState,
        { type: 'MAGIC_PLAYED', actorId: 'p2', sourceInstanceId: 'opp-magic-1' },
        { type: 'RESOLVE_MAGIC', actorId: 'p2', sourceCard: oppMagic, payload: {} },
        { forceOpen: true }
      );
      expect(deriveLegalActivatedAbilities(soloWindow, 'p1', ganesha, 'avatarZone')[0]?.canActivate).toBe(false);

      // 4) Blocked when opponent uses a Construct ability
      const conWindow = openReactionWindow(
        baseState,
        { type: 'ABILITY_USED', actorId: 'p2', sourceInstanceId: 'opp-con-1' },
        { type: 'RESOLVE_ABILITY', actorId: 'p2', sourceCard: oppConstruct, payload: {} },
        { forceOpen: true }
      );
      expect(deriveLegalActivatedAbilities(conWindow, 'p1', ganesha, 'avatarZone')[0]?.canActivate).toBe(false);
    });
  });

  describe('BT09-001 (พระอิศวร วีลแชร์ — C & PR/CBR Variants)', () => {
    it.each(['C', 'PR'] as const)(
      'reactively summons from hand (%s variant) when "พระอิศวร" is destroyed to Hell, sets floor(POWER/2), and debuffs opponent Avatar',
      rarity => {
        const wheelchair = makeInstance('BT09-001', `wc-${rarity}`, 'p1', {}, rarity);
        const deadShiva = makeInstance('CC03-001', 'dead-shiva', 'p1'); // Printed POWER 7 -> floor(7/2) = 3
        const oppAvatar = makeInstance('CC03-002', 'opp-narai', 'p2'); // POWER 5 -> 5 - 3 = 2

        const state = makeState(
          {
            hand: [wheelchair],
            hell: [deadShiva]
          },
          {
            avatarZone: [oppAvatar]
          },
          { currentTurnPlayerIndex: 1 }
        );

        const rwState = openReactionWindow(state, {
          type: 'AVATAR_DESTROYED',
          actorId: 'p2',
          destroyedAvatars: [{ instanceId: 'dead-shiva', controllerId: 'p1', name: deadShiva.card.name, cost: 10 }]
        });
        expect(rwState.reactionWindow).toBeDefined();
        expect(deriveLegalHandActions(rwState, 'p1', wheelchair).some(a => a.kind === 'ACTIVATE_HAND')).toBe(true);

        const act = activateRegisteredCardTextAbility(rwState, `wc-${rarity}`, 0, { actorId: 'p1' });
        expect(act.ok).toBe(true);
        const summonedWc = act.state.players.p1.avatarZone.find(a => a.instanceId === `wc-${rarity}`);
        expect(summonedWc).toBeDefined();
        expect(calculateNetPower(summonedWc!)).toBe(3); // floor(7 / 2) = 3
        const debuffedOpp = act.state.players.p2.avatarZone.find(a => a.instanceId === 'opp-narai')!;
        expect(calculateNetPower(debuffedOpp)).toBe(2); // 5 - 3 = 2
      }
    );

    it('handles 0 opponent Avatars safely and blocks activation if destroyed Shiva went to Dark Dimension instead of Hell', () => {
      const wheelchair = makeInstance('BT09-001', 'wc-edge', 'p1');
      const deadShiva = makeInstance('CC03-001', 'dead-shiva-edge', 'p1');

      // Case A: Banished instead of in Hell -> reaction window does NOT authorize wheelchair
      const banishedState = makeState({ hand: [wheelchair], darkDimension: [deadShiva] }, {}, { currentTurnPlayerIndex: 1 });
      const banishedRw = openReactionWindow(
        banishedState,
        {
          type: 'AVATAR_DESTROYED',
          actorId: 'p2',
          destroyedAvatars: [{ instanceId: 'dead-shiva-edge', controllerId: 'p1', name: deadShiva.card.name, cost: 10 }]
        },
        undefined,
        { forceOpen: true }
      );
      expect(deriveLegalActivatedAbilities(banishedRw, 'p1', wheelchair, 'hand')[0]?.canActivate).toBe(false);

      // Case B: In Hell with 0 opponent Avatars -> still summons cleanly & sets POWER = 3
      const emptyOppState = makeState({ hand: [wheelchair], hell: [deadShiva] }, {}, { currentTurnPlayerIndex: 1 });
      const emptyOppRw = openReactionWindow(emptyOppState, {
        type: 'AVATAR_DESTROYED',
        actorId: 'p2',
        destroyedAvatars: [{ instanceId: 'dead-shiva-edge', controllerId: 'p1', name: deadShiva.card.name, cost: 10 }]
      });
      const res = activateRegisteredCardTextAbility(emptyOppRw, 'wc-edge', 0, { actorId: 'p1' });
      expect(res.ok).toBe(true);
      expect(calculateNetPower(res.state.players.p1.avatarZone.find(a => a.instanceId === 'wc-edge')!)).toBe(3);
      expect(res.state.pendingModalChoice).toBeUndefined();
    });
  });

  describe('CC03-042 (กฎการแลกเปลี่ยนที่เท่าเทียม)', () => {
    it('blocks cast with < 2 Avatars in hand, and with 3 Avatars selects 2 to shuffle into Deck then draws 3', () => {
      const exchange = makeInstance('CC03-042', 'ex-1', 'p1');
      const av1 = makeInstance('PRMO-063', 'av-1', 'p1');
      const av2 = makeInstance('CC03-003', 'av-2', 'p1');
      const av3 = makeInstance('CC03-002', 'av-3', 'p1');
      const deckCards = [
        makeInstance('PRMO-050', 'd-1', 'p1'),
        makeInstance('CC03-058', 'd-2', 'p1'),
        makeInstance('KD01-012', 'd-3', 'p1')
      ];

      // Blocked when < 2 Avatars in hand
      const blockedState = makeState({ hand: [exchange, av1], deck: deckCards });
      expect(validateMagicPlay(blockedState, 'p1', 'Normal', false, exchange)).toBeTruthy();

      // Legal with 3 Avatars in hand
      const legalState = makeState({ hand: [exchange, av1, av2, av3], deck: deckCards });
      expect(validateMagicPlay(legalState, 'p1', 'Normal', false, exchange)).toBeNull();

      // Cast (move exchange to magicZone then execute)
      const castState = makeState({ hand: [av1, av2, av3], magicZone: [exchange], deck: deckCards });
      const exec = executeCardAbility(castState, 'p1', exchange, 'MAGIC_CAST');
      expect(exec.state.pendingModalChoice?.kind).toBe('CC03_042_SELECT_AVATAR_1');

      const pick1 = resolveModalChoice(
        exec.state,
        'p1',
        1,
        exec.state.pendingModalChoice!.expectedRevision,
        'cmd-ex-1'
      );
      expect(pick1.ok).toBe(true);
      expect(pick1.state.pendingModalChoice?.kind).toBe('CC03_042_SELECT_AVATAR_2');

      const pick2 = resolveModalChoice(
        pick1.state,
        'p1',
        1,
        pick1.state.pendingModalChoice!.expectedRevision,
        'cmd-ex-2'
      );
      expect(pick2.ok).toBe(true);
      expect(pick2.state.pendingModalChoice).toBeUndefined();
      // Started with 3 Avatars in hand -> returned 2 -> drew 3 => 4 cards in hand; deck 3 + 2 - 3 = 2
      expect(pick2.state.players.p1.hand.length).toBe(4);
      expect(pick2.state.players.p1.deck.length).toBe(2);
      expect(validateGameState(pick2.state)).toBeNull();
    });
  });

  describe('Multiplayer Zero-Leak & AI Bot Determinism', () => {
    it('redacts hidden hand/deck modal labels for opponent viewers in redactLifeCardsForViewer', () => {
      const shiva = makeInstance('CC03-001', 'shiva-z', 'p1');
      const naraiHand = makeInstance('CC03-002', 'narai-z-h', 'p1');
      const naraiDeck = makeInstance('CC03-002', 'narai-z-d', 'p1');

      const state = makeState({
        avatarZone: [shiva],
        hand: [naraiHand],
        deck: [naraiDeck]
      });
      const modalState = dispatchAndDrainTriggers(state, {
        type: 'AVATAR_SUMMONED',
        instanceId: 'shiva-z',
        playerId: 'p1',
        paidCost: true,
        eventId: 'ev-zero-leak-narai'
      });
      expect(modalState.pendingModalChoice?.kind).toBe('CC03_001_SUMMON_NARAI');

      const oppView = redactLifeCardsForViewer(modalState, 'p2');
      expect(oppView.pendingModalChoice?.optionCardIds).toBeUndefined();
      expect(oppView.pendingModalChoice?.options.every(o => o.label === 'ตัวเลือกจากมือ/Deck (ซ่อน)')).toBe(true);

      const ownView = redactLifeCardsForViewer(modalState, 'p1');
      expect(ownView.pendingModalChoice?.options[0].label).toContain('พระนารายณ์');

      // CC03-042 hand selection zero-leak
      const exchange = makeInstance('CC03-042', 'ex-z', 'p1');
      const exState = makeState({
        hand: [makeInstance('PRMO-063', 'z1', 'p1'), makeInstance('CC03-003', 'z2', 'p1'), makeInstance('CC03-002', 'z3', 'p1')],
        magicZone: [exchange],
        deck: [makeInstance('PRMO-050', 'zd1', 'p1'), makeInstance('PRMO-050', 'zd2', 'p1'), makeInstance('PRMO-050', 'zd3', 'p1')]
      });
      const exModal = executeCardAbility(exState, 'p1', exchange, 'MAGIC_CAST').state;
      const exOppView = redactLifeCardsForViewer(exModal, 'p2');
      expect(exOppView.pendingModalChoice?.optionCardIds).toBeUndefined();
      expect(exOppView.pendingModalChoice?.options.every(o => o.label === 'การ์ดบนมือ (ซ่อน)')).toBe(true);
    });

    it('AI bot deterministically resolves all new God Deck modals without softlocking', () => {
      // 1) AI resolves CC03_001_SUMMON_NARAI preferring Deck (index 2)
      const shiva = makeInstance('CC03-001', 'ai-shiva', 'p1');
      const naraiHand = makeInstance('CC03-002', 'ai-narai-h', 'p1');
      const naraiDeck = makeInstance('CC03-002', 'ai-narai-d', 'p1');
      const state1 = dispatchAndDrainTriggers(
        makeState({ avatarZone: [shiva], hand: [naraiHand], deck: [naraiDeck] }),
        { type: 'AVATAR_SUMMONED', instanceId: 'ai-shiva', playerId: 'p1', paidCost: true, eventId: 'ev-ai-shiva' }
      );
      const step1 = runAiTurnStep(state1, 'p1');
      expect(step1.kind).toBe('APPLIED');
      expect(step1.state.players.p1.avatarZone.some(a => a.instanceId === 'ai-narai-d')).toBe(true);
      expect(step1.state.players.p1.hand.some(c => c.instanceId === 'ai-narai-h')).toBe(true);

      // 2) AI resolves CC03_001_DESTROY_TARGET -> CC03_001_BUFF_ALLY prioritizing opponent's highest POWER Avatar
      const weakOpp = makeInstance('CC03-003', 'opp-weak', 'p2'); // POWER 2
      const strongOpp = makeInstance('CC03-001', 'opp-strong', 'p2'); // POWER 7
      const state2 = makeState(
        { avatarZone: [shiva, naraiHand] },
        { avatarZone: [weakOpp, strongOpp] }
      );
      const act2 = activateRegisteredCardTextAbility(state2, 'ai-shiva', 0, { actorId: 'p1' });
      expect(act2.ok).toBe(true);
      const step2a = runAiTurnStep(act2.state, 'p1');
      expect(step2a.kind).toBe('APPLIED');
      expect(step2a.state.players.p2.hell.some(c => c.instanceId === 'opp-strong')).toBe(true);
      const step2b = runAiTurnStep(step2a.state, 'p1');
      expect(step2b.kind).toBe('APPLIED');
      expect(step2b.state.pendingModalChoice).toBeUndefined();
      expect(calculateNetPower(step2b.state.players.p1.avatarZone.find(a => a.instanceId === 'ai-narai-h')!)).toBe(7);

      // 3) AI resolves CC03_042_SELECT_AVATAR_1 -> CC03_042_SELECT_AVATAR_2 cleanly
      const exchange = makeInstance('CC03-042', 'ai-ex', 'p1');
      const exState = makeState({
        hand: [makeInstance('PRMO-063', 'ah1', 'p1'), makeInstance('CC03-003', 'ah2', 'p1'), makeInstance('CC03-002', 'ah3', 'p1')],
        magicZone: [exchange],
        deck: [makeInstance('PRMO-050', 'ad1', 'p1'), makeInstance('PRMO-050', 'ad2', 'p1'), makeInstance('PRMO-050', 'ad3', 'p1')]
      });
      const exStart = executeCardAbility(exState, 'p1', exchange, 'MAGIC_CAST').state;
      const exStep1 = runAiTurnStep(exStart, 'p1');
      expect(exStep1.kind).toBe('APPLIED');
      const exStep2 = runAiTurnStep(exStep1.state, 'p1');
      expect(exStep2.kind).toBe('APPLIED');
      expect(exStep2.state.pendingModalChoice).toBeUndefined();
      expect(exStep2.state.players.p1.hand.length).toBe(4);
    });
  });
});
