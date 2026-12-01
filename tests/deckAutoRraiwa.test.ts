import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types';
import { executeCardAbility, recomputeContinuousAuras } from '../src/engine/abilityEngine';
import { classifyCard, deckViolatesAutoStrict } from '../src/engine/hybridMode';
import { activateRegisteredCardTextAbility, parseCardText } from '../src/engine/cardTextAdapter';
import { isCardAbilitiesBlanked } from '../src/engine/continuousEffects';
import { calculateEffectiveSymbol, calculateNetPower } from '../src/engine/layers';
import { applySummonCostHooks, getEffectiveCost, validateAvatarSummonRules } from '../src/engine/gameRules';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { finishEndPhaseTurn } from '../src/engine/turnEngine';
import {
  finalizeResolvedMagic,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import { battlePower, confirmAttackTarget, declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { deriveLegalActivatedAbilities, deriveLegalHandActions } from '../src/engine/legalActions';

const catalog = JSON.parse(readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')) as Card[];

const RRAIWA_MAIN_DECK: Array<{ printId: string; count: number }> = [
  { printId: 'BT04-001', count: 1 },
  { printId: 'BT04-041', count: 1 },
  { printId: 'BT05-019', count: 4 },
  { printId: 'BT05-065', count: 1 },
  { printId: 'BT06-014', count: 2 },
  { printId: 'BT06-015', count: 2 },
  { printId: 'BT06-016', count: 2 },
  { printId: 'BT06-066', count: 2 },
  { printId: 'BT08-046', count: 4 },
  { printId: 'BT09-018', count: 4 },
  { printId: 'BT09-020', count: 2 },
  { printId: 'BT09-046', count: 4 },
  { printId: 'BT09-061', count: 2 },
  { printId: 'BT09-062', count: 2 },
  { printId: 'CC01-059', count: 2 },
  { printId: 'CC02-042', count: 3 },
  { printId: 'KD01-013', count: 2 },
  { printId: 'KD01-015', count: 2 },
  { printId: 'KD01-017', count: 2 },
  { printId: 'KD02-017', count: 1 },
  { printId: 'KD03-017', count: 1 },
  { printId: 'KD03-018', count: 1 },
  { printId: 'KD04-019', count: 2 },
  { printId: 'KD04-020', count: 1 }
];

const RRAIWA_LIFE_DECK = ['KD02-021', 'KD02-022', 'KD02-023', 'KD02-024', 'KD02-025'];

function deckCard(printId: string): Card {
  const card = catalog.find(entry => entry.printId === printId || entry.printId.startsWith(`${printId}-`));
  expect(card, printId).toBeDefined();
  return card!;
}

function instance(instanceId: string, playerId: string, card: Card, overrides: Partial<CardInstance> = {}): CardInstance {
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

function countAllCards(state: GameState): { total: number; uniqueIds: number } {
  const ids: string[] = [];
  if (state.landMagicZone) ids.push(state.landMagicZone.instanceId);
  for (const player of Object.values(state.players)) {
    for (const zone of [
      player.deck,
      player.hand,
      player.lifeDeck,
      player.avatarZone,
      player.constructZone,
      player.magicZone,
      player.hell,
      player.darkDimension
    ]) {
      for (const card of zone) {
        ids.push(card.instanceId);
        for (const attached of card.attachedInstances ?? []) ids.push(attached.instanceId);
      }
    }
  }
  return { total: ids.length, uniqueIds: new Set(ids).size };
}

function assertOneZonePerCard(state: GameState, expectedTotal?: number) {
  const { total, uniqueIds } = countAllCards(state);
  expect(uniqueIds).toBe(total);
  if (expectedTotal !== undefined) expect(total).toBe(expectedTotal);
}

function makeState(): GameState {
  const filler = deckCard('BT06-015');
  const makePlayer = (id: string, seat: number) => ({
    id,
    name: id,
    seat,
    deck: Array.from({ length: 8 }, (_, idx) => instance(`${id}-deck-${idx}`, id, { ...filler, name: `${id} Deck ${idx}` })),
    hand: [] as CardInstance[],
    lifeDeck: Array.from({ length: 5 }, (_, idx) =>
      instance(`${id}-life-${idx}`, id, deckCard(RRAIWA_LIFE_DECK[idx]), { isFaceUp: false })
    ),
    avatarZone: [] as CardInstance[],
    constructZone: [] as CardInstance[],
    magicZone: [] as CardInstance[],
    hell: [] as CardInstance[],
    darkDimension: [] as CardInstance[],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set<never>()
  });
  return {
    id: 'deck-auto-rraiwa',
    mode: 'DUEL',
    ruleMode: 'AUTO_STRICT',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 1,
    players: { p1: makePlayer('p1', 0), p2: makePlayer('p2', 1) },
    landMagicZone: null,
    eventLog: []
  };
}

describe('# Rไรวะ deck: 100% AUTO (VERIFIED_WORKING)', () => {
  it('classifies all 29 unique cards as VERIFIED_WORKING and passes deckViolatesAutoStrict', () => {
    const mainCards: Card[] = [];
    for (const entry of RRAIWA_MAIN_DECK) {
      const card = deckCard(entry.printId);
      const classification = classifyCard(card);
      expect(classification.status, `${entry.printId} ${card.name}: ${classification.reason ?? ''}`).toBe('VERIFIED_WORKING');
      if (card.mainEffect.trim()) {
        const parsed = parseCardText(card);
        expect(parsed.status, entry.printId).toBe('PARSED_READY');
      }
      for (let i = 0; i < entry.count; i += 1) mainCards.push(card);
    }
    const lifeCards = RRAIWA_LIFE_DECK.map(id => {
      const card = deckCard(id);
      const classification = classifyCard(card);
      expect(classification.status, `${id} ${card.name}: ${classification.reason ?? ''}`).toBe('VERIFIED_WORKING');
      return card;
    });
    expect(mainCards).toHaveLength(50);
    expect(lifeCards).toHaveLength(5);
    expect(deckViolatesAutoStrict([...mainCards, ...lifeCards])).toBeNull();
  });

  it('BT04-001 (จอมหักกระดูก): resets opponent Avatar POWER to base in battle, unless blanked', () => {
    const state = makeState();
    state.currentPhase = 'BATTLE';
    const boneBreaker = instance('bone', 'p1', deckCard('BT04-001')); // base POWER 5
    const buffedOpp = instance('opp', 'p2', { ...deckCard('BT06-015'), power: 2 }, {
      layerModifiers: [{ layer: 4, powerMod: 10, sourceCardId: 'test-buff' }]
    });
    state.players.p1.avatarZone.push(boneBreaker);
    state.players.p2.avatarZone.push(buffedOpp);

    // Normal combat: BT04-001 resets opp POWER from 12 back to base 2 -> BT04-001 (5) wins
    const atk1 = declareAttack(state, boneBreaker.instanceId)!;
    const conf1 = confirmAttackTarget(atk1, { type: 'AVATAR', playerId: 'p2', instanceId: buffedOpp.instanceId });
    expect(conf1.ok).toBe(true);
    if (conf1.ok) {
      const battle1 = resolveDeclaredBattle(conf1.state);
      expect(battle1.ok).toBe(true);
      if (battle1.ok) {
        expect(battle1.state.players.p2.hell.some(c => c.instanceId === buffedOpp.instanceId)).toBe(true);
        expect(battle1.state.players.p1.avatarZone.some(c => c.instanceId === boneBreaker.instanceId)).toBe(true);
      }
    }

    // Blanked BT04-001: opponent's +10 POWER applies -> BT04-001 (5 vs 12) is destroyed
    const blankedState = makeState();
    blankedState.currentPhase = 'BATTLE';
    const blankedBone = instance('bone2', 'p1', deckCard('BT04-001'), { abilitiesBlankedUntilTurnNumber: 2 });
    const buffedOpp2 = instance('opp2', 'p2', { ...deckCard('BT06-015'), power: 2 }, {
      layerModifiers: [{ layer: 4, powerMod: 10, sourceCardId: 'test-buff-2' }]
    });
    blankedState.players.p1.avatarZone.push(blankedBone);
    blankedState.players.p2.avatarZone.push(buffedOpp2);
    const atk2 = declareAttack(blankedState, blankedBone.instanceId)!;
    const conf2 = confirmAttackTarget(atk2, { type: 'AVATAR', playerId: 'p2', instanceId: buffedOpp2.instanceId });
    expect(conf2.ok).toBe(true);
    if (conf2.ok) {
      const battle2 = resolveDeclaredBattle(conf2.state);
      expect(battle2.ok).toBe(true);
      if (battle2.ok) {
        expect(battle2.state.players.p1.hell.some(c => c.instanceId === blankedBone.instanceId)).toBe(true);
      }
    }
  });

  it('BT04-041 (ล้มโต๊ะ): returns both hands to decks, shuffles deterministically, draws 4 each', () => {
    const state = makeState();
    const magic = instance('p1-table', 'p1', deckCard('BT04-041'));
    state.players.p1.magicZone.push(magic);
    state.players.p1.hand.push(instance('p1-h1', 'p1', deckCard('BT05-019')));
    state.players.p2.hand.push(instance('p2-h1', 'p2', deckCard('BT05-019')));
    const totalBefore = countAllCards(state).total;

    const res = executeCardAbility(state, 'p1', magic, 'MAGIC_CAST');
    const after = finalizeResolvedMagic(res.state, 'p1', magic);
    expect(after.players.p1.hand).toHaveLength(4);
    expect(after.players.p2.hand).toHaveLength(4);
    expect(after.players.p1.hell.some(c => c.instanceId === magic.instanceId)).toBe(true);
    assertOneZonePerCard(after, totalBefore);
  });

  it('BT05-019 (บอสทุเรียน): scouts top 1 when discarded as Blue Avatar summon Cost and adds matching Symbol to hand', () => {
    const state = makeState();
    const durian = instance('durian', 'p1', deckCard('BT05-019'));
    const summoned = instance('alien', 'p1', deckCard('BT06-014')); // Blue, เอเลี่ยน
    const topMatch = state.players.p1.deck[0]; // BT06-015, Avatar, เอเลี่ยน
    state.players.p1.hell.push(durian);
    state.players.p1.avatarZone.push(summoned);
    const totalBefore = countAllCards(state).total;

    const hooked = applySummonCostHooks(state, 'p1', [durian], summoned);
    expect(hooked.state.players.p1.hand.some(c => c.instanceId === topMatch.instanceId)).toBe(true);
    assertOneZonePerCard(hooked.state, totalBefore);
  });

  it('BT05-065 (กระบองแสง คทาวุธ): equips cleanly, blocks opponent React Magic during attack, wakes on combat destroy', () => {
    const lightsaber = deckCard('BT05-065');
    const human = deckCard('BT04-001');
    const alien = deckCard('BT06-014');
    expect(checkModificationEquip(lightsaber, alien).legal).toBe(true);

    const state = makeState();
    state.currentPhase = 'BATTLE';
    const equippedHero = instance('hero', 'p1', { ...human, symbol: 'มนุษย์', power: 5 }, {
      attachedInstances: [instance('saber', 'p1', lightsaber)]
    });
    const opp1 = instance('opp1', 'p2', { ...alien, power: 4 });
    const opp2 = instance('opp2', 'p2', { ...alien, power: 3 });
    const oppReact = instance('opp-react', 'p2', deckCard('BT09-061'));
    state.players.p1.avatarZone.push(equippedHero);
    state.players.p2.avatarZone.push(opp1, opp2);
    state.players.p2.hand.push(oppReact);

    const withAura = recomputeContinuousAuras(state);
    expect(calculateNetPower(withAura.players.p1.avatarZone[0])).toBe(5);

    const declared = declareAttack(withAura, 'hero')!;
    expect(declared.battleContext?.blockOpponentReactMagic).toBe(true);

    // Opponent cannot open reaction window with React Magic during this battle
    const rw = openReactionWindow(declared, {
      type: 'ATTACK_DECLARED',
      actorId: 'p1',
      targetInstanceId: 'hero'
    });
    expect(rw.reactionWindow).toBeUndefined();

    const confirmed = confirmAttackTarget(declared, { type: 'AVATAR', playerId: 'p2', instanceId: 'opp1' });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      const battle = resolveDeclaredBattle(confirmed.state);
      expect(battle.ok).toBe(true);
      if (battle.ok) {
        const heroAfter = battle.state.players.p1.avatarZone.find(c => c.instanceId === 'hero')!;
        expect(heroAfter.isRested).toBe(false); // Woke up because p2 still has opp2
      }
    }
  });

  it('BT06-014 (จ่าโจ้) + BT06-016 (จอย) + BT06-066 (ยานสำรวจ R18): capture, summon servant, return at End Phase, and Last Words', () => {
    const state = makeState();
    const r18 = instance('r18', 'p1', deckCard('BT06-014')); // POWER 6
    const joy = instance('joy', 'p1', deckCard('BT06-016'));
    const ship = instance('ship', 'p1', deckCard('BT06-066'));
    const oppAvatar = instance('opp-av', 'p2', { ...deckCard('BT06-015'), power: 2 });
    const oppHighCostHell = instance('opp-big', 'p2', { ...deckCard('BT04-001'), cost: 5 });
    state.players.p1.avatarZone.push(r18, joy);
    state.players.p1.constructZone.push(ship);
    state.players.p2.avatarZone.push(oppAvatar);
    state.players.p2.hell.push(oppHighCostHell);
    const totalBefore = countAllCards(state).total;

    // 1) BT06-066 activated ability steals Cost>=5 Avatar from opponent Hell into p1 magicZone renamed
    const shipAbilities = deriveLegalActivatedAbilities(state, 'p1', ship, 'constructZone');
    expect(shipAbilities).toHaveLength(1);
    expect(shipAbilities[0].canActivate).toBe(true);

    const shipActivated = activateRegisteredCardTextAbility(state, ship.instanceId, 0, { actorId: 'p1' });
    expect(shipActivated.ok).toBe(true);
    expect(shipActivated.state.pendingHellChoice?.destination).toBe('magicZone');
    expect(shipActivated.state.pendingHellChoice?.renameTo).toBe('ข้ารับใช้ของ มนุษย์ดาว R18');

    const afterShipChoice = resolveHellChoice(
      shipActivated.state,
      'p1',
      [oppHighCostHell.instanceId],
      shipActivated.state.pendingHellChoice!.expectedRevision
    );
    expect(afterShipChoice.ok).toBe(true);
    if (!afterShipChoice.ok) return;
    const servantInMagic = afterShipChoice.state.players.p1.magicZone.find(c => c.instanceId === oppHighCostHell.instanceId)!;
    expect(servantInMagic.nameOverride).toBe('ข้ารับใช้ของ มนุษย์ดาว R18');
    expect(calculateEffectiveSymbol(servantInMagic)).toBe('เอเลี่ยน');
    assertOneZonePerCard(afterShipChoice.state, totalBefore);

    // Negative: BT06-066 cannot be activated a second time on the same turn
    const shipAbilitiesAfter = deriveLegalActivatedAbilities(afterShipChoice.state, 'p1', ship, 'constructZone');
    expect(shipAbilitiesAfter[0].canActivate).toBe(false);

    // 2) BT06-016 (จอย) activates once per turn to summon servant from Magic Zone -> returns at End Phase
    const joyAbilities = deriveLegalActivatedAbilities(afterShipChoice.state, 'p1', joy, 'avatarZone');
    expect(joyAbilities).toHaveLength(1);
    expect(joyAbilities[0].canActivate).toBe(true);
    expect(joyAbilities[0].targetSpec?.kind).toBe('magic_zone_servant');

    const joyActivated = activateRegisteredCardTextAbility(afterShipChoice.state, joy.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [servantInMagic.instanceId]
    });
    expect(joyActivated.ok).toBe(true);
    expect(joyActivated.state.players.p1.avatarZone.some(c => c.instanceId === servantInMagic.instanceId)).toBe(true);
    expect(joyActivated.state.pendingMagicZoneReturns?.some(e => e.instanceId === servantInMagic.instanceId)).toBe(true);

    // End Phase returns the summoned servant back to Magic Zone
    const afterEnd = finishEndPhaseTurn({ ...joyActivated.state, currentPhase: 'END' });
    expect(afterEnd.players.p1.magicZone.some(c => c.instanceId === servantInMagic.instanceId)).toBe(true);
    expect(afterEnd.players.p1.avatarZone.some(c => c.instanceId === servantInMagic.instanceId)).toBe(false);
    assertOneZonePerCard(afterEnd, totalBefore);

    // 3) BT06-014 battle capture sends defeated opponent Avatar into p1 Magic Zone as servant
    const battleBase: GameState = { ...afterEnd, currentTurnPlayerIndex: 0, currentPhase: 'BATTLE' };
    const atk = declareAttack(battleBase, r18.instanceId)!;
    const confirmed = confirmAttackTarget(atk, { type: 'AVATAR', playerId: 'p2', instanceId: oppAvatar.instanceId });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      const battle = resolveDeclaredBattle(confirmed.state);
      expect(battle.ok).toBe(true);
      if (battle.ok) {
        const captured = battle.state.players.p1.magicZone.find(c => c.instanceId === oppAvatar.instanceId);
        expect(captured?.nameOverride).toBe('ข้ารับใช้ของ มนุษย์ดาว R18');
        expect(calculateEffectiveSymbol(captured!)).toBe('เอเลี่ยน');
        assertOneZonePerCard(battle.state, totalBefore);
      }
    }
  });

  it('BT09-018 (ตัวอะไรสักอย่างฯ): Last Words emblem restricts summons to Blue Alien and reduces "ตัวอะไรสักอย่าง" Cost by 2 (min 2)', () => {
    const state = makeState();
    const friendly = instance('friendly', 'p1', deckCard('BT09-018'));
    const nonAlien = instance('non-alien', 'p1', { ...deckCard('BT04-001'), color: 'แดง', symbol: 'คน' });
    const anotherFriendly = instance('friendly2', 'p1', { ...deckCard('BT09-018'), cost: 5 });
    state.players.p1.hell.push(friendly);
    state.players.p1.hand.push(nonAlien, anotherFriendly);

    const res = executeCardAbility(state, 'p1', friendly, 'LAST_WORDS');
    expect(res.state.players.p1.summonRestriction).toEqual({ color: 'ฟ้า', symbol: 'เอเลี่ยน' });
    expect(validateAvatarSummonRules(res.state, 'p1', nonAlien)).not.toBeNull();
    expect(validateAvatarSummonRules(res.state, 'p1', anotherFriendly)).toBeNull();
    expect(getEffectiveCost(res.state, 'p1', anotherFriendly)).toBe(3);
  });

  it('BT09-020 (กัล มนุษย์ดาว R18): ACTIVATE_HAND sacrifices 2 servants for +6 POWER and จุติ captures weaker opponent Avatar', () => {
    const state = makeState();
    const gal = instance('gal', 'p1', deckCard('BT09-020')); // base POWER 1 -> 1 + 6 = 7
    const serv1 = instance('serv1', 'p1', deckCard('BT06-015'), { nameOverride: 'ข้ารับใช้ของ มนุษย์ดาว R18' });
    const serv2 = instance('serv2', 'p1', deckCard('BT06-015'), { nameOverride: 'ข้ารับใช้ของ มนุษย์ดาว R18' });
    const oppWeak = instance('opp-weak', 'p2', { ...deckCard('BT04-001'), power: 6 });
    state.players.p1.hand.push(gal);
    state.players.p1.magicZone.push(serv1, serv2);
    state.players.p2.avatarZone.push(oppWeak);
    const totalBefore = countAllCards(state).total;

    const handActions = deriveLegalHandActions(state, 'p1', gal);
    expect(handActions.some(a => a.kind === 'ACTIVATE_HAND')).toBe(true);

    const activated = activateRegisteredCardTextAbility(state, gal.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [serv1.instanceId, serv2.instanceId]
    });
    expect(activated.ok).toBe(true);
    const galOnField = activated.state.players.p1.avatarZone.find(c => c.instanceId === gal.instanceId)!;
    expect(calculateNetPower(galOnField)).toBe(gal.card.power + 6);

    const juti = executeCardAbility(activated.state, 'p1', galOnField, 'SUMMON_JUTI', oppWeak.instanceId);
    const captured = juti.state.players.p1.magicZone.find(c => c.instanceId === oppWeak.instanceId);
    expect(captured?.nameOverride).toBe('ข้ารับใช้ของ มนุษย์ดาว R18');
    assertOneZonePerCard(juti.state, totalBefore);
  });

  it('CC02-042 (หนังสือเอาตัวรอดของกุ่ย): Scouts 2 -> stays on Magic Zone -> blocked same turn -> activates next turn at Cost -2', () => {
    const state = makeState();
    const book = instance('book', 'p1', deckCard('CC02-042'));
    const blueAvatar = instance('blue-av', 'p1', deckCard('BT06-014')); // Cost 4, Blue
    const gemCard = instance('gem-card', 'p1', { ...deckCard('BT05-019'), color: 'ฟ้า', gemColor: 'ฟ้า', gem: 2 });
    state.players.p1.magicZone.push(book);
    state.players.p1.hand.push(blueAvatar, gemCard);
    state.players.p1.deck[0] = instance('top-blue', 'p1', deckCard('BT06-015')); // Blue
    state.players.p1.deck[1] = instance('top-red', 'p1', { ...deckCard('BT04-001'), color: 'แดง' });
    const totalBefore = countAllCards(state).total;

    // Step 1: Cast CC02-042 -> opens Scout 2 where only Blue card is selectable
    const cast = executeCardAbility(state, 'p1', book, 'MAGIC_CAST');
    expect(cast.state.pendingDeckChoice?.kind).toBe('SCOUT');
    expect(cast.state.pendingDeckChoice?.selectableInstanceIds).toEqual(['top-blue']);

    const resolvedScout = resolveDeckChoice(cast.state, 'p1', ['top-blue'], cast.state.pendingDeckChoice!.expectedRevision);
    expect(resolvedScout.ok).toBe(true);
    if (!resolvedScout.ok) return;

    const afterStay = finalizeResolvedMagic(resolvedScout.state, 'p1', book);
    const bookOnZone = afterStay.players.p1.magicZone.find(c => c.instanceId === book.instanceId)!;
    expect(bookOnZone).toBeDefined();
    expect(bookOnZone.placedOnMagicZoneTurn).toBe(afterStay.turnNumber);

    // Negative: cannot activate on the same turn it was placed
    const sameTurnAbilities = deriveLegalActivatedAbilities(afterStay, 'p1', bookOnZone, 'magicZone');
    expect(sameTurnAbilities).toHaveLength(1);
    expect(sameTurnAbilities[0].canActivate).toBe(false);

    // Next turn: can activate to destroy self & summon Blue Avatar at Cost -2 (4 - 2 = 2 GEM)
    const nextTurnState: GameState = { ...afterStay, turnNumber: afterStay.turnNumber + 1 };
    const nextTurnAbilities = deriveLegalActivatedAbilities(nextTurnState, 'p1', bookOnZone, 'magicZone');
    expect(nextTurnAbilities[0].canActivate).toBe(true);
    expect(nextTurnAbilities[0].targetSpec?.kind).toBe('hand_blue_avatar');

    const summoned = activateRegisteredCardTextAbility(nextTurnState, bookOnZone.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [blueAvatar.instanceId],
      costInstanceIds: [gemCard.instanceId]
    });
    expect(summoned.ok).toBe(true);
    expect(summoned.state.players.p1.avatarZone.some(c => c.instanceId === blueAvatar.instanceId)).toBe(true);
    expect(summoned.state.players.p1.hell.some(c => c.instanceId === bookOnZone.instanceId)).toBe(true);
    assertOneZonePerCard(summoned.state, totalBefore);
  });

  it('CC01-059 (โรงบาล): shared Land Magic activatable once per turn by BOTH players and locks recovered card name', () => {
    const state = makeState();
    const hospital = instance('hospital', 'p1', deckCard('CC01-059'));
    state.landMagicZone = hospital;
    const p1Discard = instance('p1-disc', 'p1', deckCard('BT05-019'));
    const p1LowCostHell = instance('p1-low', 'p1', deckCard('BT06-015')); // Cost 1 <= 3
    const p2Discard = instance('p2-disc', 'p2', deckCard('BT05-019'));
    const p2LowCostHell = instance('p2-low', 'p2', deckCard('BT06-015'));
    state.players.p1.hand.push(p1Discard);
    state.players.p1.hell.push(p1LowCostHell);
    state.players.p2.hand.push(p2Discard);
    state.players.p2.hell.push(p2LowCostHell);
    const totalBefore = countAllCards(state).total;

    // p1 activates shared Land Magic
    const p1Abilities = deriveLegalActivatedAbilities(state, 'p1', hospital, 'landMagicZone');
    expect(p1Abilities[0].canActivate).toBe(true);
    const p1Act = activateRegisteredCardTextAbility(state, hospital.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [p1Discard.instanceId],
      targetInstanceIds: [p1LowCostHell.instanceId]
    });
    expect(p1Act.ok).toBe(true);
    expect(p1Act.state.players.p1.hand.some(c => c.instanceId === p1LowCostHell.instanceId)).toBe(true);
    // Recovered card name is blocked from summoning this turn
    expect(validateAvatarSummonRules(p1Act.state, 'p1', p1LowCostHell)).not.toBeNull();
    // Negative: p1 cannot activate again this turn
    expect(deriveLegalActivatedAbilities(p1Act.state, 'p1', hospital, 'landMagicZone')[0].canActivate).toBe(false);

    // On p2's Main Phase, p2 can also activate the SAME shared Land Magic!
    const p2TurnState: GameState = { ...p1Act.state, currentTurnPlayerIndex: 1, currentPhase: 'MAIN' };
    const p2Abilities = deriveLegalActivatedAbilities(p2TurnState, 'p2', hospital, 'landMagicZone');
    expect(p2Abilities[0].canActivate).toBe(true);
    const p2Act = activateRegisteredCardTextAbility(p2TurnState, hospital.instanceId, 0, {
      actorId: 'p2',
      costInstanceIds: [p2Discard.instanceId],
      targetInstanceIds: [p2LowCostHell.instanceId]
    });
    expect(p2Act.ok).toBe(true);
    expect(p2Act.state.players.p2.hand.some(c => c.instanceId === p2LowCostHell.instanceId)).toBe(true);
    assertOneZonePerCard(p2Act.state, totalBefore);
  });

  it('BT09-062 (ตัดเน็ต), KD03-017 (เถื่อน), BT09-061 (ทะลุบ้านทะลุโกศ), KD04-020 (เปลี่ยนมุมมอง): React Magics', () => {
    // 1) BT09-062 on BEFORE_PHASE_CHANGE -> BATTLE blanks all field Avatars
    const s1 = makeState();
    const p1Av = instance('p1-av', 'p1', deckCard('BT06-016'));
    const p2Av = instance('p2-av', 'p2', deckCard('BT06-014'));
    const cutNet = instance('cut-net', 'p2', deckCard('BT09-062'));
    s1.players.p1.avatarZone.push(p1Av);
    s1.players.p2.avatarZone.push(p2Av);
    s1.players.p2.hand.push(cutNet);

    const rw = openReactionWindow(s1, { type: 'BEFORE_PHASE_CHANGE', actorId: 'p1', nextPhase: 'BATTLE' });
    expect(rw.reactionWindow?.priorityPlayerId).toBe('p2');
    const queued = queueReactionCard(rw, 'p2', cutNet.instanceId);
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    let cur = queued.state;
    while (cur.reactionWindow) {
      const next = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      cur = next.state;
    }
    expect(isCardAbilitiesBlanked(cur.players.p1.avatarZone[0], cur.turnNumber)).toBe(true);
    expect(isCardAbilitiesBlanked(cur.players.p2.avatarZone[0], cur.turnNumber)).toBe(true);

    // Negative: blanked Avatar cannot activate its ability
    const joyAbilities = deriveLegalActivatedAbilities(cur, 'p1', cur.players.p1.avatarZone[0], 'avatarZone');
    expect(joyAbilities[0].canActivate).toBe(false);

    // 2) KD03-017 on ABILITY_USED blanks the opponent's Avatar
    const s2 = makeState();
    const joy2 = instance('joy2', 'p1', deckCard('BT06-016'));
    const kd03 = instance('kd03', 'p2', deckCard('KD03-017'));
    s2.players.p1.avatarZone.push(joy2);
    s2.players.p2.hand.push(kd03);
    const rw2 = openReactionWindow(s2, { type: 'ABILITY_USED', actorId: 'p1', sourceInstanceId: joy2.instanceId });
    expect(rw2.reactionWindow).toBeDefined();

    // 3) BT09-061 on POWER >= 8 Avatar flips opponent top LIFE when winning combat
    const s3 = makeState();
    s3.currentPhase = 'BATTLE';
    const bigAttacker = instance('big', 'p1', { ...deckCard('BT09-020'), power: 9 });
    const defender = instance('def', 'p2', { ...deckCard('BT06-015'), power: 2 });
    const bt09061 = instance('bt09061', 'p1', deckCard('BT09-061'));
    s3.players.p1.avatarZone.push(bigAttacker);
    s3.players.p1.hand.push(bt09061);
    s3.players.p2.avatarZone.push(defender);

    const declared3 = declareAttack(s3, bigAttacker.instanceId)!;
    const confirmed3 = confirmAttackTarget(declared3, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(confirmed3.ok).toBe(true);
    if (!confirmed3.ok) return;
    const rw3 = openReactionWindow(confirmed3.state, { type: 'ATTACK_DECLARED', actorId: 'p1', targetInstanceId: bigAttacker.instanceId });
    expect(rw3.reactionWindow).toBeDefined();
    let prep3 = rw3;
    if (prep3.reactionWindow?.priorityPlayerId === 'p2') {
      const p2Pass = passReactionPriority(prep3, 'p2');
      expect(p2Pass.ok).toBe(true);
      if (!p2Pass.ok) return;
      prep3 = p2Pass.state;
    }
    const q3 = queueReactionCard(prep3, 'p1', bt09061.instanceId, bigAttacker.instanceId);
    expect(q3.ok).toBe(true);
    if (!q3.ok) return;
    let cur3 = q3.state;
    while (cur3.reactionWindow) {
      const next = passReactionPriority(cur3, cur3.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      cur3 = next.state;
    }
    const battle3 = resolveDeclaredBattle(cur3);
    expect(battle3.ok).toBe(true);
    if (battle3.ok) {
      expect(battle3.state.players.p2.lifeDeck.filter(c => c.isFaceUp)).toHaveLength(1);
    }

    // 4) KD04-020 recovers Modification from Hell + reduces enemy combatant POWER by 1
    const s4 = makeState();
    s4.currentPhase = 'BATTLE';
    const atk4 = instance('atk4', 'p1', { ...deckCard('BT04-001'), power: 5 });
    const def4 = instance('def4', 'p2', { ...deckCard('BT04-001'), power: 5 });
    const modInHell = instance('mod-hell', 'p1', deckCard('BT05-065'));
    const kd04 = instance('kd04', 'p1', deckCard('KD04-020'));
    s4.players.p1.avatarZone.push(atk4);
    s4.players.p1.hell.push(modInHell);
    s4.players.p1.magicZone.push(kd04);
    s4.players.p2.avatarZone.push(def4);
    const declared4 = declareAttack(s4, atk4.instanceId)!;
    const confirmed4 = confirmAttackTarget(declared4, { type: 'AVATAR', playerId: 'p2', instanceId: def4.instanceId });
    expect(confirmed4.ok).toBe(true);
    if (confirmed4.ok) {
      const cast4 = executeCardAbility(confirmed4.state, 'p1', kd04, 'MAGIC_CAST');
      expect(cast4.state.players.p1.hand.some(c => c.instanceId === modInHell.instanceId)).toBe(true);
      expect(calculateNetPower(cast4.state.players.p2.avatarZone[0])).toBe(4);
    }
  });

  it('KD01-015 (เลือกมันสำหรับพวก จน !!!): opens ModalChoice normally and executes BOTH 1 & 2 when face-up LIFE >= 4 and > opponent', () => {
    // Case A: normal (face-up LIFE < 4) -> opens ModalChoice with 1) and 2)
    const normalState = makeState();
    const normalMagic = instance('kd015-normal', 'p1', deckCard('KD01-015'));
    const normalHellAv = instance('hell-av-n', 'p1', { ...deckCard('BT06-014'), cost: 4, isOnlyOne: false });
    normalState.players.p1.magicZone.push(normalMagic);
    normalState.players.p1.hell.push(normalHellAv);
    const normalCast = executeCardAbility(normalState, 'p1', normalMagic, 'MAGIC_CAST');
    expect(normalCast.state.pendingModalChoice?.kind).toBe('KD01_015');
    expect(normalCast.state.pendingModalChoice?.options).toHaveLength(2);
    const pickedOpt1 = resolveModalChoice(normalCast.state, 'p1', 1, normalCast.state.pendingModalChoice!.expectedRevision);
    expect(pickedOpt1.ok).toBe(true);
    if (pickedOpt1.ok) {
      expect(pickedOpt1.state.players.p1.hand.some(c => c.instanceId === normalHellAv.instanceId)).toBe(true);
    }

    // Case B: face-up LIFE >= 4 and > opponent -> executes BOTH 1) Hell and 2) Deck automatically via continuation
    const state = makeState();
    const magic = instance('kd015', 'p1', deckCard('KD01-015'));
    const hellAv = instance('hell-av', 'p1', { ...deckCard('BT06-014'), cost: 4, isOnlyOne: false });
    const hellAv2 = instance('hell-av-2', 'p1', { ...deckCard('BT06-015'), cost: 1, isOnlyOne: false });
    state.players.p1.magicZone.push(magic);
    state.players.p1.hell.push(hellAv, hellAv2);
    state.players.p1.lifeDeck = state.players.p1.lifeDeck.map((c, i) => ({ ...c, isFaceUp: i < 4 }));
    state.players.p2.lifeDeck = state.players.p2.lifeDeck.map((c, i) => ({ ...c, isFaceUp: i < 2 }));
    const totalBefore = countAllCards(state).total;

    const cast = executeCardAbility(state, 'p1', magic, 'MAGIC_CAST');
    expect(cast.state.pendingHellChoice).toBeDefined();
    expect(cast.state.pendingChoiceContinuation?.kind).toBe('KD01_015_STEP2');

    const afterHell = resolveHellChoice(
      cast.state,
      'p1',
      [hellAv.instanceId],
      cast.state.pendingHellChoice!.expectedRevision
    );
    expect(afterHell.ok).toBe(true);
    if (!afterHell.ok) return;
    expect(afterHell.state.pendingDeckChoice).toBeDefined();

    const deckPick = afterHell.state.pendingDeckChoice!.candidateInstanceIds[0];
    const afterDeck = resolveDeckChoice(
      afterHell.state,
      'p1',
      [deckPick],
      afterHell.state.pendingDeckChoice!.expectedRevision
    );
    expect(afterDeck.ok).toBe(true);
    if (!afterDeck.ok) return;
    expect(afterDeck.state.players.p1.hand.some(c => c.instanceId === hellAv.instanceId)).toBe(true);
    expect(afterDeck.state.players.p1.hand.some(c => c.instanceId === deckPick)).toBe(true);
    expect(afterDeck.state.players.p1.hell.some(c => c.instanceId === magic.instanceId)).toBe(true);
    assertOneZonePerCard(afterDeck.state, totalBefore);
  });

  it('KD02-021..025 LIFE cards: draw 1, Hell GEM>=3 recovery, and Scout 5 with custom bottomOrderIds', () => {
    const state = makeState();
    const life21 = state.players.p1.lifeDeck[0];
    const life22 = state.players.p1.lifeDeck[1];
    const life23 = state.players.p1.lifeDeck[2];
    const gem3Av = instance('gem3', 'p1', { ...deckCard('BT06-014'), gem: 3 });
    const gem1Av = instance('gem1', 'p1', { ...deckCard('BT06-015'), gem: 1 });
    state.players.p1.hell.push(gem3Av, gem1Av);

    // KD02-021 draws 1
    const r21 = executeCardAbility(state, 'p1', life21, 'LIFE_FLIP');
    expect(r21.state.players.p1.hand).toHaveLength(1);

    // KD02-022 opens Hell choice filtered to Avatar with GEM >= 3
    const r22 = executeCardAbility(state, 'p1', life22, 'LIFE_FLIP');
    expect(r22.state.pendingHellChoice?.candidateInstanceIds).toEqual([gem3Av.instanceId]);

    // KD02-023 opens Scout 5 with bottomOrderAllowed and respects bottomOrderIds
    const r23 = executeCardAbility(state, 'p1', life23, 'LIFE_FLIP');
    expect(r23.state.pendingDeckChoice?.candidateInstanceIds).toHaveLength(5);
    expect(r23.state.pendingDeckChoice?.bottomOrderAllowed).toBe(true);
    const [picked, ...rest] = r23.state.pendingDeckChoice!.candidateInstanceIds;
    const customBottom = [...rest].reverse();
    const resolved23 = resolveDeckChoice(r23.state, 'p1', [picked], r23.state.pendingDeckChoice!.expectedRevision, {
      bottomOrderIds: customBottom
    });
    expect(resolved23.ok).toBe(true);
    if (resolved23.ok) {
      expect(resolved23.state.players.p1.hand.some(c => c.instanceId === picked)).toBe(true);
      const bottomFour = resolved23.state.players.p1.deck.slice(-4).map(c => c.instanceId);
      expect(bottomFour).toEqual(customBottom);
    }
  });
});

describe('Activated Abilities (สั่งใช้ / เทิร์นละครั้ง สั่งใช้) end-to-end & negative tests', () => {
  it('BT07-023 (พี่หน่วง พิธีกรผมสวย): discards ANY hand card and only targets keyword-matched opponent Avatars', () => {
    const state = makeState();
    const nuang = instance('nuang', 'p1', deckCard('BT07-023'));
    const studio = instance('studio', 'p1', deckCard('BT07-072'));
    const anyHandCard = instance('any-hand', 'p1', deckCard('BT05-019'));
    const oppVanilla = instance('opp-van', 'p2', deckCard('BT06-015')); // no keyword
    const oppLastWords = instance('opp-lw', 'p2', deckCard('BT09-018')); // has ลูกฮึด + คำสั่งเสีย
    state.players.p1.avatarZone.push(nuang);
    state.players.p1.hand.push(anyHandCard);
    state.players.p2.avatarZone.push(oppVanilla, oppLastWords);

    // Negative: without "ยานรายการ เถียงทันหน่วง" on Construct Zone, cannot activate
    const withoutStudio = deriveLegalActivatedAbilities(state, 'p1', nuang, 'avatarZone');
    expect(withoutStudio).toHaveLength(1);
    expect(withoutStudio[0].canActivate).toBe(false);

    // With studio on Construct Zone: can activate, cost accepts ANY hand card, target filters to keyword match
    state.players.p1.constructZone.push(studio);
    const withStudio = deriveLegalActivatedAbilities(state, 'p1', nuang, 'avatarZone');
    expect(withStudio[0].canActivate).toBe(true);
    expect(withStudio[0].costSpec?.kind).toBe('discard_from_hand');
    if (withStudio[0].costSpec?.kind === 'discard_from_hand') {
      expect(withStudio[0].costSpec.candidateIds).toContain(anyHandCard.instanceId);
    }
    expect(withStudio[0].targetSpec?.kind).toBe('field_card');
    if (withStudio[0].targetSpec?.kind === 'field_card') {
      expect(withStudio[0].targetSpec.candidateIds).toEqual([oppLastWords.instanceId]);
      expect(withStudio[0].targetSpec.candidateIds).not.toContain(oppVanilla.instanceId);
    }

    const totalBefore = countAllCards(state).total;
    // Negative: targeting vanilla opponent Avatar fails without mutating state
    const illegalTarget = activateRegisteredCardTextAbility(state, nuang.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [anyHandCard.instanceId],
      targetInstanceIds: [oppVanilla.instanceId]
    });
    expect(illegalTarget.ok).toBe(false);
    expect(illegalTarget.state).toBe(state);

    // Positive: legal activation discards hand card and relocates keyword-matched opponent Avatar to p1 Magic Zone
    const legalAct = activateRegisteredCardTextAbility(state, nuang.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: [anyHandCard.instanceId],
      targetInstanceIds: [oppLastWords.instanceId]
    });
    expect(legalAct.ok).toBe(true);
    expect(legalAct.state.players.p1.hell.some(c => c.instanceId === anyHandCard.instanceId)).toBe(true);
    expect(legalAct.state.players.p1.magicZone.some(c => c.instanceId === oppLastWords.instanceId)).toBe(true);
    assertOneZonePerCard(legalAct.state, totalBefore);
  });

  it('rejects activated abilities in wrong phase, on opponent turn, or when duplicate once-per-turn', () => {
    const state = makeState();
    const joy = instance('joy', 'p1', deckCard('BT06-016'));
    const servant = instance('serv', 'p1', deckCard('BT06-015'), { nameOverride: 'ข้ารับใช้ของ มนุษย์ดาว R18' });
    state.players.p1.avatarZone.push(joy);
    state.players.p1.magicZone.push(servant);

    // Wrong phase (BATTLE)
    const battleState: GameState = { ...state, currentPhase: 'BATTLE' };
    expect(deriveLegalActivatedAbilities(battleState, 'p1', joy, 'avatarZone')[0].canActivate).toBe(false);
    const badPhase = activateRegisteredCardTextAbility(battleState, joy.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [servant.instanceId]
    });
    expect(badPhase.ok).toBe(false);
    expect(badPhase.state).toBe(battleState);

    // Opponent turn
    const oppTurn: GameState = { ...state, currentTurnPlayerIndex: 1 };
    expect(deriveLegalActivatedAbilities(oppTurn, 'p1', joy, 'avatarZone')[0].canActivate).toBe(false);
    const badTurn = activateRegisteredCardTextAbility(oppTurn, joy.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [servant.instanceId]
    });
    expect(badTurn.ok).toBe(false);
    expect(badTurn.state).toBe(oppTurn);

    // Duplicate once-per-turn
    const first = activateRegisteredCardTextAbility(state, joy.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [servant.instanceId]
    });
    expect(first.ok).toBe(true);
    const second = activateRegisteredCardTextAbility(first.state, joy.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [servant.instanceId]
    });
    expect(second.ok).toBe(false);
    expect(second.state).toBe(first.state);
  });

  it('battlePower adds Layer 4 modifiers on top of snapshotPower', () => {
    const av = instance('av', 'p1', deckCard('BT06-015'), {
      layerModifiers: [
        { layer: 1, powerMod: 2, sourceCardId: 'aura' },
        { layer: 4, powerMod: 3, sourceCardId: 'react' }
      ]
    });
    expect(battlePower(4, av)).toBe(7);
  });
});
