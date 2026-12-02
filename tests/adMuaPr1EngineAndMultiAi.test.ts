import { describe, it, expect } from 'vitest';
import { createLocalMatchState, type LocalMatchSide } from '../src/engine/localMatch.js';
import { eliminatePlayer, executeDrawPhase, finishEndPhaseTurn, isAdMuaFirstRoundAttackLocked, nextPhaseAfterMain, transitionGamePhase } from '../src/engine/turnEngine.js';
import { applyMulligan } from '../src/engine/mulligan.js';
import { deriveLegalAvatarActions } from '../src/engine/legalActions.js';
import { declareAttack } from '../src/engine/combatKeywords.js';
import { recomputeContinuousAuras } from '../src/engine/abilityEngine.js';
import { applyAiDeferredAction, runAiTurnStep, shouldAiAct } from '../src/engine/ai/aiDriver.js';
import { buildAiContext } from '../src/engine/ai/aiContextBuilder.js';
import { GameState, PlayerState, CardInstance, Card } from '../src/engine/types.js';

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

function makePlayer(id: string, name = id): PlayerState {
  return {
    id,
    name,
    seat: 0,
    deck: [makeInstance(`${id}-d1`, id), makeInstance(`${id}-d2`, id)],
    hand: [makeInstance(`${id}-h1`, id)],
    lifeDeck: [{ ...makeInstance(`${id}-l1`, id, makeCard(`${id}-l1`, { type: 'Life' })), isFaceUp: false }],
    avatarZone: [makeInstance(`${id}-a1`, id)],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  };
}

function makeAdMuaState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'ad-mua',
    mode: 'AD_MUA',
    playerOrder: ['p1', 'p2', 'p3', 'p4'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    roundStartPlayerId: 'p1',
    landMagicZone: null,
    players: {
      p1: makePlayer('p1', 'Player 1'),
      p2: makePlayer('p2', 'Player 2'),
      p3: makePlayer('p3', 'Player 3'),
      p4: makePlayer('p4', 'Player 4')
    },
    eventLog: [],
    ...overrides
  };
}

const side = (name: string): LocalMatchSide => ({
  name,
  mainDeck: Array.from({ length: 50 }, (_, i) => makeCard(`${name}-m${i}`)),
  lifeDeck: Array.from({ length: 5 }, (_, i) => makeCard(`${name}-l${i}`, { type: 'Life' }))
});

describe('createLocalMatchState: Ad-Mua 3-4 seats', () => {
  it('creates 4 seated players with the Mulligan gate on the first seat', () => {
    const state = createLocalMatchState('AD_MUA', [side('A'), side('B'), side('C'), side('D')]);
    expect(state.mode).toBe('AD_MUA');
    expect(state.playerOrder).toEqual(['player-1', 'player-2', 'player-3', 'player-4']);
    expect(Object.keys(state.players)).toHaveLength(4);
    expect(state.players['player-4'].seat).toBe(3);
    expect(state.pendingMulliganPlayerId).toBe('player-1');
    expect(state.roundStartPlayerId).toBe('player-1');
    // Card conservation: every side contributes exactly 55 instances.
    for (const playerId of state.playerOrder) {
      const player = state.players[playerId];
      expect(player.deck.length + player.hand.length).toBe(50);
      expect(player.lifeDeck).toHaveLength(5);
    }
  });

  it('creates a 3-player Ad-Mua match', () => {
    const state = createLocalMatchState('AD_MUA', [side('A'), side('B'), side('C')]);
    expect(state.playerOrder).toEqual(['player-1', 'player-2', 'player-3']);
  });

  it('rejects illegal seat counts', () => {
    expect(() => createLocalMatchState('DUEL', [side('A'), side('B'), side('C')])).toThrow();
    expect(() => createLocalMatchState('AD_MUA', [side('A'), side('B')])).toThrow();
    expect(() => createLocalMatchState('AD_MUA', [side('A'), side('B'), side('C'), side('D'), side('E')])).toThrow();
  });

  it('keeps DUEL at exactly 2 seats', () => {
    const state = createLocalMatchState('DUEL', [side('A'), side('B')]);
    expect(state.playerOrder).toEqual(['player-1', 'player-2']);
  });
});

describe('Ad-Mua opening Mulligan rotates through every seat', () => {
  it('hands the gate to each player in turn order before the Draw Phase opens', () => {
    let state = createLocalMatchState('AD_MUA', [side('A'), side('B'), side('C'), side('D')]);
    for (const playerId of state.playerOrder) {
      expect(state.pendingMulliganPlayerId).toBe(playerId);
      const result = applyMulligan(state, playerId, []);
      expect(result.ok).toBe(true);
      state = result.state;
    }
    expect(state.pendingMulliganPlayerId).toBeUndefined();
    // Turn 1 Draw Phase may now run for the first player.
    const drawn = executeDrawPhase(state);
    expect(drawn.currentPhase).toBe('MAIN');
  });
});

describe('Ad-Mua round counter', () => {
  it('increments roundNumber when the rotation returns to the round starter', () => {
    const state = makeAdMuaState({
      currentTurnPlayerIndex: 3,
      currentPhase: 'END',
      turnNumber: 4,
      players: {
        p1: { ...makePlayer('p1'), hand: [] },
        p2: makePlayer('p2'),
        p3: makePlayer('p3'),
        p4: { ...makePlayer('p4'), hand: [] }
      }
    });
    const next = finishEndPhaseTurn(state);
    expect(next.playerOrder[next.currentTurnPlayerIndex]).toBe('p1');
    expect(next.roundNumber).toBe(2);
    expect(next.roundStartPlayerId).toBe('p1');
    expect(next.eventLog.some(event => event.type === 'ROUND_STARTED')).toBe(true);
  });

  it('keeps roundNumber within the same round', () => {
    const state = makeAdMuaState({
      currentTurnPlayerIndex: 0,
      currentPhase: 'END',
      turnNumber: 1,
      players: { ...makeAdMuaState().players, p1: { ...makePlayer('p1'), hand: [] } }
    });
    const next = finishEndPhaseTurn(state);
    expect(next.roundNumber).toBe(1);
    expect(next.playerOrder[next.currentTurnPlayerIndex]).toBe('p2');
  });
});

describe('Ad-Mua elimination lifecycle', () => {
  it('records eliminatedPlayerIds and clears every owned card', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 1, turnNumber: 5 });
    const { state: next, winnerId } = eliminatePlayer(state, 'p3', 'ทดสอบ');
    expect(winnerId).toBeNull();
    expect(next.eliminatedPlayerIds).toEqual(['p3']);
    expect(next.eliminations).toEqual([{ playerId: 'p3', roundNumber: 1, reason: 'ทดสอบ' }]);
    expect(next.playerOrder).toEqual(['p1', 'p2', 'p4']);
    // The eliminated player's cards left the game entirely.
    for (const player of Object.values(next.players)) {
      const allCards = [...player.deck, ...player.hand, ...player.lifeDeck, ...player.avatarZone,
        ...player.constructZone, ...player.magicZone, ...player.hell, ...player.darkDimension];
      expect(allCards.every(card => card.ownerId !== 'p3')).toBe(true);
    }
    expect(next.players.p3.deck).toHaveLength(0);
    expect(next.players.p3.avatarZone).toHaveLength(0);
  });

  it('reassigns roundStartPlayerId when the round starter is eliminated', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 2 });
    const { state: next } = eliminatePlayer(state, 'p1');
    expect(next.roundStartPlayerId).toBe('p2');
  });

  it('reports the last survivor as the winner', () => {
    let state = makeAdMuaState();
    state = eliminatePlayer(state, 'p2').state;
    state = eliminatePlayer(state, 'p3').state;
    const { state: final, winnerId } = eliminatePlayer(state, 'p4');
    expect(winnerId).toBe('p1');
    expect(final.eliminatedPlayerIds).toEqual(['p2', 'p3', 'p4']);
  });

  it('keeps the active player stable when an earlier seat is eliminated', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 2 });
    const { state: next } = eliminatePlayer(state, 'p1');
    expect(next.playerOrder[next.currentTurnPlayerIndex]).toBe('p3');
  });
});

describe('Ad-Mua Global Round 1 no-battle lock', () => {
  it('blocks attacks and skips Battle Phase for every seat across all of Round 1 (turns 1..seatCount), unlocking on Round 2', () => {
    for (let turnNumber = 1; turnNumber <= 4; turnNumber += 1) {
      const state = makeAdMuaState({
        currentPhase: 'BATTLE',
        currentTurnPlayerIndex: turnNumber - 1,
        turnNumber
      });
      const activeId = state.playerOrder[turnNumber - 1];
      expect(isAdMuaFirstRoundAttackLocked(state)).toBe(true);
      expect(nextPhaseAfterMain({ ...state, currentPhase: 'MAIN' }, activeId)).toBe('END');
      for (const playerId of state.playerOrder) {
        for (const avatar of state.players[playerId].avatarZone) {
          expect(deriveLegalAvatarActions(state, playerId, avatar)).toEqual([]);
        }
      }
      expect(declareAttack(state, state.players[activeId].avatarZone[0].instanceId)).toBeNull();
    }
    // Turn 5 (Round 2, p1's second turn) = all 4 seats finished Turn 1 → Battle & attacks unlock.
    const unlocked = makeAdMuaState({ currentPhase: 'BATTLE', currentTurnPlayerIndex: 0, turnNumber: 5, roundNumber: 2 });
    expect(isAdMuaFirstRoundAttackLocked(unlocked)).toBe(false);
    expect(nextPhaseAfterMain({ ...unlocked, currentPhase: 'MAIN' }, 'p1')).toBe('BATTLE');
    expect(deriveLegalAvatarActions(unlocked, 'p1', unlocked.players.p1.avatarZone[0]))
      .toEqual([{ kind: 'DECLARE_ATTACK', label: 'ประกาศโจมตี (Attack)' }]);
  });

  it('does not release the lock early when a Round-1 player is eliminated', () => {
    let state = makeAdMuaState({ currentPhase: 'BATTLE', currentTurnPlayerIndex: 1, turnNumber: 4 });
    state = eliminatePlayer(state, 'p1').state;
    // playerOrder is now 3 seats but the original seat count in state.players is still 4.
    expect(Object.keys(state.players)).toHaveLength(4);
    expect(isAdMuaFirstRoundAttackLocked(state)).toBe(true);
    expect(deriveLegalAvatarActions(state, 'p2', state.players.p2.avatarZone[0])).toEqual([]);
  });
});

describe('Ad-Mua elimination & aura / scheduler integrity regressions', () => {
  it('preserves eliminated seats in state.players across recomputeContinuousAuras', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 0, turnNumber: 5, roundNumber: 2 });
    const eliminated = eliminatePlayer(state, 'p2', 'LIFE หมด').state;
    const recomputed = recomputeContinuousAuras(eliminated);
    expect(Object.keys(recomputed.players).sort()).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(recomputed.playerOrder).toEqual(['p1', 'p3', 'p4']);
    expect(recomputed.players.p2.avatarZone).toEqual([]);
  });

  it('increments roundNumber when the active last seat of a round is eliminated', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 3, currentPhase: 'DRAW', turnNumber: 4, roundNumber: 1, roundStartPlayerId: 'p1' });
    const { state: next } = eliminatePlayer(state, 'p4', 'เด็คหมด');
    expect(next.playerOrder[next.currentTurnPlayerIndex]).toBe('p1');
    expect(next.roundNumber).toBe(2);
    expect(next.turnNumber).toBe(5);
    expect(next.eventLog.some(e => e.type === 'ROUND_STARTED')).toBe(true);
  });

  it('eliminates an AI that decks out during Draw Phase instead of keeping it at 0 deck', () => {
    const base = makeAdMuaState({ currentTurnPlayerIndex: 1, currentPhase: 'DRAW', turnNumber: 5, roundNumber: 2 });
    const p2OneCard = { ...base.players.p2, deck: [base.players.p2.deck[0]], hand: [makeInstance('p2-h1', 'p2'), makeInstance('p2-h2', 'p2'), makeInstance('p2-h3', 'p2')] };
    const state: GameState = { ...base, players: { ...base.players, p2: p2OneCard } };
    const outcome = runAiTurnStep(state, 'p2');
    expect(outcome.kind).toBe('DONE');
    expect(outcome.winnerId).toBeUndefined();
    expect(outcome.state.playerOrder).toEqual(['p1', 'p3', 'p4']);
    expect(outcome.state.eliminatedPlayerIds).toContain('p2');
  });

  it('prevents multi-AI scheduler deadlock when a non-turn AI holds Reaction Window priority or Mulligan', () => {
    const state = makeAdMuaState({
      currentTurnPlayerIndex: 1, // p2's turn
      currentPhase: 'MAIN',
      turnNumber: 5,
      roundNumber: 2,
      reactionWindow: {
        id: 'rw-1',
        trigger: { type: 'AVATAR_SUMMONED', actorId: 'p2', targetInstanceId: 'p2-a1' },
        turnOwnerId: 'p2',
        priorityPlayerId: 'p3',
        passedPlayerIds: [],
        priorityOrder: ['p3', 'p4', 'p1', 'p2'],
        chain: [],
        revision: 0
      }
    });
    const aiIds = ['p2', 'p3', 'p4'];
    expect(shouldAiAct(state, 'p2')).toBe(false);
    expect(shouldAiAct(state, 'p3')).toBe(true);
    expect(aiIds.find(id => shouldAiAct(state, id))).toBe('p3');

    // Eliminated AI must never be scheduled even when a manual override is pending.
    const elimState = eliminatePlayer(state, 'p4').state;
    expect(shouldAiAct(elimState, 'p4')).toBe(false);
  });
});

describe('AI driver: combat loss elimination in Ad-Mua', () => {
  it('eliminates the LIFE loser and keeps the match running until one survivor remains', () => {
    let state = makeAdMuaState({ currentTurnPlayerIndex: 0, currentPhase: 'MAIN' });
    // The AI (p1) resolves a combat in which Player 2 lost the game.
    let outcome = applyAiDeferredAction(state, {
      type: 'AI_TURN_CONTINUATION',
      actorId: 'p1',
      sourceCard: state.players.p1.avatarZone[0],
      logs: ['Player 2 has lost the game']
    }, 'p1');
    expect(outcome.kind).toBe('APPLIED');
    expect(outcome.winnerId).toBeUndefined();
    expect(outcome.state.playerOrder).toEqual(['p1', 'p3', 'p4']);
    expect(outcome.state.eliminatedPlayerIds).toEqual(['p2']);

    state = outcome.state;
    outcome = applyAiDeferredAction(state, {
      type: 'AI_TURN_CONTINUATION',
      actorId: 'p1',
      sourceCard: state.players.p1.avatarZone[0],
      logs: ['Player 3 has lost the game']
    }, 'p1');
    expect(outcome.state.playerOrder).toEqual(['p1', 'p4']);
    expect(outcome.winnerId).toBeUndefined();

    state = outcome.state;
    outcome = applyAiDeferredAction(state, {
      type: 'AI_TURN_CONTINUATION',
      actorId: 'p1',
      sourceCard: state.players.p1.avatarZone[0],
      logs: ['Player 4 has lost the game']
    }, 'p1');
    expect(outcome.winnerId).toBe('p1');
    expect(outcome.state.playerOrder).toEqual(['p1']);
  });

  it('keeps DUEL combat losses terminal', () => {
    const state: GameState = {
      ...makeAdMuaState({ mode: 'DUEL', playerOrder: ['p1', 'p2'] }),
      players: { p1: makePlayer('p1', 'Player 1'), p2: makePlayer('p2', 'Player 2') }
    };
    const outcome = applyAiDeferredAction(state, {
      type: 'AI_TURN_CONTINUATION',
      actorId: 'p1',
      sourceCard: state.players.p1.avatarZone[0],
      logs: ['Player 2 has lost the game']
    }, 'p1');
    expect(outcome.winnerId).toBe('p1');
    expect(outcome.kind).toBe('DONE');
  });
});

describe('AI context: multi-opponent redaction', () => {
  it('lists every surviving opponent clockwise from the acting AI without hidden info', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 1, currentPhase: 'MAIN' });
    const context = buildAiContext(state, 'p2');
    expect(context.opponents.map(opponent => opponent.playerId)).toEqual(['p3', 'p4', 'p1']);
    expect(context.opponent.playerId).toBe('p3');
    for (const opponent of context.opponents) {
      expect(opponent.handCount).toBe(1);
      // Hidden hand identities are never included — only the count.
      expect(opponent).not.toHaveProperty('hand');
      // Face-down LIFE cards stay hidden; only face-up ones are summarized.
      expect(opponent.lifeDeck.faceUp).toHaveLength(0);
      expect(opponent.lifeDeck.faceDownCount).toBe(1);
    }
  });

  it('excludes eliminated players from the opponent list', () => {
    let state = makeAdMuaState({ currentTurnPlayerIndex: 0 });
    state = eliminatePlayer(state, 'p3').state;
    const context = buildAiContext(state, 'p1');
    expect(context.opponents.map(opponent => opponent.playerId)).toEqual(['p2', 'p4']);
  });
});

describe('Ad-Mua turn order skips eliminated players', () => {
  it('passes the turn past an eliminated seat', () => {
    let state = makeAdMuaState({ currentTurnPlayerIndex: 0, currentPhase: 'END', turnNumber: 1 });
    state = eliminatePlayer(state, 'p2').state;
    expect(state.playerOrder).toEqual(['p1', 'p3', 'p4']);
    const next = finishEndPhaseTurn({ ...state, players: { ...state.players, p1: { ...state.players.p1, hand: [] } } });
    expect(next.playerOrder[next.currentTurnPlayerIndex]).toBe('p3');
  });
});

describe('transitionGamePhase still guards phases in Ad-Mua', () => {
  it('rejects a phase transition by a non-active player', () => {
    const state = makeAdMuaState({ currentTurnPlayerIndex: 0 });
    expect(transitionGamePhase(state, 'p3', 'BATTLE')).toBe(state);
  });
});
