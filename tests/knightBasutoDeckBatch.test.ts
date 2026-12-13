import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { avatarHasKeyword, executeCardAbility, recomputeContinuousAuras } from '../src/engine/abilityEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import {
  activateHumanShieldInStep3,
  applyHumanShieldRedirect,
  attackerBlocksHumanShield,
  declareAttack,
  describeShieldRedirect,
  resolveDeclaredBattle
} from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { checkModificationEquip } from '../src/engine/equipLegality';
import {
  moveCardBetweenZones,
  validateAvatarZone,
  validateGameState,
  validateMagicPlay
} from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import {
  deriveLegalActivatedAbilities,
  deriveLegalAvatarActions,
  describeBlockedHandReason,
  deriveLegalHandActions
} from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { resolveDestructionReplacement } from '../src/engine/replacement';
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
    id: 'knight-basuto-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    players: {
      p1: { ...makeBlankPlayer('p1', 0), ...p1 },
      p2: { ...makeBlankPlayer('p2', 1), ...p2 }
    },
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 3,
    landMagicZone: null,
    effectChain: [],
    eventLog: [],
    gameEvents: [],
    triggerUsage: [],
    stateRevision: 1,
    processedCommandIds: [],
    ruleMode: 'AUTO_STRICT',
    ...overrides
  };
  return recomputeContinuousEffects(base);
}

function countAllCards(state: GameState): number {
  let total = state.landMagicZone ? 1 : 0;
  for (const player of Object.values(state.players)) {
    total +=
      player.hand.length +
      player.deck.length +
      player.lifeDeck.length +
      player.hell.length +
      player.darkDimension.length +
      player.avatarZone.length +
      player.constructZone.length +
      player.magicZone.length;
    for (const av of player.avatarZone) {
      total += av.attachedInstances.length;
    }
  }
  return total;
}

describe('# อัศวิน บาสซูโตะ บาสเชียงใหม่ (50+5) — Full Deck Audit & Real-Card Engine Tests', () => {
  it('classifies EVERY card (all 24 unique Main+Life cards, variants, and reprints) as VERIFIED_WORKING (0 MANUAL)', () => {
    const deckCards: Array<[string, string?]> = [
      // Main Deck (19 unique)
      ['BT01-039'],
      ['BT04-050', 'SCR'],
      ['BT05-004'],
      ['BT05-014'],
      ['BT05-014', 'SR'],
      ['BT05-064'],
      ['BT06-058'],
      ['BT08-059'],
      ['BT08-060'],
      ['BT08-060', 'SCR'],
      ['BT10-057'],
      ['CC01-052'],
      ['CC01-056', 'UR'],
      ['KD01-014'],
      ['ODY1-069'],
      ['PRMO-035'],
      ['PRMO-085'],
      ['PRMO-100'],
      ['PRMO-101'],
      ['RM01-006'],
      ['RM01-006', 'SCR'],
      ['RM01-014'],
      ['RM01-014', 'SCR'],
      // Life Deck (5 unique)
      ['BT01-052'],
      ['BT01-054'],
      ['BT07-075'],
      ['KD03-021'],
      ['KD03-023'],
      // Reprints of the 9 upgraded cards
      ['BT05-015'],
      ['BT06-006'],
      ['BT06-006', 'SCR'],
      ['RM01-051'],
      ['RM01-055'],
      ['RM01-057'],
      ['PRMO-156']
    ];

    for (const [printId, rarity] of deckCards) {
      const card = getRealCard(printId, rarity);
      const result = classifyCard(card);
      expect(result.status, `${printId} (${rarity ?? card.rarity}) failed: ${result.reason ?? ''}`).toBe('VERIFIED_WORKING');

      // Also verify Deck Builder suffixed printId variants (e.g. RM01-014-SCR)
      if (rarity) {
        const suffixed = { ...card, printId: `${printId}-${rarity}` };
        const suffixedResult = classifyCard(suffixed);
        expect(suffixedResult.status, `${suffixed.printId} failed: ${suffixedResult.reason ?? ''}`).toBe('VERIFIED_WORKING');
      }
    }
  });

  describe('1. RM01-014 / BT05-015 (กาเวน อัศวินโต๊ะกลมแห่งแสงอาทิตย์)', () => {
    it('has โล่มนุษย์ and gains +2 POWER strictly during opponent turn with zero double-counting', () => {
      const gawain = makeInstance('RM01-014', 'gawain-1', 'p1', {}, 'SCR');
      const basePower = gawain.card.power; // 4

      // Own turn: no +2 bonus
      let state = makeState({ avatarZone: [gawain] }, {}, { currentTurnPlayerIndex: 0 });
      state = recomputeContinuousAuras(recomputeContinuousEffects(state));
      let live = state.players.p1.avatarZone[0];
      expect(avatarHasKeyword(live, 'โล่มนุษย์', state.turnNumber)).toBe(true);
      expect(calculateNetPower(live)).toBe(basePower);

      // Opponent turn: exactly +2 POWER (even after repeated recomputeContinuousEffects + recomputeContinuousAuras)
      state = recomputeContinuousAuras(
        recomputeContinuousEffects({ ...state, currentTurnPlayerIndex: 1 })
      );
      live = state.players.p1.avatarZone[0];
      expect(calculateNetPower(live)).toBe(basePower + 2);

      // Back to own turn: returns to base POWER
      state = recomputeContinuousAuras(
        recomputeContinuousEffects({ ...state, currentTurnPlayerIndex: 0 })
      );
      expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(basePower);
    });
  });

  describe('2. BT05-004 (ทริสทัน อัศวินโต๊ะกลมแห่งความแม่นยำ)', () => {
    it('grants สามัคคี ONLY when another "อัศวินโต๊ะกลม" is on own Avatar Zone', () => {
      const tristan = makeInstance('BT05-004', 'tristan-1', 'p1');
      const nonKnight = makeInstance('KD01-014', 'other-1', 'p1'); // น้องต่าย (not อัศวินโต๊ะกลม)
      const bedivere = makeInstance('PRMO-085', 'bedi-1', 'p1'); // เบดิเวียร์ อัศวินโต๊ะกลมแห่งความภักดี

      // Alone -> NO สามัคคี
      let state = makeState({ avatarZone: [tristan] });
      expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'สามัคคี', state.turnNumber)).toBe(false);

      // With non-knight ally -> still NO สามัคคี
      state = makeState({ avatarZone: [tristan, nonKnight] });
      expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'สามัคคี', state.turnNumber)).toBe(false);

      // With another "อัศวินโต๊ะกลม" -> YES สามัคคี
      state = makeState({ avatarZone: [tristan, bedivere] });
      expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'สามัคคี', state.turnNumber)).toBe(true);
    });

    it('does NOT trigger field destruction on normal summon, DOES trigger when summoned by Avatar "อัศวินโต๊ะกลม", and safe no-op on empty opponent board', () => {
      const oppAvatar = makeInstance('PRMO-085', 'opp-av-1', 'p2');
      const oppConstruct = makeInstance('SD06-018', 'opp-con-1', 'p2'); // Real Construct card (ค่ายบางระจัน)
      const tristanNormal = makeInstance('BT05-004', 'tristan-norm', 'p1');

      // Normal summon -> no modal opened, opponent untouched
      const normalState = makeState({ avatarZone: [tristanNormal] }, { avatarZone: [oppAvatar], constructZone: [oppConstruct] });
      const normalRes = executeCardAbility(normalState, 'p1', normalState.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(normalRes.state.pendingModalChoice).toBeUndefined();
      expect(normalRes.state.players.p2.avatarZone).toHaveLength(1);

      // Summoned by Avatar "อัศวินโต๊ะกลม" -> opens BT05_004_TRISTAN_DESTROY modal covering all opponent field cards
      const tristanSpecial = makeInstance('BT05-004', 'tristan-spec', 'p1', {
        summonedByCardName: 'ลานเซลอต อัศวินโต๊ะกลมแห่งการปฏิวัติ',
        summonedByCardType: 'Avatar'
      });
      const specState = makeState({ avatarZone: [tristanSpecial] }, { avatarZone: [oppAvatar], constructZone: [oppConstruct] });
      const totalBefore = countAllCards(specState);
      const specRes = executeCardAbility(specState, 'p1', specState.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(specRes.state.pendingModalChoice?.kind).toBe('BT05_004_TRISTAN_DESTROY');
      expect(specRes.state.pendingModalChoice?.options.length).toBe(2);

      // Pick opponent Construct -> destroyed to Hell
      const constructOpt = specRes.state.pendingModalChoice!.options.find(
        o => specRes.state.pendingModalChoice!.optionCardIds?.[o.index] === 'opp-con-1'
      )!;
      const resolved = resolveModalChoice(specRes.state, 'p1', constructOpt.index, specRes.state.pendingModalChoice!.expectedRevision);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.state.players.p2.constructZone).toHaveLength(0);
        expect(resolved.state.players.p2.hell.some(c => c.instanceId === 'opp-con-1')).toBe(true);
        expect(countAllCards(resolved.state)).toBe(totalBefore);
        expect(validateGameState(resolved.state)).toBeNull();
      }

      // 0 opponent field cards -> safe no-op
      const emptyOppState = makeState({ avatarZone: [tristanSpecial] }, {});
      const emptyRes = executeCardAbility(emptyOppState, 'p1', emptyOppState.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(emptyRes.state.pendingModalChoice).toBeUndefined();
    });
  });

  describe('3. BT05-014 / BT05-014-SR (ลานเซลอต อัศวินโต๊ะกลมแห่งการปฏิวัติ)', () => {
    it('scouts top 2 (Zero-Leak redacted for opponent), summons Red Knight (+1 POWER all own Knights EOT, triggers Tristan), and reverts buff at End Phase', () => {
      const lancelot = makeInstance('BT05-014', 'lancelot-1', 'p1', {}, 'SR');
      const tristanDeck = makeInstance('BT05-004', 'tristan-deck', 'p1'); // Red Knight
      const fillerDeck1 = makeInstance('CC01-052', 'filler-1', 'p1');
      const fillerDeck2 = makeInstance('BT01-039', 'filler-2', 'p1');
      const oppAvatar = makeInstance('PRMO-085', 'opp-av-1', 'p2');

      const state = makeState(
        { avatarZone: [lancelot], deck: [tristanDeck, fillerDeck1, fillerDeck2] },
        { avatarZone: [oppAvatar] }
      );
      const totalBefore = countAllCards(state);

      const jutiRes = executeCardAbility(state, 'p1', state.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(jutiRes.state.pendingDeckChoice?.kind).toBe('SCOUT');
      expect(jutiRes.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['tristan-deck', 'filler-1']);
      expect(jutiRes.state.pendingDeckChoice?.selectableInstanceIds).toEqual(['tristan-deck']);

      // Zero-Leak Multiplayer check: opponent (p2) must NOT see p1's private scouted deck candidates!
      const redactedForOpp = redactLifeCardsForViewer(jutiRes.state, 'p2');
      expect(redactedForOpp.pendingDeckChoice?.candidateInstanceIds ?? []).toEqual([]);
      expect(redactedForOpp.pendingDeckChoice?.selectableInstanceIds).toBeUndefined();

      // Resolve choosing Tristan (Red Knight)
      const chosen = resolveDeckChoice(jutiRes.state, 'p1', ['tristan-deck'], jutiRes.state.pendingDeckChoice!.expectedRevision);
      expect(chosen.ok).toBe(true);
      if (!chosen.ok) return;

      // Tristan entered Avatar Zone, deck shuffled, BOTH Lancelot & Tristan gained +1 POWER until EOT!
      const liveLancelot = chosen.state.players.p1.avatarZone.find(c => c.instanceId === 'lancelot-1')!;
      const liveTristan = chosen.state.players.p1.avatarZone.find(c => c.instanceId === 'tristan-deck')!;
      expect(liveTristan).toBeDefined();
      expect(calculateNetPower(liveLancelot)).toBe(lancelot.card.power + 1);
      expect(calculateNetPower(liveTristan)).toBe(tristanDeck.card.power + 1);
      expect(avatarHasKeyword(liveTristan, 'สามัคคี', chosen.state.turnNumber)).toBe(true);

      // Because Lancelot is an Avatar "อัศวินโต๊ะกลม", Tristan's destroy-field modal opened automatically!
      expect(chosen.state.pendingModalChoice?.kind).toBe('BT05_004_TRISTAN_DESTROY');

      // AI bot resolves Tristan modal cleanly
      const aiStep = runAiTurnStep(chosen.state, 'p1');
      expect(aiStep.kind).toBe('APPLIED');
      expect(aiStep.state.players.p2.avatarZone).toHaveLength(0);
      expect(countAllCards(aiStep.state)).toBe(totalBefore);

      // End Phase reverts the +1 EOT buff
      const ended = finishEndPhaseTurn({ ...aiStep.state, currentPhase: 'END' });
      const lancelotAfterEnd = ended.players.p1.avatarZone.find(c => c.instanceId === 'lancelot-1')!;
      expect(calculateNetPower(lancelotAfterEnd)).toBe(lancelot.card.power);
    });

    it('summoning Blue Knight draws 1 card (and misses shuffle cleanly when 0 Knights are in top 2)', () => {
      const lancelot = makeInstance('BT05-014', 'lancelot-2', 'p1');
      const gawainDeck = makeInstance('RM01-014', 'gawain-deck', 'p1'); // Blue Knight
      const filler1 = makeInstance('CC01-052', 'f1', 'p1');
      const filler2 = makeInstance('BT01-039', 'f2', 'p1');

      const state = makeState({ avatarZone: [lancelot], deck: [gawainDeck, filler1, filler2] });
      const jutiRes = executeCardAbility(state, 'p1', state.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(jutiRes.state.pendingDeckChoice?.selectableInstanceIds).toEqual(['gawain-deck']);

      const chosen = resolveDeckChoice(jutiRes.state, 'p1', ['gawain-deck'], jutiRes.state.pendingDeckChoice!.expectedRevision);
      expect(chosen.ok).toBe(true);
      if (chosen.ok) {
        expect(chosen.state.players.p1.avatarZone.some(c => c.instanceId === 'gawain-deck')).toBe(true);
        // Blue Knight summoned -> drew 1 card from deck!
        expect(chosen.state.players.p1.hand).toHaveLength(1);
        expect(chosen.state.players.p1.deck).toHaveLength(1);
      }

      // Miss case: 0 Knights in top 2 -> shuffles back cleanly without pending choice
      const missState = makeState({ avatarZone: [lancelot], deck: [filler1, filler2] });
      const missRes = executeCardAbility(missState, 'p1', missState.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(missRes.state.pendingDeckChoice).toBeUndefined();
      expect(missRes.state.players.p1.deck).toHaveLength(2);
    });
  });

  describe('4. RM01-006 / BT06-006 (อาเธอร์ ราชาแห่งอัศวินโต๊ะกลม)', () => {
    it('enforces unique control limit (max 1 Arthur on Avatar Zone)', () => {
      const arthur1 = makeInstance('RM01-006', 'arthur-1', 'p1', {}, 'SCR');
      const arthur2 = makeInstance('BT06-006', 'arthur-2', 'p1');
      expect(validateAvatarZone({ avatarZone: [arthur1] })).toBeNull();
      expect(validateAvatarZone({ avatarZone: [arthur1, arthur2] })).not.toBeNull();
    });

    it('sends 2 Modification "ดาบศักดิ์สิทธิ์" from Deck to Hell -> summons 1 Knight -> shuffles -> locks attack & abilities of same-named Avatars until EOT (and does NOT fire Tristan)', () => {
      const arthur = makeInstance('RM01-006', 'arthur-1', 'p1', {}, 'SCR');
      const existingTristan = makeInstance('BT05-004', 'tristan-field', 'p1');
      const sword1 = makeInstance('BT05-064', 'sword-1', 'p1');
      const sword2 = makeInstance('BT06-058', 'sword-2', 'p1');
      const tristanDeck = makeInstance('BT05-004', 'tristan-deck', 'p1');
      const filler = makeInstance('CC01-052', 'filler-1', 'p1');
      const oppAvatar = makeInstance('PRMO-085', 'opp-av-1', 'p2');

      const state = makeState(
        {
          avatarZone: [arthur, existingTristan],
          deck: [sword1, sword2, tristanDeck, filler]
        },
        { avatarZone: [oppAvatar] }
      );
      const totalBefore = countAllCards(state);

      // Step 1: Arthur Juti opens SEARCH for 2 Sacred Swords
      const jutiRes = executeCardAbility(state, 'p1', state.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(jutiRes.state.pendingDeckChoice?.kind).toBe('SEARCH');
      expect(jutiRes.state.pendingDeckChoice?.minSelect).toBe(2);
      expect(jutiRes.state.pendingDeckChoice?.maxSelect).toBe(2);
      expect(jutiRes.state.pendingDeckChoice?.destination).toBe('hell');

      // Zero-Leak: opponent cannot inspect p1's Deck candidates
      const redactedStep1 = redactLifeCardsForViewer(jutiRes.state, 'p2');
      expect(redactedStep1.pendingDeckChoice?.candidateInstanceIds ?? []).toEqual([]);
      expect(redactedStep1.pendingDeckChoice?.selectableInstanceIds).toBeUndefined();

      // Resolve Step 1 -> Step 2 SEARCH opens for 1 Knight
      const step1 = resolveDeckChoice(jutiRes.state, 'p1', ['sword-1', 'sword-2'], jutiRes.state.pendingDeckChoice!.expectedRevision);
      expect(step1.ok).toBe(true);
      if (!step1.ok) return;
      expect(step1.state.players.p1.hell.map(c => c.instanceId).sort()).toEqual(['sword-1', 'sword-2']);
      expect(step1.state.pendingDeckChoice?.destination).toBe('avatarZone');
      expect(step1.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['tristan-deck']);

      // Resolve Step 2 -> summons Tristan from Deck & locks ALL own Avatars named "ทริสทัน อัศวินโต๊ะกลมแห่งความแม่นยำ"
      const step2 = resolveDeckChoice(step1.state, 'p1', ['tristan-deck'], step1.state.pendingDeckChoice!.expectedRevision);
      expect(step2.ok).toBe(true);
      if (!step2.ok) return;

      // Tristan's on-summon destroy MUST NOT fire because Arthur locks abilities of that Avatar name until EOT!
      expect(step2.state.pendingModalChoice).toBeUndefined();
      expect(step2.state.players.p2.avatarZone).toHaveLength(1);
      expect(countAllCards(step2.state)).toBe(totalBefore);

      // Both the newly summoned Tristan AND the pre-existing same-named Tristan on board cannot attack or use abilities until EOT!
      const battleState: GameState = { ...step2.state, currentPhase: 'BATTLE', reactionWindow: undefined };
      const summonedTristan = battleState.players.p1.avatarZone.find(c => c.instanceId === 'tristan-deck')!;
      const oldTristan = battleState.players.p1.avatarZone.find(c => c.instanceId === 'tristan-field')!;
      expect(deriveLegalAvatarActions(battleState, 'p1', summonedTristan)).toEqual([]);
      expect(deriveLegalAvatarActions(battleState, 'p1', oldTristan)).toEqual([]);
      expect(declareAttack(battleState, 'tristan-deck', { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-av-1' })).toBeNull();
      expect(declareAttack(battleState, 'tristan-field', { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-av-1' })).toBeNull();
      // Arthur himself CAN still attack!
      const liveArthur = battleState.players.p1.avatarZone.find(c => c.instanceId === 'arthur-1')!;
      expect(deriveLegalAvatarActions(battleState, 'p1', liveArthur).some(a => a.kind === 'DECLARE_ATTACK')).toBe(true);

      // Next turn: lock expires cleanly!
      const nextTurn = finishEndPhaseTurn({ ...step2.state, currentPhase: 'END' });
      expect(nextTurn.players.p1.arthurLockedAvatarNamesUntilTurn).toBeUndefined();
    });

    it('performs atomic no-op (0 deck/hell mutation) when fewer than 2 Sacred Swords exist in Deck', () => {
      const arthur = makeInstance('RM01-006', 'arthur-atomic', 'p1');
      const onlyOneSword = makeInstance('BT05-064', 'sword-only', 'p1');
      const knightDeck = makeInstance('PRMO-085', 'knight-deck', 'p1');

      const state = makeState({ avatarZone: [arthur], deck: [onlyOneSword, knightDeck] });
      const res = executeCardAbility(state, 'p1', state.players.p1.avatarZone[0], 'SUMMON_JUTI');
      expect(res.state.pendingDeckChoice).toBeUndefined();
      expect(res.state.players.p1.deck).toHaveLength(2);
      expect(res.state.players.p1.hell).toHaveLength(0);
    });
  });

  describe('5. BT05-064 / RM01-051 (ดาบศักดิ์สิทธิ์ อาลอนไดร์ท)', () => {
    it('equips strictly to "อัศวินโต๊ะกลม" (handling printed "" quotes), grants +1 POWER, blocks opponent โล่มนุษย์ on attack, and supports Hell mill-1 equip', () => {
      const arondight = makeInstance('BT05-064', 'arondight-1', 'p1');
      const knight = makeInstance('PRMO-085', 'knight-1', 'p1');
      const nonKnight = makeInstance('KD01-014', 'non-knight', 'p1');
      const oppTarget = makeInstance('BT05-004', 'opp-target', 'p2');
      const oppShield = makeInstance('RM01-014', 'opp-shield', 'p2'); // กาเวน has โล่มนุษย์

      expect(checkModificationEquip(arondight.card, knight.card, knight, 'p1').legal).toBe(true);
      expect(checkModificationEquip(arondight.card, nonKnight.card, nonKnight, 'p1').legal).toBe(false);

      // Hell mill-1 equip legality & execution
      const deckCard = makeInstance('CC01-052', 'deck-mill-1', 'p1');
      let state = makeState(
        { avatarZone: [knight], hell: [arondight], deck: [deckCard] },
        { avatarZone: [oppTarget, oppShield] }
      );
      const hellAbilities = deriveLegalActivatedAbilities(state, 'p1', state.players.p1.hell[0], 'hell');
      expect(hellAbilities.some(a => a.canActivate)).toBe(true);

      const equipped = activateRegisteredCardTextAbility(state, 'arondight-1', hellAbilities[0].abilityIndex, {
        actorId: 'p1',
        targetInstanceIds: ['knight-1']
      });
      expect(equipped.ok).toBe(true);
      state = equipped.state;
      expect(state.players.p1.deck).toHaveLength(0);
      expect(state.players.p1.hell.some(c => c.instanceId === 'deck-mill-1')).toBe(true);
      expect(state.players.p1.usedMagicTypesThisTurn.has('Modification')).toBe(true);

      // +1 POWER without double-counting
      state = recomputeContinuousAuras(recomputeContinuousEffects(state));
      const equippedKnight = state.players.p1.avatarZone[0];
      expect(equippedKnight.attachedInstances.some(c => c.instanceId === 'arondight-1')).toBe(true);
      expect(calculateNetPower(equippedKnight)).toBe(knight.card.power + 1);

      // Blocks opponent โล่มนุษย์ across every shield entry point
      expect(attackerBlocksHumanShield(equippedKnight, state.turnNumber)).toBe(true);
      const battleState: GameState = { ...state, currentPhase: 'BATTLE', reactionWindow: undefined };
      const atkTarget = { type: 'AVATAR' as const, playerId: 'p2', instanceId: 'opp-target' };
      const atkState = declareAttack(battleState, 'knight-1', atkTarget);
      expect(atkState).not.toBeNull();
      if (atkState) {
        expect(describeShieldRedirect(atkState, 'knight-1', atkTarget)).toBeNull();
        expect(applyHumanShieldRedirect(atkState, atkTarget).redirected).toBe(false);
        expect(activateHumanShieldInStep3(atkState, 'p2', 'opp-shield').ok).toBe(false);
      }

      // Negative: blocked when Modification already used OR deck empty
      const arondight2 = makeInstance('BT05-064', 'arondight-2', 'p1');
      const blockedByMod = makeState({
        avatarZone: [knight],
        hell: [arondight2],
        deck: [deckCard],
        usedMagicTypesThisTurn: new Set(['Modification'])
      });
      expect(deriveLegalActivatedAbilities(blockedByMod, 'p1', arondight2, 'hell')[0].canActivate).toBe(false);

      const blockedByEmptyDeck = makeState({
        avatarZone: [knight],
        hell: [arondight2],
        deck: []
      });
      expect(deriveLegalActivatedAbilities(blockedByEmptyDeck, 'p1', arondight2, 'hell')[0].canActivate).toBe(false);
    });
  });

  describe('6. BT06-058 / RM01-055 (ดาบศักดิ์สิทธิ์ แกลลาติน)', () => {
    it('prevents destruction by Magic Card ONLY while host is awake (destroyed when rested) and supports Hell mill-1 equip', () => {
      const galatine = makeInstance('BT06-058', 'galatine-1', 'p1');
      const knightAwake = makeInstance('PRMO-085', 'knight-awake', 'p1', {
        isRested: false,
        attachedInstances: [galatine]
      });

      // Awake host -> Magic destruction is PREVENTED
      const stateAwake = makeState({ avatarZone: [knightAwake] });
      const magicDestroyAwake = resolveEffectPlan(stateAwake, {
        actorId: 'p2',
        sourceCardType: 'Magic',
        effects: [{ kind: 'destroy_avatar', targetId: 'knight-awake' }]
      });
      expect(magicDestroyAwake.ok).toBe(true);
      expect(magicDestroyAwake.state.players.p1.avatarZone.some(c => c.instanceId === 'knight-awake')).toBe(true);

      // Rested host -> Magic destruction SUCCEEDS
      const knightRested = makeInstance('PRMO-085', 'knight-rested', 'p1', {
        isRested: true,
        attachedInstances: [makeInstance('BT06-058', 'galatine-2', 'p1')]
      });
      const stateRested = makeState({ avatarZone: [knightRested] });
      const magicDestroyRested = resolveEffectPlan(stateRested, {
        actorId: 'p2',
        sourceCardType: 'Magic',
        effects: [{ kind: 'destroy_avatar', targetId: 'knight-rested' }]
      });
      expect(magicDestroyRested.ok).toBe(true);
      expect(magicDestroyRested.state.players.p1.avatarZone).toHaveLength(0);
      expect(magicDestroyRested.state.players.p1.hell.some(c => c.instanceId === 'knight-rested')).toBe(true);

      // Hell mill-1 equip works cleanly
      const galatineHell = makeInstance('BT06-058', 'galatine-hell', 'p1');
      const bareKnight = makeInstance('PRMO-085', 'bare-knight', 'p1');
      const deckCard = makeInstance('CC01-052', 'deck-1', 'p1');
      const hellState = makeState({ avatarZone: [bareKnight], hell: [galatineHell], deck: [deckCard] });
      const abilities = deriveLegalActivatedAbilities(hellState, 'p1', galatineHell, 'hell');
      expect(abilities[0]?.canActivate).toBe(true);
      const res = activateRegisteredCardTextAbility(hellState, 'galatine-hell', abilities[0].abilityIndex, {
        actorId: 'p1',
        targetInstanceIds: ['bare-knight']
      });
      expect(res.ok).toBe(true);
      expect(res.state.players.p1.avatarZone[0].attachedInstances.some(c => c.instanceId === 'galatine-hell')).toBe(true);
      expect(res.state.players.p1.deck).toHaveLength(0);
      expect(res.state.players.p1.usedMagicTypesThisTurn.has('Modification')).toBe(true);
    });
  });

  describe('7. BT08-059 / RM01-057 (ดาบศักดิ์สิทธิ์ คาเรนต์)', () => {
    it('grants เตะไข่ ONLY to "มอเดรด" (NOT other Knights), destroys 1 opponent field Magic Card on battle kill, and supports Hell mill-1 equip', () => {
      const clarent1 = makeInstance('BT08-059', 'clarent-1', 'p1');
      const clarent2 = makeInstance('BT08-059', 'clarent-2', 'p1');
      const mordred = makeInstance('BT08-017', 'mordred-1', 'p1', { attachedInstances: [clarent1] }); // มอเดรด อัศวินโต๊ะกลมแห่งการทรยศ
      const bedivere = makeInstance('PRMO-085', 'bedi-1', 'p1', { attachedInstances: [clarent2] });

      const kwState = makeState({ avatarZone: [mordred, bedivere] });
      const liveMordred = kwState.players.p1.avatarZone.find(c => c.instanceId === 'mordred-1')!;
      const liveBedi = kwState.players.p1.avatarZone.find(c => c.instanceId === 'bedi-1')!;
      expect(avatarHasKeyword(liveMordred, 'เตะไข่', kwState.turnNumber)).toBe(true);
      expect(avatarHasKeyword(liveBedi, 'เตะไข่', kwState.turnNumber)).toBe(false);

      // Battle kill triggers BT08_059_CLARENT_DESTROY_MAGIC targeting opponent field Magic Cards (Magic Zone / attached Mod / opponent Land)
      const weakOpp = makeInstance('BT05-004', 'weak-opp', 'p2'); // POWER 1 vs Mordred POWER 3
      const oppMagicZoneCard = makeInstance('CC01-052', 'opp-mz-magic', 'p2');
      const oppLand = makeInstance('SD01-020', 'opp-land', 'p2'); // Real Land Magic (เขาไกรลาส)
      let battleState = makeState(
        { avatarZone: [mordred] },
        { avatarZone: [weakOpp], magicZone: [oppMagicZoneCard] },
        { currentPhase: 'BATTLE', landMagicZone: oppLand }
      );
      const atkState = declareAttack(battleState, 'mordred-1', { type: 'AVATAR', playerId: 'p2', instanceId: 'weak-opp' });
      expect(atkState).not.toBeNull();
      if (!atkState) return;
      const battleRes = resolveDeclaredBattle(atkState);
      expect(battleRes.ok).toBe(true);
      expect(battleRes.state.pendingModalChoice?.kind).toBe('BT08_059_CLARENT_DESTROY_MAGIC');
      expect(battleRes.state.pendingModalChoice?.options.length).toBe(2); // opp-mz-magic + opp-land

      // AI bot picks & destroys opponent field Magic Card
      const aiStep = runAiTurnStep(battleRes.state, 'p1');
      expect(aiStep.kind).toBe('APPLIED');
      expect(aiStep.state.players.p2.hell.some(c => c.instanceId === 'opp-mz-magic' || c.instanceId === 'opp-land')).toBe(true);
    });
  });

  describe('8. BT08-060 / BT08-060-SCR (ดาบศักดิ์สิทธิ์ เอกซ์คาลิเบอร์, Only #1)', () => {
    it('equips ONLY to exact อาเธอร์ ราชาแห่งอัศวินโต๊ะกลม, grants +2 POWER, replaces ANY exit (destroy/bounce/banish/magicZone), and equips from Hell without milling', () => {
      const excalibur = makeInstance('BT08-060', 'excal-1', 'p1', {}, 'SCR');
      const arthur = makeInstance('RM01-006', 'arthur-1', 'p1', {}, 'SCR');
      const bedivere = makeInstance('PRMO-085', 'bedi-1', 'p1');

      expect(checkModificationEquip(excalibur.card, arthur.card, arthur, 'p1').legal).toBe(true);
      expect(checkModificationEquip(excalibur.card, bedivere.card, bedivere, 'p1').legal).toBe(false);

      // Hell equip WITHOUT needing any cards in Deck (millCount = 0)
      let state = makeState({ avatarZone: [arthur], hell: [excalibur], deck: [] });
      const abilities = deriveLegalActivatedAbilities(state, 'p1', excalibur, 'hell');
      expect(abilities[0]?.canActivate).toBe(true);
      const eqRes = activateRegisteredCardTextAbility(state, 'excal-1', abilities[0].abilityIndex, {
        actorId: 'p1',
        targetInstanceIds: ['arthur-1']
      });
      expect(eqRes.ok).toBe(true);
      state = recomputeContinuousAuras(recomputeContinuousEffects(eqRes.state));
      expect(state.players.p1.usedMagicTypesThisTurn.has('Modification')).toBe(true);
      expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(arthur.card.power + 2);

      // Exit replacement test across all 4 exit destinations: hell (destroy), hand (bounce), darkDimension (banish), magicZone (relocate)
      for (const dest of ['hell', 'hand', 'darkDimension', 'magicZone'] as const) {
        const moved = moveCardBetweenZones(state, {
          instanceId: 'arthur-1',
          actorId: 'p2',
          destination: dest,
          destinationPlayerId: 'p1',
          effectMove: true,
          cause: 'EFFECT'
        });
        expect(moved.ok, `destination=${dest}`).toBe(true);
        expect(moved.state.pendingDestructionReplacement?.targetCardId).toBe('arthur-1');
        expect(moved.state.pendingDestructionReplacement?.destination).toBe(dest);
        expect(moved.state.pendingDestructionReplacement?.candidates[0].substituteInstanceId).toBe('excal-1');

        // Accept replacement -> Excalibur destroyed to Hell, Arthur stays on Avatar Zone!
        const accepted = resolveDestructionReplacement(
          moved.state,
          'p1',
          { choice: 'SUBSTITUTE', substituteInstanceId: 'excal-1' },
          moved.state.pendingDestructionReplacement!.expectedRevision
        );
        expect(accepted.ok).toBe(true);
        if (accepted.ok) {
          expect(accepted.state.players.p1.avatarZone.some(c => c.instanceId === 'arthur-1')).toBe(true);
          expect(accepted.state.players.p1.avatarZone[0].attachedInstances).toHaveLength(0);
          expect(accepted.state.players.p1.hell.some(c => c.instanceId === 'excal-1')).toBe(true);
          expect(calculateNetPower(accepted.state.players.p1.avatarZone[0])).toBe(arthur.card.power);
        }

        // Decline replacement -> Arthur actually leaves to `dest`!
        const declined = resolveDestructionReplacement(
          moved.state,
          'p1',
          { choice: 'DECLINE' },
          moved.state.pendingDestructionReplacement!.expectedRevision
        );
        expect(declined.ok).toBe(true);
        if (declined.ok) {
          expect(declined.state.players.p1.avatarZone).toHaveLength(0);
          expect(declined.state.players.p1[dest].some(c => c.instanceId === 'arthur-1')).toBe(true);
        }
      }
    });
  });

  describe('9. BT10-057 / PRMO-156 (1 - 2 - 2)', () => {
    it('is playable ONLY as 1st action of Main Phase, draws 3, locks Deck->Hand for Avatar/Magic/Construct (while still allowing LIFE Card draws), skips next Draw Phase, and expires after next own turn', () => {
      const oneTwoTwo = makeInstance('BT10-057', 'ott-1', 'p1');
      const otherKnight = makeInstance('PRMO-085', 'knight-hand', 'p1');
      const deckCards = [
        makeInstance('CC01-052', 'd1', 'p1'),
        makeInstance('BT01-039', 'd2', 'p1'),
        makeInstance('PRMO-035', 'd3', 'p1'),
        makeInstance('PRMO-100', 'd4', 'p1'),
        makeInstance('PRMO-101', 'd5', 'p1'),
        makeInstance('KD01-014', 'd6', 'p1'),
        makeInstance('BT05-004', 'd7', 'p1')
      ];
      const p2Deck = [
        makeInstance('CC01-052', 'p2-d1', 'p2'),
        makeInstance('BT01-039', 'p2-d2', 'p2'),
        makeInstance('PRMO-035', 'p2-d3', 'p2')
      ];

      // Negative test: if p1 already took a Main Phase action (summoned an Avatar), 1 - 2 - 2 MUST be rejected!
      const preActionState = makeState({
        hand: [oneTwoTwo, otherKnight],
        deck: deckCards
      });
      const summonFirst = moveCardBetweenZones(preActionState, {
        instanceId: 'knight-hand',
        actorId: 'p1',
        destination: 'avatarZone',
        destinationPlayerId: 'p1'
      });
      expect(summonFirst.ok).toBe(true);
      expect(summonFirst.state.players.p1.mainPhaseActionTakenOnTurn).toBe(3);
      expect(validateMagicPlay(summonFirst.state, 'p1', 'Normal', false, oneTwoTwo)).toContain('ใบแรกสุดของ Main Phase');
      expect(deriveLegalHandActions(summonFirst.state, 'p1', oneTwoTwo)).toEqual([]);
      expect(describeBlockedHandReason(summonFirst.state, 'p1', oneTwoTwo)).toContain('ใบแรกสุดของ Main Phase');

      // Positive test: played as FIRST action of Main Phase -> legal & draws 3!
      let state = makeState({ hand: [oneTwoTwo], deck: deckCards }, { deck: p2Deck });
      expect(validateMagicPlay(state, 'p1', 'Normal', false, oneTwoTwo)).toBeNull();
      const castRes = executeCardAbility(state, 'p1', oneTwoTwo, 'MAGIC_CAST');
      state = castRes.state;
      expect(state.players.p1.hand).toHaveLength(4); // 1 (ott-1 in hand in unit call) + 3 drawn
      expect(state.players.p1.deck).toHaveLength(4);
      expect(state.players.p1.skipNextDrawPhase).toBe(true);
      expect(state.players.p1.noDeckToHandLockOwnTurnsRemaining).toBe(2);

      // Lock test (current turn): Magic / Avatar / Construct Deck->Hand draws are BLOCKED!
      const handCountLocked = state.players.p1.hand.length;
      const blockedMagicDraw = resolveEffectPlan(state, {
        actorId: 'p1',
        sourceCardType: 'Magic',
        effects: [{ kind: 'draw', playerId: 'p1', count: 1 }]
      });
      expect(blockedMagicDraw.state.players.p1.hand).toHaveLength(handCountLocked);

      const blockedAvatarSearch = resolveEffectPlan(state, {
        actorId: 'p1',
        sourceCardType: 'Avatar',
        effects: [{ kind: 'search_deck', playerId: 'p1', count: 1, instanceIds: ['d4'] }]
      });
      expect(blockedAvatarSearch.ok).toBe(false);

      // LIFE Card draw STILL WORKS while locked!
      const lifeDraw = resolveEffectPlan(state, {
        actorId: 'p1',
        sourceCardType: 'Life',
        effects: [{ kind: 'draw', playerId: 'p1', count: 1 }]
      });
      expect(lifeDraw.ok).toBe(true);
      expect(lifeDraw.state.players.p1.hand).toHaveLength(handCountLocked + 1);

      // Turn lifecycle:
      // 1) End of p1's turn (Turn 3) -> lock remaining 2 -> 1, now p2's turn (Turn 4)
      state = finishEndPhaseTurn({ ...state, currentPhase: 'END' });
      expect(state.players.p1.noDeckToHandLockOwnTurnsRemaining).toBe(1);
      expect(state.players.p1.skipNextDrawPhase).toBe(true);

      // 2) p2 draws & finishes Turn 4 -> now p1's next turn (Turn 5) DRAW phase
      const p2AfterDraw = executeDrawPhase(state);
      state = finishEndPhaseTurn({ ...p2AfterDraw, currentPhase: 'END' });
      expect(state.playerOrder[state.currentTurnPlayerIndex]).toBe('p1');
      expect(state.currentPhase).toBe('DRAW');

      // 3) p1's next Draw Phase is SKIPPED (0 cards drawn!) and lock STILL active during Turn 5
      const handBeforeSkip = state.players.p1.hand.length;
      const deckBeforeSkip = state.players.p1.deck.length;
      const p1SkippedDraw = executeDrawPhase(state);
      expect(p1SkippedDraw.currentPhase).toBe('MAIN');
      expect(p1SkippedDraw.players.p1.hand).toHaveLength(handBeforeSkip);
      expect(p1SkippedDraw.players.p1.deck).toHaveLength(deckBeforeSkip);
      expect(p1SkippedDraw.players.p1.skipNextDrawPhase).toBe(false);
      expect(p1SkippedDraw.players.p1.noDeckToHandLockOwnTurnsRemaining).toBe(1);

      // During Turn 5, Construct draw is STILL blocked!
      const blockedConstructDraw = resolveEffectPlan(p1SkippedDraw, {
        actorId: 'p1',
        sourceCardType: 'Construct',
        effects: [{ kind: 'draw', playerId: 'p1', count: 1 }]
      });
      expect(blockedConstructDraw.state.players.p1.hand).toHaveLength(handBeforeSkip);

      // 4) End of p1's next turn (Turn 5) -> lock expires completely!
      const afterNextOwnTurn = finishEndPhaseTurn({ ...p1SkippedDraw, currentPhase: 'END' });
      expect(afterNextOwnTurn.players.p1.noDeckToHandLockOwnTurnsRemaining).toBeUndefined();

      // Now normal Magic draw works again!
      const unlockedDraw = resolveEffectPlan(afterNextOwnTurn, {
        actorId: 'p1',
        sourceCardType: 'Magic',
        effects: [{ kind: 'draw', playerId: 'p1', count: 1 }]
      });
      expect(unlockedDraw.ok).toBe(true);
      expect(unlockedDraw.state.players.p1.hand).toHaveLength(handBeforeSkip + 1);
    });
  });
});
