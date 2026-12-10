import type { GameEvent } from './gameEvents';
import { getOriginalOwnerId, getRemainingAvatarSlots, moveCardBetweenZones, normalizeCardNameText, validateAvatarSummonRules } from './gameRules';
import { recomputeContinuousEffects } from './continuousEffects';
import { runGameTransaction } from './gameTransaction';
import { calculateEffectiveSymbol, calculateNetPower, cardMatchesName } from './layers';
import { checkModificationEquip } from './equipLegality';
import { preventTargeting } from './prevention';
import {
  applyKd01015DeckStep,
  cleanupResolvingMagicToHell,
  deterministicModalRandom,
  isKd01015EligibleAvatar
} from './modalContinuation';
import {
  evolveAvatarWithModTransfer,
  findEligiblePostdromeBattleTargets,
  isExactMigraineAvatar,
  isHeroWeaponModification,
  shuffleCardsDeterministic
} from './evolveTransfer';
import { executeCardAbility, parseCardAbility } from './abilityEngine';
import type { CardInstance, GameState, PendingHellChoice } from './types';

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
  let postCommitJutiTarget: { playerId: string; avatarInstanceId: string } | null = null;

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

      if (pending.kind === 'BT10_003_CHOICE') {
        const player = next.players[pending.playerId];
        if (!player) return null;
        const targetName = chosenOption.index === 1 ? 'พี่ซี๊ด แก๊งขยะ' : 'เบรกเกต แก๊งขยะ';
        const normalizeName = (text: string) => text.replace(/\s+/g, ' ').trim();
        const matches = player.deck.filter(card =>
          card.card.type === 'Avatar' &&
          normalizeName(card.card.name) === targetName
        );
        let foundCardId: string | undefined;
        if (matches.length > 0) {
          const chosen = pending.deckTargetId
            ? matches.find(card => card.instanceId === pending.deckTargetId) ?? matches[0]
            : matches[0];
          const moved = moveCardBetweenZones(next, {
            instanceId: chosen.instanceId,
            actorId: pending.actorId,
            destination: 'hand',
            destinationPlayerId: getOriginalOwnerId(chosen),
            effectMove: true
          });
          if (!moved.ok) return null;
          next = moved.state;
          foundCardId = chosen.instanceId;
        }
        const postPlayer = next.players[pending.playerId];
        const deck = [...postPlayer.deck];
        const random = deterministicModalRandom(
          `${state.id}:${state.turnNumber}:${state.eventLog.length}:${state.stateRevision ?? 0}:bt10-003:${chosenOption.index}`
        );
        for (let index = deck.length - 1; index > 0; index -= 1) {
          const swapIndex = Math.floor(random() * (index + 1));
          [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
        }
        next = {
          ...next,
          players: { ...next.players, [pending.playerId]: { ...postPlayer, deck } }
        };
        const baseSeq = (state.gameEvents?.length ?? 0) + events.length;
        events.push(
          {
            type: 'DECK_SEARCHED',
            deckOwnerId: pending.playerId,
            actorId: pending.actorId,
            destination: 'hand',
            ...(foundCardId ? { instanceId: foundCardId } : {}),
            found: Boolean(foundCardId),
            eventId: `${state.id}:${baseSeq}:bt10-003-search:${chosenOption.index}`
          },
          {
            type: 'DECK_SHUFFLED',
            playerId: pending.playerId,
            cardCount: deck.length,
            eventId: `${state.id}:${baseSeq + 1}:bt10-003-shuffle:${chosenOption.index}`
          },
          {
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'bt10_003_modal_search',
            eventId: `${state.id}:${baseSeq + 2}:bt10-003-modal:${chosenOption.index}`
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

      if (pending.kind === 'BT10_040_SOURCE_CHOICE') {
        const player = next.players[pending.playerId];
        if (!player) return null;
        const isMangoPlant = (card: typeof player.deck[number]) =>
          cardMatchesName(card, 'มะม่วง') &&
          (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes('ต้นไม้');
        if (chosenOption.index === 1) {
          const deckMatches = player.deck.filter(isMangoPlant);
          if (deckMatches.length === 0) return null;
          return {
            ...next,
            pendingDeckChoice: {
              kind: 'SEARCH',
              deckOwnerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              candidateInstanceIds: deckMatches.map(c => c.instanceId),
              minSelect: 0,
              maxSelect: 1,
              destination: 'magicZone',
              unselectedDeckPosition: 'shuffle',
              scoutSourceName: 'ผู้คุมกฎแห่งภาคีมะม่วง (เลือก "มะม่วง" {ต้นไม้} เพิ่มจาก Deck)',
              expectedRevision: nextRevision
            }
          };
        }
        if (chosenOption.index === 2) {
          const hellMatches = player.hell.filter(isMangoPlant);
          if (hellMatches.length === 0) return null;
          return {
            ...next,
            pendingHellChoice: {
              effectKind: 'recover_from_hell',
              playerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              candidateInstanceIds: hellMatches.map(c => c.instanceId),
              minSelect: 0,
              maxSelect: 1,
              cardType: 'ANY',
              names: [{ value: 'มะม่วง', matching: 'DELIMITED_WORD_SEQUENCE' }],
              symbol: 'ต้นไม้',
              destination: 'magicZone',
              destinationPlayerId: pending.playerId,
              expectedRevision: nextRevision
            }
          };
        }
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'CC01_050_CHOICE') {
        const player = next.players[pending.playerId];
        if (!player) return null;
        if (chosenOption.index === 1) {
          if (player.hand.length === 0) return null;
          const optionCardIds: Record<number, string> = {};
          const options = player.hand.map((card, idx) => {
            const index = idx + 1;
            optionCardIds[index] = card.instanceId;
            return {
              index,
              label: `ทิ้ง "${card.nameOverride ?? card.card.name}" (Cost ${card.card.cost})`,
              legal: true
            };
          });
          return {
            ...next,
            pendingModalChoice: {
              kind: 'CC01_050_DISCARD_HAND',
              playerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: pending.sourceCardName,
              promptLabel: 'SD Plaza สายเหนือเก่า: เลือกการ์ดบนมือ 1 ใบเพื่อทิ้ง แล้วสอดแนม Deck 3 ใบ',
              options,
              optionCardIds,
              expectedRevision: nextRevision
            }
          };
        }
        if (chosenOption.index === 2) {
          if (getRemainingAvatarSlots(player) <= 0) return null;
          const eligibleMagicAvatars = player.magicZone.filter(
            card =>
              card.card.type === 'Avatar' &&
              validateAvatarSummonRules(next, pending.playerId, card, { fromZone: 'magicZone' }) === null
          );
          if (eligibleMagicAvatars.length === 0) return null;
          const optionCardIds: Record<number, string> = {};
          const options = eligibleMagicAvatars.map((card, idx) => {
            const index = idx + 1;
            optionCardIds[index] = card.instanceId;
            return {
              index,
              label: `อัญเชิญ "${card.nameOverride ?? card.card.name}" (PWR ${card.card.power}) ในสภาพตื่น`,
              legal: true
            };
          });
          return {
            ...next,
            pendingModalChoice: {
              kind: 'CC01_050_SUMMON_MAGIC_ZONE',
              playerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: pending.sourceCardName,
              promptLabel: 'SD Plaza สายเหนือเก่า: เลือก Avatar ใน Magic Zone 1 ใบเพื่ออัญเชิญในสภาพตื่น',
              options,
              optionCardIds,
              expectedRevision: nextRevision
            }
          };
        }
        return null;
      }

      if (pending.kind === 'CC01_050_DISCARD_HAND') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        const player = next.players[pending.playerId];
        if (!chosenCardId || !player) return null;
        const handCard = player.hand.find(c => c.instanceId === chosenCardId);
        if (!handCard) return null;
        const discarded = moveCardBetweenZones(next, {
          instanceId: handCard.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(handCard),
          effectMove: true
        });
        if (!discarded.ok) return null;
        next = discarded.state;
        const updatedPlayer = next.players[pending.playerId];
        const scoutCards = updatedPlayer.deck.slice(0, 3);
        if (scoutCards.length === 0) {
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'cc01_050_sd_plaza',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-050-empty-deck`
          });
          return recomputeContinuousEffects(next);
        }
        const candidateInstanceIds = scoutCards.map(c => c.instanceId);
        const selectableInstanceIds = scoutCards.filter(c => c.card.type === 'Avatar').map(c => c.instanceId);
        events.push({
          type: 'DECK_SCOUTED',
          deckOwnerId: pending.playerId,
          viewerId: pending.actorId,
          cardInstanceIds: candidateInstanceIds,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-050-scout`
        });
        return {
          ...next,
          pendingDeckChoice: {
            kind: 'SCOUT',
            deckOwnerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            candidateInstanceIds,
            selectableInstanceIds,
            minSelect: 0,
            maxSelect: Math.min(1, selectableInstanceIds.length),
            destination: 'magicZone',
            unselectedDeckPosition: 'bottom',
            bottomOrderAllowed: true,
            scoutSourceName: 'SD Plaza สายเหนือเก่า',
            expectedRevision: nextRevision
          }
        };
      }

      if (pending.kind === 'CC01_050_SUMMON_MAGIC_ZONE') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        const player = next.players[pending.playerId];
        if (!chosenCardId || !player || getRemainingAvatarSlots(player) <= 0) return null;
        const mzCard = player.magicZone.find(c => c.instanceId === chosenCardId && c.card.type === 'Avatar');
        if (!mzCard || validateAvatarSummonRules(next, pending.playerId, mzCard, { fromZone: 'magicZone' }) !== null) {
          return null;
        }
        const summoned = moveCardBetweenZones(next, {
          instanceId: mzCard.instanceId,
          actorId: pending.actorId,
          destination: 'avatarZone',
          destinationPlayerId: pending.playerId,
          effectMove: true
        });
        if (!summoned.ok) return null;
        next = summoned.state;
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc01_050_sd_plaza',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-050-summon:${mzCard.instanceId}`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'PRMO_153_TARGET') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenCardId) return null;
        const oppId = next.playerOrder.find(id => id !== pending.playerId);
        const opp = oppId ? next.players[oppId] : undefined;
        const target = opp?.avatarZone.find(c => c.instanceId === chosenCardId);
        if (!opp || !target) return null;
        if (!preventTargeting(next, pending.actorId, target.instanceId, 'Avatar', 'ต้นไม้').prevented) {
          const destroyed = moveCardBetweenZones(next, {
            instanceId: target.instanceId,
            actorId: pending.actorId,
            destination: 'hell',
            destinationPlayerId: getOriginalOwnerId(target),
            effectMove: true,
            cause: 'EFFECT',
            sourceCardName: pending.sourceCardName
          });
          if (!destroyed.ok) return null;
          next = destroyed.state;
        }
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'prmo_153_juti',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:prmo-153-destroy:${target.instanceId}`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'CC03_049_DESTROY_OPPONENT_MAGIC') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (chosenCardId) {
          let targetOwnerId: string | undefined;
          let targetCard: import('./types').CardInstance | undefined;
          for (const pid of next.playerOrder) {
            if (pid === pending.playerId) continue;
            const found = next.players[pid]?.magicZone.find(c => c.instanceId === chosenCardId);
            if (found) {
              targetOwnerId = pid;
              targetCard = found;
              break;
            }
          }
          if (!targetOwnerId || !targetCard) return null;
          const targeting = preventTargeting(next, pending.actorId, targetCard.instanceId, 'Magic', 'หุ่นยนต์');
          if (!targeting.prevented) {
            const destroyed = moveCardBetweenZones(next, {
              instanceId: targetCard.instanceId,
              actorId: pending.actorId,
              destination: 'hell',
              destinationPlayerId: getOriginalOwnerId(targetCard),
              effectMove: true,
              cause: 'EFFECT',
              sourceCardName: pending.sourceCardName ?? 'อาวุธหุ่นนักรบผู้กล้า "แคนเซอร์บลาสเตอร์"'
            });
            if (!destroyed.ok) return null;
            next = destroyed.state;
            next = {
              ...next,
              eventLog: [
                ...next.eventLog,
                {
                  timestamp: Date.now(),
                  type: 'CARD_DESTROYED',
                  description: `${pending.sourceCardName ?? 'แคนเซอร์บลาสเตอร์'}: ทำลาย "${targetCard.card.name}" บน Magic Zone ของ ${next.players[targetOwnerId]?.name ?? 'ฝ่ายตรงข้าม'} ลงนรก`,
                  actorId: pending.actorId
                }
              ]
            };
          } else {
            next = {
              ...targeting.state,
              eventLog: [
                ...targeting.state.eventLog,
                {
                  timestamp: Date.now(),
                  type: 'EFFECT_PREVENTED',
                  description: `${pending.sourceCardName ?? 'แคนเซอร์บลาสเตอร์'}: "${targetCard.card.name}" ไม่สามารถตกเป็นเป้าความสามารถได้`,
                  actorId: pending.actorId
                }
              ]
            };
          }
        } else {
          next = {
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_SKIPPED',
                description: `${pending.sourceCardName ?? 'แคนเซอร์บลาสเตอร์'}: เลือกไม่ทำลายการ์ดบน Magic Zone ฝ่ายตรงข้าม`,
                actorId: pending.actorId
              }
            ]
          };
        }
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_049_on_equip_destroy_magic',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-049-destroy:${chosenCardId ?? 'skip'}`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'KD04_004_EVOLVE_MIGRAINE') {
        const owner = next.players[pending.playerId];
        if (!owner) return null;
        if (selectedOptionIndex === 1) {
          const sourceAvatar = owner.avatarZone.find(av => av.instanceId === pending.sourceCardInstanceId);
          if (!sourceAvatar) return null;
          const preferredId = pending.optionCardIds?.[1];
          const targetCard =
            (preferredId ? owner.deck.find(card => card.instanceId === preferredId && isExactMigraineAvatar(card)) : undefined) ??
            owner.deck.find(isExactMigraineAvatar);
          if (!targetCard) return null;
          const evolved = evolveAvatarWithModTransfer(next, {
            playerId: pending.playerId,
            actorId: pending.actorId,
            sourceAvatarId: sourceAvatar.instanceId,
            targetSourceZone: 'deck',
            targetInstanceId: targetCard.instanceId,
            shuffleDeckAfter: true,
            summonWithJuti: true,
            suppressAutoTriggerForSummon: true,
            seedLabel: 'kd04-004-evolve',
            sourceAbilityName: pending.sourceCardName ?? sourceAvatar.card.name
          });
          if (!evolved.ok) return null;
          postCommitJutiTarget = {
            playerId: pending.playerId,
            avatarInstanceId: evolved.summonedAvatar.instanceId
          };
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'kd04_004_proto_migraine_evolve',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:kd04-004-evolve:${evolved.summonedAvatar.instanceId}`
          });
          return evolved.state;
        }
        next = {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_SKIPPED',
              description: `${pending.sourceCardName ?? 'หุ่นนักรบผู้กล้า : โปรโตไมเกรน'}: เลือกไม่วิวัฒนาการ`,
              actorId: pending.actorId
            }
          ]
        };
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'kd04_004_proto_migraine_evolve',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:kd04-004-evolve:skip`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'CC03_004_BATTLE_EVOLVE') {
        const owner = next.players[pending.playerId];
        if (!owner) return null;
        const chosenCardId = pending.optionCardIds?.[selectedOptionIndex];
        if (chosenCardId) {
          const sourceAvatar = owner.avatarZone.find(av => av.instanceId === pending.sourceCardInstanceId);
          if (!sourceAvatar) return null;
          const { candidates } = findEligiblePostdromeBattleTargets(next, pending.playerId, sourceAvatar);
          const targetCard = candidates.find(card => card.instanceId === chosenCardId);
          if (!targetCard) return null;
          const evolved = evolveAvatarWithModTransfer(next, {
            playerId: pending.playerId,
            actorId: pending.actorId,
            sourceAvatarId: sourceAvatar.instanceId,
            targetSourceZone: 'hell',
            targetInstanceId: targetCard.instanceId,
            shuffleDeckAfter: false,
            summonWithJuti: false,
            seedLabel: 'cc03-004-battle-evolve',
            sourceAbilityName: pending.sourceCardName ?? sourceAvatar.card.name
          });
          if (!evolved.ok) return null;
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'cc03_004_battle_start_evolve',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-004-battle-evolve:${evolved.summonedAvatar.instanceId}`
          });
          return evolved.state;
        }
        next = {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_SKIPPED',
              description: `${pending.sourceCardName ?? 'หุ่นนักรบผู้กล้า : โพสโดรมไมเกรน'}: เลือกไม่วิวัฒนาการช่วงเริ่ม Battle Phase`,
              actorId: pending.actorId
            }
          ]
        };
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_004_battle_start_evolve',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-004-battle-evolve:skip`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'CC01_045_SHOP_RULE_MODE') {
        const winnerId = pending.actorId;
        const oppId = next.playerOrder.find(id => id !== winnerId && !(next.eliminatedPlayerIds ?? []).includes(id));
        const opp = oppId ? next.players[oppId] : undefined;
        if (!oppId || !opp) return null;

        const applySendOppAvatarToHell = (target: CardInstance): GameState | null => {
          const moved = moveCardBetweenZones(next, {
            instanceId: target.instanceId,
            actorId: winnerId,
            destination: 'hell',
            destinationPlayerId: getOriginalOwnerId(target),
            effectMove: true,
            cause: 'EFFECT',
            sourceCardName: 'กฎร้าน',
            preventionContext: { sourceCardType: 'Magic' }
          });
          if (!moved.ok) return null;
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: winnerId,
            effectKind: 'cc01_045_shop_rule',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-045:hell:${target.instanceId}`
          });
          return recomputeContinuousEffects({
            ...moved.state,
            eventLog: [
              ...moved.state.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `กฎร้าน (ข้อ 1): ส่ง "${target.card.name}" บน Avatar Zone ฝ่ายตรงข้ามลงนรก`,
                actorId: winnerId
              }
            ]
          });
        };

        const applyReturnFieldAvatarToDeckShuffle = (target: CardInstance): GameState | null => {
          const ownerId = getOriginalOwnerId(target);
          const moved = moveCardBetweenZones(next, {
            instanceId: target.instanceId,
            actorId: winnerId,
            destination: 'deck',
            destinationPlayerId: ownerId,
            effectMove: true,
            cause: 'EFFECT',
            sourceCardName: 'กฎร้าน',
            preventionContext: { sourceCardType: 'Magic' }
          });
          if (!moved.ok) return null;
          let updated = moved.state;
          const ownerAfter = updated.players[ownerId];
          if (ownerAfter && ownerAfter.deck.some(c => c.instanceId === target.instanceId)) {
            const shuffledDeck = shuffleCardsDeterministic(
              ownerAfter.deck,
              `${updated.id}:${updated.turnNumber}:${updated.stateRevision ?? 0}:cc01-045-shuffle:${target.instanceId}`
            );
            updated = {
              ...updated,
              players: {
                ...updated.players,
                [ownerId]: {
                  ...ownerAfter,
                  deck: shuffledDeck
                }
              }
            };
            events.push({
              type: 'DECK_SHUFFLED',
              playerId: ownerId,
              cardCount: shuffledDeck.length,
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-045:shuffle:${ownerId}`
            });
          }
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: winnerId,
            effectKind: 'cc01_045_shop_rule',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-045:deck:${target.instanceId}`
          });
          return recomputeContinuousEffects({
            ...updated,
            eventLog: [
              ...updated.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `กฎร้าน (ข้อ 2): นำ "${target.card.name}" กลับเข้า Deck เจ้าของ แล้วสับ Deck`,
                actorId: winnerId
              }
            ]
          });
        };

        if (chosenOption.index === 1) {
          const targets = opp.avatarZone.filter(av => !preventTargeting(next, winnerId, av.instanceId, 'Magic').prevented);
          if (targets.length === 0) return null;
          if (targets.length === 1) return applySendOppAvatarToHell(targets[0]);
          const optionCardIds: Record<number, string> = {};
          const options = targets.map((av, idx) => {
            const index = idx + 1;
            optionCardIds[index] = av.instanceId;
            return {
              index,
              label: `ส่ง "${av.nameOverride ?? av.card.name}" (POWER ${calculateNetPower(av)}) ลงนรก`,
              legal: true
            };
          });
          return {
            ...next,
            pendingModalChoice: {
              kind: 'CC01_045_SHOP_RULE_TARGET',
              playerId: winnerId,
              actorId: winnerId,
              authorizedViewerId: winnerId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: 'กฎร้าน',
              shopRuleAction: 'SEND_OPPONENT_TO_HELL',
              promptLabel: 'กฎร้าน (ข้อ 1): เลือก Avatar 1 ใบ บน Avatar Zone ฝ่ายตรงข้าม ส่งลงนรก',
              options,
              optionCardIds,
              expectedRevision: nextRevision
            }
          };
        }

        if (chosenOption.index === 2) {
          const targets = next.playerOrder.flatMap(pid => {
            const p = next.players[pid];
            return (p?.avatarZone ?? [])
              .filter(av => !preventTargeting(next, winnerId, av.instanceId, 'Magic').prevented)
              .map(av => ({ av, ownerLabel: pid === winnerId ? 'ฝ่ายเรา' : 'ฝ่ายตรงข้าม' }));
          });
          if (targets.length === 0) return null;
          if (targets.length === 1) return applyReturnFieldAvatarToDeckShuffle(targets[0].av);
          const optionCardIds: Record<number, string> = {};
          const options = targets.map((entry, idx) => {
            const index = idx + 1;
            optionCardIds[index] = entry.av.instanceId;
            return {
              index,
              label: `นำ "${entry.av.nameOverride ?? entry.av.card.name}" (${entry.ownerLabel}, POWER ${calculateNetPower(entry.av)}) กลับเข้า Deck แล้วสับ`,
              legal: true
            };
          });
          return {
            ...next,
            pendingModalChoice: {
              kind: 'CC01_045_SHOP_RULE_TARGET',
              playerId: winnerId,
              actorId: winnerId,
              authorizedViewerId: winnerId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: 'กฎร้าน',
              shopRuleAction: 'RETURN_FIELD_TO_DECK_SHUFFLE',
              promptLabel: 'กฎร้าน (ข้อ 2): เลือก Avatar 1 ใบ บนสนาม กลับเข้า Deck เจ้าของ แล้วสับ',
              options,
              optionCardIds,
              expectedRevision: nextRevision
            }
          };
        }

        return null;
      }

      if (pending.kind === 'CC01_045_SHOP_RULE_TARGET') {
        const winnerId = pending.actorId;
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenId) return null;
        const oppId = next.playerOrder.find(id => id !== winnerId && !(next.eliminatedPlayerIds ?? []).includes(id));

        if (pending.shopRuleAction === 'SEND_OPPONENT_TO_HELL') {
          const opp = oppId ? next.players[oppId] : undefined;
          const target = opp?.avatarZone.find(av => av.instanceId === chosenId);
          if (!target || preventTargeting(next, winnerId, target.instanceId, 'Magic').prevented) return null;
          const moved = moveCardBetweenZones(next, {
            instanceId: target.instanceId,
            actorId: winnerId,
            destination: 'hell',
            destinationPlayerId: getOriginalOwnerId(target),
            effectMove: true,
            cause: 'EFFECT',
            sourceCardName: 'กฎร้าน',
            preventionContext: { sourceCardType: 'Magic' }
          });
          if (!moved.ok) return null;
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: winnerId,
            effectKind: 'cc01_045_shop_rule',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-045:hell:${target.instanceId}`
          });
          return recomputeContinuousEffects({
            ...moved.state,
            eventLog: [
              ...moved.state.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `กฎร้าน (ข้อ 1): ส่ง "${target.card.name}" บน Avatar Zone ฝ่ายตรงข้ามลงนรก`,
                actorId: winnerId
              }
            ]
          });
        }

        if (pending.shopRuleAction === 'RETURN_FIELD_TO_DECK_SHUFFLE') {
          const target = next.playerOrder
            .flatMap(pid => next.players[pid]?.avatarZone ?? [])
            .find(av => av.instanceId === chosenId);
          if (!target || preventTargeting(next, winnerId, target.instanceId, 'Magic').prevented) return null;
          const ownerId = getOriginalOwnerId(target);
          const moved = moveCardBetweenZones(next, {
            instanceId: target.instanceId,
            actorId: winnerId,
            destination: 'deck',
            destinationPlayerId: ownerId,
            effectMove: true,
            cause: 'EFFECT',
            sourceCardName: 'กฎร้าน',
            preventionContext: { sourceCardType: 'Magic' }
          });
          if (!moved.ok) return null;
          let updated = moved.state;
          const ownerAfter = updated.players[ownerId];
          if (ownerAfter && ownerAfter.deck.some(c => c.instanceId === target.instanceId)) {
            const shuffledDeck = shuffleCardsDeterministic(
              ownerAfter.deck,
              `${updated.id}:${updated.turnNumber}:${updated.stateRevision ?? 0}:cc01-045-shuffle:${target.instanceId}`
            );
            updated = {
              ...updated,
              players: {
                ...updated.players,
                [ownerId]: {
                  ...ownerAfter,
                  deck: shuffledDeck
                }
              }
            };
            events.push({
              type: 'DECK_SHUFFLED',
              playerId: ownerId,
              cardCount: shuffledDeck.length,
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-045:shuffle:${ownerId}`
            });
          }
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: winnerId,
            effectKind: 'cc01_045_shop_rule',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-045:deck:${target.instanceId}`
          });
          return recomputeContinuousEffects({
            ...updated,
            eventLog: [
              ...updated.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `กฎร้าน (ข้อ 2): นำ "${target.card.name}" กลับเข้า Deck เจ้าของ แล้วสับ Deck`,
                actorId: winnerId
              }
            ]
          });
        }

        return null;
      }

      if (pending.kind === 'KD04_001_CRITICAL_MIGRAINE_MODAL') {
        const player = next.players[pending.playerId];
        const source = player?.avatarZone.find(av => av.instanceId === pending.sourceCardInstanceId);
        if (!player || !source) return null;

        if (chosenOption.index === 1) {
          const legalMods = player.hell.filter(
            c => isHeroWeaponModification(c) && checkModificationEquip(c.card, source.card, source, pending.playerId).legal
          );
          if (legalMods.length === 0) {
            events.push({
              type: 'EFFECT_RESOLVED',
              actorId: pending.actorId,
              effectKind: 'kd04_001_critical_migraine_modal',
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:kd04-001:opt1-none`
            });
            return {
              ...next,
              eventLog: [
                ...next.eventLog,
                {
                  timestamp: Date.now(),
                  type: 'EFFECT_RESOLVED',
                  description: `${source.card.name} (ข้อ 1): ไม่มี {mod} "อาวุธหุ่นนักรบผู้กล้า" ที่สวมใส่ได้ในนรก`,
                  actorId: pending.actorId
                }
              ]
            };
          }
          const hellChoice: PendingHellChoice = {
            effectKind: 'equip_from_hell_to_self',
            playerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            candidateInstanceIds: legalMods.map(c => c.instanceId),
            minSelect: 0,
            maxSelect: Math.min(2, legalMods.length),
            cardType: 'Magic',
            magicSubtype: 'Modification',
            names: [
              { value: 'อาวุธหุ่นนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' },
              { value: 'อาวุธนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' }
            ],
            destination: 'attach_to_avatar',
            attachHostInstanceId: source.instanceId,
            expectedRevision: nextRevision
          };
          return {
            ...next,
            pendingHellChoice: hellChoice
          };
        }

        if (chosenOption.index === 2) {
          next = {
            ...next,
            players: {
              ...next.players,
              [pending.playerId]: {
                ...player,
                avatarZone: player.avatarZone.map(av =>
                  av.instanceId === source.instanceId
                    ? { ...av, grantedBattleKillLifeDamageUntilTurnNumber: next.turnNumber }
                    : av
                )
              }
            },
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `${source.card.name} (ข้อ 2): ได้รับความสามารถทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้ → ทำความเสียหายต่อ LIFE Card ฝ่ายตรงข้าม 1 ครั้ง จนจบเทิร์น`,
                actorId: pending.actorId
              }
            ]
          };
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'kd04_001_critical_migraine_modal',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:kd04-001:opt2`
          });
          return recomputeContinuousEffects(next);
        }

        return null;
      }

      if (pending.kind === 'KD04_012_TARGET_MIGRAINE') {
        const player = next.players[pending.playerId];
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        const target = player?.avatarZone.find(
          av => av.instanceId === chosenId && cardMatchesName(av, 'ไมเกรน', false)
        );
        if (!player || !target) return null;

        if (pending.hellTargetId === 'EXILE_ATTACH_MODS') {
          const legalMods = player.hell.filter(
            c => isHeroWeaponModification(c) && checkModificationEquip(c.card, target.card, target, pending.playerId).legal
          );
          if (legalMods.length === 0) {
            events.push({
              type: 'EFFECT_RESOLVED',
              actorId: pending.actorId,
              effectKind: 'kd04_012_hell_exile_attach_mods',
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:kd04-012-hell:none`
            });
            return {
              ...next,
              eventLog: [
                ...next.eventLog,
                {
                  timestamp: Date.now(),
                  type: 'EFFECT_RESOLVED',
                  description: `${pending.sourceCardName ?? 'สุดยอดท่าไม้ตายผู้กล้า THE END'}: ไม่มี {mod} "อาวุธหุ่นนักรบผู้กล้า" ที่สวมใส่ได้ให้ "${target.card.name}"`,
                  actorId: pending.actorId
                }
              ]
            };
          }
          const distinctCount = new Set(legalMods.map(c => normalizeCardNameText(c.nameOverride ?? c.card.name))).size;
          const hellChoice: PendingHellChoice = {
            effectKind: 'equip_from_hell_to_self',
            playerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            candidateInstanceIds: legalMods.map(c => c.instanceId),
            minSelect: 0,
            maxSelect: distinctCount,
            uniqueNamesOnly: true,
            cardType: 'Magic',
            magicSubtype: 'Modification',
            names: [
              { value: 'อาวุธหุ่นนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' },
              { value: 'อาวุธนักรบผู้กล้า', matching: 'DELIMITED_WORD_SEQUENCE' }
            ],
            destination: 'attach_to_avatar',
            attachHostInstanceId: target.instanceId,
            expectedRevision: nextRevision
          };
          return {
            ...next,
            pendingHellChoice: hellChoice
          };
        }

        // Clause 1 Normal Magic cast: grant simultaneous battle vs all opponent Avatars until EOT.
        next = {
          ...next,
          players: {
            ...next.players,
            [pending.playerId]: {
              ...player,
              avatarZone: player.avatarZone.map(av =>
                av.instanceId === target.instanceId
                  ? { ...av, grantedBattleAllOpponentAvatarsUntilTurnNumber: next.turnNumber }
                  : av
              )
            }
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `สุดยอดท่าไม้ตายผู้กล้า THE END: "${target.card.name}" ได้รับความสามารถต่อสู้กับ Avatar ฝ่ายตรงข้ามทุกใบพร้อมกันเมื่อโจมตีจนจบเทิร์น`,
              actorId: pending.actorId
            }
          ]
        };
        if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
          next = cleanupResolvingMagicToHell(next, pending.actorId, pending.sourceCardInstanceId);
        }
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'kd04_012_grant_battle_all',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:kd04-012-grant:${target.instanceId}`
        });
        return recomputeContinuousEffects(next);
      }

      return null;
    },
    events,
    { allowPendingPlayerChoice: true }
  );

  if (transaction.ok === false) return { ok: false, state, reason: transaction.reason };
  let finalState = transaction.state;
  if (
    postCommitJutiTarget &&
    !finalState.pendingDeckChoice &&
    !finalState.pendingHellChoice &&
    !finalState.pendingModalChoice &&
    !finalState.reactionWindow
  ) {
    const liveAvatar = finalState.players[postCommitJutiTarget.playerId]?.avatarZone.find(
      (av: CardInstance) => av.instanceId === postCommitJutiTarget!.avatarInstanceId
    );
    if (liveAvatar && parseCardAbility(liveAvatar.card).hasJuti) {
      const jutiRes = executeCardAbility(finalState, postCommitJutiTarget.playerId, liveAvatar, 'SUMMON_JUTI');
      finalState = recomputeContinuousEffects(jutiRes.state);
    }
  }
  return { ok: true, state: finalState };
}
