import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { classifyCard } from '../src/engine/hybridMode';
import { parseCardText, parseContinuousPowerEffects } from '../src/engine/cardTextAdapter';
import { avatarHasKeyword, executeCardAbility, expireModifiersAt } from '../src/engine/abilityEngine';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { calculateNetPower } from '../src/engine/layers';
import { canPayCost, resolveEffectiveGemColors, validateGemPayment } from '../src/engine/gemPayment';
import { getEffectiveCost, payGemAndPlayFromHand } from '../src/engine/gameRules';
import { declareAttack, payCombatKeyword } from '../src/engine/combatKeywords';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';

const REAL_CARDS: Card[] = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
);

function findRealCard(printId: string, rarity?: string): Card {
  const match = REAL_CARDS.find(
    c => c.printId === printId && (rarity ? c.rarity === rarity : true)
  );
  if (!match) throw new Error(`Card not found in cards_clean.json: ${printId} ${rarity ?? ''}`);
  return match;
}

function makeInstance(
  printId: string,
  instanceId: string,
  ownerId: string,
  overrides: Partial<CardInstance> = {},
  rarity?: string
): CardInstance {
  const card = findRealCard(printId, rarity);
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id === 'p1' ? 'Player 1' : 'Player 2',
    seat: id === 'p1' ? 0 : 1,
    deck: [],
    hand: [],
    lifeDeck: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: {
      ownTurnRemaining: 1,
      opponentTurnRemaining: 1
    },
    usedMagicTypesThisTurn: new Set(),
    ...overrides
  };
}

function makeState(
  p1Overrides: Partial<PlayerState> = {},
  p2Overrides: Partial<PlayerState> = {},
  stateOverrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'hero-mouth-deck-batch-test',
    players: {
      p1: makePlayer('p1', p1Overrides),
      p2: makePlayer('p2', p2Overrides)
    },
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    turnNumber: 2,
    currentPhase: 'MAIN',
    eventLog: [],
    stateRevision: 1,
    ...stateOverrides
  };
}

const FULL_HERO_MOUTH_DECK_50_PLUS_5: Array<{ printId: string; qty: number; zone: 'Main' | 'Life'; rarity?: string }> = [
  // Main Deck (26 unique / 50 cards)
  { printId: 'BT01-038', qty: 2, zone: 'Main', rarity: 'SR' },
  { printId: 'BT01-041', qty: 2, zone: 'Main', rarity: 'UR' },
  { printId: 'BT01-042', qty: 1, zone: 'Main', rarity: 'UR' },
  { printId: 'BT02-054', qty: 1, zone: 'Main', rarity: 'SR' },
  { printId: 'BT04-044', qty: 2, zone: 'Main' },
  { printId: 'BT09-012', qty: 1, zone: 'Main' },
  { printId: 'BT09-013', qty: 1, zone: 'Main' },
  { printId: 'BT09-014', qty: 1, zone: 'Main' },
  { printId: 'BT12-007', qty: 1, zone: 'Main' },
  { printId: 'BT12-020', qty: 2, zone: 'Main' },
  { printId: 'BT12-038', qty: 2, zone: 'Main' },
  { printId: 'CC01-007', qty: 4, zone: 'Main', rarity: 'UR' },
  { printId: 'CC01-048', qty: 1, zone: 'Main', rarity: 'SR' },
  { printId: 'CC01-052', qty: 2, zone: 'Main' },
  { printId: 'CC02-026', qty: 3, zone: 'Main' },
  { printId: 'CC03-029', qty: 2, zone: 'Main' },
  { printId: 'CC03-051', qty: 2, zone: 'Main', rarity: 'SR' },
  { printId: 'CC03-058', qty: 3, zone: 'Main', rarity: 'SR' },
  { printId: 'KD02-015', qty: 2, zone: 'Main' },
  { printId: 'ODY1-026', qty: 1, zone: 'Main' },
  { printId: 'SD02-001', qty: 2, zone: 'Main' },
  { printId: 'SD02-002', qty: 2, zone: 'Main' },
  { printId: 'SD02-003', qty: 2, zone: 'Main' },
  { printId: 'SD02-005', qty: 1, zone: 'Main', rarity: 'UR' },
  { printId: 'SD02-016', qty: 4, zone: 'Main' },
  { printId: 'SD02-020', qty: 3, zone: 'Main' },
  // Life Cards (5 unique / 5 cards)
  { printId: 'BT05-071', qty: 1, zone: 'Life' },
  { printId: 'BT05-073', qty: 1, zone: 'Life' },
  { printId: 'SD02-021', qty: 1, zone: 'Life' },
  { printId: 'SD02-022', qty: 1, zone: 'Life' },
  { printId: 'SD02-023', qty: 1, zone: 'Life' }
];

describe('# วีรบุรุษปากซอย กุ่ย,นาย,ฮอล (50+5 Deck) — Full Native AUTO Accuracy Suite', () => {
  it('verifies ALL 31 unique cards (50 Main + 5 Life) and reprints classify as VERIFIED_WORKING (0 MANUAL)', () => {
    const mainTotal = FULL_HERO_MOUTH_DECK_50_PLUS_5.filter(e => e.zone === 'Main').reduce((s, e) => s + e.qty, 0);
    const lifeTotal = FULL_HERO_MOUTH_DECK_50_PLUS_5.filter(e => e.zone === 'Life').reduce((s, e) => s + e.qty, 0);
    expect(mainTotal).toBe(50);
    expect(lifeTotal).toBe(5);

    for (const entry of FULL_HERO_MOUTH_DECK_50_PLUS_5) {
      const card = findRealCard(entry.printId, entry.rarity);
      const cls = classifyCard(card);
      expect(cls.status, `${entry.printId} (${card.name}) should be VERIFIED_WORKING, got ${cls.status}: ${cls.reason}`).toBe('VERIFIED_WORKING');
      expect(parseCardText(card).status, `${entry.printId} parseCardText`).toBe('PARSED_READY');
    }

    // Reprints must also be VERIFIED_WORKING
    for (const reprint of [
      findRealCard('SD02-004'),
      findRealCard('BT02-014', 'UR'),
      findRealCard('BT02-014', 'SCR')
    ]) {
      expect(classifyCard(reprint).status, `${reprint.printId}-${reprint.rarity}`).toBe('VERIFIED_WORKING');
    }
  });

  it('BT09-012 / BT09-013 / BT09-014 (# Rule Text): count as Colorless GEM when paying Cost for Avatar "กุ่ย", "ฮอล", or "นาย" (not นายนิรยบาล or unrelated Avatars)', () => {
    const bt09012 = makeInstance('BT09-012', 'kui-good', 'p1'); // Blue, Cost 2, GEM 3 (blue)
    const bt09013 = makeInstance('BT09-013', 'hall-good', 'p1'); // Blue, Cost 2, GEM 3 (blue)
    const bt09014 = makeInstance('BT09-014', 'nai-good', 'p1'); // Blue, Cost 2, GEM 3 (blue)

    const redNaiMage = makeInstance('BT12-007', 'red-nai', 'p1'); // Red Avatar "นาย นักเวทย์" Cost 2
    const purpleKuiPaladin = makeInstance('BT12-038', 'purple-kui', 'p1'); // Purple Avatar "กุ่ย พาลาดิน" Cost 2
    const redUnrelated = makeInstance('BT05-004', 'red-tristan', 'p1'); // Red Avatar (not กุ่ย/ฮอล/นาย)
    const hellGuard = makeInstance('KD02-003', 'hell-guard', 'p1'); // "นายนิรยบาล ..." (NOT delimited "นาย")

    for (const handsome of [bt09012, bt09013, bt09014]) {
      // For Red "นาย นักเวทย์" and Purple "กุ่ย พาลาดิน": treated as ไร้สี (Colorless) GEM 3!
      expect(resolveEffectiveGemColors(handsome, {}, redNaiMage)).toEqual(['ไร้สี']);
      expect(resolveEffectiveGemColors(handsome, {}, purpleKuiPaladin)).toEqual(['ไร้สี']);
      expect(validateGemPayment([handsome, redNaiMage], redNaiMage, [handsome.instanceId], 2).valid).toBe(true);
      expect(validateGemPayment([handsome, purpleKuiPaladin], purpleKuiPaladin, [handsome.instanceId], 2).valid).toBe(true);
      expect(canPayCost([handsome, redNaiMage], redNaiMage, 2)).toBe(true);

      // For unrelated Red Avatar or "นายนิรยบาล": stays printed color (ฟ้า) and CANNOT pay Red/Purple color mismatch!
      expect(resolveEffectiveGemColors(handsome, {}, redUnrelated)).toEqual(['ฟ้า']);
      expect(validateGemPayment([handsome, redUnrelated], redUnrelated, [handsome.instanceId], 2).valid).toBe(false);
      expect(resolveEffectiveGemColors(handsome, {}, hellGuard)).toEqual(['ฟ้า']);
    }
  });

  it('BT09-012 (กุ่ย หน้าตาดี): พอดี จุติ Scout 7 -> picks Avatar "วีรบุรุษ" Cost 6 to hand, shuffles rest, rejects overpay, and Zero-Leaks in multiplayer', () => {
    const kui = makeInstance('BT09-012', 'kui-012', 'p1'); // Cost 2, Blue
    const exactGem = makeInstance('SD02-001', 'gem-2', 'p1'); // Blue GEM 2 -> exact Cost 2!
    const overpayGem = makeInstance('BT09-013', 'gem-3', 'p1'); // Blue GEM 3 -> overpay (not exact)!
    const hero6 = makeInstance('SD02-005', 'hero-6', 'p1', { isFaceUp: false }, 'UR'); // วีรบุรุษปากซอย Cost 6
    const hero4 = makeInstance('BT07-002', 'hero-4', 'p1', { isFaceUp: false }); // บุญลือ วีรบุรุษเปรต Cost 4 (MUST NOT match Cost 6!)
    const fillers = Array.from({ length: 6 }, (_, i) =>
      makeInstance('SD02-001', `deck-${i}`, 'p1', { isFaceUp: false })
    );

    // 1. Overpaid summon (GEM 3 for Cost 2): summonedWithExactGem is false -> พอดี จุติ must NOT trigger!
    const overpayState = makeState({
      hand: [kui, overpayGem],
      deck: [hero6, hero4, ...fillers]
    });
    const overpaidSummon = payGemAndPlayFromHand(overpayState, 'p1', kui.instanceId, [overpayGem.instanceId]);
    expect(overpaidSummon.ok).toBe(true);
    expect(overpaidSummon.exactGemPaid).toBe(false);
    const overpaidAvatar = overpaidSummon.state.players.p1.avatarZone[0];
    expect(overpaidAvatar.summonedWithExactGem).toBeUndefined();
    const overpaidJuti = executeCardAbility(overpaidSummon.state, 'p1', overpaidAvatar, 'SUMMON_JUTI');
    expect(overpaidJuti.state.pendingDeckChoice).toBeUndefined();
    expect(overpaidJuti.state.players.p1.hand.length).toBe(0);

    // 2. Exact GEM summon (GEM 2 for Cost 2): triggers Scout 7!
    const exactState = makeState({
      hand: [kui, exactGem],
      deck: [hero6, hero4, ...fillers] // 8 cards total; top 7 scouted
    });
    const exactSummon = payGemAndPlayFromHand(exactState, 'p1', kui.instanceId, [exactGem.instanceId]);
    expect(exactSummon.ok).toBe(true);
    expect(exactSummon.exactGemPaid).toBe(true);
    const exactAvatar = exactSummon.state.players.p1.avatarZone[0];
    expect(exactAvatar.summonedWithExactGem).toBe(true);

    const postReactionState = { ...exactSummon.state, reactionWindow: undefined };
    const jutiRes = executeCardAbility(postReactionState, 'p1', exactAvatar, 'SUMMON_JUTI');
    const pending = jutiRes.state.pendingDeckChoice;
    expect(pending).toBeDefined();
    expect(pending?.kind).toBe('SCOUT');
    expect(pending?.candidateInstanceIds.length).toBe(7);
    expect(pending?.selectableInstanceIds).toEqual([hero6.instanceId]); // ONLY Cost 6 "วีรบุรุษ" (excludes Cost 4!)
    expect(pending?.unselectedDeckPosition).toBe('shuffle');

    // Zero-Leak check: opponent (p2) MUST NOT see scouted card IDs
    const redactedForP2 = redactLifeCardsForViewer(jutiRes.state, 'p2');
    expect(redactedForP2.pendingDeckChoice?.candidateInstanceIds).toEqual([]);

    // Resolve by picking hero6 -> enters hand, remaining 7 cards stay in shuffled deck
    const resolved = resolveDeckChoice(jutiRes.state, 'p1', [hero6.instanceId], pending!.expectedRevision);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.players.p1.hand.map(c => c.instanceId)).toContain(hero6.instanceId);
    expect(resolved.state.players.p1.deck.length).toBe(7);
    expect(resolved.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
  });

  it('BT09-013 (ฮอล หน้าตาดี): พอดี จุติ returns Avatar "วีรบุรุษ" Cost 6 from Hell to Deck, shuffles, then draws 1 (and skips when overpaid or no match)', () => {
    const hall = makeInstance('BT09-013', 'hall-013', 'p1', { summonedWithExactGem: true });
    const hero6 = makeInstance('SD02-005', 'hero-hell-6', 'p1', {}, 'UR'); // วีรบุรุษปากซอย Cost 6
    const hero4 = makeInstance('BT07-002', 'hero-hell-4', 'p1'); // บุญลือ วีรบุรุษเปรต Cost 4
    const deckCard1 = makeInstance('SD02-001', 'd1', 'p1', { isFaceUp: false });
    const deckCard2 = makeInstance('SD02-002', 'd2', 'p1', { isFaceUp: false });

    // 1. Exact GEM + eligible hero6 in Hell -> opens Hell choice containing ONLY hero6
    const state = makeState({
      avatarZone: [hall],
      hell: [hero6, hero4],
      deck: [deckCard1, deckCard2]
    });
    const juti = executeCardAbility(state, 'p1', hall, 'SUMMON_JUTI');
    const pending = juti.state.pendingHellChoice;
    expect(pending).toBeDefined();
    expect(pending?.candidateInstanceIds).toEqual([hero6.instanceId]);

    const resolved = resolveHellChoice(juti.state, 'p1', [hero6.instanceId], pending!.expectedRevision);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toEqual([hero4.instanceId]);
      // Deck had 2 + 1 returned - 1 drawn = 2; hand gained 1 drawn card
      expect(resolved.state.players.p1.deck.length).toBe(2);
      expect(resolved.state.players.p1.hand.length).toBe(1);
      expect(resolved.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
      expect(resolved.state.gameEvents?.some(e => e.event.type === 'CARD_DRAWN')).toBe(true);
    }

    // 2. No Cost 6 "วีรบุรุษ" in Hell -> no choice, no draw
    const noMatchState = makeState({ avatarZone: [hall], hell: [hero4], deck: [deckCard1] });
    const noMatch = executeCardAbility(noMatchState, 'p1', hall, 'SUMMON_JUTI');
    expect(noMatch.state.pendingHellChoice).toBeUndefined();
    expect(noMatch.state.players.p1.hand.length).toBe(0);

    // 3. Overpaid -> does not fire
    const overpaidHall = makeInstance('BT09-013', 'hall-over', 'p1', { summonedWithExactGem: false });
    const overpaidRes = executeCardAbility(
      makeState({ avatarZone: [overpaidHall], hell: [hero6], deck: [deckCard1] }),
      'p1',
      overpaidHall,
      'SUMMON_JUTI'
    );
    expect(overpaidRes.state.pendingHellChoice).toBeUndefined();
  });

  it('BT09-014 (นาย หน้าตาดี): พอดี จุติ summons Avatar "กุ่ย" or "ฮอล" from own Hell (excludes "นาย" and "นายนิรยบาล", requires exact GEM & open slot)', () => {
    const nai = makeInstance('BT09-014', 'nai-014', 'p1', { summonedWithExactGem: true });
    const hellKui = makeInstance('SD02-001', 'h-kui', 'p1');
    const hellHall = makeInstance('BT12-020', 'h-hall', 'p1');
    const hellNai = makeInstance('SD02-003', 'h-nai', 'p1');
    const hellGuard = makeInstance('KD02-003', 'h-guard', 'p1');

    const state = makeState({
      avatarZone: [nai],
      hell: [hellKui, hellHall, hellNai, hellGuard]
    });
    const juti = executeCardAbility(state, 'p1', nai, 'SUMMON_JUTI');
    const pending = juti.state.pendingHellChoice;
    expect(pending).toBeDefined();
    expect(pending?.candidateInstanceIds).toEqual([hellKui.instanceId, hellHall.instanceId]);

    const resolved = resolveHellChoice(juti.state, 'p1', [hellHall.instanceId], pending!.expectedRevision);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.state.players.p1.avatarZone.map(c => c.instanceId)).toContain(hellHall.instanceId);
      expect(resolved.state.players.p1.hell.map(c => c.instanceId)).not.toContain(hellHall.instanceId);
    }

    // Full Avatar Zone (4 Avatars) -> cannot summon from Hell
    const fullState = makeState({
      avatarZone: [
        nai,
        makeInstance('SD02-001', 'f1', 'p1'),
        makeInstance('SD02-002', 'f2', 'p1'),
        makeInstance('SD02-003', 'f3', 'p1')
      ],
      hell: [hellKui]
    });
    const fullRes = executeCardAbility(fullState, 'p1', nai, 'SUMMON_JUTI');
    expect(fullRes.state.pendingHellChoice).toBeUndefined();
  });

  it('BT12-007 (นาย นักเวทย์): hand Cost -1 with own Avatar "กุ่ย", -1 with own Avatar "ฮอล", stacks to 0, ignores opponent board', () => {
    const naiMage = makeInstance('BT12-007', 'nai-mage', 'p1'); // Base Cost 2
    const kui = makeInstance('SD02-001', 'kui-f', 'p1');
    const hall = makeInstance('SD02-002', 'hall-f', 'p1');
    const oppKui = makeInstance('SD02-001', 'opp-kui', 'p2');
    const oppHall = makeInstance('SD02-002', 'opp-hall', 'p2');

    // Empty own field (even if opponent has กุ่ย & ฮอล) -> Cost 2
    const s0 = makeState({ hand: [naiMage], avatarZone: [] }, { avatarZone: [oppKui, oppHall] });
    expect(getEffectiveCost(s0, 'p1', naiMage)).toBe(2);

    // Only กุ่ย on own field -> Cost 1
    const s1 = makeState({ hand: [naiMage], avatarZone: [kui] });
    expect(getEffectiveCost(s1, 'p1', naiMage)).toBe(1);

    // Only ฮอล on own field -> Cost 1
    const s2 = makeState({ hand: [naiMage], avatarZone: [hall] });
    expect(getEffectiveCost(s2, 'p1', naiMage)).toBe(1);

    // Both กุ่ย and ฮอล on own field -> Cost 0 (free summon with 0 GEM cards!)
    const s3 = makeState({ hand: [naiMage], avatarZone: [kui, hall] });
    expect(getEffectiveCost(s3, 'p1', naiMage)).toBe(0);
    const freeSummon = payGemAndPlayFromHand(s3, 'p1', naiMage.instanceId, []);
    expect(freeSummon.ok).toBe(true);
    expect(freeSummon.state.players.p1.avatarZone.map(c => c.instanceId)).toContain(naiMage.instanceId);
  });

  it('BT12-020 (ฮอล นักบวช): NO passive board aura; gains +2 POWER until End of Turn on Attack or สามัคคี ONLY when own field has delimited "กุ่ย" or "นาย"', () => {
    const hallPriest = makeInstance('BT12-020', 'hall-priest', 'p1'); // Base POWER 2, สามัคคี
    const kui = makeInstance('SD02-001', 'kui-ally', 'p1'); // Base POWER 1
    const hellGuard = makeInstance('KD02-003', 'fake-nai', 'p1'); // "นายนิรยบาล" (NOT delimited "นาย")
    const oppAvatar = makeInstance('SD02-001', 'opp-av', 'p2');

    // Verify parseContinuousPowerEffects emits ZERO passive auras
    expect(parseCardText(hallPriest.card).clauses.flatMap(cl => parseContinuousPowerEffects(cl.source))).toEqual([]);

    // 1. Idle on board even WITH กุ่ย: stays at base POWER 2 (bugfix check!)
    const idleState = recomputeContinuousEffects(makeState({ avatarZone: [hallPriest, kui] }, { avatarZone: [oppAvatar] }, { currentPhase: 'BATTLE' }));
    expect(calculateNetPower(idleState.players.p1.avatarZone[0])).toBe(2);

    // 2. Attacking with ONLY "นายนิรยบาล" on field -> NO buff (stays POWER 2)
    const fakeState = recomputeContinuousEffects(makeState({ avatarZone: [hallPriest, hellGuard] }, { avatarZone: [oppAvatar] }, { currentPhase: 'BATTLE' }));
    const fakeAttack = declareAttack(fakeState, hallPriest.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: oppAvatar.instanceId });
    expect(fakeAttack).not.toBeNull();
    expect(calculateNetPower(fakeAttack!.players.p1.avatarZone[0])).toBe(2);

    // 3. Attacking WITH กุ่ย on field -> gains +2 POWER (2 -> 4) until End of Turn
    const attackWithKui = declareAttack(idleState, hallPriest.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: oppAvatar.instanceId });
    expect(attackWithKui).not.toBeNull();
    expect(calculateNetPower(attackWithKui!.players.p1.avatarZone[0])).toBe(4);

    // 4. Using สามัคคี to support กุ่ย's attack -> BT12-020 boosts to 4 FIRST, then adds +4 POWER to กุ่ย (1 -> 5)!
    const kuiAttack = declareAttack(idleState, kui.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: oppAvatar.instanceId });
    expect(kuiAttack).not.toBeNull();
    const afterUnite = payCombatKeyword(kuiAttack!, kui.instanceId, hallPriest.instanceId, 'สามัคคี');
    expect(afterUnite).not.toBeNull();
    const boostedHall = afterUnite!.players.p1.avatarZone.find(c => c.instanceId === hallPriest.instanceId)!;
    const boostedKui = afterUnite!.players.p1.avatarZone.find(c => c.instanceId === kui.instanceId)!;
    expect(boostedHall.isRested).toBe(true);
    expect(calculateNetPower(boostedHall)).toBe(4);
    expect(calculateNetPower(boostedKui)).toBe(kui.card.power + 4); // printed base + 4 from boosted BT12-020!

    // Buff survives END_OF_BATTLE, then expires at END_OF_TURN!
    const afterBattleState = expireModifiersAt({ ...afterUnite!, battleContext: undefined }, 'END_OF_BATTLE');
    const hallAfterBattle = afterBattleState.players.p1.avatarZone.find(c => c.instanceId === hallPriest.instanceId)!;
    expect(calculateNetPower(hallAfterBattle)).toBe(4);
    const afterTurnState = expireModifiersAt(afterBattleState, 'END_OF_TURN');
    const hallNextTurn = afterTurnState.players.p1.avatarZone.find(c => c.instanceId === hallPriest.instanceId)!;
    expect(calculateNetPower(hallNextTurn)).toBe(2);
  });

  it('BT12-038 (กุ่ย พาลาดิน): grants โล่มนุษย์ ONLY with delimited "ฮอล" and POWER +2 ONLY with delimited "นาย" (rejects นายนิรยบาล)', () => {
    const paladin = makeInstance('BT12-038', 'kui-paladin', 'p1'); // Base POWER 2
    const hall = makeInstance('SD02-002', 'hall', 'p1');
    const nai = makeInstance('SD02-003', 'nai', 'p1');
    const hellGuard = makeInstance('KD02-003', 'hell-guard', 'p1'); // NOT delimited "นาย"

    // Alone -> no โล่มนุษย์, POWER 2
    const alone = recomputeContinuousEffects(makeState({ avatarZone: [paladin] }));
    expect(avatarHasKeyword(alone.players.p1.avatarZone[0], 'โล่มนุษย์', alone.turnNumber)).toBe(false);
    expect(calculateNetPower(alone.players.p1.avatarZone[0])).toBe(2);

    // With นายนิรยบาล ONLY -> still NO +2 POWER!
    const withGuard = recomputeContinuousEffects(makeState({ avatarZone: [paladin, hellGuard] }));
    expect(calculateNetPower(withGuard.players.p1.avatarZone[0])).toBe(2);

    // With ฮอล ONLY -> โล่มนุษย์ YES, POWER 2
    const withHall = recomputeContinuousEffects(makeState({ avatarZone: [paladin, hall] }));
    expect(avatarHasKeyword(withHall.players.p1.avatarZone[0], 'โล่มนุษย์', withHall.turnNumber)).toBe(true);
    expect(calculateNetPower(withHall.players.p1.avatarZone[0])).toBe(2);

    // With นาย ONLY -> โล่มนุษย์ NO, POWER 4
    const withNai = recomputeContinuousEffects(makeState({ avatarZone: [paladin, nai] }));
    expect(avatarHasKeyword(withNai.players.p1.avatarZone[0], 'โล่มนุษย์', withNai.turnNumber)).toBe(false);
    expect(calculateNetPower(withNai.players.p1.avatarZone[0])).toBe(4);

    // With BOTH ฮอล and นาย -> โล่มนุษย์ YES AND POWER 4
    const withBoth = recomputeContinuousEffects(makeState({ avatarZone: [paladin, hall, nai] }));
    expect(avatarHasKeyword(withBoth.players.p1.avatarZone[0], 'โล่มนุษย์', withBoth.turnNumber)).toBe(true);
    expect(calculateNetPower(withBoth.players.p1.avatarZone[0])).toBe(4);
  });

  it('CC02-026 / BT02-014 UR & SCR (ซันนี่): buffs ALL own Avatars matching delimited "กุ่ย", "ฮอล", AND "นาย" by +1 POWER (never นายนิรยบาล or opponent Avatars)', () => {
    for (const [printId, rarity] of [['CC02-026', undefined], ['BT02-014', 'UR'], ['BT02-014', 'SCR']] as const) {
      const sunny = makeInstance(printId, 'sunny', 'p1', {}, rarity);
      const kui = makeInstance('SD02-001', 'kui', 'p1'); // Base 1
      const hall = makeInstance('SD02-002', 'hall', 'p1'); // Base 1
      const nai = makeInstance('SD02-003', 'nai', 'p1'); // Base 1
      const hellGuard = makeInstance('KD02-003', 'guard', 'p1'); // Base 1 (NOT delimited "นาย")
      const oppKui = makeInstance('SD02-001', 'opp-kui', 'p2'); // Opponent's กุ่ย

      const board1 = recomputeContinuousEffects(makeState({ avatarZone: [sunny, kui, hall, nai] }, { avatarZone: [oppKui] }));
      expect(calculateNetPower(board1.players.p1.avatarZone.find(c => c.instanceId === 'kui')!), `${printId}-${rarity} kui`).toBe(kui.card.power + 1);
      expect(calculateNetPower(board1.players.p1.avatarZone.find(c => c.instanceId === 'hall')!), `${printId}-${rarity} hall`).toBe(hall.card.power + 1);
      expect(calculateNetPower(board1.players.p1.avatarZone.find(c => c.instanceId === 'nai')!), `${printId}-${rarity} nai`).toBe(nai.card.power + 1);
      expect(calculateNetPower(board1.players.p1.avatarZone.find(c => c.instanceId === 'sunny')!), `${printId}-${rarity} sunny`).toBe(sunny.card.power);
      expect(calculateNetPower(board1.players.p2.avatarZone[0]), `${printId}-${rarity} oppKui`).toBe(oppKui.card.power);

      const board2 = recomputeContinuousEffects(makeState({ avatarZone: [sunny, hellGuard] }));
      expect(calculateNetPower(board2.players.p1.avatarZone.find(c => c.instanceId === 'guard')!), `${printId}-${rarity} guard`).toBe(hellGuard.card.power);
    }
  });

  it('ODY1-026 / SD02-004 (ริกกี้ เพื่อนรัก): จุติ returns up to 3 "กุ่ย"/"ฮอล"/"นาย" cards from Hell (excluding นายนิรยบาล), shuffles Deck, draws 1; also draws 1 when 0 matches in Hell', () => {
    for (const printId of ['ODY1-026', 'SD02-004'] as const) {
      const ricky = makeInstance(printId, `ricky-${printId}`, 'p1');
      const hKui = makeInstance('SD02-001', 'h-kui', 'p1');
      const hHall = makeInstance('SD02-002', 'h-hall', 'p1');
      const hNai = makeInstance('SD02-003', 'h-nai', 'p1');
      const hExtra = makeInstance('BT09-012', 'h-kui2', 'p1');
      const hGuard = makeInstance('KD02-003', 'h-guard', 'p1'); // NOT delimited "นาย"
      const deckCard = makeInstance('BT01-038', 'deck-1', 'p1', { isFaceUp: false }, 'SR');

      // 1. 4 eligible + 1 non-eligible in Hell -> candidate list has ONLY the 4 delimited กุ่ย/ฮอล/นาย, maxSelect 3, minSelect 0
      const state = makeState({
        avatarZone: [ricky],
        hell: [hKui, hHall, hNai, hExtra, hGuard],
        deck: [deckCard]
      });
      const juti = executeCardAbility(state, 'p1', ricky, 'SUMMON_JUTI');
      const pending = juti.state.pendingHellChoice;
      expect(pending).toBeDefined();
      expect(pending?.minSelect).toBe(0);
      expect(pending?.maxSelect).toBe(3);
      expect(pending?.candidateInstanceIds).toEqual([hKui.instanceId, hHall.instanceId, hNai.instanceId, hExtra.instanceId]);

      const resolved = resolveHellChoice(juti.state, 'p1', [hKui.instanceId, hHall.instanceId, hNai.instanceId], pending!.expectedRevision);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        // 3 returned to Deck (1+3=4), then 1 drawn -> Deck has 3, Hand has 1, Hell has [hExtra, hGuard]
        expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toEqual([hExtra.instanceId, hGuard.instanceId]);
        expect(resolved.state.players.p1.deck.length).toBe(3);
        expect(resolved.state.players.p1.hand.length).toBe(1);
        expect(resolved.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
        expect(resolved.state.gameEvents?.some(e => e.event.type === 'CARD_DRAWN')).toBe(true);
      }

      // 2. 0 matching cards in Hell ("สูงสุด 3 ใบ") -> still shuffles Deck and draws 1 card!
      const emptyHellState = makeState({ avatarZone: [ricky], hell: [hGuard], deck: [deckCard] });
      const zeroRes = executeCardAbility(emptyHellState, 'p1', ricky, 'SUMMON_JUTI');
      expect(zeroRes.state.pendingHellChoice).toBeUndefined();
      expect(zeroRes.state.players.p1.hand.map(c => c.instanceId)).toEqual([deckCard.instanceId]);
      expect(zeroRes.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
      expect(zeroRes.state.gameEvents?.some(e => e.event.type === 'CARD_DRAWN')).toBe(true);
    }
  });

  it('AI Driver cleanly resolves BT09-012 Scout 7 and ODY1-026 Hell Choice without stalling', () => {
    // 1. AI resolves BT09-012 Scout 7 pendingDeckChoice and selects Cost 6 วีรบุรุษปากซอย
    const kui = makeInstance('BT09-012', 'ai-kui', 'p2', { summonedWithExactGem: true });
    const hero6 = makeInstance('SD02-005', 'ai-hero6', 'p2', { isFaceUp: false }, 'UR');
    const fillers = Array.from({ length: 6 }, (_, i) => makeInstance('SD02-001', `ai-d-${i}`, 'p2', { isFaceUp: false }));
    const scoutState = executeCardAbility(
      makeState({}, { avatarZone: [kui], deck: [hero6, ...fillers] }, { currentTurnPlayerIndex: 1 }),
      'p2',
      kui,
      'SUMMON_JUTI'
    ).state;
    expect(scoutState.pendingDeckChoice).toBeDefined();
    const aiScoutStep = runAiTurnStep(scoutState, 'p2');
    expect(aiScoutStep.kind).toBe('APPLIED');
    expect(aiScoutStep.state.pendingDeckChoice).toBeUndefined();
    expect(aiScoutStep.state.players.p2.hand.map(c => c.instanceId)).toContain(hero6.instanceId);

    // 2. AI resolves ODY1-026 Hell Choice -> returns up to 3 cards and draws 1
    const ricky = makeInstance('ODY1-026', 'ai-ricky', 'p2');
    const hellCards = [
      makeInstance('SD02-001', 'ah1', 'p2'),
      makeInstance('SD02-002', 'ah2', 'p2')
    ];
    const deckCard = makeInstance('SD02-003', 'ad1', 'p2', { isFaceUp: false });
    const hellState = executeCardAbility(
      makeState({}, { avatarZone: [ricky], hell: hellCards, deck: [deckCard] }, { currentTurnPlayerIndex: 1 }),
      'p2',
      ricky,
      'SUMMON_JUTI'
    ).state;
    expect(hellState.pendingHellChoice).toBeDefined();
    const aiHellStep = runAiTurnStep(hellState, 'p2');
    expect(aiHellStep.kind).toBe('APPLIED');
    expect(aiHellStep.state.pendingHellChoice).toBeUndefined();
    expect(aiHellStep.state.players.p2.hell.length).toBe(0);
    expect(aiHellStep.state.players.p2.hand.length).toBe(1);
    expect(aiHellStep.state.players.p2.deck.length).toBe(2);
  });
});
