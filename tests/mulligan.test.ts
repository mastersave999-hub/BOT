import { describe, expect, it } from 'vitest';
import { executeDrawPhase } from '../src/engine/turnEngine.js';
import { createLocalMatchState, type LocalMatchSide } from '../src/engine/localMatch.js';
import { applyMulligan } from '../src/engine/mulligan.js';
import { runAiTurnStep, shouldAiAct } from '../src/engine/ai/aiDriver.js';
import type { GameState } from '../src/engine/types.js';
import starterDeckData from '../src/engine/starterDeck.json';

const starterMain = starterDeckData.mainDeck as import('../src/engine/types.js').Card[];
const starterLife = starterDeckData.lifeDeck as import('../src/engine/types.js').Card[];

function side(name: string, hideHand = false): LocalMatchSide {
  return { name, mainDeck: starterMain, lifeDeck: starterLife, hideHand };
}

function buildMatch(): GameState {
  return createLocalMatchState('DUEL', [side('You'), side('AI', true)]);
}

/**
 * An "identity shuffle": Fisher-Yates with a random source that always returns
 * ~1 keeps every card in place (j === i for every i), so the test can observe
 * the exact pre-shuffle deck order — bottom-buried cards stay at the very end.
 */
const identityShuffle = () => 0.999999;

describe('Opening-hand Mulligan (Rule Book 3.2 Game Setup step 3, p.19)', () => {
  it('places selected cards on the bottom of the Main Deck, then draws the same count from the top, then shuffles', () => {
    const state = buildMatch();
    expect(state.pendingMulliganPlayerId).toBe('player-1');
    const hand = state.players['player-1'].hand;
    expect(hand).toHaveLength(5);
    const deckBefore = state.players['player-1'].deck.map(card => card.instanceId);
    const selected = [hand[0].instanceId, hand[1].instanceId];
    const kept = hand.slice(2).map(card => card.instanceId);
    const expectedDraws = deckBefore.slice(0, 2);

    const result = applyMulligan(state, 'player-1', selected, { random: identityShuffle });
    expect(result.ok).toBe(true);
    expect(result.replacedCount).toBe(2);
    const after = result.state.players['player-1'];

    // The hand keeps the 3 unselected cards and draws exactly 2 replacements
    // from the TOP of the deck (the former deck[0] and deck[1]).
    expect(after.hand.map(card => card.instanceId)).toEqual([...kept, ...expectedDraws]);
    // With the identity shuffle the post-shuffle deck equals the pre-shuffle
    // deck order after the burial: the selected cards sit at the very BOTTOM
    // in selection order, right after the 43 undealt cards.
    expect(after.deck.map(card => card.instanceId)).toEqual([...deckBefore.slice(2), ...selected]);
    // The shuffle step ran (Rule Book 3.2: shuffle AFTER drawing).
    expect(result.state.gameEvents?.some(item => item.event.type === 'DECK_SHUFFLED' && item.event.playerId === 'player-1')).toBe(true);
    // Conservation: 5 hand + 45 deck = 50 non-LIFE instances, each exactly once.
    const ids = [...after.hand, ...after.deck].map(card => card.instanceId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(50);
  });

  it('hands the Mulligan gate to the next player and clears it once everyone resolved', () => {
    let state = buildMatch();
    expect(state.pendingMulliganPlayerId).toBe('player-1');

    const first = applyMulligan(state, 'player-1', []);
    expect(first.ok).toBe(true);
    state = first.state;
    expect(state.pendingMulliganPlayerId).toBe('player-2');
    expect(state.mulliganCompletedPlayerIds).toEqual(['player-1']);

    const second = applyMulligan(state, 'player-2', []);
    expect(second.ok).toBe(true);
    state = second.state;
    expect(state.pendingMulliganPlayerId).toBeUndefined();
    expect(state.mulliganCompletedPlayerIds).toEqual(['player-1', 'player-2']);
  });

  it('rejects a Mulligan for a player the gate is not waiting on, and blocks the Draw Phase until resolved', () => {
    const state = buildMatch();
    // player-2 cannot resolve while the gate waits on player-1.
    const wrongPlayer = applyMulligan(state, 'player-2', []);
    expect(wrongPlayer.ok).toBe(false);

    // The Turn 1 Draw Phase stays locked until every player resolved the Mulligan.
    expect(() => executeDrawPhase(state)).toThrow(/Mulligan/);
    const resolved = applyMulligan(state, 'player-1', []).state;
    expect(() => executeDrawPhase(resolved)).toThrow(/Mulligan/);
    const fullyResolved = applyMulligan(resolved, 'player-2', []).state;
    expect(() => executeDrawPhase(fullyResolved)).not.toThrow();
    expect(executeDrawPhase(fullyResolved).currentPhase).toBe('MAIN');
  });
});

describe('AI Mulligan (AI matches must never stall on the gate)', () => {
  it('the AI resolves its own Mulligan right after the human player resolves theirs', () => {
    let state = buildMatch();
    const aiPlayerId = 'player-2';

    // While the gate waits on the human, the AI waits too.
    expect(shouldAiAct(state, aiPlayerId)).toBe(false);
    const waiting = runAiTurnStep(state, aiPlayerId);
    expect(waiting.kind).toBe('WAITING');

    // The human keeps their opening hand; the gate moves to the AI.
    const humanMulligan = applyMulligan(state, 'player-1', []);
    expect(humanMulligan.ok).toBe(true);
    state = humanMulligan.state;
    expect(state.pendingMulliganPlayerId).toBe(aiPlayerId);
    expect(shouldAiAct(state, aiPlayerId)).toBe(true);

    const aiMulligan = runAiTurnStep(state, aiPlayerId);
    expect(aiMulligan.kind).toBe('APPLIED');
    state = aiMulligan.state;
    expect(state.pendingMulliganPlayerId).toBeUndefined();
    expect(state.mulliganCompletedPlayerIds).toEqual(['player-1', aiPlayerId]);

    // With the gate cleared, the Turn 1 Draw Phase runs and reaches MAIN.
    const drawn = executeDrawPhase(state);
    expect(drawn.currentPhase).toBe('MAIN');
  });
});
