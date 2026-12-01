import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types';
import { executeCardAbility, recomputeContinuousAuras } from '../src/engine/abilityEngine';
import { classifyCard, deckViolatesAutoStrict } from '../src/engine/hybridMode';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { calculateEffectiveSymbol, calculateNetPower, cardMatchesName } from '../src/engine/layers';
import { moveCardBetweenZones, validateAvatarSummonRules } from '../src/engine/gameRules';
import { isCardAbilitiesBlanked } from '../src/engine/continuousEffects';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { openReactionWindow, passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';

const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

const VIRUS_DETECTIVE_MAIN_DECK: Array<{ printId: string; count: number }> = [
  { printId: 'APFD-002', count: 2 },
  { printId: 'BT06-030-SCR', count: 1 },
  { printId: 'BT09-030-SCR', count: 3 },
  { printId: 'BT09-031-SCR', count: 2 },
  { printId: 'BT11-020', count: 4 },
  { printId: 'BT11-021', count: 4 },
  { printId: 'BT11-022-SCR', count: 4 },
  { printId: 'BT11-059', count: 3 },
  { printId: 'BT11-060', count: 2 },
  { printId: 'BT11-069', count: 1 },
  { printId: 'CC01-029-SCR', count: 1 },
  { printId: 'KD01-015', count: 2 },
  { printId: 'KD02-002-SCR', count: 4 },
  { printId: 'KD02-003', count: 2 },
  { printId: 'KD02-009', count: 1 },
  { printId: 'KD02-012', count: 1 },
  { printId: 'KD02-014-SCR', count: 3 },
  { printId: 'KD02-020-SCR', count: 2 },
  { printId: 'PRMO-002', count: 3 },
  { printId: 'PRMO-003', count: 1 },
  { printId: 'PRMO-046', count: 2 },
  { printId: 'SL02-007', count: 2 }
];

const VIRUS_DETECTIVE_LIFE_DECK = ['BT01-051', 'BT05-071', 'BT05-075', 'BT08-070', 'KD02-023'];

function deckCard(printId: string): Card {
  const baseId = printId.replace(/-SCR$/, '');
  const card = catalog.find(entry => entry.printId === printId) ?? catalog.find(entry => entry.printId === baseId);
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
    id: 'virus-detective-test',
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

describe('Virus Detective Deck (ไวรัสสายสืบ) AUTO support', () => {
  it('classifies all 27 unique deck cards as VERIFIED_WORKING and passes strict AUTO check', () => {
    const uniqueIds = [
      ...VIRUS_DETECTIVE_MAIN_DECK.map(e => e.printId),
      ...VIRUS_DETECTIVE_LIFE_DECK
    ];
    expect(uniqueIds).toHaveLength(27);
    for (const printId of uniqueIds) {
      const card = deckCard(printId);
      const classification = classifyCard(card);
      expect(classification.status, `${printId} (${card.name}): ${classification.reason ?? ''}`).toBe('VERIFIED_WORKING');
    }
    const expandedMain = VIRUS_DETECTIVE_MAIN_DECK.flatMap(entry =>
      Array.from({ length: entry.count }, () => deckCard(entry.printId))
    );
    const expandedLife = VIRUS_DETECTIVE_LIFE_DECK.map(deckCard);
    expect(expandedMain).toHaveLength(50);
    expect(expandedLife).toHaveLength(5);
    expect(deckViolatesAutoStrict([...expandedMain, ...expandedLife])).toBeNull();
  });

  it('CC01-029 นายนิรยบาล แว่น blocks hand summon and opens modal summon when milled', () => {
    const s0 = baseState();
    const glasses = inst('cc-glasses', 'p1', deckCard('CC01-029-SCR'));
    expect(validateAvatarSummonRules(s0, 'p1', glasses, { fromZone: 'hand' })).not.toBeNull();

    const pact = inst('p1-pact', 'p1', deckCard('KD02-014-SCR'));
    const state: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, deck: [glasses, inst('d2', 'p1', deckCard('KD02-012')), inst('d3', 'p1', deckCard('KD02-003'))] } }
    };
    const afterPact = executeCardAbility(state, 'p1', pact, 'MAGIC_CAST');
    expect(afterPact.state.pendingModalChoice?.kind).toBe('KD02_007_MILLED');
    const chosen = resolveModalChoice(afterPact.state, 'p1', 1, afterPact.state.pendingModalChoice!.expectedRevision);
    expect(chosen.ok).toBe(true);
    if (!chosen.ok) return;
    expect(chosen.state.players.p1.avatarZone.some(c => c.instanceId === glasses.instanceId)).toBe(true);
  });

  it('BT06-030 อาม่อน No.7 auto-summons on mill and returns to bottom of Deck when destroyed', () => {
    const s0 = baseState();
    const amon = inst('p1-amon', 'p1', deckCard('BT06-030-SCR'));
    const pact = inst('p1-pact', 'p1', deckCard('KD02-014-SCR'));
    const deckTail = inst('p1-tail', 'p1', deckCard('KD02-012'));
    const state: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, deck: [amon, inst('d2', 'p1', deckCard('KD02-003')), inst('d3', 'p1', deckCard('KD02-002-SCR')), deckTail] }
      }
    };
    const afterMill = executeCardAbility(state, 'p1', pact, 'MAGIC_CAST');
    expect(afterMill.state.players.p1.avatarZone.some(c => c.instanceId === amon.instanceId)).toBe(true);

    const destroyed = moveCardBetweenZones(afterMill.state, {
      instanceId: amon.instanceId,
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(destroyed.ok).toBe(true);
    expect(destroyed.state.players.p1.hell.some(c => c.instanceId === amon.instanceId)).toBe(false);
    expect(destroyed.state.players.p1.deck.at(-1)?.instanceId).toBe(amon.instanceId);
  });

  it('BT11-020/021/022 Virus core: exile on Virus mill, Last Words / Summon / Attack effects, and Dark Dimension self-summon', () => {
    const s0 = baseState();

    // 1. BT11-020 บลาสเตอร์ Last Words: both mill 2 -> Virus milled exiles self; >=3 Avatars milled summons up to 2 distinct-name Virus from darkDimension
    const blaster = inst('p1-blaster', 'p1', deckCard('BT11-020'));
    const vMilled1 = inst('v-m1', 'p1', deckCard('BT11-021')); // milled by Virus -> exiled to darkDimension!
    const vMilled2 = inst('v-m2', 'p1', deckCard('BT11-022-SCR')); // milled by Virus -> exiled to darkDimension!
    const oppMilled1 = inst('o-m1', 'p2', deckCard('KD02-012'));
    const oppMilled2 = inst('o-m2', 'p2', deckCard('KD02-003'));
    const stateBlaster: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, hell: [blaster], deck: [vMilled1, vMilled2] },
        p2: { ...s0.players.p2, deck: [oppMilled1, oppMilled2] }
      }
    };
    const afterBlaster = executeCardAbility(stateBlaster, 'p1', blaster, 'LAST_WORDS');
    // Both vMilled1 (Trojan) and vMilled2 (Creeper) were exiled to darkDimension, then immediately summoned back as 2 distinct-name Viruses!
    expect(afterBlaster.state.players.p1.avatarZone.map(c => c.instanceId).sort()).toEqual(['v-m1', 'v-m2']);

    // 2. BT11-021 โทรจัน Summon: both mill 3, >=4 Avatars -> opp -2 POWER, own Virus +2 POWER
    const trojan = inst('p1-trojan', 'p1', deckCard('BT11-021'));
    const oppTarget = inst('p2-tgt', 'p2', { ...deckCard('KD02-012'), power: 5 });
    const stateTrojan: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: {
          ...s0.players.p1,
          avatarZone: [trojan],
          deck: [inst('t1', 'p1', deckCard('BT11-020')), inst('t2', 'p1', deckCard('KD02-003')), inst('t3', 'p1', deckCard('KD02-012'))]
        },
        p2: {
          ...s0.players.p2,
          avatarZone: [oppTarget],
          deck: [inst('ot1', 'p2', deckCard('KD02-003')), inst('ot2', 'p2', deckCard('KD02-012')), inst('ot3', 'p2', deckCard('KD02-014-SCR'))]
        }
      }
    };
    const afterTrojan = executeCardAbility(stateTrojan, 'p1', trojan, 'SUMMON_JUTI');
    expect(calculateNetPower(afterTrojan.state.players.p2.avatarZone[0])).toBe(3); // 5 - 2
    expect(calculateNetPower(afterTrojan.state.players.p1.avatarZone[0])).toBe(5); // 3 + 2
    // t1 (BT11-020) was milled by Trojan ("ไวรัส") -> banished to darkDimension!
    expect(afterTrojan.state.players.p1.darkDimension.some(c => c.instanceId === 't1')).toBe(true);

    // 3. BT11-022 ครีปเปอร์ Attack: both mill 3, >=4 Avatars -> blank opponent Avatar & set POWER 0
    const creeper = inst('p1-creeper', 'p1', deckCard('BT11-022-SCR'));
    const oppBoss = inst('p2-boss', 'p2', { ...deckCard('KD02-012'), power: 7 });
    const stateCreeper: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: {
          ...s0.players.p1,
          avatarZone: [creeper],
          deck: [inst('c1', 'p1', deckCard('KD02-003')), inst('c2', 'p1', deckCard('KD02-012')), inst('c3', 'p1', deckCard('KD02-002-SCR'))]
        },
        p2: {
          ...s0.players.p2,
          avatarZone: [oppBoss],
          deck: [inst('oc1', 'p2', deckCard('KD02-003')), inst('oc2', 'p2', deckCard('KD02-012')), inst('oc3', 'p2', deckCard('KD02-014-SCR'))]
        }
      }
    };
    let afterCreeper = dispatchTriggersForEvent(stateCreeper, {
      type: 'ATTACK_DECLARED', attackerId: creeper.instanceId, targetId: oppBoss.instanceId, playerId: 'p1', eventId: 'atk-creep'
    });
    while (afterCreeper.reactionWindow) {
      const next = passReactionPriority(afterCreeper, afterCreeper.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      afterCreeper = next.state;
    }
    const blankedBoss = afterCreeper.players.p2.avatarZone[0];
    expect(isCardAbilitiesBlanked(blankedBoss, afterCreeper.turnNumber)).toBe(true);
    expect(calculateNetPower(blankedBoss)).toBe(0);

    // 4. Shared Dark Dimension self-summon (5+ Virus in darkDimension, discard 2 from hand)
    const darkViruses = [
      inst('dv1', 'p1', deckCard('BT11-020')),
      inst('dv2', 'p1', deckCard('BT11-021')),
      inst('dv3', 'p1', deckCard('BT11-022-SCR')),
      inst('dv4', 'p1', deckCard('BT11-020')),
      inst('dv5', 'p1', deckCard('BT11-021'))
    ];
    const h1 = inst('dh1', 'p1', deckCard('KD02-012'));
    const h2 = inst('dh2', 'p1', deckCard('KD02-003'));
    const darkState: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, darkDimension: darkViruses, hand: [h1, h2] } }
    };
    const legalDark = deriveLegalActivatedAbilities(darkState, 'p1', darkViruses[2], 'darkDimension');
    expect(legalDark[0]?.canActivate).toBe(true);
    const summonedDark = activateRegisteredCardTextAbility(darkState, darkViruses[2].instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [h1.instanceId, h2.instanceId]
    });
    expect(summonedDark.ok, summonedDark.reason).toBe(true);
    expect(summonedDark.state.players.p1.avatarZone.some(c => c.instanceId === 'dv3')).toBe(true);
    expect(summonedDark.state.players.p1.hand).toHaveLength(0);
  });

  it('BT11-059 อินสตอล บึ้มทั้งไดรฟ์, BT11-060 ไฮแจ็ค ไฮรีเทิร์น, BT11-069 มัลแวร์โซน', () => {
    const s0 = baseState();

    // BT11-059: banish 2 Virus from Hell -> if 5+ Virus in darkDimension, summon 1 Virus from darkDimension
    const install = inst('p1-inst', 'p1', deckCard('BT11-059'));
    const hv1 = inst('hv1', 'p1', deckCard('BT11-020'));
    const hv2 = inst('hv2', 'p1', deckCard('BT11-021'));
    const existingDark = [
      inst('ed1', 'p1', deckCard('BT11-022-SCR')),
      inst('ed2', 'p1', deckCard('BT11-020')),
      inst('ed3', 'p1', deckCard('BT11-021'))
    ];
    const installState: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, hell: [hv1, hv2], darkDimension: existingDark } }
    };
    const afterInstall = executeCardAbility(installState, 'p1', install, 'MAGIC_CAST');
    expect(afterInstall.state.players.p1.hell).toHaveLength(0);
    expect(afterInstall.state.players.p1.avatarZone).toHaveLength(1);
    expect(afterInstall.state.players.p1.darkDimension).toHaveLength(4);

    // BT11-060 React: banish 1 Virus from Hell -> set attacking opponent Avatar POWER to 0 until end of battle
    const attacker = inst('p2-atk', 'p2', { ...deckCard('KD02-012'), power: 8 });
    const hijack = inst('p1-hijack', 'p1', deckCard('BT11-060'));
    const hellVirus = inst('p1-hv', 'p1', deckCard('BT11-020'));
    const reactState: GameState = {
      ...s0,
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, hand: [hijack], hell: [hellVirus] },
        p2: { ...s0.players.p2, avatarZone: [attacker] }
      }
    };
    const rw = openReactionWindow(reactState, { type: 'ATTACK_DECLARED', actorId: 'p2', sourceInstanceId: attacker.instanceId });
    const queued = queueReactionCard(rw, 'p1', hijack.instanceId);
    expect(queued.ok, queued.ok ? '' : queued.reason).toBe(true);
    if (!queued.ok) return;
    let cur = queued.state;
    while (cur.reactionWindow) {
      const next = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      cur = next.state;
    }
    expect(cur.players.p1.darkDimension.some(c => c.instanceId === hellVirus.instanceId)).toBe(true);
    expect(calculateNetPower(cur.players.p2.avatarZone[0])).toBe(0);

    // BT11-069 Land: once/turn banish 1 Virus from Hell -> opponent mills 1
    const malware = inst('p1-mw', 'p1', deckCard('BT11-069'));
    const hv3 = inst('p1-hv3', 'p1', deckCard('BT11-021'));
    const oppDeckCard = inst('p2-dk1', 'p2', deckCard('KD02-012'));
    const landState: GameState = {
      ...s0,
      landMagicZone: malware,
      players: {
        ...s0.players,
        p1: { ...s0.players.p1, hell: [hv3] },
        p2: { ...s0.players.p2, deck: [oppDeckCard] }
      }
    };
    const afterMalware = activateRegisteredCardTextAbility(landState, malware.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [hv3.instanceId]
    });
    expect(afterMalware.ok, afterMalware.reason).toBe(true);
    expect(afterMalware.state.players.p1.darkDimension.some(c => c.instanceId === hv3.instanceId)).toBe(true);
    expect(afterMalware.state.players.p2.hell.some(c => c.instanceId === oppDeckCard.instanceId)).toBe(true);
  });

  it('BT09-030 ลาพิเน่ โพลีกอน & BT09-031 ลูเซเน่ โพลีกอน: symbol/name rules, Hell activate, Magic copy, and continuous POWER aura', () => {
    const s0 = baseState();
    const lapine = inst('p1-lapine', 'p1', deckCard('BT09-030-SCR'));
    const lucene = inst('p1-lucene', 'p1', deckCard('BT09-031-SCR'));

    // Rule texts: Lapine also has symbol สัตว์วิเศษ; Lucene also counts as "จอมเวทย์"
    expect(calculateEffectiveSymbol(lapine)).toContain('สัตว์วิเศษ');
    expect(cardMatchesName(lucene, 'จอมเวทย์')).toBe(true);

    // BT09-030 activate from Hell: banish self, mill 3, draw 1, summon milled Lucene to Avatar Zone
    const drawCard = inst('p1-draw', 'p1', deckCard('KD02-012'));
    const lapineState: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: {
          ...s0.players.p1,
          hell: [lapine],
          deck: [lucene, inst('m2', 'p1', deckCard('KD02-003')), inst('m3', 'p1', deckCard('KD02-002-SCR')), drawCard]
        }
      }
    };
    const afterLapine = activateRegisteredCardTextAbility(lapineState, lapine.instanceId, 0, { actorId: 'p1' });
    expect(afterLapine.ok, afterLapine.reason).toBe(true);
    expect(afterLapine.state.players.p1.darkDimension.some(c => c.instanceId === lapine.instanceId)).toBe(true);
    expect(afterLapine.state.players.p1.hand.some(c => c.instanceId === drawCard.instanceId)).toBe(true);
    expect(afterLapine.state.players.p1.avatarZone.some(c => c.instanceId === lucene.instanceId)).toBe(true);

    // BT09-031 continuous POWER aura: +2 when another โพลีกอน is on Avatar Zone
    const auraState: GameState = {
      ...s0,
      players: { ...s0.players, p1: { ...s0.players.p1, avatarZone: [lucene, lapine] } }
    };
    const recomputed = recomputeContinuousAuras(auraState);
    expect(calculateNetPower(recomputed.players.p1.avatarZone[0])).toBe(5); // 3 + 2

    // BT09-031 once/turn: discard 1 from hand, banish Normal Magic from Hell (not Only #1), execute its ability
    const discardFodder = inst('p1-disc', 'p1', deckCard('KD02-012'));
    const bloodPactInHell = inst('p1-bp', 'p1', deckCard('KD02-014-SCR'));
    const copyState: GameState = {
      ...s0,
      players: {
        ...s0.players,
        p1: {
          ...s0.players.p1,
          avatarZone: [lucene],
          hand: [discardFodder],
          hell: [bloodPactInHell],
          deck: [
            inst('cd1', 'p1', deckCard('KD02-003')),
            inst('cd2', 'p1', deckCard('KD02-012')),
            inst('cd3', 'p1', deckCard('KD02-002-SCR')),
            inst('cd4', 'p1', deckCard('PRMO-002'))
          ]
        }
      }
    };
    const afterCopy = activateRegisteredCardTextAbility(copyState, lucene.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [discardFodder.instanceId],
      targetInstanceIds: [bloodPactInHell.instanceId]
    });
    expect(afterCopy.ok, afterCopy.reason).toBe(true);
    expect(afterCopy.state.players.p1.darkDimension.some(c => c.instanceId === bloodPactInHell.instanceId)).toBe(true);
    expect(afterCopy.state.players.p1.usedMagicTypesThisTurn.has('Normal')).toBe(true);
    // Copied KD02-014 milled 3 and drew 1 (cd4)
    expect(afterCopy.state.players.p1.hand.some(c => c.instanceId === 'cd4')).toBe(true);
  });
});
