import { describe, expect, it } from 'vitest';
import { confirmAttackTarget, declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { deriveLegalAvatarActions } from '../src/engine/legalActions';
import {
  decodeNetMessage,
  encodeNetMessage,
  isGameStateValidForSync,
  isLegalGameStateSync,
  redactLifeCardsForViewer,
  restoreHiddenZonesFromCanonical
} from '../src/engine/multiplayer';
import { openReactionWindow, passReactionPriority } from '../src/engine/reactionEngine';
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
  const attacker2 = makeCard('p2-attacker-2', 'Avatar', 4);
  const defender = makeCard('p1-defender', 'Avatar', 3);
  const p1Life = makeCard('p1-life-1', 'Life', 0);
  p1Life.isFaceUp = false;
  const p2Life = makeCard('p2-life-1', 'Life', 0);
  p2Life.isFaceUp = false;
  return {
    id: 'online-attack-sync-repro', mode: 'DUEL', playerOrder: ['p1', 'p2'], currentTurnPlayerIndex: 1,
    currentPhase: 'BATTLE', turnNumber: 2, roundNumber: 1,
    players: {
      p1: makePlayer('p1', { avatarZone: [defender], lifeDeck: [p1Life] }),
      p2: makePlayer('p2', { avatarZone: [attacker, attacker2], lifeDeck: [p2Life] })
    },
    landMagicZone: null, eventLog: []
  };
}

describe('Online guest attack declaration & resolution sync', () => {
  it('guest declareAttack state (no reaction window) passes host sync validation and preserves PENDING context in host echo', () => {
    const canonical = makeHostCanonical();
    const guestView = redactLifeCardsForViewer(canonical, 'p2');
    const declared = declareAttack(guestView, 'p2-attacker');
    expect(declared).not.toBeNull();
    expect(isGameStateValidForSync(declared!)).toBe(true);
    expect(isLegalGameStateSync(canonical, declared!, 'p2')).toBe(true);

    // Other ready avatars cannot declare while battleContext is PENDING.
    expect(deriveLegalAvatarActions(declared!, 'p2', declared!.players.p2.avatarZone[1])).toEqual([]);

    // Host restores hidden zones and broadcasts SYNC back to guest; PENDING remains intact for p2.
    const hostAuthoritative = restoreHiddenZonesFromCanonical(declared!, canonical, 'p2');
    const hostEchoToGuest = decodeNetMessage(
      encodeNetMessage({ type: 'SYNC', state: redactLifeCardsForViewer(hostAuthoritative, 'p2'), winner: null })
    );
    expect(hostEchoToGuest?.type).toBe('SYNC');
    if (hostEchoToGuest?.type !== 'SYNC') return;
    expect(hostEchoToGuest.state.battleContext?.targetType).toBe('PENDING');
    expect(hostEchoToGuest.state.battleContext?.attackerInstanceId).toBe('p2-attacker');
    expect(hostEchoToGuest.state.playerOrder[hostEchoToGuest.state.currentTurnPlayerIndex]).toBe('p2');

    // Guest confirms target on opponent Avatar & resolves combat; host accepts sync.
    const confirmed = confirmAttackTarget(hostEchoToGuest.state, {
      type: 'AVATAR', playerId: 'p1', instanceId: 'p1-defender'
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const resolved = resolveDeclaredBattle(confirmed.state);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.battleContext).toBeUndefined();
    expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-defender');
    expect(isGameStateValidForSync(resolved.state)).toBe(true);
    expect(isLegalGameStateSync(hostAuthoritative, resolved.state, 'p2')).toBe(true);
  });

  it('guest direct LIFE attack passes host sync validation and reveals host LIFE identity cleanly', () => {
    const canonical = makeHostCanonical();
    canonical.players.p1.avatarZone = [];
    const guestView = redactLifeCardsForViewer(canonical, 'p2');
    const declared = declareAttack(guestView, 'p2-attacker')!;
    const confirmed = confirmAttackTarget(declared, { type: 'LIFE', playerId: 'p1' });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const resolved = resolveDeclaredBattle(confirmed.state);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.players.p1.lifeDeck[0].isFaceUp).toBe(true);
    expect(isGameStateValidForSync(resolved.state)).toBe(true);
    expect(isLegalGameStateSync(canonical, resolved.state, 'p2')).toBe(true);

    const hostRestored = restoreHiddenZonesFromCanonical(resolved.state, canonical, 'p2');
    expect(hostRestored.players.p1.lifeDeck[0].card.name).toBe('p1-life-1');
    const echoed = redactLifeCardsForViewer(hostRestored, 'p2');
    expect(echoed.players.p1.lifeDeck[0].card.name).toBe('p1-life-1');
  });

  it('guest declareAttack state (reaction window open) passes host sync validation and resolves START_ATTACK with PENDING target', () => {
    const canonical = makeHostCanonical();
    const p2React = makeCard('p2-react-1', 'Magic', 0, 'เมื่อประกาศโจมตี : จั่วการ์ด 1 ใบ');
    p2React.card.subtype = 'React';
    canonical.players.p2.hand = [p2React];
    canonical.players.p2.deck = [makeCard('p2-deck-1', 'Avatar', 2)];

    const guestView = redactLifeCardsForViewer(canonical, 'p2');
    const declared = declareAttack(guestView, 'p2-attacker')!;
    const attacker = declared.players.p2.avatarZone[0];
    const withWindow = openReactionWindow(declared, {
      type: 'ATTACK_DECLARED', actorId: 'p2', targetInstanceId: attacker.instanceId,
      targetCardName: attacker.card.name, sourceCardName: attacker.card.name
    }, { type: 'START_ATTACK', actorId: 'p2', sourceCard: attacker }, { forceOpen: true });
    expect(withWindow.reactionWindow).toBeDefined();
    expect(isGameStateValidForSync(withWindow)).toBe(true);
    expect(isLegalGameStateSync(canonical, withWindow, 'p2')).toBe(true);

    // Host passes reaction priority; START_ATTACK leaves battleContext.targetType === 'PENDING'.
    const hostView = restoreHiddenZonesFromCanonical(withWindow, canonical, 'p2');
    const pass1 = passReactionPriority(hostView, 'p1');
    expect(pass1.ok).toBe(true);
    if (!pass1.ok) return;
    const pass2 = pass1.pendingAction ? pass1 : passReactionPriority(pass1.state, 'p2');
    expect(pass2.ok).toBe(true);
    if (!pass2.ok) return;
    expect(pass2.pendingAction?.type).toBe('START_ATTACK');
    expect(pass2.state.reactionWindow).toBeUndefined();
    expect(pass2.state.battleContext?.targetType).toBe('PENDING');
    expect(pass2.state.battleContext?.attackerInstanceId).toBe('p2-attacker');
  });
});

