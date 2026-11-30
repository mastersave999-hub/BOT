import { describe, expect, it } from 'vitest';
import { declareAttack } from '../src/engine/combatKeywords';
import { isGameStateValidForSync, isLegalGameStateSync, redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { openReactionWindow } from '../src/engine/reactionEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

function makeCard(id: string, type: Card['type'], power: number, effect = ''): CardInstance {
  return {
    instanceId: id,
    card: {
      printId: id, name: id, type, subtype: null, cost: 0, gem: 0, power,
      color: 'แดง', rarity: 'C', mainEffect: effect,
      isOnlyOne: false, isBias: false, isCollab: false, imageUrl: ''
    },
    ownerId: id.startsWith('p2') ? 'p2' : 'p1',
    controllerId: id.startsWith('p2') ? 'p2' : 'p1',
    isRested: false, isFaceUp: true, attachedInstances: [], layerModifiers: []
  };
}

function makePlayer(id: string, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id, name: id, seat: id === 'p1' ? 0 : 1, deck: [], hand: [], lifeDeck: [],
    avatarZone: [], constructZone: [], magicZone: [], hell: [], darkDimension: [],
    isCritical: false, reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(), ...partial
  };
}

// Guest (p2) is the ACTIVE player in Battle Phase — the host canonical holds the
// guest's own real LIFE deck only as redacted placeholders (redacted at HELLO).
function makeHostCanonical(): GameState {
  const attacker = makeCard('p2-attacker', 'Avatar', 5);
  const defender = makeCard('p1-defender', 'Avatar', 3);
  const lifeCard = makeCard('p2-life-1', 'Life', 0);
  return {
    id: 'online-attack-sync-repro', mode: 'DUEL', playerOrder: ['p1', 'p2'], currentTurnPlayerIndex: 1,
    currentPhase: 'BATTLE', turnNumber: 2, roundNumber: 1,
    players: {
      p1: makePlayer('p1', { avatarZone: [defender] }),
      p2: makePlayer('p2', { avatarZone: [attacker], lifeDeck: [lifeCard] })
    },
    landMagicZone: null, eventLog: []
  };
}

describe('Online guest attack declaration sync', () => {
  it('guest declareAttack state (no reaction window) passes host sync validation', () => {
    const canonical = makeHostCanonical();
    const guestView = redactLifeCardsForViewer(canonical, 'p2');
    const declared = declareAttack(guestView, 'p2-attacker');
    expect(declared).not.toBeNull();
    expect(isGameStateValidForSync(declared!)).toBe(true);
    expect(isLegalGameStateSync(canonical, declared!, 'p2')).toBe(true);
  });

  it('guest declareAttack state (reaction window open) passes host sync validation', () => {
    const canonical = makeHostCanonical();
    const guestView = redactLifeCardsForViewer(canonical, 'p2');
    const declared = declareAttack(guestView, 'p2-attacker')!;
    const attacker = declared.players.p2.avatarZone[0];
    const withWindow = openReactionWindow(declared, {
      type: 'ATTACK_DECLARED', actorId: 'p2', targetInstanceId: attacker.instanceId,
      targetCardName: attacker.card.name, sourceCardName: attacker.card.name
    }, { type: 'START_ATTACK', actorId: 'p2', sourceCard: attacker });
    expect(isGameStateValidForSync(withWindow)).toBe(true);
    expect(isLegalGameStateSync(canonical, withWindow, 'p2')).toBe(true);
  });
});
