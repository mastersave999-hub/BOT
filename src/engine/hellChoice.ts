import type { GameEvent } from './gameEvents';
import { appendGameEvents } from './gameEvents';
import { recomputeContinuousEffects } from './continuousEffects';
import { checkModificationEquip } from './equipLegality';
import { getOriginalOwnerId, getRemainingAvatarSlots, moveCardBetweenZones, normalizeCardNameText, validateAvatarSummonRules } from './gameRules';
import { runGameTransaction } from './gameTransaction';
import { applyKd01015DeckStep, cleanupResolvingMagicToHell, deterministicModalRandom } from './modalContinuation';
import { avatarHasSymbol, cardMatchesDelimitedName, cardMatchesName } from './layers';
import type { CardInstance, GameState, PendingHellChoice } from './types';

export type HellChoiceRequest = Omit<PendingHellChoice, 'candidateInstanceIds' | 'expectedRevision' | 'commandId' | 'minSelect' | 'maxSelect'> & {
  count: number;
  minSelect?: number;
  maxSelect?: number;
};

export type HellChoiceResult =
  | { ok: true; state: GameState; choiceRequired: true }
  | { ok: false; state: GameState; reason: string };

const DELIMITED_HERO_TRIO_NAMES = new Set(['กุ่ย', 'ฮอล', 'นาย']);

function matchesName(cardOrName: string | CardInstance, reference: NonNullable<PendingHellChoice['names']>[number]): boolean {
  const name = typeof cardOrName === 'string' ? cardOrName : (cardOrName.nameOverride ?? cardOrName.card.name);
  if (reference.matching === 'EXACT_CARD_NAME') return name.trim() === reference.value.trim();
  if (typeof cardOrName !== 'string') {
    if (reference.matching === 'DELIMITED_WORD_SEQUENCE' && DELIMITED_HERO_TRIO_NAMES.has(reference.value.trim())) {
      return cardMatchesDelimitedName(cardOrName, reference.value);
    }
    return cardMatchesName(cardOrName, reference.value);
  }
  return name.includes(reference.value.trim());
}

export function beginHellChoice(state: GameState, request: HellChoiceRequest): HellChoiceResult {
  const player = state.players[request.playerId];
  const allowOpponentHellDestination =
    request.destination === 'magicZone' ||
    request.destination === 'banish' ||
    request.destination === 'deck_top' ||
    request.destination === 'deck_bottom' ||
    request.destination === 'deck_shuffle';
  if (!player || !state.players[request.actorId] || !state.players[request.authorizedViewerId] ||
    (request.playerId !== request.actorId && !allowOpponentHellDestination)) {
    return { ok: false, state, reason: 'Hell choice player does not exist' };
  }
  if (request.destinationPlayerId !== undefined && !state.players[request.destinationPlayerId]) {
    return { ok: false, state, reason: 'Hell choice destination player does not exist' };
  }
  if (!Number.isSafeInteger(request.count) || request.count < 1) {
    return { ok: false, state, reason: 'Hell choice count must be a positive integer' };
  }
  if (request.destination === 'avatarZone' && getRemainingAvatarSlots(player) < request.count) {
    return { ok: false, state, reason: 'Not enough open Avatar Zone slots' };
  }
  if (state.pendingDeckChoice || state.pendingHellChoice || state.pendingModalChoice || state.pendingDeckSearchVerification ||
    state.pendingEndPhaseDiscardPlayerId || state.pendingExitPrevention) {
    return { ok: false, state, reason: 'Another game action is pending' };
  }
  const candidates = player.hell.filter(card =>
    (request.cardType === 'ANY' ? card.card.type !== 'Life' : card.card.type === request.cardType) &&
    (!request.names?.length || request.names.some(reference => matchesName(card, reference))) &&
    (!request.excludeExactName || card.card.name.trim() !== request.excludeExactName.trim()) &&
    (!request.textBoxIncludes || (card.card.mainEffect ?? '').includes(request.textBoxIncludes)) &&
    (!request.magicSubtype || card.card.subtype === request.magicSubtype) &&
    (!request.color || card.card.color === request.color) &&
    (!request.symbol || avatarHasSymbol(card, request.symbol)) &&
    (request.powerAtMost === undefined || card.card.power <= request.powerAtMost) &&
    (request.gemAtLeast === undefined || (card.card.gem ?? 0) >= request.gemAtLeast) &&
    (request.costAtLeast === undefined || (card.card.cost ?? 0) >= request.costAtLeast) &&
    (request.costAtMost === undefined || (card.card.cost ?? 0) <= request.costAtMost) &&
    (!request.excludeOnlyOne || !card.card.isOnlyOne) &&
    (request.effectKind !== 'summon_from_hell' || (
      !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '') &&
      !/#\s*Avatar\s*ใบนี้ไม่สามารถ\s*อัญเชิญ\s*ได้\s*นอกจาก\s*ความสามารถ\s*ของ\s*Avatar\s*ใบนี้/.test(card.card.mainEffect ?? '') &&
      validateAvatarSummonRules(state, request.playerId, card, { fromZone: 'hell' }) === null
    )) &&
    (request.destination !== 'attach_to_avatar' || (() => {
      const host = player.avatarZone.find(av => av.instanceId === request.attachHostInstanceId);
      if (!host) return false;
      if (card.card.type === 'Magic' && card.card.subtype === 'Modification') {
        return checkModificationEquip(card.card, host.card, host, request.playerId).legal;
      }
      return true;
    })())
  ).map(card => card.instanceId);
  const minSelect = request.minSelect ?? request.count;
  const maxSelect = request.maxSelect ?? request.count;
  if (candidates.length < minSelect) return { ok: false, state, reason: 'Not enough matching cards in Hell' };
  const expectedRevision = (state.stateRevision ?? 0) + 1;
  const pending: PendingHellChoice = {
    effectKind: request.effectKind,
    playerId: request.playerId,
    actorId: request.actorId,
    authorizedViewerId: request.authorizedViewerId,
    candidateInstanceIds: candidates,
    minSelect,
    maxSelect: Math.min(maxSelect, candidates.length),
    cardType: request.cardType,
    ...(request.names?.length ? { names: request.names } : {}),
    ...(request.excludeExactName ? { excludeExactName: request.excludeExactName } : {}),
    ...(request.textBoxIncludes ? { textBoxIncludes: request.textBoxIncludes } : {}),
    ...(request.magicSubtype ? { magicSubtype: request.magicSubtype } : {}),
    ...(request.color ? { color: request.color } : {}),
    ...(request.symbol ? { symbol: request.symbol } : {}),
    ...(request.powerAtMost !== undefined ? { powerAtMost: request.powerAtMost } : {}),
    ...(request.gemAtLeast !== undefined ? { gemAtLeast: request.gemAtLeast } : {}),
    ...(request.costAtLeast !== undefined ? { costAtLeast: request.costAtLeast } : {}),
    ...(request.costAtMost !== undefined ? { costAtMost: request.costAtMost } : {}),
    ...(request.excludeOnlyOne ? { excludeOnlyOne: true } : {}),
    destination: request.destination,
    ...(request.attachHostInstanceId ? { attachHostInstanceId: request.attachHostInstanceId } : {}),
    ...(request.destinationPlayerId ? { destinationPlayerId: request.destinationPlayerId } : {}),
    ...(request.renameTo ? { renameTo: request.renameTo } : {}),
    ...(request.setSymbolTo ? { setSymbolTo: request.setSymbolTo } : {}),
    ...(request.hospitalRestrict ? { hospitalRestrict: true } : {}),
    ...(request.rested !== undefined ? { rested: request.rested } : {}),
    ...(request.uniqueNamesOnly ? { uniqueNamesOnly: true } : {}),
    ...(request.grantPowerBonus !== undefined ? { grantPowerBonus: request.grantPowerBonus } : {}),
    ...(request.grantMangoLastWords ? { grantMangoLastWords: true } : {}),
    expectedRevision,
  };
  const transaction = runGameTransaction(state, draft => ({
    ...draft,
    stateRevision: expectedRevision,
    pendingHellChoice: pending,
  }));
  if ('reason' in transaction) return { ok: false, state, reason: transaction.reason };
  return { ok: true, state: transaction.state, choiceRequired: true };
}

export function resolveHellChoice(
  state: GameState,
  viewerId: string,
  selectedInstanceIds: string[],
  expectedRevision: number,
  commandId?: string
): { ok: true; state: GameState } | { ok: false; state: GameState; reason: string } {
  const pending = state.pendingHellChoice;
  if (!pending || pending.authorizedViewerId !== viewerId) return { ok: false, state, reason: 'No authorized pending Hell choice' };
  if (!Number.isSafeInteger(expectedRevision) || pending.expectedRevision !== expectedRevision || state.stateRevision !== expectedRevision) {
    return { ok: false, state, reason: 'Stale Hell choice revision' };
  }
  if (commandId !== undefined && (!commandId || commandId.length > 128)) return { ok: false, state, reason: 'Invalid Hell choice command identifier' };
  if (commandId && state.processedCommandIds?.includes(commandId)) return { ok: false, state, reason: 'Duplicate Hell choice command' };
  if (!Array.isArray(selectedInstanceIds) || new Set(selectedInstanceIds).size !== selectedInstanceIds.length ||
    selectedInstanceIds.length < pending.minSelect || selectedInstanceIds.length > pending.maxSelect ||
    selectedInstanceIds.some(id => !pending.candidateInstanceIds.includes(id))) {
    return { ok: false, state, reason: 'Invalid Hell choice selection' };
  }
  if (pending.uniqueNamesOnly) {
    const seenNames = new Set<string>();
    const hellPool = pending.allPlayersHell
      ? state.playerOrder.flatMap(pid => state.players[pid]?.hell ?? [])
      : (state.players[pending.playerId]?.hell ?? []);
    for (const id of selectedInstanceIds) {
      const card = hellPool.find(item => item.instanceId === id);
      if (!card) return { ok: false, state, reason: 'Invalid Hell choice selection' };
      const normalized = normalizeCardNameText(card.nameOverride ?? card.card.name);
      if (seenNames.has(normalized)) {
        return { ok: false, state, reason: 'Selected cards must have unique names' };
      }
      seenNames.add(normalized);
    }
  }
  const events: GameEvent[] = [{
    type: 'EFFECT_RESOLVED', actorId: pending.actorId, effectKind: pending.effectKind,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${pending.actorId}:hell-choice:${selectedInstanceIds.join(',')}`
  }];
  const transaction = runGameTransaction(state, draft => {
    const continuation = draft.pendingChoiceContinuation;
    let next: GameState = {
      ...draft,
      pendingHellChoice: undefined,
      pendingChoiceContinuation: undefined,
      stateRevision: expectedRevision + 1
    };
    const moveOrder = pending.destination === 'deck_top' ? [...selectedInstanceIds].reverse() : selectedInstanceIds;
    let totalCost = 0;
    for (const instanceId of moveOrder) {
      let card: CardInstance | undefined;
      if (pending.allPlayersHell) {
        for (const pid of next.playerOrder) {
          card = next.players[pid]?.hell.find(item => item.instanceId === instanceId);
          if (card) break;
        }
      } else {
        card = next.players[pending.playerId].hell.find(item => item.instanceId === instanceId);
      }
      if (!card || (pending.cardType === 'ANY' ? card.card.type === 'Life' : card.card.type !== pending.cardType) ||
        (pending.magicSubtype && card.card.subtype !== pending.magicSubtype) ||
        (pending.color && card.card.color !== pending.color) ||
        (pending.symbol && !avatarHasSymbol(card, pending.symbol)) ||
        (pending.powerAtMost !== undefined && card.card.power > pending.powerAtMost) ||
        (pending.gemAtLeast !== undefined && (card.card.gem ?? 0) < pending.gemAtLeast) ||
        (pending.costAtLeast !== undefined && (card.card.cost ?? 0) < pending.costAtLeast) ||
        (pending.costAtMost !== undefined && (card.card.cost ?? 0) > pending.costAtMost) ||
        (pending.excludeOnlyOne && card.card.isOnlyOne) ||
        (pending.excludeExactName && card.card.name.trim() === pending.excludeExactName.trim()) ||
        (pending.names?.length && !pending.names.some(name => matchesName(card, name)))) return null;
      totalCost += card.card.cost ?? 0;
      if (pending.totalCostAtMost !== undefined && totalCost > pending.totalCostAtMost) return null;
      if (pending.destination === 'attach_to_avatar') {
        const ownerPlayer = next.players[pending.playerId];
        const host = ownerPlayer?.avatarZone.find(avatar => avatar.instanceId === pending.attachHostInstanceId);
        if (!ownerPlayer || !host) return null;
        if (card.card.type === 'Magic' && card.card.subtype === 'Modification' &&
          !checkModificationEquip(card.card, host.card, host, pending.playerId).legal) {
          return null;
        }
        const attachedCard: CardInstance = {
          ...card,
          isFaceUp: true,
          isRested: false,
          attachedInstances: [],
          layerModifiers: []
        };
        next = recomputeContinuousEffects({
          ...next,
          players: {
            ...next.players,
            [pending.playerId]: {
              ...ownerPlayer,
              hell: ownerPlayer.hell.filter(item => item.instanceId !== instanceId),
              avatarZone: ownerPlayer.avatarZone.map(avatar =>
                avatar.instanceId === host.instanceId
                  ? { ...avatar, attachedInstances: [...avatar.attachedInstances, attachedCard] }
                  : avatar
              )
            }
          }
        });
        continue;
      }
      const toDeck = pending.destination === 'deck_top' || pending.destination === 'deck_bottom' || pending.destination === 'deck_shuffle';
      const magicDestPlayerId = pending.destinationPlayerId ?? pending.actorId;
      if (pending.destination === 'avatarZone' &&
        validateAvatarSummonRules(next, pending.playerId, card, { fromZone: 'hell' }) !== null) {
        return null;
      }
      const moved = moveCardBetweenZones(next, {
        instanceId,
        actorId: pending.actorId,
        destination: toDeck ? 'deck'
          : pending.destination === 'banish' ? 'darkDimension'
          : pending.destination === 'avatarZone' ? 'avatarZone'
          : pending.destination === 'magicZone' ? 'magicZone'
          : 'hand',
        destinationPlayerId: pending.destination === 'avatarZone' ? pending.playerId
          : pending.destination === 'magicZone' ? magicDestPlayerId
          : getOriginalOwnerId(card),
        effectMove: true,
        ...(toDeck ? { deckPosition: pending.destination === 'deck_top' ? 'top' as const : 'bottom' as const } : {}),
      });
      if (!moved.ok) return null;
      next = moved.state;
      if (toDeck) {
        const owner = next.players[getOriginalOwnerId(card)];
        next = { ...next, players: { ...next.players, [owner.id]: {
          ...owner, deck: owner.deck.map(item => item.instanceId === instanceId ? { ...item, isFaceUp: false } : item)
        } } };
      } else if (pending.destination === 'avatarZone') {
        const player = next.players[pending.playerId];
        next = recomputeContinuousEffects({ ...next, players: { ...next.players, [player.id]: {
          ...player, avatarZone: player.avatarZone.map(item => item.instanceId === instanceId
            ? {
              ...item,
              isFaceUp: true,
              isRested: pending.rested ?? false,
              layerModifiers: pending.grantPowerBonus !== undefined
                ? [{ layer: 3 as const, powerMod: pending.grantPowerBonus, sourceCardId: pending.effectKind }]
                : [],
              ...(pending.grantMangoLastWords ? { grantedMangoLastWords: true } : {})
            }
            : item)
        } } });
      } else if (pending.destination === 'magicZone') {
        const targetOwner = next.players[magicDestPlayerId];
        next = { ...next, players: { ...next.players, [targetOwner.id]: {
          ...targetOwner, magicZone: targetOwner.magicZone.map(item => item.instanceId === instanceId
            ? {
              ...item,
              isFaceUp: true,
              isRested: false,
              layerModifiers: [],
              ...(pending.renameTo ? { nameOverride: pending.renameTo } : {}),
              ...(pending.setSymbolTo ? { symbolOverride: pending.setSymbolTo } : {})
            }
            : item)
        } } };
      } else if (pending.destination === 'hand' && pending.hospitalRestrict) {
        const actor = next.players[pending.actorId];
        if (actor) {
          next = {
            ...next,
            players: {
              ...next.players,
              [actor.id]: {
                ...actor,
                hospitalRestrictedCardNamesThisTurn: {
                  ...(actor.hospitalRestrictedCardNamesThisTurn ?? {}),
                  [normalizeCardNameText(card.card.name)]: next.turnNumber
                }
              }
            }
          };
        }
      }
    }
    if (pending.destination === 'deck_shuffle') {
      const ownerId = pending.playerId;
      const owner = next.players[ownerId];
      if (owner) {
        const deck = [...owner.deck];
        const random = deterministicModalRandom(`${state.id}:${state.turnNumber}:${state.eventLog.length}:hell-shuffle:${selectedInstanceIds.join(',')}`);
        for (let i = deck.length - 1; i > 0; i -= 1) {
          const j = Math.floor(random() * (i + 1));
          [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        next = { ...next, players: { ...next.players, [ownerId]: { ...owner, deck } } };
        events.push({
          type: 'DECK_SHUFFLED',
          playerId: ownerId,
          cardCount: deck.length,
          eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${pending.actorId}:hell-choice-shuffle:${selectedInstanceIds.join(',')}`
        });
      }
    }
    if (continuation?.kind === 'KD01_015_STEP2') {
      const step2 = applyKd01015DeckStep(next, continuation.actorId, continuation.playerId, {
        deckTargetId: continuation.deckTargetId,
        sourceCardInstanceId: continuation.sourceCardInstanceId,
        cleanupMagicToHell: continuation.cleanupMagicToHell,
        preserveRevision: true,
        eventsOut: events
      });
      if (!step2.ok) return null;
      next = step2.state;
      if (!step2.matched && continuation.cleanupMagicToHell && continuation.sourceCardInstanceId) {
        next = cleanupResolvingMagicToHell(next, continuation.actorId, continuation.sourceCardInstanceId);
      }
    } else if (continuation?.kind === 'BT11_057_POST_SUMMON') {
      const pAfter = next.players[continuation.playerId];
      if (pAfter) {
        const collectField = (items: typeof pAfter.avatarZone): typeof pAfter.avatarZone =>
          items.flatMap(item => [item, ...collectField(item.attachedInstances)]);
        const allField = collectField([...pAfter.avatarZone, ...pAfter.constructZone, ...pAfter.magicZone]);
        const hasChachaOrMimmi = allField.some(card => {
          const name = card.nameOverride ?? card.card.name;
          return name.includes('ชาช่า') || name.includes('มีมมิ');
        });
        if (hasChachaOrMimmi && pAfter.deck.length > 0) {
          const drawn = pAfter.deck[0];
          const drawnMove = moveCardBetweenZones(next, {
            instanceId: drawn.instanceId,
            actorId: continuation.actorId,
            destination: 'hand',
            destinationPlayerId: continuation.playerId,
            effectMove: true
          });
          if (drawnMove.ok) {
            const pDrawn = drawnMove.state.players[continuation.playerId];
            next = {
              ...drawnMove.state,
              players: {
                ...drawnMove.state.players,
                [continuation.playerId]: {
                  ...pDrawn,
                  hand: pDrawn.hand.map(item => item.instanceId === drawn.instanceId ? { ...item, isFaceUp: true, isRested: false } : item)
                }
              }
            };
          }
        }
      }
      if (continuation.sourceCardInstanceId) {
        next = cleanupResolvingMagicToHell(next, continuation.actorId, continuation.sourceCardInstanceId);
      }
    } else if (continuation?.kind === 'CC02_035_DRAW') {
      for (let idx = 0; idx < continuation.count; idx += 1) {
        const pAfter = next.players[continuation.playerId];
        const drawTarget = pAfter?.deck.find(card => card.card.type !== 'Life');
        if (!pAfter || !drawTarget) break;
        const drawnMove = moveCardBetweenZones(next, {
          instanceId: drawTarget.instanceId,
          actorId: continuation.actorId,
          destination: 'hand',
          destinationPlayerId: continuation.playerId,
          effectMove: true
        });
        if (!drawnMove.ok) break;
        const pDrawn = drawnMove.state.players[continuation.playerId];
        next = {
          ...drawnMove.state,
          players: {
            ...drawnMove.state.players,
            [continuation.playerId]: {
              ...pDrawn,
              hand: pDrawn.hand.map(item => item.instanceId === drawTarget.instanceId ? { ...item, isFaceUp: true, isRested: false } : item)
            }
          }
        };
        events.push({
          type: 'CARD_DRAWN',
          playerId: continuation.playerId,
          actorId: continuation.actorId,
          instanceId: drawTarget.instanceId,
          eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc02-035-draw:${drawTarget.instanceId}`
        });
        if (next.players[continuation.playerId].deck.length === 0) {
          events.push({
            type: 'PLAYER_DECKED_OUT',
            playerId: continuation.playerId,
            eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:cc02-035-deckout:${continuation.playerId}`
          });
          if (next.mode === 'DUEL' && !next.winnerId) {
            const oppId = next.playerOrder.find(id => id !== continuation.playerId);
            if (oppId) next = { ...next, winnerId: oppId };
          }
        }
      }
    } else if (continuation?.kind === 'MAGIC_CLEANUP_TO_HELL') {
      next = cleanupResolvingMagicToHell(
        next,
        continuation.actorId,
        continuation.sourceCardInstanceId
      );
    }
    if (commandId) next = { ...next, processedCommandIds: [...(next.processedCommandIds ?? []), commandId].slice(-128) };
    return next;
  }, events, { allowPendingPlayerChoice: true });
  if ('reason' in transaction) return { ok: false, state, reason: transaction.reason };
  return { ok: true, state: transaction.state };
}
