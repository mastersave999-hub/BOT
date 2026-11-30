import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Playmat } from '../src/components/game/Playmat';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

vi.mock('../src/engine/soundEngine', () => ({
  getSoundPreferences: () => ({ muted: true, volume: 0 }),
  playSfx: vi.fn(),
  toggleSoundMuted: vi.fn(),
}));

function makeCard(id: string, type: Card['type'], power: number, mainEffect = ''): CardInstance {
  const ownerId = id.startsWith('p2') ? 'p2' : 'p1';
  return {
    instanceId: id,
    card: {
      printId: id,
      name: id,
      type,
      subtype: null,
      cost: 0,
      gem: 0,
      power,
      color: 'แดง',
      rarity: 'C',
      mainEffect,
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      imageUrl: '',
    },
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: type !== 'Life',
    attachedInstances: [],
    layerModifiers: [],
  };
}

function makePlayer(id: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id === 'p1' ? 'ผู้เล่น 1' : 'คู่แข่ง',
    seat,
    deck: [],
    hand: [],
    lifeDeck: [makeCard(`${id}-life-1`, 'Life', 0), makeCard(`${id}-life-2`, 'Life', 0)],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...partial,
  };
}

function makePendingAttackState(options: { oppHasDefender: boolean; attackerEffect?: string }): GameState {
  const attacker = makeCard('p1-attacker', 'Avatar', 5, options.attackerEffect ?? '');
  attacker.isRested = true;
  const defender = makeCard('p2-defender', 'Avatar', 3);
  return {
    id: 'life-attack-ui-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'BATTLE',
    turnNumber: 2,
    roundNumber: 1,
    players: {
      p1: makePlayer('p1', 0, { avatarZone: [attacker] }),
      p2: makePlayer('p2', 1, { avatarZone: options.oppHasDefender ? [defender] : [] }),
    },
    battleContext: {
      attackerInstanceId: attacker.instanceId,
      targetType: 'PENDING',
      step: 1,
      snapshotPower: 5,
      unityHelpers: [],
      isDirectEggKick: false,
    },
    landMagicZone: null,
    eventLog: [],
  };
}

describe('Playmat direct LIFE attack UI', () => {
  it('renders direct LIFE attack buttons in the confirmation bar, empty Avatar zone, and LIFE zone when opponent has 0 Avatars', () => {
    const state = makePendingAttackState({ oppHasDefender: false });
    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="p1" onExitToMenu={() => {}} />
    );
    expect(html).toContain('โจมตี LIFE คู่แข่ง! (เหลือ 2)');
    expect(html).toContain('โจมตี LIFE โดยตรง!');
    expect(html).toContain('ตี LIFE!');
  });

  it('hides direct LIFE attack buttons and explains blockers when opponent has an Avatar and attacker lacks เตะไข่', () => {
    const state = makePendingAttackState({ oppHasDefender: true });
    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="p1" onExitToMenu={() => {}} />
    );
    expect(html).not.toContain('โจมตี LIFE คู่แข่ง!');
    expect(html).not.toContain('โจมตี LIFE โดยตรง!');
    expect(html).toContain('ยังมี Avatar ขวางอยู่');
  });

  it('shows the direct LIFE attack button even past defenders when the attacker has เตะไข่', () => {
    const state = makePendingAttackState({ oppHasDefender: true, attackerEffect: 'เตะไข่' });
    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="p1" onExitToMenu={() => {}} />
    );
    expect(html).toContain('โจมตี LIFE คู่แข่ง! (เหลือ 2)');
    expect(html).toContain('ตี LIFE!');
  });
});
