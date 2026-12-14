import type { GameEvent } from './gameEvents';
import { changeAvatarControl, getOriginalOwnerId, getRemainingAvatarSlots, moveCardBetweenZones, normalizeCardNameText, validateAvatarSummonRules, validateAvatarZone } from './gameRules';
import { recomputeContinuousEffects } from './continuousEffects';
import { runGameTransaction } from './gameTransaction';
import { calculateEffectiveSymbol, calculateNetPower, cardMatchesName } from './layers';
import { checkModificationEquip } from './equipLegality';
import { isCardImmuneToSourceSymbol, preventTargeting } from './prevention';
import {
  advanceBt07027Resolution,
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

      if (pending.kind === 'BT10_031_CHOICE') {
        const player = next.players[pending.playerId];
        if (!player) return null;

        if (chosenOption.index === 1) {
          const scoutCards = player.deck.slice(0, 5);
          if (scoutCards.length === 0) {
            events.push({
              type: 'EFFECT_RESOLVED',
              actorId: pending.actorId,
              effectKind: 'bt10_031_modal',
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt10-031:empty-deck`
            });
            return recomputeContinuousEffects(next);
          }
          const candidateInstanceIds = scoutCards.map(c => c.instanceId);
          const selectableInstanceIds = scoutCards
            .filter(
              c =>
                cardMatchesName(c, 'คุณเก่ง', false) ||
                cardMatchesName(c, 'ทนาย', false) ||
                cardMatchesName(c, 'พี่หน่วง', false)
            )
            .map(c => c.instanceId);
          events.push({
            type: 'DECK_SCOUTED',
            deckOwnerId: pending.playerId,
            viewerId: pending.actorId,
            cardInstanceIds: candidateInstanceIds,
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt10-031-scout`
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
              maxSelect: selectableInstanceIds.length > 0 ? 1 : 0,
              destination: 'hand',
              unselectedDeckPosition: 'bottom',
              bottomOrderAllowed: true,
              scoutSourceName: 'พี่หน่วงเพชรฆาตโซเชียล (เลือก "คุณเก่ง", "ทนาย" หรือ "พี่หน่วง" 1 ใบขึ้นมือ)',
              expectedRevision: nextRevision
            }
          };
        }

        if (chosenOption.index === 2) {
          const eliminated = new Set(next.eliminatedPlayerIds ?? []);
          const oppHellAvatars = next.playerOrder
            .filter(pid => pid !== pending.playerId && !eliminated.has(pid))
            .flatMap(pid =>
              (next.players[pid]?.hell ?? [])
                .filter(c => c.card.type === 'Avatar')
                .map(card => ({ ownerName: next.players[pid].name, card }))
            );
          if (oppHellAvatars.length === 0) return null;

          if (oppHellAvatars.length === 1) {
            const target = oppHellAvatars[0].card;
            const moved = moveCardBetweenZones(next, {
              instanceId: target.instanceId,
              actorId: pending.actorId,
              destination: 'magicZone',
              destinationPlayerId: pending.playerId,
              effectMove: true,
              cause: 'EFFECT',
              sourceCardName: 'พี่หน่วงเพชรฆาตโซเชียล'
            });
            if (!moved.ok) return null;
            events.push({
              type: 'EFFECT_RESOLVED',
              actorId: pending.actorId,
              effectKind: 'bt10_031_modal',
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt10-031:opt2:${target.instanceId}`
            });
            return recomputeContinuousEffects({
              ...moved.state,
              eventLog: [
                ...moved.state.eventLog,
                {
                  timestamp: Date.now(),
                  type: 'EFFECT_RESOLVED',
                  description: `พี่หน่วงเพชรฆาตโซเชียล (ข้อ 2): นำ "${target.card.name}" จากนรกฝ่ายตรงข้ามมาไว้บน Magic Zone ฝ่ายเรา`,
                  actorId: pending.actorId
                }
              ]
            });
          }

          const optionCardIds: Record<number, string> = {};
          const options = oppHellAvatars.map((entry, idx) => {
            const index = idx + 1;
            optionCardIds[index] = entry.card.instanceId;
            return {
              index,
              label: `นำ "${entry.card.card.name}" (นรก ${entry.ownerName}) มาไว้บน Magic Zone ฝ่ายเรา`,
              legal: true
            };
          });
          return {
            ...next,
            pendingModalChoice: {
              kind: 'BT10_031_HELL_TO_MAGIC',
              playerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: 'พี่หน่วงเพชรฆาตโซเชียล',
              promptLabel: 'พี่หน่วงเพชรฆาตโซเชียล (ข้อ 2): เลือก Avatar ในนรกฝ่ายตรงข้าม 1 ใบ มาไว้บน Magic Zone ฝ่ายเรา',
              options,
              optionCardIds,
              expectedRevision: nextRevision
            }
          };
        }

        return null;
      }

      if (pending.kind === 'BT10_031_HELL_TO_MAGIC') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenCardId) return null;
        const eliminated = new Set(next.eliminatedPlayerIds ?? []);
        const target = next.playerOrder
          .filter(pid => pid !== pending.playerId && !eliminated.has(pid))
          .flatMap(pid => next.players[pid]?.hell ?? [])
          .find(c => c.instanceId === chosenCardId && c.card.type === 'Avatar');
        if (!target) return null;

        const moved = moveCardBetweenZones(next, {
          instanceId: target.instanceId,
          actorId: pending.actorId,
          destination: 'magicZone',
          destinationPlayerId: pending.playerId,
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: 'พี่หน่วงเพชรฆาตโซเชียล'
        });
        if (!moved.ok) return null;
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'bt10_031_modal',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt10-031:opt2:${target.instanceId}`
        });
        return recomputeContinuousEffects({
          ...moved.state,
          eventLog: [
            ...moved.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พี่หน่วงเพชรฆาตโซเชียล (ข้อ 2): นำ "${target.card.name}" จากนรกฝ่ายตรงข้ามมาไว้บน Magic Zone ฝ่ายเรา`,
              actorId: pending.actorId
            }
          ]
        });
      }

      if (pending.kind === 'BT07_027_DISCARD_TO_5') {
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
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: 'พี่วัฒน์ BGN'
        });
        if (!discarded.ok) return null;

        const withLog: GameState = {
          ...discarded.state,
          eventLog: [
            ...discarded.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พี่วัฒน์ BGN: ${player.name} ทิ้ง "${handCard.nameOverride ?? handCard.card.name}" ลงนรก`,
              actorId: pending.actorId
            }
          ]
        };
        return recomputeContinuousEffects(
          advanceBt07027Resolution(
            withLog,
            pending.deckTargetId ?? pending.actorId,
            pending.sourceCardInstanceId,
            { preserveRevision: true, eventsOut: events }
          )
        );
      }

      if (pending.kind === 'BT07_027_REWARD_CHOICE') {
        const winner = next.players[pending.playerId];
        if (!winner) return null;

        if (chosenOption.index === 1) {
          const takeCount = Math.min(2, winner.deck.length);
          const takenNames: string[] = [];
          for (let i = 0; i < takeCount; i += 1) {
            const deckNow = next.players[pending.playerId]?.deck ?? [];
            const bottomCard = deckNow[deckNow.length - 1];
            if (!bottomCard) break;
            const moved = moveCardBetweenZones(next, {
              instanceId: bottomCard.instanceId,
              actorId: pending.actorId,
              destination: 'hand',
              destinationPlayerId: pending.playerId,
              effectMove: true,
              cause: 'EFFECT',
              sourceCardName: 'พี่วัฒน์ BGN'
            });
            if (!moved.ok) return null;
            next = moved.state;
            takenNames.push(bottomCard.nameOverride ?? bottomCard.card.name);
          }
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'bt07_027_bgn_juti',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt07-027:opt1`
          });
          return recomputeContinuousEffects({
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `พี่วัฒน์ BGN (ข้อ 1): ${winner.name} นำการ์ด ${takenNames.length} ใบจากใต้ Deck ขึ้นมือ`,
                actorId: pending.actorId
              }
            ]
          });
        }

        if (chosenOption.index === 2) {
          if (winner.avatarZone.length === 0) return null;
          const modSourceId = `bt07-027-opt2:${next.turnNumber}:${(state.gameEvents?.length ?? 0) + events.length}`;
          next = {
            ...next,
            players: {
              ...next.players,
              [pending.playerId]: {
                ...winner,
                avatarZone: winner.avatarZone.map(av => ({
                  ...av,
                  layerModifiers: [
                    ...av.layerModifiers,
                    {
                      layer: 1 as const,
                      powerMod: 2,
                      sourceCardId: modSourceId
                    }
                  ]
                }))
              }
            },
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `พี่วัฒน์ BGN (ข้อ 2): Avatar บน Avatar Zone ของ ${winner.name} ทุกใบ ณ ขณะนั้น (${winner.avatarZone.length} ใบ) POWER +2`,
                actorId: pending.actorId
              }
            ]
          };
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'bt07_027_bgn_juti',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt07-027:opt2`
          });
          return recomputeContinuousEffects(next);
        }

        if (chosenOption.index === 3) {
          const eliminated = new Set(next.eliminatedPlayerIds ?? []);
          const stealable = next.playerOrder
            .filter(pid => pid !== pending.playerId && !eliminated.has(pid))
            .flatMap(pid => {
              const opp = next.players[pid];
              return (opp?.avatarZone ?? [])
                .filter(av =>
                  !av.controlChangeImmune &&
                  !av.duoWithInstanceId &&
                  !opp.avatarZone.some(other => other.duoWithInstanceId === av.instanceId) &&
                  validateAvatarZone({ avatarZone: [...winner.avatarZone, av] }) === null &&
                  !preventTargeting(next, pending.playerId, av.instanceId, 'Avatar').prevented
                )
                .map(av => ({ previousControllerId: pid, ownerName: opp.name, avatar: av }));
            });
          if (stealable.length === 0 || getRemainingAvatarSlots(winner) <= 0) return null;

          if (stealable.length === 1) {
            const entry = stealable[0];
            const stolen = changeAvatarControl(next, pending.actorId, entry.avatar.instanceId, pending.playerId);
            if (!stolen.ok) return null;
            const ownerId = getOriginalOwnerId(entry.avatar);
            next = {
              ...stolen.state,
              temporaryControlChanges: [
                ...(stolen.state.temporaryControlChanges ?? []),
                {
                  instanceId: entry.avatar.instanceId,
                  previousControllerId: entry.previousControllerId,
                  temporaryControllerId: pending.playerId,
                  turnNumber: next.turnNumber,
                  expiresAtOwnerNextDrawPhaseEnd: true,
                  ownerId
                }
              ],
              eventLog: [
                ...stolen.state.eventLog,
                {
                  timestamp: Date.now(),
                  type: 'EFFECT_RESOLVED',
                  description: `พี่วัฒน์ BGN (ข้อ 3): ${winner.name} ควบคุม "${entry.avatar.card.name}" จนจบ Draw Phase ถัดไปของเจ้าของ`,
                  actorId: pending.actorId
                }
              ]
            };
            events.push({
              type: 'EFFECT_RESOLVED',
              actorId: pending.actorId,
              effectKind: 'bt07_027_bgn_juti',
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt07-027:opt3:${entry.avatar.instanceId}`
            });
            return recomputeContinuousEffects(next);
          }

          const optionCardIds: Record<number, string> = {};
          const options = stealable.map((entry, idx) => {
            const index = idx + 1;
            optionCardIds[index] = entry.avatar.instanceId;
            return {
              index,
              label: `ควบคุม "${entry.avatar.nameOverride ?? entry.avatar.card.name}" (POWER ${calculateNetPower(entry.avatar)} ของ ${entry.ownerName})`,
              legal: true
            };
          });
          return {
            ...next,
            pendingModalChoice: {
              kind: 'BT07_027_STEAL_TARGET',
              playerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: 'พี่วัฒน์ BGN',
              promptLabel: 'พี่วัฒน์ BGN (ข้อ 3): เลือก Avatar ฝ่ายตรงข้าม 1 ใบ เพื่อควบคุมจนจบ Draw Phase ถัดไปของเจ้าของ',
              options,
              optionCardIds,
              expectedRevision: nextRevision
            }
          };
        }

        return null;
      }

      if (pending.kind === 'BT07_027_STEAL_TARGET') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        const winner = next.players[pending.playerId];
        if (!chosenCardId || !winner) return null;
        const eliminated = new Set(next.eliminatedPlayerIds ?? []);
        let previousControllerId: string | undefined;
        let target: CardInstance | undefined;
        for (const pid of next.playerOrder) {
          if (pid === pending.playerId || eliminated.has(pid)) continue;
          const found = next.players[pid]?.avatarZone.find(av => av.instanceId === chosenCardId);
          if (found) {
            previousControllerId = pid;
            target = found;
            break;
          }
        }
        if (!target || !previousControllerId) return null;
        const stolen = changeAvatarControl(next, pending.actorId, target.instanceId, pending.playerId);
        if (!stolen.ok) return null;
        const ownerId = getOriginalOwnerId(target);
        next = {
          ...stolen.state,
          temporaryControlChanges: [
            ...(stolen.state.temporaryControlChanges ?? []),
            {
              instanceId: target.instanceId,
              previousControllerId,
              temporaryControllerId: pending.playerId,
              turnNumber: next.turnNumber,
              expiresAtOwnerNextDrawPhaseEnd: true,
              ownerId
            }
          ],
          eventLog: [
            ...stolen.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พี่วัฒน์ BGN (ข้อ 3): ${winner.name} ควบคุม "${target.card.name}" จนจบ Draw Phase ถัดไปของเจ้าของ`,
              actorId: pending.actorId
            }
          ]
        };
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'bt07_027_bgn_juti',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt07-027:opt3:${target.instanceId}`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'BT02_043_RPS_CASTER') {
        const indexToRps = (idx: number): 'ROCK' | 'SCISSORS' | 'PAPER' | null =>
          idx === 1 ? 'ROCK' : idx === 2 ? 'SCISSORS' : idx === 3 ? 'PAPER' : null;
        const casterRps = indexToRps(chosenOption.index);
        if (!casterRps) return null;
        const casterId = pending.rpsCasterId ?? pending.actorId;
        const opponentId = pending.rpsOpponentId;
        if (!opponentId || !next.players[opponentId]) return null;
        const round = pending.rpsRound ?? 1;
        return {
          ...next,
          pendingModalChoice: {
            kind: 'BT02_043_RPS_OPPONENT',
            playerId: opponentId,
            actorId: opponentId,
            authorizedViewerId: opponentId,
            sourceCardInstanceId: pending.sourceCardInstanceId,
            sourceCardName: pending.sourceCardName ?? 'ฉุบสั่งตาย',
            cleanupMagicToHell: pending.cleanupMagicToHell,
            rpsCasterId: casterId,
            rpsOpponentId: opponentId,
            rpsCasterChoice: casterRps,
            rpsRound: round,
            promptLabel: `ฉุบสั่งตาย (รอบที่ ${round}): ${next.players[opponentId].name} เลือกเป่ายิ้งฉุบ`,
            options: [
              { index: 1, label: '✊ ค้อน (Rock)', legal: true },
              { index: 2, label: '✌️ กรรไกร (Scissors)', legal: true },
              { index: 3, label: '🖐️ กระดาษ (Paper)', legal: true }
            ],
            expectedRevision: nextRevision
          }
        };
      }

      if (pending.kind === 'BT02_043_RPS_OPPONENT') {
        const indexToRps = (idx: number): 'ROCK' | 'SCISSORS' | 'PAPER' | null =>
          idx === 1 ? 'ROCK' : idx === 2 ? 'SCISSORS' : idx === 3 ? 'PAPER' : null;
        const oppChoice = indexToRps(chosenOption.index);
        const casterId = pending.rpsCasterId;
        const opponentId = pending.rpsOpponentId ?? pending.playerId;
        const casterChoice = pending.rpsCasterChoice;
        if (!oppChoice || !casterId || !casterChoice || !next.players[casterId] || !next.players[opponentId]) return null;

        const rpsName = (pick: 'ROCK' | 'SCISSORS' | 'PAPER') =>
          pick === 'ROCK' ? 'ค้อน' : pick === 'SCISSORS' ? 'กรรไกร' : 'กระดาษ';
        const round = pending.rpsRound ?? 1;

        if (casterChoice === oppChoice) {
          const nextRound = round + 1;
          return {
            ...next,
            pendingModalChoice: {
              kind: 'BT02_043_RPS_CASTER',
              playerId: casterId,
              actorId: casterId,
              authorizedViewerId: casterId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: pending.sourceCardName ?? 'ฉุบสั่งตาย',
              cleanupMagicToHell: pending.cleanupMagicToHell,
              rpsCasterId: casterId,
              rpsOpponentId: opponentId,
              rpsRound: nextRound,
              promptLabel: `ฉุบสั่งตาย (รอบที่ ${nextRound} — รอบก่อนเสมอออก ${rpsName(casterChoice)}): เลือกเป่ายิ้งฉุบอีกครั้ง`,
              options: [
                { index: 1, label: '✊ ค้อน (Rock)', legal: true },
                { index: 2, label: '✌️ กรรไกร (Scissors)', legal: true },
                { index: 3, label: '🖐️ กระดาษ (Paper)', legal: true }
              ],
              expectedRevision: nextRevision
            },
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `ฉุบสั่งตาย (รอบที่ ${round}): เสมอ (${rpsName(casterChoice)} ชน ${rpsName(oppChoice)}) — เป่ายิ้งฉุบใหม่รอบที่ ${nextRound}`,
                actorId: casterId
              }
            ]
          };
        }

        const casterWins =
          (casterChoice === 'ROCK' && oppChoice === 'SCISSORS') ||
          (casterChoice === 'SCISSORS' && oppChoice === 'PAPER') ||
          (casterChoice === 'PAPER' && oppChoice === 'ROCK');
        const winnerId = casterWins ? casterId : opponentId;
        const winnerName = next.players[winnerId].name;

        const eliminated = new Set(next.eliminatedPlayerIds ?? []);
        const fieldAvatars = next.playerOrder
          .filter(pid => !eliminated.has(pid))
          .flatMap(pid =>
            (next.players[pid]?.avatarZone ?? [])
              .filter(av => !preventTargeting(next, winnerId, av.instanceId, 'Magic').prevented)
              .map(av => ({ controllerId: pid, controllerName: next.players[pid].name, avatar: av }))
          );

        if (fieldAvatars.length === 0) {
          if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
            next = cleanupResolvingMagicToHell(next, casterId, pending.sourceCardInstanceId);
          }
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: winnerId,
            effectKind: 'bt02_043_rps_destroy',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt02-043:no-targets`
          });
          return recomputeContinuousEffects({
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `ฉุบสั่งตาย: ${winnerName} ชนะเป่ายิ้งฉุบ (${rpsName(casterChoice)} vs ${rpsName(oppChoice)}) แต่ไม่มี Avatar บนสนามให้ทำลาย`,
                actorId: winnerId
              }
            ]
          });
        }

        const optionCardIds: Record<number, string> = {};
        const options = fieldAvatars.map((entry, idx) => {
          const index = idx + 1;
          optionCardIds[index] = entry.avatar.instanceId;
          return {
            index,
            label: `ทำลาย "${entry.avatar.nameOverride ?? entry.avatar.card.name}" (POWER ${calculateNetPower(entry.avatar)} ของ ${entry.controllerName})`,
            legal: true
          };
        });

        return {
          ...next,
          pendingModalChoice: {
            kind: 'BT02_043_DESTROY_TARGET',
            playerId: winnerId,
            actorId: winnerId,
            authorizedViewerId: winnerId,
            sourceCardInstanceId: pending.sourceCardInstanceId,
            sourceCardName: pending.sourceCardName ?? 'ฉุบสั่งตาย',
            cleanupMagicToHell: pending.cleanupMagicToHell,
            rpsCasterId: casterId,
            rpsOpponentId: opponentId,
            promptLabel: `ฉุบสั่งตาย: ${winnerName} ชนะเป่ายิ้งฉุบ! เลือกทำลาย Avatar บนสนาม 1 ใบ`,
            options,
            optionCardIds,
            expectedRevision: nextRevision
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `ฉุบสั่งตาย: ${next.players[casterId].name} ออก ${rpsName(casterChoice)} vs ${next.players[opponentId].name} ออก ${rpsName(oppChoice)} — ${winnerName} ชนะเป่ายิ้งฉุบ!`,
              actorId: winnerId
            }
          ]
        };
      }

      if (pending.kind === 'BT02_043_DESTROY_TARGET') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenCardId) return null;
        const eliminated = new Set(next.eliminatedPlayerIds ?? []);
        let targetAvatar: CardInstance | undefined;
        for (const pid of next.playerOrder) {
          if (eliminated.has(pid)) continue;
          const found = next.players[pid]?.avatarZone.find(av => av.instanceId === chosenCardId);
          if (found) {
            targetAvatar = found;
            break;
          }
        }
        if (!targetAvatar) return null;

        const destroyed = moveCardBetweenZones(next, {
          instanceId: targetAvatar.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(targetAvatar),
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: pending.sourceCardName ?? 'ฉุบสั่งตาย',
          preventionContext: { sourceCardType: 'Magic' }
        });
        if (!destroyed.ok) return null;
        next = destroyed.state;

        const casterId = pending.rpsCasterId ?? pending.actorId;
        if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
          next = cleanupResolvingMagicToHell(next, casterId, pending.sourceCardInstanceId);
        }

        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'bt02_043_rps_destroy',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt02-043:destroy:${targetAvatar.instanceId}`
        });
        return recomputeContinuousEffects({
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'CARD_DESTROYED',
              description: `ฉุบสั่งตาย: ${next.players[pending.actorId]?.name ?? pending.actorId} เลือกทำลาย "${targetAvatar.nameOverride ?? targetAvatar.card.name}"`,
              actorId: pending.actorId
            }
          ]
        });
      }

      if (pending.kind === 'BT11_068_TRANSFER_TARGET') {
        const holder = next.players[pending.playerId];
        const chosenAvatarId = pending.optionCardIds?.[chosenOption.index];
        if (!holder || !chosenAvatarId || !pending.sourceCardInstanceId) return null;
        const oneForAll = holder.magicZone.find(c => c.instanceId === pending.sourceCardInstanceId);
        if (!oneForAll) return null;

        const eliminated = new Set(next.eliminatedPlayerIds ?? []);
        let targetOwnerId: string | undefined;
        let targetAvatar: CardInstance | undefined;
        for (const pid of next.playerOrder) {
          if (eliminated.has(pid)) continue;
          const found = next.players[pid]?.avatarZone.find(av => av.instanceId === chosenAvatarId);
          if (found) {
            targetOwnerId = pid;
            targetAvatar = found;
            break;
          }
        }
        if (!targetOwnerId || !targetAvatar) return null;

        const nextTransferCount = (oneForAll.oneForAllTransfers ?? 0) + 1;
        const updatedMod: CardInstance = {
          ...oneForAll,
          isFaceUp: true,
          isRested: false,
          controllerId: targetOwnerId,
          oneForAllTransfers: nextTransferCount
        };

        const playersAfterRemove = {
          ...next.players,
          [pending.playerId]: {
            ...holder,
            magicZone: holder.magicZone.filter(c => c.instanceId !== oneForAll.instanceId)
          }
        };
        const targetOwnerAfter = playersAfterRemove[targetOwnerId];
        playersAfterRemove[targetOwnerId] = {
          ...targetOwnerAfter,
          avatarZone: targetOwnerAfter.avatarZone.map(av =>
            av.instanceId === targetAvatar!.instanceId
              ? { ...av, attachedInstances: [...av.attachedInstances, updatedMod] }
              : av
          )
        };

        next = {
          ...next,
          players: playersAfterRemove,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `หนึ่งเดียวเพื่อทุกอย่าง: ย้ายไปสวมใส่ให้ "${targetAvatar.nameOverride ?? targetAvatar.card.name}" (โบนัสสะสม POWER +${1 + nextTransferCount})`,
              actorId: pending.actorId
            }
          ]
        };
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'bt11_068_transfer',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt11-068-transfer:${targetAvatar.instanceId}`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'CC03_001_SUMMON_NARAI') {
        const player = next.players[pending.playerId];
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        if (!player || !chosenId || getRemainingAvatarSlots(player) <= 0) return null;
        const fromHand = player.hand.find(c => c.instanceId === chosenId);
        const fromDeck = !fromHand ? player.deck.find(c => c.instanceId === chosenId) : undefined;
        const target = fromHand ?? fromDeck;
        if (!target) return null;
        const fromZone: 'hand' | 'deck' = fromHand ? 'hand' : 'deck';

        const moved = moveCardBetweenZones(next, {
          instanceId: target.instanceId,
          actorId: pending.actorId,
          destination: 'avatarZone',
          destinationPlayerId: pending.playerId,
          effectMove: true
        });
        if (!moved.ok) return null;
        next = moved.state;
        const pAfter = next.players[pending.playerId];
        let nextDeck = pAfter.deck;
        events.push({
          type: 'AVATAR_SUMMONED',
          instanceId: target.instanceId,
          playerId: pending.playerId,
          paidCost: false,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-001-juti-summon:${target.instanceId}`
        });
        if (fromZone === 'deck' && nextDeck.length > 0) {
          nextDeck = shuffleCardsDeterministic(
            nextDeck,
            `${next.id}:${next.turnNumber}:${nextRevision}:cc03-001-juti:${target.instanceId}`
          );
          events.push({
            type: 'DECK_SHUFFLED',
            playerId: pending.playerId,
            cardCount: nextDeck.length,
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-001-juti-shuffle:${target.instanceId}`
          });
        }
        const shieldId = `cc03-001-juti-shield:${target.instanceId}:t${next.turnNumber}`;
        next = {
          ...next,
          players: {
            ...next.players,
            [pending.playerId]: {
              ...pAfter,
              deck: nextDeck,
              avatarZone: pAfter.avatarZone.map(av =>
                av.instanceId === target.instanceId
                  ? {
                      ...av,
                      isFaceUp: true,
                      isRested: false,
                      summonedByCardName: 'พระอิศวร ผู้เมตตา',
                      preventionShields: [
                        ...(av.preventionShields ?? []).filter(s => s.id !== shieldId),
                        {
                          id: shieldId,
                          kind: 'DESTRUCTION' as const,
                          condition: { effectOnly: true },
                          expiresAt: 'END_OF_TURN' as const
                        }
                      ]
                    }
                  : av
              )
            }
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร ผู้เมตตา (จุติ): อัญเชิญ "${target.card.name}" จาก${fromZone === 'hand' ? 'มือ' : ' Deck และสับ Deck'} — ไม่ถูกทำลายจากความสามารถการ์ดจนจบเทิร์น`,
              actorId: pending.actorId
            }
          ]
        };
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_001_shiva_juti',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-001-juti:${target.instanceId}`
        });
        return recomputeContinuousEffects(next);
      }

      if (pending.kind === 'CC03_001_DESTROY_TARGET') {
        const chosenCardId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenCardId) return null;
        const sourceCard = next.players[pending.playerId]?.avatarZone.find(
          av => av.instanceId === pending.sourceCardInstanceId
        );
        const sourceSymbol = sourceCard ? (calculateEffectiveSymbol(sourceCard) ?? sourceCard.card.symbol ?? undefined) : 'เทพ';
        let targetCard: CardInstance | undefined;
        if (next.landMagicZone?.instanceId === chosenCardId) {
          targetCard = next.landMagicZone;
        } else {
          for (const pid of next.playerOrder) {
            const p = next.players[pid];
            if (!p) continue;
            const found = [...p.avatarZone, ...p.constructZone, ...p.magicZone].find(c => c.instanceId === chosenCardId);
            if (found) {
              targetCard = found;
              break;
            }
          }
        }
        if (!targetCard) return null;

        const destroyed = moveCardBetweenZones(next, {
          instanceId: targetCard.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(targetCard),
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: 'พระอิศวร ผู้เมตตา',
          preventionContext: { sourceCardType: 'Avatar', ...(sourceSymbol ? { sourceCardSymbol: sourceSymbol } : {}) }
        });
        if (!destroyed.ok) return null;
        next = recomputeContinuousEffects(destroyed.state);

        const otherOwnAvatars = (next.players[pending.playerId]?.avatarZone ?? []).filter(
          av =>
            av.instanceId !== pending.sourceCardInstanceId &&
            !preventTargeting(next, pending.playerId, av.instanceId, 'Avatar', sourceSymbol).prevented
        );
        if (otherOwnAvatars.length === 0) {
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'cc03_001_shiva_destroy_and_buff',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-001-act:${targetCard.instanceId}`
          });
          return {
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `พระอิศวร ผู้เมตตา: ทำลาย "${targetCard.nameOverride ?? targetCard.card.name}"`,
                actorId: pending.actorId
              }
            ]
          };
        }

        const optionCardIds: Record<number, string> = {};
        const options = otherOwnAvatars.map((av, idx) => {
          const index = idx + 1;
          optionCardIds[index] = av.instanceId;
          return {
            index,
            label: `เพิ่ม POWER +2 ให้ "${av.nameOverride ?? av.card.name}" (POWER ${calculateNetPower(av)}) จนจบเทิร์น`,
            legal: true
          };
        });
        options.push({ index: otherOwnAvatars.length + 1, label: 'ไม่เลือก (ข้าม)', legal: true });
        return {
          ...next,
          pendingModalChoice: {
            kind: 'CC03_001_BUFF_ALLY',
            playerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            sourceCardInstanceId: pending.sourceCardInstanceId,
            sourceCardName: 'พระอิศวร ผู้เมตตา',
            promptLabel: 'พระอิศวร ผู้เมตตา: สามารถเลือก Avatar ใบอื่นบน Avatar Zone เรา 1 ใบ (POWER +2 จนจบเทิร์น)',
            options,
            optionCardIds,
            expectedRevision: nextRevision
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร ผู้เมตตา: ทำลาย "${targetCard.nameOverride ?? targetCard.card.name}" — เลือก Avatar ใบอื่นฝ่ายเราเพิ่ม POWER +2`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'CC03_001_BUFF_ALLY') {
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenId) {
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'cc03_001_shiva_destroy_and_buff',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-001-buff-skip`
          });
          return {
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: 'พระอิศวร ผู้เมตตา: ไม่เลือกเพิ่ม POWER ให้ Avatar อื่น',
                actorId: pending.actorId
              }
            ]
          };
        }
        const player = next.players[pending.playerId];
        const targetAv = player?.avatarZone.find(
          av => av.instanceId === chosenId && av.instanceId !== pending.sourceCardInstanceId
        );
        if (!player || !targetAv) return null;
        next = recomputeContinuousEffects({
          ...next,
          players: {
            ...next.players,
            [pending.playerId]: {
              ...player,
              avatarZone: player.avatarZone.map(av =>
                av.instanceId === targetAv.instanceId
                  ? {
                      ...av,
                      layerModifiers: [
                        ...av.layerModifiers,
                        {
                          layer: 2 as const,
                          powerMod: 2,
                          sourceCardId: `cc03-001-buff:${pending.sourceCardInstanceId ?? 'cc03-001'}:t${next.turnNumber}`,
                          expiresAt: 'END_OF_TURN' as const
                        }
                      ]
                    }
                  : av
              )
            }
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร ผู้เมตตา: เพิ่ม POWER +2 ให้ "${targetAv.nameOverride ?? targetAv.card.name}" จนจบเทิร์น`,
              actorId: pending.actorId
            }
          ]
        });
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_001_shiva_destroy_and_buff',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-001-buff:${targetAv.instanceId}`
        });
        return next;
      }

      if (pending.kind === 'CC03_003_HELL_RECOVER') {
        const player = next.players[pending.playerId];
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        const chosen = chosenId ? player?.hell.find(c => c.instanceId === chosenId) : undefined;
        if (!player || !chosen) return null;
        const moved = moveCardBetweenZones(next, {
          instanceId: chosen.instanceId,
          actorId: pending.actorId,
          destination: 'hand',
          destinationPlayerId: pending.playerId,
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!moved.ok) return null;
        next = moved.state;

        if (chosen.card.isOnlyOne && next.players[pending.playerId].hand.length > 0) {
          const handAfter = next.players[pending.playerId].hand;
          const optionCardIds: Record<number, string> = {};
          const options = handAfter.map((c, idx) => {
            const index = idx + 1;
            optionCardIds[index] = c.instanceId;
            return {
              index,
              label: `ทิ้ง "${c.card.name}" (Cost ${c.card.cost} / GEM ${c.card.gem})`,
              legal: true
            };
          });
          return {
            ...next,
            pendingModalChoice: {
              kind: 'CC03_003_ONLY_DISCARD',
              playerId: pending.playerId,
              actorId: pending.actorId,
              authorizedViewerId: pending.authorizedViewerId,
              sourceCardInstanceId: pending.sourceCardInstanceId,
              sourceCardName: 'พระอินทร์ ผู้ช่วยเหลือ',
              promptLabel: `พระอินทร์ ผู้ช่วยเหลือ: การ์ดที่นำขึ้นมือ ("${chosen.card.name}") เป็น {only} — เลือกทิ้งการ์ดบนมือ 1 ใบ`,
              options,
              optionCardIds,
              expectedRevision: nextRevision
            },
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `พระอินทร์ ผู้ช่วยเหลือ (ในนรก): นำ "${chosen.card.name}" ({only}) ขึ้นมือ — รอเลือกทิ้งการ์ดบนมือ 1 ใบ`,
                actorId: pending.actorId
              }
            ]
          };
        }

        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_003_indra_hell_end',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-003-hell:${chosen.instanceId}`
        });
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอินทร์ ผู้ช่วยเหลือ (ในนรก): นำ "${chosen.card.name}" จากนรกขึ้นมือ`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'CC03_003_ONLY_DISCARD') {
        const player = next.players[pending.playerId];
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        const discardCard = chosenId ? player?.hand.find(c => c.instanceId === chosenId) : undefined;
        if (!player || !discardCard) return null;
        const discarded = moveCardBetweenZones(next, {
          instanceId: discardCard.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(discardCard),
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!discarded.ok) return null;
        next = discarded.state;
        events.push(
          {
            type: 'CARD_DISCARDED',
            instanceId: discardCard.instanceId,
            playerId: pending.playerId,
            actorId: pending.actorId,
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-003-only-discard:${discardCard.instanceId}`
          },
          {
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'cc03_003_indra_hell_end',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length + 1}:cc03-003-only-done`
          }
        );
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอินทร์ ผู้ช่วยเหลือ (ในนรก): ทิ้ง "${discardCard.card.name}" 1 ใบ (เงื่อนไข {only})`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'BT09_001_PICK_HELL_SHIVA') {
        const player = next.players[pending.playerId];
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        const chosenShiva = chosenId ? player?.hell.find(c => c.instanceId === chosenId) : undefined;
        const sourceId = pending.sourceCardInstanceId;
        if (!player || !chosenShiva || !sourceId) return null;
        const halfBase = Math.floor((chosenShiva.card.power ?? 0) / 2);
        next = recomputeContinuousEffects({
          ...next,
          players: {
            ...next.players,
            [pending.playerId]: {
              ...player,
              avatarZone: player.avatarZone.map(av =>
                av.instanceId === sourceId
                  ? {
                      ...av,
                      layerModifiers: [
                        ...av.layerModifiers.filter(m => !m.sourceCardId.startsWith('bt09-001-base-power:')),
                        {
                          layer: 1 as const,
                          powerMod: 0,
                          basePowerSet: halfBase,
                          sourceCardId: `bt09-001-base-power:${sourceId}`
                        }
                      ]
                    }
                  : av
              )
            }
          }
        });
        const liveWheelchair = next.players[pending.playerId]?.avatarZone.find(av => av.instanceId === sourceId);
        const currentPower = liveWheelchair ? calculateNetPower(liveWheelchair) : halfBase;
        const sourceSymbol = liveWheelchair ? (calculateEffectiveSymbol(liveWheelchair) ?? liveWheelchair.card.symbol ?? undefined) : undefined;
        const eliminated = new Set(next.eliminatedPlayerIds ?? []);
        const oppAvatars: Array<{ controllerId: string; avatar: CardInstance }> = [];
        for (const pid of next.playerOrder) {
          if (pid === pending.playerId || eliminated.has(pid)) continue;
          for (const av of next.players[pid]?.avatarZone ?? []) {
            if (!preventTargeting(next, pending.playerId, av.instanceId, 'Avatar', sourceSymbol).prevented) {
              oppAvatars.push({ controllerId: pid, avatar: av });
            }
          }
        }
        if (oppAvatars.length === 0) {
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'bt09_001_shiva_wheelchair_summon',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt09-001-done`
          });
          return {
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `พระอิศวร วีลแชร์: ตั้ง POWER ตั้งต้นเป็น ${halfBase} (จาก "${chosenShiva.card.name}") — ไม่มี Avatar ฝ่ายตรงข้ามให้ลด POWER`,
                actorId: pending.actorId
              }
            ]
          };
        }
        if (oppAvatars.length === 1) {
          const only = oppAvatars[0];
          const oppPlayer = next.players[only.controllerId];
          next = recomputeContinuousEffects({
            ...next,
            players: {
              ...next.players,
              [only.controllerId]: {
                ...oppPlayer,
                avatarZone: oppPlayer.avatarZone.map(av =>
                  av.instanceId === only.avatar.instanceId
                    ? {
                        ...av,
                        layerModifiers: [
                          ...av.layerModifiers,
                          {
                            layer: 2 as const,
                            powerMod: -currentPower,
                            sourceCardId: `bt09-001-debuff:${sourceId}`
                          }
                        ]
                      }
                    : av
                )
              }
            },
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `พระอิศวร วีลแชร์: ตั้ง POWER ตั้งต้นเป็น ${halfBase} (จาก "${chosenShiva.card.name}") และลด POWER "${only.avatar.nameOverride ?? only.avatar.card.name}" -${currentPower}`,
                actorId: pending.actorId
              }
            ]
          });
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'bt09_001_shiva_wheelchair_summon',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt09-001-debuff:${only.avatar.instanceId}`
          });
          return next;
        }
        const optionCardIds: Record<number, string> = {};
        const options = oppAvatars.map((entry, idx) => {
          const index = idx + 1;
          optionCardIds[index] = entry.avatar.instanceId;
          return {
            index,
            label: `ลด POWER "${entry.avatar.nameOverride ?? entry.avatar.card.name}" (POWER ${calculateNetPower(entry.avatar)}) -${currentPower}`,
            legal: true
          };
        });
        return {
          ...next,
          pendingModalChoice: {
            kind: 'BT09_001_DEBUFF_TARGET',
            playerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            sourceCardInstanceId: sourceId,
            sourceCardName: 'พระอิศวร วีลแชร์',
            promptLabel: `พระอิศวร วีลแชร์ (POWER ${currentPower}): เลือก Avatar ฝ่ายตรงข้าม 1 ใบ ลด POWER -${currentPower}`,
            options,
            optionCardIds,
            expectedRevision: nextRevision
          }
        };
      }

      if (pending.kind === 'BT09_001_DEBUFF_TARGET') {
        const chosenOppId = pending.optionCardIds?.[chosenOption.index];
        const sourceId = pending.sourceCardInstanceId;
        if (!chosenOppId || !sourceId) return null;
        const liveWheelchair = next.players[pending.playerId]?.avatarZone.find(av => av.instanceId === sourceId);
        const currentPower = liveWheelchair ? calculateNetPower(liveWheelchair) : 0;
        let targetControllerId: string | undefined;
        let targetAvatar: CardInstance | undefined;
        for (const pid of next.playerOrder) {
          if (pid === pending.playerId) continue;
          const found = next.players[pid]?.avatarZone.find(av => av.instanceId === chosenOppId);
          if (found) {
            targetControllerId = pid;
            targetAvatar = found;
            break;
          }
        }
        if (!targetControllerId || !targetAvatar) return null;
        const oppPlayer = next.players[targetControllerId];
        next = recomputeContinuousEffects({
          ...next,
          players: {
            ...next.players,
            [targetControllerId]: {
              ...oppPlayer,
              avatarZone: oppPlayer.avatarZone.map(av =>
                av.instanceId === targetAvatar!.instanceId
                  ? {
                      ...av,
                      layerModifiers: [
                        ...av.layerModifiers,
                        {
                          layer: 2 as const,
                          powerMod: -currentPower,
                          sourceCardId: `bt09-001-debuff:${sourceId}`
                        }
                      ]
                    }
                  : av
              )
            }
          },
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พระอิศวร วีลแชร์: ลด POWER "${targetAvatar.nameOverride ?? targetAvatar.card.name}" -${currentPower}`,
              actorId: pending.actorId
            }
          ]
        });
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'bt09_001_shiva_wheelchair_summon',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt09-001-debuff:${targetAvatar.instanceId}`
        });
        return next;
      }

      if (pending.kind === 'CC03_042_SELECT_AVATAR_1') {
        const player = next.players[pending.playerId];
        const firstId = pending.optionCardIds?.[chosenOption.index];
        const firstCard = firstId ? player?.hand.find(c => c.instanceId === firstId && c.card.type === 'Avatar') : undefined;
        if (!player || !firstCard) return null;
        const remainingAvatars = player.hand.filter(c => c.card.type === 'Avatar' && c.instanceId !== firstCard.instanceId);
        if (remainingAvatars.length === 0) return null;
        const optionCardIds: Record<number, string> = {};
        const options = remainingAvatars.map((c, idx) => {
          const index = idx + 1;
          optionCardIds[index] = c.instanceId;
          return {
            index,
            label: `แสดง Avatar "${c.card.name}" (Cost ${c.card.cost} / POWER ${c.card.power})`,
            legal: true
          };
        });
        return {
          ...next,
          pendingModalChoice: {
            kind: 'CC03_042_SELECT_AVATAR_2',
            playerId: pending.playerId,
            actorId: pending.actorId,
            authorizedViewerId: pending.authorizedViewerId,
            sourceCardInstanceId: pending.sourceCardInstanceId,
            sourceCardName: pending.sourceCardName,
            cleanupMagicToHell: pending.cleanupMagicToHell,
            deckTargetId: firstCard.instanceId,
            promptLabel: `กฎการแลกเปลี่ยนที่เท่าเทียม (2/2): เลือกแสดงการ์ด Avatar บนมือใบที่ 2 (เลือกใบที่ 1 แล้ว: "${firstCard.card.name}")`,
            options,
            optionCardIds,
            expectedRevision: nextRevision
          }
        };
      }

      if (pending.kind === 'CC03_042_SELECT_AVATAR_2') {
        const player = next.players[pending.playerId];
        const firstId = pending.deckTargetId;
        const secondId = pending.optionCardIds?.[chosenOption.index];
        if (!player || !firstId || !secondId || firstId === secondId) return null;
        const firstCard = player.hand.find(c => c.instanceId === firstId && c.card.type === 'Avatar');
        const secondCard = player.hand.find(c => c.instanceId === secondId && c.card.type === 'Avatar');
        if (!firstCard || !secondCard) return null;

        for (const av of [firstCard, secondCard]) {
          const moved = moveCardBetweenZones(next, {
            instanceId: av.instanceId,
            actorId: pending.actorId,
            destination: 'deck',
            destinationPlayerId: getOriginalOwnerId(av),
            effectMove: true,
            cause: 'EFFECT'
          });
          if (!moved.ok) return null;
          next = moved.state;
        }
        const pAfterReturn = next.players[pending.playerId];
        const shuffledDeck = shuffleCardsDeterministic(
          pAfterReturn.deck,
          `${next.id}:${next.turnNumber}:${nextRevision}:cc03-042:${firstCard.instanceId}:${secondCard.instanceId}`
        );
        next = {
          ...next,
          players: {
            ...next.players,
            [pending.playerId]: {
              ...pAfterReturn,
              deck: shuffledDeck
            }
          }
        };
        events.push({
          type: 'DECK_SHUFFLED',
          playerId: pending.playerId,
          cardCount: shuffledDeck.length,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-042-shuffle`
        });

        let drawnCount = 0;
        for (let i = 0; i < 3; i += 1) {
          const topCard = next.players[pending.playerId]?.deck[0];
          if (!topCard) break;
          const drawn = moveCardBetweenZones(next, {
            instanceId: topCard.instanceId,
            actorId: pending.actorId,
            destination: 'hand',
            destinationPlayerId: pending.playerId,
            effectMove: true
          });
          if (!drawn.ok) return null;
          next = drawn.state;
          drawnCount += 1;
          events.push({
            type: 'CARD_DRAWN',
            instanceId: topCard.instanceId,
            playerId: pending.playerId,
            actorId: pending.actorId,
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-042-draw:${i}:${topCard.instanceId}`
          });
          if (next.players[pending.playerId].deck.length === 0) {
            events.push({
              type: 'PLAYER_DECKED_OUT',
              playerId: pending.playerId,
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-042-deckout`
            });
            break;
          }
        }

        if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
          next = cleanupResolvingMagicToHell(next, pending.playerId, pending.sourceCardInstanceId);
        }
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'cc03_042_equivalent_exchange',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc03-042-done`
        });
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `กฎการแลกเปลี่ยนที่เท่าเทียม: แสดง Avatar "${firstCard.card.name}" และ "${secondCard.card.name}" นำกลับเข้า Deck สับ Deck แล้วจั่ว ${drawnCount} ใบ`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'BT05_004_TRISTAN_DESTROY') {
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenId) return null;
        let targetCard: CardInstance | undefined;
        let isAttachedOrZone = false;
        if (next.landMagicZone?.instanceId === chosenId && next.landMagicZone.controllerId !== pending.playerId) {
          targetCard = next.landMagicZone;
          isAttachedOrZone = true;
        }
        if (!targetCard) {
          for (const oppId of next.playerOrder) {
            if (oppId === pending.playerId) continue;
            const opp = next.players[oppId];
            if (!opp) continue;
            const foundDirect =
              opp.avatarZone.find(c => c.instanceId === chosenId) ??
              opp.constructZone.find(c => c.instanceId === chosenId) ??
              opp.magicZone.find(c => c.instanceId === chosenId);
            if (foundDirect) {
              targetCard = foundDirect;
              isAttachedOrZone = true;
              break;
            }
            for (const av of opp.avatarZone) {
              const foundAtt = av.attachedInstances.find(att => att.instanceId === chosenId);
              if (foundAtt) {
                targetCard = foundAtt;
                isAttachedOrZone = true;
                break;
              }
            }
            if (targetCard) break;
          }
        }
        if (!targetCard || !isAttachedOrZone) return null;
        const sourceAvatar = next.players[pending.playerId]?.avatarZone.find(
          av => av.instanceId === pending.sourceCardInstanceId
        );
        const sourceSymbol = sourceAvatar
          ? (calculateEffectiveSymbol(sourceAvatar) ?? sourceAvatar.card.symbol ?? undefined)
          : undefined;
        const destroyed = moveCardBetweenZones(next, {
          instanceId: targetCard.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(targetCard),
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: pending.sourceCardName,
          preventionContext: {
            sourceCardType: 'Avatar',
            ...(sourceSymbol ? { sourceCardSymbol: sourceSymbol } : {})
          }
        });
        if (!destroyed.ok) return null;
        next = recomputeContinuousEffects(destroyed.state);
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'bt05_004_tristan_destroy_field',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt05-004-destroy:${targetCard.instanceId}`
        });
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${pending.sourceCardName}: ทำลาย "${targetCard.nameOverride ?? targetCard.card.name}" บนสนามฝ่ายตรงข้าม`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'BT08_059_CLARENT_DESTROY_MAGIC') {
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        if (!chosenId) return null;
        let targetCard: CardInstance | undefined;
        if (next.landMagicZone?.instanceId === chosenId && next.landMagicZone.controllerId !== pending.playerId) {
          targetCard = next.landMagicZone;
        }
        if (!targetCard) {
          for (const oppId of next.playerOrder) {
            if (oppId === pending.playerId) continue;
            const opp = next.players[oppId];
            if (!opp) continue;
            const foundMz = opp.magicZone.find(c => c.instanceId === chosenId && c.card.type === 'Magic');
            if (foundMz) {
              targetCard = foundMz;
              break;
            }
            for (const av of opp.avatarZone) {
              const foundAtt = av.attachedInstances.find(att => att.instanceId === chosenId && att.card.type === 'Magic');
              if (foundAtt) {
                targetCard = foundAtt;
                break;
              }
            }
            if (targetCard) break;
          }
        }
        if (!targetCard) return null;
        const destroyed = moveCardBetweenZones(next, {
          instanceId: targetCard.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(targetCard),
          effectMove: true,
          cause: 'EFFECT',
          sourceCardName: pending.sourceCardName,
          preventionContext: { sourceCardType: 'Magic' }
        });
        if (!destroyed.ok) return null;
        next = recomputeContinuousEffects(destroyed.state);
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'destroy_magic_or_land_card',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt08-059-destroy-magic:${targetCard.instanceId}`
        });
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${pending.sourceCardName}: ทำลาย Magic Card "${targetCard.card.name}" บนสนามฝ่ายตรงข้าม`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'CC01_007_EVOLVE_HERO') {
        const player = next.players[pending.playerId];
        if (!player) return null;
        if (chosenOption.index === 0) {
          return {
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `${pending.sourceCardName}: ไม่เลือกอัญเชิญ "วีรบุรุษปากซอย"`,
                actorId: pending.actorId
              }
            ]
          };
        }
        const chosenId = pending.optionCardIds?.[chosenOption.index];
        const chosenZone = pending.optionZones?.[chosenOption.index];
        const sourceId = pending.sourceCardInstanceId;
        if (!chosenId || !chosenZone || !sourceId) return null;
        const sourceAvatar = player.avatarZone.find(av => av.instanceId === sourceId);
        const chosenCard = chosenZone === 'deck'
          ? player.deck.find(c => c.instanceId === chosenId)
          : player.hand.find(c => c.instanceId === chosenId);
        if (!sourceAvatar || !chosenCard) return null;

        const sentSource = moveCardBetweenZones(next, {
          instanceId: sourceAvatar.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(sourceAvatar),
          effectMove: true,
          playerMandated: true,
          cause: 'PLAYER_ACTION',
          skipExitPrevention: true,
          skipReplacement: true
        });
        if (!sentSource.ok) return null;
        next = sentSource.state;

        const summoned = moveCardBetweenZones(next, {
          instanceId: chosenCard.instanceId,
          actorId: pending.actorId,
          destination: 'avatarZone',
          destinationPlayerId: pending.playerId,
          effectMove: true,
          cause: 'EFFECT'
        });
        if (!summoned.ok) return null;
        next = summoned.state;

        const ownerAfter = next.players[pending.playerId];
        if (ownerAfter) {
          let nextDeck = ownerAfter.deck;
          if (chosenZone === 'deck') {
            nextDeck = shuffleCardsDeterministic(
              ownerAfter.deck,
              `${next.id}:${next.turnNumber}:${next.eventLog.length}:cc01-007-evolve-shuffle:${chosenCard.instanceId}`
            );
            events.push({
              type: 'DECK_SHUFFLED',
              playerId: pending.playerId,
              cardCount: nextDeck.length,
              eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-007-evolve-shuffle`
            });
          }
          next = {
            ...next,
            players: {
              ...next.players,
              [pending.playerId]: {
                ...ownerAfter,
                deck: nextDeck,
                avatarZone: ownerAfter.avatarZone.map(av =>
                  av.instanceId === chosenCard.instanceId
                    ? { ...av, controllerId: pending.playerId, isFaceUp: true, isRested: false, layerModifiers: [], attachedInstances: [] }
                    : av
                )
              }
            }
          };
        }
        events.push({
          type: 'AVATAR_SUMMONED',
          instanceId: chosenCard.instanceId,
          playerId: pending.playerId,
          paidCost: true,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-007-evolve:${chosenCard.instanceId}`
        });
        postCommitJutiTarget = { playerId: pending.playerId, avatarInstanceId: chosenCard.instanceId };
        next = recomputeContinuousEffects(next);
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${pending.sourceCardName}: ส่งตัวเองลงนรก → อัญเชิญ จุติ "${chosenCard.card.name}" จาก${chosenZone === 'deck' ? ' Deck (แล้วสับ Deck)' : 'บนมือ'}`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'CC01_014_EQUIP_TARGET' || pending.kind === 'CC01_014_TRANSFER_TARGET') {
        const player = next.players[pending.playerId];
        const targetId = pending.optionCardIds?.[chosenOption.index];
        const wutatuId = pending.sourceCardInstanceId;
        if (!player || !targetId || !wutatuId) return null;
        const fromZone = pending.kind === 'CC01_014_EQUIP_TARGET' ? 'avatarZone' : 'magicZone';
        const wutatu = (fromZone === 'avatarZone' ? player.avatarZone : player.magicZone).find(
          c => c.instanceId === wutatuId
        );
        const host = player.avatarZone.find(av => av.instanceId === targetId && av.instanceId !== wutatuId);
        if (!wutatu || !host) return null;

        const players = { ...next.players };
        for (const oldAtt of wutatu.attachedInstances) {
          const origOwnerId = getOriginalOwnerId(oldAtt);
          const origOwner = players[origOwnerId] ?? player;
          players[origOwner.id] = {
            ...origOwner,
            hell: [
              ...origOwner.hell,
              { ...oldAtt, controllerId: origOwner.id, isFaceUp: true, isRested: false, layerModifiers: [], attachedInstances: [] }
            ]
          };
          events.push({
            type: 'CARD_MOVED',
            instanceId: oldAtt.instanceId,
            ownerId: origOwner.id,
            controllerId: origOwner.id,
            from: fromZone,
            to: 'hell',
            actorId: pending.actorId,
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-014-old-att:${oldAtt.instanceId}`
          });
        }
        const cleanWutatu: CardInstance = {
          ...wutatu,
          controllerId: pending.playerId,
          isFaceUp: true,
          isRested: false,
          layerModifiers: [],
          attachedInstances: []
        };
        const updatedOwner = players[pending.playerId];
        players[pending.playerId] = {
          ...updatedOwner,
          ...(fromZone === 'magicZone'
            ? { magicZone: updatedOwner.magicZone.filter(c => c.instanceId !== wutatuId) }
            : {}),
          avatarZone: updatedOwner.avatarZone
            .filter(av => fromZone !== 'avatarZone' || av.instanceId !== wutatuId)
            .map(av =>
              av.instanceId === host.instanceId
                ? { ...av, attachedInstances: [...av.attachedInstances, cleanWutatu] }
                : av
            )
        };
        events.push({
          type: 'CARD_MOVED',
          instanceId: wutatu.instanceId,
          ownerId: getOriginalOwnerId(wutatu),
          controllerId: pending.playerId,
          from: fromZone,
          to: 'avatarZone',
          actorId: pending.actorId,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-014-attach:${wutatu.instanceId}:${host.instanceId}`
        });
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: pending.kind === 'CC01_014_EQUIP_TARGET' ? 'cc01_014_wutatu_equip' : 'cc01_014_transfer',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc01-014-resolved:${host.instanceId}`
        });
        next = recomputeContinuousEffects({ ...next, players });
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${pending.sourceCardName}: ${pending.kind === 'CC01_014_TRANSFER_TARGET' ? 'ย้ายไป' : ''}สวมใส่ให้ "${host.nameOverride ?? host.card.name}" (ได้รับ symbol ผี และ POWER +3)`,
              actorId: pending.actorId
            }
          ]
        };
      }

      if (pending.kind === 'PRMO_059_DISCARD_HAND') {
        const player = next.players[pending.playerId];
        const discardId = pending.optionCardIds?.[chosenOption.index];
        if (!player || !discardId) return null;
        const discardCard = player.hand.find(c => c.instanceId === discardId);
        if (!discardCard) return null;

        const discarded = moveCardBetweenZones(next, {
          instanceId: discardCard.instanceId,
          actorId: pending.actorId,
          destination: 'hell',
          destinationPlayerId: getOriginalOwnerId(discardCard),
          effectMove: true,
          playerMandated: true,
          cause: 'PLAYER_ACTION',
          skipExitPrevention: true,
          skipReplacement: true
        });
        if (!discarded.ok) return null;
        next = discarded.state;
        events.push({
          type: 'CARD_DISCARDED',
          instanceId: discardCard.instanceId,
          playerId: pending.playerId,
          actorId: pending.actorId,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:prmo-059-discard:${discardCard.instanceId}`
        });

        const sourceMagic = pending.sourceCardInstanceId
          ? next.players[pending.playerId]?.magicZone.find(c => c.instanceId === pending.sourceCardInstanceId) ??
            next.players[pending.playerId]?.hell.find(c => c.instanceId === pending.sourceCardInstanceId)
          : undefined;
        const sourceSymbol = sourceMagic ? (calculateEffectiveSymbol(sourceMagic) ?? sourceMagic.card.symbol ?? 'เทพ') : 'เทพ';

        const oppAvatars = next.playerOrder
          .filter(pid => pid !== pending.playerId)
          .flatMap(pid => next.players[pid]?.avatarZone ?? []);

        const preboundTarget = pending.targetAvatarId
          ? oppAvatars.find(av => av.instanceId === pending.targetAvatarId)
          : undefined;

        if (preboundTarget) {
          const targeting = preventTargeting(next, pending.actorId, preboundTarget.instanceId, 'Magic', sourceSymbol);
          if (targeting.prevented) {
            next = targeting.state;
          } else if (!isCardImmuneToSourceSymbol(preboundTarget, sourceSymbol)) {
            const destroyed = moveCardBetweenZones(next, {
              instanceId: preboundTarget.instanceId,
              actorId: pending.actorId,
              destination: 'hell',
              destinationPlayerId: getOriginalOwnerId(preboundTarget),
              effectMove: true,
              cause: 'EFFECT',
              sourceCardName: pending.sourceCardName,
              preventionContext: { sourceCardType: 'Magic', sourceCardSymbol: sourceSymbol }
            });
            if (!destroyed.ok) return null;
            next = destroyed.state;
          }
          if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
            next = cleanupResolvingMagicToHell(next, pending.actorId, pending.sourceCardInstanceId);
          }
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'prmo_059_beam',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:prmo-059-done:${preboundTarget.instanceId}`
          });
          next = recomputeContinuousEffects(next);
          return {
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_RESOLVED',
                description: `${pending.sourceCardName}: ทิ้ง "${discardCard.card.name}" และทำลาย "${preboundTarget.nameOverride ?? preboundTarget.card.name}"`,
                actorId: pending.actorId
              }
            ]
          };
        }

        if (oppAvatars.length === 0) {
          if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
            next = cleanupResolvingMagicToHell(next, pending.actorId, pending.sourceCardInstanceId);
          }
          events.push({
            type: 'EFFECT_RESOLVED',
            actorId: pending.actorId,
            effectKind: 'prmo_059_beam',
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:prmo-059-no-target`
          });
          return recomputeContinuousEffects(next);
        }

        const optionCardIds: Record<number, string> = {};
        const options = oppAvatars.map((av, idx) => {
          optionCardIds[idx + 1] = av.instanceId;
          return {
            index: idx + 1,
            label: `ทำลาย "${av.nameOverride ?? av.card.name}" (POWER ${calculateNetPower(av)})`,
            legal: true
          };
        });
        return {
          ...next,
          pendingModalChoice: {
            kind: 'PRMO_059_DESTROY_TARGET',
            actorId: pending.actorId,
            playerId: pending.playerId,
            authorizedViewerId: pending.authorizedViewerId,
            sourceCardInstanceId: pending.sourceCardInstanceId,
            sourceCardName: pending.sourceCardName,
            cleanupMagicToHell: pending.cleanupMagicToHell,
            promptLabel: `${pending.sourceCardName}: เลือกทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ`,
            options,
            optionCardIds,
            expectedRevision: nextRevision
          }
        };
      }

      if (pending.kind === 'PRMO_059_DESTROY_TARGET') {
        const targetId = pending.optionCardIds?.[chosenOption.index];
        if (!targetId) return null;
        const targetAv = next.playerOrder
          .filter(pid => pid !== pending.playerId)
          .flatMap(pid => next.players[pid]?.avatarZone ?? [])
          .find(av => av.instanceId === targetId);
        if (!targetAv) return null;

        const sourceMagic = pending.sourceCardInstanceId
          ? next.players[pending.playerId]?.magicZone.find(c => c.instanceId === pending.sourceCardInstanceId) ??
            next.players[pending.playerId]?.hell.find(c => c.instanceId === pending.sourceCardInstanceId)
          : undefined;
        const sourceSymbol = sourceMagic ? (calculateEffectiveSymbol(sourceMagic) ?? sourceMagic.card.symbol ?? 'เทพ') : 'เทพ';

        const targeting = preventTargeting(next, pending.actorId, targetAv.instanceId, 'Magic', sourceSymbol);
        if (targeting.prevented) {
          next = targeting.state;
        } else if (!isCardImmuneToSourceSymbol(targetAv, sourceSymbol)) {
          const destroyed = moveCardBetweenZones(next, {
            instanceId: targetAv.instanceId,
            actorId: pending.actorId,
            destination: 'hell',
            destinationPlayerId: getOriginalOwnerId(targetAv),
            effectMove: true,
            cause: 'EFFECT',
            sourceCardName: pending.sourceCardName,
            preventionContext: { sourceCardType: 'Magic', sourceCardSymbol: sourceSymbol }
          });
          if (!destroyed.ok) return null;
          next = destroyed.state;
        }
        if (pending.cleanupMagicToHell && pending.sourceCardInstanceId) {
          next = cleanupResolvingMagicToHell(next, pending.actorId, pending.sourceCardInstanceId);
        }
        events.push({
          type: 'EFFECT_RESOLVED',
          actorId: pending.actorId,
          effectKind: 'prmo_059_beam',
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:prmo-059-destroy:${targetAv.instanceId}`
        });
        next = recomputeContinuousEffects(next);
        return {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${pending.sourceCardName}: ทำลาย "${targetAv.nameOverride ?? targetAv.card.name}"`,
              actorId: pending.actorId
            }
          ]
        };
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
    !finalState.pendingModalChoice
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
