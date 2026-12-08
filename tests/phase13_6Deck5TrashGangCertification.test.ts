import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import { declareAttack, payCombatKeyword } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { validateDeck } from '../src/engine/deckValidator';
import { getEffectiveCost, validateGameState, validateMagicPlay } from '../src/engine/gameRules';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { redactLifeCardsForViewer, restoreHiddenZonesFromCanonical } from '../src/engine/multiplayer';
import { getReactionEligibility, openReactionWindow, passReactionPriority } from '../src/engine/reactionEngine';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';
import { executeDrawPhase, finishEndPhaseTurn } from '../src/engine/turnEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { AI_EFFECT_AST_SCHEMA_VERSION } from '../src/engine/ai/effectAst';
import { EFFECT_COMPILER_PROMPT_VERSION } from '../src/engine/ai/effectCompilerCore';
import { listAutoVerifiedPrintIds, VERIFIED_AI_CARD_REGISTRY } from '../src/engine/ai/executionMode';
import {
  listVerifiedStaticAstPrintIds,
  resolveCardUiExecutionStatus,
  VERIFIED_STATIC_AST_REGISTRY
} from '../src/engine/ai/verifiedStaticAsts';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string): Card {
  const card = REAL_CARD_DB.find(item => item.printId === printId);
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId}`);
  return structuredClone(card);
}

function makeInstance(
  card: Card,
  instanceId: string,
  ownerId = 'p1',
  controllerId = ownerId,
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card: structuredClone(card),
    ownerId,
    controllerId,
    originalOwnerId: ownerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeBlankPlayer(id: string, name: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    isAi: false,
    hand: [],
    deck: [],
    lifeDeck: [],
    hell: [],
    darkDimension: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    usedMagicTypesThisTurn: new Set(),
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    summonCountThisTurn: 0,
    ...overrides
  };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'test-phase13-6',
    mode: 'DUEL',
    turnNumber: 2,
    roundNumber: 1,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: {
      p1: makeBlankPlayer('p1', 'Player 1'),
      p2: makeBlankPlayer('p2', 'Player 2')
    },
    eventLog: [],
    gameEvents: [],
    stateRevision: 1,
    processedCommandIds: [],
    triggerUsage: [],
    ...overrides
  };
}

function drainReactionWindow(state: GameState): GameState {
  let cur = state;
  for (let i = 0; i < 8 && cur.reactionWindow; i += 1) {
    const res = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
    expect(res.ok).toBe(true);
    if (!res.ok) break;
    cur = res.state;
  }
  return cur;
}

const TRASH_GANG_MAIN_LIST: Array<[string, number]> = [
  ['BT01-027', 2],
  ['BT01-036', 1],
  ['BT01-038', 2],
  ['BT01-039', 1],
  ['BT01-040', 2],
  ['BT01-041', 2],
  ['BT01-048', 1],
  ['BT02-006', 2],
  ['BT02-046', 1],
  ['BT03-057', 1],
  ['BT04-044', 1],
  ['BT04-046', 2],
  ['BT05-058', 3],
  ['BT06-018', 2],
  ['BT09-003', 1],
  ['BT10-003', 4],
  ['BT10-013', 4],
  ['BT10-032', 4],
  ['BT10-047', 4],
  ['BT10-074', 4],
  ['CC01-037', 1],
  ['CC01-052', 1],
  ['KD01-014', 1],
  ['KD01-018', 1],
  ['SD04-015', 2]
];

const TRASH_GANG_LIFE_LIST: Array<[string, number]> = [
  ['BT05-071', 1],
  ['BT05-073', 1],
  ['BT05-075', 1],
  ['KD01-021', 1],
  ['KD03-023', 1]
];

describe('Phase 13.6 — Real Deck Certification #5 ("แก๊งขยะฟูล" — 55 Cards / 30 Unique Print IDs)', () => {
  it('certifies all 30 unique printIds (50 Main + 5 LIFE) with 0 MANUAL cards, valid decklist, and strict safety guardrails', () => {
    const mainCards: Card[] = [];
    for (const [printId, qty] of TRASH_GANG_MAIN_LIST) {
      const card = getRealCard(printId);
      for (let i = 0; i < qty; i += 1) mainCards.push(card);
    }
    const lifeCards: Card[] = [];
    for (const [printId, qty] of TRASH_GANG_LIFE_LIST) {
      const card = getRealCard(printId);
      for (let i = 0; i < qty; i += 1) lifeCards.push(card);
    }

    expect(mainCards).toHaveLength(50);
    expect(lifeCards).toHaveLength(5);
    const deckCheck = validateDeck(mainCards, lifeCards);
    expect(deckCheck.isValid).toBe(true);

    const uniqueIds = [
      ...TRASH_GANG_MAIN_LIST.map(([id]) => id),
      ...TRASH_GANG_LIFE_LIST.map(([id]) => id)
    ];
    expect(new Set(uniqueIds).size).toBe(30);

    const manualIds: string[] = [];
    const tierCounts = { ENGINE_VERIFIED: 0, AUTO_VERIFIED: 0 };
    for (const printId of uniqueIds) {
      const card = getRealCard(printId);
      const status = resolveCardUiExecutionStatus(card);
      if (status.tier === 'ENGINE_VERIFIED') tierCounts.ENGINE_VERIFIED += 1;
      else if (status.tier === 'AUTO_VERIFIED') tierCounts.AUTO_VERIFIED += 1;
      else manualIds.push(`${printId}:${status.tier}`);
    }

    expect(manualIds).toEqual([]);
    expect(tierCounts.ENGINE_VERIFIED).toBe(27);
    expect(tierCounts.AUTO_VERIFIED).toBe(3);

    // Every one of the 6 newly upgraded cards must be Tier 1 VERIFIED_WORKING (0ms deterministic)
    for (const upgradedId of ['BT02-006', 'BT03-057', 'BT10-003', 'BT10-013', 'BT10-032', 'BT10-047']) {
      expect(classifyCard(getRealCard(upgradedId)).status).toBe('VERIFIED_WORKING');
      expect(resolveCardUiExecutionStatus(getRealCard(upgradedId)).tier).toBe('ENGINE_VERIFIED');
    }

    // Strict safety guardrails: 81/81 static parity, prompt v9, AST schema v1
    expect(EFFECT_COMPILER_PROMPT_VERSION).toBe('9');
    expect(AI_EFFECT_AST_SCHEMA_VERSION).toBe('1');
    const aiIds = listAutoVerifiedPrintIds();
    const staticIds = listVerifiedStaticAstPrintIds();
    expect(aiIds.length).toBe(81);
    expect(staticIds.length).toBe(81);
    expect(Object.keys(VERIFIED_AI_CARD_REGISTRY).sort()).toEqual(
      Object.keys(VERIFIED_STATIC_AST_REGISTRY).sort()
    );
  });

  it('BT02-006 (คนรวย): negates opponent Magic/Ability by giving 1 hand card, enforces OPT & locks React Magic (even BT05-058) until next turn', () => {
    const richMan = makeInstance(getRealCard('BT02-006'), 'p1-rich', 'p1');
    const giftCard = makeInstance(getRealCard('BT01-027'), 'p1-gift', 'p1');
    const reactCard = makeInstance(getRealCard('BT05-058'), 'p1-bt05-058', 'p1');
    const oppMagic = makeInstance(getRealCard('BT01-038'), 'p2-magic', 'p2');
    const oppAvatar = makeInstance(getRealCard('BT01-027'), 'p2-av', 'p2');
    const p1Deck = [makeInstance(getRealCard('BT01-027'), 'p1-d1', 'p1')];
    const p2Deck = [makeInstance(getRealCard('BT01-027'), 'p2-d1', 'p2')];

    let state = makeState({
      currentTurnPlayerIndex: 1, // opponent's turn
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          avatarZone: [richMan],
          hand: [giftCard, reactCard],
          deck: p1Deck
        }),
        p2: makeBlankPlayer('p2', 'Player 2', {
          avatarZone: [oppAvatar],
          magicZone: [oppMagic],
          deck: p2Deck
        })
      }
    });

    // Outside a reaction window, BT02-006 cannot activate
    const idleAbilities = deriveLegalActivatedAbilities(state, 'p1', richMan, 'avatarZone');
    expect(idleAbilities.some(a => a.canActivate)).toBe(false);

    // Open a MAGIC_PLAYED reaction window for p2's Magic
    state = openReactionWindow(
      state,
      { type: 'MAGIC_PLAYED', actorId: 'p2', sourceCardName: oppMagic.card.name, sourceInstanceId: oppMagic.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'p2', sourceCard: oppMagic }
    );
    expect(state.reactionWindow).toBeDefined();
    expect(state.reactionWindow?.priorityPlayerId).toBe('p1');

    // Negative check: with 0 cards in hand, BT02-006 is blocked
    const emptyHandState: GameState = {
      ...state,
      players: { ...state.players, p1: { ...state.players.p1, hand: [] } }
    };
    const blockedEmpty = deriveLegalActivatedAbilities(emptyHandState, 'p1', richMan, 'avatarZone');
    expect(blockedEmpty[0]?.canActivate).toBe(false);

    // Legal check with hand card available
    const legalNow = deriveLegalActivatedAbilities(state, 'p1', richMan, 'avatarZone');
    expect(legalNow[0]?.canActivate).toBe(true);
    expect(legalNow[0]?.costSpec?.kind).toBe('discard_from_hand');

    // Activate BT02-006, giving giftCard to opponent
    const res = activateRegisteredCardTextAbility(state, richMan.instanceId, legalNow[0].abilityIndex, {
      actorId: 'p1',
      costInstanceIds: [giftCard.instanceId]
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const afterNegate = res.state;
    expect(validateGameState(afterNegate)).toBeNull();
    expect(afterNegate.reactionWindow).toBeUndefined();
    // Gift card moved to opponent's hand with originalOwnerId preserved!
    expect(afterNegate.players.p1.hand.some(c => c.instanceId === giftCard.instanceId)).toBe(false);
    const received = afterNegate.players.p2.hand.find(c => c.instanceId === giftCard.instanceId);
    expect(received).toBeDefined();
    expect(received?.controllerId).toBe('p2');
    expect(received?.originalOwnerId).toBe('p1');
    // Cancelled opponent Magic moved to opponent's Hell
    expect(afterNegate.players.p2.magicZone.some(c => c.instanceId === oppMagic.instanceId)).toBe(false);
    expect(afterNegate.players.p2.hell.some(c => c.instanceId === oppMagic.instanceId)).toBe(true);
    // React Magic lock is active for p1 this turn
    expect(afterNegate.players.p1.reactMagicLockedTurn).toBe(afterNegate.turnNumber);

    // Even BT05-058 (quota-exempt React Magic) is blocked by BT02-006's lock!
    const validPlayError = validateMagicPlay(afterNegate, 'p1', reactCard);
    expect(validPlayError).not.toBeNull();

    // Open a second reaction window in the SAME turn:
    // (a) BT02-006 is OPT-blocked, (b) BT05-058 is blocked by reactMagicLockedTurn
    const oppAbilityWindow = openReactionWindow(
      afterNegate,
      { type: 'ABILITY_USED', actorId: 'p2', sourceCardName: oppAvatar.card.name, sourceInstanceId: oppAvatar.instanceId },
      { type: 'RESOLVE_ABILITY', actorId: 'p2', sourceCard: oppAvatar, abilityTrigger: 'CARD_TEXT_ACTIVATE', abilityIndex: 0 }
    );
    expect(getReactionEligibility(oppAbilityWindow, 'p1', reactCard).eligible).toBe(false);
    const secondOptCheck = deriveLegalActivatedAbilities(oppAbilityWindow, 'p1', richMan, 'avatarZone');
    expect(secondOptCheck[0]?.canActivate).toBe(false);

    // Multiplayer Zero-Leak + restoreHiddenZonesFromCanonical preserves transferred card identity
    const p1View = redactLifeCardsForViewer(afterNegate, 'p1');
    const p2HandInP1View = p1View.players.p2.hand.find(c => c.instanceId === giftCard.instanceId);
    expect(p2HandInP1View?.card.printId).toBe('hidden-private-card');
    const restoredOnHost = restoreHiddenZonesFromCanonical(afterNegate, state, 'p1');
    const restoredGift = restoredOnHost.players.p2.hand.find(c => c.instanceId === giftCard.instanceId);
    expect(restoredGift?.card.printId).toBe('BT01-027');
    expect(restoredGift?.controllerId).toBe('p2');

    // Lock clears cleanly on the next turn's Draw Phase
    const nextTurnState = executeDrawPhase({
      ...afterNegate,
      currentTurnPlayerIndex: 0,
      turnNumber: afterNegate.turnNumber + 1,
      currentPhase: 'DRAW'
    });
    expect(nextTurnState.players.p1.reactMagicLockedTurn).toBeUndefined();
  });

  it('BT03-057 (อาณาจักรของแพง): checks opponent Avatar Zone total Cost <= 4, searches double-space Nikolai, shuffles deterministically, repeatable', () => {
    const land = makeInstance(getRealCard('BT03-057'), 'land-bt03-057', 'p1');
    const nikolai = makeInstance(getRealCard('BT03-028'), 'p1-nikolai', 'p1');
    const filler1 = makeInstance(getRealCard('BT01-027'), 'p1-d1', 'p1');
    const filler2 = makeInstance(getRealCard('BT01-038'), 'p1-d2', 'p1');
    const discard1 = makeInstance(getRealCard('BT01-027'), 'p1-h1', 'p1');
    const discard2 = makeInstance(getRealCard('BT01-027'), 'p1-h2', 'p1');
    // BT01-027 has Cost 2, BT10-003 has Cost 4 -> 2 + 4 = 6 (blocked), 2 + 2 = 4 (legal)
    const oppCost2A = makeInstance(getRealCard('BT01-027'), 'p2-c2a', 'p2');
    const oppCost2B = makeInstance(getRealCard('BT01-027'), 'p2-c2b', 'p2');
    const oppCost4 = makeInstance(getRealCard('BT10-003'), 'p2-c4', 'p2');

    // Negative: opponent total Cost = 2 + 4 = 6 -> blocked
    const highCostState = makeState({
      landMagicZone: land,
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          hand: [discard1, discard2],
          deck: [filler1, nikolai, filler2]
        }),
        p2: makeBlankPlayer('p2', 'Player 2', {
          avatarZone: [oppCost2A, oppCost4]
        })
      }
    });
    const blockedAbilities = deriveLegalActivatedAbilities(highCostState, 'p1', land, 'landMagicZone');
    expect(blockedAbilities[0]?.canActivate).toBe(false);

    // Legal: opponent total Cost = 2 + 2 = 4
    const legalState: GameState = {
      ...highCostState,
      players: {
        ...highCostState.players,
        p2: { ...highCostState.players.p2, avatarZone: [oppCost2A, oppCost2B] }
      }
    };
    const legalAbilities = deriveLegalActivatedAbilities(legalState, 'p1', land, 'landMagicZone');
    expect(legalAbilities[0]?.canActivate).toBe(true);

    const firstUse = activateRegisteredCardTextAbility(legalState, land.instanceId, legalAbilities[0].abilityIndex, {
      actorId: 'p1',
      costInstanceIds: [discard1.instanceId]
    });
    expect(firstUse.ok).toBe(true);
    if (!firstUse.ok) return;
    expect(validateGameState(firstUse.state)).toBeNull();
    expect(firstUse.state.players.p1.hell.some(c => c.instanceId === discard1.instanceId)).toBe(true);
    expect(firstUse.state.players.p1.hand.some(c => c.instanceId === nikolai.instanceId)).toBe(true);
    expect(firstUse.state.players.p1.deck.some(c => c.instanceId === nikolai.instanceId)).toBe(false);

    // Repeatable (not OPT): second activation in same turn succeeds even on fail-to-find (still discards & shuffles)
    const repeatAbilities = deriveLegalActivatedAbilities(firstUse.state, 'p1', land, 'landMagicZone');
    expect(repeatAbilities[0]?.canActivate).toBe(true);
    const secondUse = activateRegisteredCardTextAbility(firstUse.state, land.instanceId, repeatAbilities[0].abilityIndex, {
      actorId: 'p1',
      costInstanceIds: [discard2.instanceId]
    });
    expect(secondUse.ok).toBe(true);
    if (!secondUse.ok) return;
    expect(validateGameState(secondUse.state)).toBeNull();
    expect(secondUse.state.players.p1.hell.some(c => c.instanceId === discard2.instanceId)).toBe(true);
    expect(secondUse.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
  });

  it('BT10-003 (พี่บูม แก๊งขยะ): OPT modal search (Option 1 Seed / Option 2 Breakgate), Zero-Leak, AI non-stall, and permanent +1 POWER Unite buff from Seed only', () => {
    const boom = makeInstance(getRealCard('BT10-003'), 'p1-boom', 'p1');
    const seedOnBoard = makeInstance(getRealCard('BT10-032'), 'p1-seed-board', 'p1');
    const nonTrashAlly = makeInstance(getRealCard('BT01-027'), 'p1-other-ally', 'p1');
    const seedInDeck = makeInstance(getRealCard('BT10-032'), 'p1-seed-deck', 'p1');
    const breakgateInDeck = makeInstance(getRealCard('BT10-047'), 'p1-bg-deck', 'p1');
    const handCost = makeInstance(getRealCard('BT01-027'), 'p1-h1', 'p1');
    const oppAvatar = makeInstance(getRealCard('BT01-027'), 'p2-av', 'p2');

    const baseState = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          avatarZone: [boom, seedOnBoard, nonTrashAlly],
          hand: [handCost],
          deck: [seedInDeck, breakgateInDeck]
        }),
        p2: makeBlankPlayer('p2', 'Player 2', {
          avatarZone: [oppAvatar],
          deck: [makeInstance(getRealCard('BT01-027'), 'p2-d1', 'p2')]
        })
      }
    });

    const abilities = deriveLegalActivatedAbilities(baseState, 'p1', boom, 'avatarZone');
    expect(abilities[0]?.canActivate).toBe(true);

    const activated = activateRegisteredCardTextAbility(baseState, boom.instanceId, abilities[0].abilityIndex, {
      actorId: 'p1',
      costInstanceIds: [handCost.instanceId]
    });
    expect(activated.ok).toBe(true);
    if (!activated.ok) return;
    expect(activated.state.pendingModalChoice?.kind).toBe('BT10_003_CHOICE');
    expect(validateGameState(activated.state)).toBeNull();

    // Multiplayer Zero-Leak: opponent sees modal without deck/optionCardIds leak
    const oppView = redactLifeCardsForViewer(activated.state, 'p2');
    expect(oppView.pendingModalChoice?.optionCardIds).toBeUndefined();
    expect(oppView.players.p1.deck.every(c => c.card.printId === 'hidden-private-card')).toBe(true);

    // Option 1 searches พี่ซี๊ด แก๊งขยะ
    const opt1Res = resolveModalChoice(
      activated.state,
      'p1',
      1,
      activated.state.pendingModalChoice!.expectedRevision,
      'cmd-bt10-003-opt1'
    );
    expect(opt1Res.ok).toBe(true);
    if (!opt1Res.ok) return;
    expect(opt1Res.state.players.p1.hand.some(c => c.instanceId === seedInDeck.instanceId)).toBe(true);
    expect(opt1Res.state.pendingModalChoice).toBeUndefined();
    // OPT enforced
    expect(deriveLegalActivatedAbilities(opt1Res.state, 'p1', boom, 'avatarZone')[0]?.canActivate).toBe(false);

    // Option 2 searches เบรกเกต แก๊งขยะ
    const opt2Res = resolveModalChoice(
      activated.state,
      'p1',
      2,
      activated.state.pendingModalChoice!.expectedRevision,
      'cmd-bt10-003-opt2'
    );
    expect(opt2Res.ok).toBe(true);
    if (!opt2Res.ok) return;
    expect(opt2Res.state.players.p1.hand.some(c => c.instanceId === breakgateInDeck.instanceId)).toBe(true);

    // AI resolves BT10_003_CHOICE without stalling (prefers Option 2 Breakgate since Seed is already on board)
    const aiModalState: GameState = {
      ...activated.state,
      players: { ...activated.state.players, p1: { ...activated.state.players.p1, isAi: true } }
    };
    const aiStep = runAiTurnStep(aiModalState, 'p1');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.pendingModalChoice).toBeUndefined();
    expect(aiStep.state.players.p1.hand.some(c => c.instanceId === breakgateInDeck.instanceId)).toBe(true);

    // Unite trigger: Seed gives สามัคคี to Boom -> permanent +1 POWER to all "แก๊งขยะ" Avatars ONLY
    let battleState = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          avatarZone: [boom, seedOnBoard, nonTrashAlly],
          deck: [makeInstance(getRealCard('BT01-027'), 'p1-d1', 'p1')]
        }),
        p2: makeBlankPlayer('p2', 'Player 2', {
          avatarZone: [oppAvatar],
          deck: [makeInstance(getRealCard('BT01-027'), 'p2-d1', 'p2')]
        })
      }
    });
    const boomBefore = calculateNetPower(boom);
    const seedBefore = calculateNetPower(seedOnBoard);
    const otherBefore = calculateNetPower(nonTrashAlly);

    const attacked = declareAttack(battleState, boom.instanceId);
    expect(attacked).not.toBeNull();
    if (!attacked) return;
    const unitedRaw = payCombatKeyword(attacked, boom.instanceId, seedOnBoard.instanceId, 'สามัคคี');
    expect(unitedRaw).not.toBeNull();
    if (!unitedRaw) return;
    battleState = drainReactionWindow(unitedRaw);
    expect(validateGameState(battleState)).toBeNull();

    const boomAfter = battleState.players.p1.avatarZone.find(c => c.instanceId === boom.instanceId)!;
    const seedAfter = battleState.players.p1.avatarZone.find(c => c.instanceId === seedOnBoard.instanceId)!;
    const otherAfter = battleState.players.p1.avatarZone.find(c => c.instanceId === nonTrashAlly.instanceId)!;
    // Boom got +1 from Unite +1 from permanent buff = +2 during battle; Seed got +1 permanent; nonTrash got 0
    expect(calculateNetPower(seedAfter)).toBe(seedBefore + 1);
    expect(calculateNetPower(otherAfter)).toBe(otherBefore);
    expect(boomAfter.layerModifiers.some(m => m.expiresAt === undefined && m.powerMod === 1)).toBe(true);

    // Persists after turn ends (PERMANENT)
    const afterEnd = finishEndPhaseTurn({ ...battleState, currentPhase: 'END', battleContext: undefined });
    const boomNextTurn = afterEnd.players.p1.avatarZone.find(c => c.instanceId === boom.instanceId)!;
    expect(calculateNetPower(boomNextTurn)).toBe(boomBefore + 1);

    // Negative: Unite from a NON-Seed supporter does NOT grant the permanent +1 buff
    const nonSeedUnite = makeInstance(getRealCard('BT01-027'), 'p1-fake-unite', 'p1', 'p1', {
      card: { ...getRealCard('BT01-027'), mainEffect: 'สามัคคี' }
    });
    const negState = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', { avatarZone: [boom, nonSeedUnite] }),
        p2: makeBlankPlayer('p2', 'Player 2', { avatarZone: [oppAvatar] })
      }
    });
    const negAtk = declareAttack(negState, boom.instanceId);
    expect(negAtk).not.toBeNull();
    if (!negAtk) return;
    const negUniteRaw = payCombatKeyword(negAtk, boom.instanceId, nonSeedUnite.instanceId, 'สามัคคี');
    expect(negUniteRaw).not.toBeNull();
    if (!negUniteRaw) return;
    const negUnite = drainReactionWindow(negUniteRaw);
    const boomNeg = negUnite.players.p1.avatarZone.find(c => c.instanceId === boom.instanceId)!;
    expect(boomNeg.layerModifiers.some(m => m.expiresAt === undefined && m.powerMod === 1)).toBe(false);
  });

  it('BT10-013 (พี่เจมส์ แก๊งขยะ): Juti searches Boom + reduces Boom hand Cost by -1 for turn; Seed Unite opens unique-name Hell summon (excl. James) & AI resolves cleanly', () => {
    const james = makeInstance(getRealCard('BT10-013'), 'p1-james', 'p1');
    const boomInDeck = makeInstance(getRealCard('BT10-003'), 'p1-boom-deck', 'p1');
    const fillerDeck = makeInstance(getRealCard('BT01-027'), 'p1-d1', 'p1');

    // 1) Juti trigger (paidCost: true)
    const jutiBase = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          avatarZone: [james],
          deck: [fillerDeck, boomInDeck]
        }),
        p2: makeBlankPlayer('p2', 'Player 2', {
          deck: [makeInstance(getRealCard('BT01-027'), 'p2-d1', 'p2')]
        })
      }
    });
    const jutiQueued = dispatchTriggersForEvent(jutiBase, {
      type: 'AVATAR_SUMMONED',
      playerId: 'p1',
      instanceId: james.instanceId,
      cardName: james.card.name,
      paidCost: true,
      eventId: 'test-bt10-013-juti'
    });
    const jutiState = drainReactionWindow(jutiQueued);
    expect(validateGameState(jutiState)).toBeNull();
    const fetchedBoom = jutiState.players.p1.hand.find(c => c.instanceId === boomInDeck.instanceId);
    expect(fetchedBoom).toBeDefined();
    // Cost of พี่บูม แก๊งขยะ in hand is reduced by 1 (printed 4 -> effective 3) this turn!
    expect(getEffectiveCost(jutiState, 'p1', fetchedBoom!)).toBe(Math.max(0, fetchedBoom!.card.cost - 1));

    // Next turn Draw Phase clears handCostModifiersThisTurn
    const nextTurn = executeDrawPhase({
      ...jutiState,
      turnNumber: jutiState.turnNumber + 1,
      currentPhase: 'DRAW'
    });
    expect(getEffectiveCost(nextTurn, 'p1', fetchedBoom!)).toBe(fetchedBoom!.card.cost);

    // 2) Unite trigger from พี่ซี๊ด แก๊งขยะ -> pendingHellChoice (up to 2 distinct "แก๊งขยะ", excluding พี่เจมส์ แก๊งขยะ)
    const seed = makeInstance(getRealCard('BT10-032'), 'p1-seed', 'p1');
    const hellJames = makeInstance(getRealCard('BT10-013'), 'p1-h-james', 'p1');
    const hellBoom1 = makeInstance(getRealCard('BT10-003'), 'p1-h-boom1', 'p1');
    const hellBoom2 = makeInstance(getRealCard('BT10-003'), 'p1-h-boom2', 'p1');
    const hellBreakgate = makeInstance(getRealCard('BT10-047'), 'p1-h-bg', 'p1');
    const oppAv = makeInstance(getRealCard('BT01-027'), 'p2-av', 'p2');

    const uniteBase = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          avatarZone: [james, seed],
          hell: [hellJames, hellBoom1, hellBoom2, hellBreakgate]
        }),
        p2: makeBlankPlayer('p2', 'Player 2', { avatarZone: [oppAv] })
      }
    });
    const atk = declareAttack(uniteBase, james.instanceId);
    expect(atk).not.toBeNull();
    if (!atk) return;
    const unitedRaw = payCombatKeyword(atk, james.instanceId, seed.instanceId, 'สามัคคี');
    expect(unitedRaw).not.toBeNull();
    if (!unitedRaw) return;
    const united = drainReactionWindow(unitedRaw);

    const pending = united.pendingHellChoice;
    expect(pending).toBeDefined();
    expect(pending?.uniqueNamesOnly).toBe(true);
    expect(pending?.excludeExactName).toBe('พี่เจมส์ แก๊งขยะ');
    expect(pending?.candidateInstanceIds).not.toContain(hellJames.instanceId);
    expect(pending?.candidateInstanceIds).toEqual(expect.arrayContaining([hellBoom1.instanceId, hellBoom2.instanceId, hellBreakgate.instanceId]));

    // Negative: duplicate-name selection rejected!
    const dupFail = resolveHellChoice(
      united,
      'p1',
      [hellBoom1.instanceId, hellBoom2.instanceId],
      pending!.expectedRevision,
      'cmd-dup-fail'
    );
    expect(dupFail.ok).toBe(false);

    // Valid: 2 distinct names summoned awake!
    const validSummon = resolveHellChoice(
      united,
      'p1',
      [hellBoom1.instanceId, hellBreakgate.instanceId],
      pending!.expectedRevision,
      'cmd-distinct-ok'
    );
    expect(validSummon.ok).toBe(true);
    if (!validSummon.ok) return;
    expect(validateGameState(validSummon.state)).toBeNull();
    const summonedBoom = validSummon.state.players.p1.avatarZone.find(c => c.instanceId === hellBoom1.instanceId);
    const summonedBg = validSummon.state.players.p1.avatarZone.find(c => c.instanceId === hellBreakgate.instanceId);
    expect(summonedBoom?.isRested).toBe(false);
    expect(summonedBg?.isRested).toBe(false);

    // AI resolves uniqueNamesOnly Hell choice cleanly without stalling or picking duplicate names
    const aiHellState: GameState = {
      ...united,
      players: { ...united.players, p1: { ...united.players.p1, isAi: true } }
    };
    const aiStep = runAiTurnStep(aiHellState, 'p1');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.pendingHellChoice).toBeUndefined();
    expect(aiStep.state.players.p1.avatarZone.length).toBe(4);
  });

  it('BT10-032 (พี่ซี๊ด แก๊งขยะ): has สามัคคี, OPT Hell summon gated by same-turn "แก๊งขยะ" summon & no Seed on Avatar Zone; AI activates from Hell', () => {
    const seedInHell = makeInstance(getRealCard('BT10-032'), 'p1-seed-hell', 'p1');
    const seedOnBoard = makeInstance(getRealCard('BT10-032'), 'p1-seed-board', 'p1');
    const boomOnBoard = makeInstance(getRealCard('BT10-003'), 'p1-boom', 'p1');
    const handCost1 = makeInstance(getRealCard('BT01-027'), 'p1-h1', 'p1');
    const handCost2 = makeInstance(getRealCard('BT01-027'), 'p1-h2', 'p1');

    expect(avatarHasKeyword(seedInHell, 'สามัคคี', 2)).toBe(true);

    // Negative 1: no "แก๊งขยะ" summoned this turn -> blocked
    const noSummonState = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          avatarZone: [boomOnBoard],
          hell: [seedInHell],
          hand: [handCost1, handCost2]
        }),
        p2: makeBlankPlayer('p2', 'Player 2')
      }
    });
    expect(deriveLegalActivatedAbilities(noSummonState, 'p1', seedInHell, 'hell')[0]?.canActivate).toBe(false);

    // Add same-turn summonedAvatarNamesThisTurn for พี่บูม แก๊งขยะ
    const summonedThisTurnState: GameState = {
      ...noSummonState,
      players: {
        ...noSummonState.players,
        p1: {
          ...noSummonState.players.p1,
          summonedAvatarNamesThisTurn: [boomOnBoard.card.name]
        }
      }
    };

    // Negative 2: already has พี่ซี๊ด แก๊งขยะ on Avatar Zone -> blocked
    const dupSeedState: GameState = {
      ...summonedThisTurnState,
      players: {
        ...summonedThisTurnState.players,
        p1: { ...summonedThisTurnState.players.p1, avatarZone: [boomOnBoard, seedOnBoard] }
      }
    };
    expect(deriveLegalActivatedAbilities(dupSeedState, 'p1', seedInHell, 'hell')[0]?.canActivate).toBe(false);

    // Legal: activate from Hell
    const legal = deriveLegalActivatedAbilities(summonedThisTurnState, 'p1', seedInHell, 'hell');
    expect(legal[0]?.canActivate).toBe(true);
    const res = activateRegisteredCardTextAbility(summonedThisTurnState, seedInHell.instanceId, legal[0].abilityIndex, {
      actorId: 'p1',
      costInstanceIds: [handCost1.instanceId]
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(validateGameState(res.state)).toBeNull();
    const summonedSeed = res.state.players.p1.avatarZone.find(c => c.instanceId === seedInHell.instanceId);
    expect(summonedSeed).toBeDefined();
    expect(summonedSeed?.isRested).toBe(false);
    expect(res.state.players.p1.hell.some(c => c.instanceId === handCost1.instanceId)).toBe(true);

    // Negative 3: OPT blocks the same card instance in the same turn if it returns to Hell
    const afterBoardSeedLeft: GameState = {
      ...res.state,
      players: {
        ...res.state.players,
        p1: {
          ...res.state.players.p1,
          avatarZone: [boomOnBoard],
          hell: [handCost1, seedInHell]
        }
      }
    };
    expect(deriveLegalActivatedAbilities(afterBoardSeedLeft, 'p1', seedInHell, 'hell')[0]?.canActivate).toBe(false);

    // AI activates BT10-032 from Hell during Main Phase cleanly
    const breakgateBoard = makeInstance(getRealCard('BT10-047'), 'p1-bg-board', 'p1');
    const aiReact1 = makeInstance(getRealCard('BT05-058'), 'p1-ai-r1', 'p1');
    const aiReact2 = makeInstance(getRealCard('BT05-058'), 'p1-ai-r2', 'p1');
    const aiState: GameState = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', {
          isAi: true,
          avatarZone: [breakgateBoard],
          hell: [seedInHell],
          hand: [aiReact1, aiReact2],
          summonedAvatarNamesThisTurn: [breakgateBoard.card.name],
          deck: [makeInstance(getRealCard('BT01-027'), 'p1-d1', 'p1')]
        }),
        p2: makeBlankPlayer('p2', 'Player 2', {
          deck: [makeInstance(getRealCard('BT01-027'), 'p2-d1', 'p2')]
        })
      }
    });
    const aiStep = runAiTurnStep(aiState, 'p1');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.players.p1.avatarZone.some(c => c.instanceId === seedInHell.instanceId)).toBe(true);
  });

  it('BT10-047 (เบรกเกต แก๊งขยะ): wakes immediately when given สามัคคี by พี่ซี๊ด แก๊งขยะ, and stays rested for non-Seed Unite', () => {
    const breakgate = makeInstance(getRealCard('BT10-047'), 'p1-bg', 'p1');
    const seed = makeInstance(getRealCard('BT10-032'), 'p1-seed', 'p1');
    const nonSeedUnite = makeInstance(getRealCard('BT01-027'), 'p1-fake-unite', 'p1', 'p1', {
      card: { ...getRealCard('BT01-027'), mainEffect: 'สามัคคี' }
    });
    const oppAv = makeInstance(getRealCard('BT01-027'), 'p2-av', 'p2');

    // Positive: Unite from พี่ซี๊ด แก๊งขยะ wakes Breakgate
    const posState = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', { avatarZone: [breakgate, seed] }),
        p2: makeBlankPlayer('p2', 'Player 2', { avatarZone: [oppAv] })
      }
    });
    const atk1 = declareAttack(posState, breakgate.instanceId);
    expect(atk1).not.toBeNull();
    if (!atk1) return;
    expect(atk1.players.p1.avatarZone.find(c => c.instanceId === breakgate.instanceId)?.isRested).toBe(true);

    const unitedRaw = payCombatKeyword(atk1, breakgate.instanceId, seed.instanceId, 'สามัคคี');
    expect(unitedRaw).not.toBeNull();
    if (!unitedRaw) return;
    const united = drainReactionWindow(unitedRaw);
    expect(validateGameState(united)).toBeNull();
    expect(united.players.p1.avatarZone.find(c => c.instanceId === breakgate.instanceId)?.isRested).toBe(false);

    // Negative: Unite from a non-Seed Avatar keeps Breakgate rested
    const negState = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', { avatarZone: [breakgate, nonSeedUnite] }),
        p2: makeBlankPlayer('p2', 'Player 2', { avatarZone: [oppAv] })
      }
    });
    const atk2 = declareAttack(negState, breakgate.instanceId);
    expect(atk2).not.toBeNull();
    if (!atk2) return;
    const negUnitedRaw = payCombatKeyword(atk2, breakgate.instanceId, nonSeedUnite.instanceId, 'สามัคคี');
    expect(negUnitedRaw).not.toBeNull();
    if (!negUnitedRaw) return;
    const negUnited = drainReactionWindow(negUnitedRaw);
    expect(negUnited.players.p1.avatarZone.find(c => c.instanceId === breakgate.instanceId)?.isRested).toBe(true);
  });

  it('BT10-074 (ZeedZad Server): Cost becomes 0 only with >= 2 distinct "แก๊งขยะ" Avatars on Avatar Zone, and grants ลูกฮึด to all "แก๊งขยะ" Avatars', () => {
    const serverInHand = makeInstance(getRealCard('BT10-074'), 'p1-server-hand', 'p1');
    const serverLand = makeInstance(getRealCard('BT10-074'), 'p1-server-land', 'p1');
    const boom1 = makeInstance(getRealCard('BT10-003'), 'p1-boom1', 'p1');
    const boom2 = makeInstance(getRealCard('BT10-003'), 'p1-boom2', 'p1');
    const james = makeInstance(getRealCard('BT10-013'), 'p1-james', 'p1');
    const nonTrash = makeInstance(getRealCard('BT01-027'), 'p1-other', 'p1');

    // 2 copies of the SAME "แก๊งขยะ" name do NOT qualify for Cost 0
    const sameNameState = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', { avatarZone: [boom1, boom2], hand: [serverInHand] }),
        p2: makeBlankPlayer('p2', 'Player 2')
      }
    });
    expect(getEffectiveCost(sameNameState, 'p1', serverInHand)).toBe(serverInHand.card.cost);

    // 2 distinct "แก๊งขยะ" names make Cost 0
    const distinctState = makeState({
      players: {
        p1: makeBlankPlayer('p1', 'Player 1', { avatarZone: [boom1, james, nonTrash], hand: [serverInHand] }),
        p2: makeBlankPlayer('p2', 'Player 2')
      }
    });
    expect(getEffectiveCost(distinctState, 'p1', serverInHand)).toBe(0);

    // Continuous aura grants ลูกฮึด to "แก๊งขยะ" Avatars only
    const withLand = recomputeContinuousEffects({
      ...distinctState,
      landMagicZone: serverLand
    });
    const boomLive = withLand.players.p1.avatarZone.find(c => c.instanceId === boom1.instanceId)!;
    const jamesLive = withLand.players.p1.avatarZone.find(c => c.instanceId === james.instanceId)!;
    const otherLive = withLand.players.p1.avatarZone.find(c => c.instanceId === nonTrash.instanceId)!;
    expect(avatarHasKeyword(boomLive, 'ลูกฮึด', withLand.turnNumber)).toBe(true);
    expect(avatarHasKeyword(jamesLive, 'ลูกฮึด', withLand.turnNumber)).toBe(true);
    expect(avatarHasKeyword(otherLive, 'ลูกฮึด', withLand.turnNumber)).toBe(false);
  });
});
