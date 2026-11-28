import type { GameState } from './types';
import { shuffleDeck } from './deckOperations';

/**
 * Rule Book 3.2 "Game Set up" step 3 (p.19) — opening-hand Mulligan
 * (เปลี่ยนมือเทิร์นแรก), resolved by every player before the Turn 1 Draw Phase:
 *
 *   1. select any number of cards from the opening 5-card hand (0+),
 *   2. put the selected cards on the BOTTOM of the Main Deck,
 *   3. draw the SAME count from the top of the Main Deck,
 *   4. shuffle the Main Deck.
 *
 * The order matters and is asserted by tests: bottom-of-deck first, then the
 * replacement draw, then the shuffle — so the replacements never come from the
 * cards that were just buried.
 */

export interface MulliganOptions {
  seed?: number | string;
  random?: () => number;
}

export interface MulliganResult {
  ok: boolean;
  state: GameState;
  reason?: string;
  /** How many opening-hand cards were replaced (0 = skip). */
  replacedCount?: number;
}

export function applyMulligan(
  state: GameState,
  playerId: string,
  selectedInstanceIds: string[],
  options: MulliganOptions = {}
): MulliganResult {
  const player = state.players[playerId];
  if (!player) return { ok: false, state, reason: 'Mulligan player does not exist' };
  if (state.pendingMulliganPlayerId !== playerId) {
    return { ok: false, state, reason: 'Mulligan is not pending for this player' };
  }
  if (!Array.isArray(selectedInstanceIds) || new Set(selectedInstanceIds).size !== selectedInstanceIds.length) {
    return { ok: false, state, reason: 'Duplicate Mulligan selection' };
  }
  const handIds = new Set(player.hand.map(card => card.instanceId));
  if (selectedInstanceIds.some(id => !handIds.has(id))) {
    return { ok: false, state, reason: 'Mulligan selection contains a card that is not in hand' };
  }

  const selectedSet = new Set(selectedInstanceIds);
  const replaced = player.hand.filter(card => selectedSet.has(card.instanceId));
  const keptHand = player.hand.filter(card => !selectedSet.has(card.instanceId));

  // Step 2: selected cards go to the BOTTOM of the Main Deck, in selection order.
  // The deck array draws from index 0 (top), so the bottom is the end of the array.
  const deckWithBuried = [...player.deck, ...replaced.map(card => ({ ...card, isFaceUp: false }))];

  // Step 3: draw the same count from the TOP of the Main Deck.
  const drawCount = Math.min(replaced.length, deckWithBuried.length);
  const drawn = deckWithBuried.slice(0, drawCount).map(card => ({ ...card, isFaceUp: true }));
  const deckAfterDraw = deckWithBuried.slice(drawCount);

  let next: GameState = {
    ...state,
    players: {
      ...state.players,
      [playerId]: {
        ...player,
        hand: [...keptHand, ...drawn],
        deck: deckAfterDraw
      }
    }
  };

  // Step 4: shuffle the Main Deck after drawing.
  const shuffled = shuffleDeck(next, playerId, options);
  if (!shuffled.ok) return { ok: false, state, reason: shuffled.reason ?? 'Mulligan shuffle failed' };
  next = shuffled.state;

  // Hand the Mulligan gate to the next player who has not resolved yet.
  const completed = [...(state.mulliganCompletedPlayerIds ?? []), playerId];
  const nextPending = state.playerOrder.find(id => !completed.includes(id)) ?? null;
  next = {
    ...next,
    mulliganCompletedPlayerIds: completed,
    pendingMulliganPlayerId: nextPending ?? undefined
  };

  const replacedLabel = replaced.length > 0
    ? `${player.name} เปลี่ยนการ์ดตั้งต้น ${replaced.length} ใบ (วางไว้ท้ายเด็ค จั่วแทนจากด้านบน แล้วสับเด็ค)`
    : `${player.name} ไม่เปลี่ยนการ์ดตั้งต้น`;
  next = {
    ...next,
    eventLog: [
      ...next.eventLog,
      { timestamp: Date.now(), type: 'MULLIGAN', description: replacedLabel, actorId: playerId }
    ]
  };

  return { ok: true, state: next, replacedCount: replaced.length };
}
