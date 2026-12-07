import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { classifyCard } from '../src/engine/hybridMode';
import { activateRegisteredCardTextAbility, parseCardText } from '../src/engine/cardTextAdapter';
import { countDistinctNamedAvatarsInHell, recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { confirmAttackTarget, declareAttack, resolveDeclaredBattle, validateAttackTarget } from '../src/engine/combatKeywords';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { applySummonCostHooks, isBankCouncilActive, validateMagicPlay } from '../src/engine/gameRules';
import { calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { isDeckChoiceCommandCurrent, isModalChoiceCommandCurrent, redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { listAutoVerifiedPrintIds, VERIFIED_AI_CARD_REGISTRY } from '../src/engine/ai/executionMode';
import { listVerifiedStaticAstPrintIds, VERIFIED_STATIC_AST_REGISTRY } from '../src/engine/ai/verifiedStaticAsts';
import { ActivateAbilityModal, DeckChoiceModal } from '../src/components/game/Phase5Modals';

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
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeBlankPlayer(id: string, name: string): PlayerState {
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
    summonCountThisTurn: 0
  };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  const p1 = makeBlankPlayer('p1', 'Player 1');
  const p2 = makeBlankPlayer('p2', 'Player 2');
  return {
    id: 'test-phase13-3',
    mode: 'DUEL',
    turnNumber: 1,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: { p1, p2 },
    eventLog: [],
    stateRevision: 1,
    processedCommandIds: [],
    triggerUsage: [],
    ...overrides
  };
}

const PHASE_13_3_BANK_PRINT_IDS = [
  'BT05-040',
  'SD07-009',
  'BT09-029',
  'BT09-028',
  'BT10-038',
  'BT06-022',
  'CC02-002',
  'PRMO-114',
  'BT07-021',
  'BT06-023',
  'BT10-021',
  'BT07-058',
  'CC02-036',
  'BT04-023',
  'PRMO-012',
  'BT02-022',
  'CC01-030',
  'BT06-061'
];

describe('Phase 13.3 — Real Deck Certification #2 (Bank Multiverse)', () => {
  it('certifies all 14 Bank Multiverse cards + reprints as VERIFIED_WORKING and preserves 81-entry 1-to-1 registry parity', () => {
    for (const printId of PHASE_13_3_BANK_PRINT_IDS) {
      const card = getRealCard(printId);
      const classification = classifyCard(card);
      expect(classification.status, `${printId} (${card.name})`).toBe('VERIFIED_WORKING');
      if (printId !== 'BT06-061') {
        expect(parseCardText(card).status, `${printId} parseCardText`).toBe('PARSED_READY');
      }
    }

    const aiIds = listAutoVerifiedPrintIds().sort();
    const staticIds = listVerifiedStaticAstPrintIds().sort();
    expect(aiIds.length).toBe(81);
    expect(staticIds.length).toBe(81);
    expect(Object.keys(VERIFIED_AI_CARD_REGISTRY).length).toBe(81);
    expect(Object.keys(VERIFIED_STATIC_AST_REGISTRY).length).toBe(81);
    expect(staticIds).toEqual(aiIds);
  });

  it('BT09-029 & BT09-028: enforces color-specific attack immunity when unblanked and allows when blanked; BT09-028 sends Red defender to Hell before battle', () => {
    const bt09029 = makeInstance(getRealCard('BT09-029'), 'bank-29', 'p1');
    const bt09028 = makeInstance(getRealCard('BT09-028'), 'bank-28', 'p1');
    const greenAttacker = makeInstance(
      { ...getRealCard('BT05-040'), color: 'เขียว' },
      'green-atk',
      'p2'
    );
    const redAttacker = makeInstance(
      { ...getRealCard('BT05-040'), color: 'แดง' },
      'red-atk',
      'p2'
    );
    const blueAttacker = makeInstance(
      { ...getRealCard('BT05-040'), color: 'น้ำเงิน' },
      'blue-atk',
      'p2'
    );

    let state = makeState({
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [bt09029, bt09028] },
        p2: { ...makeBlankPlayer('p2', 'P2'), avatarZone: [greenAttacker, redAttacker, blueAttacker] }
      }
    });
    state = recomputeContinuousEffects(state);

    expect(validateAttackTarget(state, greenAttacker.instanceId, { type: 'AVATAR', playerId: 'p1', instanceId: 'bank-29' })).toBeTruthy();
    expect(validateAttackTarget(state, redAttacker.instanceId, { type: 'AVATAR', playerId: 'p1', instanceId: 'bank-28' })).toBeTruthy();
    expect(validateAttackTarget(state, blueAttacker.instanceId, { type: 'AVATAR', playerId: 'p1', instanceId: 'bank-29' })).toBeNull();

    // Blanked BT09-029 loses color immunity
    const blankedState: GameState = {
      ...state,
      players: {
        ...state.players,
        p1: {
          ...state.players.p1,
          avatarZone: state.players.p1.avatarZone.map(a =>
            a.instanceId === 'bank-29' ? { ...a, abilitiesBlankedUntilTurnNumber: 1 } : a
          )
        }
      }
    };
    expect(validateAttackTarget(blankedState, greenAttacker.instanceId, { type: 'AVATAR', playerId: 'p1', instanceId: 'bank-29' })).toBeNull();

    // BT09-028 attacking Red defender sends it to Hell before battle and clears battleContext
    const redDefender = makeInstance({ ...getRealCard('BT05-040'), color: 'แดง' }, 'red-def', 'p2');
    let atkState = makeState({
      currentTurnPlayerIndex: 0,
      currentPhase: 'BATTLE',
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [bt09028] },
        p2: { ...makeBlankPlayer('p2', 'P2'), avatarZone: [redDefender] }
      }
    });
    atkState = recomputeContinuousEffects(atkState);
    const declared = declareAttack(atkState, 'bank-28')!;
    expect(declared).toBeTruthy();
    const confirmed = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: 'red-def' });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.state.battleContext).toBeUndefined();
      expect(confirmed.state.players.p2.avatarZone).toHaveLength(0);
      expect(confirmed.state.players.p2.hell.some(c => c.instanceId === 'red-def')).toBe(true);
    }
  });

  it('BT10-038: 4 distinct Bank names in Hell banishes top 2 opponent deck cards (including deck-out); 8 distinct names grants Magic immunity', () => {
    const bt10038 = makeInstance(getRealCard('BT10-038'), 'bank-1038', 'p1');
    const makeHellBank = (name: string, id: string) =>
      makeInstance({ ...getRealCard('BT05-040'), name }, id, 'p1');

    // Only 3 distinct names (with duplicate) -> attack banish is a no-op
    let state3 = makeState({
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: [bt10038],
          hell: [
            makeHellBank('แบงค์ ก', 'h1'),
            makeHellBank('แบงค์ ก', 'h1-dup'),
            makeHellBank('แบงค์ ข', 'h2'),
            makeHellBank('แบงค์ ค', 'h3')
          ]
        },
        p2: {
          ...makeBlankPlayer('p2', 'P2'),
          deck: [
            makeInstance(getRealCard('BT05-040'), 'd1', 'p2'),
            makeInstance(getRealCard('BT05-040'), 'd2', 'p2')
          ]
        }
      }
    });
    state3 = recomputeContinuousEffects(state3);
    expect(countDistinctNamedAvatarsInHell(state3, 'p1', 'แบงค์')).toBe(3);
    const noBanish = resolveEffectPlan(state3, {
      actorId: 'p1',
      sourceInstanceId: 'bank-1038',
      effects: [{ kind: 'bt10_038_attack_banish_top2', playerId: 'p1', sourceInstanceId: 'bank-1038', targetPlayerId: 'p2' }]
    });
    expect(noBanish.ok).toBe(true);
    expect(noBanish.state.players.p2.deck).toHaveLength(2);

    // 4 distinct names -> banishes 2 and triggers deck-out win in DUEL
    const state4: GameState = {
      ...state3,
      players: {
        ...state3.players,
        p1: {
          ...state3.players.p1,
          hell: [...state3.players.p1.hell, makeHellBank('แบงค์ ง', 'h4')]
        }
      }
    };
    const withBanish = resolveEffectPlan(state4, {
      actorId: 'p1',
      sourceInstanceId: 'bank-1038',
      effects: [{ kind: 'bt10_038_attack_banish_top2', playerId: 'p1', sourceInstanceId: 'bank-1038', targetPlayerId: 'p2' }]
    });
    expect(withBanish.ok).toBe(true);
    expect(withBanish.state.players.p2.deck).toHaveLength(0);
    expect(withBanish.state.players.p2.darkDimension).toHaveLength(2);
    expect(withBanish.state.winnerId).toBe('p1');

    // 8 distinct names -> Magic immunity blocks Magic destruction/blanking and Modification equip
    let state8 = makeState({
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: [bt10038],
          hell: Array.from({ length: 8 }, (_, idx) => makeHellBank(`แบงค์ ${idx + 1}`, `h8-${idx}`))
        },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    state8 = recomputeContinuousEffects(state8);
    expect(state8.players.p1.avatarZone[0].immuneToAllMagic).toBe(true);

    const magicDestroy = resolveEffectPlan(state8, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      effects: [{ kind: 'destroy_avatar', targetId: 'bank-1038', destructionReactionChecked: true }]
    });
    expect(magicDestroy.ok).toBe(true);
    expect(magicDestroy.state.players.p1.avatarZone).toHaveLength(1);

    const magicBlankAll = resolveEffectPlan(state8, {
      actorId: 'p2',
      sourceCardType: 'Magic',
      effects: [{ kind: 'blank_avatar_abilities', targetScope: 'ALL_FIELD' }]
    });
    expect(magicBlankAll.ok).toBe(true);
    expect(magicBlankAll.state.players.p1.avatarZone[0].abilitiesBlankedUntilTurnNumber).toBeUndefined();

    const modCard = makeInstance({ ...getRealCard('BT07-058'), subtype: 'Modification' }, 'mod-1', 'p1');
    const equipCheck = checkModificationEquip(modCard.card, state8.players.p1.avatarZone[0].card, state8.players.p1.avatarZone[0]);
    expect(equipCheck.legal).toBe(false);
  });

  it('BT06-022: 5/7/10 distinct Bank names in Hell grant +2 POWER, LIFE flip on battle kill, React-Magic block, and 4-sac Hell summon', () => {
    const bt06022 = makeInstance(getRealCard('BT06-022'), 'bank-0622', 'p1');
    const makeHellBank = (i: number) =>
      makeInstance({ ...getRealCard('BT05-040'), name: `แบงค์ รุ่น ${i}` }, `hb-${i}`, 'p1');
    const fieldBanks = [1, 2, 3, 4].map(i =>
      makeInstance({ ...getRealCard('BT05-040'), name: `แบงค์ สนาม ${i}` }, `fb-${i}`, 'p1')
    );

    // Hell summon with 4/4 full Avatar Zone
    let summonState = makeState({
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: fieldBanks,
          hell: [bt06022]
        },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const legal = deriveLegalActivatedAbilities(summonState, 'p1', bt06022, 'hell');
    expect(legal.some(a => a.canActivate)).toBe(true);
    const hellSummoned = activateRegisteredCardTextAbility(summonState, bt06022.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: fieldBanks.map(c => c.instanceId)
    });
    expect(hellSummoned.ok).toBe(true);
    summonState = recomputeContinuousEffects(hellSummoned.state);
    expect(summonState.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['bank-0622']);

    // 5 names -> +2 POWER, 7 names -> LIFE flip on battle kill, 10 names -> React Magic lock
    const oppWeak = makeInstance({ ...getRealCard('BT05-040'), power: 1 }, 'opp-weak', 'p2');
    const life1 = makeInstance(getRealCard('BT05-040'), 'life-1', 'p2', 'p2', { isFaceUp: false });
    const life2 = makeInstance(getRealCard('BT05-040'), 'life-2', 'p2', 'p2', { isFaceUp: false });
    let battleState = makeState({
      currentPhase: 'BATTLE',
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: [bt06022],
          hell: Array.from({ length: 10 }, (_, idx) => makeHellBank(idx + 1))
        },
        p2: {
          ...makeBlankPlayer('p2', 'P2'),
          avatarZone: [oppWeak],
          lifeDeck: [life1, life2]
        }
      }
    });
    battleState = recomputeContinuousEffects(battleState);
    const liveBank = battleState.players.p1.avatarZone[0];
    expect(calculateNetPower(liveBank)).toBe(bt06022.card.power + 2);

    const declared = declareAttack(battleState, 'bank-0622')!;
    expect(declared.battleContext?.blockOpponentReactMagic).toBe(true);
    const confirmed = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-weak' });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      const resolved = resolveDeclaredBattle(confirmed.state);
      expect(resolved.ok).toBe(true);
      expect(resolved.state.players.p2.lifeDeck.filter(c => c.isFaceUp)).toHaveLength(1);
    }
  });

  it('CC02-002: once-per-turn Hell summon requires no same-name Avatar on field and 1 hand discard', () => {
    const cc02002 = makeInstance(getRealCard('CC02-002'), 'cc02-hell', 'p1');
    const sameNameField = makeInstance(getRealCard('CC02-002'), 'cc02-field', 'p1');
    const discardCard = makeInstance(getRealCard('BT05-040'), 'hand-1', 'p1');

    const blockedState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [sameNameField], hell: [cc02002], hand: [discardCard] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(deriveLegalActivatedAbilities(blockedState, 'p1', cc02002, 'hell')[0].canActivate).toBe(false);

    const okState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hell: [cc02002], hand: [discardCard] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(deriveLegalActivatedAbilities(okState, 'p1', cc02002, 'hell')[0].canActivate).toBe(true);
    const res = activateRegisteredCardTextAbility(okState, cc02002.instanceId, 0, { actorId: 'p1', costInstanceIds: ['hand-1'] });
    expect(res.ok).toBe(true);
    expect(res.state.players.p1.avatarZone.some(c => c.instanceId === 'cc02-hell')).toBe(true);
    expect(res.state.players.p1.hell.some(c => c.instanceId === 'hand-1')).toBe(true);
  });

  it('PRMO-114 & BT07-021: hand summon requires positive-GEM cards summing to exactly 3 and sets starting POWER = 3', () => {
    const prmo114 = makeInstance(getRealCard('PRMO-114'), 'prmo-114', 'p1');
    const gem0 = makeInstance({ ...getRealCard('BT05-040'), gem: 0 }, 'g0', 'p1');
    const gem1 = makeInstance({ ...getRealCard('BT05-040'), gem: 1 }, 'g1', 'p1');
    const gem2 = makeInstance({ ...getRealCard('BT05-040'), gem: 2 }, 'g2', 'p1');

    const impossibleState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hand: [prmo114, gem0, gem2] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(deriveLegalActivatedAbilities(impossibleState, 'p1', prmo114, 'hand')[0].canActivate).toBe(false);

    const okState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hand: [prmo114, gem0, gem1, gem2] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const abilities = deriveLegalActivatedAbilities(okState, 'p1', prmo114, 'hand');
    expect(abilities[0].canActivate).toBe(true);
    expect(abilities[0].costSpec?.requiredExactGemSum).toBe(3);
    expect(abilities[0].costSpec?.candidateIds).not.toContain('g0');

    // UI modal displays GEM sum progress
    const modalHtml = renderToStaticMarkup(
      React.createElement(ActivateAbilityModal, {
        ability: abilities[0],
        sourceCard: prmo114,
        state: okState,
        actorId: 'p1',
        onConfirm: () => {},
        onClose: () => {}
      })
    );
    expect(modalHtml).toContain('GEM รวม: 0/3');

    const res = activateRegisteredCardTextAbility(okState, prmo114.instanceId, 0, { actorId: 'p1', costInstanceIds: ['g1', 'g2'] });
    expect(res.ok).toBe(true);
    const summoned = res.state.players.p1.avatarZone.find(c => c.instanceId === 'prmo-114')!;
    expect(calculateNetPower(summoned)).toBe(3);
  });

  it('BT06-023: sacrifices self, mills 3, and summons non-{only} Bank Avatar from Deck', () => {
    const bt06023 = makeInstance(getRealCard('BT06-023'), 'sac-bank', 'p1');
    const mill1 = makeInstance(getRealCard('BT05-040'), 'm1', 'p1');
    const mill2 = makeInstance(getRealCard('BT05-040'), 'm2', 'p1');
    const mill3 = makeInstance(getRealCard('BT05-040'), 'm3', 'p1');
    const nonOnlyBank = makeInstance({ ...getRealCard('BT05-040'), isOnlyOne: false }, 'deck-bank', 'p1');

    const state = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [bt06023], deck: [mill1, mill2, mill3, nonOnlyBank] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const res = activateRegisteredCardTextAbility(state, bt06023.instanceId, 0, { actorId: 'p1' });
    expect(res.ok).toBe(true);
    expect(res.state.players.p1.hell.some(c => c.instanceId === 'sac-bank')).toBe(true);
    expect(res.state.players.p1.hell.length).toBe(4);
    expect(res.state.players.p1.avatarZone.some(c => c.instanceId === 'deck-bank')).toBe(true);
  });

  it('BT10-021: modal choice searches non-{only} Bank to hand (mode 1) or any Bank to hell (mode 2) and validates multiplayer command', () => {
    const bt10021 = makeInstance(getRealCard('BT10-021'), 'field-1021', 'p1');
    const handCost = makeInstance(getRealCard('BT05-040'), 'hc-1', 'p1');
    const onlyBank = makeInstance({ ...getRealCard('BT09-029'), isOnlyOne: true }, 'only-bank', 'p1');
    const normalBank = makeInstance({ ...getRealCard('BT05-040'), isOnlyOne: false }, 'norm-bank', 'p1');

    const state = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), avatarZone: [bt10021], hand: [handCost], deck: [onlyBank, normalBank] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const res = activateRegisteredCardTextAbility(state, bt10021.instanceId, 0, { actorId: 'p1', costInstanceIds: ['hc-1'] });
    expect(res.ok).toBe(true);
    expect(res.state.pendingModalChoice?.kind).toBe('BT10_021_CHOICE');
    expect(
      isModalChoiceCommandCurrent(
        res.state,
        { playerId: 'p1', commandId: 'cmd-1', expectedRevision: res.state.pendingModalChoice!.expectedRevision, selectedOptionIndex: 1 },
        'p1'
      )
    ).toBe(true);

    const opt1 = resolveModalChoice(res.state, 'p1', 1, res.state.pendingModalChoice!.expectedRevision, 'cmd-1');
    expect(opt1.ok).toBe(true);
    expect(opt1.state.pendingDeckChoice?.destination).toBe('hand');
    expect(opt1.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['norm-bank']);

    const opt2 = resolveModalChoice(res.state, 'p1', 2, res.state.pendingModalChoice!.expectedRevision, 'cmd-2');
    expect(opt2.ok).toBe(true);
    expect(opt2.state.pendingDeckChoice?.destination).toBe('hell');
    expect(opt2.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['only-bank', 'norm-bank']);
  });

  it('BT07-058: requires Bank Avatar on field, runs 2-step Scout (1 hand + 1 hell), shuffles rest, and cleans Magic to Hell', () => {
    const portalCard = makeInstance(getRealCard('BT07-058'), 'portal-1', 'p1');
    const noBankState = makeState({
      players: {
        p1: { ...makeBlankPlayer('p1', 'P1'), hand: [portalCard] },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(validateMagicPlay(noBankState, 'p1', 'Normal', false, portalCard)).toBeTruthy();

    const bankField = makeInstance(getRealCard('BT05-040'), 'bank-f', 'p1');
    const b1 = makeInstance(getRealCard('BT05-040'), 'b1', 'p1');
    const b2 = makeInstance(getRealCard('BT09-029'), 'b2', 'p1');
    const nonBank1 = makeInstance({ ...getRealCard('BT07-058') }, 'nb1', 'p1');
    const nonBank2 = makeInstance({ ...getRealCard('BT07-058') }, 'nb2', 'p1');
    const nonBank3 = makeInstance({ ...getRealCard('BT07-058') }, 'nb3', 'p1');

    const readyState = makeState({
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: [bankField],
          magicZone: [portalCard],
          deck: [b1, nonBank1, b2, nonBank2, nonBank3]
        },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    const step1Open = resolveEffectPlan(readyState, {
      actorId: 'p1',
      sourceCardType: 'Magic',
      sourceInstanceId: 'portal-1',
      effects: [{ kind: 'bt07_058_bank_portal', playerId: 'p1', sourceInstanceId: 'portal-1' }]
    });
    expect(step1Open.ok).toBe(true);
    expect(step1Open.state.pendingDeckChoice?.destination).toBe('hand');
    expect(step1Open.state.pendingChoiceContinuation?.kind).toBe('BT07_058_STEP2_HELL');
    expect(
      isDeckChoiceCommandCurrent(
        step1Open.state,
        { playerId: 'p1', commandId: 'c1', expectedRevision: step1Open.state.pendingDeckChoice!.expectedRevision, selectedInstanceIds: ['b1'] },
        'p1'
      )
    ).toBe(true);

    const step1Done = resolveDeckChoice(step1Open.state, 'p1', ['b1'], step1Open.state.pendingDeckChoice!.expectedRevision, { commandId: 'c1' });
    expect(step1Done.ok).toBe(true);
    expect(step1Done.state.players.p1.hand.some(c => c.instanceId === 'b1')).toBe(true);
    expect(step1Done.state.pendingDeckChoice?.destination).toBe('hell');

    const step2Done = resolveDeckChoice(step1Done.state, 'p1', ['b2'], step1Done.state.pendingDeckChoice!.expectedRevision, { commandId: 'c2' });
    expect(step2Done.ok).toBe(true);
    expect(step2Done.state.players.p1.hell.some(c => c.instanceId === 'b2')).toBe(true);
    expect(step2Done.state.players.p1.hell.some(c => c.instanceId === 'portal-1')).toBe(true);
    expect(step2Done.state.players.p1.magicZone).toHaveLength(0);
    expect(step2Done.state.players.p1.deck).toHaveLength(3);
  });

  it('CC02-036 & PRMO-012 + BT06-061: Wilaiwan scout-1 defers PRMO-012 top-3 reorder Juti; Bank Council is symmetrical; Multiplayer redaction stays leak-free', () => {
    const wilaiwan = makeInstance(getRealCard('CC02-036'), 'wilaiwan-1', 'p1');
    const prmo012 = makeInstance({ ...getRealCard('PRMO-012'), color: 'ม่วง' }, 'prmo-12', 'p1');
    const top1 = makeInstance(getRealCard('BT05-040'), 't1', 'p1');
    const top2 = makeInstance(getRealCard('BT09-029'), 't2', 'p1');
    const top3 = makeInstance(getRealCard('BT06-022'), 't3', 'p1');
    const top4 = makeInstance(getRealCard('CC02-002'), 't4', 'p1');
    const bankCouncil = makeInstance(getRealCard('BT06-061'), 'council-1', 'p1');

    const state = makeState({
      landMagicZone: bankCouncil,
      players: {
        p1: {
          ...makeBlankPlayer('p1', 'P1'),
          avatarZone: [prmo012],
          deck: [top1, top2, top3, top4]
        },
        p2: makeBlankPlayer('p2', 'P2')
      }
    });
    expect(isBankCouncilActive(state, 'p1')).toBe(true);
    expect(isBankCouncilActive(state, 'p2')).toBe(true);

    const hook = applySummonCostHooks(state, 'p1', [wilaiwan], prmo012);
    expect(hook.state.pendingDeckChoice?.destination).toBe('hell');
    expect(hook.state.pendingDeckChoice?.minSelect).toBe(0);
    expect(hook.state.pendingDeckChoice?.unselectedDeckPosition).toBe('top');

    // Redaction hides p1 deck & life from p2
    const redactedForP2 = redactLifeCardsForViewer(hook.state, 'p2');
    expect(redactedForP2.players.p1.deck.every(c => c.card.name !== top1.card.name && c.card.name !== top2.card.name)).toBe(true);

    const afterWilaiwan = resolveDeckChoice(hook.state, 'p1', ['t1'], hook.state.pendingDeckChoice!.expectedRevision, { commandId: 'w1' });
    expect(afterWilaiwan.ok).toBe(true);
    expect(afterWilaiwan.state.players.p1.hell.some(c => c.instanceId === 't1')).toBe(true);

    // PRMO-012 Juti scouts 3 with topOrderAllowed
    const jutiRes = executeCardAbility(afterWilaiwan.state, 'p1', prmo012, 'SUMMON_JUTI');
    expect(jutiRes.state.pendingDeckChoice?.topOrderAllowed).toBe(true);
    expect(jutiRes.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['t2', 't3', 't4']);

    // DeckChoiceModal renders without error
    const scoutHtml = renderToStaticMarkup(
      React.createElement(DeckChoiceModal, {
        pending: jutiRes.state.pendingDeckChoice!,
        state: jutiRes.state,
        submitted: false,
        onConfirm: () => {}
      })
    );
    expect(scoutHtml).toContain('สอดแนม (Scout)');

    const reordered = resolveDeckChoice(
      jutiRes.state,
      'p1',
      ['t2', 't3', 't4'],
      jutiRes.state.pendingDeckChoice!.expectedRevision,
      { commandId: 'j1', topOrderIds: ['t4', 't3', 't2'] }
    );
    expect(reordered.ok).toBe(true);
    expect(reordered.state.players.p1.deck.map(c => c.instanceId)).toEqual(['t4', 't3', 't2']);
  });
});
