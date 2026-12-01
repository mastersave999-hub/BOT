import type { CardInstance, GameState } from './types';
import { validateAvatarZone, validateMagicPlay, getEffectiveCost, getColorlessGemInstanceIds, canUseMagicTypeThisTurn, getLegalSummonSlots, validateAvatarSummonRules, isHospitalRestrictedThisTurn } from './gameRules';
import { canPayCost } from './gemPayment';
import { canUseNormalMagicAsReactOnOwnBattle, effectiveMagicSubtype } from './reactionEngine';
import { classifyCard } from './hybridMode';
import { matchesCardName, parseCardNameRules, parseCardText, type CardTextCondition, type CardTextEffect, type CardTextSelector, type CardTextZone, type ParsedCardTextClause } from './cardTextAdapter';

/**
 * Phase 6: the single source of truth for which actions the game engine currently
 * authorizes for a hand card or an Avatar. The UI must render only the actions
 * returned here and must never derive legality on its own, so an action button can
 * only ever appear when the engine itself would accept the corresponding command.
 */

export type HandActionKind = 'SUMMON' | 'CAST' | 'SET' | 'CAST_REACT' | 'ACTIVATE_HAND';

export interface LegalHandAction {
  kind: HandActionKind;
  label: string;
}

export type AvatarActionKind = 'DECLARE_ATTACK';

export interface LegalAvatarAction {
  kind: AvatarActionKind;
  label: string;
}

export type ActivatedAbilitySourceZone = 'avatarZone' | 'constructZone' | 'magicZone' | 'landMagicZone' | 'hand' | 'hell';

export interface ActivatedAbilityCostSpec {
  kind: 'discard_from_hand' | 'sacrifice_avatar' | 'optional_servant_sacrifice' | 'survival_book_gem_payment';
  minCount: number;
  maxCount: number;
  candidateIds: string[];
  promptTh: string;
}

export interface ActivatedAbilityTargetSpec {
  kind: 'field_card' | 'magic_zone_servant' | 'hand_blue_avatar' | 'hell_choice_pending' | 'none';
  minCount: number;
  maxCount: number;
  candidateIds: string[];
  promptTh: string;
}

export interface LegalActivatedAbility {
  abilityIndex: number;
  sourceInstanceId: string;
  sourceZone: ActivatedAbilitySourceZone;
  label: string;
  sourceText: string;
  isOncePerTurn: boolean;
  usedThisTurn: boolean;
  canActivate: boolean;
  blockedReason?: string;
  costSpec: ActivatedAbilityCostSpec | null;
  targetSpec: ActivatedAbilityTargetSpec | null;
}

const HAND_ACTION_LABELS: Record<HandActionKind, string> = {
  SUMMON: 'อัญเชิญ (Summon)',
  CAST: 'ร่ายเวทย์ (Cast)',
  SET: 'ก่อสร้าง (Set)',
  CAST_REACT: 'ร่ายตอบโต้ (React Cast)',
  ACTIVATE_HAND: 'สั่งใช้จากมือ (Activate)'
};

const AVATAR_ACTION_LABELS: Record<AvatarActionKind, string> = {
  DECLARE_ATTACK: 'ประกาศโจมตี (Attack)'
};

function blockedByPendingChoice(state: GameState): boolean {
  return !!(
    state.pendingEndPhaseDiscardPlayerId ||
    state.pendingExitPrevention ||
    state.pendingDeckChoice ||
    state.pendingDeckSearchVerification ||
    state.pendingHellChoice ||
    state.pendingModalChoice ||
    state.pendingManualOverride ||
    state.reactionWindow
  );
}

function isNotActivePlayer(state: GameState, playerId: string): boolean {
  return state.playerOrder[state.currentTurnPlayerIndex] !== playerId;
}

/**
 * Returns every hand-card action the engine authorizes right now, in priority order.
 * An empty result means the engine allows nothing for this card in the current state.
 */
export function deriveLegalHandActions(
  state: GameState,
  playerId: string,
  handCard: CardInstance
): LegalHandAction[] {
  const player = state.players[playerId];
  if (!player) return [];
  if (!player.hand.some(card => card.instanceId === handCard.instanceId)) return [];
  if (isNotActivePlayer(state, playerId)) return [];
  if (blockedByPendingChoice(state)) return [];
  // Auto-Strict rooms only allow cards the engine resolves 100% automatically.
  if (state.ruleMode === 'AUTO_STRICT' && classifyCard(handCard.card).status !== 'VERIFIED_WORKING') return [];

  const inMainPhase = state.currentPhase === 'MAIN';
  const normalTreatedAsReact = canUseNormalMagicAsReactOnOwnBattle(state, playerId, handCard.card);
  const actions: LegalHandAction[] = [];

  if (handCard.card.type === 'Avatar') {
    if (inMainPhase &&
      !validateAvatarSummonRules(state, playerId, handCard) &&
      !validateAvatarZone({ avatarZone: [...player.avatarZone, handCard] })) {
      // The engine authorizes SUMMON only when the Cost Step can actually succeed,
      // using the effective Cost after continuous Land Magic auras (e.g. "สภาแบงค์").
      const effectiveCost = getEffectiveCost(state, playerId, handCard);
      const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
      if (canPayCost(player.hand, handCard, effectiveCost, { colorlessGemInstanceIds })) {
        actions.push({ kind: 'SUMMON', label: HAND_ACTION_LABELS.SUMMON });
      }
    }
    const handAbilities = deriveLegalActivatedAbilities(state, playerId, handCard, 'hand');
    if (handAbilities.some(ability => ability.canActivate)) {
      actions.push({ kind: 'ACTIVATE_HAND', label: HAND_ACTION_LABELS.ACTIVATE_HAND });
    }
    return actions;
  }

  if (handCard.card.type === 'Construct') {
    if (inMainPhase && player.constructZone.length < 3 &&
      !player.constructZone.some(card => card.card.name === handCard.card.name)) {
      const effectiveCost = getEffectiveCost(state, playerId, handCard);
      const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
      if (canPayCost(player.hand, handCard, effectiveCost, { colorlessGemInstanceIds })) {
        actions.push({ kind: 'SET', label: HAND_ACTION_LABELS.SET });
      }
    }
    return actions;
  }

  if (handCard.card.type === 'Magic') {
    // A Normal Magic converted to React timing by its own text takes priority.
    if (normalTreatedAsReact && !validateMagicPlay(state, playerId, 'React', true)) {
      return [{ kind: 'CAST_REACT', label: HAND_ACTION_LABELS.CAST_REACT }];
    }
    if (inMainPhase) {
      const subtype = effectiveMagicSubtype(handCard.card);
      if (!validateMagicPlay(state, playerId, subtype, false)) {
        return [{ kind: 'CAST', label: HAND_ACTION_LABELS.CAST }];
      }
    }
    return [];
  }

  return [];
}

/**
 * 1-based Avatar Zone slots the engine authorizes for summoning `handCard`
 * right now (empty when the summon itself is not legal). The UI slot chooser
 * renders exactly these slots and nothing else.
 */
export function deriveLegalSummonSlots(
  state: GameState,
  playerId: string,
  handCard: CardInstance
): number[] {
  const player = state.players[playerId];
  if (!player) return [];
  if (!player.hand.some(card => card.instanceId === handCard.instanceId)) return [];
  if (isNotActivePlayer(state, playerId)) return [];
  if (blockedByPendingChoice(state)) return [];
  if (state.currentPhase !== 'MAIN') return [];
  if (handCard.card.type !== 'Avatar') return [];
  if (validateAvatarSummonRules(state, playerId, handCard)) return [];
  if (validateAvatarZone({ avatarZone: [...player.avatarZone, handCard] })) return [];
  const effectiveCost = getEffectiveCost(state, playerId, handCard);
  const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
  if (!canPayCost(player.hand, handCard, effectiveCost, { colorlessGemInstanceIds })) return [];
  return getLegalSummonSlots(player, handCard);
}

const PHASE_LABELS_TH: Record<GameState['currentPhase'], string> = {
  DRAW: 'Draw Phase',
  MAIN: 'Main Phase',
  BATTLE: 'Battle Phase',
  END: 'End Phase'
};

/**
 * Companion to `deriveLegalHandActions`: when the engine authorizes nothing for a
 * hand card, this returns a short player-facing reason in Thai that mirrors the
 * exact checks above (phase, zone limits, Cost/GEM payment), so the disabled
 * action bar explains itself instead of showing a generic message.
 */
export function describeBlockedHandReason(
  state: GameState,
  playerId: string,
  handCard: CardInstance
): string {
  const player = state.players[playerId];
  if (!player || !player.hand.some(card => card.instanceId === handCard.instanceId)) {
    return 'การ์ดไม่อยู่บนมือแล้ว';
  }
  if (isNotActivePlayer(state, playerId)) return 'ไม่ใช่เทิร์นของคุณ';
  if (blockedByPendingChoice(state)) return 'รอเลือกการ์ดหรือตอบโต้อยู่';
  if (state.ruleMode === 'AUTO_STRICT' && classifyCard(handCard.card).status !== 'VERIFIED_WORKING') {
    return 'โหมด Auto-Strict: การ์ดนี้ยังไม่รองรับ';
  }

  const inMainPhase = state.currentPhase === 'MAIN';
  const waitingForMain = `รอ Main Phase (ตอนนี้ช่วง ${PHASE_LABELS_TH[state.currentPhase]})`;
  const costReason = (effectiveCost: number) => `Cost / GEM ไม่พอ (ต้องการ ${effectiveCost})`;

  if (handCard.card.type === 'Avatar') {
    if (!inMainPhase) return waitingForMain;
    const summonRuleError = validateAvatarSummonRules(state, playerId, handCard);
    if (summonRuleError) return summonRuleError;
    if (validateAvatarZone({ avatarZone: [...player.avatarZone, handCard] })) {
      return 'Avatar Zone เต็มหรือชนิดการ์ดไม่ถูกต้อง';
    }
    return costReason(getEffectiveCost(state, playerId, handCard));
  }

  if (handCard.card.type === 'Construct') {
    if (!inMainPhase) return waitingForMain;
    if (player.constructZone.length >= 3) return 'Construct Zone เต็มแล้ว (3/3)';
    if (player.constructZone.some(card => card.card.name === handCard.card.name)) {
      return 'มี Construct ชื่อนี้อยู่แล้ว (ห้ามซ้ำ)';
    }
    return costReason(getEffectiveCost(state, playerId, handCard));
  }

  if (handCard.card.type === 'Magic') {
    const normalTreatedAsReact = canUseNormalMagicAsReactOnOwnBattle(state, playerId, handCard.card);
    if (normalTreatedAsReact) {
      const reactBlock = validateMagicPlay(state, playerId, 'React', true);
      if (reactBlock) {
        // Outside Main Phase the React timing is the only path; inside Main Phase
        // the Normal cast below is what matters, so diagnose that instead.
        if (!inMainPhase) return waitingForMain;
      } else {
        return 'ร่ายตอบโต้ (React Cast) พร้อมใช้';
      }
    }
    if (!inMainPhase) return waitingForMain;
    const subtype = effectiveMagicSubtype(handCard.card);
    const block = validateMagicPlay(state, playerId, subtype, false);
    if (!block) return 'ร่ายเวทย์ (Cast) พร้อมใช้';
    if (state.reactionWindow) return 'กำลังแก้ผลการ์ดอื่นอยู่';
    if (!canUseMagicTypeThisTurn(player, subtype)) return `${subtype} Magic ใช้ไปแล้วเทิร์นนี้`;
    // Already in Main Phase here, so "waiting for Main Phase" would be nonsense —
    // a React Magic blocked in Main Phase simply has no response window to live in.
    if (subtype === 'React' && !state.reactionWindow) {
      return 'React Magic ใช้ได้เฉพาะตอนตอบโต้การ์ดฝ่ายตรงข้ามเท่านั้น (ไม่สามารถร่ายใน Main Phase ได้)';
    }
    return 'เอนจินยังไม่อนุญาตการกระทำสำหรับการ์ดนี้';
  }

  return 'เอนจินยังไม่อนุญาตการกระทำสำหรับการ์ดนี้';
}

/**
 * Returns every action the engine authorizes for an Avatar already on the field,
 * such as declaring an attack during the Battle Phase.
 */
export function deriveLegalAvatarActions(
  state: GameState,
  playerId: string,
  avatar: CardInstance
): LegalAvatarAction[] {
  const player = state.players[playerId];
  if (!player) return [];
  if (!player.avatarZone.some(card => card.instanceId === avatar.instanceId)) return [];
  if (avatar.card.type === 'Construct') return [];
  if (isNotActivePlayer(state, playerId)) return [];
  if (state.currentPhase !== 'BATTLE') return [];
  if (blockedByPendingChoice(state)) return [];
  if (state.battleContext) return [];
  // AD_MUA first round: no player may attack until the last player of the round
  // has taken a turn. The original seat count is used (the players record keeps
  // eliminated Ad-Mua players), so a round-1 elimination cannot release the lock early.
  if (state.mode === 'AD_MUA' && state.turnNumber < Object.keys(state.players).length) return [];
  if (avatar.isRested) return [];
  if (isHospitalRestrictedThisTurn(state, playerId, avatar.card.name)) return [];
  return [{ kind: 'DECLARE_ATTACK', label: AVATAR_ACTION_LABELS.DECLARE_ATTACK }];
}

function checkClauseCondition(state: GameState, actorId: string, condition: CardTextCondition): string | null {
  const targetPlayerId = condition.controller === 'self'
    ? actorId
    : state.playerOrder.find(id => id !== actorId);
  const targetPlayer = targetPlayerId ? state.players[targetPlayerId] : undefined;
  if (!targetPlayer) return 'ไม่พบผู้เล่นตามเงื่อนไข';
  if (condition.kind === 'construct_name') {
    const ok = targetPlayer.constructZone.some(c =>
      matchesCardName(c.nameOverride ?? c.card.name, condition.name, parseCardNameRules(c.card)));
    return ok ? null : `ต้องมี Construct "${condition.name.value}" บน Construct Zone`;
  }
  if (condition.kind === 'avatar_name') {
    const ok = targetPlayer.avatarZone.some(c =>
      matchesCardName(c.nameOverride ?? c.card.name, condition.name, parseCardNameRules(c.card)));
    return ok ? null : `ต้องควบคุม Avatar "${condition.name.value}" บน Avatar Zone`;
  }
  if (condition.kind === 'avatar_symbol') {
    const ok = targetPlayer.avatarZone.some(c =>
      (c.symbolOverride ?? c.card.symbol ?? '').includes(condition.symbol));
    return ok ? null : `ต้องมี Avatar Symbol ${condition.symbol} บน Avatar Zone`;
  }
  if (condition.kind === 'hell_count') {
    const matching = targetPlayer.hell.filter(c =>
      (!condition.cardType || c.card.type === condition.cardType) &&
      (!condition.nameIncludes || (c.nameOverride ?? c.card.name).includes(condition.nameIncludes)));
    return matching.length >= condition.minimum ? null : `การ์ดในนรกไม่ครบตามเงื่อนไข (${condition.minimum} ใบ)`;
  }
  if (condition.kind === 'zone_count') {
    const count = targetPlayer[condition.zone].length;
    const ok = condition.comparison === 'at_least' ? count >= condition.value
      : condition.comparison === 'at_most' ? count <= condition.value
      : count === condition.value;
    return ok ? null : 'จำนวนการ์ดในโซนไม่ตรงตามเงื่อนไข';
  }
  if (condition.kind === 'critical') {
    return targetPlayer.isCritical ? null : 'ต้องอยู่ในสถานะสาหัส';
  }
  return null;
}

function zoneLabelForInstance(state: GameState, instanceId: string): { zoneName: 'avatarZone' | 'constructZone' | 'magicZone' | 'hell' | 'deck' | 'hand' | 'lifeDeck'; label: CardTextZone; specificFieldLabel?: CardTextZone } | null {
  for (const pid of state.playerOrder) {
    const p = state.players[pid];
    if (!p) continue;
    for (const zoneName of ['avatarZone', 'constructZone', 'magicZone', 'hell', 'deck', 'hand', 'lifeDeck'] as const) {
      if (p[zoneName].some(card => card.instanceId === instanceId)) {
        const specificFieldLabel: CardTextZone | undefined = zoneName === 'avatarZone' ? 'Avatar Zone'
          : zoneName === 'constructZone' ? 'Construct Zone' : zoneName === 'magicZone' ? 'Magic Zone' : undefined;
        const label: CardTextZone = specificFieldLabel ?? (zoneName === 'hell' ? 'ในนรก' : zoneName === 'deck' ? 'จาก Deck' : zoneName === 'hand' ? 'บนมือ' : 'LIFE');
        return { zoneName, label, specificFieldLabel };
      }
    }
  }
  return null;
}

function findMatchingTargetsForClause(
  state: GameState,
  actorId: string,
  clause: ParsedCardTextClause,
  effect: CardTextEffect
): CardInstance[] {
  const selector: CardTextSelector | undefined = clause.selector;
  const requiredType =
    effect.kind === 'destroy_construct' || effect.kind === 'bounce_construct' || effect.kind === 'banish_construct' ? 'Construct'
    : effect.kind === 'recover_from_hell' ? effect.cardType
    : effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar' ||
      effect.kind === 'sacrifice_avatar' || effect.kind === 'modify_power' || effect.kind === 'set_power' ||
      effect.kind === 'change_symbol' || effect.kind === 'change_control' || effect.kind === 'summon_from_hell' ||
      effect.kind === 'grant_keyword' || effect.kind === 'relocate_to_magic_zone' || effect.kind === 'swap_cost_power' ||
      effect.kind === 'bounce_from_magic_zone' || effect.kind === 'gal_capture_opponent_avatar' ||
      effect.kind === 'summon_servant_from_magic_zone' || effect.kind === 'bt09_061_watch_battle_win' ||
      effect.kind === 'blank_avatar_abilities'
      ? 'Avatar'
      : undefined;

  const pool: CardInstance[] = effect.kind === 'summon_servant_from_magic_zone'
    ? (state.players[actorId]?.magicZone ?? [])
    : effect.kind === 'return_to_deck' && /นรก/.test(clause.source)
      ? (state.players[actorId]?.hell ?? [])
      : state.playerOrder.flatMap(pid => {
          const p = state.players[pid];
          if (!p) return [];
          return [...p.avatarZone, ...p.constructZone, ...p.magicZone];
        });

  return pool.filter(target => {
    if (requiredType && target.card.type !== requiredType) return false;
    if (selector?.cardTypes.length && !selector.cardTypes.includes(target.card.type)) return false;
    if (selector?.symbol !== undefined && !(target.symbolOverride ?? target.card.symbol)?.includes(selector.symbol)) return false;
    if (selector?.name && effect.kind !== 'recover_from_hell' &&
      !matchesCardName(target.nameOverride ?? target.card.name, selector.name, parseCardNameRules(target.card))) return false;
    if (selector?.cost && (selector.cost.comparison === 'at_most' ? target.card.cost > selector.cost.value : target.card.cost < selector.cost.value)) return false;
    if (selector?.rested !== undefined && target.isRested !== selector.rested) return false;
    if (selector?.keywords?.length) {
      const hasKw = selector.keywords.some(keyword =>
        (target.card.mainEffect ?? '').includes(keyword) ||
        (target.keywordGrants ?? []).some(grant => grant.keyword === keyword) ||
        (target.grantedKeywords ?? []).includes(keyword));
      if (!hasKw) return false;
    }
    if (selector?.controller === 'self' && target.controllerId !== actorId) return false;
    if (selector?.controller === 'opponent' && target.controllerId === actorId) return false;
    if (effect.kind === 'sacrifice_avatar' && target.controllerId !== actorId) return false;
    if (effect.kind === 'change_control' && target.controllerId === actorId) return false;
    if (effect.kind === 'summon_servant_from_magic_zone') {
      const actor = state.players[actorId];
      if (!actor || validateAvatarZone({ avatarZone: [...actor.avatarZone, target] }) !== null) return false;
    }
    if (selector?.zones.length && effect.kind !== 'summon_servant_from_magic_zone' && !(effect.kind === 'return_to_deck' && /นรก/.test(clause.source))) {
      const z = zoneLabelForInstance(state, target.instanceId);
      if (!z) return false;
      const matchesZone = selector.zones.includes(z.label) || (!!z.specificFieldLabel && selector.zones.includes('บนสนาม'));
      if (!matchesZone) return false;
    }
    return true;
  });
}

function effectNeedsTarget(effect: CardTextEffect): boolean {
  if ('target' in effect && effect.target === 'source_avatar') return false;
  if (effect.kind === 'grant_keyword' && effect.target === 'all_own_avatars') return false;
  if (effect.kind === 'blank_avatar_abilities' && effect.targetScope === 'ALL_FIELD') return false;
  return (
    effect.kind === 'modify_power' || effect.kind === 'set_power' || effect.kind === 'change_symbol' ||
    effect.kind === 'change_control' || effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' ||
    effect.kind === 'banish_avatar' || effect.kind === 'destroy_construct' || effect.kind === 'bounce_construct' ||
    effect.kind === 'banish_construct' || effect.kind === 'return_to_deck' || effect.kind === 'sacrifice_avatar' ||
    effect.kind === 'grant_keyword' || effect.kind === 'relocate_to_magic_zone' || effect.kind === 'swap_cost_power' ||
    effect.kind === 'bounce_from_magic_zone' || effect.kind === 'summon_servant_from_magic_zone' ||
    (effect.kind === 'blank_avatar_abilities' && effect.targetScope === 'SINGLE')
  );
}

/**
 * Single source of truth for all Activated Abilities (`สั่งใช้` / `เทิร์นละครั้ง สั่งใช้`)
 * on a card in `avatarZone`, `constructZone`, `magicZone`, `landMagicZone`, or `hand`.
 */
export function deriveLegalActivatedAbilities(
  state: GameState,
  playerId: string,
  sourceCard: CardInstance,
  sourceZone: ActivatedAbilitySourceZone
): LegalActivatedAbility[] {
  const player = state.players[playerId];
  if (!player) return [];
  const isLandMagic = sourceZone === 'landMagicZone' && state.landMagicZone?.instanceId === sourceCard.instanceId;
  if (!isLandMagic && sourceCard.controllerId !== playerId) return [];

  const parsed = parseCardText(sourceCard.card);
  const activatedClauses = sourceCard.registeredActivatedAbilities?.length
    ? sourceCard.registeredActivatedAbilities
    : parsed.clauses.filter(clause => clause.timing.mode === 'ACTIVATED');
  if (activatedClauses.length === 0) return [];

  const isVerified = classifyCard(sourceCard.card).status === 'VERIFIED_WORKING';
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  const results: LegalActivatedAbility[] = [];

  for (let abilityIndex = 0; abilityIndex < activatedClauses.length; abilityIndex += 1) {
    const clause = activatedClauses[abilityIndex];
    const isHandActivation = /^\s*สั่งใช้\s+จาก(?:บน)?มือ/.test(clause.source);
    const isHellActivation = /^\s*สั่งใช้\s+จากนรก/.test(clause.source);
    const isMagicZoneActivation = /^\s*สั่งใช้\s+จาก\s*Magic Zone/.test(clause.source);
    if (sourceZone === 'hand' && !isHandActivation) continue;
    if (sourceZone !== 'hand' && isHandActivation) continue;
    if (sourceZone === 'hell' && !isHellActivation) continue;
    if (sourceZone !== 'hell' && isHellActivation) continue;
    if (isMagicZoneActivation && sourceZone !== 'magicZone') continue;

    const isOncePerTurn = clause.timing.frequency === 'ONCE_PER_TURN';
    const usageKey = `${state.turnNumber}:${playerId}:${sourceCard.instanceId}:card-text:${abilityIndex}`;
    const usedThisTurn = isOncePerTurn && Boolean(state.triggerUsage?.includes(usageKey));
    const label = isOncePerTurn ? 'เทิร์นละครั้ง สั่งใช้' : isHandActivation ? 'สั่งใช้จากมือ' : isHellActivation ? 'สั่งใช้จากนรก' : isMagicZoneActivation ? 'สั่งใช้จาก Magic Zone' : 'สั่งใช้';

    const buildBlocked = (blockedReason: string): LegalActivatedAbility => ({
      abilityIndex,
      sourceInstanceId: sourceCard.instanceId,
      sourceZone,
      label,
      sourceText: clause.source,
      isOncePerTurn,
      usedThisTurn,
      canActivate: false,
      blockedReason,
      costSpec: null,
      targetSpec: null
    });

    if (state.ruleMode === 'AUTO_STRICT' && !isVerified) {
      results.push(buildBlocked('โหมด Auto-Strict: การ์ดนี้ยังไม่รองรับ'));
      continue;
    }
    if (clause.unresolved.length > 0 || clause.effects.length === 0) {
      results.push(buildBlocked('ความสามารถนี้ยังไม่รองรับแบบอัตโนมัติ'));
      continue;
    }
    if (blockedByPendingChoice(state)) {
      results.push(buildBlocked('รอแก้ผลหรือเลือกการ์ดอื่นอยู่'));
      continue;
    }
    if (sourceZone === 'avatarZone' && sourceCard.abilitiesBlankedUntilTurnNumber !== undefined && sourceCard.abilitiesBlankedUntilTurnNumber >= state.turnNumber) {
      results.push(buildBlocked('Avatar สูญเสียความสามารถทั้งหมดจนจบเทิร์น'));
      continue;
    }
    if (!isLandMagic && isHospitalRestrictedThisTurn(state, playerId, sourceCard.card.name)) {
      results.push(buildBlocked('การ์ดที่ขึ้นมือจาก "โรงบาล" ไม่สามารถใช้ความสามารถในเทิร์นนี้'));
      continue;
    }

    const explicitlyAnyTurn = /ในเทิร์นใครก็ได้/.test(clause.source);
    const explicitlyLifeAttacked = /เมื่อเราถูกโจมตี LIFE Card Zone/.test(clause.source);
    const explicitlyBattle = /Battle Phase|ช่วง Battle Phase|ช่วงต่อสู้/.test(clause.source);
    const explicitlyOpponentTurn = /เทิร์นฝ่ายตรงข้าม|ในเทิร์นของฝ่ายตรงข้าม/.test(clause.source);
    const timingAllowed = explicitlyAnyTurn
      ? Boolean(state.reactionWindow)
      : explicitlyLifeAttacked
        ? Boolean(state.battleContext?.targetType === 'LIFE' && state.battleContext.targetPlayerId === playerId)
        : explicitlyOpponentTurn
          ? activePlayerId !== playerId
          : explicitlyBattle ? state.currentPhase === 'BATTLE' && activePlayerId === playerId
            : state.currentPhase === 'MAIN' && activePlayerId === playerId;
    if (!timingAllowed) {
      results.push(buildBlocked(
        explicitlyAnyTurn ? 'ใช้ได้เมื่อฝ่ายตรงข้ามใช้ความสามารถการ์ด (Reaction Window)'
          : explicitlyLifeAttacked ? 'ใช้ได้เมื่อถูกโจมตี LIFE Card Zone ขณะอยู่ในสถานะสาหัส'
          : explicitlyOpponentTurn ? 'ใช้ได้เฉพาะเทิร์นฝ่ายตรงข้าม'
          : explicitlyBattle ? 'ใช้ได้เฉพาะช่วง Battle Phase ของเรา'
          : activePlayerId !== playerId ? 'ไม่ใช่เทิร์นของคุณ'
          : `ใช้ได้เฉพาะ Main Phase (ตอนนี้ ${PHASE_LABELS_TH[state.currentPhase]})`
      ));
      continue;
    }

    if (usedThisTurn) {
      results.push(buildBlocked('ใช้ความสามารถนี้ไปแล้วในเทิร์นนี้ (เทิร์นละครั้ง)'));
      continue;
    }

    const magicType = parsed.magicUse.abilityConsumesMagicType;
    if (magicType && player.usedMagicTypesThisTurn.has(magicType)) {
      results.push(buildBlocked(`${magicType} Magic ใช้โควต้าไปแล้วในเทิร์นนี้`));
      continue;
    }

    const failedCond = clause.conditions.map(c => checkClauseCondition(state, playerId, c)).find(Boolean);
    if (failedCond) {
      results.push(buildBlocked(failedCond));
      continue;
    }

    // Specialized composite activated abilities
    const primaryEffect = clause.effects[0];
    if (primaryEffect.kind === 'bt09_020_hand_summon') {
      const summonRuleErr = validateAvatarSummonRules(state, playerId, sourceCard);
      if (summonRuleErr) {
        results.push(buildBlocked(summonRuleErr));
        continue;
      }
      const servants = [...player.avatarZone, ...player.magicZone.filter(c => c.card.type === 'Avatar')]
        .filter(c => (c.nameOverride ?? c.card.name).includes('ข้ารับใช้ของ มนุษย์ดาว R18'));
      const needsSlotFree = player.avatarZone.length >= 3;
      const hasBoardServant = player.avatarZone.some(c => (c.nameOverride ?? c.card.name).includes('ข้ารับใช้ของ มนุษย์ดาว R18'));
      if (needsSlotFree && !hasBoardServant) {
        results.push(buildBlocked('Avatar Zone เต็ม (3/3) และไม่มีข้ารับใช้บน Avatar Zone ให้ส่งลงนรก'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label,
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: {
          kind: 'optional_servant_sacrifice',
          minCount: needsSlotFree ? 1 : 0,
          maxCount: Math.min(2, servants.length),
          candidateIds: servants.map(c => c.instanceId),
          promptTh: 'เลือกส่ง "ข้ารับใช้ของ มนุษย์ดาว R18" สูงสุด 2 ใบลงนรก (ใบละ +3 POWER)'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'survival_book_summon') {
      if (sourceCard.placedOnMagicZoneTurn === undefined || state.turnNumber <= sourceCard.placedOnMagicZoneTurn) {
        results.push(buildBlocked('ต้องรอครบ 1 เทิร์นหลังวางไว้บน Magic Zone'));
        continue;
      }
      const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
      const eligibleBlueAvatars = player.hand.filter(card => {
        if (card.card.type !== 'Avatar' || card.card.color !== 'ฟ้า') return false;
        if (validateAvatarSummonRules(state, playerId, card) !== null) return false;
        if (validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) !== null) return false;
        const discountedCost = getEffectiveCost(state, playerId, card, { magicZoneDiscount: 2 });
        return canPayCost(player.hand, card, discountedCost, { colorlessGemInstanceIds });
      });
      if (eligibleBlueAvatars.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar สีฟ้าบนมือที่อัญเชิญได้ (หรือ GEM ไม่พอหลังลด Cost 2)'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label,
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: {
          kind: 'survival_book_gem_payment',
          minCount: 0,
          maxCount: player.hand.length,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือสำหรับจ่ายค่า GEM (Cost ลด 2)'
        },
        targetSpec: {
          kind: 'hand_blue_avatar',
          minCount: 1,
          maxCount: 1,
          candidateIds: eligibleBlueAvatars.map(c => c.instanceId),
          promptTh: 'เลือก Avatar สีฟ้าบนมือ 1 ใบเพื่ออัญเชิญทันที (Cost ลด 2)'
        }
      });
      continue;
    }

    // Standard cost validation
    let costSpec: ActivatedAbilityCostSpec | null = null;
    if (clause.cost) {
      const sel = 'selector' in clause.cost ? clause.cost.selector : undefined;
      if (clause.cost.kind === 'discard_from_hand') {
        const candidates = player.hand.filter(card =>
          (!sel?.cardTypes.length || sel.cardTypes.includes(card.card.type)) &&
          (sel?.symbol === undefined || card.card.symbol === sel.symbol));
        if (candidates.length < clause.cost.count) {
          results.push(buildBlocked(`ต้องทิ้งการ์ดบนมือ ${clause.cost.count} ใบ แต่มีการ์ดไม่พอ`));
          continue;
        }
        costSpec = {
          kind: 'discard_from_hand',
          minCount: clause.cost.count,
          maxCount: clause.cost.count,
          candidateIds: candidates.map(c => c.instanceId),
          promptTh: `เลือกทิ้งการ์ดจากมือ ${clause.cost.count} ใบเป็นค่า Cost`
        };
      } else if (clause.cost.kind === 'sacrifice_avatar') {
        const candidates = player.avatarZone.filter(card =>
          card.card.type === 'Avatar' &&
          (!sel?.cardTypes.length || sel.cardTypes.includes(card.card.type)) &&
          (!sel?.symbol || (card.symbolOverride ?? card.card.symbol ?? '').includes(sel.symbol)));
        if (candidates.length < clause.cost.count) {
          results.push(buildBlocked(`ต้องเซ่นไหว้ Avatar บนสนาม ${clause.cost.count} ใบ แต่ไม่พอ`));
          continue;
        }
        costSpec = {
          kind: 'sacrifice_avatar',
          minCount: clause.cost.count,
          maxCount: clause.cost.count,
          candidateIds: candidates.map(c => c.instanceId),
          promptTh: `เลือกเซ่นไหว้ Avatar บนสนาม ${clause.cost.count} ใบเป็นค่า Cost`
        };
      } else {
        results.push(buildBlocked('รูปแบบ Cost ยังไม่รองรับ'));
        continue;
      }
    }

    // Standard target validation
    let targetSpec: ActivatedAbilityTargetSpec | null = null;
    if (primaryEffect.kind === 'hospital_recover_from_hell') {
      const hellTargets = player.hell.filter(c => c.card.type === 'Avatar' && (c.card.cost ?? 0) <= 3);
      if (hellTargets.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar ที่ Cost ไม่เกิน 3 ในนรกฝ่ายเรา'));
        continue;
      }
      targetSpec = {
        kind: 'hell_choice_pending',
        minCount: 0,
        maxCount: 0,
        candidateIds: hellTargets.map(c => c.instanceId),
        promptTh: 'เลือก Avatar Cost ≤ 3 จากนรกฝ่ายเราขึ้นมือ (จะเปิดหน้าต่างนรกหลังจ่าย Cost)'
      };
    } else if (primaryEffect.kind === 'recover_from_hell') {
      const hellPool = primaryEffect.fromOpponentHell
        ? state.playerOrder.filter(id => id !== playerId).flatMap(id => state.players[id]?.hell ?? [])
        : player.hell;
      const matches = hellPool.filter(c =>
        c.card.type === primaryEffect.cardType &&
        (!primaryEffect.magicSubtype || c.card.subtype === primaryEffect.magicSubtype) &&
        (primaryEffect.costAtLeast === undefined || (c.card.cost ?? 0) >= primaryEffect.costAtLeast) &&
        (primaryEffect.costAtMost === undefined || (c.card.cost ?? 0) <= primaryEffect.costAtMost) &&
        (primaryEffect.gemAtLeast === undefined || (c.card.gem ?? 0) >= primaryEffect.gemAtLeast) &&
        (!primaryEffect.excludeOnlyOne || !c.card.isOnlyOne) &&
        (!primaryEffect.name || matchesCardName(c.card.name, primaryEffect.name, parseCardNameRules(c.card)))
      );
      if (matches.length < primaryEffect.count) {
        results.push(buildBlocked(primaryEffect.fromOpponentHell
          ? 'ไม่มีการ์ดเป้าหมายที่ตรงเงื่อนไขในนรกฝ่ายตรงข้าม'
          : 'ไม่มีการ์ดเป้าหมายที่ตรงเงื่อนไขในนรกฝ่ายเรา'));
        continue;
      }
      targetSpec = {
        kind: 'hell_choice_pending',
        minCount: 0,
        maxCount: 0,
        candidateIds: matches.map(c => c.instanceId),
        promptTh: primaryEffect.fromOpponentHell
          ? 'เปิดหน้าต่างเลือกการ์ดจากนรกฝ่ายตรงข้าม'
          : 'เปิดหน้าต่างเลือกการ์ดจากนรกฝ่ายเรา'
      };
    } else {
      const targetEffect = clause.effects.find(effectNeedsTarget);
      if (targetEffect) {
        const targetCount = targetEffect.kind === 'return_to_deck' ? targetEffect.count : 1;
        const candidates = findMatchingTargetsForClause(state, playerId, clause, targetEffect);
        if (candidates.length < targetCount) {
          results.push(buildBlocked(
            targetEffect.kind === 'summon_servant_from_magic_zone'
              ? 'ไม่มี "ข้ารับใช้ของ มนุษย์ดาว R18" ใน Magic Zone (หรือ Avatar Zone เต็ม)'
              : 'ไม่มีเป้าหมายที่ตรงตามเงื่อนไขความสามารถ'
          ));
          continue;
        }
        targetSpec = {
          kind: targetEffect.kind === 'summon_servant_from_magic_zone' ? 'magic_zone_servant' : 'field_card',
          minCount: targetCount,
          maxCount: targetCount,
          candidateIds: candidates.map(c => c.instanceId),
          promptTh: targetEffect.kind === 'summon_servant_from_magic_zone'
            ? 'เลือก "ข้ารับใช้ของ มนุษย์ดาว R18" ใน Magic Zone 1 ใบเพื่ออัญเชิญ'
            : `เลือกเป้าหมาย ${targetCount} ใบสำหรับความสามารถ`
        };
      }
    }

    results.push({
      abilityIndex,
      sourceInstanceId: sourceCard.instanceId,
      sourceZone,
      label,
      sourceText: clause.source,
      isOncePerTurn,
      usedThisTurn,
      canActivate: true,
      costSpec,
      targetSpec
    });
  }

  return results;
}

