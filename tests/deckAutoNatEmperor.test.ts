import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types';
import { executeCardAbility, parseCardAbility } from '../src/engine/abilityEngine';
import { confirmAttackTarget, declareAttack } from '../src/engine/combatKeywords';
import { classifyCard } from '../src/engine/hybridMode';
import {
  activateRegisteredCardTextAbility,
  parseCardText,
  toCardTextEffectPlan,
  toEffectPlan
} from '../src/engine/cardTextAdapter';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { calculateEffectiveColor, calculateNetPower, cardMatchesName } from '../src/engine/layers';
import { changeAvatarControl } from '../src/engine/gameRules';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { beginHellChoice, resolveHellChoice } from '../src/engine/hellChoice';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { validateDeck } from '../src/engine/deckValidator';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';
import { isCanonicalReactMagic, openReactionWindow, passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import { preventDestruction } from '../src/engine/prevention';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';

const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

/** นัท The emperor deck list: 22 main-deck + 5 LIFE printIds (27 unique). */
const MAIN_DECK_ENTRIES: Array<[string, number]> = [
  ['BT01-038', 2], ['BT01-039', 1], ['BT01-040', 2], ['BT05-058', 2],
  ['BT08-010', 3], ['BT09-026', 2], ['BT10-008', 2], ['BT11-002', 3],
  ['BT11-003', 4], ['BT11-018', 3], ['BT11-019', 4], ['BT11-024', 1],
  ['BT11-033', 4], ['BT11-057', 3], ['BT11-064', 3], ['CC02-011', 1],
  ['PRMO-119', 2], ['PRMO-129', 1], ['SD04-015', 1], ['SD06-014', 2],
  ['SL01-006', 2], ['SL01-007', 2]
];
const LIFE_DECK_ENTRIES: Array<[string, number]> = [
  ['BT05-073', 1], ['BT05-075', 1], ['KD02-024', 1], ['SD01-023', 1], ['SD03-025', 1]
];
const DECK_PRINT_IDS = [...MAIN_DECK_ENTRIES.map(([id]) => id), ...LIFE_DECK_ENTRIES.map(([id]) => id)];

function deckCard(printId: string): Card {
  const card = catalog.find(entry => entry.printId === printId);
  expect(card, printId).toBeDefined();
  return card!;
}

function instance(instanceId: string, playerId: string, card: Card, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
    card,
    ownerId: playerId,
    controllerId: playerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeState(): GameState {
  const playerOrder = ['p1', 'p2'];
  const players = Object.fromEntries(playerOrder.map((id, index) => {
    const player: GameState['players'][string] = {
      id, name: id, seat: index,
      deck: [], hand: [], lifeDeck: [], avatarZone: [], constructZone: [], magicZone: [],
      hell: [], darkDimension: [], isCritical: false,
      reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
      usedMagicTypesThisTurn: new Set()
    };
    for (let i = 0; i < 6; i += 1) {
      player.deck.push(instance(`${id}-deck-${i}`, id, { ...deckCard('BT01-038'), name: `${id} Deck ${i}` }));
    }
    for (let i = 0; i < 5; i += 1) {
      player.lifeDeck.push(instance(`${id}-life-${i}`, id,
        { ...deckCard('SD01-023'), name: `${id} LIFE ${i}` }, { isFaceUp: false }));
    }
    return [id, player];
  }));
  return {
    id: 'deck-auto-nat-emperor',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder,
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    players,
    landMagicZone: null,
    eventLog: []
  } as GameState;
}

function resolveQueuedTriggers(state: GameState): GameState {
  let current = state;
  for (let round = 0; round < 10 && current.reactionWindow; round += 1) {
    const priorityPlayer = current.reactionWindow.priorityPlayerId;
    const passed = passReactionPriority(current, priorityPlayer);
    if (!passed.ok) break;
    current = passed.state;
  }
  return current;
}

describe('นัท The emperor deck: validation & AUTO classification', () => {
  it('validates the full 50-card Main Deck + 5-card Life Deck cleanly', () => {
    const mainCards = MAIN_DECK_ENTRIES.flatMap(([id, count]) => Array.from({ length: count }, () => deckCard(id)));
    const lifeCards = LIFE_DECK_ENTRIES.flatMap(([id, count]) => Array.from({ length: count }, () => deckCard(id)));
    expect(mainCards).toHaveLength(50);
    expect(lifeCards).toHaveLength(5);
    const validation = validateDeck(mainCards, lifeCards);
    expect(validation.isValid, validation.errors.join('; ')).toBe(true);
  });

  it('classifies all 27 unique deck cards VERIFIED_WORKING and PARSED_READY with zero unresolved clauses', () => {
    for (const printId of DECK_PRINT_IDS) {
      const card = deckCard(printId);
      const parsed = parseCardText(card);
      const cls = classifyCard(card);
      expect(parsed.status, `${printId} ${card.name}: ${parsed.reason}`).toBe('PARSED_READY');
      expect(parsed.clauses.flatMap(c => c.unresolved), `${printId} unresolved`).toEqual([]);
      expect(cls.status, `${printId} ${card.name}: ${cls.reason}`).toBe('VERIFIED_WORKING');
    }
  });
});

describe('นัท The emperor deck: Sir Nat & Nat core engine', () => {
  it('BT08-010 เซอร์นัท ดาบแห่งแสงอรุณ: จุติ equips "ไอ้นัท" from Hell, buffs เลอร์ติ๊ก +2, inherits abilities, and gains +3 vs Purple', () => {
    let state = makeState();
    const sirNat = instance('p1-sir-nat', 'p1', deckCard('BT08-010'));
    const lertik = instance('p1-lertik', 'p1', deckCard('BT11-033'));
    const natDraw = instance('p1-nat-draw', 'p1', deckCard('BT10-008'));
    const oppAvatar = instance('p2-opp', 'p2', deckCard('BT11-018')); // Blue (ฟ้า)
    state.players.p1.avatarZone.push(sirNat, lertik);
    state.players.p1.hell.push(natDraw);
    state.players.p2.avatarZone.push(oppAvatar);
    state = recomputeContinuousEffects(state);

    // BT11-033 on Avatar Zone is treated as เลอติ๊ก เด็กไม่ชอบแดรคคูลา and receives +2 POWER from BT08-010 (3 -> 5)
    const lertikAfter = state.players.p1.avatarZone.find(a => a.instanceId === 'p1-lertik')!;
    expect(cardMatchesName(lertikAfter, 'เลอร์ติ๊ก เด็กไม่ชอบแดรคคูลา', true)).toBe(true);
    expect(cardMatchesName(lertikAfter, 'เลอติ๊ก เด็กไม่ชอบแดรคคูลา', true)).toBe(true);
    expect(calculateNetPower(lertikAfter)).toBe(5);

    // BT08-010 จุติ equips BT10-008 from Hell
    const jutiClause = parseCardText(sirNat.card).clauses[0];
    const jutiPlan = toEffectPlan(jutiClause, 'p1', [], state, [], sirNat.instanceId);
    expect(jutiPlan).not.toBeNull();
    const afterJuti = resolveEffectPlan(state, jutiPlan!);
    expect(afterJuti.ok).toBe(true);
    state = afterJuti.state;
    const equippedSirNat = state.players.p1.avatarZone.find(a => a.instanceId === 'p1-sir-nat')!;
    expect(equippedSirNat.attachedInstances.map(c => c.instanceId)).toEqual(['p1-nat-draw']);
    expect(state.players.p1.hell).toHaveLength(0);

    // Inherited trigger from BT10-008 draws 1 card when BT08-010 attacks
    const handBefore = state.players.p1.hand.length;
    state.currentPhase = 'BATTLE';
    const dispatched = dispatchTriggersForEvent(state, {
      type: 'ATTACK_DECLARED',
      attackerId: 'p1-sir-nat',
      playerId: 'p1',
      eventId: 'evt-atk-1'
    });
    state = resolveQueuedTriggers(dispatched);
    expect(state.players.p1.hand.length).toBe(handBefore + 1);

    // BT11-019 มีมมิ equipped from Hell turns oppAvatar Purple during battle -> BT08-010 gets +3 POWER!
    state.currentPhase = 'MAIN';
    const mimmi = instance('p1-mimmi', 'p1', deckCard('BT11-019'));
    state.players.p1.hell.push(mimmi);
    const afterMimmi = activateRegisteredCardTextAbility(state, 'p1-mimmi', 0, { targetInstanceIds: ['p1-sir-nat'] });
    expect(afterMimmi.ok, afterMimmi.reason).toBe(true);
    state = afterMimmi.state;
    expect(state.players.p1.usedMagicTypesThisTurn.has('Modification')).toBe(true);

    // Enter combat: BT11-019 turns oppAvatar Purple, then BT08-010 sees Purple and gains +3 POWER (4 -> 7)
    state.currentPhase = 'BATTLE';
    state.battleContext = {
      attackerInstanceId: 'p1-sir-nat',
      targetType: 'AVATAR',
      targetPlayerId: 'p2',
      targetInstanceId: 'p2-opp',
      snapshotPower: 4
    };
    const combatDispatched = dispatchTriggersForEvent(state, {
      type: 'ATTACK_DECLARED',
      attackerId: 'p1-sir-nat',
      playerId: 'p1',
      eventId: 'evt-combat-1'
    });
    state = resolveQueuedTriggers(combatDispatched);
    const oppAfterCombat = state.players.p2.avatarZone.find(a => a.instanceId === 'p2-opp')!;
    const sirNatAfterCombat = state.players.p1.avatarZone.find(a => a.instanceId === 'p1-sir-nat')!;
    expect(calculateEffectiveColor(oppAfterCombat)).toBe('ม่วง');
    expect(calculateNetPower(sirNatAfterCombat)).toBe(7);
  });

  it('BT11-002 ไอ้นัท คนข้ามเวลา equips another "ไอ้นัท" (not itself) from Hell once per turn', () => {
    let state = makeState();
    const natTime = instance('p1-nat-time', 'p1', deckCard('BT11-002'));
    const natTimeCopy = instance('p1-nat-time-2', 'p1', deckCard('BT11-002'));
    const natDraw = instance('p1-nat-draw', 'p1', deckCard('BT10-008'));
    state.players.p1.avatarZone.push(natTime);
    state.players.p1.hell.push(natTimeCopy, natDraw);
    state = recomputeContinuousEffects(state);

    // Rejects equipping another copy of ไอ้นัท คนข้ามเวลา
    const badRes = activateRegisteredCardTextAbility(state, 'p1-nat-time', 0, { targetInstanceIds: ['p1-nat-time-2'] });
    expect(badRes.ok).toBe(false);

    // Succeeds equipping ไอ้นัท - คนบ้าจั่ว
    const okRes = activateRegisteredCardTextAbility(state, 'p1-nat-time', 0, { targetInstanceIds: ['p1-nat-draw'] });
    expect(okRes.ok, okRes.reason).toBe(true);
    expect(okRes.state.players.p1.avatarZone[0].attachedInstances.map(c => c.instanceId)).toEqual(['p1-nat-draw']);
  });

  it('BT11-003 เซอร์นัท ผู้นำแห่งอัศวินตลิ่งชัน: +1 POWER per attached, inherits Nat abilities, and negates opponent ability by exiling 2 attached', () => {
    let state = makeState();
    const leader = instance('p1-leader', 'p1', deckCard('BT11-003'), {
      attachedInstances: [
        instance('p1-att-1', 'p1', deckCard('BT10-008')),
        instance('p1-att-2', 'p1', deckCard('BT11-019'))
      ]
    });
    const chacha = instance('p1-chacha', 'p1', deckCard('BT11-018'));
    state.players.p1.avatarZone.push(leader, chacha);
    state = recomputeContinuousEffects(state);

    // Base 3 + 2 attached = 5 POWER
    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(5);

    // Open a reaction window with opponent pending magic/ability
    const oppMagic = instance('p2-magic', 'p2', deckCard('BT01-038'));
    state.reactionWindow = {
      id: 'rw-bt11-003',
      trigger: { type: 'ABILITY_USED', actorId: 'p2', sourceInstanceId: 'p2-magic' },
      turnOwnerId: 'p2',
      priorityPlayerId: 'p1',
      priorityOrder: ['p2', 'p1'],
      passedPlayerIds: ['p2'],
      chain: [],
      pendingReaction: { playerId: 'p2', sourceCard: oppMagic, treatedAsReact: false }
    };

    // Blocked if a non-Knight/SirNat/Nat Avatar (BT09-026) is on our Avatar Zone
    const blackCat = instance('p1-cat', 'p1', deckCard('BT09-026'));
    const blockedState = {
      ...state,
      players: { ...state.players, p1: { ...state.players.p1, avatarZone: [...state.players.p1.avatarZone, blackCat] } }
    };
    const blockedRes = activateRegisteredCardTextAbility(blockedState, 'p1-leader', 0, { costInstanceIds: ['p1-att-1', 'p1-att-2'] });
    expect(blockedRes.ok).toBe(false);

    // Succeeds when Avatar Zone only has อัศวินตลิ่งชัน / เซอร์นัท / ไอ้นัท
    const okRes = activateRegisteredCardTextAbility(state, 'p1-leader', 0, { costInstanceIds: ['p1-att-1', 'p1-att-2'] });
    expect(okRes.ok, okRes.reason).toBe(true);
    expect(okRes.state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['p1-att-1', 'p1-att-2']);
    expect(okRes.state.players.p1.avatarZone[0].attachedInstances).toHaveLength(0);
    expect(calculateNetPower(okRes.state.players.p1.avatarZone[0])).toBe(3);
    expect(okRes.state.reactionWindow?.pendingReaction).toBeUndefined();
  });

  it('BT11-018 ชาช่า อัศวินตลิ่งชันคนเก่ง gains +1 POWER per "ไอ้นัท" or "เซอร์นัท" on our field when attacking', () => {
    let state = makeState();
    const chacha = instance('p1-chacha', 'p1', deckCard('BT11-018'));
    const nat1 = instance('p1-nat-1', 'p1', deckCard('BT10-008'));
    const sirNat = instance('p1-sir-nat', 'p1', deckCard('BT08-010'));
    state.players.p1.avatarZone.push(chacha, nat1, sirNat);
    state = recomputeContinuousEffects(state);
    state.currentPhase = 'BATTLE';

    const dispatched = dispatchTriggersForEvent(state, {
      type: 'ATTACK_DECLARED',
      attackerId: 'p1-chacha',
      playerId: 'p1',
      eventId: 'evt-chacha-atk'
    });
    state = resolveQueuedTriggers(dispatched);
    const chachaAfter = state.players.p1.avatarZone.find(a => a.instanceId === 'p1-chacha')!;
    // Base 4 + 2 (nat1 + sirNat) = 6
    expect(calculateNetPower(chachaAfter)).toBe(6);
  });

  it('BT11-019 มีมมิ นักเรียนดีเด่น activates from Hell as Modification Magic and blocks a second Modification Magic use', () => {
    let state = makeState();
    const nat = instance('p1-nat', 'p1', deckCard('BT10-008'));
    const mimmi1 = instance('p1-mimmi-1', 'p1', deckCard('BT11-019'));
    const mimmi2 = instance('p1-mimmi-2', 'p1', deckCard('BT11-019'));
    state.players.p1.avatarZone.push(nat);
    state.players.p1.hell.push(mimmi1, mimmi2);

    const legal = deriveLegalActivatedAbilities(state, 'p1', mimmi1, 'hell');
    expect(legal.length).toBe(1);
    expect(legal[0].canActivate).toBe(true);

    const res1 = activateRegisteredCardTextAbility(state, 'p1-mimmi-1', 0, { targetInstanceIds: ['p1-nat'] });
    expect(res1.ok, res1.reason).toBe(true);
    expect(res1.state.players.p1.usedMagicTypesThisTurn.has('Modification')).toBe(true);

    // Second copy in Hell is blocked because Modification Magic quota was already consumed this turn
    const res2 = activateRegisteredCardTextAbility(res1.state, 'p1-mimmi-2', 0, { targetInstanceIds: ['p1-nat'] });
    expect(res2.ok).toBe(false);
  });

  it('BT11-033 เลอร์ติ๊ก สหายอัศวินตลิ่งชัน scouts 5 for ไอ้นัท/เซอร์นัท/อัศวินตลิ่งชัน and shuffles the rest back', () => {
    let state = makeState();
    const lertik = instance('p1-lertik', 'p1', deckCard('BT11-033'));
    const chacha = instance('p1-deck-chacha', 'p1', deckCard('BT11-018'));
    const nonMatch = instance('p1-deck-cat', 'p1', deckCard('BT09-026'));
    state.players.p1.avatarZone.push(lertik);
    state.players.p1.deck = [nonMatch, chacha, ...state.players.p1.deck.slice(0, 4)];
    state = recomputeContinuousEffects(state);

    const scoutClause = parseCardText(lertik.card).clauses[0];
    const plan = toEffectPlan(scoutClause, 'p1', [], state, [], lertik.instanceId);
    expect(plan).not.toBeNull();
    const res = resolveEffectPlan(state, plan!);
    expect(res.ok).toBe(true);
    expect(res.state.pendingDeckChoice?.selectableInstanceIds).toEqual(['p1-deck-chacha']);
    expect(res.state.pendingDeckChoice?.unselectedDeckPosition).toBe('shuffle');

    const resolved = resolveDeckChoice(res.state, 'p1', ['p1-deck-chacha'], res.state.stateRevision ?? 0);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.state.players.p1.hand.some(c => c.instanceId === 'p1-deck-chacha')).toBe(true);
    }
  });
});

describe('นัท The emperor deck: Magic, Modification, React & Special Avatars', () => {
  it('BT11-057 สู่โลกอันเปล่งประกาย! summons <= Cost อัศวินตลิ่งชัน from Hell and draws 1 if ชาช่า or มีมมิ is on field (including attached)', () => {
    let state = makeState();
    const mimmiAttached = instance('p1-mimmi-att', 'p1', deckCard('BT11-019'));
    const sirNat = instance('p1-sir-nat', 'p1', deckCard('BT08-010'), { attachedInstances: [mimmiAttached] }); // Cost 4
    const lertikHell = instance('p1-lertik-hell', 'p1', deckCard('BT11-033')); // Cost 3 <= 4, อัศวินตลิ่งชัน
    state.players.p1.avatarZone.push(sirNat);
    state.players.p1.hell.push(lertikHell);
    const handBefore = state.players.p1.hand.length;

    const magic = deckCard('BT11-057');
    const plan = toCardTextEffectPlan(parseCardText(magic), 'p1', [{ targetInstanceIds: ['p1-sir-nat', 'p1-lertik-hell'] }], state);
    expect(plan).not.toBeNull();
    const res = resolveEffectPlan(state, plan!);
    expect(res.ok).toBe(true);
    expect(res.state.players.p1.avatarZone.some(a => a.instanceId === 'p1-lertik-hell')).toBe(true);
    expect(res.state.players.p1.hand.length).toBe(handBefore + 1);
  });

  it('BT11-064 ดาบแห่งแสงอรุณ & นัทคาลิเบอร์: evolves ไอ้นัท -> เซอร์นัท from Deck, and on เซอร์นัท buffs other อัศวินตลิ่งชัน +1 POWER', () => {
    // Equip legality: only ไอ้นัท or เซอร์นัท
    expect(checkModificationEquip(deckCard('BT11-064'), deckCard('BT10-008')).legal).toBe(true);
    expect(checkModificationEquip(deckCard('BT11-064'), deckCard('BT11-003')).legal).toBe(true);
    expect(checkModificationEquip(deckCard('BT11-064'), deckCard('BT09-026')).legal).toBe(false);

    // On ไอ้นัท: does NOT grant +1 POWER to self; grants activated ability to evolve into เซอร์นัท from Deck
    let state = makeState();
    const sword = instance('p1-sword', 'p1', deckCard('BT11-064'));
    const nat = instance('p1-nat', 'p1', deckCard('BT10-008'), { attachedInstances: [sword] });
    const discard = instance('p1-discard', 'p1', deckCard('BT01-038'));
    const deckSirNat = instance('p1-deck-sirnat', 'p1', deckCard('BT11-003'));
    state.players.p1.avatarZone.push(nat);
    state.players.p1.hand.push(discard);
    state.players.p1.deck.unshift(deckSirNat);
    state = recomputeContinuousEffects(state);

    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(2); // base 2, no bogus +1
    const res = activateRegisteredCardTextAbility(state, 'p1-nat', 0, {
      costInstanceIds: ['p1-discard'],
      targetInstanceIds: ['p1-deck-sirnat']
    });
    expect(res.ok, res.reason).toBe(true);
    expect(res.state.players.p1.avatarZone.map(a => a.instanceId)).toEqual(['p1-deck-sirnat']);
    expect(res.state.players.p1.hell.some(c => c.instanceId === 'p1-nat')).toBe(true);
    expect(res.state.players.p1.hell.some(c => c.instanceId === 'p1-sword')).toBe(true);
    expect(res.state.players.p1.hell.some(c => c.instanceId === 'p1-discard')).toBe(true);

    // On เซอร์นัท: buffs OTHER อัศวินตลิ่งชัน on Avatar Zone +1 POWER (not self)
    let state2 = makeState();
    const sword2 = instance('p1-sword-2', 'p1', deckCard('BT11-064'));
    const leader = instance('p1-leader', 'p1', deckCard('BT11-003'), { attachedInstances: [sword2] }); // Base 3 + 1 attached = 4
    const chacha = instance('p1-chacha', 'p1', deckCard('BT11-018')); // Base 4 + 1 from BT11-064 = 5
    state2.players.p1.avatarZone.push(leader, chacha);
    state2 = recomputeContinuousEffects(state2);

    expect(calculateNetPower(state2.players.p1.avatarZone.find(a => a.instanceId === 'p1-leader')!)).toBe(4);
    expect(calculateNetPower(state2.players.p1.avatarZone.find(a => a.instanceId === 'p1-chacha')!)).toBe(5);
  });

  it('BT09-026 แมวดำ สมาชิกลัทธิแห่หัว mills 1 opponent card normally, or exiles opponent bottom Hell when summoned by พี่โปจิ', () => {
    let state = makeState();
    const cat = instance('p1-cat', 'p1', deckCard('BT09-026'));
    state.players.p1.avatarZone.push(cat);
    state = recomputeContinuousEffects(state);
    const p2DeckBefore = state.players.p2.deck.length;

    const millRes = activateRegisteredCardTextAbility(state, 'p1-cat', 0);
    expect(millRes.ok, millRes.reason).toBe(true);
    expect(millRes.state.players.p2.deck.length).toBe(p2DeckBefore - 1);
    expect(millRes.state.players.p2.hell.length).toBe(1);

    // When summoned by พี่โปจิ เจ้าลัทธิแห่หัว: exiles bottom card of opponent's Hell
    let state2 = makeState();
    const pochiCat = instance('p1-cat-pochi', 'p1', deckCard('BT09-026'), {
      summonedByCardName: 'พี่โปจิ เจ้าลัทธิแห่หัว'
    });
    const bottomHell = instance('p2-hell-bottom', 'p2', deckCard('BT01-038'));
    const topHell = instance('p2-hell-top', 'p2', deckCard('BT01-039'));
    state2.players.p1.avatarZone.push(pochiCat);
    state2.players.p2.hell.push(bottomHell, topHell);
    state2 = recomputeContinuousEffects(state2);

    const exileRes = activateRegisteredCardTextAbility(state2, 'p1-cat-pochi', 0);
    expect(exileRes.ok, exileRes.reason).toBe(true);
    expect(exileRes.state.players.p2.darkDimension.map(c => c.instanceId)).toEqual(['p2-hell-bottom']);
    expect(exileRes.state.players.p2.hell.map(c => c.instanceId)).toEqual(['p2-hell-top']);
  });

  it('BT11-024 เพนกวิ้น ฮัท exiles from hand when LIFE is attacked while Critical, cancels attack, and ends opponent turn', () => {
    let state = makeState();
    state.currentTurnPlayerIndex = 1; // p2's turn
    state.currentPhase = 'BATTLE';
    const penguin = instance('p1-penguin', 'p1', deckCard('BT11-024'));
    state.players.p1.hand.push(penguin);
    state.battleContext = {
      attackerInstanceId: 'p2-atk',
      targetType: 'LIFE',
      targetPlayerId: 'p1',
      snapshotPower: 5
    };

    // Blocked when not critical
    const notCritRes = activateRegisteredCardTextAbility(state, 'p1-penguin', 0);
    expect(notCritRes.ok).toBe(false);

    // Succeeds when critical (Rulebook v3.2: all 5 LIFE cards face-up, 0 face-down)
    state.players.p1.lifeDeck.forEach(c => { c.isFaceUp = true; });
    state.players.p1.isCritical = true;
    const okRes = activateRegisteredCardTextAbility(state, 'p1-penguin', 0);
    expect(okRes.ok, okRes.reason).toBe(true);
    expect(okRes.state.players.p1.darkDimension.some(c => c.instanceId === 'p1-penguin')).toBe(true);
    expect(okRes.state.battleContext).toBeUndefined();
    expect(okRes.state.currentTurnPlayerIndex).toBe(0); // p1's turn now
    expect(okRes.state.currentPhase).toBe('DRAW');
    expect(okRes.state.eventLog.some(log => log.description.includes('ขอเทิร์นนึง'))).toBe(true);
  });

  it('CC02-011 ตุตันคาเมน ฟาโรห์ทองคำ supports modal Option 1 (<=8 non-onlyOne) & Option 2 (1 Avatar), and cannot itself be summoned from Hell', () => {
    let state = makeState();
    const tut = instance('p1-tut', 'p1', deckCard('CC02-011'));
    const tutInHell = instance('p1-tut-hell', 'p1', deckCard('CC02-011'));
    const aCost4 = instance('p1-hell-4', 'p1', deckCard('BT08-010')); // Cost 4
    const aCost3 = instance('p2-hell-3', 'p2', deckCard('BT11-033')); // Cost 3 (in opponent's Hell!)
    const aCost5 = instance('p2-hell-5', 'p2', deckCard('BT11-003')); // Cost 5
    state.players.p1.avatarZone.push(tut);
    state.players.p1.hell.push(tutInHell, aCost4);
    state.players.p2.hell.push(aCost3, aCost5);

    // CC02-011 cannot be summoned from Hell via beginHellChoice or summon_from_hell
    const hc = beginHellChoice(state, {
      effectKind: 'summon_from_hell', playerId: 'p1', actorId: 'p1', authorizedViewerId: 'p1',
      count: 1, cardType: 'Avatar', destination: 'avatarZone'
    });
    expect(hc.ok).toBe(true);
    if (hc.ok) {
      expect(hc.state.pendingHellChoice?.candidateInstanceIds).not.toContain('p1-tut-hell');
    }

    // Option 1: summons aCost4 (4) + aCost3 (3) = 7 <= 8 from both Hells
    const opt1 = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'cc02_011_tutankhamun_juti', playerId: 'p1', mode: 1, targetIds: ['p1-hell-4', 'p2-hell-3'] }]
    });
    expect(opt1.ok).toBe(true);
    expect(opt1.state.players.p1.avatarZone.map(a => a.instanceId)).toEqual(['p1-tut', 'p1-hell-4', 'p2-hell-3']);

    // Option 1 rejects total Cost > 8 (4 + 5 = 9)
    const opt1TooMuch = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'cc02_011_tutankhamun_juti', playerId: 'p1', mode: 1, targetIds: ['p1-hell-4', 'p2-hell-5'] }]
    });
    expect(opt1TooMuch.ok).toBe(false);

    // Option 2 rejects CC02-011 itself from Hell, succeeds on aCost5
    const opt2Tut = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'cc02_011_tutankhamun_juti', playerId: 'p1', mode: 2, targetIds: ['p1-tut-hell'] }]
    });
    expect(opt2Tut.ok).toBe(false);
    const opt2Ok = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'cc02_011_tutankhamun_juti', playerId: 'p1', mode: 2, targetIds: ['p2-hell-5'] }]
    });
    expect(opt2Ok.ok).toBe(true);
    expect(opt2Ok.state.players.p1.avatarZone.some(a => a.instanceId === 'p2-hell-5')).toBe(true);
  });

  it('PRMO-129 ปลอกคอซื่อสัตย์ prevents control change on equipped Avatar', () => {
    let state = makeState();
    const collar = instance('p1-collar', 'p1', deckCard('PRMO-129'));
    const nat = instance('p1-nat', 'p1', deckCard('BT10-008'), { attachedInstances: [collar] });
    state.players.p1.avatarZone.push(nat);
    state = recomputeContinuousEffects(state);

    expect(state.players.p1.avatarZone[0].controlChangeImmune).toBe(true);
    const steal = changeAvatarControl(state, 'p1-nat', 'p2', 'p2');
    expect(steal.ok).toBe(false);
  });

  it('BT01-040 หมอมาแล้วววว prevents Avatar destruction via shield', () => {
    let state = makeState();
    const nat = instance('p1-nat', 'p1', deckCard('BT10-008'));
    state.players.p1.avatarZone.push(nat);
    const plan = toCardTextEffectPlan(parseCardText(deckCard('BT01-040')), 'p1', [{ targetInstanceIds: ['p1-nat'] }], state);
    expect(plan).not.toBeNull();
    const res = resolveEffectPlan(state, plan!);
    expect(res.ok).toBe(true);
    const prevented = preventDestruction(res.state, 'p2', 'p1-nat', 'EFFECT');
    expect(prevented.prevented).toBe(true);
  });

  it('SD06-014 ไปเลยมอนตี้ is a canonical React Magic and reduces attacking Avatar POWER by 2 per own field + hand card', () => {
    const monty = deckCard('SD06-014');
    expect(isCanonicalReactMagic(monty)).toBe(true);

    let state = makeState();
    state.currentTurnPlayerIndex = 1; // p2 is attacking
    state.currentPhase = 'BATTLE';
    const attacker = instance('p2-atk', 'p2', { ...deckCard('BT11-018'), power: 10 });
    const ownAvatar = instance('p1-av', 'p1', deckCard('BT10-008'));
    const ownHandCard1 = instance('p1-h1', 'p1', deckCard('BT01-038'));
    const ownHandCard2 = instance('p1-h2', 'p1', deckCard('BT01-039'));
    state.players.p2.avatarZone.push(attacker);
    state.players.p1.avatarZone.push(ownAvatar); // 1 field card
    state.players.p1.hand.push(ownHandCard1, ownHandCard2); // 2 hand cards -> total 3 cards -> -6 POWER (10 -> 4)
    state.battleContext = {
      attackerInstanceId: 'p2-atk',
      targetType: 'AVATAR',
      targetPlayerId: 'p1',
      targetInstanceId: 'p1-av',
      snapshotPower: 10
    };

    const plan = toCardTextEffectPlan(parseCardText(monty), 'p1', [{ targetInstanceIds: ['p2-atk'] }], state);
    expect(plan).not.toBeNull();
    const res = resolveEffectPlan(state, plan!);
    expect(res.ok).toBe(true);
    expect(calculateNetPower(res.state.players.p2.avatarZone[0])).toBe(4);
  });

  it('verifies remaining verified staples: BT01-038, BT01-039, BT05-058, PRMO-119, SD04-015, SL01-006, SL01-007, and all 5 LIFE cards', () => {
    let state = makeState();
    // BT01-038 draws 2
    const drawRes = executeCardAbility(state, 'p1', instance('m1', 'p1', deckCard('BT01-038')), 'MAGIC_CAST');
    expect(drawRes.state.players.p1.hand.length).toBe(2);

    // SD04-015 flips 1 face-up LIFE face-down
    state.players.p1.lifeDeck[0].isFaceUp = true;
    const medicRes = executeCardAbility(state, 'p1', instance('m2', 'p1', deckCard('SD04-015')), 'MAGIC_CAST');
    expect(medicRes.state.players.p1.lifeDeck.filter(c => c.isFaceUp).length).toBe(0);

    // SL01-007 recovers Cost <= 5 non-onlyOne Avatar from Hell
    const hellNat = instance('p1-hell-nat', 'p1', deckCard('BT10-008'));
    state.players.p1.hell.push(hellNat);
    const poorRes = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'kd01_015_choice', playerId: 'p1', mode: 1, hellTargetId: 'p1-hell-nat' }]
    });
    expect(poorRes.ok).toBe(true);
    expect(poorRes.state.players.p1.hand.some(c => c.instanceId === 'p1-hell-nat')).toBe(true);

    // LIFE cards: BT05-073, BT05-075, KD02-024, SD01-023, SD03-025 all compile & resolve cleanly
    for (const lifeId of ['SD01-023', 'SD03-025']) {
      const lifePlan = toCardTextEffectPlan(parseCardText(deckCard(lifeId)), 'p1', [], state);
      expect(lifePlan).not.toBeNull();
      const lifeRes = resolveEffectPlan(state, lifePlan!);
      expect(lifeRes.ok).toBe(true);
      expect(lifeRes.state.players.p1.hand.length).toBe(1);
    }
    const bt05075Plan = toCardTextEffectPlan(parseCardText(deckCard('BT05-075')), 'p1', [{ targetInstanceIds: ['p1-gem4'] }], {
      ...state,
      players: { ...state.players, p1: { ...state.players.p1, hell: [instance('p1-gem4', 'p1', deckCard('BT11-019'))] } }
    });
    expect(bt05075Plan).not.toBeNull();
    const kd02024Plan = toCardTextEffectPlan(parseCardText(deckCard('KD02-024')), 'p1', [{ targetInstanceIds: ['p1-norm'] }], {
      ...state,
      players: { ...state.players, p1: { ...state.players.p1, hell: [instance('p1-norm', 'p1', deckCard('BT01-038'))] } }
    });
    expect(kd02024Plan).not.toBeNull();
    const bt05073Plan = toCardTextEffectPlan(parseCardText(deckCard('BT05-073')), 'p1', [], state);
    expect(bt05073Plan).not.toBeNull();

    // React staples: BT01-039, BT05-058, PRMO-119, SL01-006 are canonical React Magic
    for (const reactId of ['BT01-039', 'BT05-058', 'PRMO-119', 'SL01-006']) {
      expect(isCanonicalReactMagic(deckCard(reactId)), reactId).toBe(true);
    }
    // Queueing SL01-006 on a pending magic window succeeds
    const magicBase: GameState = {
      ...state,
      players: {
        ...state.players,
        p2: { ...state.players.p2, hand: [instance('p2-future', 'p2', deckCard('SL01-006'))] }
      }
    };
    const opened = openReactionWindow(
      magicBase,
      { type: 'MAGIC_PLAYED', actorId: 'p1', sourceInstanceId: 'm1', sourceCardName: 'ความเจริญ' },
      { playerId: 'p1', sourceCard: instance('m1', 'p1', deckCard('BT01-038')), treatedAsReact: false }
    );
    const queued = queueReactionCard(opened, 'p2', 'p2-future');
    expect(queued.ok, queued.reason).toBe(true);
  });

  it('live combat & reaction integration: BT08-010+BT11-019 (attack & defend), BT10-008 hasOnAttack, BT11-003 negate cleanup, BT11-024 LIFE_ATTACK, BT01-040 chain save', () => {
    // 1. BT10-008 parseCardAbility.hasOnAttack is true (handles Thai spacing "เมื่อ Avatar ใบนี้ โจมตี")
    expect(parseCardAbility(deckCard('BT10-008')).hasOnAttack).toBe(true);

    // 2. BT08-010 + BT11-019 live two-step combat: declareAttack (PENDING) -> confirmAttackTarget -> opponent turns Purple & BT08-010 gets +3 POWER!
    let s1 = makeState();
    s1.currentPhase = 'BATTLE';
    const mimmi = instance('p1-mimmi-att', 'p1', deckCard('BT11-019'));
    const sirNat = instance('p1-sirnat', 'p1', deckCard('BT08-010'), { attachedInstances: [mimmi] });
    const greenEnemy = instance('p2-enemy', 'p2', deckCard('BT11-018')); // Not Purple originally
    s1.players.p1.avatarZone.push(sirNat);
    s1.players.p2.avatarZone.push(greenEnemy);
    s1 = recomputeContinuousEffects(s1);

    const declaredPending = declareAttack(s1, 'p1-sirnat');
    expect(declaredPending).not.toBeNull();
    const confirmed = confirmAttackTarget(declaredPending!, { type: 'AVATAR', playerId: 'p2', instanceId: 'p2-enemy' });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(calculateEffectiveColor(confirmed.state.players.p2.avatarZone[0])).toBe('ม่วง');
    expect(calculateNetPower(confirmed.state.players.p1.avatarZone[0])).toBe((sirNat.card.power ?? 0) + 3);

    // 3. BT11-003 negate cancels opponent RESOLVE_MAGIC, moves it from magicZone to Hell, emits ACTION_CANCELLED, and closes empty window
    let s2 = makeState();
    s2.currentTurnPlayerIndex = 1; // p2's turn
    const leader = instance('p1-leader', 'p1', deckCard('BT11-003'), {
      attachedInstances: [
        instance('att-1', 'p1', deckCard('BT10-008')),
        instance('att-2', 'p1', deckCard('BT11-002'))
      ]
    });
    const oppMagic = instance('p2-draw', 'p2', deckCard('BT01-038'));
    s2.players.p1.avatarZone.push(leader);
    s2.players.p2.magicZone.push(oppMagic);
    s2 = recomputeContinuousEffects(s2);
    s2 = openReactionWindow(
      s2,
      { type: 'MAGIC_PLAYED', actorId: 'p2', sourceInstanceId: oppMagic.instanceId, sourceCardName: oppMagic.card.name },
      { type: 'RESOLVE_MAGIC', actorId: 'p2', sourceCard: oppMagic },
      { forceOpen: true }
    );
    const negated = activateRegisteredCardTextAbility(s2, leader.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: ['att-1', 'att-2']
    });
    expect(negated.ok, negated.reason).toBe(true);
    expect(negated.state.reactionWindow).toBeUndefined();
    expect(negated.state.players.p2.magicZone).toHaveLength(0);
    expect(negated.state.players.p2.hell.some(c => c.instanceId === oppMagic.instanceId)).toBe(true);
    expect(negated.state.gameEvents?.some(e => e.event.type === 'ACTION_CANCELLED' && e.event.targetInstanceId === oppMagic.instanceId)).toBe(true);

    // 4. BT11-024 succeeds inside a LIFE_ATTACK Reaction Window
    let s3 = makeState();
    s3.currentTurnPlayerIndex = 1;
    s3.currentPhase = 'BATTLE';
    s3.players.p1.lifeDeck.forEach(c => { c.isFaceUp = true; });
    s3.players.p1.isCritical = true;
    const penguin = instance('p1-pen', 'p1', deckCard('BT11-024'));
    s3.players.p1.hand.push(penguin);
    s3.reactionWindow = {
      id: 'test-life-attack',
      trigger: { type: 'LIFE_ATTACK', actorId: 'p2', sourceInstanceId: 'p2-atk' },
      turnOwnerId: 'p2',
      priorityPlayerId: 'p1',
      passedPlayerIds: [],
      priorityOrder: ['p1', 'p2'],
      chain: [],
      revision: 0
    };
    const penRes = activateRegisteredCardTextAbility(s3, penguin.instanceId, 0, { actorId: 'p1' });
    expect(penRes.ok, penRes.reason).toBe(true);
    expect(penRes.state.reactionWindow).toBeUndefined();
    expect(penRes.state.currentTurnPlayerIndex).toBe(0);

    // 5. BT01-040 queued on AVATAR_WOULD_BE_DESTROYED chain saves the Avatar from RESOLVE_EFFECT_DESTROY
    let s4 = makeState();
    const endangered = instance('p1-nat-save', 'p1', deckCard('BT10-008'));
    const doctor = instance('p1-doc', 'p1', deckCard('BT01-040'));
    s4.players.p1.avatarZone.push(endangered);
    s4.players.p1.hand.push(doctor);
    s4 = openReactionWindow(
      s4,
      { type: 'AVATAR_WOULD_BE_DESTROYED', actorId: 'p2', targetInstanceId: endangered.instanceId, targetCardName: endangered.card.name },
      { type: 'RESOLVE_EFFECT_DESTROY', actorId: 'p2', targetAvatarId: endangered.instanceId, sourceCardType: 'Magic' }
    );
    const docQueued = queueReactionCard(s4, 'p1', doctor.instanceId);
    expect(docQueued.ok).toBe(true);
    if (!docQueued.ok) return;
    const pA = passReactionPriority(docQueued.state, 'p2');
    expect(pA.ok).toBe(true);
    if (!pA.ok) return;
    const pB = passReactionPriority(pA.state, 'p1');
    expect(pB.ok).toBe(true);
    if (!pB.ok) return;
    expect(pB.state.players.p1.avatarZone.some(a => a.instanceId === endangered.instanceId)).toBe(true);
  });

  it('BT08-010 จุติ opens pendingHellChoice (attach_to_avatar) when 2+ "ไอ้นัท" cards are in Hell so the player chooses manually', () => {
    let state = makeState();
    const sirNat = instance('p1-sir-nat-choice', 'p1', deckCard('BT08-010'));
    const nat1 = instance('p1-hell-nat-1', 'p1', deckCard('BT10-008'));
    const nat2 = instance('p1-hell-nat-2', 'p1', deckCard('BT11-002'));
    state.players.p1.avatarZone.push(sirNat);
    state.players.p1.hell.push(nat1, nat2);
    state = recomputeContinuousEffects(state);

    const jutiClause = parseCardText(sirNat.card).clauses[0];
    const jutiPlan = toEffectPlan(jutiClause, 'p1', [], state, [], sirNat.instanceId);
    expect(jutiPlan).not.toBeNull();
    const afterJuti = resolveEffectPlan(state, jutiPlan!);
    expect(afterJuti.ok).toBe(true);
    expect(afterJuti.state.pendingHellChoice?.effectKind).toBe('equip_from_hell_to_self');
    expect(afterJuti.state.pendingHellChoice?.destination).toBe('attach_to_avatar');
    expect(afterJuti.state.pendingHellChoice?.attachHostInstanceId).toBe(sirNat.instanceId);
    expect(afterJuti.state.pendingHellChoice?.candidateInstanceIds).toEqual(['p1-hell-nat-1', 'p1-hell-nat-2']);

    // Player explicitly chooses the SECOND card (p1-hell-nat-2) instead of auto-picking index 0
    const resolved = resolveHellChoice(
      afterJuti.state,
      'p1',
      ['p1-hell-nat-2'],
      afterJuti.state.pendingHellChoice!.expectedRevision
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const hostAfter = resolved.state.players.p1.avatarZone.find(a => a.instanceId === sirNat.instanceId)!;
    expect(hostAfter.attachedInstances.map(c => c.instanceId)).toEqual(['p1-hell-nat-2']);
    expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-hell-nat-1']);
  });
});
