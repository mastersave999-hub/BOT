import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { classifyCard, deckViolatesAutoStrict } from '../src/engine/hybridMode';
import {
  activateRegisteredCardTextAbility,
  matchesCardName,
  parseCardNameRules
} from '../src/engine/cardTextAdapter';
import { calculateNetPower } from '../src/engine/layers';
import { payGemAndPlayFromHand, validateAvatarSummonRules } from '../src/engine/gameRules';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { openReactionWindow, passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import { confirmAttackTarget, declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';

const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

const OFFICIAL_STARTER_MAIN_DECK: Array<{ printId: string; count: number }> = [
  { printId: 'BT01-041', count: 2 },
  { printId: 'BT02-012', count: 1 },
  { printId: 'BT02-045', count: 2 },
  { printId: 'BT07-028', count: 1 },
  { printId: 'CC01-048', count: 1 },
  { printId: 'KD02-001', count: 1 },
  { printId: 'KD02-002', count: 4 },
  { printId: 'KD02-003', count: 2 },
  { printId: 'KD02-004', count: 3 },
  { printId: 'KD02-005', count: 1 },
  { printId: 'KD02-006', count: 2 },
  { printId: 'KD02-007', count: 3 },
  { printId: 'KD02-008', count: 1 },
  { printId: 'KD02-009', count: 1 },
  { printId: 'KD02-010', count: 3 },
  { printId: 'KD02-011', count: 3 },
  { printId: 'KD02-012', count: 1 },
  { printId: 'KD02-013', count: 2 },
  { printId: 'KD02-014', count: 4 },
  { printId: 'KD02-020', count: 3 },
  { printId: 'PRMO-044', count: 1 },
  { printId: 'PRMO-068', count: 1 },
  { printId: 'PRMO-155', count: 1 },
  { printId: 'PRMO-157', count: 2 },
  { printId: 'SL01-007', count: 2 },
  { printId: 'SL02-007', count: 2 }
];

const OFFICIAL_STARTER_LIFE_DECK = ['KD02-021', 'KD02-022', 'KD02-023', 'KD02-024', 'KD02-025'];

function deckCard(printId: string): Card {
  const card = catalog.find(entry => entry.printId === printId || entry.printId.startsWith(`${printId}-`));
  expect(card, printId).toBeDefined();
  return card!;
}

function inst(instanceId: string, playerId: string, card: Card, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
    card,
    ownerId: playerId,
    originalOwnerId: playerId,
    controllerId: playerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function baseState(): GameState {
  const mkPlayer = (id: string, name: string) => ({
    id,
    name,
    deck: [],
    hand: [],
    lifeDeck: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    removedFromGame: [],
    isCritical: false,
    usedMagicTypesThisTurn: new Set<import('../src/engine/types').MagicSubtype>(),
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    hasPerformedDrawPhase: false,
    hasSummonedThisTurn: false,
    hasConstructedThisTurn: false,
    usedOncePerTurnKeys: []
  });
  return {
    id: 'starter-official-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    players: { p1: mkPlayer('p1', 'Player 1'), p2: mkPlayer('p2', 'Player 2') },
    landMagicZone: null,
    activeModifiers: [],
    eventLog: [],
    gameEvents: [],
    stateRevision: 1,
    ruleMode: 'AUTO_STRICT'
  };
}

describe('Official Starter Deck (เด็คเริ่มต้นทางการ) AUTO support', () => {
  it('classifies all 31 unique deck cards as VERIFIED_WORKING and passes strict AUTO check', () => {
    const uniqueIds = [
      ...OFFICIAL_STARTER_MAIN_DECK.map(entry => entry.printId),
      ...OFFICIAL_STARTER_LIFE_DECK
    ];
    expect(uniqueIds).toHaveLength(31);
    for (const printId of uniqueIds) {
      const card = deckCard(printId);
      const classification = classifyCard(card);
      expect(classification.status, `${printId} (${card.name}): ${classification.reason ?? ''}`).toBe('VERIFIED_WORKING');
    }
    const expandedMain = OFFICIAL_STARTER_MAIN_DECK.flatMap(entry =>
      Array.from({ length: entry.count }, () => deckCard(entry.printId))
    );
    const expandedLife = OFFICIAL_STARTER_LIFE_DECK.map(deckCard);
    expect(expandedMain).toHaveLength(50);
    expect(expandedLife).toHaveLength(5);
    expect(deckViolatesAutoStrict([...expandedMain, ...expandedLife])).toBeNull();
  });

  it('PRMO-157 ไปเลยมอนตี้ reduces attacker POWER by 2 per card on our field + hand', () => {
    const s0 = baseState();
    const attacker = inst('p2-atk', 'p2', { ...deckCard('KD02-012'), power: 10 });
    const ally1 = inst('p1-a1', 'p1', deckCard('KD02-010'));
    const hand1 = inst('p1-h1', 'p1', deckCard('KD02-011'));
    const reactCard = inst('p1-react', 'p1', deckCard('PRMO-157'));
    const state: GameState = {
      ...s0,
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, avatarZone: [ally1], hand: [hand1, reactCard] },
        p2: { ...s0.players.p2, avatarZone: [attacker] }
      }
    };
    const rw = openReactionWindow(state, { type: 'ATTACK_DECLARED', actorId: 'p2', sourceInstanceId: attacker.instanceId });
    const queued = queueReactionCard(rw, 'p1', reactCard.instanceId);
    expect(queued.ok, queued.ok ? '' : queued.reason).toBe(true);
    if (!queued.ok) return;
    let cur = queued.state;
    while (cur.reactionWindow) {
      const next = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      cur = next.state;
    }
    const modAttacker = cur.players.p2.avatarZone.find(c => c.instanceId === attacker.instanceId)!;
    // Field (1) + other Hand (1) = 2 cards => -4 POWER (10 -> 6).
    expect(calculateNetPower(modAttacker)).toBe(6);
  });

  it('BT02-012 แมลงปอแจ็ค destroys Land Magic and plays a Land Magic from Deck on paid-Cost summon only', () => {
    const s0 = baseState();
    const jack = inst('p1-jack', 'p1', deckCard('BT02-012'));
    const pay1 = inst('p1-pay', 'p1', { ...deckCard('KD02-004'), gem: 3, gemColor: 'ไร้สี' });
    const oldLand = inst('p2-old-land', 'p2', deckCard('KD02-020'));
    const deckLand = inst('p1-deck-land', 'p1', deckCard('KD02-020'));
    const state: GameState = {
      ...s0,
      landMagicZone: oldLand,
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, hand: [jack, pay1], deck: [deckLand] }
      }
    };
    const summoned = payGemAndPlayFromHand(state, 'p1', jack.instanceId, [pay1.instanceId]);
    expect(summoned.ok, summoned.reason).toBe(true);
    let cur = summoned.state;
    while (cur.reactionWindow) {
      const next = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      cur = next.state;
    }
    expect(cur.players.p2.hell.some(c => c.instanceId === oldLand.instanceId)).toBe(true);
    expect(cur.landMagicZone?.instanceId).toBe(deckLand.instanceId);
  });

  it('BT07-028 ไอ้ดำ จากนรก wakes self in Battle Phase after attacking by sacrificing another ally', () => {
    const s0 = baseState();
    const blackDog = inst('p1-dog', 'p1', deckCard('BT07-028'));
    const fodder = inst('p1-fodder', 'p1', deckCard('KD02-010'));
    const oppAvatar = inst('p2-def', 'p2', { ...deckCard('KD02-010'), power: 1 });
    const battleState: GameState = {
      ...s0,
      currentPhase: 'BATTLE',
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, avatarZone: [blackDog, fodder] },
        p2: { ...s0.players.p2, avatarZone: [oppAvatar] }
      }
    };
    const declared = declareAttack(battleState, blackDog.instanceId);
    expect(declared).not.toBeNull();
    if (!declared) return;
    const conf = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: oppAvatar.instanceId });
    expect(conf.ok, conf.ok ? '' : conf.reason).toBe(true);
    if (!conf.ok) return;
    const ended = resolveDeclaredBattle(conf.state);
    expect(ended.ok, ended.ok ? '' : ended.reason).toBe(true);
    if (!ended.ok) return;

    const dogAfterAttack = ended.state.players.p1.avatarZone.find(c => c.instanceId === blackDog.instanceId)!;
    expect(dogAfterAttack.isRested).toBe(true);
    const abilities = deriveLegalActivatedAbilities(ended.state, 'p1', dogAfterAttack, 'avatarZone');
    expect(abilities[0]?.canActivate).toBe(true);

    const woken = activateRegisteredCardTextAbility(ended.state, dogAfterAttack.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [fodder.instanceId]
    });
    expect(woken.ok, woken.reason).toBe(true);
    expect(woken.state.players.p1.hell.some(c => c.instanceId === fodder.instanceId)).toBe(true);
    expect(woken.state.players.p1.avatarZone.find(c => c.instanceId === blackDog.instanceId)?.isRested).toBe(false);
  });

  it('KD02-001 เมฟิสโตเฟเลส: blocks normal summon, hand-summons with 7 distinct Hell names, board-wipes, and triggers on Suwan scout', () => {
    const s0 = baseState();
    const mephisto = inst('p1-meph', 'p1', deckCard('KD02-001'));
    expect(validateAvatarSummonRules(s0, 'p1', mephisto, { fromZone: 'hand' })).not.toBeNull();
    expect(validateAvatarSummonRules(s0, 'p1', mephisto, { fromZone: 'hell' })).not.toBeNull();

    const sevenDistinctHell = ['KD02-002', 'KD02-003', 'KD02-004', 'KD02-005', 'KD02-006', 'KD02-007', 'KD02-008'].map((id, i) =>
      inst(`h-${i}`, 'p1', deckCard(id))
    );
    const d1 = inst('p1-d1', 'p1', deckCard('KD02-010'));
    const d2 = inst('p1-d2', 'p1', deckCard('KD02-011'));
    const ally = inst('p1-ally', 'p1', deckCard('KD02-010'));
    const opp = inst('p2-ally', 'p2', deckCard('KD02-011'));
    const deckCards = Array.from({ length: 6 }, (_, i) => inst(`dk-${i}`, 'p1', deckCard('KD02-012')));

    const handState: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, hand: [mephisto, d1, d2], hell: sevenDistinctHell, avatarZone: [ally], deck: deckCards },
        p2: { ...s0.players.p2, avatarZone: [opp] }
      }
    };
    const legalHand = deriveLegalActivatedAbilities(handState, 'p1', mephisto, 'hand');
    expect(legalHand[0]?.canActivate).toBe(true);

    const summoned = activateRegisteredCardTextAbility(handState, mephisto.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [d1.instanceId, d2.instanceId]
    });
    expect(summoned.ok, summoned.reason).toBe(true);
    expect(summoned.state.players.p1.avatarZone.some(c => c.instanceId === mephisto.instanceId)).toBe(true);

    // Clause 2 (index 0 on field because hand ability is index 0, wipe is index 1): mill 5 and destroy all other Avatars on both fields
    const wiped = activateRegisteredCardTextAbility(summoned.state, mephisto.instanceId, 1, { actorId: 'p1' });
    expect(wiped.ok, wiped.reason).toBe(true);
    expect(wiped.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual([mephisto.instanceId]);
    expect(wiped.state.players.p2.avatarZone).toEqual([]);
    expect(wiped.state.players.p1.hell.some(c => c.instanceId === ally.instanceId)).toBe(true);
    expect(wiped.state.players.p2.hell.some(c => c.instanceId === opp.instanceId)).toBe(true);

    // Clause 3: scouted by สุวรรณ -> modal to add to hand
    const suwan = inst('p1-suwan', 'p1', deckCard('KD02-004'));
    const scoutMeph = inst('p1-scout-meph', 'p1', deckCard('KD02-001'));
    const scoutNira = inst('p1-scout-nira', 'p1', deckCard('KD02-010'));
    const scoutState: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, avatarZone: [suwan], deck: [scoutMeph, scoutNira] }
      }
    };
    const afterSuwan = executeCardAbility(scoutState, 'p1', suwan, 'SUMMON_JUTI');
    expect(afterSuwan.state.pendingDeckChoice).toBeDefined();
    const afterScoutPick = resolveDeckChoice(afterSuwan.state, 'p1', [scoutNira.instanceId], afterSuwan.state.pendingDeckChoice!.expectedRevision, {
      ...(afterSuwan.state.pendingDeckChoice!.bottomOrderAllowed ? { bottomOrderIds: [scoutMeph.instanceId] } : {})
    });
    expect(afterScoutPick.ok, afterScoutPick.ok ? '' : afterScoutPick.reason).toBe(true);
    if (!afterScoutPick.ok) return;
    expect(afterScoutPick.state.pendingModalChoice?.kind).toBe('KD02_001_SCOUT');
    const addedToHand = resolveModalChoice(afterScoutPick.state, 'p1', 1, afterScoutPick.state.pendingModalChoice!.expectedRevision);
    expect(addedToHand.ok).toBe(true);
    if (!addedToHand.ok) return;
    expect(addedToHand.state.players.p1.hand.some(c => c.instanceId === scoutMeph.instanceId)).toBe(true);
  });

  it('KD02-002 ลิลิธ counts as "นายนิรยบาล" and banishes 2 Hell cards to recover 1 {symbol นรก} card', () => {
    const lilithCard = deckCard('KD02-002');
    const nameRules = parseCardNameRules(lilithCard);
    expect(matchesCardName(lilithCard.name, { kind: 'quoted-word', value: 'นายนิรยบาล', matching: 'DELIMITED_WORD_SEQUENCE' }, nameRules)).toBe(true);

    const s0 = baseState();
    const lilith = inst('p1-lilith', 'p1', lilithCard);
    const hellCards = ['KD02-003', 'KD02-004', 'KD02-005', 'KD02-006'].map((id, i) => inst(`h-${i}`, 'p1', deckCard(id)));
    const state: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, avatarZone: [lilith], hell: hellCards } }
    };
    const afterActivate = activateRegisteredCardTextAbility(state, lilith.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [hellCards[0].instanceId, hellCards[1].instanceId],
      targetInstanceIds: [hellCards[2].instanceId]
    });
    expect(afterActivate.ok, afterActivate.reason).toBe(true);
    expect(afterActivate.state.players.p1.darkDimension.map(c => c.instanceId)).toEqual([hellCards[0].instanceId, hellCards[1].instanceId]);
    expect(afterActivate.state.players.p1.hand.some(c => c.instanceId === hellCards[2].instanceId)).toBe(true);
  });

  it('KD02-003 พญายม Juti summons "นายนิรยบาล" (including KD02-002 ลิลิธ) from Hell', () => {
    const s0 = baseState();
    const yama = inst('p1-yama', 'p1', deckCard('KD02-003'));
    const lilithInHell = inst('p1-lilith-hell', 'p1', deckCard('KD02-002'));
    const state: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, avatarZone: [yama], hell: [lilithInHell] } }
    };
    const res = executeCardAbility(state, 'p1', yama, 'SUMMON_JUTI');
    expect(res.state.pendingHellChoice).toBeDefined();
    expect(res.state.pendingHellChoice!.candidateInstanceIds).toEqual([lilithInHell.instanceId]);
    const done = resolveHellChoice(res.state, 'p1', [lilithInHell.instanceId], res.state.pendingHellChoice!.expectedRevision);
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.state.players.p1.avatarZone.some(c => c.instanceId === lilithInHell.instanceId)).toBe(true);
  });

  it('KD02-005 หมอ, KD02-008 อ้วน (+2 mill), KD02-006 พ่อจีจ้า, KD02-007 แว่น, KD02-009 เต๋า, KD02-014 สัญญาเลือด, KD02-020 ประตูนรก', () => {
    const s0 = baseState();

    // 1. KD02-007 cannot enter from hand
    const glasses = inst('p1-glasses', 'p1', deckCard('KD02-007'));
    expect(validateAvatarSummonRules(s0, 'p1', glasses, { fromZone: 'hand' })).not.toBeNull();
    expect(validateAvatarSummonRules(s0, 'p1', glasses, { fromZone: 'hell' })).toBeNull();

    // 2. KD02-008 (+2 mill) + KD02-014 สัญญาเลือด (>=5 distinct hell avatars => draw 2)
    const fat = inst('p1-fat', 'p1', deckCard('KD02-008'));
    const bloodPact = inst('p1-pact', 'p1', deckCard('KD02-014'));
    const distinct4 = ['KD02-002', 'KD02-003', 'KD02-004', 'KD02-005'].map((id, i) => inst(`h4-${i}`, 'p1', deckCard(id)));
    const millPool = [
      inst('m1', 'p1', deckCard('KD02-006')), // 5th distinct hell avatar!
      inst('m2', 'p1', deckCard('KD02-010')),
      inst('m3', 'p1', deckCard('KD02-011')),
      inst('m4', 'p1', deckCard('KD02-012')),
      inst('m5', 'p1', deckCard('KD02-013')),
      inst('d1', 'p1', deckCard('PRMO-044')),
      inst('d2', 'p1', deckCard('PRMO-068'))
    ];
    const pactState: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, avatarZone: [fat], hell: distinct4, deck: millPool } }
    };
    const afterPact = executeCardAbility(pactState, 'p1', bloodPact, 'MAGIC_CAST');
    // 3 base + 2 from KD02-008 = 5 milled, then 2 drawn
    expect(afterPact.state.players.p1.hell).toHaveLength(4 + 5);
    expect(afterPact.state.players.p1.hand).toHaveLength(2);

    // 3. KD02-006 พ่อจีจ้า triggers on attack or when attacked -> mill 1, +1 POWER
    const dad = inst('p1-dad', 'p1', deckCard('KD02-006'));
    const dadState: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, avatarZone: [dad], deck: [inst('dm1', 'p1', deckCard('KD02-010'))] } }
    };
    let afterDadAttack = dispatchTriggersForEvent(dadState, {
      type: 'ATTACK_DECLARED', attackerId: dad.instanceId, targetId: 'p2:LIFE', playerId: 'p1', eventId: 'atk-dad'
    });
    while (afterDadAttack.reactionWindow) {
      const next = passReactionPriority(afterDadAttack, afterDadAttack.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      afterDadAttack = next.state;
    }
    expect(afterDadAttack.players.p1.hell).toHaveLength(1);
    expect(calculateNetPower(afterDadAttack.players.p1.avatarZone[0])).toBe(4);

    // 4. KD02-007 แว่น & KD02-009 เต๋า & KD02-014 สัญญาเลือด milled triggers
    const dice = inst('p1-dice', 'p1', deckCard('KD02-009'));
    const pactMilled = inst('p1-pact-m', 'p1', deckCard('KD02-014'));
    const niraInHell = inst('p1-nira-h', 'p1', deckCard('KD02-010'));
    const millTriggerState: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: {
          ...s0.players.p1,
          deck: [dice, inst('p1-d-a', 'p1', deckCard('KD02-011')), inst('p1-d-b', 'p1', deckCard('KD02-012')), glasses],
          hell: [niraInHell]
        },
        p2: {
          ...s0.players.p2,
          deck: [inst('p2-d1', 'p2', deckCard('KD02-010')), inst('p2-d2', 'p2', deckCard('KD02-011'))]
        }
      }
    };
    const afterMillTrig = executeCardAbility(millTriggerState, 'p1', pactMilled, 'MAGIC_CAST');
    expect(afterMillTrig.state.players.p2.hell).toHaveLength(2);
    expect(afterMillTrig.state.pendingModalChoice?.kind).toBe('KD02_007_MILLED');
    const summonedGlasses = resolveModalChoice(afterMillTrig.state, 'p1', 1, afterMillTrig.state.pendingModalChoice!.expectedRevision);
    expect(summonedGlasses.ok).toBe(true);
    if (!summonedGlasses.ok) return;
    expect(summonedGlasses.state.players.p1.avatarZone.some(c => c.instanceId === glasses.instanceId)).toBe(true);

    // 5. KD02-005 หมอ Juti discards 1, mills 3, summons Cost<=4 นรก Avatar
    const doc = inst('p1-doc', 'p1', deckCard('KD02-005'));
    const docDiscard = inst('p1-doc-disc', 'p1', deckCard('KD02-010'));
    const docTarget = inst('p1-doc-t', 'p1', deckCard('KD02-006')); // Cost 4 นรก
    const docState: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: {
          ...s0.players.p1,
          avatarZone: [doc],
          hand: [docDiscard],
          deck: [inst('dd1', 'p1', deckCard('KD02-010')), inst('dd2', 'p1', deckCard('KD02-011')), inst('dd3', 'p1', deckCard('KD02-012'))],
          hell: [docTarget]
        }
      }
    };
    const afterDoc = executeCardAbility(docState, 'p1', doc, 'SUMMON_JUTI');
    expect(afterDoc.state.players.p1.hell.some(c => c.instanceId === docDiscard.instanceId)).toBe(true);
    expect(afterDoc.state.pendingHellChoice).toBeDefined();
    const afterDocHell = resolveHellChoice(afterDoc.state, 'p1', [docTarget.instanceId], afterDoc.state.pendingHellChoice!.expectedRevision);
    expect(afterDocHell.ok).toBe(true);
    if (!afterDocHell.ok) return;
    expect(afterDocHell.state.players.p1.avatarZone.some(c => c.instanceId === docTarget.instanceId)).toBe(true);

    // 6. KD02-020 ประตูนรก discards 1 {Symbol นรก} Avatar from hand to summon "นายนิรยบาล" Cost<=4 from Hell
    const gate = inst('p1-gate', 'p1', deckCard('KD02-020'));
    const gateDiscard = inst('p1-gate-disc', 'p1', deckCard('KD02-008'));
    const gateTarget = inst('p1-gate-t', 'p1', deckCard('KD02-010')); // Cost 1 นายนิรยบาล
    const gateState: GameState = {
      ...s0,
      landMagicZone: gate,
      players: { ...s0.players, p1: { ...s0.players.p1, hand: [gateDiscard], hell: [gateTarget] } }
    };
    const afterGate = activateRegisteredCardTextAbility(gateState, gate.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [gateDiscard.instanceId],
      targetInstanceIds: [gateTarget.instanceId]
    });
    expect(afterGate.ok, afterGate.reason).toBe(true);
    expect(afterGate.state.players.p1.hell.some(c => c.instanceId === gateDiscard.instanceId)).toBe(true);
    expect(afterGate.state.players.p1.avatarZone.some(c => c.instanceId === gateTarget.instanceId)).toBe(true);
  });
});
