import type { Card, CardInstance, GameState, PendingExitPrevention, PlayerState } from './types';
import { appendGameEvents, type GameEvent } from './gameEvents';
import { isCardAbilitiesBlanked, recomputeContinuousEffects } from './continuousEffects';
import { preventDestruction } from './prevention';
import { validateGemPayment, type GemPaymentOptions } from './gemPayment';
import { avatarHasColor, avatarHasSymbol, calculateEffectiveColor, calculateEffectiveCost, calculateEffectiveSymbol, cardMatchesDelimitedName, cardMatchesName, symbolMatches } from './layers';
import { abortCombatIfParticipantsMissing } from './combatEngine';
import { findDestructionReplacementCandidates, findMandatoryDestructionRedirect } from './replacement';

/**
 * Registered continuous Land Magic auras the engine fully implements. A Land Magic
 * card in this registry is VERIFIED_WORKING (AUTO): its aura is recomputed live on
 * every legality and payment check instead of being a one-shot effect.
 */
export interface LandMagicContinuousHook {
  printId: string;
  description: string;
}

export const REGISTERED_LAND_MAGIC_HOOKS: readonly LandMagicContinuousHook[] = [
  {
    printId: 'BT06-061',
    description: 'Avatar "แบงค์" ทุกใบบนมือ Cost -1 และ Gem ของ Avatar "แบงค์" ทุกใบบนมือ กลายเป็น Gem ไร้สี'
  }
];

export function getRegisteredLandMagicHook(card: Card): LandMagicContinuousHook | null {
  return REGISTERED_LAND_MAGIC_HOOKS.find(hook => hook.printId === card.printId) ?? null;
}

/** True while "สภาแบงค์" (BT06-061) is active in the shared Land Magic Zone (applies to all players per Rulebook p.2). */
export function isBankCouncilActive(state: Pick<GameState, 'landMagicZone'>, _playerId?: string): boolean {
  const land = state.landMagicZone;
  return !!land && land.card.printId === 'BT06-061';
}

/** 'Avatar "แบงค์" ทุกใบบนมือ' — any Avatar whose name contains แบงค์. */
export function isBankCouncilDiscountedAvatar(card: Card): boolean {
  return card.type === 'Avatar' && card.name.includes('แบงค์');
}

/** "ยานรายการ เถียงทันหน่วง" (BT07-072): Cost becomes 0 while "พี่หน่วง" is on our Avatar Zone. */
export function isTalkShowCostZero(state: Pick<GameState, 'players' | 'playerOrder'>, playerId: string, card: CardInstance): boolean {
  return card.card.printId === 'BT07-072' &&
    !!state.players[playerId]?.avatarZone.some(avatar => avatar.card.name.includes('พี่หน่วง'));
}

/** "ZeedZad Server" (BT10-074): Cost becomes 0 when controlling 2+ distinct-name "แก๊งขยะ" Avatars on Avatar Zone. */
export function isZeedZadCostZero(state: Pick<GameState, 'players' | 'playerOrder'>, playerId: string, card: CardInstance): boolean {
  const isZeedZad = card.card.printId === 'BT10-074' ||
    /ถ้าเรามี\s*["“]แก๊งขยะ["”]\s*ชื่อแตกต่างกัน\s*2\s*ใบหรือมากกว่า\s*อยู่บน\s*Avatar Zone\s*ฝ่ายเรา\s*Cost\s*ของการ์ดใบนี้จะเท่ากับ\s*0/.test(card.card.mainEffect ?? '');
  if (!isZeedZad) return false;
  const trashGangNames = new Set(
    (state.players[playerId]?.avatarZone ?? [])
      .filter(avatar => cardMatchesName(avatar, 'แก๊งขยะ', false))
      .map(avatar => normalizeCardNameText(getEffectiveCardName(avatar)).replace(/\s+/g, ' ').trim())
  );
  return trashGangNames.size >= 2;
}

/** Effective field name (e.g. "ข้ารับใช้ของ มนุษย์ดาว R18" override when relocated). */
export function getEffectiveCardName(card: Pick<CardInstance, 'card' | 'nameOverride'>): string {
  return card.nameOverride ?? card.card.name;
}

/** Normalizes known Thai spelling variants in printed card text (สักอย่าง <-> ซักอย่าง). */
export function normalizeCardNameText(text: string): string {
  return text.replace(/ซักอย่าง/g, 'สักอย่าง');
}

/** Checks whether "โรงบาล" (CC01-059) blocks using/summoning/attacking with this card name this turn. */
export function isHospitalRestrictedThisTurn(
  state: Pick<GameState, 'players' | 'turnNumber'>,
  playerId: string,
  cardName: string
): boolean {
  const map = state.players[playerId]?.hospitalRestrictedCardNamesThisTurn;
  if (!map) return false;
  const normalized = normalizeCardNameText(cardName);
  return map[cardName] === state.turnNumber || map[normalized] === state.turnNumber;
}

/** Validates player-level summon restrictions (e.g. BT09-018 emblem, CC01-059 โรงบาล turn lock, เครื่องบิน Super Air lock). */
export function validateAvatarSummonRules(
  state: Pick<GameState, 'players' | 'turnNumber'>,
  playerId: string,
  card: Pick<CardInstance, 'card' | 'nameOverride' | 'symbolOverride' | 'layerModifiers'> & { instanceId?: string; additionalNames?: string[] },
  options?: { fromZone?: 'hand' | 'hell' | 'deck' | 'magicZone'; viaSourceCardId?: string }
): string | null {
  const player = state.players[playerId];
  if (!player) return 'Player does not exist';
  const mainEffect = card.card.mainEffect ?? '';
  if (card.card.type === 'Avatar' &&
    /#\s*Avatar\s*ใบนี้ไม่สามารถ\s*อัญเชิญ\s*ได้\s*นอกจาก(?:จาก)?\s*ความสามารถ\s*ของ\s*Avatar\s*ใบนี้/.test(mainEffect) &&
    (!options?.viaSourceCardId || options.viaSourceCardId !== card.instanceId)) {
    return `#Avatar "${card.card.name}" ไม่สามารถอัญเชิญได้ นอกจากความสามารถของ Avatar ใบนี้`;
  }
  if (card.card.type === 'Avatar' &&
    options?.fromZone !== 'hell' && options?.fromZone !== 'deck' && options?.fromZone !== 'magicZone' &&
    /#\s*การ์ดใบนี้ไม่สามารถลงสนามจากบนมือได้/.test(mainEffect)) {
    return `#การ์ด "${card.card.name}" ไม่สามารถลงสนามจากบนมือได้`;
  }
  if (card.card.type === 'Avatar' && isHospitalRestrictedThisTurn(state, playerId, card.card.name)) {
    return `"${card.card.name}" ขึ้นมือจาก "โรงบาล" — ไม่สามารถอัญเชิญได้ในเทิร์นนี้`;
  }
  if (card.card.type === 'Avatar' && player.superAirOnlySummonUntilTurn === state.turnNumber) {
    const names = [getEffectiveCardName(card), ...(card.additionalNames ?? [])];
    if (!names.some(name => name.includes('Super Air'))) {
      return 'ผลของ "เครื่องบิน Super Air" จำกัดให้อัญเชิญได้แค่ Avatar "Super Air" เท่านั้นในเทิร์นนี้';
    }
  }
  const restriction = player.summonRestriction;
  if (restriction && card.card.type === 'Avatar') {
    if (card.card.color !== restriction.color || !avatarHasSymbol(card as CardInstance, restriction.symbol)) {
      return `ความสามารถ "คำสั่งเสีย" จำกัดให้อัญเชิญได้แค่ Avatar {symbol ${restriction.symbol}} สี${restriction.color} เท่านั้น`;
    }
  }
  return null;
}

/** Effective summon Cost of a hand card, applying active continuous Land Magic auras and emblem cost reductions. */
export function getEffectiveCost(
  state: Pick<GameState, 'landMagicZone' | 'players' | 'playerOrder'> & { turnNumber?: number },
  playerId: string,
  card: CardInstance,
  options: { magicZoneDiscount?: number } = {}
): number {
  const baseCost = card.card.cost ?? 0;
  let cost = baseCost;
  if (isBankCouncilActive(state, playerId) && isBankCouncilDiscountedAvatar(card.card)) {
    cost = Math.max(0, cost - 1);
  }
  if (isTalkShowCostZero(state, playerId, card) || isZeedZadCostZero(state, playerId, card)) {
    cost = 0;
  }
  const rules = state.players[playerId]?.costReductionRules ?? [];
  if (card.card.type === 'Avatar') {
    const normalizedName = normalizeCardNameText(card.card.name).replace(/\s+/g, ' ').trim();
    for (const rule of rules) {
      if (normalizedName.includes(normalizeCardNameText(rule.nameMatch))) {
        const floor = Math.min(cost, rule.minCost);
        cost = Math.max(floor, cost - rule.amount);
      }
    }
    const turnMods = state.players[playerId]?.handCostModifiersThisTurn ?? [];
    for (const mod of turnMods) {
      if (state.turnNumber !== undefined && mod.expiresTurnNumber < state.turnNumber) continue;
      const targetNorm = normalizeCardNameText(mod.nameIncludes).replace(/\s+/g, ' ').trim();
      const matched = mod.exactName
        ? normalizedName === targetNorm
        : cardMatchesName(card, mod.nameIncludes, false);
      if (matched) {
        cost = Math.max(0, cost + mod.delta);
      }
    }
    // BT12-007 ("นาย นักเวทย์"): Cost -1 while own Avatar Zone has "กุ่ย", and Cost -1 while own Avatar Zone has "ฮอล".
    const mainEffect = card.card.mainEffect ?? '';
    const ownAvatars = state.players[playerId]?.avatarZone ?? [];
    if (
      /ถ้าเรามี\s+Avatar\s*["“]กุ่ย["”]\s*อยู่บนสนาม\s+ค่า\s+Cost\s+ของการ์ดใบนี้บนมือ\s*-\s*1/u.test(mainEffect) &&
      ownAvatars.some(av => cardMatchesDelimitedName(av, 'กุ่ย'))
    ) {
      cost = Math.max(0, cost - 1);
    }
    if (
      /ถ้าเรามี\s+Avatar\s*["“]ฮอล["”]\s*อยู่บนสนาม\s+ค่า\s+Cost\s+ของการ์ดใบนี้บนมือ\s*-\s*1/u.test(mainEffect) &&
      ownAvatars.some(av => cardMatchesDelimitedName(av, 'ฮอล'))
    ) {
      cost = Math.max(0, cost - 1);
    }
  }
  if (options.magicZoneDiscount && options.magicZoneDiscount > 0) {
    cost = Math.max(0, cost - options.magicZoneDiscount);
  }
  return cost;
}

/** InstanceIds in hand whose Gem counts as ไร้สี (colorless) under an active Land Magic aura. */
export function getColorlessGemInstanceIds(
  state: Pick<GameState, 'landMagicZone'>,
  playerId: string,
  hand: readonly CardInstance[]
): Set<string> {
  if (!isBankCouncilActive(state, playerId)) return new Set();
  return new Set(hand.filter(card => isBankCouncilDiscountedAvatar(card.card)).map(card => card.instanceId));
}

export type PlayerZone = 'deck' | 'hand' | 'lifeDeck' | 'avatarZone' | 'constructZone' | 'magicZone' | 'hell' | 'darkDimension';

export function validateAvatarZone(player: Pick<PlayerState, 'avatarZone'>): string | null {
  const avatars = player.avatarZone.filter(card => card.card.type === 'Avatar').length;
  if (avatars > 4) return 'Avatar Zone limit is 4 Avatars';
  if (player.avatarZone.length > 6) return 'Avatar Zone limit is 6 total Avatars and Tokens';
  if (player.avatarZone.some(card => card.card.type !== 'Avatar' && card.card.type !== 'Token')) return 'Avatar Zone contains an invalid card type';
  for (const card of player.avatarZone) {
    const uniqueMatch = card.card.mainEffect?.match(/#\s*เราสามารถควบคุม\s*([^#\n]+?)\s*ใน\s*Avatar Zone\s*ได้เพียง\s*1\s*ใบเท่านั้น/);
    if (uniqueMatch?.[1]) {
      const targetName = normalizeCardNameText(uniqueMatch[1]);
      const copies = player.avatarZone.filter(other => normalizeCardNameText(getEffectiveCardName(other)) === targetName).length;
      if (copies > 1) return `สามารถควบคุม "${uniqueMatch[1].trim()}" ใน Avatar Zone ได้เพียง 1 ใบเท่านั้น`;
    }
  }
  return null;
}

/**
 * Remaining legal Avatar Zone slots for an incoming card (Rule Book 3.2 Board Area 1:
 * max 4 non-token Avatars, max 6 total cards including Tokens).
 */
export function getRemainingAvatarSlots(
  player: Pick<PlayerState, 'avatarZone'>,
  isToken = false
): number {
  const totalRemaining = Math.max(0, 6 - player.avatarZone.length);
  if (isToken) return totalRemaining;
  const avatarCount = player.avatarZone.filter(card => card.card.type === 'Avatar').length;
  return Math.min(totalRemaining, Math.max(0, 4 - avatarCount));
}

/**
 * Board slots of the Avatar Zone: 4 while only normal Avatars are in play,
 * 6 once Tokens are active (Rule Book 3.2 Board Area 1 — max 4 Avatars,
 * max 6 total including Tokens).
 */
export function getSummonSlotCount(player: Pick<PlayerState, 'avatarZone'>): number {
  return player.avatarZone.some(card => card.card.type === 'Token') ? 6 : 4;
}

/**
 * 1-based Avatar Zone slots the incoming card may legally occupy right now.
 * Slot `s` inserts the card at board position `s` (clamped to the current
 * card count), and every candidate placement must still satisfy both zone
 * limits before the slot is offered.
 */
export function getLegalSummonSlots(
  player: Pick<PlayerState, 'avatarZone'>,
  incoming: CardInstance
): number[] {
  const maxSlots = getSummonSlotCount(player);
  const slots: number[] = [];
  for (let slot = 1; slot <= maxSlots; slot += 1) {
    const insertAt = Math.min(slot - 1, player.avatarZone.length);
    const candidate = [
      ...player.avatarZone.slice(0, insertAt),
      incoming,
      ...player.avatarZone.slice(insertAt)
    ];
    if (validateAvatarZone({ avatarZone: candidate }) === null) slots.push(slot);
  }
  return slots;
}

/** Inserts a card into the Avatar Zone at a 1-based slot; `ok: false` when the slot is illegal. */
export function insertAvatarAtSlot(
  player: Pick<PlayerState, 'avatarZone'>,
  incoming: CardInstance,
  slotIndex: number
): { ok: boolean; avatarZone: CardInstance[]; reason?: string } {
  if (!Number.isSafeInteger(slotIndex) || slotIndex < 1) {
    return { ok: false, avatarZone: player.avatarZone, reason: 'Slot index must be a positive integer' };
  }
  if (!getLegalSummonSlots(player, incoming).includes(slotIndex)) {
    return { ok: false, avatarZone: player.avatarZone, reason: 'Slot is not a legal Avatar Zone slot for this summon' };
  }
  const insertAt = Math.min(slotIndex - 1, player.avatarZone.length);
  return {
    ok: true,
    avatarZone: [
      ...player.avatarZone.slice(0, insertAt),
      incoming,
      ...player.avatarZone.slice(insertAt)
    ]
  };
}

export function validateConstructZone(player: Pick<PlayerState, 'constructZone'>): string | null {
  const constructs = player.constructZone;
  if (constructs.length > 3) return 'Construct Zone limit is 3';
  const seenNames = new Set<string>();
  for (const card of constructs) {
    const allowsDuplicates = /สามารถมีการ์ดชื่อนี้ใน\s*Construct Zone\s*ได้สูงสุด\s*3\s*ใบ/.test(card.card.mainEffect ?? '');
    if (!allowsDuplicates && seenNames.has(card.card.name)) {
      return 'Construct names must be unique per player';
    }
    seenNames.add(card.card.name);
  }
  if (constructs.some(card => card.card.type !== 'Construct')) return 'Construct Zone contains a non-Construct card';
  return null;
}

export function normalizeSymbolText(symbol: string): string {
  return symbol.replace(/ฤ[าษ]ี/g, 'ฤาษี').trim();
}

export function isBt10057OneTwoTwo(card: Pick<Card, 'printId' | 'mainEffect'> | undefined): boolean {
  if (!card) return false;
  return (
    card.printId === 'BT10-057' ||
    card.printId.startsWith('BT10-057-') ||
    card.printId === 'PRMO-156' ||
    card.printId.startsWith('PRMO-156-') ||
    /ถ้าจะใช้การ์ดใบนี้จะต้องใช้เป็นใบแรกสุดของ\s*Main Phase\s*เท่านั้น/.test(card.mainEffect ?? '')
  );
}

/** True when player is locked by BT10-057 ("1 - 2 - 2") from moving cards from Deck to Hand via Avatar/Magic/Construct effects. */
export function isDeckToHandLockedByEffect(
  state: GameState,
  playerId: string,
  sourceCardType?: Card['type']
): boolean {
  const player = state.players[playerId];
  if (!player || (player.noDeckToHandLockOwnTurnsRemaining ?? 0) <= 0) return false;
  // Rule text explicitly blocks Avatar, Magic, and Construct effects; LIFE Card effects remain allowed.
  if (sourceCardType === 'Life') return false;
  return true;
}

/** True when RM01-006 / BT06-006 Arthur locked this Avatar name from attacking and using abilities this turn. */
export function isAvatarLockedByArthurThisTurn(
  state: GameState,
  playerId: string,
  card: Pick<CardInstance, 'card' | 'nameOverride'> | string
): boolean {
  const locked = state.players[playerId]?.arthurLockedAvatarNamesUntilTurn;
  if (!locked) return false;
  const name = typeof card === 'string'
    ? card.trim()
    : (card.nameOverride ?? card.card.name).trim();
  const lockTurn = locked[name];
  return lockTurn !== undefined && lockTurn >= state.turnNumber;
}

export function canUseMagicTypeThisTurn(
  player: Pick<PlayerState, 'usedMagicTypesThisTurn' | 'magicRuleOverrides' | 'extraNormalMagicUsesThisTurn'>,
  subtype: NonNullable<import('./types').MagicSubtype>,
  card?: Pick<CardInstance, 'card'> | Card
): boolean {
  if (subtype === 'Normal') {
    if (player.magicRuleOverrides?.unlimitedNormalMagic) return true;
    if (!player.usedMagicTypesThisTurn.has('Normal')) return true;
    const cardName = card ? ('card' in card ? card.card.name : card.name) : undefined;
    if (cardName) {
      const quota = player.magicRuleOverrides?.extraNormalMagicCardQuota?.[cardName] ?? 0;
      const used = player.extraNormalMagicUsesThisTurn?.[cardName] ?? 0;
      if (used < quota) return true;
    }
    return false;
  }
  return !player.usedMagicTypesThisTurn.has(subtype);
}

/**
 * Records a Magic card play against the player's per-turn Magic quotas.
 * When a Normal Magic matches an active card-specific extra quota (e.g. CC03-020 คุณโทนี่),
 * the bonus quota is consumed first so any play order works seamlessly.
 */
export function recordMagicTypeUsage(
  player: Pick<PlayerState, 'usedMagicTypesThisTurn' | 'magicRuleOverrides' | 'extraNormalMagicUsesThisTurn'>,
  subtype: NonNullable<import('./types').MagicSubtype>,
  card?: Pick<CardInstance, 'card'> | Card
): {
  usedMagicTypesThisTurn: Set<import('./types').MagicSubtype>;
  extraNormalMagicUsesThisTurn?: Record<string, number>;
} {
  const cardName = card ? ('card' in card ? card.card.name : card.name) : undefined;
  if (subtype === 'Normal' && cardName) {
    const quota = player.magicRuleOverrides?.extraNormalMagicCardQuota?.[cardName] ?? 0;
    const used = player.extraNormalMagicUsesThisTurn?.[cardName] ?? 0;
    if (quota > 0 && used < quota) {
      return {
        usedMagicTypesThisTurn: new Set(player.usedMagicTypesThisTurn),
        extraNormalMagicUsesThisTurn: {
          ...(player.extraNormalMagicUsesThisTurn ?? {}),
          [cardName]: used + 1
        }
      };
    }
  }
  return {
    usedMagicTypesThisTurn: new Set([...player.usedMagicTypesThisTurn, subtype]),
    ...(player.extraNormalMagicUsesThisTurn ? { extraNormalMagicUsesThisTurn: { ...player.extraNormalMagicUsesThisTurn } } : {})
  };
}

/** Rule Book 3.2 pp.10-11: ordinary, Modification and Land Magic are own-Main actions; all types share the once-per-turn limit. */
export function validateMagicPlay(
  state: GameState,
  playerId: string,
  subtype: NonNullable<import('./types').MagicSubtype>,
  convertedNormalToReact = false,
  card?: Pick<CardInstance, 'card' | 'symbolOverride' | 'layerModifiers'>
): string | null {
  const player = state.players[playerId];
  if (!player) return 'Player does not exist';
  const isTurnPlayer = state.playerOrder[state.currentTurnPlayerIndex] === playerId;
  const allowOppTurnSymbols = player.magicRuleOverrides?.allowOpponentTurnMagicSymbols ?? [];
  const cardSymbol = card
    ? normalizeSymbolText(calculateEffectiveSymbol(card as CardInstance) ?? card.card.symbol ?? '')
    : '';
  const hasOppTurnSymbolOverride =
    subtype !== 'React' &&
    !isTurnPlayer &&
    cardSymbol.length > 0 &&
    allowOppTurnSymbols.some(sym => cardSymbol.includes(normalizeSymbolText(sym)));

  if (!isTurnPlayer && subtype !== 'React' && !hasOppTurnSymbolOverride) {
    return 'Only the active player may play a Magic card';
  }
  if (state.pendingEndPhaseDiscardPlayerId) return 'End Phase discard selection is pending';
  if (state.pendingExitPrevention) return 'Exit-prevention choice is pending';
  if (state.pendingDestructionReplacement) return 'Destruction replacement choice is pending';
  if (state.pendingDeckChoice || state.pendingDeckSearchVerification) return 'A Deck operation choice is pending';
  if (state.pendingHellChoice) return 'A Hell recovery choice is pending';
  if (state.pendingModalChoice) return 'A Modal choice is pending';
  if (subtype === 'React') {
    if (player.reactMagicLockedTurn === state.turnNumber) {
      return 'ในเทิร์นนี้เราไม่สามารถใช้ React Magic ได้ (ผลจาก "คนรวย")';
    }
    if (convertedNormalToReact && (state.currentPhase !== 'BATTLE' || state.reactionWindow)) return 'Converted Normal Magic may only use React timing during your Battle Phase';
    if (!convertedNormalToReact && !state.reactionWindow) return 'React Magic requires a valid response window';
  } else {
    if (state.reactionWindow) return 'A card effect or reaction is currently resolving';
    if (hasOppTurnSymbolOverride) {
      if (state.currentPhase !== 'MAIN' && state.currentPhase !== 'BATTLE') {
        return `${subtype} Magic can only be played during opponent's Main or Battle Phase`;
      }
    } else if (state.currentPhase !== 'MAIN') {
      return `${subtype} Magic can only be played during your Main Phase`;
    }
  }
  if (!canUseMagicTypeThisTurn(player, subtype, card)) return `${subtype} Magic has already been used this turn`;
  if (card && /#\s*ไม่สามารถใช้การ์ดใบนี้ได้ในเทิร์นแรกสุดของเกม/.test(card.card.mainEffect ?? '') && state.turnNumber <= 1) {
    return 'ไม่สามารถใช้การ์ดใบนี้ได้ในเทิร์นแรกสุดของเกม';
  }
  if (card) {
    const requiredAvatarMatch = card.card.mainEffect?.match(/ใช้ได้เมื่อบน\s*Avatar Zone\s*ฝ่ายเรา\s*มี\s*["“]([^"”]+)["”]\s*อยู่เท่านั้น/);
    if (requiredAvatarMatch?.[1]) {
      const requiredName = requiredAvatarMatch[1].trim();
      if (!player.avatarZone.some(avatar => cardMatchesName(avatar, requiredName, false))) {
        return `ใช้ได้เมื่อบน Avatar Zone ฝ่ายเรามี "${requiredName}" อยู่เท่านั้น`;
      }
    }
  }
  if (card && /สามารถใช้การ์ดนี้ได้ถ้าในเทิร์นนี้เรายังไม่ได้อัญเชิญ\s*Avatar\s*หรือ\s*อัญเชิญแค่\s*Avatar\s*"Super Air"\s*เท่านั้น/.test(card.card.mainEffect ?? '')) {
    const summonedNames = player.summonedAvatarNamesThisTurn ?? [];
    if (summonedNames.some(name => !name.includes('Super Air'))) {
      return 'สามารถใช้ "เครื่องบิน Super Air" ได้เฉพาะเทิร์นที่ยังไม่ได้อัญเชิญ Avatar หรืออัญเชิญแค่ Avatar "Super Air" เท่านั้น';
    }
    if (getRemainingAvatarSlots(player) <= 0) {
      return 'Avatar Zone เต็ม ไม่สามารถอัญเชิญ "เครื่องบิน Super Air" ลงสนามได้';
    }
  }
  if (card && isBt10057OneTwoTwo(card.card)) {
    if (state.currentPhase !== 'MAIN') {
      return 'สามารถใช้ "1 - 2 - 2" ได้ในช่วง Main Phase เท่านั้น';
    }
    if (player.mainPhaseActionTakenOnTurn === state.turnNumber) {
      return 'ต้องใช้ "1 - 2 - 2" เป็นใบแรกสุดของ Main Phase เท่านั้น';
    }
  }
  if (card && (card.card.printId === 'CC03-042' || card.card.printId.startsWith('CC03-042-') ||
    /แสดงการ์ด\s*Avatar\s*จากบนมือ\s*2\s*ใบ\s*นำการ์ดที่แสดง\s*กลับเข้า\s*Deck/.test(card.card.mainEffect ?? ''))) {
    const handAvatarCount = player.hand.filter(c => c.card.type === 'Avatar').length;
    if (handAvatarCount < 2) {
      return 'ต้องมีการ์ด Avatar บนมืออย่างน้อย 2 ใบเพื่อใช้ "กฎการแลกเปลี่ยนที่เท่าเทียม"';
    }
  }
  // BT03-044 / KD03-013 ("เยี่ยวรดศาล"): requires own Avatar {symbol คน/มนุษย์} with Cost >= 3 on Avatar Zone.
  if (card && (card.card.printId === 'BT03-044' || card.card.printId.startsWith('BT03-044-') ||
    card.card.printId === 'KD03-013' || card.card.printId.startsWith('KD03-013-') ||
    /(?:เมื่อ|สามารถใช้การ์ดใบนี้ได้เมื่อ)\s*Avatar Zone\s*ฝ่ายเรามี\s*Avatar\s*\{\s*[Ss]ymbol\s+(?:คน|มนุษย์)\s*\}\s*ที่มี(?:ค่า)?\s*Cost\s*(?:เป็น|ตั้งแต่)\s*3/i.test(card.card.mainEffect ?? ''))) {
    const hasHumanCost3 = player.avatarZone.some(av =>
      avatarHasSymbol(av, 'คน') && calculateEffectiveCost(av) >= 3
    );
    if (!hasHumanCost3) {
      return 'ต้องมี Avatar {Symbol คน} ที่มีค่า Cost 3 ขึ้นไปบน Avatar Zone ฝ่ายเราเพื่อใช้ "เยี่ยวรดศาล"';
    }
    if (getRemainingAvatarSlots(player) <= 0) {
      return 'Avatar Zone เต็ม ไม่สามารถอัญเชิญ Avatar {Symbol ผี} จาก Deck ได้';
    }
  }
  // PRMO-059 / BT04-044 ("บีมมมมมมมมมม"): requires >= 1 OTHER card in hand to discard as cost and >= 1 opponent Avatar on field.
  if (card && (card.card.printId === 'PRMO-059' || card.card.printId.startsWith('PRMO-059-') ||
    card.card.printId === 'BT04-044' || card.card.printId.startsWith('BT04-044-') ||
    /^ทิ้งการ์ดบนมือ\s*1\s*ใบ\s*:\s*ทำลาย\s*Avatar\s*บนสนามฝ่ายตรงข้าม\s*1\s*ใบ$/.test((card.card.mainEffect ?? '').trim()))) {
    const cardInstanceId = 'instanceId' in card ? (card as CardInstance).instanceId : undefined;
    const otherHandCount = player.hand.filter(c => !cardInstanceId || c.instanceId !== cardInstanceId).length;
    if (otherHandCount < 1) {
      return 'ต้องมีการ์ดบนมือใบอื่นอย่างน้อย 1 ใบเพื่อทิ้งเป็น Cost ของ "บีมมมมมมมมมม"';
    }
    const hasOpponentAvatar = state.playerOrder.some(
      pid => pid !== playerId && !(state.eliminatedPlayerIds ?? []).includes(pid) && (state.players[pid]?.avatarZone.length ?? 0) > 0
    );
    if (!hasOpponentAvatar) {
      return 'ไม่มี Avatar บนสนามฝ่ายตรงข้ามให้ทำลาย';
    }
  }
  if (card) {
    const treasureLimitError = validateSacredTreasureControlLimit(state, playerId, card);
    if (treasureLimitError) return treasureLimitError;
  }
  return null;
}

/** Counts controlled "สมบัติศักดิ์สิทธิ์" cards across Magic Zone and attached Modifications on Avatar Zone. */
export function countControlledSacredTreasures(
  player: Pick<PlayerState, 'magicZone' | 'avatarZone'>,
  excludeInstanceId?: string
): number {
  let count = 0;
  for (const m of player.magicZone) {
    if (excludeInstanceId && m.instanceId === excludeInstanceId) continue;
    if (cardMatchesName(m, 'สมบัติศักดิ์สิทธิ์', false)) count += 1;
  }
  for (const av of player.avatarZone) {
    for (const att of av.attachedInstances ?? []) {
      if (excludeInstanceId && att.instanceId === excludeInstanceId) continue;
      if (cardMatchesName(att, 'สมบัติศักดิ์สิทธิ์', false)) count += 1;
    }
  }
  return count;
}

/** Enforces `#สามารถควบคุม "สมบัติศักดิ์สิทธิ์" ได้สูงสุด 2 ใบใน Magic Zone` (BT12-068 / Sacred Treasure rule). */
export function validateSacredTreasureControlLimit(
  state: Pick<GameState, 'players'>,
  playerId: string,
  card: Pick<CardInstance, 'card' | 'layerModifiers' | 'symbolOverride'> & { instanceId?: string; nameOverride?: string } | Card
): string | null {
  const player = state.players[playerId];
  if (!player) return null;
  const isInstance = 'card' in card;
  const rawCard = isInstance ? card.card : card;
  const matchesTreasure = isInstance
    ? ('ownerId' in card ? cardMatchesName(card as CardInstance, 'สมบัติศักดิ์สิทธิ์', false) : (card.nameOverride ?? rawCard.name).includes('สมบัติศักดิ์สิทธิ์'))
    : rawCard.name.includes('สมบัติศักดิ์สิทธิ์');
  if (!matchesTreasure) return null;
  const hasLimitRule = /#\s*สามารถควบคุม\s*["“]สมบัติศักดิ์สิทธิ์["”]\s*ได้สูงสุด\s*2\s*ใบ/.test(rawCard.mainEffect ?? '') ||
    rawCard.subtype === 'Modification';
  if (!hasLimitRule) return null;
  const existing = countControlledSacredTreasures(player, isInstance ? card.instanceId : undefined);
  if (existing >= 2) {
    return 'สามารถควบคุม "สมบัติศักดิ์สิทธิ์" ได้สูงสุด 2 ใบใน Magic Zone เท่านั้น';
  }
  return null;
}

function seededShuffleCards(cards: CardInstance[], seedText: string): CardInstance[] {
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  let stateVal = hash >>> 0 || 1;
  const nextRand = () => {
    stateVal = (stateVal + 0x6D2B79F5) | 0;
    let t = Math.imul(stateVal ^ (stateVal >>> 15), 1 | stateVal);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const copy = [...cards];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** Deterministic seeded d6 roll (1..6) using FNV-1a + Mulberry32 for Host/Guest parity and exact replays. */
export function rollDeterministicD6(seedText: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  let stateVal = hash >>> 0 || 1;
  stateVal = (stateVal + 0x6D2B79F5) | 0;
  let t = Math.imul(stateVal ^ (stateVal >>> 15), 1 | stateVal);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  const normalized = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return Math.floor(normalized * 6) + 1;
}

/** Rule Book 3.2 pp.20-21: A player is Critical ("สาหัส") ONLY when 0 face-down LIFE remain (all LIFE cards are face-up). */
export function isPlayerInCriticalState(player: Pick<PlayerState, 'isCritical' | 'lifeDeck'> | undefined): boolean {
  if (!player) return false;
  if (player.lifeDeck.length > 0) {
    return player.lifeDeck.every(card => card.isFaceUp);
  }
  return Boolean(player.isCritical);
}

/** Checks whether a player has already used a match-scoped once-per-game card ability (e.g. BT11-024). */
export function hasUsedOncePerGame(state: GameState, playerId: string, cardKey: string): boolean {
  return Boolean(state.usedOncePerGameCards?.[playerId]?.includes(cardKey));
}

/** Returns an updated `usedOncePerGameCards` map recording `cardKey` for `playerId`. */
export function recordOncePerGameUsage(
  state: GameState,
  playerId: string,
  cardKey: string
): Record<string, string[]> {
  const existing = state.usedOncePerGameCards ?? {};
  const list = existing[playerId] ?? [];
  if (list.includes(cardKey)) return existing;
  return {
    ...existing,
    [playerId]: [...list, cardKey]
  };
}

function validateCardMechanics(card: CardInstance): string | null {
  if (card.continuousEffects?.some(effect => ![1, 2].includes(effect.layer) || !Number.isFinite(effect.powerMod))) return `${card.instanceId}: Invalid continuous effect`;
  if (card.preventionShields?.some(shield => !shield.id || !['DAMAGE', 'DESTRUCTION', 'TARGETING'].includes(shield.kind) ||
    (shield.amount !== undefined && (!Number.isFinite(shield.amount) || shield.amount <= 0)) ||
    (shield.usesRemaining !== undefined && (!Number.isSafeInteger(shield.usesRemaining) || shield.usesRemaining < 0)))) return `${card.instanceId}: Invalid prevention shield`;
  return null;
}

export function validateGameState(state: GameState): string | null {
  if (state.stateRevision !== undefined && (!Number.isSafeInteger(state.stateRevision) || state.stateRevision < 0)) return 'Invalid game state revision';
  if (state.processedCommandIds !== undefined && (!Array.isArray(state.processedCommandIds) ||
    state.processedCommandIds.some(id => typeof id !== 'string') || new Set(state.processedCommandIds).size !== state.processedCommandIds.length)) {
    return 'Invalid processed command identifiers';
  }
  const seen = new Set<string>();
  for (const [playerId, player] of Object.entries(state.players)) {
    if (!(player.usedMagicTypesThisTurn instanceof Set) || [...player.usedMagicTypesThisTurn].some(type => !['Normal', 'Modification', 'React', 'Land'].includes(type))) {
      return `${playerId}: Invalid used Magic type state`;
    }
    if (player.preventionShields?.some(shield => !shield.id || !['DAMAGE', 'DESTRUCTION', 'TARGETING'].includes(shield.kind) ||
      (shield.amount !== undefined && (!Number.isFinite(shield.amount) || shield.amount <= 0)) ||
      (shield.usesRemaining !== undefined && (!Number.isSafeInteger(shield.usesRemaining) || shield.usesRemaining < 0)))) return `${playerId}: Invalid prevention shield`;
    const avatarError = validateAvatarZone(player);
    if (avatarError) return `${playerId}: ${avatarError}`;
    const constructError = validateConstructZone(player);
    if (constructError) return `${playerId}: ${constructError}`;
    for (const zone of ['deck', 'hand', 'lifeDeck', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'] as const) {
      for (const card of player[zone]) {
        if (zone === 'avatarZone' && card.controllerId !== playerId) return `${card.instanceId}: Avatar Zone does not match its controller`;
        const pending = [card];
        while (pending.length > 0) {
          const current = pending.pop()!;
          if (seen.has(current.instanceId)) return `Duplicate card instance: ${current.instanceId}`;
          if (current.originalOwnerId !== undefined && !state.players[current.originalOwnerId]) return `${current.instanceId}: Original owner does not exist`;
          const mechanicsError = validateCardMechanics(current);
          if (mechanicsError) return mechanicsError;
          seen.add(current.instanceId);
          pending.push(...current.attachedInstances);
        }
      }
    }
  }
  if (state.landMagicZone) {
    const pending = [state.landMagicZone];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (seen.has(current.instanceId)) return `Duplicate card instance: ${current.instanceId}`;
      const mechanicsError = validateCardMechanics(current);
      if (mechanicsError) return mechanicsError;
      seen.add(current.instanceId);
      pending.push(...current.attachedInstances);
    }
  }
  if (state.ruleMode !== undefined && !['HYBRID', 'AUTO_STRICT'].includes(state.ruleMode)) return 'Invalid room rule mode';
  if ([state.pendingDeckChoice, state.pendingHellChoice, state.pendingModalChoice, state.pendingDeckSearchVerification, state.pendingEndPhaseDiscardPlayerId, state.pendingExitPrevention, state.pendingDestructionReplacement, state.pendingManualOverride].filter(Boolean).length > 1) return 'Only one pending player choice is allowed';
  if (state.pendingManualOverride) {
    const pending = state.pendingManualOverride;
    const action = pending.action;
    const manualDeckCriteriaValid = (criteria: unknown): boolean => {
      if (criteria === undefined || criteria === null || typeof criteria !== 'object' || Array.isArray(criteria)) return false;
      const value = criteria as Record<string, unknown>;
      const numericOk = (input: unknown) => input === undefined || (typeof input === 'number' && Number.isFinite(input) && input >= 0);
      return (value.types === undefined || (Array.isArray(value.types) && value.types.every(type => typeof type === 'string'))) &&
        (value.colors === undefined || (Array.isArray(value.colors) && value.colors.every(color => typeof color === 'string'))) &&
        (value.symbols === undefined || (Array.isArray(value.symbols) && value.symbols.every(symbol => typeof symbol === 'string'))) &&
        (value.nameIncludes === undefined || typeof value.nameIncludes === 'string') &&
        numericOk(value.minCost) && numericOk(value.maxCost);
    };
    const actionShapeValid = (raw: unknown): boolean => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      // Validator only inspects shapes; the loose index signature keeps the checks readable.
      const candidate = raw as { [key: string]: any };
      return (
      (candidate.kind === 'ADJUST_POWER' && Number.isSafeInteger(candidate.delta) && candidate.delta !== 0 && typeof candidate.instanceId === 'string') ||
      (candidate.kind === 'SET_WAKE_STATE' && typeof candidate.isRested === 'boolean' && typeof candidate.instanceId === 'string') ||
      (candidate.kind === 'MOVE_CARD' && typeof candidate.instanceId === 'string' &&
        ['deck', 'hand', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'].includes(candidate.destination) &&
        (candidate.deckPosition === undefined || ['top', 'bottom'].includes(candidate.deckPosition)) &&
        (candidate.destinationPlayerId === undefined || !!state.players[candidate.destinationPlayerId])) ||
      (candidate.kind === 'DRAW_CARD' && typeof candidate.playerId === 'string' && !!state.players[candidate.playerId]) ||
      (candidate.kind === 'DISCARD_CARD' && typeof candidate.instanceId === 'string') ||
      (candidate.kind === 'ADJUST_LIFE' && typeof candidate.playerId === 'string' && !!state.players[candidate.playerId] && ['up', 'down'].includes(candidate.face)) ||
      (candidate.kind === 'MANUAL_SEARCH_DECK' && typeof candidate.deckOwnerId === 'string' && !!state.players[candidate.deckOwnerId] &&
        Number.isSafeInteger(candidate.selectCount) && candidate.selectCount >= 1 && candidate.selectCount <= 10 &&
        ['hand', 'hell', 'deck'].includes(candidate.destination) && manualDeckCriteriaValid(candidate.criteria)) ||
      (candidate.kind === 'MANUAL_SCOUT_DECK' && typeof candidate.deckOwnerId === 'string' && !!state.players[candidate.deckOwnerId] &&
        Number.isSafeInteger(candidate.count) && candidate.count >= 1 && candidate.count <= 10 &&
        ['hand', 'hell', 'deck'].includes(candidate.destination) &&
        (candidate.selectedDeckPosition === undefined || (['top', 'bottom'].includes(candidate.selectedDeckPosition) && candidate.destination === 'deck')) &&
        (candidate.unselectedDeckPosition === undefined || ['top', 'bottom', 'shuffle'].includes(candidate.unselectedDeckPosition))) ||
      (candidate.kind === 'MANUAL_MILL_DECK' && typeof candidate.deckOwnerId === 'string' && !!state.players[candidate.deckOwnerId] &&
        Number.isSafeInteger(candidate.count) && candidate.count >= 1 && candidate.count <= 10) ||
      (candidate.kind === 'MANUAL_SHUFFLE_DECK' && typeof candidate.deckOwnerId === 'string' && !!state.players[candidate.deckOwnerId]) ||
      (candidate.kind === 'MANUAL_HELL_CHOICE' && typeof candidate.playerId === 'string' && !!state.players[candidate.playerId] &&
        ['Avatar', 'Construct', 'Magic'].includes(candidate.cardType) &&
        Number.isSafeInteger(candidate.count) && candidate.count >= 1 && candidate.count <= 10 &&
        ['hand', 'deck_top', 'deck_bottom', 'avatarZone', 'banish'].includes(candidate.destination)) ||
      (candidate.kind === 'MANUAL_SPAWN_TOKEN' && typeof candidate.playerId === 'string' && !!state.players[candidate.playerId] &&
        (candidate.name === undefined || (typeof candidate.name === 'string' && candidate.name.length > 0)) &&
        (candidate.power === undefined || Number.isSafeInteger(candidate.power)) &&
        (candidate.color === undefined || typeof candidate.color === 'string')) ||
      (candidate.kind === 'MANUAL_CHANGE_CONTROL' && typeof candidate.instanceId === 'string' &&
        typeof candidate.newControllerId === 'string' && !!state.players[candidate.newControllerId]) ||
      (candidate.kind === 'MANUAL_CHANGE_CONTROL_TEMPORARY' && typeof candidate.instanceId === 'string' &&
        typeof candidate.newControllerId === 'string' && !!state.players[candidate.newControllerId]) ||
      (candidate.kind === 'MANUAL_SET_SYMBOL' && typeof candidate.instanceId === 'string' &&
        typeof candidate.symbol === 'string' && candidate.symbol.trim().length > 0 && candidate.symbol.length <= 32 &&
        ['END_OF_TURN', 'PERMANENT'].includes(candidate.duration)) ||
      (candidate.kind === 'MANUAL_GRANT_KEYWORD' && typeof candidate.instanceId === 'string' &&
        typeof candidate.keyword === 'string' && candidate.keyword.trim().length > 0 && candidate.keyword.length <= 32 &&
        ['END_OF_TURN', 'PERMANENT'].includes(candidate.duration)) ||
      (candidate.kind === 'MANUAL_REMOVE_KEYWORD' && typeof candidate.instanceId === 'string' &&
        typeof candidate.keyword === 'string' && candidate.keyword.trim().length > 0 && candidate.keyword.length <= 32) ||
      (candidate.kind === 'MANUAL_ACTIVATE_ABILITY' && typeof candidate.sourceInstanceId === 'string' &&
        Number.isSafeInteger(candidate.abilityIndex) && candidate.abilityIndex >= 0 &&
        Array.isArray(candidate.costInstanceIds) && candidate.costInstanceIds.every(id => typeof id === 'string') &&
        Array.isArray(candidate.targetInstanceIds) && candidate.targetInstanceIds.every(id => typeof id === 'string')) ||
      (candidate.kind === 'SUMMON_FROM_HAND' && typeof candidate.playerId === 'string' && !!state.players[candidate.playerId] &&
        typeof candidate.handInstanceId === 'string' && Number.isSafeInteger(candidate.slotIndex) && candidate.slotIndex >= 1)
    );
    };
    // Phase 8: an optional multi-step queue; a Deck/Hell choice step must be the final step.
    const CHOICE_OPENING_KINDS = ['MANUAL_SEARCH_DECK', 'MANUAL_SCOUT_DECK', 'MANUAL_HELL_CHOICE', 'MANUAL_ACTIVATE_ABILITY'];
    const queueValid = pending.actions === undefined || (Array.isArray(pending.actions) && pending.actions.length >= 1 &&
      pending.actions.length <= 8 && pending.actions.every(step => actionShapeValid(step)) &&
      !pending.actions.slice(0, -1).some(step => CHOICE_OPENING_KINDS.includes(step.kind)));
    // Any player may stage an override at any time (even off-turn or during a
    // reaction window); the Confirm/Reject approvals remain the anti-cheat gate.
    if (!actionShapeValid(action) || !queueValid || !state.players[pending.actorId] ||
      !Number.isSafeInteger(pending.expectedRevision) || pending.expectedRevision !== state.stateRevision ||
      typeof pending.commandId !== 'string' || !pending.commandId || pending.commandId.length > 128 ||
      !Array.isArray(pending.approvals) || !Array.isArray(pending.rejections) ||
      pending.approvals.some(id => typeof id !== 'string' || !state.players[id] || id === pending.actorId) ||
      pending.rejections.some(id => typeof id !== 'string' || !state.players[id] || id === pending.actorId) ||
      pending.approvals.some(id => pending.rejections.includes(id))) {
      return 'Invalid pending manual override';
    }
  }
  if (state.pendingHellChoice) {
    const pending = state.pendingHellChoice;
    const player = state.players[pending.playerId];
    if (!player || !state.players[pending.actorId] || !state.players[pending.authorizedViewerId] ||
      !['recover_from_hell', 'summon_from_hell', 'banish_from_hell', 'equip_from_hell_to_self'].includes(pending.effectKind) ||
      !['Avatar', 'Construct', 'Magic', 'ANY'].includes(pending.cardType) ||
      !['deck_top', 'deck_bottom', 'deck_shuffle', 'hand', 'banish', 'avatarZone', 'magicZone', 'attach_to_avatar'].includes(pending.destination) ||
      (pending.destinationPlayerId !== undefined && !state.players[pending.destinationPlayerId]) ||
      (pending.destination === 'avatarZone' && (pending.effectKind !== 'summon_from_hell' || pending.cardType !== 'Avatar')) ||
      (pending.effectKind === 'summon_from_hell' && pending.destination !== 'avatarZone') ||
      (pending.effectKind === 'banish_from_hell' && pending.destination !== 'banish') ||
      (pending.effectKind === 'equip_from_hell_to_self' && (pending.destination !== 'attach_to_avatar' || !pending.attachHostInstanceId || !player.avatarZone.some(a => a.instanceId === pending.attachHostInstanceId))) ||
      (pending.destination === 'attach_to_avatar' && pending.effectKind !== 'equip_from_hell_to_self') ||
      !Array.isArray(pending.candidateInstanceIds) || !Number.isSafeInteger(pending.expectedRevision) || pending.expectedRevision !== state.stateRevision ||
      !Number.isSafeInteger(pending.minSelect) || !Number.isSafeInteger(pending.maxSelect) || pending.minSelect < 0 ||
      pending.maxSelect < pending.minSelect || pending.maxSelect > pending.candidateInstanceIds.length ||
      new Set(pending.candidateInstanceIds).size !== pending.candidateInstanceIds.length ||
      pending.candidateInstanceIds.some(id => typeof id !== 'string' || !player.hell.some(card => card.instanceId === id &&
        (pending.cardType === 'ANY' ? card.card.type !== 'Life' : card.card.type === pending.cardType))) ||
      (pending.names !== undefined && (!Array.isArray(pending.names) || pending.names.some(name => !name.value ||
        !['DELIMITED_WORD_SEQUENCE', 'EXACT_CARD_NAME'].includes(name.matching)))) ||
      (pending.symbol !== undefined && !pending.symbol.trim()) ||
      (pending.powerAtMost !== undefined && (!Number.isFinite(pending.powerAtMost) || pending.powerAtMost < 0)) ||
      (pending.gemAtLeast !== undefined && (!Number.isFinite(pending.gemAtLeast) || pending.gemAtLeast < 0)) ||
      (pending.costAtLeast !== undefined && (!Number.isFinite(pending.costAtLeast) || pending.costAtLeast < 0)) ||
      (pending.costAtMost !== undefined && (!Number.isFinite(pending.costAtMost) || pending.costAtMost < 0))) {
      return 'Invalid pending Hell choice';
    }
  }
  if (state.pendingExitPrevention) {
    const pending = state.pendingExitPrevention;
    const targetOnField = Object.values(state.players).some(player =>
      [...player.avatarZone, ...player.constructZone].some(card => card.instanceId === pending.targetCardId));
    if (!targetOnField || !state.players[pending.actorId] || !Number.isSafeInteger(pending.expectedRevision) ||
      pending.expectedRevision !== state.stateRevision || (pending.usedActivatedPrevention && !state.reactionWindow?.chain?.some(entry =>
        entry.entryType === 'ACTIVATED_ABILITY' && entry.exitPreventionTargetId === pending.targetCardId
      ))) {
      return 'Invalid pending exit-prevention state';
    }
  }
  if (state.pendingDeckSearchVerification) {
    const pending = state.pendingDeckSearchVerification;
    if (!state.players[pending.deckOwnerId] || !state.players[pending.searcherId] || !Array.isArray(pending.verifierPlayerIds) ||
      pending.verifierPlayerIds.length === 0 || !Number.isSafeInteger(pending.expectedRevision) ||
      new Set(pending.verifierPlayerIds).size !== pending.verifierPlayerIds.length ||
      pending.verifierPlayerIds.some(id => !state.players[id] || id === pending.searcherId) || pending.expectedRevision !== state.stateRevision) {
      return 'Invalid pending Deck Search verification';
    }
  }
  if (state.pendingDeckChoice) {
    const pending = state.pendingDeckChoice;
    const owner = state.players[pending.deckOwnerId];
    if (!owner || !state.players[pending.actorId] || !state.players[pending.authorizedViewerId] ||
      !['SCOUT', 'SEARCH'].includes(pending.kind) || !['hand', 'hell', 'deck', 'avatarZone', 'landMagicZone', 'magicZone'].includes(pending.destination) ||
      !Array.isArray(pending.candidateInstanceIds) || !Number.isSafeInteger(pending.expectedRevision) || pending.expectedRevision !== state.stateRevision ||
      !Number.isSafeInteger(pending.minSelect) || !Number.isSafeInteger(pending.maxSelect) ||
      pending.minSelect < 0 || pending.maxSelect < pending.minSelect || pending.maxSelect > pending.candidateInstanceIds.length ||
      (pending.selectableInstanceIds !== undefined && (!Array.isArray(pending.selectableInstanceIds) ||
        pending.selectableInstanceIds.some(id => typeof id !== 'string' || !pending.candidateInstanceIds.includes(id)) ||
        pending.maxSelect > pending.selectableInstanceIds.length)) ||
      new Set(pending.candidateInstanceIds).size !== pending.candidateInstanceIds.length ||
      pending.candidateInstanceIds.some(id => typeof id !== 'string' || !owner.deck.some(card => card.instanceId === id))) {
      return 'Invalid pending Deck operation choice';
    }
  }
  if (state.pendingModalChoice) {
    const pending = state.pendingModalChoice;
    if (!state.players[pending.playerId] || !state.players[pending.actorId] || !state.players[pending.authorizedViewerId] ||
      !['KD01_015', 'CC02_011', 'KD02_001_SCOUT', 'KD02_007_MILLED', 'KD02_014_MILLED', 'CC03_019_LAST_WORDS', 'CC03_044_HAND_SUMMON', 'OPPONENT_HAND_REVEAL_TO_DECK_TOP', 'BT10_021_CHOICE', 'BT09_032_KEEP_ONE', 'BT10_040_SOURCE_CHOICE', 'CC01_050_CHOICE', 'CC01_050_DISCARD_HAND', 'CC01_050_SUMMON_MAGIC_ZONE', 'PRMO_153_TARGET', 'BT10_003_CHOICE', 'CC03_049_DESTROY_OPPONENT_MAGIC', 'KD04_004_EVOLVE_MIGRAINE', 'CC03_004_BATTLE_EVOLVE', 'CC01_045_SHOP_RULE_MODE', 'CC01_045_SHOP_RULE_TARGET', 'KD04_001_CRITICAL_MIGRAINE_MODAL', 'KD04_012_TARGET_MIGRAINE', 'BT10_031_CHOICE', 'BT10_031_HELL_TO_MAGIC', 'BT07_027_DISCARD_TO_5', 'BT07_027_REWARD_CHOICE', 'BT07_027_STEAL_TARGET', 'BT02_043_RPS_CASTER', 'BT02_043_RPS_OPPONENT', 'BT02_043_DESTROY_TARGET', 'BT11_068_TRANSFER_TARGET', 'CC03_001_SUMMON_NARAI', 'CC03_001_DESTROY_TARGET', 'CC03_001_BUFF_ALLY', 'CC03_003_HELL_RECOVER', 'CC03_003_ONLY_DISCARD', 'BT09_001_PICK_HELL_SHIVA', 'BT09_001_DEBUFF_TARGET', 'CC03_042_SELECT_AVATAR_1', 'CC03_042_SELECT_AVATAR_2', 'BT05_004_TRISTAN_DESTROY', 'BT08_059_CLARENT_DESTROY_MAGIC', 'CC01_007_EVOLVE_HERO', 'CC01_014_EQUIP_TARGET', 'CC01_014_TRANSFER_TARGET', 'PRMO_059_DISCARD_HAND', 'PRMO_059_DESTROY_TARGET'].includes(pending.kind) || typeof pending.sourceCardName !== 'string' || !pending.sourceCardName ||
      typeof pending.promptLabel !== 'string' || !pending.promptLabel ||
      !Array.isArray(pending.options) || pending.options.length === 0 ||
      pending.options.some(opt => !Number.isSafeInteger(opt.index) || opt.index < 0 || typeof opt.label !== 'string' || !opt.label || typeof opt.legal !== 'boolean') ||
      new Set(pending.options.map(opt => opt.index)).size !== pending.options.length ||
      !pending.options.some(opt => opt.legal) ||
      !Number.isSafeInteger(pending.expectedRevision) || pending.expectedRevision !== state.stateRevision) {
      return 'Invalid pending modal choice';
    }
  }
  if (state.pendingChoiceContinuation) {
    const cont = state.pendingChoiceContinuation;
    if (!state.pendingHellChoice && !state.pendingDeckChoice) {
      return 'Orphaned pending choice continuation';
    }
    if (!state.players[cont.actorId] ||
      (cont.kind === 'KD01_015_STEP2' && !state.players[cont.playerId]) ||
      (cont.kind === 'BT11_057_POST_SUMMON' && !state.players[cont.playerId]) ||
      (cont.kind === 'BT07_058_STEP2_HELL' && (!state.players[cont.playerId] || !Array.isArray(cont.remainingCandidateIds))) ||
      (cont.kind === 'POST_SUMMON_COST_FOLLOWUP' && !state.players[cont.playerId]) ||
      (cont.kind === 'CC02_035_DRAW' && (!state.players[cont.playerId] || !Number.isInteger(cont.count) || cont.count < 1)) ||
      (cont.kind === 'BT10_040_FOLLOWUP' && !state.players[cont.playerId]) ||
      (cont.kind === 'BT05_014_LANCELOT_POST_SUMMON' && !state.players[cont.playerId]) ||
      (cont.kind === 'RM01_006_ARTHUR_STEP2_SUMMON' && !state.players[cont.playerId]) ||
      (cont.kind === 'RM01_006_ARTHUR_POST_SUMMON' && !state.players[cont.playerId]) ||
      (cont.kind === 'MAGIC_CLEANUP_TO_HELL' && (typeof cont.sourceCardInstanceId !== 'string' || !cont.sourceCardInstanceId))) {
      return 'Invalid pending choice continuation';
    }
  }
  if (state.pendingEndPhaseDiscardPlayerId) {
    const playerId = state.pendingEndPhaseDiscardPlayerId;
    const player = state.players[playerId];
    if (state.currentPhase !== 'END' || state.playerOrder[state.currentTurnPlayerIndex] !== playerId || !player || player.hand.length <= 7 ||
      state.pendingEndPhaseDiscardRevision === undefined || state.pendingEndPhaseDiscardRevision !== state.stateRevision) {
      return 'Invalid pending End Phase discard state';
    }
  } else if (state.pendingEndPhaseDiscardRevision !== undefined) {
    return 'Discard revision exists without pending selection';
  }
  return null;
}

export interface ZoneMoveRequest {
  instanceId: string;
  /** The controlling player authorizing this move; ownership is checked independently. */
  actorId: string;
  destination: PlayerZone | 'landMagicZone' | 'removedFromGame';
  destinationPlayerId?: string;
  /** Explicitly allow a move initiated by an effect rather than the current controller. */
  effectMove?: boolean;
  /** Ability-authorized Deck ordering; ordinary player reordering remains forbidden. */
  deckPosition?: 'top' | 'bottom';
  cause?: 'EFFECT' | 'COMBAT' | 'PLAYER_ACTION' | 'OTHER';
  /** Explicit Rule Book p.10 player-choice removal bypasses all exit protection. */
  playerMandated?: boolean;
  /** Internal continuation after an exit window has already been resolved. */
  skipExitPrevention?: boolean;
  /** Internal continuation after destruction replacement/redirect has already been resolved. */
  skipReplacement?: boolean;
  /** Explicit card effect transferring a card into another player's hand (e.g. BT02-006 คนรวย) while preserving originalOwnerId. */
  allowHandTransfer?: boolean;
  /** Exact payment metadata for the summon trigger (Rule Book 3.2 p.7). */
  exactGemPaid?: boolean;
  /** Whether Cost was paid to summon this Avatar (e.g. BT02-012 "อัญเชิญลงสนามแบบจ่ายCost"). */
  paidCost?: boolean;
  /** Destruction context matched against printed shield conditions (attacker POWER, source type). */
  preventionContext?: import('./prevention').DestructionContext;
  /** Name of the card whose ability/combat caused this move (e.g. for "โดยการ์ด 'มะม่วง'" Last Words). */
  sourceCardName?: string;
}

export interface ZoneMoveResult { ok: boolean; state: GameState; reason?: string }

export function getOriginalOwnerId(card: CardInstance): string {
  return card.originalOwnerId ?? card.ownerId;
}

const ZONES: readonly PlayerZone[] = ['deck', 'hand', 'lifeDeck', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'];

/** Changes only control; the Avatar stays on the field and keeps its card holder and attachments. */
export function changeAvatarControl(state: GameState, actorId: string, instanceId: string, controllerId: string): ZoneMoveResult {
  const invalid = validateGameState(state);
  if (invalid) return { ok: false, state, reason: invalid };
  if (state.pendingDeckChoice || state.pendingHellChoice || state.pendingModalChoice || state.pendingTopDeckGuess || state.pendingDeckSearchVerification) return { ok: false, state, reason: 'A Deck operation choice is pending' };
  if (!state.players[actorId] || !state.players[controllerId]) return { ok: false, state, reason: 'Actor or new controller does not exist' };
  const sourcePlayerId = state.playerOrder.find(playerId => state.players[playerId]?.avatarZone.some(item => item.instanceId === instanceId));
  const avatar = sourcePlayerId ? state.players[sourcePlayerId].avatarZone.find(item => item.instanceId === instanceId) : undefined;
  if (!avatar || avatar.card.type !== 'Avatar') return { ok: false, state, reason: 'Control change requires an Avatar on an Avatar Zone' };
  if (sourcePlayerId === controllerId) return { ok: false, state, reason: 'Avatar is already controlled by that player' };
  const duoMember = avatar.duoWithInstanceId || state.players[sourcePlayerId].avatarZone.some(item => item.duoWithInstanceId === instanceId);
  if (avatar.controlChangeImmune || duoMember) return { ok: false, state, reason: 'Avatar cannot change control' };
  const destination = state.players[controllerId];
  const destinationZone = [...destination.avatarZone, avatar];
  const capacityError = validateAvatarZone({ avatarZone: destinationZone });
  if (capacityError) return { ok: false, state, reason: capacityError };

  const lockAttackOnControlChange =
    !isCardAbilitiesBlanked(avatar, state.turnNumber) &&
    /เมื่อการ์ดใบนี้เปลี่ยนการควบคุม\s*[:：]\s*Avatar\s*(?:ตัวนี้|ใบนี้)\s*ไม่สามารถ(?:สั่ง)?โจมตีได้/.test(avatar.card.mainEffect ?? '');
  const nextAvatar: CardInstance = {
    ...avatar,
    originalOwnerId: getOriginalOwnerId(avatar),
    controllerId,
    ...(lockAttackOnControlChange ? { cannotAttackUntilTurnNumber: 999999 } : {})
  };
  const players = {
    ...state.players,
    [sourcePlayerId]: { ...state.players[sourcePlayerId], avatarZone: state.players[sourcePlayerId].avatarZone.filter(item => item.instanceId !== instanceId) },
    [controllerId]: { ...destination, avatarZone: [...destination.avatarZone, nextAvatar] }
  };
  const next = abortCombatIfParticipantsMissing(recomputeContinuousEffects({ ...state, players }));
  const error = validateGameState(next);
  if (error) return { ok: false, state, reason: error };
  return { ok: true, state: appendGameEvents(next, [{
    type: 'CONTROL_CHANGED', instanceId, ownerId: avatar.ownerId, originalOwnerId: getOriginalOwnerId(avatar),
    previousControllerId: avatar.controllerId, controllerId, actorId,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:CONTROL_CHANGED:${instanceId}:${avatar.controllerId}:${controllerId}`
  }]) };
}

/** Moves one existing card instance atomically, preserving identity and original owner. */
export function moveCardBetweenZones(state: GameState, request: ZoneMoveRequest): ZoneMoveResult {
  const invalid = validateGameState(state);
  if (invalid) return { ok: false, state, reason: invalid };
  if (state.pendingDeckChoice || state.pendingHellChoice || state.pendingModalChoice || state.pendingTopDeckGuess || state.pendingDeckSearchVerification) return { ok: false, state, reason: 'A Deck operation choice is pending' };
  if (state.pendingExitPrevention && !request.skipExitPrevention) return { ok: false, state, reason: 'Exit-prevention choice is pending' };
  if (state.pendingDestructionReplacement && !request.skipReplacement) return { ok: false, state, reason: 'Destruction replacement choice is pending' };
  let card: CardInstance | undefined;
  let sourcePlayerId: string | undefined;
  let sourceZone: PlayerZone | undefined;
  let attachedHost: { playerId: string; avatarId: string } | undefined;
  const findInAttachments = (attachments: CardInstance[], targetId: string): CardInstance | undefined => {
    for (const item of attachments) {
      if (item.instanceId === targetId) return item;
      const nested = findInAttachments(item.attachedInstances, targetId);
      if (nested) return nested;
    }
    return undefined;
  };
  for (const playerId of state.playerOrder) {
    const player = state.players[playerId];
    if (!player) continue;
    for (const zone of ZONES) {
      const found = player[zone].find(item => item.instanceId === request.instanceId);
      if (found) { card = found; sourcePlayerId = playerId; sourceZone = zone; break; }
    }
    if (card) break;
    for (const avatar of player.avatarZone) {
      const foundAttached = findInAttachments(avatar.attachedInstances, request.instanceId);
      if (foundAttached) {
        card = foundAttached;
        attachedHost = { playerId, avatarId: avatar.instanceId };
        break;
      }
    }
    if (card) break;
  }
  const isLand = state.landMagicZone?.instanceId === request.instanceId;
  if (isLand) card = state.landMagicZone ?? undefined;
  if (!card || (!isLand && !sourcePlayerId && !attachedHost) || (!request.effectMove && card.controllerId !== request.actorId)) {
    return { ok: false, state, reason: 'Card not found or actor is not its controller' };
  }
  if (request.deckPosition && (!request.effectMove || request.destination !== 'deck')) return { ok: false, state, reason: 'Only an explicit effect may set Deck position' };
  if (request.destination === 'landMagicZone' && (card.card.type !== 'Magic' || card.card.subtype !== 'Land')) return { ok: false, state, reason: 'Only Land Magic cards may enter Land Magic Zone' };
  if (request.destination === 'constructZone' && card.card.type !== 'Construct') return { ok: false, state, reason: 'Only Construct cards may enter Construct Zone' };
  if (request.destination === 'avatarZone' && card.card.type !== 'Avatar' && card.card.type !== 'Token') return { ok: false, state, reason: 'Only Avatars and Tokens may enter Avatar Zone' };
  if (request.destination === 'lifeDeck' && card.card.type !== 'Life') return { ok: false, state, reason: 'Only LIFE cards may enter LIFE Zone' };
  if (request.destination === 'deck' && card.card.type === 'Life') return { ok: false, state, reason: 'LIFE cards cannot enter the Main Deck' };
  if (request.destination === 'hand' && card.card.type === 'Life') return { ok: false, state, reason: 'LIFE cards cannot enter a hand' };
  if (request.destination === 'magicZone' && card.card.type !== 'Magic' && card.card.type !== 'Avatar') return { ok: false, state, reason: 'Only Magic cards or relocated Avatars may enter Magic Zone' };
  // Effect-driven field exits use the same protection pipeline even when a producer omits a destruction cause.
  // Rule Book 3.2 p.9: moving an Avatar between Avatar Zone and Magic Zone is NOT leaving the field.
  const betweenAvatarAndMagicZone =
    (sourceZone === 'avatarZone' && request.destination === 'magicZone') ||
    (sourceZone === 'magicZone' && request.destination === 'avatarZone');
  const exitCause = request.cause ?? (request.effectMove ? 'EFFECT' : undefined);
  // Rule Book 3.2 p.10: an effect-mandated player choice bypasses every exit shield.
  let workingState: GameState = state;
  if (!request.playerMandated && !betweenAvatarAndMagicZone && (exitCause === 'EFFECT' || exitCause === 'COMBAT')) {
    const prevention = preventDestruction(workingState, request.actorId, card.instanceId, exitCause, request.preventionContext ?? {});
    if (prevention.prevented) return { ok: true, state: prevention.state, reason: 'Destruction was prevented automatically' };

    // KD04-014 / BT04-053 ไบโพล่า ชิลด์: once per turn, when the equipped Avatar would leave the field
    // by an opponent's card, roll 1 deterministic d6; on even (2/4/6) the Avatar does not leave the field.
    const leavingFieldByOpponent =
      sourceZone === 'avatarZone' &&
      card.card.type === 'Avatar' &&
      ['hand', 'deck', 'hell', 'darkDimension', 'removedFromGame'].includes(request.destination) &&
      request.actorId !== card.controllerId;
    if (leavingFieldByOpponent && !request.skipExitPrevention) {
      const bipolarShields = card.attachedInstances.filter(att =>
        !isCardAbilitiesBlanked(att, workingState.turnNumber) &&
        /เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้จะออกจากสนามโดยการ์ดฝ่ายตรงข้าม\s*:\s*ทอยลูกเต๋า\s*1\s*ครั้ง\s*ถ้าออกเลขคู่\s*Avatar\s*ที่สวมใส่การ์ดใบนี้จะไม่ถูกนำออกจากสนาม/.test(att.card.mainEffect ?? '')
      );
      for (const shield of bipolarShields) {
        const usageKey = `${workingState.turnNumber}:${card.controllerId}:${shield.instanceId}:kd04_014_bipolar_shield`;
        if (workingState.triggerUsage?.includes(usageKey)) continue;
        const rollSeed = `${workingState.id}:${workingState.turnNumber}:${workingState.stateRevision ?? 0}:${workingState.gameEvents?.length ?? 0}:${shield.instanceId}:${card.instanceId}:${request.destination}`;
        const roll = rollDeterministicD6(rollSeed);
        const isEven = roll % 2 === 0;
        const rollEventId = `${workingState.id}:${workingState.gameEvents?.length ?? 0}:kd04-014-dice:${shield.instanceId}:${card.instanceId}:${roll}`;
        workingState = {
          ...workingState,
          triggerUsage: [...(workingState.triggerUsage ?? []), usageKey],
          lastDiceRoll: {
            value: roll,
            actorId: card.controllerId,
            sourceCardName: shield.card.name,
            sourceInstanceId: shield.instanceId,
            targetInstanceId: card.instanceId,
            succeeded: isEven,
            turnNumber: workingState.turnNumber,
            eventId: rollEventId
          },
          eventLog: [
            ...workingState.eventLog,
            {
              timestamp: Date.now(),
              type: 'EFFECT',
              actorId: card.controllerId,
              description: isEven
                ? `🎲 ${shield.card.name} ทอยลูกเต๋าได้ ${roll} (เลขคู่) — "${card.card.name}" ไม่ถูกนำออกจากสนาม!`
                : `🎲 ${shield.card.name} ทอยลูกเต๋าได้ ${roll} (เลขคี่) — ไม่สามารถป้องกันการออกจากสนามของ "${card.card.name}" ได้`
            }
          ]
        };
        if (isEven) {
          const preventedState = appendGameEvents(workingState, [{
            type: 'PREVENTION_APPLIED',
            shieldId: `kd04-014:${shield.instanceId}`,
            kind: 'DESTRUCTION',
            actorId: request.actorId,
            targetId: card.instanceId,
            targetPlayerId: card.controllerId,
            preventedAmount: 1,
            eventId: rollEventId
          }]);
          return {
            ok: true,
            state: preventedState,
            reason: `${shield.card.name} ทอยลูกเต๋าได้ ${roll} (เลขคู่) — ป้องกันการออกจากสนามสำเร็จ`
          };
        }
      }
    }

    if (!request.skipExitPrevention && (sourceZone === 'avatarZone' || sourceZone === 'constructZone') &&
      (card.card.type === 'Avatar' || card.card.type === 'Construct')) {
      const activatedShield = (card.preventionShields ?? []).find(shield => shield.kind === 'DESTRUCTION' &&
        shield.mode === 'ACTIVATED' && shield.usesRemaining !== 0 &&
        (shield.sourceControllerId ?? card!.controllerId) === card!.controllerId);
      if (activatedShield) {
        const revision = (workingState.stateRevision ?? 0) + 1;
        const pending: PendingExitPrevention = {
          targetCardId: card.instanceId, destination: request.destination, destinationPlayerId: request.destinationPlayerId,
          actorId: request.actorId, preventionPlayerId: activatedShield.sourceControllerId ?? card.controllerId,
          effectMove: request.effectMove, deckPosition: request.deckPosition, cause: exitCause,
          expectedRevision: revision, usedActivatedPrevention: false
        };
        return { ok: true, state: { ...workingState, stateRevision: revision, pendingExitPrevention: pending }, reason: 'Exit-prevention choice is pending' };
      }
    }
    if (!request.skipReplacement && sourceZone === 'avatarZone' && request.destination !== 'avatarZone' && sourcePlayerId) {
      if (request.destination === 'hell') {
        const redirect = findMandatoryDestructionRedirect(workingState, card);
        if (redirect) {
          return moveCardBetweenZones(workingState, {
            ...request,
            destination: redirect.destination,
            destinationPlayerId: redirect.destinationPlayerId,
            skipExitPrevention: true,
            skipReplacement: true
          });
        }
      }
      const candidates = findDestructionReplacementCandidates(workingState, card, sourcePlayerId, request.destination);
      if (candidates.length > 0) {
        const revision = (workingState.stateRevision ?? 0) + 1;
        return {
          ok: true,
          state: {
            ...workingState,
            stateRevision: revision,
            pendingDestructionReplacement: {
              targetCardId: card.instanceId,
              targetOwnerId: getOriginalOwnerId(card),
              decisionPlayerId: card.controllerId,
              actorId: request.actorId,
              destination: request.destination,
              destinationPlayerId: request.destinationPlayerId,
              ...(request.deckPosition ? { deckPosition: request.deckPosition } : {}),
              effectMove: request.effectMove,
              cause: exitCause,
              candidates,
              expectedRevision: revision
            }
          },
          reason: 'Destruction replacement choice is pending'
        };
      }
    }
  }
  // BT08-060 Excalibur also replaces relocating the equipped Avatar from Avatar Zone to Magic Zone.
  if (
    !request.playerMandated &&
    !request.skipReplacement &&
    sourceZone === 'avatarZone' &&
    request.destination === 'magicZone' &&
    sourcePlayerId &&
    (exitCause === 'EFFECT' || exitCause === 'COMBAT')
  ) {
    const candidates = findDestructionReplacementCandidates(workingState, card, sourcePlayerId, 'magicZone');
    if (candidates.length > 0) {
      const revision = (workingState.stateRevision ?? 0) + 1;
      return {
        ok: true,
        state: {
          ...workingState,
          stateRevision: revision,
          pendingDestructionReplacement: {
            targetCardId: card.instanceId,
            targetOwnerId: getOriginalOwnerId(card),
            decisionPlayerId: card.controllerId,
            actorId: request.actorId,
            destination: 'magicZone',
            destinationPlayerId: request.destinationPlayerId,
            effectMove: request.effectMove,
            cause: exitCause,
            candidates,
            expectedRevision: revision
          }
        },
        reason: 'Destruction replacement choice is pending'
      };
    }
  }
  state = workingState;
  const originalOwnerId = getOriginalOwnerId(card);
  const destinationPlayerId = request.destinationPlayerId ?? originalOwnerId;
  if (request.destination !== 'landMagicZone' && request.destination !== 'removedFromGame' && !state.players[destinationPlayerId]) {
    return { ok: false, state, reason: 'Destination player does not exist' };
  }
  const isAuthorizedHandTransfer =
    request.destination === 'hand' && Boolean(request.allowHandTransfer) && Boolean(request.effectMove);
  if ((request.destination === 'hell' || request.destination === 'hand' || request.destination === 'deck' || request.destination === 'darkDimension') && destinationPlayerId !== originalOwnerId && !isAuthorizedHandTransfer) {
    return { ok: false, state, reason: 'Card must return to its original owner’s destination zone' };
  }
  const players = { ...state.players };
  const events: GameEvent[] = [];
  // Rule Book 3.2 p.9: Avatars entering Magic Zone drop attached Modifications to owner's Hell.
  const attachmentsLeaveWithAvatar = sourceZone === 'avatarZone' && request.destination !== 'avatarZone';
  const leavingFieldCompletely = ['hand', 'deck', 'hell', 'darkDimension', 'removedFromGame'].includes(request.destination);
  const detachedAttachments: CardInstance[] = [];
  const collectAttachments = (attachments: CardInstance[]) => {
    for (const attached of attachments) {
      detachedAttachments.push({
        ...attached,
        ...(attached.originalCardBeforeTransform ? {
          card: attached.originalCardBeforeTransform,
          originalCardBeforeTransform: undefined
        } : {}),
        controllerId: getOriginalOwnerId(attached),
        isRested: false,
        attachedInstances: []
      });
      collectAttachments(attached.attachedInstances);
    }
  };
  if (attachmentsLeaveWithAvatar) collectAttachments(card.attachedInstances);
  const destinationCard: CardInstance = {
    ...card,
    originalOwnerId,
    ...(request.destination === 'avatarZone' ? {
      controllerId: destinationPlayerId,
      ...(sourceZone === 'magicZone' ? {
        isFaceUp: true,
        isRested: false,
        layerModifiers: [],
        abilitiesBlankedUntilTurnNumber: undefined
      } : {})
    } : {}),
    ...(request.destination === 'magicZone' ? {
      controllerId: destinationPlayerId,
      isFaceUp: true,
      isRested: false,
      grantedMangoLastWords: undefined,
      grantedBattleKillLifeDamageUntilTurnNumber: undefined,
      grantedBattleAllOpponentAvatarsUntilTurnNumber: undefined,
      ...(card.card.type === 'Avatar' ? {
        layerModifiers: [],
        abilitiesBlankedUntilTurnNumber: undefined
      } : {
        placedOnMagicZoneTurn: state.turnNumber
      })
    } : {}),
    ...(leavingFieldCompletely ? {
      ...(card.originalCardBeforeTransform ? {
        card: card.originalCardBeforeTransform,
        originalCardBeforeTransform: undefined
      } : {}),
      controllerId: isAuthorizedHandTransfer ? destinationPlayerId : originalOwnerId,
      isRested: false,
      layerModifiers: [],
      nameOverride: undefined,
      symbolOverride: undefined,
      summonedByCardName: undefined,
      summonedByCardType: undefined,
      summonedWithExactGem: undefined,
      basePowerMod: undefined,
      basePowerOverride: undefined,
      usedDestructionReplacementOncePerSummon: undefined,
      abilitiesBlankedUntilTurnNumber: undefined,
      immuneToAllMagic: undefined,
      immuneToCardSymbols: undefined,
      placedOnMagicZoneTurn: undefined,
      readySuppressTurn: undefined,
      cannotAttackUntilTurnNumber: undefined,
      cannotAttackContinuous: undefined,
      attackTargetPolicy: undefined,
      aiCompiledContinuousEffects: undefined,
      aiActivatedClausesThisTurn: undefined,
      grantedBattleKillLifeDamageUntilTurnNumber: undefined,
      grantedBattleAllOpponentAvatarsUntilTurnNumber: undefined,
      suppressLifeEffectOnAttackUntilTurnNumber: undefined,
      doubleLifeDamageUntilTurnNumber: undefined,
      oneForAllTransfers: undefined,
      ...(!(sourceZone === 'avatarZone' && card.card.type === 'Avatar' && request.destination === 'hell' && (exitCause === 'EFFECT' || exitCause === 'COMBAT'))
        ? { grantedMangoLastWords: undefined }
        : {})
    } : {}),
    ...(request.destination === 'avatarZone' && sourceZone !== 'avatarZone' ? {
      summonedWithExactGem: request.exactGemPaid ? true : undefined,
      usedDestructionReplacementOncePerSummon: undefined,
      grantedMangoLastWords: undefined,
      grantedBattleKillLifeDamageUntilTurnNumber: undefined,
      grantedBattleAllOpponentAvatarsUntilTurnNumber: undefined,
      suppressLifeEffectOnAttackUntilTurnNumber: undefined,
      doubleLifeDamageUntilTurnNumber: undefined
    } : {}),
    // The hand is always a face-up zone for its owner: cards arriving from the
    // Deck (face-down) must not stay face-down once they enter a hand.
    ...(request.destination === 'hand' ? { isFaceUp: true as const } : {}),
    ...(sourceZone === 'avatarZone' && request.destination !== 'avatarZone' && card.duoWithInstanceId ? { duoWithInstanceId: undefined, controlChangeImmune: false } : {}),
    ...(attachmentsLeaveWithAvatar && card.attachedInstances.length > 0 ? { attachedInstances: [] } : {})
  };
  const removeFromAttachments = (attachments: CardInstance[], targetId: string): CardInstance[] =>
    attachments
      .filter(item => item.instanceId !== targetId)
      .map(item => item.attachedInstances.length > 0
        ? { ...item, attachedInstances: removeFromAttachments(item.attachedInstances, targetId) }
        : item);
  if (sourcePlayerId && sourceZone) {
    players[sourcePlayerId] = { ...players[sourcePlayerId], [sourceZone]: players[sourcePlayerId][sourceZone].filter(item => item.instanceId !== card!.instanceId) };
  } else if (attachedHost) {
    const hostPlayer = players[attachedHost.playerId];
    players[attachedHost.playerId] = {
      ...hostPlayer,
      avatarZone: hostPlayer.avatarZone.map(av => av.instanceId === attachedHost!.avatarId
        ? { ...av, attachedInstances: removeFromAttachments(av.attachedInstances, card!.instanceId) }
        : av)
    };
  }
  let landMagicZone = isLand ? null : state.landMagicZone;
  const replacedLand = request.destination === 'landMagicZone' && landMagicZone?.instanceId !== card.instanceId ? landMagicZone : null;
  if (replacedLand) {
    const landOwner = players[getOriginalOwnerId(replacedLand)];
    if (!landOwner) return { ok: false, state, reason: 'Land Magic owner does not exist' };
    const clearedReplacedLand: CardInstance = {
      ...replacedLand,
      controllerId: landOwner.id,
      isRested: false,
      layerModifiers: [],
      aiCompiledContinuousEffects: undefined,
      aiActivatedClausesThisTurn: undefined
    };
    players[landOwner.id] = { ...landOwner, hell: [...landOwner.hell, clearedReplacedLand] };
    events.push({
      type: 'CARD_MOVED', instanceId: replacedLand.instanceId, ownerId: replacedLand.ownerId,
      controllerId: replacedLand.controllerId, from: 'landMagicZone', to: `${landOwner.id}:hell`,
      actorId: request.actorId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:${replacedLand.instanceId}:landMagicZone-to-hell`
    });
    landMagicZone = null;
  }
  const bt06030BottomReplace =
    sourceZone === 'avatarZone' &&
    request.destination === 'hell' &&
    (exitCause === 'EFFECT' || exitCause === 'COMBAT') &&
    !isCardAbilitiesBlanked(card, state.turnNumber) &&
    /เมื่อ\s*Avatar\s*ใบนี้\s*ถูกทำลายจาก\s*Avatar Zone\s*ลงนรก\s*นำ\s*Avatar\s*ใบนี้กลับเข้าใต้สุดของ\s*Deck\s*เราแทนการลงนรก/.test(card.card.mainEffect ?? '');
  const effectiveDestination = bt06030BottomReplace ? 'deck' : request.destination;
  const effectiveDeckPosition = bt06030BottomReplace ? 'bottom' : request.deckPosition;
  if (effectiveDestination === 'landMagicZone') {
    landMagicZone = destinationCard;
    if (
      state.currentPhase === 'MAIN' &&
      request.actorId === state.playerOrder[state.currentTurnPlayerIndex] &&
      sourceZone === 'hand' &&
      !isBt10057OneTwoTwo(card.card) &&
      players[request.actorId]
    ) {
      players[request.actorId] = {
        ...players[request.actorId],
        mainPhaseActionTakenOnTurn: state.turnNumber
      };
    }
  } else if (effectiveDestination !== 'removedFromGame') {
    const destinationPlayer = players[destinationPlayerId];
    const currentZone = destinationPlayer[effectiveDestination];
    if (effectiveDestination === 'constructZone') {
      const err = validateConstructZone({ constructZone: [...currentZone, destinationCard] });
      if (err) return { ok: false, state, reason: err };
    }
    if (effectiveDestination === 'avatarZone') {
      const err = validateAvatarZone({ avatarZone: [...currentZone, destinationCard] });
      if (err) return { ok: false, state, reason: err };
    }
    const cardToPlace = effectiveDestination === 'deck' ? { ...destinationCard, isFaceUp: false } : destinationCard;
    const destinationCards = effectiveDestination === 'deck' && effectiveDeckPosition === 'top'
      ? [cardToPlace, ...currentZone]
      : [...currentZone, cardToPlace];
    const nextSummonedNames =
      effectiveDestination === 'avatarZone' && sourceZone !== 'avatarZone' && cardToPlace.card.type === 'Avatar'
        ? [...(destinationPlayer.summonedAvatarNamesThisTurn ?? []), getEffectiveCardName(cardToPlace)]
        : destinationPlayer.summonedAvatarNamesThisTurn;
    const markMainAction =
      state.currentPhase === 'MAIN' &&
      request.actorId === state.playerOrder[state.currentTurnPlayerIndex] &&
      sourceZone === 'hand' &&
      ['avatarZone', 'constructZone', 'magicZone'].includes(effectiveDestination) &&
      !isBt10057OneTwoTwo(card.card);
    players[destinationPlayerId] = {
      ...destinationPlayer,
      [effectiveDestination]: destinationCards,
      ...(nextSummonedNames !== undefined ? { summonedAvatarNamesThisTurn: nextSummonedNames } : {}),
      ...(markMainAction && destinationPlayerId === request.actorId ? { mainPhaseActionTakenOnTurn: state.turnNumber } : {})
    };
    if (markMainAction && destinationPlayerId !== request.actorId && players[request.actorId]) {
      players[request.actorId] = {
        ...players[request.actorId],
        mainPhaseActionTakenOnTurn: state.turnNumber
      };
    }
  }
  const hostWasDestroyed =
    sourceZone === 'avatarZone' &&
    request.destination === 'hell' &&
    (exitCause === 'EFFECT' || exitCause === 'COMBAT') &&
    !request.playerMandated;
  const attachedDestinations = new Map<string, string>();
  const decksToShuffle = new Set<string>();
  let oneForAllPendingModal: GameState['pendingModalChoice'] = state.pendingModalChoice;
  const oneForAllLogs: GameState['eventLog'] = [];
  for (const attached of detachedAttachments) {
    const ownerId = getOriginalOwnerId(attached);
    const owner = players[ownerId];
    if (!owner) return { ok: false, state, reason: 'Attached card owner does not exist' };
    if (request.destination === 'removedFromGame') {
      attachedDestinations.set(attached.instanceId, 'removedFromGame');
      continue;
    }
    const isOneForAllMod =
      leavingFieldCompletely &&
      sourceZone === 'avatarZone' &&
      !isCardAbilitiesBlanked(attached, state.turnNumber) &&
      (attached.card.printId === 'BT11-068' ||
        /เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้\s*ถูกนำออกจากสนาม\s*นำการ์ดใบนี้ไปสวมใส่ให้\s*Avatar\s*ใบอื่น/.test(attached.card.mainEffect ?? ''));
    if (isOneForAllMod) {
      const otherAvatars: Array<{ playerId: string; avatar: CardInstance }> = [];
      for (const pid of state.playerOrder) {
        const p = players[pid];
        if (!p) continue;
        for (const av of p.avatarZone) {
          if (av.instanceId === card.instanceId) continue;
          otherAvatars.push({ playerId: pid, avatar: av });
        }
      }
      if (otherAvatars.length === 1 || (otherAvatars.length > 1 && oneForAllPendingModal)) {
        // Auto-attach when there is exactly 1 other Avatar on field (or another modal is already active).
        const preferred =
          otherAvatars.find(entry => entry.playerId === (sourcePlayerId ?? ownerId)) ??
          otherAvatars[0];
        const nextTransfers = (attached.oneForAllTransfers ?? 0) + 1;
        const transferredMod: CardInstance = {
          ...attached,
          controllerId: preferred.playerId,
          isFaceUp: true,
          isRested: false,
          attachedInstances: [],
          layerModifiers: [],
          oneForAllTransfers: nextTransfers
        };
        const destPlayer = players[preferred.playerId];
        players[preferred.playerId] = {
          ...destPlayer,
          avatarZone: destPlayer.avatarZone.map(av =>
            av.instanceId === preferred.avatar.instanceId
              ? { ...av, attachedInstances: [...av.attachedInstances, transferredMod] }
              : av
          )
        };
        attachedDestinations.set(attached.instanceId, `${preferred.playerId}:attached:${preferred.avatar.instanceId}`);
        oneForAllLogs.push({
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `หนึ่งเดียวเพื่อทุกอย่าง: ย้ายไปสวมใส่ให้ "${preferred.avatar.card.name}" (POWER +${1 + nextTransfers})`,
          actorId: sourcePlayerId ?? ownerId
        });
        continue;
      }
      if (otherAvatars.length > 1 && !oneForAllPendingModal) {
        // Preserve One-Zone-Per-Card invariant by holding BT11-068 in controller's Magic Zone while waiting for transfer target.
        const decisionPlayerId = sourcePlayerId ?? ownerId;
        const holderPlayer = players[decisionPlayerId] ?? owner;
        const holdingMod: CardInstance = {
          ...attached,
          controllerId: holderPlayer.id,
          isFaceUp: true,
          isRested: false,
          attachedInstances: [],
          layerModifiers: [],
          oneForAllTransfers: attached.oneForAllTransfers ?? 0
        };
        players[holderPlayer.id] = {
          ...holderPlayer,
          magicZone: [...holderPlayer.magicZone, holdingMod]
        };
        attachedDestinations.set(attached.instanceId, `${holderPlayer.id}:magicZone`);
        const optionCardIds: Record<number, string> = {};
        const options = otherAvatars.map((entry, idx) => {
          const optIdx = idx + 1;
          optionCardIds[optIdx] = entry.avatar.instanceId;
          const ownerLabel = entry.playerId === decisionPlayerId ? 'ฝ่ายเรา' : `ฝ่าย ${players[entry.playerId]?.name ?? entry.playerId}`;
          return {
            index: optIdx,
            label: `${entry.avatar.nameOverride ?? entry.avatar.card.name} (${ownerLabel})`,
            legal: true
          };
        });
        const expectedRevision = (state.stateRevision ?? 0) + 1;
        oneForAllPendingModal = {
          kind: 'BT11_068_TRANSFER_TARGET',
          playerId: decisionPlayerId,
          actorId: decisionPlayerId,
          authorizedViewerId: decisionPlayerId,
          sourceCardInstanceId: attached.instanceId,
          sourceCardName: attached.card.name,
          promptLabel: `หนึ่งเดียวเพื่อทุกอย่าง: เลือก Avatar ใบอื่นเพื่อสวมใส่แทน (POWER จะเพิ่มเป็น +${2 + (attached.oneForAllTransfers ?? 0)})`,
          options,
          optionCardIds,
          expectedRevision
        };
        oneForAllLogs.push({
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `หนึ่งเดียวเพื่อทุกอย่าง: Host ออกจากสนาม — เลือก Avatar ใบอื่นเพื่อสวมใส่แทน`,
          actorId: decisionPlayerId
        });
        continue;
      }
    }
    // CC01-014 ("วูตาตู"):
    // "เมื่อ Avatar ที่สวมใส่ถูกทำลาย นำการ์ดใบนี้ไปสวมใส่ให้ Avatar ใบอื่นของฝ่ายเราแทน"
    const isCc01014Wutatu =
      hostWasDestroyed &&
      sourceZone === 'avatarZone' &&
      !isCardAbilitiesBlanked(attached, state.turnNumber) &&
      (attached.card.printId === 'CC01-014' ||
        attached.card.printId.startsWith('CC01-014-') ||
        /เมื่อ\s*Avatar\s*ที่สวมใส่ถูกทำลาย\s*นำการ์ดใบนี้ไปสวมใส่ให้\s*Avatar\s*ใบอื่นของฝ่ายเราแทน/.test(attached.card.mainEffect ?? ''));
    if (isCc01014Wutatu) {
      const decisionPlayerId = sourcePlayerId ?? ownerId;
      const decisionPlayer = players[decisionPlayerId];
      const otherAllies = (decisionPlayer?.avatarZone ?? []).filter(av => av.instanceId !== card.instanceId);
      if (otherAllies.length === 1 || (otherAllies.length > 1 && oneForAllPendingModal)) {
        const destAlly = otherAllies[0];
        const transferredWutatu: CardInstance = {
          ...attached,
          controllerId: decisionPlayerId,
          isFaceUp: true,
          isRested: false,
          attachedInstances: [],
          layerModifiers: []
        };
        players[decisionPlayerId] = {
          ...decisionPlayer!,
          avatarZone: decisionPlayer!.avatarZone.map(av =>
            av.instanceId === destAlly.instanceId
              ? { ...av, attachedInstances: [...av.attachedInstances, transferredWutatu] }
              : av
          )
        };
        attachedDestinations.set(attached.instanceId, `${decisionPlayerId}:attached:${destAlly.instanceId}`);
        oneForAllLogs.push({
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${attached.card.name}: Avatar ที่สวมใส่ถูกทำลาย → ย้ายไปสวมใส่ให้ "${destAlly.card.name}" แทน (Symbol ผี, POWER +3)`,
          actorId: decisionPlayerId
        });
        continue;
      }
      if (otherAllies.length > 1 && !oneForAllPendingModal) {
        const holderPlayer = players[decisionPlayerId] ?? owner;
        const holdingWutatu: CardInstance = {
          ...attached,
          controllerId: holderPlayer.id,
          isFaceUp: true,
          isRested: false,
          attachedInstances: [],
          layerModifiers: []
        };
        players[holderPlayer.id] = {
          ...holderPlayer,
          magicZone: [...holderPlayer.magicZone, holdingWutatu]
        };
        attachedDestinations.set(attached.instanceId, `${holderPlayer.id}:magicZone`);
        const optionCardIds: Record<number, string> = {};
        const options = otherAllies.map((ally, idx) => {
          const optIdx = idx + 1;
          optionCardIds[optIdx] = ally.instanceId;
          return {
            index: optIdx,
            label: `สวมใส่ให้ "${ally.nameOverride ?? ally.card.name}"`,
            legal: true
          };
        });
        const expectedRevision = (state.stateRevision ?? 0) + 1;
        oneForAllPendingModal = {
          kind: 'CC01_014_TRANSFER_TARGET',
          playerId: decisionPlayerId,
          actorId: decisionPlayerId,
          authorizedViewerId: decisionPlayerId,
          sourceCardInstanceId: attached.instanceId,
          sourceCardName: attached.card.name,
          promptLabel: `${attached.card.name}: Avatar ที่สวมใส่ถูกทำลาย — เลือก Avatar ใบอื่นของฝ่ายเราเพื่อสวมใส่แทน`,
          options,
          optionCardIds,
          expectedRevision
        };
        oneForAllLogs.push({
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${attached.card.name}: Avatar ที่สวมใส่ถูกทำลาย — เลือก Avatar ใบอื่นของฝ่ายเราเพื่อสวมใส่แทน`,
          actorId: decisionPlayerId
        });
        continue;
      }
    }
    const returnsToDeckOnHostDestroy =
      hostWasDestroyed &&
      !isCardAbilitiesBlanked(attached, state.turnNumber) &&
      (attached.card.printId === 'BT12-068' ||
        /เมื่อ\s*Avatar\s*ที่สวมใส่การ์ดใบนี้ถูกทำลาย\s*:\s*นำการ์ดใบนี้กลับเข้า\s*Deck\s*แทนการถูกทำลาย/.test(attached.card.mainEffect ?? ''));
    if (returnsToDeckOnHostDestroy) {
      const deckCard: CardInstance = {
        ...attached,
        controllerId: owner.id,
        isFaceUp: false,
        isRested: false,
        layerModifiers: [],
        attachedInstances: [],
        oneForAllTransfers: undefined
      };
      players[owner.id] = { ...owner, deck: [...owner.deck, deckCard] };
      attachedDestinations.set(attached.instanceId, `${owner.id}:deck`);
      decksToShuffle.add(owner.id);
    } else {
      players[owner.id] = { ...owner, hell: [...owner.hell, { ...attached, oneForAllTransfers: undefined }] };
      attachedDestinations.set(attached.instanceId, `${owner.id}:hell`);
    }
  }
  for (const shuffleOwnerId of decksToShuffle) {
    const owner = players[shuffleOwnerId];
    if (!owner) continue;
    const shuffledDeck = seededShuffleCards(
      owner.deck,
      `${state.id}:${state.turnNumber}:${state.gameEvents?.length ?? 0}:bt12-068-return-shuffle:${shuffleOwnerId}`
    );
    players[shuffleOwnerId] = { ...owner, deck: shuffledDeck };
  }
  if (sourceZone === 'avatarZone' && request.destination !== 'avatarZone' && card.duoWithInstanceId) {
    for (const playerId of Object.keys(players)) {
      const player = players[playerId];
      players[playerId] = { ...player, avatarZone: player.avatarZone.map(avatar => avatar.instanceId === card!.duoWithInstanceId
        ? { ...avatar, duoWithInstanceId: undefined, controlChangeImmune: false }
        : avatar) };
    }
  }
  const hasNewOneForAllModal = oneForAllPendingModal && oneForAllPendingModal !== state.pendingModalChoice;
  const recomputed = recomputeContinuousEffects({
    ...state,
    players,
    landMagicZone,
    ...(hasNewOneForAllModal ? {
      pendingModalChoice: oneForAllPendingModal,
      stateRevision: oneForAllPendingModal!.expectedRevision
    } : {}),
    ...(oneForAllLogs.length > 0 ? { eventLog: [...state.eventLog, ...oneForAllLogs] } : {})
  });
  const next = request.cause === 'COMBAT' ? recomputed : abortCombatIfParticipantsMissing(recomputed);
  const error = validateGameState(next);
  if (error) return { ok: false, state, reason: error };
  const privateSource = sourceZone === 'deck' || sourceZone === 'hand' || (sourceZone === 'lifeDeck' && !card.isFaceUp);
  const publicDestination = request.destination === 'landMagicZone' || request.destination === 'avatarZone' || request.destination === 'constructZone' || request.destination === 'magicZone' ||
    request.destination === 'hell' || request.destination === 'darkDimension';
  const exposeIdentity = !privateSource || publicDestination;
  events.push({
    type: 'CARD_MOVED',
    ...(exposeIdentity ? { instanceId: card.instanceId } : {}),
    ownerId: destinationCard.ownerId,
    controllerId: destinationCard.controllerId,
    from: isLand ? 'landMagicZone' : attachedHost ? `${attachedHost.playerId}:attached:${attachedHost.avatarId}` : `${sourcePlayerId}:${sourceZone}`,
    to: request.destination === 'landMagicZone' ? 'landMagicZone' : request.destination === 'removedFromGame' ? 'removedFromGame' : `${destinationPlayerId}:${request.destination}`,
    actorId: request.actorId,
    eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:CARD_MOVED:${exposeIdentity ? card.instanceId : 'hidden'}:${sourcePlayerId ?? attachedHost?.playerId ?? 'shared'}:${sourceZone ?? (attachedHost ? 'attached' : 'landMagicZone')}:${destinationPlayerId ?? 'shared'}:${request.destination}:${request.actorId}`
  });
  detachedAttachments.forEach((attached, index) => {
    const attDest = attachedDestinations.get(attached.instanceId) ?? (request.destination === 'removedFromGame' ? 'removedFromGame' : `${getOriginalOwnerId(attached)}:hell`);
    events.push({
      type: 'CARD_MOVED', instanceId: attached.instanceId, ownerId: attached.ownerId,
      controllerId: attached.controllerId, from: `${sourcePlayerId}:attached`,
      to: attDest,
      actorId: request.actorId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:attached:${index}:${attached.instanceId}:${attDest}:${request.actorId}`
    });
    events.push({
      type: 'CARD_LEFT_FIELD', instanceId: attached.instanceId, ownerId: getOriginalOwnerId(attached),
      controllerId: attached.controllerId, actorId: request.actorId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:attached-left-field:${index}:${attached.instanceId}:${attDest}`
    });
  });
  for (const shuffleOwnerId of decksToShuffle) {
    events.push({
      type: 'DECK_SHUFFLED',
      playerId: shuffleOwnerId,
      cardCount: players[shuffleOwnerId]?.deck.length ?? 0,
      eventId: `${state.id}:${(state.gameEvents?.length ?? 0) + events.length}:bt12-068-deck-shuffled:${shuffleOwnerId}`
    });
  }
  if (sourceZone === 'constructZone' && sourcePlayerId) events.push({
    type: 'CONSTRUCT_LEFT', instanceId: card.instanceId, name: card.card.name, playerId: sourcePlayerId,
    ...(request.destination === 'hell' && (exitCause === 'EFFECT' || exitCause === 'COMBAT') ? { destroyed: true } : {}),
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:construct-left:${card.instanceId}:${sourcePlayerId}`
  });
  if (request.destination === 'constructZone') events.push({
    type: 'CONSTRUCT_ENTERED', instanceId: card.instanceId, name: card.card.name, playerId: destinationPlayerId,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:construct-entered:${card.instanceId}:${destinationPlayerId}`
  });
  if (request.destination === 'avatarZone' && card.card.type === 'Avatar') events.push({
    type: 'AVATAR_SUMMONED', instanceId: card.instanceId, playerId: destinationPlayerId,
    exactGemPaid: request.exactGemPaid ?? false,
    ...(request.paidCost ? { paidCost: true } : {}),
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:avatar-summoned:${card.instanceId}:${destinationPlayerId}`
  });
  if (request.destination === 'avatarZone' && card.card.type === 'Token') events.push({
    type: 'TOKEN_CREATED', instanceId: card.instanceId, playerId: destinationPlayerId,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:token-created:${card.instanceId}:${destinationPlayerId}`
  });
  if (sourceZone === 'deck' && request.destination === 'hand') events.push({
    type: 'CARD_DRAWN', instanceId: card.instanceId, playerId: destinationPlayerId, actorId: request.actorId,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-drawn:${card.instanceId}:${request.actorId}`
  });
  if (sourceZone === 'hand' && request.destination === 'hell') events.push({
    type: 'CARD_DISCARDED', instanceId: card.instanceId, playerId: sourcePlayerId!, actorId: request.actorId,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-discarded:${card.instanceId}:${request.actorId}`
  });
  if (card.card.type === 'Magic' && card.card.subtype && sourceZone === 'hand' && request.destination === 'magicZone') events.push({
    type: 'MAGIC_PLAYED', instanceId: card.instanceId, subtype: card.card.subtype, playerId: request.actorId,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:magic-played:${card.instanceId}:${request.actorId}`
  });
  const leavesAvatarField = sourceZone === 'avatarZone' && request.destination !== 'avatarZone' && request.destination !== 'magicZone';
  const leavesOtherFieldZone = (sourceZone === 'constructZone' || sourceZone === 'magicZone') && request.destination !== sourceZone;
  const leavesAttachedField = Boolean(attachedHost && leavingFieldCompletely);
  if (leavesAvatarField || leavesOtherFieldZone || leavesAttachedField) events.push({
    type: 'CARD_LEFT_FIELD', instanceId: card.instanceId, ownerId: originalOwnerId,
    controllerId: card.controllerId, actorId: request.actorId,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:card-left-field:${card.instanceId}:${request.destination}`
  });
  if (sourceZone === 'avatarZone' && card.card.type === 'Avatar' && request.destination === 'hell' &&
    (exitCause === 'EFFECT' || exitCause === 'COMBAT')) events.push({
    type: 'AVATAR_DESTROYED', instanceId: card.instanceId, ownerId: originalOwnerId,
    controllerId: card.controllerId, actorId: request.actorId,
    ...(isCardAbilitiesBlanked(card, state.turnNumber) ? { wasAbilitiesBlanked: true } : {}),
    ...(request.sourceCardName ? { sourceCardName: request.sourceCardName } : {}),
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:avatar-destroyed:${card.instanceId}:${request.actorId}`
  });
  if (sourceZone === 'avatarZone' && card.card.type === 'Token' && request.destination === 'removedFromGame') events.push({
    type: 'TOKEN_DESTROYED', instanceId: card.instanceId, playerId: sourcePlayerId!,
    eventId: `${state.id}:${state.gameEvents?.length ?? 0}:token-destroyed:${card.instanceId}`
  });
  let finalState = appendGameEvents(next, events);
  // SD06-018 ค่ายบางระจัน: when this Construct is destroyed, send all own Avatars on Avatar Zone to Hell.
  if (sourceZone === 'constructZone' && card.card.type === 'Construct' && request.destination === 'hell' &&
    (exitCause === 'EFFECT' || exitCause === 'COMBAT') && sourcePlayerId &&
    /เมื่อการ์ดใบนี้ถูกทำลาย\s*ส่ง\s*Avatar\s*ทุกใบบน\s*Avatar Zone\s*ฝ่ายเรา\s*ลงนรก/.test(card.card.mainEffect ?? '')) {
    const ownAvatars = [...(finalState.players[sourcePlayerId]?.avatarZone ?? [])];
    for (const avatar of ownAvatars) {
      const sent = moveCardBetweenZones(finalState, {
        instanceId: avatar.instanceId,
        actorId: sourcePlayerId,
        destination: 'hell',
        destinationPlayerId: avatar.originalOwnerId ?? avatar.ownerId,
        effectMove: true,
        cause: 'EFFECT',
        skipExitPrevention: true
      });
      if (sent.ok) finalState = sent.state;
    }
  }
  // BT01-042 ริกกี้ นักปลอมแปลง: when this attached Modification Magic is destroyed, return its host Avatar to its owner's hand.
  if (attachedHost && request.destination === 'hell' &&
    (exitCause === 'EFFECT' || exitCause === 'COMBAT') &&
    !isCardAbilitiesBlanked(card, state.turnNumber) &&
    /ถ้าการ์ดใบนี้ถูกทำลาย\s*ส่ง\s*Avatar\s*กลับขึ้นมือเจ้าของ/.test(card.card.mainEffect ?? '')) {
    const hostStillOnField = finalState.players[attachedHost.playerId]?.avatarZone.find(
      av => av.instanceId === attachedHost!.avatarId
    );
    if (hostStillOnField) {
      const bounced = moveCardBetweenZones(finalState, {
        instanceId: hostStillOnField.instanceId,
        actorId: request.actorId,
        destination: 'hand',
        destinationPlayerId: getOriginalOwnerId(hostStillOnField),
        effectMove: true,
        skipExitPrevention: true,
        skipReplacement: true
      });
      if (bounced.ok) finalState = bounced.state;
    }
  }
  return { ok: true, state: finalState };
}

export interface GemPaidPlayResult extends ZoneMoveResult {
  exactGemPaid?: boolean;
}

/** Completes one Cost Step followed by one Avatar Summon or Construct Build (Rule Book 3.2 pp.6–7, 17). */
export function payGemAndPlayFromHand(
  state: GameState,
  actorId: string,
  targetInstanceId: string,
  paymentInstanceIds: string[],
  requiredCost?: number,
  paymentOptions: GemPaymentOptions = {}
): GemPaidPlayResult {
  const player = state.players[actorId];
  if (!player || state.playerOrder[state.currentTurnPlayerIndex] !== actorId || state.currentPhase !== 'MAIN') {
    return { ok: false, state, reason: 'GEM payment requires the active player in Main Phase' };
  }
  const target = player.hand.find(card => card.instanceId === targetInstanceId);
  if (!target || (target.card.type !== 'Avatar' && target.card.type !== 'Construct')) {
    return { ok: false, state, reason: 'GEM payment requires an Avatar or Construct in hand' };
  }
  if (target.card.type === 'Avatar') {
    const summonRuleError = validateAvatarSummonRules(state, actorId, target, { fromZone: 'hand' });
    if (summonRuleError) return { ok: false, state, reason: summonRuleError };
  }
  const cost = requiredCost ?? getEffectiveCost(state, actorId, target);
  // Merge active Land Magic colorless GEM auras (e.g. "สภาแบงค์") with caller options.
  const auraColorless = getColorlessGemInstanceIds(state, actorId, player.hand);
  const mergedColorless = new Set<string>([
    ...auraColorless,
    ...(paymentOptions.colorlessGemInstanceIds ?? [])
  ]);
  const effectiveOptions: GemPaymentOptions = mergedColorless.size > 0
    ? { ...paymentOptions, colorlessGemInstanceIds: mergedColorless }
    : paymentOptions;
  const payment = validateGemPayment(player.hand, target, paymentInstanceIds, cost, effectiveOptions);
  if (!payment.valid) return { ok: false, state, reason: 'Invalid GEM payment' };
  const paidInstanceIds = payment.effectiveSelectedIds ?? paymentInstanceIds;

  const paidCards = player.hand.filter(card => paidInstanceIds.includes(card.instanceId));
  const paidIds = new Set(paidInstanceIds);
  const players = { ...state.players, [actorId]: { ...player, hand: player.hand.filter(card => !paidIds.has(card.instanceId)) } };
  for (const card of paidCards) {
    const ownerId = getOriginalOwnerId(card);
    if (!players[ownerId]) return { ok: false, state, reason: 'GEM card owner does not exist' };
    players[ownerId] = { ...players[ownerId], hell: [...players[ownerId].hell, { ...card, originalOwnerId: ownerId }] };
  }
  const afterCostStep: GameState = { ...state, players };
  const result = moveCardBetweenZones(afterCostStep, {
    instanceId: targetInstanceId, actorId,
    destination: target.card.type === 'Avatar' ? 'avatarZone' : 'constructZone',
    destinationPlayerId: actorId,
    exactGemPaid: payment.exactGemPaid,
    paidCost: target.card.type === 'Avatar'
  });
  if (!result.ok) return { ok: false, state, reason: result.reason };
  const summonedAvatar = target.card.type === 'Avatar'
    ? result.state.players[actorId]?.avatarZone.find(card => card.instanceId === targetInstanceId)
    : undefined;
  if (summonedAvatar) {
    const hooked = applySummonCostHooks(result.state, actorId, paidCards, summonedAvatar);
    return { ...result, state: hooked.state, exactGemPaid: payment.exactGemPaid };
  }
  return { ...result, exactGemPaid: payment.exactGemPaid };
}

/**
 * Shared summon-cost trigger hooks fired whenever cards are discarded as GEM Cost
 * to summon an Avatar from hand (BT12-005 ภาคีสะพานเหล็ก, BT05-019 บอสทุเรียน).
 */
export function applySummonCostHooks(
  state: GameState,
  actorId: string,
  paidCards: readonly CardInstance[],
  summonedAvatar: CardInstance
): { state: GameState; logs: string[] } {
  let nextState = state;
  const logs: string[] = [];

  // "ภาคีสะพานเหล็ก" (BT12-005): when this card is paid as Cost to summon an
  // Avatar, the summoned Avatar gains the combat keyword printed for its Symbol.
  const bridgeCard = paidCards.find(card => card.card.printId === 'BT12-005');
  if (bridgeCard) {
    const bridgeGrant = [...(bridgeCard.card.mainEffect ?? '').matchAll(/เป็น\s*\{\s*[Ss]ymbol\s+([^}]+)\}\s*ได้รับ\s*(สามัคคี|โล่มนุษย์|เตะไข่|ลูกฮึด|แทงหลัง)/g)]
      .map(match => ({ symbol: match[1].trim(), keyword: match[2] }));
    const grantedKeyword = bridgeGrant.find(grant => avatarHasSymbol(summonedAvatar, grant.symbol))?.keyword;
    if (grantedKeyword) {
      const player = nextState.players[actorId];
      if (player) {
        nextState = {
          ...nextState,
          players: {
            ...nextState.players,
            [actorId]: {
              ...player,
              avatarZone: player.avatarZone.map(avatar => avatar.instanceId === summonedAvatar.instanceId
                ? { ...avatar, keywordGrants: [...(avatar.keywordGrants ?? []), { keyword: grantedKeyword, sourceCardId: `summon-cost:BT12-005:${bridgeCard.instanceId}` }] }
                : avatar)
            }
          }
        };
        logs.push(`${bridgeCard.card.name}: "${summonedAvatar.card.name}" ได้รับ ${grantedKeyword}`);
      }
    }
  }

  // "บอสทุเรียน" (BT05-019): เมื่อการ์ดใบนี้ถูกใช้เป็นค่า Cost เพื่ออัญเชิญ Avatar สีฟ้า :
  // สอดแนม 1 ใบ ถ้าการ์ดใบนั้นเป็น Avatar Symbol เดียวกับ Avatar ที่ถูกอัญเชิญ นำการ์ดใบนั้นขึ้นมือ ถ้าไม่ใช่นำการ์ดใบนั้นไว้ที่เดิม
  const durianCards = paidCards.filter(card => card.card.printId === 'BT05-019' ||
    /ถูกใช้เป็นค่า Cost เพื่ออัญเชิญ Avatar สีฟ้า\s*:\s*สอดแนม\s*1\s*ใบ/.test(card.card.mainEffect ?? ''));
  if (durianCards.length > 0 && avatarHasColor(summonedAvatar, 'ฟ้า')) {
    const summonedSymbols = (calculateEffectiveSymbol(summonedAvatar) ?? '')
      .split(/[\s,/]+/)
      .map(token => token.trim())
      .filter(Boolean);
    for (const durian of durianCards) {
      const player = nextState.players[actorId];
      const top = player?.deck[0];
      if (!player || !top) {
        logs.push(`${durian.card.name}: Deck ว่าง — ไม่มีการ์ดให้สอดแนม`);
        continue;
      }
      nextState = appendGameEvents(nextState, [{
        type: 'DECK_SCOUTED',
        deckOwnerId: actorId,
        viewerId: actorId,
        cardInstanceIds: [top.instanceId],
        eventId: `${nextState.id}:${nextState.gameEvents?.length ?? 0}:durian-scout:${durian.instanceId}:${top.instanceId}`
      }]);
      const topSymbols = (top.card.symbol ?? '')
        .split(/[\s,/]+/)
        .map(token => token.trim())
        .filter(Boolean);
      const sharesSymbol = top.card.type === 'Avatar' &&
        summonedSymbols.some(sym => topSymbols.some(topSym => symbolMatches(topSym, sym)));
      if (sharesSymbol) {
        const moved = moveCardBetweenZones(nextState, {
          instanceId: top.instanceId,
          actorId,
          destination: 'hand',
          destinationPlayerId: actorId,
          effectMove: true
        });
        if (moved.ok) {
          nextState = moved.state;
          logs.push(`${durian.card.name}: สอดแนมพบ Avatar Symbol เดียวกัน ("${top.card.name}") — นำขึ้นมือ`);
        }
      } else {
        logs.push(`${durian.card.name}: สอดแนมใบบนสุด (${top.card.name}) ไม่ใช่ Avatar Symbol เดียวกัน — วางไว้ที่เดิม`);
      }
    }
  }

  // "วีรชนชีวภาพ" (BT05-042): เมื่อการ์ดใบนี้ถูกใช้เป็นค่า Cost เพื่ออัญเชิญ Avatar สีเขียว :
  // Avatar ที่ถูกอัญเชิญจะไม่รับผลจากความสามารถ Magic Card ของฝ่ายตรงข้าม จนจบเทิร์นต่อไปของฝ่ายตรงข้าม
  const bioHeroCard = paidCards.find(card => card.card.printId === 'BT05-042' ||
    /ถูกใช้เป็นค่า Cost เพื่ออัญเชิญ Avatar สีเขียว/.test(card.card.mainEffect ?? ''));
  if (bioHeroCard && avatarHasColor(summonedAvatar, 'เขียว')) {
    const player = nextState.players[actorId];
    if (player) {
      const expiresTurn = nextState.turnNumber + Math.max(1, nextState.playerOrder.length - 1);
      nextState = {
        ...nextState,
        players: {
          ...nextState.players,
          [actorId]: {
            ...player,
            avatarZone: player.avatarZone.map(avatar =>
              avatar.instanceId === summonedAvatar.instanceId
                ? { ...avatar, immuneToOpponentMagicUntilTurnNumber: Math.max(avatar.immuneToOpponentMagicUntilTurnNumber ?? 0, expiresTurn) }
                : avatar
            )
          }
        }
      };
      logs.push(`${bioHeroCard.card.name}: "${summonedAvatar.card.name}" ไม่รับผลความสามารถ Magic Card ของฝ่ายตรงข้ามจนจบเทิร์นถัดไปของฝ่ายตรงข้าม`);
    }
  }

  // "นางลักษมี" (PRMO-063): เมื่อการ์ดใบนี้ถูกใช้เป็น Cost เพื่ออัญเชิญ Avatar "พระนารายณ์" :
  // POWER + 3 ให้กับ Avatar ที่อัญเชิญ จนจบเทิร์น
  for (const paidCard of paidCards) {
    const lakshmiMatch = (paidCard.card.mainEffect ?? '').match(
      /เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*["“]([^"”]+)["”]\s*:\s*POWER\s*\+\s*(\d+)\s*ให้กับ\s*Avatar\s*ที่อัญเชิญ\s*จนจบเทิร์น/u
    );
    const targetName = lakshmiMatch?.[1]?.trim() ?? (
      paidCard.card.printId === 'PRMO-063' || paidCard.card.printId.startsWith('PRMO-063-') ? 'พระนารายณ์' : undefined
    );
    const powerBonus = lakshmiMatch?.[2] ? Number(lakshmiMatch[2]) : 3;
    if (!targetName || !cardMatchesName(summonedAvatar, targetName, false)) continue;
    const player = nextState.players[actorId];
    if (!player) continue;
    nextState = {
      ...nextState,
      players: {
        ...nextState.players,
        [actorId]: {
          ...player,
          avatarZone: player.avatarZone.map(avatar =>
            avatar.instanceId === summonedAvatar.instanceId
              ? {
                  ...avatar,
                  layerModifiers: [
                    ...avatar.layerModifiers,
                    {
                      layer: 2 as const,
                      powerMod: powerBonus,
                      sourceCardId: `summon-cost:PRMO-063:${paidCard.instanceId}`,
                      expiresAt: 'END_OF_TURN' as const
                    }
                  ]
                }
              : avatar
          )
        }
      }
    };
    logs.push(`${paidCard.card.name}: "${summonedAvatar.card.name}" ได้รับ POWER +${powerBonus} จนจบเทิร์น`);
  }

  // "อนันตวดี ราชินีแห่งนาค" (BT07-006):
  // เมื่อการ์ดใบนี้ถูกใช้เป็น Cost เพื่ออัญเชิญ Avatar "นาค" ที่เป็น {symbol สัตว์วิเศษ} : POWER + 3 ให้กับ Avatar ที่อัญเชิญ จนจบเทิร์น
  for (const paidCard of paidCards) {
    const anantawadiMatch = (paidCard.card.mainEffect ?? '').match(
      /เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*["“]([^"”]+)["”]\s*ที่เป็น\s*(?:\{\s*[Ss]ymbol\s+([^}]+)\}|[Ss]ymbol\s+([^\s:]+))\s*:\s*POWER\s*\+\s*(\d+)\s*ให้กับ\s*Avatar\s*ที่(?:ถูก)?อัญเชิญ\s*จนจบเทิร์น/u
    );
    const isBt07006 = paidCard.card.printId === 'BT07-006' || paidCard.card.printId.startsWith('BT07-006-') || paidCard.card.printId === 'SL02-001';
    if (!anantawadiMatch && !isBt07006) continue;
    const requiredName = anantawadiMatch?.[1]?.trim() ?? 'นาค';
    const requiredSymbol = (anantawadiMatch?.[2] ?? anantawadiMatch?.[3])?.trim() ?? 'สัตว์วิเศษ';
    const powerBonus = anantawadiMatch?.[4] ? Number(anantawadiMatch[4]) : 3;
    if (!cardMatchesName(summonedAvatar, requiredName, false) || !avatarHasSymbol(summonedAvatar, requiredSymbol)) continue;
    const player = nextState.players[actorId];
    if (!player) continue;
    nextState = {
      ...nextState,
      players: {
        ...nextState.players,
        [actorId]: {
          ...player,
          avatarZone: player.avatarZone.map(avatar =>
            avatar.instanceId === summonedAvatar.instanceId
              ? {
                  ...avatar,
                  layerModifiers: [
                    ...avatar.layerModifiers,
                    {
                      layer: 2 as const,
                      powerMod: powerBonus,
                      sourceCardId: `summon-cost:BT07-006:${paidCard.instanceId}`,
                      expiresAt: 'END_OF_TURN' as const
                    }
                  ]
                }
              : avatar
          )
        }
      }
    };
    logs.push(`${paidCard.card.name}: "${summonedAvatar.card.name}" ได้รับ POWER +${powerBonus} จนจบเทิร์น`);
  }

  // "โจอี้ นักบอลขาหัก" (BT05-008):
  // เมื่อการ์ดใบนี้ถูกใช้เป็นค่า Cost ในการอัญเชิญ Avatar สีแดง : POWER +1 ให้กับ Avatar ที่ถูกอัญเชิญจนจบเทิร์น
  for (const paidCard of paidCards) {
    const joeyMatch = (paidCard.card.mainEffect ?? '').match(
      /เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*(?:เพื่อ|ในการ)อัญเชิญ\s*Avatar\s*สี(\S+)\s*:\s*POWER\s*\+\s*(\d+)\s*ให้กับ\s*Avatar\s*ที่(?:ถูก)?อัญเชิญ\s*จนจบเทิร์น/u
    );
    const isBt05008 = paidCard.card.printId === 'BT05-008' || paidCard.card.printId.startsWith('BT05-008-');
    if (!joeyMatch && !isBt05008) continue;
    const requiredColor = joeyMatch?.[1]?.trim() ?? 'แดง';
    const powerBonus = joeyMatch?.[2] ? Number(joeyMatch[2]) : 1;
    if (!avatarHasColor(summonedAvatar, requiredColor)) continue;
    const player = nextState.players[actorId];
    if (!player) continue;
    nextState = {
      ...nextState,
      players: {
        ...nextState.players,
        [actorId]: {
          ...player,
          avatarZone: player.avatarZone.map(avatar =>
            avatar.instanceId === summonedAvatar.instanceId
              ? {
                  ...avatar,
                  layerModifiers: [
                    ...avatar.layerModifiers,
                    {
                      layer: 2 as const,
                      powerMod: powerBonus,
                      sourceCardId: `summon-cost:BT05-008:${paidCard.instanceId}`,
                      expiresAt: 'END_OF_TURN' as const
                    }
                  ]
                }
              : avatar
          )
        }
      }
    };
    logs.push(`${paidCard.card.name}: "${summonedAvatar.card.name}" ได้รับ POWER +${powerBonus} จนจบเทิร์น`);
  }

  // "นักข่าวสาว เดย์วัน" (BT10-045): เมื่อการ์ดใบนี้ถูกใช้เป็น Cost เพื่ออัญเชิญ Avatar "ตำรวจ" :
  // สอดแนม Deck ฝ่ายตรงข้าม 1 ใบ และนำกลับไปไว้ที่เดิม
  for (const paidCard of paidCards) {
    const scoutMatch = (paidCard.card.mainEffect ?? '').match(
      /เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*"([^"]+)"\s*:\s*สอดแนม\s*Deck\s*ฝ่ายตรงข้าม\s*1\s*ใบ\s*และนำกลับไปไว้ที่เดิม/
    );
    const targetName = scoutMatch?.[1]?.trim() ?? (paidCard.card.printId === 'BT10-045' ? 'ตำรวจ' : undefined);
    if (!targetName || !cardMatchesName(summonedAvatar, targetName, false)) continue;
    const oppId =
      nextState.playerOrder.find(id => id !== actorId && !(nextState.eliminatedPlayerIds ?? []).includes(id) && (nextState.players[id]?.deck.length ?? 0) > 0) ??
      nextState.playerOrder.find(id => id !== actorId && !(nextState.eliminatedPlayerIds ?? []).includes(id));
    const opp = oppId ? nextState.players[oppId] : undefined;
    const top = opp?.deck[0];
    if (opp && top) {
      nextState = appendGameEvents(nextState, [{
        type: 'DECK_SCOUTED',
        deckOwnerId: opp.id,
        viewerId: actorId,
        cardInstanceIds: [top.instanceId],
        eventId: `${nextState.id}:${nextState.gameEvents?.length ?? 0}:dayone-scout:${paidCard.instanceId}:${top.instanceId}`
      }]);
      nextState = {
        ...nextState,
        pendingHandReveal: {
          id: `dayone-scout-${opp.id}-${nextState.turnNumber}-${nextState.gameEvents?.length ?? 0}-${top.instanceId}`,
          kind: 'DECK_SCOUT',
          viewerId: actorId,
          targetPlayerId: opp.id,
          sourceCardName: paidCard.card.name,
          cards: [{ ...top, isFaceUp: true }],
          totalHandCount: opp.deck.length,
          turnNumber: nextState.turnNumber,
          expectedRevision: nextState.stateRevision ?? 0
        }
      };
      logs.push(`${paidCard.card.name}: สอดแนมใบบนสุดของ Deck ${opp.name} 1 ใบ และนำกลับไปไว้ที่เดิม (เห็นเฉพาะผู้สอดแนม)`);
    } else {
      logs.push(`${paidCard.card.name}: Deck ฝ่ายตรงข้ามว่าง — ไม่มีการ์ดให้สอดแนม`);
    }
  }

  // "วิไลวรรณ แม่แบงค์" (CC02-036 / BT04-023): เมื่อการ์ดใบนี้ถูกใช้เป็น Cost เพื่ออัญเชิญ Avatar สีม่วง :
  // สอดแนม 1 ใบ หลังจากนั้นเลือกนำการ์ดใบนั้นไว้บนสุดของ Deck หรือ ส่งลงนรก
  const wilaiwanCards = paidCards.filter(card =>
    card.card.printId === 'CC02-036' ||
    card.card.printId === 'BT04-023' ||
    /เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*สีม่วง\s*:\s*สอดแนม\s*1\s*ใบ\s*หลังจากนั้นเลือกนำการ์ดใบนั้นไว้บนสุดของ\s*Deck\s*หรือ\s*ส่งลงนรก/.test(card.card.mainEffect ?? '')
  );
  if (wilaiwanCards.length > 0 && calculateEffectiveColor(summonedAvatar) === 'ม่วง') {
    const actor = nextState.players[actorId];
    const hasPendingChoice = Boolean(
      nextState.pendingDeckChoice ||
      nextState.pendingHellChoice ||
      nextState.pendingModalChoice ||
      nextState.pendingTopDeckGuess ||
      nextState.pendingDeckSearchVerification ||
      nextState.pendingEndPhaseDiscardPlayerId ||
      nextState.reactionWindow
    );
    const top = actor?.deck[0];
    if (actor && top && !hasPendingChoice) {
      const nextRevision = (nextState.stateRevision ?? 0) + 1;
      nextState = appendGameEvents(nextState, [{
        type: 'DECK_SCOUTED',
        deckOwnerId: actorId,
        viewerId: actorId,
        cardInstanceIds: [top.instanceId],
        eventId: `${nextState.id}:${nextState.gameEvents?.length ?? 0}:wilaiwan-scout:${wilaiwanCards[0].instanceId}:${top.instanceId}`
      }]);
      nextState = {
        ...nextState,
        stateRevision: nextRevision,
        pendingDeckChoice: {
          kind: 'SCOUT',
          deckOwnerId: actorId,
          actorId,
          authorizedViewerId: actorId,
          candidateInstanceIds: [top.instanceId],
          minSelect: 0,
          maxSelect: 1,
          destination: 'hell',
          unselectedDeckPosition: 'top',
          scoutSourceName: wilaiwanCards[0].card.name,
          expectedRevision: nextRevision
        },
        ...(wilaiwanCards.length > 1
          ? {
              pendingChoiceContinuation: {
                kind: 'POST_SUMMON_COST_FOLLOWUP' as const,
                actorId,
                playerId: actorId,
                remainingWilaiwanCount: wilaiwanCards.length - 1
              }
            }
          : {})
      };
      logs.push(`${wilaiwanCards[0].card.name}: สอดแนมใบบนสุดของ Deck 1 ใบ — เลือกวางไว้บนสุดของ Deck หรือส่งลงนรก`);
    } else if (!top) {
      logs.push(`${wilaiwanCards[0].card.name}: Deck ว่าง — ไม่มีการ์ดให้สอดแนม`);
    }
  }

  // "ยานเกราะผู้กล้า : ไดบาเรีย" (KD04-005): เมื่อการ์ดใบนี้ถูกใช้เป็น Cost ในการอัญเชิญ : จั่วการ์ด 1 ใบ
  for (const daibaria of paidCards.filter(card => card.card.printId === 'KD04-005' ||
    /ถ้าการ์ดใบนี้ถูกใช้เป็น Cost ในการอัญเชิญ\s*:\s*จั่วการ์ด\s*1\s*ใบ/.test(card.card.mainEffect ?? ''))) {
    const top = nextState.players[actorId]?.deck[0];
    if (!top) {
      logs.push(`${daibaria.card.name}: Deck ว่าง — ไม่มีการ์ดให้จั่ว`);
      continue;
    }
    const drawn = moveCardBetweenZones(nextState, {
      instanceId: top.instanceId,
      actorId,
      destination: 'hand',
      destinationPlayerId: actorId,
      effectMove: true
    });
    if (drawn.ok) {
      nextState = drawn.state;
      logs.push(`${daibaria.card.name}: จั่วการ์ด 1 ใบ`);
    }
  }

  return { state: nextState, logs };
}

export function resolveExitPreventionChainEntry(state: GameState, targetCardId: string, prevented: boolean): ZoneMoveResult {
  const pending = state.pendingExitPrevention;
  if (!pending || pending.targetCardId !== targetCardId || !pending.usedActivatedPrevention) {
    return { ok: false, state, reason: 'No matching exit-prevention chain entry' };
  }
  if (prevented) {
    const attemptKey = `${state.id}:${pending.expectedRevision}:${pending.targetCardId}`;
    const { pendingExitPrevention: _pending, ...cleared } = state;
    return { ok: true, state: {
      ...cleared,
      stateRevision: pending.expectedRevision + 1,
      preventionAttempts: [...(state.preventionAttempts ?? []), attemptKey]
    } };
  }
  const { pendingExitPrevention: _pending, ...cleared } = state;
  const moved = moveCardBetweenZones({ ...cleared, stateRevision: pending.expectedRevision }, {
    instanceId: pending.targetCardId, actorId: pending.actorId, destination: pending.destination,
    destinationPlayerId: pending.destinationPlayerId, effectMove: pending.effectMove,
    deckPosition: pending.deckPosition, cause: pending.cause, skipExitPrevention: true
  });
  return moved.ok ? { ...moved, state: { ...moved.state, stateRevision: pending.expectedRevision + 1 } } : moved;
}

export function declineExitPrevention(state: GameState, playerId: string, expectedRevision = state.stateRevision): ZoneMoveResult {
  const pending = state.pendingExitPrevention;
  if (!pending || pending.preventionPlayerId !== playerId || pending.usedActivatedPrevention ||
    expectedRevision !== state.stateRevision || pending.expectedRevision !== expectedRevision) {
    return { ok: false, state, reason: 'No current exit-prevention choice for this player' };
  }
  const { pendingExitPrevention: _pending, ...cleared } = state;
  return moveCardBetweenZones({ ...cleared, stateRevision: pending.expectedRevision }, {
    instanceId: pending.targetCardId, actorId: pending.actorId, destination: pending.destination,
    destinationPlayerId: pending.destinationPlayerId, effectMove: pending.effectMove,
    deckPosition: pending.deckPosition, cause: pending.cause, skipExitPrevention: true
  });
}

export function useExitPrevention(state: GameState, playerId: string, sourceCardId: string): ZoneMoveResult {
  const pending = state.pendingExitPrevention;
  if (!pending || pending.preventionPlayerId !== playerId || pending.usedActivatedPrevention ||
    pending.expectedRevision !== state.stateRevision || state.reactionWindow) return { ok: false, state, reason: 'No current exit-prevention choice for this player' };
  const targetPlayer = Object.values(state.players).find(player =>
    player.avatarZone.some(card => card.instanceId === pending.targetCardId) ||
    player.constructZone.some(card => card.instanceId === pending.targetCardId));
  const target = targetPlayer && [...targetPlayer.avatarZone, ...targetPlayer.constructZone].find(card => card.instanceId === pending.targetCardId);
  const shield = target?.preventionShields?.find(item => item.id === sourceCardId && item.kind === 'DESTRUCTION' && item.mode === 'ACTIVATED' && item.usesRemaining !== 0);
  if (!target || !shield || (shield.sourceControllerId ?? target.controllerId) !== playerId) {
    return { ok: false, state, reason: 'No eligible activated exit-prevention ability' };
  }
  const shields = target.preventionShields ?? [];
  const nextShields = shield.usesRemaining === undefined ? shields
    : shield.usesRemaining <= 1 ? shields.filter(item => item.id !== shield.id)
      : shields.map(item => item.id === shield.id ? { ...item, usesRemaining: item.usesRemaining - 1 } : item);
  const ownerEntry = Object.entries(state.players).find(([, player]) =>
    player.avatarZone.some(card => card.instanceId === target.instanceId) || player.constructZone.some(card => card.instanceId === target.instanceId));
  if (!ownerEntry) return { ok: false, state, reason: 'Exit target left the field' };
  const [ownerId, owner] = ownerEntry;
  const zone = owner.avatarZone.some(card => card.instanceId === target.instanceId) ? 'avatarZone' : 'constructZone';
  const nextPlayers = { ...state.players, [ownerId]: { ...owner, [zone]: owner[zone].map(card =>
    card.instanceId === target.instanceId ? { ...card, preventionShields: nextShields } : card) } };
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  const actorIndex = state.playerOrder.indexOf(playerId);
  if (!activePlayerId || actorIndex === -1 || state.playerOrder.length < 2) {
    return { ok: false, state, reason: 'Exit prevention requires at least two surviving players' };
  }
  const priorityOrder = [
    ...state.playerOrder.slice(actorIndex + 1),
    ...state.playerOrder.slice(0, actorIndex + 1)
  ];
  const priorityPlayerId = priorityOrder[0];
  if (!priorityPlayerId) return { ok: false, state, reason: 'Exit prevention requires a valid priority player' };
  const sequence = (state.reactionSequence ?? 0) + 1;
  const trigger = { type: 'ABILITY_USED' as const, actorId: playerId, targetInstanceId: sourceCardId, sourceInstanceId: sourceCardId };
  const chainEntry = {
    entryType: 'ACTIVATED_ABILITY' as const,
    sourceCardId,
    controllerId: playerId,
    triggerId: `exit-prevention:${pending.targetCardId}:${sourceCardId}`,
    effects: [],
    cancelled: false,
    eventId: `${state.id}:${pending.expectedRevision}:exit-prevention:${pending.targetCardId}`,
    respondedTo: trigger,
    exitPreventionTargetId: pending.targetCardId
  };
  const nextRevision = pending.expectedRevision + 1;
  return { ok: true, state: {
    ...state,
    players: nextPlayers,
    stateRevision: nextRevision,
    pendingExitPrevention: { ...pending, expectedRevision: nextRevision, usedActivatedPrevention: true },
    reactionSequence: sequence,
    reactionWindow: {
      id: `${state.id}:${sequence}:ABILITY_USED`,
      trigger,
      turnOwnerId: activePlayerId,
      priorityPlayerId,
      passedPlayerIds: [],
      priorityOrder,
      chain: [chainEntry],
      revision: 0
    }
  } };
}

export function beginEndPhaseDiscard(state: GameState, playerId: string): ZoneMoveResult {
  const player = state.players[playerId];
  if (!player || state.currentPhase !== 'END' || state.playerOrder[state.currentTurnPlayerIndex] !== playerId) {
    return { ok: false, state, reason: 'Only the active player may begin End Phase discard selection' };
  }
  if (state.pendingEndPhaseDiscardPlayerId || state.pendingDeckChoice || state.pendingHellChoice || state.pendingDeckSearchVerification || player.hand.length <= 7) {
    return { ok: false, state, reason: 'End Phase discard selection is not required or is already pending' };
  }
  const revision = (state.stateRevision ?? 0) + 1;
  return { ok: true, state: {
    ...state,
    stateRevision: revision,
    pendingEndPhaseDiscardPlayerId: playerId,
    pendingEndPhaseDiscardRevision: revision
  } };
}

/** Discard destination is unspecified by Rule Book 3.2; owner Hell is this app's routing convention. */
export function discardToHandLimit(
  state: GameState,
  playerId: string,
  selectedInstanceIds: string[],
  expectedRevision: number = state.stateRevision ?? 0,
  commandId?: string
): ZoneMoveResult {
  const player = state.players[playerId];
  if (commandId && state.processedCommandIds?.includes(commandId)) {
    return { ok: false, state, reason: 'Duplicate End Phase discard command' };
  }
  if (!player || state.pendingDeckChoice || state.pendingHellChoice || state.pendingDeckSearchVerification || state.pendingEndPhaseDiscardPlayerId !== playerId || state.currentPhase !== 'END' ||
    state.playerOrder[state.currentTurnPlayerIndex] !== playerId) {
    return { ok: false, state, reason: 'No pending End Phase discard selection for this player' };
  }
  if (state.pendingEndPhaseDiscardRevision !== expectedRevision || state.stateRevision !== expectedRevision) {
    return { ok: false, state, reason: 'Stale End Phase discard revision' };
  }
  const excess = Math.max(0, player.hand.length - 7);
  if (!Array.isArray(selectedInstanceIds) || selectedInstanceIds.length !== excess ||
    new Set(selectedInstanceIds).size !== excess || selectedInstanceIds.some(id => typeof id !== 'string' || !player.hand.some(card => card.instanceId === id))) {
    return { ok: false, state, reason: `Select exactly ${excess} distinct cards from your hand` };
  }
  let next: GameState = {
    ...state,
    pendingEndPhaseDiscardPlayerId: undefined,
    pendingEndPhaseDiscardRevision: undefined
  };
  for (const instanceId of selectedInstanceIds) {
    const moved = moveCardBetweenZones(next, { instanceId, actorId: playerId, destination: 'hell', effectMove: true });
    if (!moved.ok) return { ok: false, state, reason: moved.reason };
    next = moved.state;
  }
  next = {
    ...next,
    stateRevision: expectedRevision + 1,
    processedCommandIds: commandId
      ? [...(state.processedCommandIds ?? []), commandId].slice(-128)
      : state.processedCommandIds
  };
  return { ok: true, state: next };
}
