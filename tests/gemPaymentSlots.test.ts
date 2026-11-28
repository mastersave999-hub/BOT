import { describe, expect, it } from 'vitest';
import type { CardInstance, CardType, GameState } from '../src/engine/types.js';
import { canPayCost, validateGemPayment } from '../src/engine/gemPayment.js';
import { getLegalSummonSlots, getSummonSlotCount, insertAvatarAtSlot, payGemAndPlayFromHand } from '../src/engine/gameRules.js';

function makeCard(
  instanceId: string,
  options: { type?: CardType; gem?: number; gemColor?: string | null; color?: string; name?: string } = {}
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
    id: 'gem-payment-slots',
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

describe('GEM payment: same-color cards count toward the Cost', () => {
  it('sums multiple same-color GEM cards toward the required Cost', () => {
    const avatar = makeCard('red-avatar', { type: 'Avatar', gem: 0, color: 'แดง' });
    const gemOne = makeCard('red-gem-1', { gem: 1, gemColor: 'แดง', color: 'แดง' });
    const gemTwo = makeCard('red-gem-2', { gem: 2, gemColor: 'แดง', color: 'แดง' });

    // Two same-color GEM cards together cover Cost 3 — neither may be blocked.
    expect(validateGemPayment([avatar, gemOne, gemTwo], avatar, ['red-gem-1', 'red-gem-2'], 3).valid).toBe(true);
    expect(canPayCost([avatar, gemOne, gemTwo], avatar, 3)).toBe(true);
  });

  it('counts a same-color Avatar GEM toward another Avatar summon (Rule Book 3.2 p.6)', () => {
    const target = makeCard('target-avatar', { type: 'Avatar', gem: 0, color: 'แดง', name: 'Target' });
    const bankAvatar = makeCard('bank-avatar', { type: 'Avatar', gem: 2, gemColor: 'แดง', color: 'แดง', name: 'แบงค์' });

    expect(validateGemPayment([target, bankAvatar], target, ['bank-avatar'], 2).valid).toBe(true);
    expect(canPayCost([target, bankAvatar], target, 2)).toBe(true);
  });
});

describe('GEM payment: colorless (ไร้สี) GEM pays any colored Cost', () => {
  const redAvatar = makeCard('red-avatar', { type: 'Avatar', gem: 0, color: 'แดง' });
  const blueConstruct = makeCard('blue-construct', { type: 'Construct', gem: 0, color: 'ฟ้า' });
  const colorlessGem = makeCard('colorless-gem', { gem: 3, gemColor: 'ไร้สี', color: 'ไร้สี' });

  it('validates a colorless GEM for a red Avatar and a blue Construct', () => {
    expect(validateGemPayment([redAvatar, colorlessGem], redAvatar, ['colorless-gem'], 3).valid).toBe(true);
    expect(validateGemPayment([blueConstruct, colorlessGem], blueConstruct, ['colorless-gem'], 3).valid).toBe(true);
    expect(canPayCost([redAvatar, colorlessGem], redAvatar, 3)).toBe(true);
  });

  it('the engine Cost Step accepts the aura-colorless payment (payGemAndPlayFromHand)', () => {
    // "สภาแบงค์" (BT06-061): every "แบงค์" Avatar in hand has Cost -1 and its
    // Gem becomes colorless — the engine command must honour the same rule the
    // legality layer used, so a red แบงค์ GEM can pay for a BLUE Avatar.
    const blueTarget = makeCard('blue-target', { type: 'Avatar', gem: 0, color: 'ฟ้า', name: 'Blue Avatar' });
    const bankGem = makeCard('bank-gem', { type: 'Avatar', gem: 2, gemColor: 'แดง', color: 'แดง', name: 'แบงค์ ศิลาฤทธิ์' });
    const state = makeState();
    state.players.p1.hand.push(blueTarget, bankGem);

    const blocked = payGemAndPlayFromHand(state, 'p1', blueTarget.instanceId, [bankGem.instanceId], 2);
    expect(blocked.ok).toBe(false);

    const summoned = payGemAndPlayFromHand(state, 'p1', blueTarget.instanceId, [bankGem.instanceId], 2, {
      colorlessGemInstanceIds: new Set([bankGem.instanceId])
    });
    expect(summoned.ok).toBe(true);
    expect(summoned.state.players.p1.avatarZone.map(card => card.instanceId)).toEqual(['blue-target']);
    expect(summoned.state.players.p1.hand).toHaveLength(0);
    expect(summoned.state.players.p1.hell.map(card => card.instanceId)).toEqual(['bank-gem']);
  });
});

describe('Avatar Zone slot placement (Rule Book 3.2 Board Area 1)', () => {
  const avatar = makeCard('new-avatar', { type: 'Avatar', gem: 0 });

  it('offers slots 1..4 on an empty or Avatar-only zone', () => {
    const player = { avatarZone: [] as CardInstance[] };
    expect(getSummonSlotCount(player)).toBe(4);
    expect(getLegalSummonSlots(player, avatar)).toEqual([1, 2, 3, 4]);
  });

  it('offers slots 1..6 once Tokens are active', () => {
    const token = makeCard('token-1', { type: 'Token' as CardType, gem: 0 });
    const player = { avatarZone: [token] };
    expect(getSummonSlotCount(player)).toBe(6);
    expect(getLegalSummonSlots(player, avatar)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('offers no slot when the summon would break the 4-Avatar or 6-total limit', () => {
    const fourAvatars = [1, 2, 3, 4].map(index => makeCard(`avatar-${index}`, { type: 'Avatar', gem: 0 }));
    const twoTokens = [1, 2].map(index => makeCard(`token-${index}`, { type: 'Token' as CardType, gem: 0 }));
    const fullZone = { avatarZone: [...fourAvatars, ...twoTokens] };
    expect(getLegalSummonSlots(fullZone, avatar)).toEqual([]);
  });

  it('insertAvatarAtSlot places the card at the chosen 1-based position', () => {
    const existing = [makeCard('a1', { type: 'Avatar', gem: 0 }), makeCard('a2', { type: 'Avatar', gem: 0 })];
    const placed = insertAvatarAtSlot({ avatarZone: existing }, avatar, 2);
    expect(placed.ok).toBe(true);
    expect(placed.avatarZone.map(card => card.instanceId)).toEqual(['a1', 'new-avatar', 'a2']);

    const appended = insertAvatarAtSlot({ avatarZone: existing }, avatar, 3);
    expect(appended.ok).toBe(true);
    expect(appended.avatarZone.map(card => card.instanceId)).toEqual(['a1', 'a2', 'new-avatar']);
  });

  it('rejects an illegal slot without mutating the zone', () => {
    const existing = [makeCard('a1', { type: 'Avatar', gem: 0 })];
    const rejected = insertAvatarAtSlot({ avatarZone: existing }, avatar, 5);
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBeTruthy();
    expect(rejected.avatarZone).toEqual(existing);
  });
});
