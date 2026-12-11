import type { GameEvent } from './gameEvents';
import { appendGameEvents } from './gameEvents';
import { getOriginalOwnerId, getRemainingAvatarSlots, moveCardBetweenZones, validateAvatarZone } from './gameRules';
import { preventTargeting } from './prevention';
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

export interface Bt07027ResolutionOptions {
  preserveRevision?: boolean;
  eventsOut?: GameEvent[];
}

/**
 * Shared state-machine driver for BT07-027 ("พี่วัฒน์ BGN"):
 * 1) Every surviving player draws or discards to 5 cards in hand (interactive modal when > 5).
 * 2) Reveals all hands and sums printed GEM values per player.
 * 3) If a strictly unique player has the lowest total GEM, opens the 3-choice reward modal for that player.
 */
export function advanceBt07027Resolution(
  state: GameState,
  casterActorId: string,
  sourceCardInstanceId?: string,
  options: Bt07027ResolutionOptions = {}
): GameState {
  const eliminated = new Set(state.eliminatedPlayerIds ?? []);
  const surviving = state.playerOrder.filter(pid => !eliminated.has(pid));
  const startIdx = surviving.indexOf(casterActorId);
  const ordered = startIdx >= 0
    ? [...surviving.slice(startIdx), ...surviving.slice(0, startIdx)]
    : surviving;

  let next = state;

  for (const pid of ordered) {
    const currentPlayer = next.players[pid];
    if (!currentPlayer) continue;

    if (currentPlayer.hand.length < 5) {
      const toDraw = Math.min(5 - currentPlayer.hand.length, currentPlayer.deck.length);
      let drawnCount = 0;
      for (let i = 0; i < toDraw; i += 1) {
        const topCard = next.players[pid]?.deck[0];
        if (!topCard) break;
        const moved = moveCardBetweenZones(next, {
          instanceId: topCard.instanceId,
          actorId: pid,
          destination: 'hand',
          destinationPlayerId: pid,
          effectMove: true
        });
        if (!moved.ok) break;
        next = moved.state;
        drawnCount += 1;
      }
      if (drawnCount > 0) {
        next = {
          ...next,
          eventLog: [
            ...next.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT_RESOLVED',
              description: `พี่วัฒน์ BGN: ${next.players[pid].name} จั่วการ์ด ${drawnCount} ใบ (มือ ${next.players[pid].hand.length} ใบ)`,
              actorId: pid
            }
          ]
        };
      }
    }

    const afterDrawPlayer = next.players[pid];
    if (afterDrawPlayer && afterDrawPlayer.hand.length > 5) {
      const revision = options.preserveRevision
        ? (next.stateRevision ?? 0)
        : (next.stateRevision ?? 0) + 1;
      const optionCardIds: Record<number, string> = {};
      const discardOptions = afterDrawPlayer.hand.map((card, idx) => {
        const index = idx + 1;
        optionCardIds[index] = card.instanceId;
        return {
          index,
          label: `ทิ้ง "${card.nameOverride ?? card.card.name}" (GEM ${card.card.gem ?? 0})`,
          legal: true
        };
      });
      return {
        ...next,
        stateRevision: revision,
        pendingModalChoice: {
          kind: 'BT07_027_DISCARD_TO_5',
          playerId: pid,
          actorId: pid,
          authorizedViewerId: pid,
          ...(sourceCardInstanceId ? { sourceCardInstanceId } : {}),
          sourceCardName: 'พี่วัฒน์ BGN',
          deckTargetId: casterActorId,
          promptLabel: `พี่วัฒน์ BGN: ${afterDrawPlayer.name} เลือกทิ้งการ์ดบนมือ 1 ใบ (เหลืออีก ${afterDrawPlayer.hand.length - 5} ใบ จนมีมือ 5 ใบ)`,
          options: discardOptions,
          optionCardIds,
          expectedRevision: revision
        }
      };
    }
  }

  // Every surviving player now has <= 5 cards in hand: reveal hands & compare total GEM.
  const gemTotals = ordered.map(pid => {
    const p = next.players[pid];
    const totalGem = p.hand.reduce((sum, card) => sum + (card.card.gem ?? 0), 0);
    const handText = p.hand.length > 0
      ? p.hand.map(c => `${c.nameOverride ?? c.card.name}(${c.card.gem ?? 0})`).join(', ')
      : 'ไม่มีการ์ด';
    return { pid, name: p.name, totalGem, handText };
  });

  const revealSummary = gemTotals
    .map(entry => `${entry.name}: GEM รวม ${entry.totalGem} [${entry.handText}]`)
    .join(' | ');

  next = {
    ...next,
    eventLog: [
      ...next.eventLog,
      {
        timestamp: Date.now(),
        type: 'EFFECT_RESOLVED',
        description: `พี่วัฒน์ BGN แสดงการ์ดบนมือทุกคน — ${revealSummary}`,
        actorId: casterActorId
      }
    ]
  };

  if (gemTotals.length === 0) return next;
  const minGem = Math.min(...gemTotals.map(entry => entry.totalGem));
  const lowest = gemTotals.filter(entry => entry.totalGem === minGem);

  const emitResolved = (targetState: GameState, suffix: string): GameState => {
    const ev: GameEvent = {
      type: 'EFFECT_RESOLVED',
      actorId: casterActorId,
      effectKind: 'bt07_027_bgn_juti',
      eventId: `${targetState.id}:${(targetState.gameEvents?.length ?? 0) + (options.eventsOut?.length ?? 0)}:bt07-027:${suffix}`
    };
    if (options.eventsOut) {
      options.eventsOut.push(ev);
      return targetState;
    }
    return appendGameEvents(targetState, [ev]);
  };

  if (lowest.length !== 1) {
    next = {
      ...next,
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `พี่วัฒน์ BGN: ผลรวม GEM ต่ำสุดเท่ากัน (${minGem}) ไม่มีผู้เล่นได้รับสิทธิ์เลือกปฏิบัติ`,
          actorId: casterActorId
        }
      ]
    };
    return emitResolved(next, 'tie');
  }

  const winnerId = lowest[0].pid;
  const winner = next.players[winnerId];
  const opt1Legal = winner.deck.length > 0;
  const opt2Legal = winner.avatarZone.length > 0;
  const stealableOpponents = surviving
    .filter(pid => pid !== winnerId)
    .flatMap(pid => {
      const opp = next.players[pid];
      return (opp?.avatarZone ?? []).filter(av =>
        !av.controlChangeImmune &&
        !av.duoWithInstanceId &&
        !opp.avatarZone.some(other => other.duoWithInstanceId === av.instanceId) &&
        validateAvatarZone({ avatarZone: [...winner.avatarZone, av] }) === null &&
        !preventTargeting(next, winnerId, av.instanceId, 'Avatar').prevented
      );
    });
  const opt3Legal = getRemainingAvatarSlots(winner) > 0 && stealableOpponents.length > 0;

  if (!opt1Legal && !opt2Legal && !opt3Legal) {
    next = {
      ...next,
      eventLog: [
        ...next.eventLog,
        {
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `พี่วัฒน์ BGN: ${winner.name} มี GEM น้อยสุด (${minGem}) แต่ไม่มีตัวเลือกที่ปฏิบัติได้`,
          actorId: winnerId
        }
      ]
    };
    return emitResolved(next, 'no-legal-option');
  }

  const revision = options.preserveRevision
    ? (next.stateRevision ?? 0)
    : (next.stateRevision ?? 0) + 1;
  return {
    ...next,
    stateRevision: revision,
    pendingModalChoice: {
      kind: 'BT07_027_REWARD_CHOICE',
      playerId: winnerId,
      actorId: winnerId,
      authorizedViewerId: winnerId,
      ...(sourceCardInstanceId ? { sourceCardInstanceId } : {}),
      sourceCardName: 'พี่วัฒน์ BGN',
      promptLabel: `พี่วัฒน์ BGN (${winner.name} มีผลรวม GEM น้อยสุด ${minGem}): เลือกปฏิบัติ 1 อย่าง`,
      options: [
        {
          index: 1,
          label: '1) นำการ์ด 2 ใบ จากใต้ Deck เรา ขึ้นมือ',
          legal: opt1Legal,
          ...(opt1Legal ? {} : { unavailableReason: 'ไม่มีการ์ดใน Deck' })
        },
        {
          index: 2,
          label: '2) Avatar บน Avatar Zone ฝ่ายเราทุกใบ ณ ขณะนั้น POWER +2',
          legal: opt2Legal,
          ...(opt2Legal ? {} : { unavailableReason: 'ไม่มี Avatar บน Avatar Zone ฝ่ายเรา' })
        },
        {
          index: 3,
          label: '3) ควบคุม Avatar ฝ่ายตรงข้าม 1 ใบ จนจบ Draw Phase ถัดไปของเจ้าของ Avatar ใบนั้น',
          legal: opt3Legal,
          ...(opt3Legal ? {} : { unavailableReason: 'ไม่มี Avatar ฝ่ายตรงข้ามที่ควบคุมได้หรือช่องเต็ม' })
        }
      ],
      expectedRevision: revision
    }
  };
}

