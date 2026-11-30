import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Playmat } from '../src/components/game/Playmat';
import type { RoomLink } from '../src/engine/multiplayer';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

vi.mock('../src/engine/soundEngine', () => ({
  getSoundPreferences: () => ({ muted: true, volume: 0 }),
  playSfx: vi.fn(),
  toggleSoundMuted: vi.fn(),
}));

function makeCard(id: string, type: Card['type']): CardInstance {
  const ownerId = id.split('-')[0];
  return {
    instanceId: id,
    card: {
      printId: id,
      name: id,
      type,
      subtype: null,
      cost: 0,
      gem: 0,
      power: 2,
      color: 'แดง',
      rarity: 'C',
      mainEffect: '',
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

function makePlayer(id: string, name: string, seat: number): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [makeCard(`${id}-d1`, 'Avatar'), makeCard(`${id}-d2`, 'Avatar')],
    hand: [makeCard(`${id}-h1`, 'Avatar'), makeCard(`${id}-h2`, 'Avatar')],
    lifeDeck: [makeCard(`${id}-l1`, 'Life')],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
  };
}

const dummyLink: RoomLink = {
  send: vi.fn(),
  onMessage: () => () => {},
  onClose: () => () => {},
  close: vi.fn(),
};

describe('Online Playmat Mulligan UI', () => {
  it('renders Mulligan controls for the pending online player (DUEL & AD_MUA)', () => {
    const state: GameState = {
      id: 'online-ui-mulligan-1',
      mode: 'AD_MUA',
      playerOrder: ['player-2', 'player-3', 'player-1'],
      currentTurnPlayerIndex: 0,
      currentPhase: 'DRAW',
      turnNumber: 1,
      roundNumber: 1,
      roundStartPlayerId: 'player-2',
      pendingMulliganPlayerId: 'player-2',
      mulliganCompletedPlayerIds: [],
      landMagicZone: null,
      players: {
        'player-1': makePlayer('player-1', 'โฮสต์', 0),
        'player-2': makePlayer('player-2', 'ผู้เล่น 2', 1),
        'player-3': makePlayer('player-3', 'ผู้เล่น 3', 2),
      },
      eventLog: [],
    };
    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="player-2" isHost={false} link={dummyLink} roomCode="123456" onExitToMenu={() => {}} />
    );
    expect(html).toContain('Mulligan — แตะการ์ดในมือที่ต้องการเปลี่ยน');
    expect(html).toContain('เก็บมือเดิม');
  });

  it('shows waiting banner and disables Draw while waiting for another online player to Mulligan', () => {
    const state: GameState = {
      id: 'online-ui-mulligan-2',
      mode: 'DUEL',
      playerOrder: ['player-1', 'player-2'],
      currentTurnPlayerIndex: 0,
      currentPhase: 'DRAW',
      turnNumber: 1,
      roundNumber: 1,
      roundStartPlayerId: 'player-1',
      pendingMulliganPlayerId: 'player-2',
      mulliganCompletedPlayerIds: ['player-1'],
      landMagicZone: null,
      players: {
        'player-1': makePlayer('player-1', 'โฮสต์', 0),
        'player-2': makePlayer('player-2', 'เพื่อนออนไลน์', 1),
      },
      eventLog: [],
    };
    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="player-1" isHost={true} link={dummyLink} roomCode="123456" onExitToMenu={() => {}} />
    );
    expect(html).toContain('กำลังรอ เพื่อนออนไลน์ เปลี่ยนมือเทิร์นแรก (Mulligan)…');
    expect(html).toContain('รอ เพื่อนออนไลน์ เปลี่ยนมือ...');
    expect(html).not.toContain('จั่วการ์ด (Draw)');
  });
});
