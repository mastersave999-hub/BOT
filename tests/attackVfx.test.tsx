import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AttackVFX,
  createStrikeParticles,
  strikeFromBattleEndedEvent,
  type AttackStrikeEvent,
} from '../src/components/game/AttackVFX';
import { declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { subscribeGameEvents, type GameEvent } from '../src/engine/gameEvents';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

function makeCard(id: string, overrides: Partial<Card> = {}): CardInstance {
  const ownerId = id.startsWith('p2') ? 'p2' : 'p1';
  return {
    instanceId: id,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: id,
      name: overrides.name ?? id,
      type: overrides.type ?? 'Avatar',
      subtype: overrides.subtype ?? null,
      soi: 1,
      cost: overrides.cost ?? 0,
      gem: overrides.gem ?? 0,
      gemColor: overrides.gemColor ?? 'แดง',
      power: overrides.power ?? 0,
      symbol: overrides.symbol ?? null,
      color: overrides.color ?? 'แดง',
      rarity: overrides.rarity ?? 'C',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      mainEffect: overrides.mainEffect ?? '',
      imageUrl: 'https://cdn.bottcg.com/cards/test.png',
    },
  };
}

function makePlayer(id: string, name: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [makeCard(`${id}-d1`, { type: 'Magic' })],
    hand: [],
    lifeDeck: [{ ...makeCard(`${id}-l1`, { type: 'Life' }), isFaceUp: false }],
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

function makeBattleState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'attack-vfx-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'BATTLE',
    turnNumber: 2,
    roundNumber: 1,
    landMagicZone: null,
    players: {
      p1: makePlayer('p1', 'Player 1', 0),
      p2: makePlayer('p2', 'Player 2', 1),
    },
    eventLog: [],
    ...overrides,
  };
}

describe('AttackVFX & resolveDeclaredBattle strike integration', () => {
  it('generates deterministic radial particle vectors for any strike seed', () => {
    const a = createStrikeParticles('strike-1', 14);
    const b = createStrikeParticles('strike-1', 14);
    const c = createStrikeParticles('strike-2', 14);

    expect(a).toHaveLength(14);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    for (const particle of a) {
      expect(particle.angleDeg).toBeGreaterThanOrEqual(0);
      expect(particle.angleDeg).toBeLessThan(360);
      expect(particle.distance).toBeGreaterThan(0);
    }
  });

  it('dispatches a strike-enriched BATTLE_ENDED event when resolveDeclaredBattle resolves Avatar & shield combat', () => {
    const attacker = makeCard('p1-atk', { name: 'นักสู้เพลิง', power: 6 });
    const target = makeCard('p2-target', { name: 'เป้าหมาย', power: 2 });
    const shield = makeCard('p2-shield', { name: 'ผู้พิทักษ์โล่', power: 4, mainEffect: 'โล่มนุษย์' });
    const state = makeBattleState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [attacker] }),
        p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [target, shield] }),
      },
    });

    const receivedEvents: GameEvent[] = [];
    const unsubscribe = subscribeGameEvents((event) => {
      receivedEvents.push(event);
    });

    try {
      const declared = declareAttack(state, attacker.instanceId, {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: target.instanceId,
      })!;
      const resolved = resolveDeclaredBattle(declared);
      expect(resolved.ok).toBe(true);

      const battleEnded = receivedEvents.find(event => event.type === 'BATTLE_ENDED');
      expect(battleEnded).toBeDefined();
      const strike = strikeFromBattleEndedEvent(battleEnded!);
      expect(strike).toEqual(
        expect.objectContaining({
          attackerId: attacker.instanceId,
          targetId: shield.instanceId,
          playerId: 'p1',
          targetType: 'AVATAR',
          targetPlayerId: 'p2',
          attackerName: 'นักสู้เพลิง',
          targetName: 'ผู้พิทักษ์โล่',
          attackPower: 6,
          redirectedByShield: true,
          destroyedDefender: true,
          destroyedAttacker: false,
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  it('dispatches a LIFE strike event when resolveDeclaredBattle resolves a direct LIFE attack', () => {
    const attacker = makeCard('p1-finisher', { name: 'มังกรไฟ', power: 5 });
    const state = makeBattleState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0, { avatarZone: [attacker] }),
        p2: makePlayer('p2', 'Player 2', 1, { avatarZone: [] }),
      },
    });

    const receivedStrikes: AttackStrikeEvent[] = [];
    const unsubscribe = subscribeGameEvents((event) => {
      const strike = strikeFromBattleEndedEvent(event);
      if (strike) receivedStrikes.push(strike);
    });

    try {
      const declared = declareAttack(state, attacker.instanceId, {
        type: 'LIFE',
        playerId: 'p2',
      })!;
      const resolved = resolveDeclaredBattle(declared);
      expect(resolved.ok).toBe(true);
      expect(receivedStrikes).toHaveLength(1);
      expect(receivedStrikes[0]).toEqual(
        expect.objectContaining({
          targetType: 'LIFE',
          targetId: 'p2:LIFE',
          attackerName: 'มังกรไฟ',
          targetName: 'LIFE',
          attackPower: 5,
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  it('renders Framer Motion AttackVFX overlay, particles, and combat labels cleanly', () => {
    const avatarMarkup = renderToStaticMarkup(
      <AttackVFX
        strikes={[
          {
            id: 'strike-avatar-1',
            attackerId: 'a1',
            targetId: 'd1',
            playerId: 'p1',
            targetType: 'AVATAR',
            attackerName: 'อัศวิน',
            targetName: 'ผู้ป้องกัน',
            attackPower: 7,
            destroyedDefender: true,
          },
        ]}
      />,
    );
    expect(avatarMarkup).toContain('data-testid="attack-vfx-strike"');
    expect(avatarMarkup).toContain('data-testid="attack-vfx-particle"');
    expect(avatarMarkup).toContain('ทำลายเป้าหมาย!');
    expect(avatarMarkup).toContain('PWR 7');
    expect(avatarMarkup).toContain('อัศวิน → ผู้ป้องกัน');

    const lifeMarkup = renderToStaticMarkup(
      <AttackVFX
        strikes={[
          {
            id: 'strike-life-1',
            attackerId: 'a2',
            targetId: 'p2:LIFE',
            playerId: 'p1',
            targetType: 'LIFE',
            attackerName: 'มังกรไฟ',
            targetName: 'LIFE',
            attackPower: 5,
          },
        ]}
      />,
    );
    expect(lifeMarkup).toContain('data-target-type="LIFE"');
    expect(lifeMarkup).toContain('LIFE STRIKE!');
    expect(lifeMarkup).toContain('มังกรไฟ → LIFE');
  });
});
