import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState } from '../src/engine/types.js';
import { autoApproveManualOverride, beginManualOverride } from '../src/engine/hybridMode.js';
import { pileTopCard, pileTopToBottom } from '../src/engine/zoneOrder.js';

const base: Card = {
  printId: 'SD01-001',
  name: 'Fixture',
  type: 'Avatar',
  soi: 1,
  cost: 0,
  gem: 0,
  power: 1,
  color: 'แดง',
  rarity: 'C',
  isOnlyOne: false,
  isBias: false,
  isCollab: false,
  mainEffect: '',
  imageUrl: 'https://cdn.bottcg.com/cards/test.png'
};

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
  const p1 = player('p1', 0);
  const p2 = player('p2', 1);
  p1.hand.push(instance('hand-avatar', 'p1', { ...base, name: 'Hand Avatar' }));
  p1.avatarZone.push(instance('field-avatar-1', 'p1', { ...base, name: 'Field 1' }));
  return {
    id: 'manual-summon-zone-order',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    players: { p1, p2 },
    landMagicZone: null,
    eventLog: []
  };
}

describe('Universal Manual Resolver: Summon Avatar from Hand to Selected Slot', () => {
  it('summons a hand Avatar into the chosen Avatar Zone slot (slot 2 of 4)', () => {
    const state = makeState();
    const staged = beginManualOverride(
      state,
      'p1',
      { kind: 'SUMMON_FROM_HAND', playerId: 'p1', handInstanceId: 'hand-avatar', slotIndex: 2 },
      { cardName: 'Hand Avatar', cardStatus: 'UNSUPPORTED' },
      'cmd-summon-1'
    );
    expect(staged.ok).toBe(true);

    const applied = autoApproveManualOverride(staged.state);
    expect(applied.ok).toBe(true);
    const after = applied.state.players.p1;
    // Slot 2 inserts the new Avatar before the existing field Avatar.
    expect(after.avatarZone.map(card => card.instanceId)).toEqual(['field-avatar-1', 'hand-avatar']);
    expect(after.hand.map(card => card.instanceId)).toEqual([]);
    const summoned = after.avatarZone.find(card => card.instanceId === 'hand-avatar');
    expect(summoned?.isFaceUp).toBe(true);
    expect(summoned?.isRested).toBe(false);
    expect(applied.state.gameEvents?.some(item => item.event.type === 'AVATAR_SUMMONED' && item.event.instanceId === 'hand-avatar')).toBe(true);
  });

  it('rejects an out-of-range slot and a non-Avatar hand card', () => {
    const state = makeState();
    const badSlot = beginManualOverride(
      state,
      'p1',
      { kind: 'SUMMON_FROM_HAND', playerId: 'p1', handInstanceId: 'hand-avatar', slotIndex: 5 },
      undefined,
      'cmd-summon-bad-slot'
    );
    expect(badSlot.ok).toBe(false);

    const magicHand = makeState();
    magicHand.players.p1.hand.push(instance('hand-magic', 'p1', { ...base, type: 'Magic', name: 'Hand Magic' }));
    const notAvatar = beginManualOverride(
      magicHand,
      'p1',
      { kind: 'SUMMON_FROM_HAND', playerId: 'p1', handInstanceId: 'hand-magic', slotIndex: 1 },
      undefined,
      'cmd-summon-magic'
    );
    expect(notAvatar.ok).toBe(false);
  });

  it('fills all 4 Avatar-only slots but stops at the 4-Avatar limit', () => {
    let state = makeState();
    // Start from an empty Avatar Zone so the 4-Avatar limit is the binding cap.
    state = { ...state, players: { ...state.players, p1: { ...state.players.p1, avatarZone: [] } } };
    for (const slotIndex of [1, 2, 3, 4]) {
      const handId = `hand-avatar-${slotIndex}`;
      state = {
        ...state,
        players: {
          ...state.players,
          p1: { ...state.players.p1, hand: [instance(handId, 'p1', { ...base, name: 'Hand Avatar' })] }
        }
      };
      const staged = beginManualOverride(
        state,
        'p1',
        { kind: 'SUMMON_FROM_HAND', playerId: 'p1', handInstanceId: handId, slotIndex },
        undefined,
        `cmd-slot-${slotIndex}`
      );
      expect(staged.ok).toBe(true);
      state = autoApproveManualOverride(staged.state).state;
    }
    expect(state.players.p1.avatarZone).toHaveLength(4);
    // A fifth Avatar would break the 4-Avatar limit.
    const fifth = beginManualOverride(
      state,
      'p1',
      { kind: 'SUMMON_FROM_HAND', playerId: 'p1', handInstanceId: 'hand-avatar', slotIndex: 1 },
      undefined,
      'cmd-slot-5'
    );
    expect(fifth.ok).toBe(false);
  });
});

describe('Public pile viewer order (Hell / Dark Dimension)', () => {
  it('lists cards top (newest) → bottom (oldest) and exposes the top card', () => {
    const pile = ['oldest', 'middle', 'newest'];
    expect(pileTopToBottom(pile)).toEqual(['newest', 'middle', 'oldest']);
    expect(pileTopCard(pile)).toBe('newest');
    expect(pileTopCard([])).toBeNull();
    expect(pileTopToBottom([])).toEqual([]);
    // The source pile is never mutated.
    expect(pile).toEqual(['oldest', 'middle', 'newest']);
  });
});
