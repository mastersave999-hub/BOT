import { describe, expect, it } from 'vitest';
import {
  buildOpponentPods,
  formatEliminatedBadge,
  getDisconnectedPlayerNames,
  getStripPlayerIds,
  resolveFocusedOpponentId,
  resolveZoneModalPlayerId,
  shouldUseSummaryPods
} from '../src/components/game/opponentPods.js';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types.js';

function makeCard(id: string, overrides: Partial<Card> = {}): Card {
  return {
    printId: id,
    name: `Card ${id}`,
    type: 'Avatar',
    power: 2,
    cost: 1,
    gem: 1,
    color: 'แดง',
    rarity: 'C',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    mainEffect: '',
    imageUrl: 'https://cdn.bottcg.com/cards/test.png',
    ...overrides
  };
}

function makeInstance(id: string, ownerId: string, card: Card = makeCard(id)): CardInstance {
  return {
    instanceId: id,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: []
  };
}

function makeLifeDeck(id: string, faceDownCount: number): CardInstance[] {
  return Array.from({ length: 5 }, (_, index) => ({
    ...makeInstance(`${id}-l${index + 1}`, id, makeCard(`${id}-l${index + 1}`, { type: 'Life' })),
    isFaceUp: index >= faceDownCount
  }));
}

function makePlayer(id: string, name = id, seat = 0, faceDownLife = 5): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [makeInstance(`${id}-d1`, id), makeInstance(`${id}-d2`, id)],
    hand: [makeInstance(`${id}-h1`, id)],
    lifeDeck: makeLifeDeck(id, faceDownLife),
    avatarZone: [makeInstance(`${id}-a1`, id)],
    constructZone: [],
    magicZone: [],
    hell: [makeInstance(`${id}-hell1`, id)],
    darkDimension: [makeInstance(`${id}-void1`, id)],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  };
}

function makeAdMuaState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'ad-mua-pr3',
    mode: 'AD_MUA',
    playerOrder: ['p1', 'p2', 'p3', 'p4'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 4,
    roundNumber: 1,
    roundStartPlayerId: 'p1',
    landMagicZone: null,
    players: {
      p1: makePlayer('p1', 'Player 1', 0),
      p2: makePlayer('p2', 'Player 2', 1),
      p3: makePlayer('p3', 'Player 3', 2),
      p4: makePlayer('p4', 'Player 4', 3)
    },
    eventLog: [],
    ruleMode: 'HYBRID',
    ...overrides
  };
}

describe('PR3: summary pods activate for 3-4 player matches on compact phones', () => {
  it('uses pods only on compact viewports with 2+ opponents (DUEL keeps the full board)', () => {
    expect(shouldUseSummaryPods(3, true)).toBe(true);
    expect(shouldUseSummaryPods(2, true)).toBe(true);
    expect(shouldUseSummaryPods(1, true)).toBe(false);
    expect(shouldUseSummaryPods(3, false)).toBe(false);
    expect(shouldUseSummaryPods(0, true)).toBe(false);
  });

  it('builds one pod per opponent seat in clockwise order with live zone counts', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 2 });
    const pods = buildOpponentPods(state, 'p1', {
      activePlayerId: 'p3',
      focusedOpponentId: null,
      selectedAttackerId: null
    });
    expect(pods.map(pod => pod.playerId)).toEqual(['p2', 'p3', 'p4']);

    const p3 = pods.find(pod => pod.playerId === 'p3')!;
    expect(p3.name).toBe('Player 3');
    expect(p3.isActiveTurn).toBe(true);
    expect(p3.avatarCount).toBe(1);
    expect(p3.lifeRemaining).toBe(5);
    expect(p3.lifeTotal).toBe(5);
    expect(p3.handCount).toBe(1);
    expect(p3.deckCount).toBe(2);
    expect(p3.hellCount).toBe(1);
    expect(p3.voidCount).toBe(1);
    expect(p3.magicCount).toBe(0);
    expect(p3.constructCount).toBe(0);
    expect(p3.isCritical).toBe(false);
    expect(p3.isTargetable).toBe(false);

    const p2 = pods.find(pod => pod.playerId === 'p2')!;
    expect(p2.isActiveTurn).toBe(false);
  });

  it('exposes MAGIC and CONSTRUCT zone counts for the per-player inspection buttons', () => {
    const state = makeAdMuaState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0),
        p2: makePlayer('p2', 'Player 2', 1),
        p3: makePlayer('p3', 'Player 3', 2, 5),
        p4: makePlayer('p4', 'Player 4', 3)
      }
    });
    state.players.p3.magicZone = [
      makeInstance('p3-m1', 'p3', makeCard('p3-m1', { type: 'Magic' })),
      makeInstance('p3-m2', 'p3', makeCard('p3-m2', { type: 'Magic' }))
    ];
    state.players.p3.constructZone = [makeInstance('p3-c1', 'p3', makeCard('p3-c1', { type: 'Construct' }))];

    const pods = buildOpponentPods(state, 'p1', {
      activePlayerId: null,
      focusedOpponentId: null,
      selectedAttackerId: null
    });
    const p3 = pods.find(pod => pod.playerId === 'p3')!;
    expect(p3.magicCount).toBe(2);
    expect(p3.constructCount).toBe(1);
  });

  it('flags the สาหัส badge strictly per Rulebook 3.2 when all LIFE cards are face-up (0 remaining)', () => {
    const state = makeAdMuaState({
      players: {
        p1: makePlayer('p1', 'Player 1', 0),
        p2: makePlayer('p2', 'Player 2', 1, 0),
        p3: makePlayer('p3', 'Player 3', 2, 2),
        p4: makePlayer('p4', 'Player 4', 3)
      }
    });
    const pods = buildOpponentPods(state, 'p1', {
      activePlayerId: null,
      focusedOpponentId: null,
      selectedAttackerId: null
    });
    expect(pods.find(pod => pod.playerId === 'p2')!.isCritical).toBe(true);
    expect(pods.find(pod => pod.playerId === 'p2')!.lifeRemaining).toBe(0);
    expect(pods.find(pod => pod.playerId === 'p3')!.isCritical).toBe(false);
    expect(pods.find(pod => pod.playerId === 'p3')!.lifeRemaining).toBe(2);
  });

  it('marks every surviving opponent targetable while an attacker is selected', () => {
    const state = makeAdMuaState();
    const pods = buildOpponentPods(state, 'p1', {
      activePlayerId: null,
      focusedOpponentId: null,
      selectedAttackerId: 'p1-a1'
    });
    expect(pods.every(pod => pod.isTargetable)).toBe(true);
  });
});

describe('PR3: eliminated players stay visible with an explicit badge', () => {
  it('keeps eliminated seats in the strip (muted, trailing) with round + reason from the history', () => {
    const state = makeAdMuaState({
      playerOrder: ['p1', 'p3', 'p4'],
      currentTurnPlayerIndex: 0,
      eliminatedPlayerIds: ['p2'],
      eliminations: [{ playerId: 'p2', roundNumber: 2, reason: 'LIFE หมดและถูกกำจัดออกจากเกม' }]
    });
    const pods = buildOpponentPods(state, 'p1', {
      activePlayerId: 'p3',
      focusedOpponentId: null,
      selectedAttackerId: null
    });
    expect(pods.map(pod => pod.playerId)).toEqual(['p3', 'p4', 'p2']);

    const eliminated = pods.find(pod => pod.playerId === 'p2')!;
    expect(eliminated.isEliminated).toBe(true);
    expect(eliminated.eliminationRound).toBe(2);
    expect(eliminated.eliminationReason).toBe('LIFE หมดและถูกกำจัดออกจากเกม');
    expect(eliminated.isActiveTurn).toBe(false);
    expect(eliminated.isFocused).toBe(false);
    expect(eliminated.isTargetable).toBe(false);
    expect(formatEliminatedBadge(eliminated.eliminationRound)).toBe('ถูกกำจัด (รอบ 2)');
  });

  it('falls back to a plain badge when no elimination record exists', () => {
    const state = makeAdMuaState({
      playerOrder: ['p1', 'p3', 'p4'],
      eliminatedPlayerIds: ['p2']
    });
    const pods = buildOpponentPods(state, 'p1', {
      activePlayerId: null,
      focusedOpponentId: null,
      selectedAttackerId: null
    });
    const eliminated = pods.find(pod => pod.playerId === 'p2')!;
    expect(eliminated.isEliminated).toBe(true);
    expect(eliminated.eliminationRound).toBeNull();
    expect(formatEliminatedBadge(null)).toBe('ถูกกำจัด');
  });
});

describe('PR3: accordion focus auto-follows the active turn', () => {
  it('keeps a surviving focused opponent expanded', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 2 });
    expect(resolveFocusedOpponentId(state, 'p1', 'p4', 'p3')).toBe('p4');
  });

  it('auto-follows the seat taking its turn when nothing is focused', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 2 });
    expect(resolveFocusedOpponentId(state, 'p1', null, 'p3')).toBe('p3');
  });

  it('ignores a focused id that was eliminated and follows the turn instead', () => {
    const state = makeAdMuaState({ playerOrder: ['p1', 'p3', 'p4'], currentTurnPlayerIndex: 1 });
    expect(resolveFocusedOpponentId(state, 'p1', 'p2', 'p4')).toBe('p4');
  });

  it('falls back to the first surviving opponent', () => {
    const state = makeAdMuaState();
    expect(resolveFocusedOpponentId(state, 'p1', null, 'p1')).toBe('p2');
  });
});

describe('PR3: per-player HELL/VOID modal target resolution', () => {
  it('opens the modal for the exact player whose counter was tapped', () => {
    const state = makeAdMuaState();
    expect(resolveZoneModalPlayerId('p3', state)).toBe('p3');
    expect(resolveZoneModalPlayerId('p1', state)).toBe('p1');
  });

  it('never opens for an unknown player id', () => {
    const state = makeAdMuaState();
    expect(resolveZoneModalPlayerId('ghost', state)).toBeNull();
    expect(resolveZoneModalPlayerId(null, state)).toBeNull();
  });
});

describe('PR3: multi-disconnect notifications name every dropped player', () => {
  it('maps disconnected ids to seat-ordered player names', () => {
    const state = makeAdMuaState();
    expect(getDisconnectedPlayerNames(state, ['p3', 'p2'])).toEqual(['Player 3', 'Player 2']);
  });

  it('skips ids that are not part of the match', () => {
    const state = makeAdMuaState();
    expect(getDisconnectedPlayerNames(state, ['p2', 'ghost'])).toEqual(['Player 2']);
    expect(getDisconnectedPlayerNames(state, [])).toEqual([]);
  });

  it('lists every opponent when the whole room link drops', () => {
    const state = makeAdMuaState();
    expect(getStripPlayerIds(state, 'p1')).toEqual(['p2', 'p3', 'p4']);
    expect(getDisconnectedPlayerNames(state, getStripPlayerIds(state, 'p1'))).toEqual([
      'Player 2',
      'Player 3',
      'Player 4'
    ]);
  });
});
