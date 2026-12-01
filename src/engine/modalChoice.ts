import type { GameEvent } from './gameEvents';
import { getOriginalOwnerId, moveCardBetweenZones } from './gameRules';
import { runGameTransaction } from './gameTransaction';
import {
  applyKd01015DeckStep,
  cleanupResolvingMagicToHell,
  isKd01015EligibleAvatar
} from './modalContinuation';
import type { GameState, PendingHellChoice } from './types';

export type ModalChoiceResolution =
  | { ok: true; state: GameState }
  | { ok: false; state: GameState; reason: string };

/**
 * Resolves a player's explicit selection on `state.pendingModalChoice`.
 * Validates revision, viewer authority, idempotent commandId, and chosen option legality
 * atomically via `runGameTransaction` before mutating any zone.
 */
export function resolveModalChoice(
  state: GameState,
  viewerId: string,
  selectedOptionIndex: number,
  expectedRevision: number,
  commandId?: string
): ModalChoiceResolution {
  const pending = state.pendingModalChoice;
  if (!pending || pending.authorizedViewerId !== viewerId) {
    return { ok: false, state, reason: 'No authorized pending modal choice' };
  }
  if (
    !Number.isSafeInteger(expectedRevision) ||
    pending.expectedRevision !== expectedRevision ||
    state.stateRevision !== expectedRevision
  ) {
    return { ok: false, state, reason: 'Stale modal choice revision' };
  }
  if (commandId !== undefined && (!commandId || commandId.length > 128)) {
    return { ok: false, state, reason: 'Invalid modal choice command identifier' };
  }
  if (commandId && state.processedCommandIds?.includes(commandId)) {
    return { ok: false, state, reason: 'Duplicate modal choice command' };
  }
  const chosenOption = pending.options.find(opt => opt.index === selectedOptionIndex);
  if (!chosenOption || !chosenOption.legal) {
    return {
      ok: false,
      state,
      reason: chosenOption?.unavailableReason ?? 'Selected modal option is not legal'
    };
  }

  const events: GameEvent[] = [];
  const nextRevision = expectedRevision + 1;

  const transaction = runGameTransaction(
    state,
    draft => {
      let next: GameState = {
        ...draft,
        pendingModalChoice: undefined,
        stateRevision: nextRevision,
        ...(commandId
          ? { processedCommandIds: [...(draft.processedCommandIds ?? []), commandId].slice(-128) }
          : {})
      };

      if (pending.kind === 'KD01_015') {
        const player = next.players[pending.playerId];
        if (!player) return null;

        if (chosenOption.index === 1) {
          const matches = player.hell.filter(isKd01015EligibleAvatar);
          if (matches.length === 0) return null;

          if (!pending.hellTargetId && matches.length > 1) {
            const hellChoice: PendingHellChoice = {
              effectKind: 'recover_from_hell',
              playerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              candidateInstanceIds: matches.map(card => card.instanceId),
              minSelect: 1,
              maxSelect: 1,
              cardType: 'Avatar',
              costAtMost: 5,
              excludeOnlyOne: true,
              destination: 'hand',
              expectedRevision: nextRevision
            };
            next = {
              ...next,
              pendingHellChoice: hellChoice,
              ...(pending.cleanupMagicToHell && pending.sourceCardInstanceId
                ? {
                    pendingChoiceContinuation: {
                      kind: 'MAGIC_CLEANUP_TO_HELL',
                      actorId: pending.actorId,
                      sourceCardInstanceId: pending.sourceCardInstanceId
                    }
                  }
                : {})
            };
            return next;
          }

          const targetCard = pending.hellTargetId
            ? matches.find(card => card.instanceId === pending.hellTargetId)
            : matches[0];
          if (!targetCard) return null;
          const moved = moveCardBetweenZones(next, {
            instanceId: targetCard.instanceId,
            actorId: pending.actorId,
            destination: 'hand',
            destinationPlayerId: getOriginalOwnerId(targetCard),
            effectMove: true
          });
          if (!moved.ok) return null;
          next = moved.state;
          if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
            next = cleanupResolvingMagicToHell(next, pending.actorId, pending.sourceCardInstanceId);
          }
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'kd01_015_choice',
            eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${pending.actorId}:modal-1:${targetCard.instanceId}`
          });
          return next;
        }

        if (chosenOption.index === 2) {
          const deckResult = applyKd01015DeckStep(next, pending.actorId, pending.playerId, {
            deckTargetId: pending.deckTargetId,
            sourceCardInstanceId: pending.sourceCardInstanceId,
            cleanupMagicToHell: pending.cleanupMagicToHell,
            preserveRevision: true,
            eventsOut: events
          });
          if (!deckResult.ok || !deckResult.matched) return null;
          next = deckResult.state;
          if (!next.pendingDeckChoice) {
            events.push({
              type: 'EFFECT_RESOLVED',
              actorId: pending.actorId,
              effectKind: 'kd01_015_choice',
              eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${pending.actorId}:modal-2`
            });
          }
          return next;
        }
      }

      return null;
    },
    events,
    { allowPendingPlayerChoice: true }
  );

  if (transaction.ok === false) return { ok: false, state, reason: transaction.reason };
  return { ok: true, state: transaction.state };
}
