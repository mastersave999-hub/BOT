import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { classifyCard } from '../src/engine/hybridMode';
import { activateRegisteredCardTextAbility, parseCardText, toCardTextEffectPlan } from '../src/engine/cardTextAdapter';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { calculateEffectiveSymbol, calculateNetPower } from '../src/engine/layers';
import { getEffectiveCost, moveCardBetweenZones, payGemAndPlayFromHand } from '../src/engine/gameRules';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { executeDrawPhase, finishEndPhaseTurn, transitionGamePhase } from '../src/engine/turnEngine';
import { appendGameEvents } from '../src/engine/gameEvents';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine';
import { passReactionPriority, queueReactionCard } from '../src/engine/reactionEngine';
import { declareCombatAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';

/** Resolves a queued trigger chain by having every player pass priority in order. */
function resolveQueuedTriggers(state: GameState): { state: GameState } {
  let current = state;
  for (const playerId of current.reactionWindow?.priorityOrder ?? []) {
    if (!current.reactionWindow) break;
    const passed = passReactionPriority(current, playerId);
    if (!passed.ok) break;
    current = passed.state;
  }
  return { state: current };
}

const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

/** The โหนกระแส deck list: 27 main-deck + 5 LIFE printIds (32 unique). */
const DECK_PRINT_IDS = [
  'BT01-002', 'BT01-038', 'BT01-039', 'BT02-045', 'BT02-046', 'BT02-060', 'BT03-032',
  'BT04-052', 'BT05-013', 'BT05-039', 'BT05-058', 'BT06-024', 'BT06-037', 'BT07-023',
  'BT07-024', 'BT07-025', 'BT07-026', 'BT07-071', 'BT07-072', 'BT09-057', 'BT12-005',
  'CC01-048', 'KD01-012', 'PRMO-018', 'SD01-006', 'SD01-017', 'SD05-020',
  'BT05-071', 'BT07-075', 'SD03-024', 'SD04-021', 'SD04-022'
];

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

function makeState(playerCount = 2, mode: GameState['mode'] = 'DUEL'): GameState {
  const playerOrder = Array.from({ length: playerCount }, (_value, index) => `p${index + 1}`);
  const players = Object.fromEntries(playerOrder.map((id, index) => {
    const player: GameState['players'][string] = {
      id, name: id, seat: index,
      deck: [], hand: [], lifeDeck: [], avatarZone: [], constructZone: [], magicZone: [],
      hell: [], darkDimension: [], isCritical: false,
      reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
      usedMagicTypesThisTurn: new Set()
    };
    for (let index2 = 0; index2 < 6; index2 += 1) {
      player.deck.push(instance(`${id}-deck-${index2}`, id, { ...deckCard('SD01-006'), name: `${id} Deck ${index2}` }));
      player.lifeDeck.push(instance(`${id}-life-${index2}`, id,
        { ...deckCard('SD01-006'), type: 'Life', name: `${id} LIFE ${index2}` }, { isFaceUp: false }));
    }
    return [id, player];
  }));
  return {
    id: 'deck-auto-hon-krasae',
    mode,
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

function fieldAvatar(state: GameState, playerId: string, instanceId: string, card: Card, overrides: Partial<CardInstance> = {}): CardInstance {
  const avatar = instance(instanceId, playerId, card, overrides);
  state.players[playerId].avatarZone.push(avatar);
  return avatar;
}

describe('โหนกระแส deck: every card is AUTO (VERIFIED_WORKING)', () => {
  it('classifies all 32 unique deck cards VERIFIED_WORKING with no runtime blockers', () => {
    for (const printId of DECK_PRINT_IDS) {
      const card = deckCard(printId);
      const classification = classifyCard(card);
      expect(classification.status, `${printId} ${card.name}: ${classification.reason ?? ''}`).toBe('VERIFIED_WORKING');
    }
  });

  it('parses every effect-bearing deck card without unresolved clauses', () => {
    for (const printId of DECK_PRINT_IDS) {
      const card = deckCard(printId);
      if (!(card.mainEffect ?? '').trim()) continue;
      const parsed = parseCardText(card);
      expect(parsed.status, printId).toBe('PARSED_READY');
      for (const clause of parsed.clauses) expect(clause.unresolved, `${printId}: ${clause.source}`).toEqual([]);
    }
  });
});

describe('โหนกระแส deck: continuous Avatar auras', () => {
  it('BT01-002 ปื้ด เด็กเปรต gains +2 POWER per face-up LIFE card', () => {
    const state = makeState();
    const source = fieldAvatar(state, 'p1', 'p1-puet', deckCard('BT01-002'));
    expect(calculateNetPower(recomputeContinuousEffects(state).players.p1.avatarZone[0])).toBe(0);
    state.players.p1.lifeDeck[0] = { ...state.players.p1.lifeDeck[0], isFaceUp: true };
    state.players.p1.lifeDeck[1] = { ...state.players.p1.lifeDeck[1], isFaceUp: true };
    expect(calculateNetPower(recomputeContinuousEffects(state).players.p1.avatarZone[0])).toBe(4);
    expect(source.card.printId).toBe('BT01-002');
  });

  it('BT03-032 ตั๊กแตนพันธ์ุ X counts as {symbol แมลง} and gains +1 per Insect Avatar', () => {
    const state = makeState();
    const source = fieldAvatar(state, 'p1', 'p1-takatan', deckCard('BT03-032'));
    const recomputed = recomputeContinuousEffects(state);
    expect(calculateEffectiveSymbol(recomputed.players.p1.avatarZone[0])).toContain('แมลง');
    // Alone: the source itself is the only Insect Avatar (+1 from itself via the count aura).
    expect(calculateNetPower(recomputed.players.p1.avatarZone[0])).toBe(3 + 1);
    fieldAvatar(state, 'p1', 'p1-insect-ally', { ...deckCard('BT03-032'), name: 'แมลงพันธุ์บินเร็ว', symbol: 'แมลง' });
    expect(calculateNetPower(recomputeContinuousEffects(state).players.p1.avatarZone[0])).toBe(3 + 2);
  });

  it('BT05-013 ผู้เจริญ นาย grants สามัคคี to our {symbol คน}/{symbol ต้นไม้} Avatars only', () => {
    const state = makeState();
    fieldAvatar(state, 'p1', 'p1-jaroen', deckCard('BT05-013'));
    const human = fieldAvatar(state, 'p1', 'p1-human', { ...deckCard('BT07-026'), name: 'คนธรรมดา', symbol: 'คน' });
    const tree = fieldAvatar(state, 'p1', 'p1-tree', { ...deckCard('BT07-026'), name: 'ต้นไม้ใหญ่', symbol: 'ต้นไม้' });
    const insect = fieldAvatar(state, 'p1', 'p1-insect', { ...deckCard('BT07-026'), name: 'แมลง', symbol: 'แมลง' });
    const recomputed = recomputeContinuousEffects(state);
    expect(recomputed.players.p1.avatarZone.find(card => card.instanceId === human.instanceId)?.grantedKeywords).toContain('สามัคคี');
    expect(recomputed.players.p1.avatarZone.find(card => card.instanceId === tree.instanceId)?.grantedKeywords).toContain('สามัคคี');
    expect(recomputed.players.p1.avatarZone.find(card => card.instanceId === insect.instanceId)?.grantedKeywords ?? []).not.toContain('สามัคคี');
  });

  it('BT05-039 กุมภกรรณ ทดน้ำ weakens every opposing Avatar, including all AD_MUA opponents', () => {
    const duel = makeState(2);
    fieldAvatar(duel, 'p1', 'p1-kumpakarn', deckCard('BT05-039'));
    fieldAvatar(duel, 'p2', 'p2-avatar', deckCard('SD01-006'));
    const duelAfter = recomputeContinuousEffects(duel);
    // POWER floors at 0, so the -1 aura is asserted through the layer modifier.
    expect(duelAfter.players.p2.avatarZone[0].layerModifiers.some(modifier =>
      modifier.layer === 2 && modifier.powerMod === -1)).toBe(true);
    expect(calculateNetPower(duelAfter.players.p1.avatarZone[0])).toBe(3);

    const adMua = makeState(4, 'AD_MUA');
    fieldAvatar(adMua, 'p1', 'p1-kumpakarn', deckCard('BT05-039'));
    for (const opponent of ['p2', 'p3', 'p4']) fieldAvatar(adMua, opponent, `${opponent}-avatar`, deckCard('SD01-006'));
    const adMuaAfter = recomputeContinuousEffects(adMua);
    for (const opponent of ['p2', 'p3', 'p4']) {
      expect(adMuaAfter.players[opponent].avatarZone[0].layerModifiers.some(modifier =>
        modifier.layer === 2 && modifier.powerMod === -1), opponent).toBe(true);
    }
  });

  it('BT07-024/BT07-025/BT07-026 auras live only while "พี่หน่วง" is on our Avatar Zone', () => {
    const state = makeState();
    const lawyer = fieldAvatar(state, 'p1', 'p1-kib', deckCard('BT07-026'));
    const kicker = fieldAvatar(state, 'p1', 'p1-kicker', deckCard('BT07-025'));
    const elephant = fieldAvatar(state, 'p1', 'p1-elephant', deckCard('BT07-024'));
    let recomputed = recomputeContinuousEffects(state);
    // Without พี่หน่วง the named-ally auras stay dormant.
    expect(calculateNetPower(recomputed.players.p1.avatarZone.find(card => card.instanceId === lawyer.instanceId)!)).toBe(2);
    expect(recomputed.players.p1.avatarZone.find(card => card.instanceId === kicker.instanceId)?.grantedKeywords ?? [])
      .not.toContain('เตะไข่');
    fieldAvatar(state, 'p1', 'p1-hnuang', deckCard('BT06-024'));
    recomputed = recomputeContinuousEffects(state);
    expect(calculateNetPower(recomputed.players.p1.avatarZone.find(card => card.instanceId === lawyer.instanceId)!)).toBe(4);
    expect(calculateNetPower(recomputed.players.p1.avatarZone.find(card => card.instanceId === elephant.instanceId)!)).toBe(4 + 1);
    expect(recomputed.players.p1.avatarZone.find(card => card.instanceId === kicker.instanceId)?.grantedKeywords)
      .toContain('เตะไข่');
  });

  it('BT07-071 เสาธง grants ลูกฮึด to every Avatar on our Avatar Zone', () => {
    const state = makeState();
    fieldAvatar(state, 'p1', 'p1-flag', deckCard('BT07-071'));
    const ally = fieldAvatar(state, 'p1', 'p1-ally', deckCard('SD01-006'));
    fieldAvatar(state, 'p2', 'p2-ally', deckCard('SD01-006'));
    const recomputed = recomputeContinuousEffects(state);
    expect(recomputed.players.p1.avatarZone.find(card => card.instanceId === ally.instanceId)?.grantedKeywords)
      .toContain('ลูกฮึด');
    expect(recomputed.players.p2.avatarZone[0].grantedKeywords ?? []).not.toContain('ลูกฮึด');
  });
});

describe('โหนกระแส deck: Constructs', () => {
  it('BT07-072 ยานรายการ costs 0 with "พี่หน่วง" and draws during our End Phase', () => {
    const state = makeState();
    const talkShow = instance('p1-talkshow', 'p1', deckCard('BT07-072'));
    state.players.p1.constructZone.push(talkShow);
    expect(getEffectiveCost(state, 'p1', talkShow)).toBe(3);
    fieldAvatar(state, 'p1', 'p1-hnuang', deckCard('BT06-024'));
    expect(getEffectiveCost(state, 'p1', talkShow)).toBe(0);

    // End Phase draw requires an opposing Avatar inside our Magic Zone.
    state.currentPhase = 'END';
    const handBefore = state.players.p1.hand.length;
    let ended = finishEndPhaseTurn(state);
    expect(ended.players.p1.hand.length).toBe(handBefore);
    const intruder = instance('p1-magic-intruder', 'p2', deckCard('SD01-006'), { controllerId: 'p2' });
    state.players.p1.magicZone.push(intruder);
    ended = finishEndPhaseTurn(state);
    expect(ended.players.p1.hand.length).toBe(handBefore + 1);
  });

  it('BT07-072 activated ability grants โล่มนุษย์ once per turn', () => {
    const state = makeState();
    state.players.p1.constructZone.push(instance('p1-talkshow', 'p1', deckCard('BT07-072')));
    const target = fieldAvatar(state, 'p1', 'p1-ally', deckCard('SD01-006'));
    // The aura recompute registers the printed activated abilities on the field card.
    const registered = recomputeContinuousEffects(state);
    const activated = activateRegisteredCardTextAbility(registered, 'p1-talkshow', 0, { targetInstanceIds: [target.instanceId] });
    expect(activated.ok).toBe(true);
    const granted = activated.ok ? activated.state.players.p1.avatarZone.find(card => card.instanceId === target.instanceId) : undefined;
    const grant = granted?.keywordGrants?.find(entry => entry.keyword === 'โล่มนุษย์');
    expect(grant).toBeDefined();
    expect(grant?.expiresAtTurnNumber).toBeGreaterThan(state.turnNumber);
    const second = activateRegisteredCardTextAbility(activated.ok ? activated.state : state, 'p1-talkshow', 0, { targetInstanceIds: [target.instanceId] });
    expect(second.ok).toBe(false);
    expect(second.reason).toContain('already been used this turn');
  });
});

describe('โหนกระแส deck: Avatar triggers and activated abilities', () => {
  it('BT06-024 พี่หน่วง relocates a target and itself to the Magic Zone once per turn', () => {
    const state = makeState();
    const source = fieldAvatar(state, 'p1', 'p1-hnuang', deckCard('BT06-024'));
    // The printed cost discards two cards from our hand.
    const discard = instance('p1-discard', 'p1', deckCard('SD01-006'));
    const discard2 = instance('p1-discard-2', 'p1', deckCard('SD01-006'));
    state.players.p1.hand.push(discard, discard2);
    const victim = fieldAvatar(state, 'p2', 'p2-victim', deckCard('SD01-006'));
    const registered = recomputeContinuousEffects(state);
    const activated = activateRegisteredCardTextAbility(registered, source.instanceId, 0, {
      costInstanceIds: [discard.instanceId, discard2.instanceId], targetInstanceIds: [victim.instanceId]
    });
    expect(activated.ok).toBe(true);
    const after = activated.ok ? activated.state : state;
    expect(after.players.p1.magicZone.some(card => card.instanceId === victim.instanceId)).toBe(true);
    expect(after.players.p1.magicZone.some(card => card.instanceId === source.instanceId)).toBe(true);
    expect(after.players.p1.hell.some(card => card.instanceId === discard.instanceId)).toBe(true);
    const second = activateRegisteredCardTextAbility(after, source.instanceId, 0, {
      costInstanceIds: [], targetInstanceIds: []
    });
    expect(second.ok).toBe(false);
  });

  it('BT07-023 พี่หน่วง พิธีกรผมสวย searches "ยานรายการ" on summon and shuffles the Deck', () => {
    const state = makeState();
    const source = fieldAvatar(state, 'p1', 'p1-mc', deckCard('BT07-023'));
    const talkShowCard = { ...deckCard('BT07-072'), name: 'ยานรายการ เถียงทันหน่วง' };
    state.players.p1.deck.unshift(instance('p1-deck-talkshow', 'p1', talkShowCard));
    const summoned = appendGameEvents(state, [{
      type: 'AVATAR_SUMMONED', instanceId: source.instanceId, playerId: 'p1',
      eventId: 'deck-test:summon'
    }]);
    const queued = dispatchTriggersForEvent(summoned, summoned.gameEvents!.at(-1)!.event);
    expect(queued.reactionWindow?.chain.some(entry => entry.entryType === 'TRIGGER_ABILITY')).toBe(true);
    const resolved = resolveQueuedTriggers(queued);
    expect(resolved.state.players.p1.hand.some(card => card.card.name.includes('ยานรายการ'))).toBe(true);
    expect(resolved.state.gameEvents?.some(item => item.event.type === 'DECK_SHUFFLED' && item.event.playerId === 'p1')).toBe(true);
  });

  it('BT07-023 last words returns the intruder Avatar from our Magic Zone to its owner', () => {
    const state = makeState();
    const source = fieldAvatar(state, 'p1', 'p1-mc', deckCard('BT07-023'));
    const intruder = instance('p1-magic-intruder', 'p2', deckCard('SD01-006'));
    state.players.p1.magicZone.push(intruder);
    const destroyed = moveCardBetweenZones(state, {
      instanceId: source.instanceId, actorId: 'p1', destination: 'hell', effectMove: true, cause: 'EFFECT'
    });
    expect(destroyed.ok).toBe(true);
    const queued = destroyed.ok ? dispatchTriggersForEvent(destroyed.state, destroyed.state.gameEvents!.at(-1)!.event) : state;
    const resolved = resolveQueuedTriggers(queued);
    expect(resolved.state.players.p2.hand.some(card => card.instanceId === intruder.instanceId)).toBe(true);
    expect(resolved.state.players.p1.magicZone.some(card => card.instanceId === intruder.instanceId)).toBe(false);
  });

  it('BT07-024 คุณเก่งพลังช้าง juti destroys the Avatar in our Magic Zone and empowers itself', () => {
    const state = makeState();
    const source = fieldAvatar(state, 'p1', 'p1-elephant', deckCard('BT07-024'));
    const intruder = instance('p1-magic-intruder', 'p2', deckCard('SD01-006'));
    state.players.p1.magicZone.push(intruder);
    const result = executeCardAbility(state, 'p1', source, 'SUMMON_JUTI', intruder.instanceId);
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    // Destroyed cards go to their owner's Hell; the intruder is owned by p2.
    expect(result.state.players.p2.hell.some(card => card.instanceId === intruder.instanceId)).toBe(true);
    const empowered = result.state.players.p1.avatarZone.find(card => card.instanceId === source.instanceId);
    expect(calculateNetPower(empowered!)).toBe(4 + 3);
  });

  it('BT12-005 ภาคีสะพานเหล็ก grants the summoned Avatar the keyword printed for its Symbol', () => {
    const state = makeState();
    // Summon a Robot Avatar paying with ภาคีสะพานเหล็ก; the bridge grants โล่มนุษย์.
    const robot = { ...deckCard('SD01-006'), printId: 'deck-robot', name: 'หุ่นยนต์ยาม', symbol: 'หุ่นยนต์', cost: 1, gem: 1, gemColor: 'แดง', color: 'แดง' };
    const bridge = instance('p1-bridge', 'p1', deckCard('BT12-005'));
    const summonedCard = instance('p1-robot', 'p1', robot);
    state.players.p1.hand.push(summonedCard, bridge);
    const summoned = payGemAndPlayFromHand(state, 'p1', summonedCard.instanceId, [bridge.instanceId], 1);
    expect(summoned.ok, summoned.ok ? '' : summoned.reason).toBe(true);
    const after = summoned.ok ? summoned.state : state;
    const granted = after.players.p1.avatarZone.find(card => card.instanceId === summonedCard.instanceId);
    expect(granted?.keywordGrants?.some(entry => entry.keyword === 'โล่มนุษย์')).toBe(true);
  });
});

describe('โหนกระแส deck: destruction prevention (สว นาโนแมชชีน)', () => {
  function battleState(): { state: GameState; machine: CardInstance } {
    const state = makeState();
    const machine = fieldAvatar(state, 'p1', 'p1-machine', deckCard('BT06-037'));
    // The printed DESTRUCTION shields register during the continuous recompute.
    return { state: recomputeContinuousEffects(state), machine };
  }

  it('survives battle destruction from an Avatar with POWER less than 10', () => {
    const { state, machine } = battleState();
    const attacker = fieldAvatar(state, 'p2', 'p2-attacker', { ...deckCard('SD01-006'), name: 'นักสู้แข็งแรง', power: 9 });
    state.currentPhase = 'BATTLE';
    state.currentTurnPlayerIndex = 1;
    const declared = declareCombatAttack(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p1', instanceId: machine.instanceId });
    expect(declared).not.toBeNull();
    const result = resolveDeclaredBattle(declared!);
    expect(result.state.players.p1.avatarZone.some(card => card.instanceId === machine.instanceId)).toBe(true);
  });

  it('is destroyed in battle by an Avatar with POWER 10 or more', () => {
    const { state, machine } = battleState();
    const attacker = fieldAvatar(state, 'p2', 'p2-attacker', { ...deckCard('SD01-006'), name: 'ยักษ์ใหญ่', power: 12 });
    state.currentPhase = 'BATTLE';
    state.currentTurnPlayerIndex = 1;
    const declared = declareCombatAttack(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p1', instanceId: machine.instanceId });
    expect(declared).not.toBeNull();
    const result = resolveDeclaredBattle(declared!);
    expect(result.state.players.p1.avatarZone.some(card => card.instanceId === machine.instanceId)).toBe(false);
  });

  it('is not destroyed by Magic-card abilities', () => {
    const { state, machine } = battleState();
    const destroyPlan = toCardTextEffectPlan(parseCardText(deckCard('SD01-017')), 'p2',
      [{ targetInstanceIds: [machine.instanceId] }], state);
    expect(destroyPlan).not.toBeNull();
    const resolved = resolveEffectPlan(state, destroyPlan!);
    expect(resolved.ok).toBe(true);
    expect(resolved.ok ? resolved.state.players.p1.avatarZone.some(card => card.instanceId === machine.instanceId) : false).toBe(true);
  });
});

describe('โหนกระแส deck: Magic cards', () => {
  it('BT01-038 ความเจริญ draws exactly 2 cards', () => {
    const state = makeState();
    const card = instance('p1-prosperity', 'p1', deckCard('BT01-038'));
    state.players.p1.hand.push(card);
    const result = executeCardAbility(state, 'p1', card, 'MAGIC_CAST');
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    expect(result.state.players.p1.hand.length).toBe(3);
    expect(result.state.players.p1.deck.length).toBe(4);
  });

  it('BT02-045 ความกล้าหาญ empowers +4 and destroys the target at End Phase', () => {
    const state = makeState();
    const card = instance('p1-bravery', 'p1', deckCard('BT02-045'));
    state.players.p1.hand.push(card);
    const target = fieldAvatar(state, 'p1', 'p1-ally', deckCard('SD01-006'));
    const result = executeCardAbility(state, 'p1', card, 'MAGIC_CAST', target.instanceId);
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    const empowered = result.state.players.p1.avatarZone.find(item => item.instanceId === target.instanceId);
    expect(calculateNetPower(empowered!)).toBe(4);
    expect(empowered?.destroyAtEndPhase).toBeDefined();
    const ended = finishEndPhaseTurn({ ...result.state, currentPhase: 'END' });
    expect(ended.players.p1.avatarZone.some(item => item.instanceId === target.instanceId)).toBe(false);
    expect(ended.players.p1.hell.some(item => item.instanceId === target.instanceId)).toBe(true);
  });

  it('BT02-046 bounces the opposing Avatar back to hand', () => {
    const state = makeState();
    const card = instance('p1-bounce', 'p1', deckCard('BT02-046'));
    state.players.p1.hand.push(card);
    const target = fieldAvatar(state, 'p2', 'p2-avatar', deckCard('SD01-006'));
    const result = executeCardAbility(state, 'p1', card, 'MAGIC_CAST', target.instanceId);
    expect(result.state.players.p2.hand.some(item => item.instanceId === target.instanceId)).toBe(true);
  });

  it('BT04-052 กลับหลังหัน !!! swaps Cost and POWER until the battle ends', () => {
    const state = makeState();
    const card = instance('p1-swap', 'p1', deckCard('BT04-052'));
    state.players.p1.hand.push(card);
    // Cost 5 / POWER 3 becomes Cost 3 / POWER 5 while the swap is active.
    const target = fieldAvatar(state, 'p2', 'p2-avatar', deckCard('BT03-032'));
    const result = executeCardAbility(state, 'p1', card, 'MAGIC_CAST', target.instanceId);
    const swapped = result.state.players.p2.avatarZone.find(item => item.instanceId === target.instanceId);
    expect(swapped?.layerModifiers.some(modifier => modifier.costSet === 3)).toBe(true);
    expect(calculateNetPower(swapped!)).toBe(5);
  });

  it('BT09-057 ไต้ฝุ่น destroys the opponent Magic Zone card first, else the Land Magic Zone card', () => {
    const withMagicZone = makeState();
    const card = instance('p1-tornado', 'p1', deckCard('BT09-057'));
    withMagicZone.players.p1.hand.push(card);
    const victim = instance('p2-magic-victim', 'p2', deckCard('SD01-006'));
    withMagicZone.players.p2.magicZone.push(victim);
    const result = executeCardAbility(withMagicZone, 'p1', card, 'MAGIC_CAST');
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    expect(result.state.players.p2.hell.some(item => item.instanceId === victim.instanceId)).toBe(true);

    const landOnly = makeState();
    const landCard = instance('p1-tornado', 'p1', deckCard('BT09-057'));
    landOnly.players.p1.hand.push(landCard);
    const land = instance('shared-land', 'p2', deckCard('BT02-060'));
    landOnly.landMagicZone = land;
    const landResult = executeCardAbility(landOnly, 'p1', landCard, 'MAGIC_CAST');
    expect(landResult.state.players.p2.hell.some(item => item.instanceId === land.instanceId)).toBe(true);
    expect(landResult.state.landMagicZone).toBeNull();
  });

  it('PRMO-018 ไอ นีด เมดิก randomly flips one face-up LIFE card face-down', () => {
    const state = makeState();
    const card = instance('p1-medic', 'p1', deckCard('PRMO-018'));
    state.players.p1.hand.push(card);
    state.players.p1.lifeDeck[0] = { ...state.players.p1.lifeDeck[0], isFaceUp: true };
    const result = executeCardAbility(state, 'p1', card, 'MAGIC_CAST');
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    const faceUpCount = result.state.players.p1.lifeDeck.filter(item => item.isFaceUp).length;
    expect(faceUpCount).toBe(0);
  });

  it('SD01-017 อุบัติเหตุ!!! destroys the Avatar that was summoned onto the field', () => {
    const state = makeState();
    const card = instance('p1-accident', 'p1', deckCard('SD01-017'));
    state.players.p1.hand.push(card);
    const summoned = fieldAvatar(state, 'p2', 'p2-summoned', deckCard('SD01-006'));
    // The React answers the summon inside a Reaction Window, targeting the new Avatar.
    state.reactionWindow = {
      id: 'deck-test:accident-window',
      trigger: { type: 'AVATAR_SUMMONED', instanceId: summoned.instanceId, playerId: 'p2' },
      turnOwnerId: 'p1', priorityPlayerId: 'p1', passedPlayerIds: [], priorityOrder: ['p1', 'p2'],
      chain: [], revision: 0
    };
    const queued = queueReactionCard(state, 'p1', card.instanceId, summoned.instanceId);
    expect(queued.ok, queued.ok ? '' : queued.reason).toBe(true);
    const resolved = resolveQueuedTriggers(queued.ok ? queued.state : state);
    expect(resolved.state.players.p2.hell.some(item => item.instanceId === summoned.instanceId)).toBe(true);
  });

  it('SD05-020 ชายจากอนาคต cancels the Magic card waiting to resolve', () => {
    const state = makeState();
    const card = instance('p1-future', 'p1', deckCard('SD05-020'));
    state.players.p1.hand.push(card);
    const pendingCard = instance('p2-pending-magic', 'p2', deckCard('SD01-017'));
    state.players.p2.magicZone.push(pendingCard);
    state.reactionWindow = {
      id: 'deck-test:window',
      trigger: { type: 'MAGIC_PLAYED', actorId: 'p2', sourceInstanceId: pendingCard.instanceId },
      turnOwnerId: 'p1', priorityPlayerId: 'p1', passedPlayerIds: [], priorityOrder: ['p1', 'p2'],
      chain: [], revision: 0,
      pendingAction: { type: 'RESOLVE_MAGIC', actorId: 'p2', sourceCard: pendingCard }
    };
    const result = executeCardAbility(state, 'p1', card, 'MAGIC_CAST');
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    expect(result.state.reactionWindow?.pendingAction).toBeUndefined();
    expect(result.state.gameEvents?.some(item => item.event.type === 'ACTION_CANCELLED' &&
      item.event.targetInstanceId === pendingCard.instanceId)).toBe(true);
  });

  it('BT05-058 อย่าให้มีครั้งที่ 2 cancels the opposing React Magic on the chain', () => {
    const state = makeState();
    const card = instance('p1-nosecond', 'p1', deckCard('BT05-058'));
    state.players.p1.hand.push(card);
    const pendingCard = instance('p2-pending-react', 'p2', deckCard('SD01-017'));
    state.players.p2.magicZone.push(pendingCard);
    state.reactionWindow = {
      id: 'deck-test:window',
      trigger: { type: 'MAGIC_PLAYED', actorId: 'p2', sourceInstanceId: pendingCard.instanceId },
      turnOwnerId: 'p1', priorityPlayerId: 'p1', passedPlayerIds: [], priorityOrder: ['p1', 'p2'],
      chain: [], revision: 0,
      pendingAction: { type: 'RESOLVE_MAGIC', actorId: 'p2', sourceCard: pendingCard }
    };
    const result = executeCardAbility(state, 'p1', card, 'MAGIC_CAST');
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    expect(result.state.reactionWindow?.pendingAction).toBeUndefined();
  });
});

describe('โหนกระแส deck: Land Magic and Modification', () => {
  it('BT02-060 แอสการ์ดคือสถานที่ไม่ใช่ผู้คน gives every Avatar {symbol เทพ} and swaps control once per turn', () => {
    const state = makeState();
    state.landMagicZone = instance('shared-asgard', 'p1', deckCard('BT02-060'));
    fieldAvatar(state, 'p1', 'p1-ally', deckCard('SD01-006'));
    const p2Ally = fieldAvatar(state, 'p2', 'p2-ally', deckCard('SD01-006'));
    // The activated clause only targets a rested opposing Avatar.
    p2Ally.isRested = true;
    const recomputed = recomputeContinuousEffects(state);
    expect(calculateEffectiveSymbol(recomputed.players.p1.avatarZone[0])).toContain('เทพ');
    expect(calculateEffectiveSymbol(recomputed.players.p2.avatarZone[0])).toContain('เทพ');

    const discard = instance('p1-discard', 'p1', deckCard('SD01-006'));
    state.players.p1.hand.push(discard);
    const registered = recomputeContinuousEffects(state);
    const activated = activateRegisteredCardTextAbility(registered, 'shared-asgard', 0, {
      costInstanceIds: [discard.instanceId], targetInstanceIds: ['p2-ally']
    });
    expect(activated.ok).toBe(true);
    const after = activated.ok ? activated.state : state;
    expect(after.players.p1.avatarZone.some(card => card.instanceId === 'p2-ally')).toBe(true);
    const second = activateRegisteredCardTextAbility(after, 'shared-asgard', 0, { costInstanceIds: [], targetInstanceIds: [] });
    expect(second.ok).toBe(false);
  });

  it('CC01-048 น้ำซุปชาบู equips +3 POWER and keeps the host rested through the next Draw Phase', () => {
    const state = makeState();
    const host = fieldAvatar(state, 'p1', 'p1-host', { ...deckCard('SD01-006'), name: 'นักกินชาบู' });
    // The play pipeline attaches the Modification to the host's attachedInstances.
    const soup = instance('p1-soup', 'p1', deckCard('CC01-048'));
    host.attachedInstances.push(soup);
    const equipped = recomputeContinuousEffects(state).players.p1.avatarZone.find(item => item.instanceId === host.instanceId);
    expect(equipped?.attachedInstances.some(item => item.card.printId === 'CC01-048')).toBe(true);
    expect(calculateNetPower(equipped!)).toBe(3);

    // Attacking arms the suppression: the host skips its next wake and stays
    // rested through our next End Phase.
    state.currentPhase = 'BATTLE';
    fieldAvatar(state, 'p2', 'p2-blocker', deckCard('SD01-006'));
    const declared = declareCombatAttack(state, host.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: 'p2-blocker' });
    expect(declared).not.toBeNull();
    const armed = declared!.players.p1.avatarZone.find(item => item.instanceId === host.instanceId)!;
    expect(armed.isRested).toBe(true);
    expect(armed.readySuppressTurn).toBe(state.turnNumber + 2);
    const ended = transitionGamePhase(declared!, 'p1', 'END');
    expect(ended.players.p1.avatarZone.find(item => item.instanceId === host.instanceId)?.isRested).toBe(true);
    const drew = executeDrawPhase({ ...ended, turnNumber: ended.turnNumber + 2, currentTurnPlayerIndex: 0 });
    expect(drew.players.p1.avatarZone.find(item => item.instanceId === host.instanceId)?.isRested).toBe(true);
  });
});

describe('โหนกระแส deck: LIFE cards', () => {
  it('BT05-071 ไม่นะ อู๊ด ! recovers a Normal Magic from our Hell at the next Main Phase', () => {
    const state = makeState();
    const lifeCard = instance('p1-life-ood', 'p1', deckCard('BT05-071'));
    state.players.p1.lifeDeck.push(lifeCard);
    const magicInHell = instance('p1-hell-magic', 'p1', deckCard('BT01-038'));
    state.players.p1.hell.push(magicInHell);
    const result = executeCardAbility(state, 'p1', lifeCard, 'LIFE_FLIP');
    expect(result.logs.join('\n')).not.toContain('ยังไม่รองรับ');
    // The recovery opens an authorized Hell choice; resolving it moves the card.
    const pending = result.state.pendingHellChoice;
    expect(pending?.candidateInstanceIds).toContain(magicInHell.instanceId);
    const chosen = resolveHellChoice(result.state, 'p1', [magicInHell.instanceId], pending!.expectedRevision, 'deck-test:ood-choice');
    expect(chosen.ok).toBe(true);
    expect(chosen.ok ? chosen.state.players.p1.hand.some(item => item.instanceId === magicInHell.instanceId) : false).toBe(true);
  });

  it('BT07-075/SD03-024/SD04-021/SD04-022 each draw 1 card when their LIFE effect resolves', () => {
    for (const printId of ['BT07-075', 'SD03-024', 'SD04-021', 'SD04-022']) {
      const state = makeState();
      const lifeCard = instance(`p1-life-${printId}`, 'p1', deckCard(printId));
      state.players.p1.lifeDeck.push(lifeCard);
      const result = executeCardAbility(state, 'p1', lifeCard, 'LIFE_FLIP');
      expect(result.logs.join('\n'), printId).not.toContain('ยังไม่รองรับ');
      expect(result.state.players.p1.hand.length, printId).toBe(1);
    }
  });
});

describe('โหนกระแส deck: vanilla cards', () => {
  it('ช่างแอร์ดวงซวย (KD01-012 / SD01-006) is vanilla AUTO with no printed effect', () => {
    for (const printId of ['KD01-012', 'SD01-006']) {
      const card = deckCard(printId);
      expect(card.mainEffect ?? '').toBe('');
      expect(classifyCard(card).status).toBe('VERIFIED_WORKING');
    }
  });
});
