import type { GameEvent } from './gameEvents';
import { appendGameEvents } from './gameEvents';
import { getOriginalOwnerId, moveCardBetweenZones } from './gameRules';
import type { CardInstance, GameState } from './types';

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  }
  return hash >>> 0;
}

export function deterministicModalRandom(seed: string): () => number {
  let value = hashSeed(seed);
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let next = Math.imul(value ^ (value >>> 15), value | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

/** Rule for "เลือกมันสำหรับพวก จน !!!": Avatar with Cost <= 5, excluding {only} cards. */
export function isKd01015EligibleAvatar(card: CardInstance): boolean {
  return card.card.type === 'Avatar' && card.card.isOnlyOne !== true && (card.card.cost ?? 0) <= 5;
}

/**
 * Moves a resolving Magic card from the actor's Magic Zone (Limbo) to Hell when present.
 * Leaves state untouched if the card was already moved or was never placed in Magic Zone.
 */
export function cleanupResolvingMagicToHell(
  state: GameState,
  actorId: string,
  sourceCardInstanceId?: string
): GameState {
  if (!sourceCardInstanceId) return state;
  const actor = state.players[actorId];
  const magicCard = actor?.magicZone.find(card => card.instanceId === sourceCardInstanceId);
  if (!magicCard) return state;
  const moved = moveCardBetweenZones(state, {
    instanceId: magicCard.instanceId,
    actorId,
    destination: 'hell',
    destinationPlayerId: getOriginalOwnerId(magicCard),
    effectMove: true
  });
  return moved.ok ? moved.state : state;
}

export interface Kd01015DeckStepOptions {
  deckTargetId?: string;
  sourceCardInstanceId?: string;
  cleanupMagicToHell?: boolean;
  /** True when the caller already bumped stateRevision for the same transaction. */
  preserveRevision?: boolean;
  /** Used when called inside an outer runGameTransaction that appends events itself. */
  eventsOut?: GameEvent[];
}

export type Kd01015DeckStepResult =
  | { ok: true; matched: boolean; state: GameState }
  | { ok: false; state: GameState };

/**
 * Resolves Option 2 of "เลือกมันสำหรับพวก จน !!!":
 * Search own Deck for 1 Avatar with Cost <= 5 (excluding {only}) to hand, then shuffle Deck.
 * Opens `pendingDeckChoice` when >1 candidate exists and no `deckTargetId` is specified.
 */
export function applyKd01015DeckStep(
  state: GameState,
  actorId: string,
  playerId: string,
  options: Kd01015DeckStepOptions = {}
): Kd01015DeckStepResult {
  const player = state.players[playerId];
  if (!player) return { ok: false, state };
  const matches = player.deck.filter(isKd01015EligibleAvatar);
  if (matches.length === 0) {
    return { ok: true, matched: false, state };
  }

  if (!options.deckTargetId && matches.length > 1) {
    const revision = options.preserveRevision
      ? (state.stateRevision ?? 0)
      : (state.stateRevision ?? 0) + 1;
    const nextState: GameState = {
      ...state,
      stateRevision: revision,
      pendingDeckChoice: {
        kind: 'SEARCH',
        deckOwnerId: playerId,
        actorId,
        authorizedViewerId: actorId,
        candidateInstanceIds: matches.map(card => card.instanceId),
        minSelect: 1,
        maxSelect: 1,
        destination: 'hand',
        unselectedDeckPosition: 'shuffle',
        expectedRevision: revision
      },
      ...(options.cleanupMagicToHell && options.sourceCardInstanceId
        ? {
            pendingChoiceContinuation: {
              kind: 'MAGIC_CLEANUP_TO_HELL' as const,
              actorId,
              sourceCardInstanceId: options.sourceCardInstanceId
            }
          }
        : {})
    };
    return { ok: true, matched: true, state: nextState };
  }

  const chosen = options.deckTargetId
    ? matches.find(card => card.instanceId === options.deckTargetId)
    : matches[0];
  if (!chosen) return { ok: false, state };

  const moved = moveCardBetweenZones(state, {
    instanceId: chosen.instanceId,
    actorId,
    destination: 'hand',
    destinationPlayerId: getOriginalOwnerId(chosen),
    effectMove: true
  });
  if (!moved.ok) return { ok: false, state };

  const ownerId = getOriginalOwnerId(chosen);
  const owner = moved.state.players[ownerId];
  if (!owner) return { ok: false, state };

  const deck = [...owner.deck];
  const random = deterministicModalRandom(
    `${state.id}:${state.turnNumber}:${state.eventLog.length}:${state.stateRevision ?? 0}:kd01-015:${chosen.instanceId}`
  );
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
  }

  let nextState: GameState = {
    ...moved.state,
    players: { ...moved.state.players, [ownerId]: { ...owner, deck } }
  };

  const events: GameEvent[] = [
    {
      type: 'DECK_SEARCHED',
      deckOwnerId: ownerId,
      actorId,
      destination: 'hand',
      found: true,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${options.eventsOut?.length ?? 0}:kd01-015-search:${chosen.instanceId}`
    },
    {
      type: 'DECK_SHUFFLED',
      playerId: ownerId,
      cardCount: deck.length,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${options.eventsOut?.length ?? 0}:kd01-015-shuffle:${chosen.instanceId}`
    }
  ];

  if (options.eventsOut) {
    options.eventsOut.push(...events);
  } else {
    nextState = appendGameEvents(nextState, events);
  }

  if (options.cleanupMagicToHell && options.sourceCardInstanceId) {
    nextState = cleanupResolvingMagicToHell(nextState, actorId, options.sourceCardInstanceId);
  }

  return { ok: true, matched: true, state: nextState };
}
