import type { GameEvent } from './gameEvents';
import { getOriginalOwnerId, getRemainingAvatarSlots, moveCardBetweenZones, validateAvatarSummonRules } from './gameRules';
import { recomputeContinuousEffects } from './continuousEffects';
import { runGameTransaction } from './gameTransaction';
import { cardMatchesName } from './layers';
import {
  applyKd01015DeckStep,
  cleanupResolvingMagicToHell,
  deterministicModalRandom,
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

      if (pending.kind === 'CC02_011') {
        const player = next.players[pending.playerId];
        if (!player) return null;
        const freeSlots = getRemainingAvatarSlots(player);
        if (freeSlots === 0) return next;
        const allSummonable = next.playerOrder.flatMap(pid =>
          (next.players[pid]?.hell ?? [])
            .filter(card => card.card.type === 'Avatar' && !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? ''))
            .map(card => ({ hellOwnerId: pid, card }))
        );
        const candidates = chosenOption.index === 1
          ? allSummonable.filter(entry => !entry.card.card.isOnlyOne && (entry.card.card.cost ?? 0) <= 8)
          : allSummonable;
        if (candidates.length === 0) return null;
        const nextRevision = expectedRevision + 1;
        return {
          ...next,
          stateRevision: nextRevision,
          pendingHellChoice: {
            effectKind: 'summon_from_hell',
            playerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            candidateInstanceIds: candidates.map(entry => entry.card.instanceId),
            minSelect: 1,
            maxSelect: chosenOption.index === 1 ? Math.min(freeSlots, candidates.length) : 1,
            cardType: 'Avatar',
            ...(chosenOption.index === 1 ? { totalCostAtMost: 8, excludeOnlyOne: true } : {}),
            allPlayersHell: true,
            destination: 'avatarZone',
            destinationPlayerId: pending.playerId,
            expectedRevision: nextRevision
          }
        };
      }

      if (pending.kind === 'KD02_001_SCOUT') {
        if (chosenOption.index === 1 && pending.sourceCardInstanceId) {
          const moved = moveCardBetweenZones(next, {
            instanceId: pending.sourceCardInstanceId,
            actorId: pending.actorId,
            destination: 'hand',
            destinationPlayerId: pending.playerId,
            effectMove: true
          });
          if (!moved.ok) return null;
          next = moved.state;
        }
        return next;
      }

      if (pending.kind === 'KD02_007_MILLED') {
        if (chosenOption.index === 1 && pending.sourceCardInstanceId) {
          const player = next.players[pending.playerId];
          if (!player || getRemainingAvatarSlots(player) <= 0) return null;
          const moved = moveCardBetweenZones(next, {
            instanceId: pending.sourceCardInstanceId,
            actorId: pending.actorId,
            destination: 'avatarZone',
            destinationPlayerId: pending.playerId,
            effectMove: true
          });
          if (!moved.ok) return null;
          next = moved.state;
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'kd02_007_milled_summon',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:kd02-007-modal:${pending.sourceCardInstanceId}`
          });
        }
        return next;
      }

      if (pending.kind === 'KD02_014_MILLED') {
        if (chosenOption.index === 1 && pending.sourceCardInstanceId) {
          const player = next.players[pending.playerId];
          if (!player || getRemainingAvatarSlots(player) <= 0) return null;
          const banished = moveCardBetweenZones(next, {
            instanceId: pending.sourceCardInstanceId,
            actorId: pending.actorId,
            destination: 'darkDimension',
            destinationPlayerId: pending.playerId,
            effectMove: true,
            cause: 'EFFECT'
          });
          if (!banished.ok) return null;
          next = banished.state;
          const updatedPlayer = next.players[pending.playerId];
          const matches = updatedPlayer.hell.filter(card =>
            card.card.type === 'Avatar' &&
            cardMatchesName(card, 'นายนิรยบาล') &&
            !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '') &&
            !/#\s*Avatar\s*ใบนี้ไม่สามารถ\s*อัญเชิญ\s*ได้\s*นอกจาก\s*ความสามารถ\s*ของ\s*Avatar\s*ใบนี้/.test(card.card.mainEffect ?? '')
          );
          if (matches.length === 0) return null;
          const hellChoice: PendingHellChoice = {
            effectKind: 'summon_from_hell',
            playerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            candidateInstanceIds: matches.map(c => c.instanceId),
            minSelect: 1,
            maxSelect: 1,
            cardType: 'Avatar',
            names: [{ value: 'นายนิรยบาล', matching: 'DELIMITED_WORD_SEQUENCE' }],
            destination: 'avatarZone',
            rested: false,
            expectedRevision: nextRevision
          };
          next = { ...next, pendingHellChoice: hellChoice };
        }
        return next;
      }

      if (pending.kind === 'CC03_019_LAST_WORDS') {
        if (chosenOption.index === 1) {
          const player = next.players[pending.playerId];
          if (!player) return null;
          const darkPlane = player.darkDimension.find(card => cardMatchesName(card, 'เครื่องบิน Super Air'));
          if (!darkPlane) return null;
          const moved = moveCardBetweenZones(next, {
            instanceId: darkPlane.instanceId,
            actorId: pending.actorId,
            destination: 'deck',
            destinationPlayerId: getOriginalOwnerId(darkPlane),
            deckPosition: 'bottom',
            effectMove: true,
            cause: 'EFFECT'
          });
          if (!moved.ok) return null;
          next = moved.state;
        }
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_019_mammoth_last_words',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-019-last-words:${chosenOption.index}`
        });
        return next;
      }

      if (pending.kind === 'CC03_044_HAND_SUMMON') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (chosenCardId) {
          const player = next.players[pending.playerId];
          if (!player || getRemainingAvatarSlots(player) <= 0) return null;
          const handCard = player.hand.find(card => card.instanceId === chosenCardId);
          if (!handCard || handCard.card.type !== 'Avatar' || !cardMatchesName(handCard, 'Super Air')) return null;
          if (validateAvatarSummonRules(next, pending.playerId, handCard, { fromZone: 'hand' }) !== null) return null;
          const summoned = moveCardBetweenZones(next, {
            instanceId: handCard.instanceId,
            actorId: pending.actorId,
            destination: 'avatarZone',
            destinationPlayerId: pending.playerId,
            effectMove: true
          });
          if (!summoned.ok) return null;
          next = summoned.state;
        }
        if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
          next = cleanupResolvingMagicToHell(next, pending.actorId, pending.sourceCardInstanceId);
        }
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_044_bkk_moon',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-044-modal:${chosenOption.index}`
        });
        return next;
      }

      if (pending.kind === 'OPPONENT_HAND_REVEAL_TO_DECK_TOP') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenCardId) return null;
        const opp = next.players[pending.playerId];
        const chosenCard = opp?.hand.find(card => card.instanceId === chosenCardId);
        if (!opp || !chosenCard || chosenCard.card.type === 'Life') return null;
        const ownerId = getOriginalOwnerId(chosenCard);
        const moved = moveCardBetweenZones(next, {
          instanceId: chosenCard.instanceId,
          actorId: pending.actorId,
          destination: 'deck',
          destinationPlayerId: ownerId,
          deckPosition: 'top',
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;
        const deckOwner = next.players[ownerId];
        if (deckOwner) {
          next = {
            ...next,
            players: {
              ...next.players,
              [ownerId]: {
                ...deckOwner,
                deck: deckOwner.deck.map(card =>
                  card.instanceId === chosenCard.instanceId ? { ...card, isFaceUp: false } : card
                )
              }
            }
          };
        }
        next = {
          ...recomputeContinuousEffects(next),
          pendingHandReveal: {
            id: `card-reveal-top-${opp.id}-${next.turnNumber}-${next.eventLog.length}-${chosenCard.instanceId}`,
            kind: 'CARD_REVEAL',
            viewerId: pending.actorId,
            targetPlayerId: opp.id,
            sourceCardName: pending.sourceCardName,
            cards: [{ ...chosenCard, isFaceUp: true }],
            totalHandCount: 1,
            turnNumber: next.turnNumber,
            expectedRevision: next.stateRevision ?? 0
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT',
              description: `${pending.sourceCardName}: ${opp.name} แสดงการ์ด "${chosenCard.card.name}" (${chosenCard.card.type}) จากบนมือและนำไปไว้บนสุดของ Deck`,
              actorId: pending.actorId
            }
          ]
        };
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'return_to_deck',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:opp-hand-reveal-top:${chosenCard.instanceId}`
        });
        return next;
      }

      if (pending.kind === 'BT10_021_CHOICE') {
        const player = next.players[pending.playerId];
        if (!player) return null;
        const excludeOnlyOne = chosenOption.index === 1;
        const destination = chosenOption.index === 1 ? 'hand' as const : 'hell' as const;
        const matches = player.deck.filter(card =>
          card.card.type === 'Avatar' &&
          cardMatchesName(card, 'แบงค์', false) &&
          (!excludeOnlyOne || !card.card.isOnlyOne)
        );
        if (matches.length > 0) {
          return {
            ...next,
            pendingDeckChoice: {
              kind: 'SEARCH',
              deckOwnerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              candidateInstanceIds: matches.map(card => card.instanceId),
              minSelect: 1,
              maxSelect: 1,
              destination,
              unselectedDeckPosition: 'shuffle',
              scoutSourceName: pending.sourceCardName,
              expectedRevision: nextRevision
            }
          };
        }
        const deck = [...player.deck];
        const random = deterministicModalRandom(
          `${state.id}:${state.turnNumber}:${state.eventLog.length}:${state.stateRevision ?? 0}:bt10-021:${chosenOption.index}`
        );
        for (let index = deck.length - 1; index > 0; index -= 1) {
          const swapIndex = Math.floor(random() * (index + 1));
          [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
        }
        next = {
          ...next,
          players: { ...next.players, [pending.playerId]: { ...player, deck } }
        };
        const baseSeq = (state.gameEvents?.length ?? 0) + events.length;
        events.push(
          {
            type: 'DECK_SEARCHED',
            deckOwnerId: pending.playerId,
            actorId: pending.actorId,
            destination,
            found: false,
            eventId: `${state.id}:${baseSeq}:bt10-021-search-none:${chosenOption.index}`
          },
          {
            type: 'DECK_SHUFFLED',
            playerId: pending.playerId,
            cardCount: deck.length,
            eventId: `${state.id}:${baseSeq + 1}:bt10-021-shuffle:${chosenOption.index}`
          }
        );
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'BT09_032_KEEP_ONE') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenCardId) return null;
        const opp = next.players[pending.playerId];
        if (!opp) return null;
        const keptAvatar = opp.avatarZone.find(card => card.instanceId === chosenCardId);
        if (!keptAvatar) return null;
        const toSend = opp.avatarZone.filter(card => card.instanceId !== chosenCardId);
        for (const avatar of toSend) {
          const moved = moveCardBetweenZones(next, {
            instanceId: avatar.instanceId,
            actorId: pending.actorId,
            destination: 'hell',
            destinationPlayerId: getOriginalOwnerId(avatar),
            effectMove: true,
            playerMandated: true,
            cause: 'EFFECT'
          });
          if (!moved.ok) return null;
          next = moved.state;
        }
        next = {
          ...recomputeContinuousEffects(next),
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT',
              description: `${pending.sourceCardName}: ${opp.name} เลือกคง "${keptAvatar.nameOverride ?? keptAvatar.card.name}" ไว้บนสนาม และส่ง Avatar ใบอื่น ${toSend.length} ใบลงนรก`,
              actorId: pending.actorId
            }
          ]
        };
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'bt09_032_wendigo_wipe',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt09-032-keep:${chosenCardId}`
        });
        return next;
      }

      return null;
    },
    events,
    { allowPendingPlayerChoice: true }
  );

  if (transaction.ok === false) return { ok: false, state, reason: transaction.reason };
  return { ok: true, state: transaction.state };
}
