import { recomputeContinuousEffects } from './continuousEffects';
import { createSeededRandom } from './deckOperations';
import { checkModificationEquip } from './equipLegality';
import { appendGameEvents, type GameEvent } from './gameEvents';
import { getOriginalOwnerId, normalizeCardNameText, validateAvatarSummonRules } from './gameRules';
import { calculateNetPower } from './layers';
import type { CardInstance, GameState } from './types';

/**
 * Matches Hero Weapon Modification Magic cards ("อาวุธหุ่นนักรบผู้กล้า" / "อาวุธนักรบผู้กล้า" e.g. KD04-014).
 */
export function isHeroWeaponModification(card: CardInstance): boolean {
  if (card.card.type !== 'Magic' || card.card.subtype !== 'Modification') return false;
  const name = card.nameOverride ?? card.card.name;
  return name.includes('อาวุธหุ่นนักรบผู้กล้า') || name.includes('อาวุธนักรบผู้กล้า');
}

/**
 * Matches exact "หุ่นนักรบผู้กล้า : ไมเกรน" (KD04-003, BT03-004, FPRO-002, PRMO-078),
 * excluding other Migraine variants (โปรโตไมเกรน, โพสโดรมไมเกรน, อีวิลไมเกรน, คริติคอล ไมเกรน).
 */
export function isExactMigraineAvatar(card: CardInstance): boolean {
  if (card.card.type !== 'Avatar') return false;
  const normalized = normalizeCardNameText(card.nameOverride ?? card.card.name)
    .replace(/:/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized === 'หุ่นนักรบผู้กล้า ไมเกรน';
}

/**
 * Matches KD04-012 ("สุดยอดท่าไม้ตายผู้กล้า THE END") for Scout/Mill-to-hand hook.
 */
export function isKd04012TheEnd(card: Pick<CardInstance, 'card'>): boolean {
  return card.card.printId === 'KD04-012' ||
    /ถ้าการ์ดใบนี้ถูก\s*ธรณีสูบ\s*หรือ\s*สอดแนม\s*ด้วย\s*Avatar\s*["“]ไมเกรน["”]\s*:\s*นำการ์ดใบนี้ขึ้นมือ/.test(card.card.mainEffect ?? '');
}

/**
 * Deterministic Fisher-Yates shuffle using a dedicated seeded PRNG separate from global Math.random.
 */
export function shuffleCardsDeterministic<T>(cards: readonly T[], seedText: string): T[] {
  const result = [...cards];
  const random = createSeededRandom(seedText);
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/**
 * Finds eligible "ไมเกรน" Avatars in controller's Hell for CC03-004's Start-of-Battle-Phase evolution:
 * - Type Avatar, name includes "ไมเกรน", not the source instance itself
 * - Printed base POWER <= current net POWER of CC03-004
 * - Not banned from Hell-summon
 * - Passes validateAvatarSummonRules on the post-sacrifice board (after removing source CC03-004)
 */
export function findEligiblePostdromeBattleTargets(
  state: GameState,
  playerId: string,
  sourceAvatar: CardInstance
): { currentPower: number; candidates: CardInstance[] } {
  const player = state.players[playerId];
  const currentPower = calculateNetPower(sourceAvatar);
  if (!player || currentPower < 6) {
    return { currentPower, candidates: [] };
  }
  // Simulate post-sacrifice Avatar Zone so replacing source respects 4-Avatar cap & max-1 copy limits.
  const postSacrificeState: GameState = {
    ...state,
    players: {
      ...state.players,
      [playerId]: {
        ...player,
        avatarZone: player.avatarZone.filter(av => av.instanceId !== sourceAvatar.instanceId)
      }
    }
  };
  const candidates = player.hell.filter(card => {
    if (card.card.type !== 'Avatar') return false;
    if (card.instanceId === sourceAvatar.instanceId) return false;
    const name = card.nameOverride ?? card.card.name;
    if (!name.includes('ไมเกรน')) return false;
    if ((card.card.power ?? 0) > currentPower) return false;
    if (/Avatar\s*ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '')) return false;
    if (validateAvatarSummonRules(postSacrificeState, playerId, card, { fromZone: 'hell', viaSourceCardId: sourceAvatar.instanceId }) !== null) {
      return false;
    }
    return true;
  });
  return { currentPower, candidates };
}

export interface EvolveAvatarWithModTransferRequest {
  playerId: string;
  actorId: string;
  sourceAvatarId: string;
  targetSourceZone: 'deck' | 'hell';
  targetInstanceId: string;
  shuffleDeckAfter?: boolean;
  summonWithJuti?: boolean;
  /** When true, caller invokes the summoned Avatar's Juti directly (avoiding duplicate trigger-chain dispatch). */
  suppressAutoTriggerForSummon?: boolean;
  seedLabel: string;
  sourceAbilityName: string;
}

export interface EvolveAvatarWithModTransferResult {
  ok: true;
  state: GameState;
  summonedAvatar: CardInstance;
  transferredCount: number;
  droppedIllegalCount: number;
}

/**
 * Authoritative Evolution / Replacement-Summon + Modification Transfer primitive (Rulebook v3.2):
 * 1. Captures all `attachedInstances` on `sourceAvatar` BEFORE removing it from the field.
 * 2. Sends `sourceAvatar` cleanly to its original owner's Hell WITHOUT dropping its captured mods into Hell.
 * 3. Validates summon rules on the post-sacrifice board (reusing the vacated Avatar slot).
 * 4. Summons `target` from `deck` or `hell` into `avatarZone` (face-up, awake).
 * 5. Transfers every legal Modification directly onto `target.attachedInstances` preserving exact
 *    `instanceId` (and thus OPT trackers in `state.triggerUsage`), without firing duplicate `MAGIC_PLAYED`
 *    equip triggers; any transferred mod that cannot legally equip `target` moves cleanly to owner's Hell.
 * 6. Deterministically shuffles Deck when `shuffleDeckAfter` is true.
 * 7. Emits `AVATAR_SUMMONED` (and `DECK_SHUFFLED` if shuffled) and recalculates continuous effects.
 */
export function evolveAvatarWithModTransfer(
  state: GameState,
  request: EvolveAvatarWithModTransferRequest
): EvolveAvatarWithModTransferResult | { ok: false; reason: string } {
  const player = state.players[request.playerId];
  if (!player) return { ok: false, reason: 'Player not found' };

  const sourceAvatar = player.avatarZone.find(av => av.instanceId === request.sourceAvatarId);
  if (!sourceAvatar) return { ok: false, reason: 'Source Avatar is not in Avatar Zone' };

  const sourceList = request.targetSourceZone === 'deck' ? player.deck : player.hell;
  const targetCard = sourceList.find(card => card.instanceId === request.targetInstanceId);
  if (!targetCard || targetCard.card.type !== 'Avatar') {
    return { ok: false, reason: `Target Avatar not found in ${request.targetSourceZone}` };
  }

  // Build post-sacrifice Avatar Zone first so slot cap (4) and unique-name rules check accurately.
  const remainingAvatars = player.avatarZone.filter(av => av.instanceId !== sourceAvatar.instanceId);
  const postSacrificeCheckState: GameState = {
    ...state,
    players: {
      ...state.players,
      [request.playerId]: {
        ...player,
        avatarZone: remainingAvatars
      }
    }
  };
  const summonError = validateAvatarSummonRules(postSacrificeCheckState, request.playerId, targetCard, {
    fromZone: request.targetSourceZone,
    viaSourceCardId: sourceAvatar.instanceId
  });
  if (summonError) return { ok: false, reason: summonError };

  // Capture attached cards BEFORE sourceAvatar leaves field; preserve instanceId & owner metadata.
  const capturedAttachments: CardInstance[] = sourceAvatar.attachedInstances.map(att => ({
    ...att,
    controllerId: request.playerId,
    isFaceUp: true,
    isRested: false
  }));

  const summonedBase: CardInstance = {
    ...targetCard,
    controllerId: request.playerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: []
  };

  // Check equip legality on the newly evolved Avatar for each transferred Modification.
  const legalAttachments: CardInstance[] = [];
  const illegalAttachments: CardInstance[] = [];
  for (const mod of capturedAttachments) {
    const isOneForAll =
      mod.card.printId === 'BT11-068' ||
      /ทุกครั้งที่มีการเปลี่ยน\s*Avatar\s*ที่สวมใส่การ์ดใบนี้\s*ความสามารถ\s*POWER\s*\+1\s*จะถูกเพิ่มขึ้นอีก\s*1/.test(mod.card.mainEffect ?? '');
    if (mod.card.type === 'Magic' && mod.card.subtype === 'Modification') {
      const check = checkModificationEquip(mod.card, summonedBase.card, summonedBase, request.playerId);
      if (check.legal) {
        legalAttachments.push(
          isOneForAll ? { ...mod, oneForAllTransfers: (mod.oneForAllTransfers ?? 0) + 1 } : mod
        );
      } else {
        illegalAttachments.push({ ...mod, attachedInstances: [], layerModifiers: [], oneForAllTransfers: undefined });
      }
    } else {
      // Non-mod attached card (if any) transfers cleanly preserving instanceId
      legalAttachments.push(mod);
    }
  }

  const summonedAvatar: CardInstance = {
    ...summonedBase,
    attachedInstances: legalAttachments
  };

  const sourceOwnerId = getOriginalOwnerId(sourceAvatar);
  const detachedSourceForHell: CardInstance = {
    ...sourceAvatar,
    controllerId: sourceOwnerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: []
  };

  const nextPlayers = { ...state.players };
  // Remove target from deck or hell and replace source in avatarZone
  const nextDeckRaw = request.targetSourceZone === 'deck'
    ? player.deck.filter(card => card.instanceId !== targetCard.instanceId)
    : player.deck;
  const nextHellBase = request.targetSourceZone === 'hell'
    ? player.hell.filter(card => card.instanceId !== targetCard.instanceId)
    : player.hell;

  const events: GameEvent[] = [];
  let nextDeck = nextDeckRaw;
  if (request.shuffleDeckAfter) {
    const shuffleSeed = `${state.id}:${state.turnNumber}:${state.stateRevision ?? 0}:${state.gameEvents?.length ?? 0}:${request.seedLabel}:${request.playerId}`;
    nextDeck = shuffleCardsDeterministic(nextDeckRaw, shuffleSeed);
    events.push({
      type: 'DECK_SHUFFLED',
      playerId: request.playerId,
      cardCount: nextDeck.length,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${request.seedLabel}:shuffle:${request.playerId}`
    });
  }

  nextPlayers[request.playerId] = {
    ...player,
    deck: nextDeck,
    hell: nextHellBase,
    avatarZone: [...remainingAvatars, summonedAvatar],
    summonedAvatarNamesThisTurn: [
      ...(player.summonedAvatarNamesThisTurn ?? []),
      summonedAvatar.nameOverride ?? summonedAvatar.card.name
    ]
  };

  // Place detached source Avatar in its original owner's Hell
  nextPlayers[sourceOwnerId] = {
    ...nextPlayers[sourceOwnerId],
    hell: [...nextPlayers[sourceOwnerId].hell, detachedSourceForHell]
  };

  // Any transferred mod that is illegal on the new Avatar goes cleanly to its original owner's Hell
  for (const illegal of illegalAttachments) {
    const modOwnerId = getOriginalOwnerId(illegal);
    nextPlayers[modOwnerId] = {
      ...nextPlayers[modOwnerId],
      hell: [...nextPlayers[modOwnerId].hell, { ...illegal, controllerId: modOwnerId }]
    };
  }

  const summonEventId = `${state.id}:${state.gameEvents?.length ?? 0}:${request.seedLabel}:summon:${summonedAvatar.instanceId}`;
  events.push({
    type: 'AVATAR_SUMMONED',
    instanceId: summonedAvatar.instanceId,
    playerId: request.playerId,
    paidCost: Boolean(request.summonWithJuti),
    exactGemPaid: false,
    eventId: summonEventId
  });

  const transferSuffix = legalAttachments.length > 0
    ? ` และโอนย้ายการ์ดสวมใส่ ${legalAttachments.length} ใบ`
    : '';
  const shuffleSuffix = request.shuffleDeckAfter ? ' จากนั้นสับ Deck' : '';

  let nextState: GameState = {
    ...state,
    players: nextPlayers,
    ...(request.suppressAutoTriggerForSummon
      ? { processedTriggerEventIds: [...(state.processedTriggerEventIds ?? []), summonEventId] }
      : {}),
    eventLog: [
      ...state.eventLog,
      {
        timestamp: Date.now(),
        type: 'SUMMON',
        actorId: request.actorId,
        description: `${request.sourceAbilityName}: ส่ง "${sourceAvatar.card.name}" ลงนรก → อัญเชิญ${request.summonWithJuti ? ' จุติ' : ''} "${summonedAvatar.card.name}" จาก${request.targetSourceZone === 'deck' ? ' Deck' : 'นรก'}${transferSuffix}${shuffleSuffix}`
      }
    ]
  };

  nextState = appendGameEvents(nextState, events);
  nextState = recomputeContinuousEffects(nextState);

  return {
    ok: true,
    state: nextState,
    summonedAvatar,
    transferredCount: legalAttachments.length,
    droppedIllegalCount: illegalAttachments.length
  };
}
