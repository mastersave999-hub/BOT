import { describe, expect, it } from 'vitest';
import {
  decodeNetMessage,
  encodeNetMessage,
  isGameStateValidForSync,
  isLegalGameStateSync,
  redactLifeCardsForViewer,
  restoreHiddenZonesFromCanonical,
  restoreOwnLifeCardsFromSetup,
  type PlayerSetup
} from '../src/engine/multiplayer.js';
import { applyMulligan } from '../src/engine/mulligan.js';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types.js';

function makeCard(name: string, printId: string): Card {
  return {
    printId,
    name,
    type: 'Life',
    cost: 0,
    gem: 0,
    power: 0,
    color: 'ไร้สี',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: `https://example.test/${printId}.png`
  };
}

function makeInstance(ownerId: string, prefix: string, index: number, faceUp: boolean): CardInstance {
  return {
    instanceId: `${ownerId}-${prefix}-${index}`,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: faceUp,
    attachedInstances: [],
    layerModifiers: [],
    card: makeCard(`${prefix} ${index}`, `${ownerId}-${prefix}-print-${index}`)
  };
}

function makePlayer(id: string, seat: number): PlayerState {
  return {
    id,
    name: id,
    seat,
    deck: Array.from({ length: 10 }, (_, i) => makeInstance(id, 'deck', i, false)),
    hand: Array.from({ length: 5 }, (_, i) => makeInstance(id, 'hand', i, true)),
    lifeDeck: Array.from({ length: 5 }, (_, i) => makeInstance(id, 'life', i, false)),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  };
}

function makeOnlineState(): GameState {
  return {
    id: 'online-123',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: ['player-1', 'player-2'],
    openingRolls: [{ playerId: 'player-1', roll: 4 }, { playerId: 'player-2', roll: 2 }],
    currentTurnPlayerIndex: 0,
    currentPhase: 'DRAW',
    turnNumber: 1,
    roundNumber: 1,
    roundStartPlayerId: 'player-1',
    pendingMulliganPlayerId: 'player-2',
    mulliganCompletedPlayerIds: [],
    landMagicZone: null,
    players: {
      'player-1': makePlayer('player-1', 0),
      'player-2': makePlayer('player-2', 1)
    },
    eventLog: [
      { timestamp: Date.now(), type: 'GAME_STARTED', description: 'start', actorId: 'system' }
    ]
  } as GameState;
}

/** Mirror the wire: host broadcast -> guest view -> JSON round-trip. */
function guestReceives(hostState: GameState, guestId: string): GameState {
  const view = redactLifeCardsForViewer(hostState, guestId);
  return decodeNetMessage(encodeNetMessage({ type: 'SYNC', state: view, winner: undefined }))!.state as GameState;
}

/** Mirror the wire: guest action -> JSON round-trip -> host receives. */
function hostReceives(guestState: GameState): GameState {
  return decodeNetMessage(encodeNetMessage({ type: 'SYNC', state: guestState, winner: undefined }))!.state as GameState;
}

describe('online mulligan repro (real wire format)', () => {
  it('guest mulligan sync survives the JSON round-trip', () => {
    const host = makeOnlineState();
    // Guest sees the host broadcast first.
    const guestView = guestReceives(host, 'player-2');
    // Guest resolves its mulligan on its own view.
    const guestAfter = applyMulligan(guestView, 'player-2', [guestView.players['player-2'].hand[0].instanceId]).state;
    // Wire round-trip back to the host.
    const incoming = hostReceives(guestAfter);

    expect(isGameStateValidForSync(incoming)).toBe(true);
    expect(isLegalGameStateSync(host, incoming, 'player-2')).toBe(true);
  });

  it('host mulligan first, then guest mulligan sync', () => {
    const host = makeOnlineState();
    const hostAfter = applyMulligan(host, 'player-1', []).state;
    expect(hostAfter.pendingMulliganPlayerId).toBe('player-2');

    const guestView = guestReceives(hostAfter, 'player-2');
    const guestAfter = applyMulligan(guestView, 'player-2', []).state;
    const incoming = hostReceives(guestAfter);

    expect(isGameStateValidForSync(incoming)).toBe(true);
    expect(isLegalGameStateSync(hostAfter, incoming, 'player-2')).toBe(true);
  });

  it('guest mulligan with a prior host SYNC already in flight (stateRevision drift)', () => {
    const host = makeOnlineState();
    const guestView = guestReceives(host, 'player-2');
    const guestAfter = applyMulligan(guestView, 'player-2', []).state;
    const incoming = hostReceives(guestAfter);
    // Host canonical moved on (e.g. its own shuffle bumped stateRevision) after the guest snapshot.
    const driftedHost = { ...host, stateRevision: (host.stateRevision ?? 0) + 3 };
    expect(isLegalGameStateSync(driftedHost, incoming, 'player-2')).toBe(true);
  });

  it('guest mulligan survives its own restored private LIFE deck (real HELLO redaction flow)', () => {
    // The guest's setup is redacted at HELLO, so the host canonical only holds
    // face-down LIFE placeholders for the guest — exactly what buildState sees.
    const host = makeOnlineState();
    const hiddenLifeCard: Card = {
      ...host.players['player-2'].lifeDeck[0].card,
      printId: 'hidden-life-card',
      name: 'Face-down LIFE'
    };
    host.players['player-2'].lifeDeck = host.players['player-2'].lifeDeck.map(card => ({ ...card, card: hiddenLifeCard }));

    // The guest restores its real LIFE identities locally after START.
    const guestSetup: PlayerSetup = {
      name: 'player-2',
      mainDeck: [],
      lifeDeck: host.players['player-2'].lifeDeck.map((card, index) => makeCard(`life ${index}`, `player-2-life-print-${index}`))
    };
    const guestView = guestReceives(host, 'player-2');
    const guestLocal = restoreOwnLifeCardsFromSetup(guestView, guestSetup, 'player-2');
    const guestAfter = applyMulligan(guestLocal, 'player-2', [guestLocal.players['player-2'].hand[0].instanceId]).state;
    const incoming = hostReceives(guestAfter);

    expect(isGameStateValidForSync(incoming)).toBe(true);
    expect(isLegalGameStateSync(host, incoming, 'player-2')).toBe(true);
  });

  it('rotates Mulligan across all 4 seats in online AD_MUA (guest starts first) and preserves host canonical cards', () => {
    let host: GameState = {
      id: 'online-admua-4p',
      mode: 'AD_MUA',
      ruleMode: 'HYBRID',
      playerOrder: ['player-3', 'player-4', 'player-1', 'player-2'],
      currentTurnPlayerIndex: 0,
      currentPhase: 'DRAW',
      turnNumber: 1,
      roundNumber: 1,
      roundStartPlayerId: 'player-3',
      pendingMulliganPlayerId: 'player-3',
      mulliganCompletedPlayerIds: [],
      landMagicZone: null,
      players: {
        'player-1': makePlayer('player-1', 0),
        'player-2': makePlayer('player-2', 1),
        'player-3': makePlayer('player-3', 2),
        'player-4': makePlayer('player-4', 3)
      },
      eventLog: []
    };

    for (const seatId of ['player-3', 'player-4', 'player-1', 'player-2']) {
      expect(host.pendingMulliganPlayerId).toBe(seatId);
      if (seatId === 'player-1') {
        const res = applyMulligan(host, 'player-1', [host.players['player-1'].hand[0].instanceId]);
        expect(res.ok).toBe(true);
        host = res.state;
      } else {
        const view = guestReceives(host, seatId);
        const res = applyMulligan(view, seatId, [view.players[seatId].hand[0].instanceId, view.players[seatId].hand[1].instanceId]);
        expect(res.ok).toBe(true);
        const incoming = hostReceives(res.state);
        expect(isLegalGameStateSync(host, incoming, seatId)).toBe(true);
        host = restoreHiddenZonesFromCanonical(incoming, host, seatId);
      }
    }

    expect(host.pendingMulliganPlayerId).toBeUndefined();
    expect(host.mulliganCompletedPlayerIds).toEqual(['player-3', 'player-4', 'player-1', 'player-2']);
    expect(host.players['player-1'].hand.every(c => c.card.printId !== 'hidden-private-card')).toBe(true);
  });

  it('rejects out-of-turn Mulligan, forged hand sizes, phase skipping during Mulligan, and re-opening completed Mulligan', () => {
    const host = makeOnlineState();
    // Out-of-turn player-1 cannot sync while player-2 owns pendingMulliganPlayerId.
    const wrongTurn = applyMulligan({ ...host, pendingMulliganPlayerId: 'player-1' }, 'player-1', []).state;
    expect(isLegalGameStateSync(host, wrongTurn, 'player-1')).toBe(false);

    // Guest cannot skip to MAIN phase while Mulligan is pending.
    const guestView = guestReceives(host, 'player-2');
    expect(isLegalGameStateSync(host, { ...guestView, currentPhase: 'MAIN' }, 'player-2')).toBe(false);

    // Guest cannot sneak an extra card into hand during Mulligan.
    const guestMulligan = applyMulligan(guestView, 'player-2', []).state;
    const extraCard = makeInstance('player-2', 'forged', 99, true);
    const forgedHand = {
      ...guestMulligan,
      players: {
        ...guestMulligan.players,
        'player-2': {
          ...guestMulligan.players['player-2'],
          hand: [...guestMulligan.players['player-2'].hand, extraCard]
        }
      }
    };
    expect(isLegalGameStateSync(host, forgedHand, 'player-2')).toBe(false);

    // Once all players finished Mulligan, a guest cannot re-open pendingMulliganPlayerId.
    const allDone = applyMulligan(
      applyMulligan({ ...host, pendingMulliganPlayerId: 'player-1' }, 'player-1', []).state,
      'player-2',
      []
    ).state;
    expect(allDone.pendingMulliganPlayerId).toBeUndefined();
    expect(isLegalGameStateSync(allDone, { ...allDone, pendingMulliganPlayerId: 'player-1' }, 'player-1')).toBe(false);
  });
});
