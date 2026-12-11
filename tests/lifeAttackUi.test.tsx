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

  it('collapses 4 equipped Modification cards into ONE pointer-events-none badge and keeps 1-equip truncated', () => {
    const mod1 = makeCard('p1-mod-1', 'Magic', 0);
    mod1.card.subtype = 'Modification';
    mod1.card.name = 'อาวุธหุ่น Alpha';
    const mod2 = makeCard('p1-mod-2', 'Magic', 0);
    mod2.card.subtype = 'Modification';
    mod2.card.name = 'อาวุธหุ่น Beta';
    const mod3 = makeCard('p1-mod-3', 'Magic', 0);
    mod3.card.subtype = 'Modification';
    mod3.card.name = 'อาวุธหุ่น Gamma';
    const mod4 = makeCard('p1-mod-4', 'Magic', 0);
    mod4.card.subtype = 'Modification';
    mod4.card.name = 'อาวุธหุ่น Delta';

    const singleMod = makeCard('p1-mod-single', 'Magic', 0);
    singleMod.card.subtype = 'Modification';
    singleMod.card.name = 'หนึ่งเดียวเพื่อทุกอย่าง';

    const multiEquipAvatar = makeCard('p1-av-multi', 'Avatar', 4);
    multiEquipAvatar.slotIndex = 1;
    multiEquipAvatar.attachedInstances = [mod1, mod2, mod3, mod4];

    const singleEquipAvatar = makeCard('p1-av-single', 'Avatar', 5);
    singleEquipAvatar.slotIndex = 2;
    singleEquipAvatar.attachedInstances = [singleMod];

    const state: GameState = {
      id: 'playmat-multi-mod-ui-test',
      mode: 'DUEL',
      playerOrder: ['p1', 'p2'],
      currentTurnPlayerIndex: 0,
      currentPhase: 'MAIN',
      turnNumber: 3,
      roundNumber: 2,
      players: {
        p1: makePlayer('p1', 0, { avatarZone: [multiEquipAvatar, singleEquipAvatar] }),
        p2: makePlayer('p2', 1, { avatarZone: [] }),
      },
      landMagicZone: null,
      eventLog: [],
    };

    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="p1" onExitToMenu={() => {}} />
    );

    const badgeMatches = html.match(/data-testid="avatar-equipped-badge"/g) ?? [];
    expect(badgeMatches).toHaveLength(2);
    expect(html).toContain('สวมใส่ ×4');
    expect(html).toContain('หนึ่งเดียวเพื่อทุกอย่าง');
    expect(html).not.toContain('ดูการ์ดที่สวมใส่:');
    expect(html).not.toContain('อาวุธหุ่น Alpha</span>');
  });
});
