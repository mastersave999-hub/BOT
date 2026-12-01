import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types.js';
import { canPayCost, validateGemPayment, trimGemPaymentToMinimal } from '../src/engine/gemPayment.js';
import { getLegalSummonSlots, getSummonSlotCount, insertAvatarAtSlot } from '../src/engine/gameRules.js';
import { autoApproveManualOverride, beginManualOverride } from '../src/engine/hybridMode.js';

function makeCard(
  instanceId: string,
  options: { type?: Card['type']; gem?: number; gemColor?: string | null; color?: string; name?: string } = {}
): CardInstance {
  const color = options.color ?? 'แดง';
  return {
    instanceId,
    ownerId: 'p1',
    controllerId: 'p1',
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: instanceId,
      name: options.name ?? instanceId,
      type: options.type ?? 'Magic',
      cost: 0,
      gem: options.gem ?? 1,
      gemColor: options.gemColor === undefined ? 'แดง' : options.gemColor,
      power: 0,
      color,
      rarity: 'C',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      mainEffect: '',
      imageUrl: 'https://cdn.bottcg.com/cards/test.png'
    }
  };
}

function makeState(): GameState {
  const player = (id: string, seat: number) => ({
    id,
    name: id,
    seat,
    deck: [] as CardInstance[],
    hand: [] as CardInstance[],
    lifeDeck: [] as CardInstance[],
    avatarZone: [] as CardInstance[],
    constructZone: [] as CardInstance[],
    magicZone: [] as CardInstance[],
    hell: [] as CardInstance[],
    darkDimension: [] as CardInstance[],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  });
  return {
    id: 'hotfix-life-gem-slots',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    players: { p1: player('p1', 0), p2: player('p2', 1) },
    landMagicZone: null,
    eventLog: []
  };
}

describe('Hotfix: GEM payment counts same-color and colorless GEMs accurately', () => {
  const redAvatar = makeCard('red-avatar', { type: 'Avatar', gem: 0, color: 'แดง', name: 'Cost 4 Red Avatar' });

  it('canPayCost accepts a hand of same-color GEM cards covering the Cost', () => {
    const redGemTwoA = makeCard('red-gem-2a', { gem: 2, gemColor: 'แดง', color: 'แดง' });
    const redGemTwoB = makeCard('red-gem-2b', { gem: 2, gemColor: 'แดง', color: 'แดง' });
    const blueCard = makeCard('blue-card', { gem: 3, gemColor: 'ฟ้า', color: 'ฟ้า' });

    const hand = [redAvatar, redGemTwoA, redGemTwoB, blueCard];
    expect(canPayCost(hand, redAvatar, 4)).toBe(true);
  });

  it('canPayCost accepts colorless (ไร้สี) GEM cards for any colored Cost', () => {
    const colorlessGem = makeCard('colorless-gem', { gem: 4, gemColor: 'ไร้สี', color: 'ไร้สี' });
    const hand = [redAvatar, colorlessGem];
    expect(canPayCost(hand, redAvatar, 4)).toBe(true);
    expect(validateGemPayment(hand, redAvatar, ['colorless-gem'], 4).valid).toBe(true);
  });

  it('validateGemPayment strictly rejects oversized same-color selections per Rule Book 3.2 p.6 while trimGemPaymentToMinimal finds the minimal subset', () => {
    const redGemTwoA = makeCard('red-gem-2a', { gem: 2, gemColor: 'แดง', color: 'แดง' });
    const redGemOne = makeCard('red-gem-1', { gem: 1, gemColor: 'แดง', color: 'แดง' });
    const redGemTwoB = makeCard('red-gem-2b', { gem: 2, gemColor: 'แดง', color: 'แดง' });
    const hand = [redAvatar, redGemTwoA, redGemOne, redGemTwoB];

    // Rule Book 3.2 p.6: 2 + 1 + 2 = 5 includes unnecessary GEM 1 -> strictly rejected.
    expect(validateGemPayment(hand, redAvatar, ['red-gem-2a', 'red-gem-1', 'red-gem-2b'], 4).valid).toBe(false);

    // The standalone trim helper resolves to the legal minimal subset {2, 2} without mutating hand.
    const minimal = trimGemPaymentToMinimal(hand, redAvatar, ['red-gem-2a', 'red-gem-1', 'red-gem-2b'], 4);
    expect(minimal).toEqual(['red-gem-2a', 'red-gem-2b']);
    const validation = validateGemPayment(hand, redAvatar, minimal, 4);
    expect(validation.valid).toBe(true);
    expect(validation.total).toBe(4);
    expect(validation.exactGemPaid).toBe(true);
  });

  it('validateGemPayment mixes same-color and colorless GEMs legally and rejects unnecessary extra cards', () => {
    const redGemTwo = makeCard('red-gem-2', { gem: 2, gemColor: 'แดง', color: 'แดง' });
    const colorlessGemThree = makeCard('colorless-gem-3', { gem: 3, gemColor: 'ไร้สี', color: 'ไร้สี' });
    const colorlessGemOne = makeCard('colorless-gem-1', { gem: 1, gemColor: 'ไร้สี', color: 'ไร้สี' });
    const hand = [redAvatar, redGemTwo, colorlessGemThree, colorlessGemOne];

    // 2 + 3 + 1 = 6 has unnecessary GEM 1 -> strictly rejected per Rule Book 3.2 p.6.
    expect(validateGemPayment(hand, redAvatar, ['red-gem-2', 'colorless-gem-3', 'colorless-gem-1'], 4).valid).toBe(false);

    // Minimal mixed set {2, 3} = 5 (overpayment with no removable card) -> accepted.
    const minimal = trimGemPaymentToMinimal(hand, redAvatar, ['red-gem-2', 'colorless-gem-3', 'colorless-gem-1'], 4);
    expect(minimal).toEqual(['red-gem-2', 'colorless-gem-3']);
    const validation = validateGemPayment(hand, redAvatar, minimal, 4);
    expect(validation.valid).toBe(true);
    expect(validation.total).toBe(5);
    expect(validation.effectiveSelectedIds).toEqual(['red-gem-2', 'colorless-gem-3']);
  });

  it('still rejects off-color GEM cards and insufficient totals', () => {
    const blueGem = makeCard('blue-gem', { gem: 4, gemColor: 'ฟ้า', color: 'ฟ้า' });
    const redGemOne = makeCard('red-gem-1', { gem: 1, gemColor: 'แดง', color: 'แดง' });
    const hand = [redAvatar, blueGem, redGemOne];

    expect(validateGemPayment(hand, redAvatar, ['blue-gem'], 4).valid).toBe(false);
    expect(validateGemPayment(hand, redAvatar, ['red-gem-1'], 4).valid).toBe(false);
    expect(canPayCost(hand, redAvatar, 4)).toBe(false);
  });
});

describe('Hotfix: summoning into a specific chosen Avatar Zone slot', () => {
  const newAvatar = makeCard('new-avatar', { type: 'Avatar', gem: 0, name: 'New Avatar' });

  it('places the card at the exact chosen slot index (1..4)', () => {
    const existing = [
      makeCard('a1', { type: 'Avatar', gem: 0 }),
      makeCard('a2', { type: 'Avatar', gem: 0 })
    ];
    expect(getSummonSlotCount({ avatarZone: existing })).toBe(4);
    expect(getLegalSummonSlots({ avatarZone: existing }, newAvatar)).toEqual([1, 2, 3, 4]);

    const placed = insertAvatarAtSlot({ avatarZone: existing }, newAvatar, 2);
    expect(placed.ok).toBe(true);
    expect(placed.avatarZone.map(card => card.instanceId)).toEqual(['a1', 'new-avatar', 'a2']);

    const appended = insertAvatarAtSlot({ avatarZone: existing }, newAvatar, 4);
    expect(appended.ok).toBe(true);
    expect(appended.avatarZone.map(card => card.instanceId)).toEqual(['a1', 'a2', 'new-avatar']);
  });

  it('expands to slots 1..6 while Tokens are active and places at slot 6', () => {
    const token = makeCard('token-1', { type: 'Token', gem: 0 });
    const avatar = makeCard('a1', { type: 'Avatar', gem: 0 });
    const zone = { avatarZone: [token, avatar] };
    expect(getSummonSlotCount(zone)).toBe(6);
    expect(getLegalSummonSlots(zone, newAvatar)).toEqual([1, 2, 3, 4, 5, 6]);

    const placed = insertAvatarAtSlot(zone, newAvatar, 6);
    expect(placed.ok).toBe(true);
    expect(placed.avatarZone.map(card => card.instanceId)).toEqual(['token-1', 'a1', 'new-avatar']);
  });

  it('the Universal Manual Resolver summons an Avatar from hand into the chosen slot', () => {
    const state = makeState();
    state.players.p1.hand.push(makeCard('hand-avatar', { type: 'Avatar', gem: 0, name: 'Hand Avatar' }));
    state.players.p1.avatarZone.push(makeCard('field-avatar', { type: 'Avatar', gem: 0, name: 'Field Avatar' }));

    const staged = beginManualOverride(
      state,
      'p1',
      { kind: 'SUMMON_FROM_HAND', playerId: 'p1', handInstanceId: 'hand-avatar', slotIndex: 1 },
      { cardName: 'Hand Avatar', cardStatus: 'UNSUPPORTED' },
      'cmd-hotfix-summon-1'
    );
    expect(staged.ok).toBe(true);

    const applied = autoApproveManualOverride(staged.state);
    expect(applied.ok).toBe(true);
    // Slot 1 inserts the summoned Avatar before the existing field Avatar.
    expect(applied.state.players.p1.avatarZone.map(card => card.instanceId)).toEqual(['hand-avatar', 'field-avatar']);
    expect(applied.state.players.p1.hand).toHaveLength(0);
    const summoned = applied.state.players.p1.avatarZone.find(card => card.instanceId === 'hand-avatar');
    expect(summoned?.isFaceUp).toBe(true);
    expect(summoned?.isRested).toBe(false);
  });

  it('the Manual Resolver rejects an illegal slot without staging the override', () => {
    const state = makeState();
    state.players.p1.hand.push(makeCard('hand-avatar', { type: 'Avatar', gem: 0, name: 'Hand Avatar' }));

    const rejected = beginManualOverride(
      state,
      'p1',
      { kind: 'SUMMON_FROM_HAND', playerId: 'p1', handInstanceId: 'hand-avatar', slotIndex: 5 },
      undefined,
      'cmd-hotfix-summon-bad'
    );
    expect(rejected.ok).toBe(false);
  });
});
