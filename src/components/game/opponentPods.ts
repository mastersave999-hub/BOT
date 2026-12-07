import type { CardInstance, GameState } from '../../engine/types';

/**
 * Pure view-model helpers behind the Ad-Mua (3-4 player) mobile opponent strip.
 * Playmat.tsx renders from these models; the unit tests in
 * tests/adMuaPr3MobileUi.test.ts exercise the same logic without a DOM.
 */

export interface OpponentPodModel {
  playerId: string;
  name: string;
  seat: number;
  isEliminated: boolean;
  /** Round number from the eliminations history, when recorded. */
  eliminationRound: number | null;
  eliminationReason: string | null;
  isActiveTurn: boolean;
  /** The opponent whose full board is expanded (accordion). */
  isFocused: boolean;
  /** An attacker is selected and this surviving opponent can be tapped as the target. */
  isTargetable: boolean;
  isCritical: boolean;
  avatarCount: number;
  lifeRemaining: number;
  lifeTotal: number;
  handCount: number;
  deckCount: number;
  hellCount: number;
  voidCount: number;
  magicCount: number;
  constructCount: number;
  revealedTopDeckCard: CardInstance | null;
}

export interface OpponentPodOptions {
  activePlayerId: string | null;
  focusedOpponentId: string | null;
  selectedAttackerId: string | null;
}

/** Every seat except the viewer, in table (seat) order — eliminated players included. */
export function getStripPlayerIds(state: GameState, meId: string): string[] {
  return Object.values(state.players)
    .filter(player => player.id !== meId)
    .sort((a, b) => a.seat - b.seat)
    .map(player => player.id);
}

/**
 * Summary pods replace full opponent boards on compact phones once the match has
 * 2+ opponents (3-4 player Ad-Mua). DUEL keeps the single full-width board.
 */
export function shouldUseSummaryPods(opponentCount: number, isCompactViewport: boolean): boolean {
  return isCompactViewport && opponentCount >= 2;
}

export function buildOpponentPods(state: GameState, meId: string, options: OpponentPodOptions): OpponentPodModel[] {
  const eliminations = new Map(
    (state.eliminations ?? []).map(record => [record.playerId, record])
  );
  const eliminatedIds = new Set(state.eliminatedPlayerIds ?? []);
  const survivingOrder = state.playerOrder;

  return getStripPlayerIds(state, meId).map(playerId => {
    const player = state.players[playerId];
    const elimination = eliminations.get(playerId);
    const isEliminated = eliminatedIds.has(playerId);
    const lifeDeck = player?.lifeDeck ?? [];
    const topDeck = player?.deck[0];
    const revealedTopDeckCard =
      !isEliminated &&
      Boolean(player?.topDeckFaceUp) &&
      Boolean(topDeck?.isFaceUp) &&
      topDeck?.card.printId !== 'hidden-private-card'
        ? topDeck!
        : null;
    return {
      playerId,
      name: player?.name ?? playerId,
      seat: player?.seat ?? 0,
      isEliminated,
      eliminationRound: elimination?.roundNumber ?? null,
      eliminationReason: elimination?.reason ?? null,
      isActiveTurn: !isEliminated && options.activePlayerId === playerId,
      isFocused: !isEliminated && options.focusedOpponentId === playerId,
      isTargetable: !isEliminated && !!options.selectedAttackerId,
      isCritical: (player?.isCritical ?? false) || (lifeDeck.length > 0 && lifeDeck.every(card => card.isFaceUp)),
      avatarCount: player?.avatarZone.filter(card => card.card.type === 'Avatar').length ?? 0,
      lifeRemaining: lifeDeck.filter(card => !card.isFaceUp).length,
      lifeTotal: lifeDeck.length,
      handCount: player?.hand.length ?? 0,
      deckCount: player?.deck.length ?? 0,
      hellCount: player?.hell.length ?? 0,
      voidCount: player?.darkDimension.length ?? 0,
      magicCount: player?.magicZone.length ?? 0,
      constructCount: player?.constructZone.length ?? 0,
      revealedTopDeckCard
    };
  }).sort((a, b) => {
    // Surviving opponents first, in clockwise turn order; eliminated players trail.
    const aIndex = a.isEliminated ? Number.MAX_SAFE_INTEGER : survivingOrder.indexOf(a.playerId);
    const bIndex = b.isEliminated ? Number.MAX_SAFE_INTEGER : survivingOrder.indexOf(b.playerId);
    return aIndex - bIndex;
  });
}

/**
 * Which opponent's board is expanded: a surviving focused opponent wins, otherwise
 * the seat currently taking its turn (auto-follow), otherwise the first survivor.
 */
export function resolveFocusedOpponentId(
  state: GameState,
  meId: string,
  focusedOpponentId: string | null,
  activePlayerId: string | null
): string | null {
  const survivors = state.playerOrder.filter(id => id !== meId);
  if (focusedOpponentId && survivors.includes(focusedOpponentId)) return focusedOpponentId;
  if (activePlayerId && survivors.includes(activePlayerId)) return activePlayerId;
  return survivors[0] ?? null;
}

/**
 * Per-player HELL/VOID modal target: the requested seat must exist in the match
 * (eliminated players keep their player record), otherwise nothing opens.
 */
export function resolveZoneModalPlayerId(
  requestedPlayerId: string | null,
  state: GameState
): string | null {
  if (!requestedPlayerId) return null;
  return state.players[requestedPlayerId] ? requestedPlayerId : null;
}

/** `ถูกกำจัด (รอบ N)` when the round is known, plain `ถูกกำจัด` otherwise. */
export function formatEliminatedBadge(eliminationRound: number | null): string {
  return eliminationRound === null ? 'ถูกกำจัด' : `ถูกกำจัด (รอบ ${eliminationRound})`;
}

/** Names of disconnected players, in seat order, for the multi-disconnect banner. */
export function getDisconnectedPlayerNames(state: GameState, disconnectedPlayerIds: readonly string[]): string[] {
  return disconnectedPlayerIds
    .filter(id => !!state.players[id])
    .map(id => state.players[id].name);
}
