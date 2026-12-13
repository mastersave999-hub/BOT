import { recomputeContinuousEffects } from './continuousEffects';
import { isKd04012TheEnd } from './evolveTransfer';
import type { GameEvent } from './gameEvents';
import { getOriginalOwnerId, isAvatarLockedByArthurThisTurn, isDeckToHandLockedByEffect, moveCardBetweenZones, validateAvatarZone } from './gameRules';
import { runGameTransaction, type TransactionResult } from './gameTransaction';
import { avatarHasColor, avatarHasSymbol, calculateEffectiveSymbol, cardMatchesName } from './layers';
import { cleanupResolvingMagicToHell } from './modalContinuation';
import type { Card, CardInstance, GameState, PendingDeckChoice } from './types';

export interface DeckOperationResult {
  ok: boolean;
  state: GameState;
  reason?: string;
  choiceRequired?: boolean;
  found?: boolean;
  verificationRequired?: boolean;
  deckOutPlayerId?: string;
  winnerId?: string;
}

export interface RandomizationOptions {
  seed?: number | string;
  random?: () => number;
}

export interface ScoutOptions extends RandomizationOptions {
  viewerId?: string;
  destination?: 'hand' | 'hell' | 'deck' | 'magicZone';
  minSelect?: number;
  maxSelect?: number;
  selectedDeckPosition?: 'top' | 'bottom';
  unselectedDeckPosition?: 'top' | 'bottom' | 'shuffle';
  topOrderAllowed?: boolean;
  bottomOrderAllowed?: boolean;
  selectableInstanceIds?: string[];
  selectedInstanceIds?: string[];
  scoutSourceName?: string;
  /** True when scouted by an Avatar whose name includes "ไมเกรน" (triggers KD04-012 return-to-hand). */
  scoutSourceIsMigraineAvatar?: boolean;
  expectedRevision?: number;
  commandId?: string;
}

export interface DeckSearchCriteria {
  types?: Card['type'][];
  colors?: string[];
  minCost?: number;
  maxCost?: number;
  exactName?: string;
  nameIncludes?: string;
  symbols?: string[];
  predicate?: (card: Card, instance: CardInstance) => boolean;
}

export interface SearchOptions extends RandomizationOptions {
  actorId?: string;
  authorizedViewerId?: string;
  destination?: 'hand' | 'hell' | 'deck' | 'landMagicZone' | 'magicZone';
  selectCount?: number;
  selectedInstanceIds?: string[];
  allowDuringReaction?: boolean;
  expectedRevision?: number;
  commandId?: string;
}

export interface ResolveDeckChoiceOptions extends RandomizationOptions {
  topOrderIds?: string[];
  bottomOrderIds?: string[];
  commandId?: string;
}

function makeRandom(options: RandomizationOptions = {}): () => number {
  if (options.random) return options.random;
  if (options.seed !== undefined) return createSeededRandom(options.seed);
  return () => {
    const cryptoObject = globalThis.crypto;
    if (cryptoObject?.getRandomValues) {
      const sample = new Uint32Array(1);
      cryptoObject.getRandomValues(sample);
      return sample[0] / 0x1_0000_0000;
    }
    return Math.random();
  };
}

/** Mulberry32 provides a small deterministic PRNG for reproducible engine tests. */
export function createSeededRandom(seed: number | string): () => number {
  let state = typeof seed === 'number' ? seed >>> 0 : hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  return hash >>> 0;
}

function shuffled<T>(items: readonly T[], options: RandomizationOptions = {}): T[] {
  const result = [...items];
  const random = makeRandom(options);
  for (let i = result.length - 1; i > 0; i--) {
    const sample = random();
    if (!Number.isFinite(sample) || sample < 0 || sample >= 1) throw new RangeError('Random source must return a value in [0, 1)');
    const j = Math.floor(sample * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function eventId(state: GameState, label: string): string {
  return `${state.id}:${state.gameEvents?.length ?? 0}:${state.stateRevision ?? 0}:deck:${label}`;
}

function failure(state: GameState, result: TransactionResult): DeckOperationResult {
  if ('reason' in result) return { ok: false, state, reason: result.reason };
  return { ok: true, state: result.state };
}

function shuffleInside(state: GameState, playerId: string, random: RandomizationOptions, events: GameEvent[]): GameState | null {
  const player = state.players[playerId];
  if (!player) return null;
  const deck = shuffled(player.deck, random);
  events.push({ type: 'DECK_SHUFFLED', playerId, cardCount: deck.length, eventId: eventId(state, `shuffle:${playerId}`) });
  return recomputeContinuousEffects({
    ...state,
    players: { ...state.players, [playerId]: { ...player, deck } },
    stateRevision: (state.stateRevision ?? 0) + 1
  });
}

export function shuffleDeck(state: GameState, playerId: string, options: RandomizationOptions = {}): DeckOperationResult {
  const events: GameEvent[] = [];
  const transaction = runGameTransaction(state, draft => {
    if (draft.pendingDeckChoice || draft.pendingHellChoice || draft.pendingModalChoice || draft.pendingDeckSearchVerification || draft.pendingEndPhaseDiscardPlayerId || draft.reactionWindow) return null;
    return shuffleInside(draft, playerId, options, events);
  }, events);
  return failure(state, transaction);
}

export function millCards(
  state: GameState,
  playerId: string,
  count: number,
  options?: { sourceIsMigraineAvatar?: boolean }
): DeckOperationResult {
  if (!Number.isSafeInteger(count) || count < 0) return { ok: false, state, reason: 'Mill count must be a non-negative integer' };
  if (count === 0) return { ok: true, state };
  const events: GameEvent[] = [];
  let milledIds: string[] = [];
  const transaction = runGameTransaction(state, draft => {
    if (draft.pendingDeckChoice || draft.pendingHellChoice || draft.pendingModalChoice || draft.pendingDeckSearchVerification || draft.pendingEndPhaseDiscardPlayerId || draft.reactionWindow) return null;
    let next: GameState = draft;
    const available = Math.min(count, draft.players[playerId]?.deck.length ?? 0);
    if (!draft.players[playerId]) return null;
    for (let i = 0; i < available; i++) {
      const currentTop = next.players[playerId].deck[0];
      if (!currentTop) return null;
      const returnTheEndToHand = Boolean(options?.sourceIsMigraineAvatar && isKd04012TheEnd(currentTop));
      const moved = moveCardBetweenZones(next, {
        instanceId: currentTop.instanceId,
        actorId: playerId,
        destination: returnTheEndToHand ? 'hand' : 'hell',
        destinationPlayerId: getOriginalOwnerId(currentTop),
        effectMove: true
      });
      if (!moved.ok) return null;
      next = moved.state;
      if (returnTheEndToHand) {
        next = {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${currentTop.card.name}: ถูก ธรณีสูบ ด้วย Avatar "ไมเกรน" — นำการ์ดใบนี้ขึ้นมือ`,
              actorId: getOriginalOwnerId(currentTop)
            }
          ]
        };
      }
      milledIds.push(currentTop.instanceId);
    }
    if (milledIds.length > 0) {
      events.push({ type: 'DECK_MILLED', playerId, cardInstanceIds: [...milledIds], eventId: eventId(next, `mill:${playerId}:${milledIds.join(',')}`) });
    }
    const deckOut = next.players[playerId].deck.length === 0 && count > 0;
    if (deckOut) {
      events.push({ type: 'PLAYER_DECKED_OUT', playerId, eventId: eventId(next, `deck-out:${playerId}`) });
    }
    return recomputeContinuousEffects({ ...next, stateRevision: (state.stateRevision ?? 0) + 1 });
  }, events);
  if (!transaction.ok) return failure(state, transaction);
  const deckOutPlayerId = count > 0 && transaction.state.players[playerId]?.deck.length === 0 ? playerId : undefined;
  const winnerId = deckOutPlayerId && state.mode === 'DUEL' ? state.playerOrder.find(id => id !== playerId) : undefined;
  return { ok: true, state: transaction.state, deckOutPlayerId, winnerId };
}

function criteriaMatch(card: Card, instance: CardInstance, criteria: DeckSearchCriteria): boolean {
  return (!criteria.types || criteria.types.includes(card.type)) &&
    (!criteria.colors || criteria.colors.includes(card.color)) &&
    (criteria.minCost === undefined || card.cost >= criteria.minCost) &&
    (criteria.maxCost === undefined || card.cost <= criteria.maxCost) &&
    (criteria.exactName === undefined || card.name === criteria.exactName) &&
    (criteria.nameIncludes === undefined || card.name.includes(criteria.nameIncludes)) &&
    (!criteria.symbols || criteria.symbols.some(sym => avatarHasSymbol(instance, sym))) &&
    (!criteria.predicate || criteria.predicate(structuredClone(card), structuredClone(instance)));
}

function makePendingChoice(
  state: GameState,
  values: Omit<PendingDeckChoice, 'expectedRevision'>
): PendingDeckChoice {
  return { ...values, expectedRevision: (state.stateRevision ?? 0) + 1 };
}

function moveDeckCard(
  state: GameState,
  instanceId: string,
  actorId: string,
  destination: PendingDeckChoice['destination'],
  deckOwnerId: string,
  deckPosition?: 'top' | 'bottom'
): GameState | null {
  const moved = moveCardBetweenZones(state, {
    instanceId,
    actorId,
    destination,
    destinationPlayerId: deckOwnerId,
    effectMove: true,
    deckPosition
  });
  return moved.ok ? moved.state : null;
}

function applyChoice(
  initial: GameState,
  pending: PendingDeckChoice,
  selectedIds: string[],
  options: ResolveDeckChoiceOptions,
  events: GameEvent[]
): GameState | null {
  if (!Array.isArray(selectedIds) || new Set(selectedIds).size !== selectedIds.length ||
    selectedIds.some(id => !pending.candidateInstanceIds.includes(id)) ||
    (pending.selectableInstanceIds && selectedIds.some(id => !pending.selectableInstanceIds!.includes(id))) ||
    selectedIds.length < pending.minSelect || selectedIds.length > pending.maxSelect) return null;
  if (pending.topOrderAllowed && options.topOrderIds &&
    (options.topOrderIds.length !== selectedIds.length || new Set(options.topOrderIds).size !== selectedIds.length ||
      options.topOrderIds.some(id => !selectedIds.includes(id)))) return null;
  if (!pending.topOrderAllowed && options.topOrderIds) return null;
  const unselected = pending.candidateInstanceIds.filter(id => !selectedIds.includes(id));
  if (pending.bottomOrderAllowed && options.bottomOrderIds &&
    (options.bottomOrderIds.length !== unselected.length || new Set(options.bottomOrderIds).size !== unselected.length ||
      options.bottomOrderIds.some(id => !unselected.includes(id)))) return null;
  if (!pending.bottomOrderAllowed && options.bottomOrderIds) return null;

  const continuation = initial.pendingChoiceContinuation;
  let next: GameState = { ...initial, pendingDeckChoice: undefined, pendingChoiceContinuation: undefined };
  const selectedOrder = options.topOrderIds ?? selectedIds;
  const selectedForMove = pending.destination === 'deck' && pending.selectedDeckPosition === 'top'
    ? [...selectedOrder].reverse()
    : selectedOrder;
  for (const id of selectedForMove) {
    const moved = moveDeckCard(next, id, pending.actorId, pending.destination, pending.deckOwnerId, pending.selectedDeckPosition);
    if (!moved) return null;
    next = moved;
    if (pending.destination === 'avatarZone') {
      const owner = next.players[pending.deckOwnerId];
      if (owner) {
        next = {
          ...next,
          players: {
            ...next.players,
            [owner.id]: {
              ...owner,
              avatarZone: owner.avatarZone.map(item => item.instanceId === id
                ? { ...item, controllerId: pending.deckOwnerId, isFaceUp: true, isRested: false, attachedInstances: [], layerModifiers: [] }
                : item)
            }
          }
        };
      }
      if (pending.summonWithJuti) {
        events.push({
          type: 'AVATAR_SUMMONED',
          instanceId: id,
          playerId: pending.deckOwnerId,
          paidCost: true,
          eventId: eventId(next, `deck-summon-juti:${id}`)
        });
      }
    } else if (pending.destination === 'magicZone') {
      const owner = next.players[pending.deckOwnerId];
      if (owner) {
        next = {
          ...next,
          players: {
            ...next.players,
            [owner.id]: {
              ...owner,
              magicZone: owner.magicZone.map(item => item.instanceId === id
                ? { ...item, controllerId: pending.deckOwnerId, isFaceUp: true, isRested: false, layerModifiers: [] }
                : item)
            }
          }
        };
      }
    }
  }

  if (pending.unselectedDeckPosition === 'top') {
    for (const id of [...unselected].reverse()) {
      const moved = moveDeckCard(next, id, pending.actorId, 'deck', pending.deckOwnerId, 'top');
      if (!moved) return null;
      next = moved;
    }
  } else if (pending.unselectedDeckPosition === 'bottom') {
    for (const id of (options.bottomOrderIds ?? unselected)) {
      const moved = moveDeckCard(next, id, pending.actorId, 'deck', pending.deckOwnerId, 'bottom');
      if (!moved) return null;
      next = moved;
    }
  }

  if (pending.unselectedDeckPosition === 'shuffle' || pending.kind === 'SEARCH') {
    const shuffledState = shuffleInside(next, pending.deckOwnerId, options, events);
    if (!shuffledState) return null;
    next = shuffledState;
  }
  if (pending.kind === 'SEARCH') {
    const searched = selectedIds.length === 0 ? undefined : selectedIds[0];
    events.push({
      type: 'DECK_SEARCHED', deckOwnerId: pending.deckOwnerId, actorId: pending.actorId,
      destination: pending.destination, ...(pending.destination === 'hell' && searched ? { instanceId: searched } : {}),
      found: selectedIds.length > 0, eventId: eventId(next, `search:${pending.deckOwnerId}:${selectedIds.join(',') || 'none'}`)
    });
  }
  if (initial.players[pending.deckOwnerId].deck.length > 0 && next.players[pending.deckOwnerId].deck.length === 0) {
    events.push({ type: 'PLAYER_DECKED_OUT', playerId: pending.deckOwnerId, eventId: eventId(next, `deck-out:${pending.deckOwnerId}`) });
  }
  if (continuation?.kind === 'MAGIC_CLEANUP_TO_HELL') {
    next = cleanupResolvingMagicToHell(
      next,
      continuation.actorId,
      continuation.sourceCardInstanceId
    );
  }
  if (continuation?.kind === 'BT07_058_STEP2_HELL') {
    const ownerDeck = next.players[continuation.playerId]?.deck ?? [];
    const step2Candidates = continuation.remainingCandidateIds.filter(
      id => !selectedIds.includes(id) && ownerDeck.some(card => card.instanceId === id)
    );
    const step2Selectable = step2Candidates.filter(id => {
      const card = ownerDeck.find(item => item.instanceId === id);
      return Boolean(card && card.card.type === 'Avatar' && cardMatchesName(card, 'แบงค์', false));
    });
    if (step2Selectable.length > 0 && (selectedIds.length === 1 || selectedIds.length === 0)) {
      const step2Rev = (initial.stateRevision ?? 0) + 1;
      next = {
        ...next,
        pendingDeckChoice: {
          kind: 'SCOUT',
          deckOwnerId: continuation.playerId,
          actorId: continuation.actorId,
          authorizedViewerId: continuation.actorId,
          candidateInstanceIds: step2Candidates,
          selectableInstanceIds: step2Selectable,
          minSelect: selectedIds.length === 1 ? 1 : 0,
          maxSelect: 1,
          destination: 'hell',
          unselectedDeckPosition: 'shuffle',
          scoutSourceName: 'แบงค์ Portal (ขั้น 2/2: เลือก Avatar "แบงค์" 1 ใบส่งลงนรก)',
          expectedRevision: step2Rev
        },
        ...(continuation.cleanupMagicToHell && continuation.sourceCardInstanceId
          ? {
              pendingChoiceContinuation: {
                kind: 'MAGIC_CLEANUP_TO_HELL' as const,
                actorId: continuation.actorId,
                sourceCardInstanceId: continuation.sourceCardInstanceId
              }
            }
          : {})
      };
    } else {
      const shuffledState = shuffleInside(next, continuation.playerId, options, events);
      if (!shuffledState) return null;
      next = shuffledState;
      if (continuation.cleanupMagicToHell && continuation.sourceCardInstanceId) {
        next = cleanupResolvingMagicToHell(next, continuation.actorId, continuation.sourceCardInstanceId);
      }
    }
  }
  if (continuation?.kind === 'POST_SUMMON_COST_FOLLOWUP') {
    const remainingCount = continuation.remainingWilaiwanCount ?? 0;
    const owner = next.players[continuation.playerId];
    const nextTop = owner?.deck[0];
    if (remainingCount > 0 && owner && nextTop) {
      const nextRev = (initial.stateRevision ?? 0) + 1;
      events.push({
        type: 'DECK_SCOUTED',
        deckOwnerId: continuation.playerId,
        viewerId: continuation.actorId,
        cardInstanceIds: [nextTop.instanceId],
        eventId: eventId(next, `wilaiwan-followup:${nextTop.instanceId}:${remainingCount}`)
      });
      next = {
        ...next,
        pendingDeckChoice: {
          kind: 'SCOUT',
          deckOwnerId: continuation.playerId,
          actorId: continuation.actorId,
          authorizedViewerId: continuation.actorId,
          candidateInstanceIds: [nextTop.instanceId],
          minSelect: 0,
          maxSelect: 1,
          destination: 'hell',
          unselectedDeckPosition: 'top',
          scoutSourceName: 'วิไลวรรณ แม่แบงค์',
          expectedRevision: nextRev
        },
        pendingChoiceContinuation: {
          kind: 'POST_SUMMON_COST_FOLLOWUP',
          actorId: continuation.actorId,
          playerId: continuation.playerId,
          remainingWilaiwanCount: remainingCount - 1,
          ...(continuation.deferredSummonJuti ? { deferredSummonJuti: continuation.deferredSummonJuti } : {})
        }
      };
    }
  }
  if (continuation?.kind === 'BT10_040_FOLLOWUP' && selectedIds.length === 1) {
    const owner = next.players[continuation.playerId];
    const movedCard = owner?.magicZone.find(card => card.instanceId === selectedIds[0]);
    const isMangoTree = Boolean(movedCard && (movedCard.nameOverride ?? movedCard.card.name).trim() === 'ต้นมะม่วง');
    if (owner && isMangoTree) {
      const isMangoPlant = (card: CardInstance) =>
        cardMatchesName(card, 'มะม่วง') &&
        (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes('ต้นไม้');
      const deckMatches = owner.deck.filter(isMangoPlant);
      const hellMatches = owner.hell.filter(isMangoPlant);
      const nextRev = (initial.stateRevision ?? 0) + 1;
      if (deckMatches.length > 0 && hellMatches.length > 0) {
        next = {
          ...next,
          pendingModalChoice: {
            kind: 'BT10_040_SOURCE_CHOICE',
            playerId: continuation.playerId,
            actorId: continuation.actorId,
            authorizedViewerId: continuation.actorId,
            sourceCardName: 'ผู้คุมกฎแห่งภาคีมะม่วง',
            promptLabel: 'นำ "ต้นมะม่วง" วางแล้ว! เลือกแหล่งสำหรับนำ "มะม่วง" {ต้นไม้} อีก 1 ใบวางบน Magic Zone:',
            options: [
              { index: 1, label: `เลือกจาก Deck (${deckMatches.length} ใบ)`, legal: true },
              { index: 2, label: `เลือกจากนรก (${hellMatches.length} ใบ)`, legal: true },
              { index: 3, label: 'ไม่ใช้ความสามารถเพิ่มเติม', legal: true }
            ],
            expectedRevision: nextRev
          }
        };
      } else if (deckMatches.length > 0) {
        next = {
          ...next,
          pendingDeckChoice: {
            kind: 'SEARCH',
            deckOwnerId: continuation.playerId,
            actorId: continuation.actorId,
            authorizedViewerId: continuation.actorId,
            candidateInstanceIds: deckMatches.map(c => c.instanceId),
            minSelect: 0,
            maxSelect: 1,
            destination: 'magicZone',
            unselectedDeckPosition: 'shuffle',
            scoutSourceName: 'ผู้คุมกฎแห่งภาคีมะม่วง (เลือก "มะม่วง" {ต้นไม้} เพิ่มจาก Deck)',
            expectedRevision: nextRev
          }
        };
      } else if (hellMatches.length > 0) {
        next = {
          ...next,
          pendingHellChoice: {
            effectKind: 'recover_from_hell',
            playerId: continuation.playerId,
            actorId: continuation.actorId,
            authorizedViewerId: continuation.actorId,
            candidateInstanceIds: hellMatches.map(c => c.instanceId),
            minSelect: 0,
            maxSelect: 1,
            cardType: 'ANY',
            names: [{ value: 'มะม่วง', matching: 'DELIMITED_WORD_SEQUENCE' }],
            symbol: 'ต้นไม้',
            destination: 'magicZone',
            destinationPlayerId: continuation.playerId,
            expectedRevision: nextRev
          }
        };
      }
    }
  }
  if (continuation?.kind === 'BT05_014_LANCELOT_POST_SUMMON' && selectedIds.length === 1) {
    const summonedId = selectedIds[0];
    const owner = next.players[continuation.playerId];
    const summoned = owner?.avatarZone.find(av => av.instanceId === summonedId);
    if (owner && summoned) {
      const isRed = avatarHasColor(summoned, 'แดง');
      const isBlue = avatarHasColor(summoned, 'ฟ้า');
      const buffSourceId = `bt05-014-red-buff:${summonedId}:${next.turnNumber}:${next.gameEvents?.length ?? 0}`;
      const updatedAvatarZone = owner.avatarZone.map(av => {
        let updated = av.instanceId === summonedId
          ? { ...av, summonedByCardName: continuation.sourceCardName, summonedByCardType: 'Avatar' as const }
          : av;
        if (isRed && cardMatchesName(updated, 'อัศวินโต๊ะกลม', false)) {
          updated = {
            ...updated,
            layerModifiers: [
              ...updated.layerModifiers,
              { layer: 1 as const, powerMod: 1, sourceCardId: buffSourceId, expiresAt: 'END_OF_TURN' as const }
            ]
          };
        }
        return updated;
      });
      const extraLogs: GameState['eventLog'] = [];
      if (isRed) {
        extraLogs.push({
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${continuation.sourceCardName}: อัญเชิญ Avatar สีแดง "${summoned.card.name}" — Avatar "อัศวินโต๊ะกลม" ทุกใบบน Avatar Zone เรา POWER +1 จนจบเทิร์น`,
          actorId: continuation.actorId
        });
      }
      next = {
        ...next,
        players: {
          ...next.players,
          [owner.id]: {
            ...owner,
            avatarZone: updatedAvatarZone
          }
        },
        eventLog: [...next.eventLog, ...extraLogs]
      };
      if (isBlue) {
        if (isDeckToHandLockedByEffect(next, owner.id, 'Avatar')) {
          next = {
            ...next,
            eventLog: [
              ...next.eventLog,
              {
                timestamp: Date.now(),
                type: 'EFFECT_PREVENTED',
                description: `${continuation.sourceCardName}: ไม่สามารถจั่วการ์ด 1 ใบได้ (ผลจาก "1 - 2 - 2")`,
                actorId: continuation.actorId
              }
            ]
          };
        } else {
          const topCard = next.players[owner.id]?.deck.find(c => c.card.type !== 'Life');
          if (topCard) {
            const movedDraw = moveCardBetweenZones(next, {
              instanceId: topCard.instanceId,
              actorId: continuation.actorId,
              destination: 'hand',
              destinationPlayerId: owner.id,
              effectMove: true
            });
            if (movedDraw.ok) {
              next = {
                ...movedDraw.state,
                eventLog: [
                  ...movedDraw.state.eventLog,
                  {
                    timestamp: Date.now(),
                    type: 'EFFECT_RESOLVED',
                    description: `${continuation.sourceCardName}: อัญเชิญ Avatar สีฟ้า "${summoned.card.name}" — จั่วการ์ด 1 ใบ`,
                    actorId: continuation.actorId
                  }
                ]
              };
            }
          }
        }
      }
      // BT05-004 ทริสทัน: if summoned to Avatar Zone by a Round Table Knight Avatar's ability (and not blanked/locked),
      // destroy 1 card on opponent's field.
      const isTristan =
        summoned.card.printId === 'BT05-004' ||
        summoned.card.printId.startsWith('BT05-004-') ||
        /ถ้า\s*Avatar\s*ใบนี้\s*ถูกอัญเชิญ\s*ลง\s*Avatar Zone\s*ด้วยความสามารถของ\s*Avatar\s*["“]อัศวินโต๊ะกลม["”]\s*ทำลายการ์ด\s*1\s*ใบ\s*บนสนามฝ่ายตรงข้าม/.test(summoned.card.mainEffect ?? '');
      if (
        isTristan &&
        !isAvatarLockedByArthurThisTurn(next, owner.id, summoned) &&
        !next.pendingModalChoice
      ) {
        const oppFieldCards: Array<{ card: CardInstance; label: string }> = [];
        for (const oppId of next.playerOrder) {
          if (oppId === owner.id) continue;
          const opp = next.players[oppId];
          if (!opp) continue;
          for (const av of opp.avatarZone) {
            oppFieldCards.push({ card: av, label: `${av.card.name} (Avatar)` });
            for (const att of av.attachedInstances) {
              oppFieldCards.push({ card: att, label: `${att.card.name} (สวมใส่บน ${av.card.name})` });
            }
          }
          for (const con of opp.constructZone) {
            oppFieldCards.push({ card: con, label: `${con.card.name} (Construct)` });
          }
          for (const mz of opp.magicZone) {
            oppFieldCards.push({ card: mz, label: `${mz.card.name} (Magic Zone)` });
          }
        }
        if (next.landMagicZone && next.landMagicZone.controllerId !== owner.id) {
          oppFieldCards.push({ card: next.landMagicZone, label: `${next.landMagicZone.card.name} (Land Magic)` });
        }
        if (oppFieldCards.length > 0) {
          const modalRev = (initial.stateRevision ?? 0) + 1;
          const optionCardIds: Record<number, string> = {};
          const options = oppFieldCards.map((entry, idx) => {
            const optionIndex = idx + 1;
            optionCardIds[optionIndex] = entry.card.instanceId;
            return { index: optionIndex, label: `ทำลาย "${entry.label}"`, legal: true };
          });
          next = {
            ...next,
            pendingModalChoice: {
              kind: 'BT05_004_TRISTAN_DESTROY',
              playerId: owner.id,
              actorId: continuation.actorId,
              authorizedViewerId: owner.id,
              sourceCardInstanceId: summoned.instanceId,
              sourceCardName: summoned.card.name,
              promptLabel: `${summoned.card.name}: ถูกอัญเชิญด้วยความสามารถของ Avatar "อัศวินโต๊ะกลม" — เลือกทำลายการ์ด 1 ใบ บนสนามฝ่ายตรงข้าม`,
              options,
              optionCardIds,
              expectedRevision: modalRev
            }
          };
        }
      }
    }
  }
  if (continuation?.kind === 'RM01_006_ARTHUR_STEP2_SUMMON' && selectedIds.length === 2) {
    const owner = next.players[continuation.playerId];
    if (owner) {
      const legalKnights = owner.deck.filter(card =>
        card.card.type === 'Avatar' &&
        cardMatchesName(card, 'อัศวินโต๊ะกลม', false) &&
        validateAvatarZone({ avatarZone: [...owner.avatarZone, card] }) === null
      );
      if (legalKnights.length > 0) {
        const step2Rev = (initial.stateRevision ?? 0) + 1;
        next = {
          ...next,
          pendingDeckChoice: {
            kind: 'SEARCH',
            deckOwnerId: continuation.playerId,
            actorId: continuation.actorId,
            authorizedViewerId: continuation.actorId,
            candidateInstanceIds: legalKnights.map(c => c.instanceId),
            minSelect: 1,
            maxSelect: 1,
            destination: 'avatarZone',
            unselectedDeckPosition: 'shuffle',
            scoutSourceName: `${continuation.sourceCardName} (ขั้น 2/2: เลือก Avatar "อัศวินโต๊ะกลม" 1 ใบอัญเชิญ)`,
            expectedRevision: step2Rev
          },
          pendingChoiceContinuation: {
            kind: 'RM01_006_ARTHUR_POST_SUMMON',
            actorId: continuation.actorId,
            playerId: continuation.playerId,
            sourceCardName: continuation.sourceCardName
          }
        };
      }
    }
  }
  if (continuation?.kind === 'RM01_006_ARTHUR_POST_SUMMON' && selectedIds.length === 1) {
    const summonedId = selectedIds[0];
    const owner = next.players[continuation.playerId];
    const summoned = owner?.avatarZone.find(av => av.instanceId === summonedId);
    if (owner && summoned) {
      const lockedName = (summoned.nameOverride ?? summoned.card.name).trim();
      next = {
        ...next,
        players: {
          ...next.players,
          [owner.id]: {
            ...owner,
            arthurLockedAvatarNamesUntilTurn: {
              ...(owner.arthurLockedAvatarNamesUntilTurn ?? {}),
              [lockedName]: next.turnNumber
            },
            avatarZone: owner.avatarZone.map(av =>
              av.instanceId === summonedId
                ? { ...av, summonedByCardName: continuation.sourceCardName, summonedByCardType: 'Avatar' as const }
                : av
            )
          }
        },
        eventLog: [
          ...next.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${continuation.sourceCardName}: อัญเชิญ "${summoned.card.name}" จาก Deck — จนกว่าจะจบเทิร์นนี้ Avatar ฝ่ายเราชื่อ "${lockedName}" จะไม่สามารถสั่งโจมตีและใช้ความสามารถได้`,
            actorId: continuation.actorId
          }
        ]
      };
    }
  }
  if (pending.kind === 'SCOUT' && pending.scoutSourceName === 'สุวรรณ') {
    const ownerDeck = next.players[pending.deckOwnerId]?.deck ?? [];
    const scoutedMephisto = unselected
      .map(id => ownerDeck.find(card => card.instanceId === id))
      .find(card => card && /ถ้าการ์ดใบนี้\s*ถูก\s*สอดแนม\s*ด้วย\s*ความสามารถของ\s*["“]สุวรรณ["”]\s*:\s*สามารถนำการ์ดใบนี้ขึ้นมือได้/.test(card.card.mainEffect ?? ''));
    if (scoutedMephisto && !next.pendingModalChoice) {
      const modalRev = (initial.stateRevision ?? 0) + 1;
      next = {
        ...next,
        pendingModalChoice: {
          kind: 'KD02_001_SCOUT',
          playerId: pending.deckOwnerId,
          actorId: pending.actorId,
          authorizedViewerId: pending.deckOwnerId,
          sourceCardInstanceId: scoutedMephisto.instanceId,
          sourceCardName: scoutedMephisto.card.name,
          promptLabel: `ถูกสอดแนมด้วย "สุวรรณ": นำ ${scoutedMephisto.card.name} ขึ้นมือหรือไม่?`,
          options: [
            { index: 1, label: `นำ "${scoutedMephisto.card.name}" ขึ้นมือ`, legal: true },
            { index: 2, label: 'ไม่นำขึ้นมือ (ไว้ใต้ Deck)', legal: true }
          ],
          expectedRevision: modalRev
        }
      };
    }
  }
  if (options.commandId) {
    next = {
      ...next,
      processedCommandIds: [...(next.processedCommandIds ?? []), options.commandId].slice(-128)
    };
  }
  return recomputeContinuousEffects({ ...next, stateRevision: (initial.stateRevision ?? 0) + 1 });
}

export function resolveDeckChoice(
  state: GameState,
  viewerId: string,
  selectedInstanceIds: string[],
  expectedRevision: number,
  options: ResolveDeckChoiceOptions = {}
): DeckOperationResult {
  const pending = state.pendingDeckChoice;
  if (!pending || pending.authorizedViewerId !== viewerId) return { ok: false, state, reason: 'No authorized pending Deck choice' };
  if (!Number.isSafeInteger(expectedRevision) || pending.expectedRevision !== expectedRevision || state.stateRevision !== expectedRevision) {
    return { ok: false, state, reason: 'Stale Deck choice revision' };
  }
  if (options.commandId && state.processedCommandIds?.includes(options.commandId)) return { ok: false, state, reason: 'Duplicate Deck choice command' };
  if (!Array.isArray(selectedInstanceIds) || new Set(selectedInstanceIds).size !== selectedInstanceIds.length ||
    selectedInstanceIds.some(id => !pending.candidateInstanceIds.includes(id)) ||
    (pending.selectableInstanceIds && selectedInstanceIds.some(id => !pending.selectableInstanceIds!.includes(id))) ||
    selectedInstanceIds.length < pending.minSelect || selectedInstanceIds.length > pending.maxSelect) {
    return { ok: false, state, reason: 'Invalid Deck choice selection' };
  }
  const events: GameEvent[] = [];
  const transaction = runGameTransaction(state, draft => applyChoice(draft, pending, selectedInstanceIds, options, events), events, { allowPendingPlayerChoice: true });
  if (!transaction.ok) return failure(state, transaction);
  const deckOutPlayerId = state.players[pending.deckOwnerId].deck.length > 0 && transaction.state.players[pending.deckOwnerId].deck.length === 0
    ? pending.deckOwnerId
    : undefined;
  const winnerId = deckOutPlayerId && state.mode === 'DUEL' ? state.playerOrder.find(id => id !== deckOutPlayerId) : undefined;
  return { ok: true, state: transaction.state, deckOutPlayerId, winnerId, found: pending.kind === 'SEARCH' && selectedInstanceIds.length > 0 };
}

export function scoutCards(
  state: GameState,
  deckOwnerId: string,
  count: number,
  options: ScoutOptions = {}
): DeckOperationResult {
  if (!Number.isSafeInteger(count) || count < 0) return { ok: false, state, reason: 'Scout count must be a non-negative integer' };
  const owner = state.players[deckOwnerId];
  if (!owner) return { ok: false, state, reason: 'Deck owner does not exist' };
  if (state.pendingDeckChoice || state.pendingHellChoice || state.pendingModalChoice || state.pendingTopDeckGuess || state.pendingDeckSearchVerification || state.pendingEndPhaseDiscardPlayerId || state.reactionWindow) return { ok: false, state, reason: 'Another game action is pending' };
  if (options.expectedRevision !== undefined && options.expectedRevision !== state.stateRevision) return { ok: false, state, reason: 'Stale Scout revision' };
  const viewerId = options.viewerId ?? deckOwnerId;
  if (!state.players[viewerId]) return { ok: false, state, reason: 'Authorized viewer does not exist' };
  const rawScoutedCards = owner.deck.slice(0, count);
  const autoReturnToHandCards = options.scoutSourceIsMigraineAvatar
    ? rawScoutedCards.filter(isKd04012TheEnd)
    : [];
  const autoReturnIdSet = new Set(autoReturnToHandCards.map(c => c.instanceId));
  const candidates = rawScoutedCards
    .filter(card => !autoReturnIdSet.has(card.instanceId))
    .map(card => card.instanceId);
  const selectableInstanceIds = options.selectableInstanceIds
    ? candidates.filter(id => options.selectableInstanceIds!.includes(id))
    : undefined;
  const selectableCount = selectableInstanceIds ? selectableInstanceIds.length : candidates.length;
  const hasExplicitDestination = options.destination !== undefined;
  const destination = options.destination ?? 'deck';
  const rawMin = options.minSelect ?? 0;
  const rawMax = options.maxSelect ?? (hasExplicitDestination ? candidates.length : 0);
  if (!hasExplicitDestination && (options.minSelect !== undefined || options.maxSelect !== undefined || options.selectedDeckPosition ||
    options.unselectedDeckPosition || options.topOrderAllowed || options.bottomOrderAllowed || options.selectableInstanceIds)) return { ok: false, state, reason: 'Scout resolution requires an explicit effect destination' };
  if (!Number.isSafeInteger(rawMin) || !Number.isSafeInteger(rawMax) || rawMin < 0 || rawMax < rawMin) return { ok: false, state, reason: 'Invalid Scout selection limits' };
  const minSelect = Math.min(rawMin, selectableCount);
  const maxSelect = Math.min(rawMax, selectableCount);
  if (!Number.isSafeInteger(minSelect) || !Number.isSafeInteger(maxSelect) || minSelect < 0 || maxSelect < minSelect || maxSelect > selectableCount) return { ok: false, state, reason: 'Invalid Scout selection limits' };
  if (options.selectedDeckPosition && destination !== 'deck') return { ok: false, state, reason: 'Deck position only applies when Scout cards return to Deck' };
  if (options.topOrderAllowed && (destination !== 'deck' || options.selectedDeckPosition !== 'top')) return { ok: false, state, reason: 'Chosen top order requires an explicit top-Deck destination' };
  if (options.bottomOrderAllowed && options.unselectedDeckPosition !== 'bottom' && !(destination === 'deck' && options.selectedDeckPosition === 'bottom')) {
    return { ok: false, state, reason: 'Chosen bottom order requires an explicit bottom-Deck destination' };
  }
  const allScoutedIds = rawScoutedCards.map(card => card.instanceId);
  const events: GameEvent[] = [{ type: 'DECK_SCOUTED', deckOwnerId, viewerId, cardInstanceIds: allScoutedIds, eventId: eventId(state, `scout:${deckOwnerId}:${viewerId}`) }];

  // If every scouted card auto-returned to hand (e.g. KD04-012 was the only card scouted),
  // commit the move cleanly without opening an empty pendingDeckChoice.
  if (autoReturnToHandCards.length > 0 && candidates.length === 0) {
    const nextRev = (state.stateRevision ?? 0) + 1;
    const transaction = runGameTransaction(state, draft => {
      let next: GameState = draft;
      for (const returned of autoReturnToHandCards) {
        const destOwnerId = getOriginalOwnerId(returned);
        const moved = moveCardBetweenZones(next, {
          instanceId: returned.instanceId,
          actorId: viewerId,
          destination: 'hand',
          destinationPlayerId: destOwnerId,
          effectMove: true
        });
        if (!moved.ok) return null;
        next = {
          ...moved.state,
          eventLog: [
            ...moved.state.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `${returned.card.name}: ถูก สอดแนม ด้วย Avatar "ไมเกรน" — นำการ์ดใบนี้ขึ้นมือ`,
              actorId: destOwnerId
            }
          ]
        };
      }
      return recomputeContinuousEffects({ ...next, stateRevision: nextRev });
    }, events);
    if (!transaction.ok) return failure(state, transaction);
    return { ok: true, state: transaction.state, choiceRequired: false };
  }

  const pending = makePendingChoice(state, {
    kind: 'SCOUT', deckOwnerId, actorId: viewerId, authorizedViewerId: viewerId,
    candidateInstanceIds: candidates,
    ...(selectableInstanceIds !== undefined ? { selectableInstanceIds } : {}),
    ...(options.scoutSourceName ? { scoutSourceName: options.scoutSourceName } : {}),
    minSelect, maxSelect,
    destination: options.destination ?? 'deck',
    selectedDeckPosition: options.selectedDeckPosition,
    unselectedDeckPosition: options.unselectedDeckPosition ?? 'shuffle',
    topOrderAllowed: options.topOrderAllowed,
    ...(options.bottomOrderAllowed ? { bottomOrderAllowed: true } : {})
  });
  const transaction = runGameTransaction(state, draft => {
    let next: GameState = draft;
    for (const returned of autoReturnToHandCards) {
      const destOwnerId = getOriginalOwnerId(returned);
      const moved = moveCardBetweenZones(next, {
        instanceId: returned.instanceId,
        actorId: viewerId,
        destination: 'hand',
        destinationPlayerId: destOwnerId,
        effectMove: true
      });
      if (!moved.ok) return null;
      next = {
        ...moved.state,
        eventLog: [
          ...moved.state.eventLog,
          {
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${returned.card.name}: ถูก สอดแนม ด้วย Avatar "ไมเกรน" — นำการ์ดใบนี้ขึ้นมือ`,
            actorId: destOwnerId
          }
        ]
      };
    }
    return {
      ...next,
      stateRevision: pending.expectedRevision,
      pendingDeckChoice: pending
    };
  }, events);
  if (!transaction.ok) return failure(state, transaction);
  if (options.selectedInstanceIds) {
    const resolved = resolveDeckChoice(transaction.state, viewerId, options.selectedInstanceIds, pending.expectedRevision, options);
    return resolved.ok ? resolved : { ...resolved, state };
  }
  return { ok: true, state: transaction.state, choiceRequired: true };
}

export function searchDeck(
  state: GameState,
  deckOwnerId: string,
  criteria: DeckSearchCriteria,
  options: SearchOptions = {}
): DeckOperationResult {
  const owner = state.players[deckOwnerId];
  if (!owner) return { ok: false, state, reason: 'Deck owner does not exist' };
  if (state.pendingDeckChoice || state.pendingHellChoice || state.pendingModalChoice || state.pendingDeckSearchVerification || state.pendingEndPhaseDiscardPlayerId || (state.reactionWindow && !options.allowDuringReaction)) return { ok: false, state, reason: 'Another game action is pending' };
  if (options.expectedRevision !== undefined && options.expectedRevision !== state.stateRevision) return { ok: false, state, reason: 'Stale Search revision' };
  if (!Number.isSafeInteger(options.selectCount ?? 1) || (options.selectCount ?? 1) < 1) return { ok: false, state, reason: 'Search count must be a positive integer' };
  const actorId = options.actorId ?? deckOwnerId;
  const authorizedViewerId = options.authorizedViewerId ?? actorId;
  if (!state.players[actorId] || !state.players[authorizedViewerId]) return { ok: false, state, reason: 'Search actor or authorized viewer does not exist' };
  const count = options.selectCount ?? 1;
  if ((criteria.minCost !== undefined && (!Number.isFinite(criteria.minCost) || criteria.minCost < 0)) ||
    (criteria.maxCost !== undefined && (!Number.isFinite(criteria.maxCost) || criteria.maxCost < 0)) ||
    (criteria.minCost !== undefined && criteria.maxCost !== undefined && criteria.minCost > criteria.maxCost)) {
    return { ok: false, state, reason: 'Invalid Deck Search criteria' };
  }
  let candidates: string[];
  try {
    candidates = owner.deck.filter(instance => criteriaMatch(instance.card, instance, criteria)).map(card => card.instanceId);
  } catch (error) {
    return { ok: false, state, reason: error instanceof Error ? error.message : 'Deck Search predicate failed' };
  }
  const destination = options.destination ?? 'hand';
  const events: GameEvent[] = [];
  // Fewer matches than requested is not an error for a manual Deck Search:
  // the Deck may simply not hold enough eligible cards, so the selection is
  // clamped to what matched instead of cancelling the whole override queue.
  const selectCount = Math.min(count, candidates.length);
  const pending = makePendingChoice(state, {
    kind: 'SEARCH', deckOwnerId, actorId, authorizedViewerId,
    candidateInstanceIds: candidates, minSelect: selectCount, maxSelect: selectCount,
    destination, unselectedDeckPosition: 'shuffle'
  });

  if (candidates.length === 0) {
    const verifierPlayerIds = state.playerOrder.filter(id => id !== actorId);
    if (verifierPlayerIds.length === 0) return { ok: false, state, reason: 'A second player is required to verify an empty search' };
    const transaction = runGameTransaction(state, draft => {
      if (draft.pendingDeckChoice || draft.pendingHellChoice || draft.pendingModalChoice || draft.pendingDeckSearchVerification || draft.pendingEndPhaseDiscardPlayerId || (draft.reactionWindow && !options.allowDuringReaction)) return null;
      const next = shuffleInside(draft, deckOwnerId, options, events);
      if (!next) return null;
      events.push({ type: 'DECK_SEARCHED', deckOwnerId, actorId, destination, found: false, eventId: eventId(next, `search:${deckOwnerId}:none`) });
      return {
        ...next,
        pendingDeckSearchVerification: {
          deckOwnerId,
          searcherId: actorId,
          verifierPlayerIds,
          expectedRevision: next.stateRevision ?? 0
        }
      };
    }, events);
    if (!transaction.ok) return failure(state, transaction);
    return { ok: true, state: transaction.state, found: false, verificationRequired: true };
  }

  const selectedIds = options.selectedInstanceIds ?? (candidates.length === selectCount ? candidates : undefined);
  if (selectedIds) {
    const transaction = runGameTransaction(state, draft => {
      if (draft.pendingDeckChoice || draft.pendingHellChoice || draft.pendingModalChoice || draft.pendingDeckSearchVerification || draft.pendingEndPhaseDiscardPlayerId || (draft.reactionWindow && !options.allowDuringReaction)) return null;
      const staged = { ...draft, pendingDeckChoice: pending, stateRevision: pending.expectedRevision };
      return applyChoice(staged, pending, selectedIds, { seed: options.seed, random: options.random, commandId: options.commandId }, events);
    }, events);
    if (!transaction.ok) return failure(state, transaction);
    const deckOutPlayerId = state.players[deckOwnerId].deck.length > 0 && transaction.state.players[deckOwnerId].deck.length === 0
      ? deckOwnerId
      : undefined;
    const winnerId = deckOutPlayerId && state.mode === 'DUEL' ? state.playerOrder.find(id => id !== deckOutPlayerId) : undefined;
    return { ok: true, state: transaction.state, found: true, deckOutPlayerId, winnerId };
  }

  const transaction = runGameTransaction(state, draft => ({
    ...draft,
    stateRevision: pending.expectedRevision,
    pendingDeckChoice: pending
  }), events);
  return transaction.ok ? { ok: true, state: transaction.state, choiceRequired: true } : failure(state, transaction);
}

export function confirmNoSearchTarget(
  state: GameState,
  verifierId: string,
  expectedRevision: number,
  commandId: string
): DeckOperationResult {
  const pending = state.pendingDeckSearchVerification;
  if (!pending) return { ok: false, state, reason: 'No Deck Search verification is pending' };
  if (!pending.verifierPlayerIds.includes(verifierId)) return { ok: false, state, reason: 'Player is not authorized to verify this search' };
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== pending.expectedRevision || expectedRevision !== state.stateRevision) {
    return { ok: false, state, reason: 'Stale Deck Search verification revision' };
  }
  if (!commandId || commandId.length > 128 || state.processedCommandIds?.includes(commandId)) {
    return { ok: false, state, reason: 'Invalid or duplicate Deck Search verification command' };
  }
  const events: GameEvent[] = [{
    type: 'DECK_SEARCH_VERIFIED', deckOwnerId: pending.deckOwnerId, searcherId: pending.searcherId,
    verifierId, eventId: eventId(state, `search-verified:${commandId}`)
  }];
  const transaction = runGameTransaction(state, draft => ({
    ...draft,
    pendingDeckSearchVerification: undefined,
    stateRevision: expectedRevision + 1,
    processedCommandIds: [...(draft.processedCommandIds ?? []), commandId].slice(-128)
  }), events, { allowPendingPlayerChoice: true });
  return failure(state, transaction);
}
