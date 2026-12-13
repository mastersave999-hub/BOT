import type { CardInstance, GameState } from './types';
import { validateAvatarZone, getRemainingAvatarSlots, validateMagicPlay, getEffectiveCost, getColorlessGemInstanceIds, canUseMagicTypeThisTurn, getLegalSummonSlots, validateAvatarSummonRules, isAvatarLockedByArthurThisTurn, isHospitalRestrictedThisTurn, hasUsedOncePerGame, isPlayerInCriticalState, normalizeCardNameText } from './gameRules';
import { checkModificationEquip } from './equipLegality';
import { canPayCost } from './gemPayment';
import { canUseNormalMagicAsReactOnOwnBattle, effectiveMagicSubtype, hasEligibleDestroyedManaoForTrigger, hasEligibleDestroyedMigraineForPostdrome, hasEligibleDestroyedShivaForWheelchair, hasOpponentAvatarOrMagicActionForGanesha } from './reactionEngine';
import { classifyCard } from './hybridMode';
import { matchesCardName, parseCardNameRules, parseCardText, type CardTextCondition, type CardTextEffect, type CardTextSelector, type CardTextZone, type ParsedCardTextClause } from './cardTextAdapter';
import { isAdMuaFirstRoundAttackLocked } from './turnEngine';
import { getLegalDuoPartnerIds } from './combatKeywords';
import type { AiEffectAst } from './ai/effectAst';
import { analyzeAstClauseRequirements, isActivatedAstClause } from './ai/astEngineAdapter';
import { getRuntimeExecutionMode, modeAllowsAutoExecution, peekRuntimeCompileStatus } from './ai/runtimeFallback';
import { getVerifiedStaticAst, toRawAiEffectAst } from './ai/verifiedStaticAsts';
import { avatarHasSymbol, calculateEffectiveCost, calculateEffectiveSymbol, cardMatchesName, hasOneForAllEquipped, isBt12042AttackRestrictedCard } from './layers';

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

export type AvatarActionKind = 'DECLARE_ATTACK' | 'DECLARE_DUO';

export interface LegalAvatarAction {
  kind: AvatarActionKind;
  label: string;
}

export type ActivatedAbilitySourceZone = 'avatarZone' | 'constructZone' | 'magicZone' | 'landMagicZone' | 'attached' | 'hand' | 'hell' | 'darkDimension';

export interface ActivatedAbilityCostSpec {
  kind: 'discard_from_hand' | 'sacrifice_avatar' | 'optional_servant_sacrifice' | 'survival_book_gem_payment' | 'rm01_021_gem_payment' | 'exile_attached' | 'banish_from_hell' | 'send_magic_zone_to_hell' | 'banish_from_magic_zone';
  minCount: number;
  maxCount: number;
  candidateIds: string[];
  promptTh: string;
  requiredExactGemSum?: number;
  distinctNames?: boolean;
}

export interface ActivatedAbilityTargetSpec {
  kind: 'field_card' | 'magic_zone_servant' | 'magic_zone_mango' | 'hand_blue_avatar' | 'hell_choice_pending' | 'none';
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
  executionTier?: 'ENGINE' | 'AI_AST';
  aiClauseIndex?: number;
}

const HAND_ACTION_LABELS: Record<HandActionKind, string> = {
  SUMMON: 'อัญเชิญ (Summon)',
  CAST: 'ร่ายเวทย์ (Cast)',
  SET: 'ก่อสร้าง (Set)',
  CAST_REACT: 'ร่ายตอบโต้ (React Cast)',
  ACTIVATE_HAND: 'สั่งใช้จากมือ (Activate)'
};

const AVATAR_ACTION_LABELS: Record<AvatarActionKind, string> = {
  DECLARE_ATTACK: 'ประกาศโจมตี (Attack)',
  DECLARE_DUO: 'ประกาศคู่หู (Duo Link)'
};

function blockedByPendingModal(state: GameState): boolean {
  return !!(
    state.winnerId ||
    state.pendingEndPhaseDiscardPlayerId ||
    state.pendingExitPrevention ||
    state.pendingDestructionReplacement ||
    state.pendingDeckChoice ||
    state.pendingDeckSearchVerification ||
    state.pendingHellChoice ||
    state.pendingModalChoice ||
    state.pendingTopDeckGuess ||
    state.pendingManualOverride
  );
}

function blockedByPendingChoice(state: GameState): boolean {
  return blockedByPendingModal(state) || Boolean(state.reactionWindow);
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
  if (blockedByPendingModal(state)) return [];
  // Auto-Strict rooms only allow cards the engine resolves 100% automatically.
  if (state.ruleMode === 'AUTO_STRICT' && classifyCard(handCard.card).status !== 'VERIFIED_WORKING') return [];

  // Hand-activated reactive abilities (e.g. BT11-024 เพนกวิ้น ฮัท on opponent LIFE attack)
  // are legal on the opponent's turn and during a LIFE_ATTACK Reaction Window.
  // Also allow opponent-turn Magic casting when magicRuleOverrides (e.g. ฤาษี ภฤคุ) permits it.
  if (isNotActivePlayer(state, playerId) || state.reactionWindow) {
    if (handCard.card.type === 'Magic' && !state.reactionWindow) {
      const subtype = effectiveMagicSubtype(handCard.card);
      if (!validateMagicPlay(state, playerId, subtype, false, handCard)) {
        const effectiveCost = getEffectiveCost(state, playerId, handCard);
        const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
        if (canPayCost(player.hand, handCard, effectiveCost, { colorlessGemInstanceIds })) {
          return [{ kind: 'CAST', label: HAND_ACTION_LABELS.CAST }];
        }
      }
    }
    if (handCard.card.type === 'Avatar') {
      const handAbilities = deriveLegalActivatedAbilities(state, playerId, handCard, 'hand');
      if (handAbilities.some(ability => ability.canActivate)) {
        return [{ kind: 'ACTIVATE_HAND', label: HAND_ACTION_LABELS.ACTIVATE_HAND }];
      }
    }
    return [];
  }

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
    if (normalTreatedAsReact && !validateMagicPlay(state, playerId, 'React', true, handCard)) {
      return [{ kind: 'CAST_REACT', label: HAND_ACTION_LABELS.CAST_REACT }];
    }
    if (inMainPhase) {
      const subtype = effectiveMagicSubtype(handCard.card);
      if (!validateMagicPlay(state, playerId, subtype, false, handCard)) {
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
  if (state.winnerId) return 'เกมจบแล้ว';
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
      const reactBlock = validateMagicPlay(state, playerId, 'React', true, handCard);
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
    const block = validateMagicPlay(state, playerId, subtype, false, handCard);
    if (!block) return 'ร่ายเวทย์ (Cast) พร้อมใช้';
    if (state.reactionWindow) return 'กำลังแก้ผลการ์ดอื่นอยู่';
    if (!canUseMagicTypeThisTurn(player, subtype, handCard)) return `${subtype} Magic ใช้ไปแล้วเทิร์นนี้`;
    // Already in Main Phase here, so "waiting for Main Phase" would be nonsense —
    // a React Magic blocked in Main Phase simply has no response window to live in.
    if (subtype === 'React' && !state.reactionWindow) {
      return 'React Magic ใช้ได้เฉพาะตอนตอบโต้การ์ดฝ่ายตรงข้ามเท่านั้น (ไม่สามารถร่ายใน Main Phase ได้)';
    }
    if (/เครื่องบิน Super Air|Avatar Zone เต็ม|ใบแรกสุดของ Main Phase/.test(block)) return block;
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
  if (state.winnerId) return [];
  const player = state.players[playerId];
  if (!player) return [];
  if (!player.avatarZone.some(card => card.instanceId === avatar.instanceId)) return [];
  if (avatar.card.type === 'Construct') return [];
  if (isNotActivePlayer(state, playerId)) return [];
  if (blockedByPendingChoice(state)) return [];
  if (state.battleContext) return [];
  if (state.currentPhase === 'MAIN') {
    return getLegalDuoPartnerIds(state, playerId, avatar.instanceId).length > 0
      ? [{ kind: 'DECLARE_DUO', label: AVATAR_ACTION_LABELS.DECLARE_DUO }]
      : [];
  }
  if (state.currentPhase !== 'BATTLE') return [];
  // AD_MUA Global Round 1: no player may attack until every original seat has
  // completed its first turn (attacks unlock starting Round 2 / turn seatCount + 1).
  if (isAdMuaFirstRoundAttackLocked(state)) return [];
  if (avatar.isRested) return [];
  if (avatar.cannotAttackContinuous || (avatar.cannotAttackUntilTurnNumber !== undefined && avatar.cannotAttackUntilTurnNumber >= state.turnNumber)) {
    return [];
  }
  const abilitiesActive = !(avatar.abilitiesBlankedUntilTurnNumber !== undefined && avatar.abilitiesBlankedUntilTurnNumber >= state.turnNumber);
  if (abilitiesActive && isBt12042AttackRestrictedCard(avatar) && !hasOneForAllEquipped(avatar)) {
    return [];
  }
  if (
    abilitiesActive &&
    /(?:ต่อเนื่อง|คำสั่งเสีย|อัตโนมัติ).*?(?:การ์ด|Avatar)\s*(?:ใบนี้|ตัวนี้)\s*(?:โจมตีไม่ได้|ไม่สามารถ(?:สั่ง)?โจมตีได้)/.test(avatar.card.mainEffect ?? '') &&
    !/เมื่อการ์ดใบนี้เปลี่ยนการควบคุม/.test(avatar.card.mainEffect ?? '') &&
    !/ไม่มี\s*หนึ่งเดียวเพื่อทุกอย่าง\s*สวมใส่อยู่/.test(avatar.card.mainEffect ?? '')
  ) {
    return [];
  }
  if (isHospitalRestrictedThisTurn(state, playerId, avatar.card.name)) return [];
  if (isAvatarLockedByArthurThisTurn(state, playerId, avatar)) return [];
  return [{ kind: 'DECLARE_ATTACK', label: AVATAR_ACTION_LABELS.DECLARE_ATTACK }];
}

function checkConditionForPlayer(targetPlayer: GameState['players'][string], condition: CardTextCondition): string | null {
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

function checkClauseCondition(state: GameState, actorId: string, condition: CardTextCondition): string | null {
  if (condition.controller === 'self') {
    const targetPlayer = state.players[actorId];
    return targetPlayer ? checkConditionForPlayer(targetPlayer, condition) : 'ไม่พบผู้เล่นตามเงื่อนไข';
  }
  // Ad-Mua: opponent-scoped conditions pass if ANY surviving opponent satisfies them.
  const opponents = state.playerOrder
    .filter(id => id !== actorId)
    .map(id => state.players[id])
    .filter((p): p is NonNullable<typeof p> => Boolean(p));
  if (opponents.length === 0) return 'ไม่พบผู้เล่นตามเงื่อนไข';
  let firstError: string | null = null;
  for (const opponent of opponents) {
    const err = checkConditionForPlayer(opponent, condition);
    if (err === null) return null;
    if (!firstError) firstError = err;
  }
  return firstError;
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
    if (selector?.symbol !== undefined && !avatarHasSymbol(target, selector.symbol)) return false;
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
  sourceCardInput: CardInstance,
  sourceZone: ActivatedAbilitySourceZone
): LegalActivatedAbility[] {
  if (state.winnerId) return [];
  const player = state.players[playerId];
  if (!player) return [];
  const isLandMagic = sourceZone === 'landMagicZone' && state.landMagicZone?.instanceId === sourceCardInput.instanceId;
  const attachedHostAvatar = sourceZone === 'attached'
    ? player.avatarZone.find(av => av.attachedInstances.some(att => att.instanceId === sourceCardInput.instanceId))
    : undefined;
  const liveCard = isLandMagic
    ? state.landMagicZone
    : sourceZone === 'avatarZone'
      ? player.avatarZone.find(c => c.instanceId === sourceCardInput.instanceId)
      : sourceZone === 'attached'
        ? attachedHostAvatar?.attachedInstances.find(att => att.instanceId === sourceCardInput.instanceId)
      : sourceZone === 'constructZone'
        ? player.constructZone.find(c => c.instanceId === sourceCardInput.instanceId)
        : sourceZone === 'magicZone'
          ? player.magicZone.find(c => c.instanceId === sourceCardInput.instanceId)
          : sourceZone === 'hand'
            ? player.hand.find(c => c.instanceId === sourceCardInput.instanceId)
            : sourceZone === 'hell'
              ? player.hell.find(c => c.instanceId === sourceCardInput.instanceId)
              : sourceZone === 'darkDimension'
                ? player.darkDimension.find(c => c.instanceId === sourceCardInput.instanceId)
                : undefined;
  const sourceCard = liveCard ?? sourceCardInput;
  if (!isLandMagic && (attachedHostAvatar?.controllerId ?? sourceCard.controllerId) !== playerId) return [];

  const isVerified = classifyCard(sourceCard.card).status === 'VERIFIED_WORKING';
  if (!isVerified && state.ruleMode !== 'AUTO_STRICT') {
    const modeAllowed = modeAllowsAutoExecution(getRuntimeExecutionMode(sourceCard.card.printId));
    const staticAst = modeAllowed ? getVerifiedStaticAst(sourceCard.card) : null;
    const peek = modeAllowed && !staticAst ? peekRuntimeCompileStatus(sourceCard.card) : null;
    const tier2Ast: AiEffectAst | null = staticAst
      ? toRawAiEffectAst(staticAst)
      : (peek?.status === 'COMPILE_CANDIDATE' && peek.ast ? peek.ast : null);
    if (tier2Ast) {
      const aiResults: LegalActivatedAbility[] = [];
      for (let clauseIndex = 0; clauseIndex < tier2Ast.clauses.length; clauseIndex += 1) {
        const aiClause = tier2Ast.clauses[clauseIndex];
        if (!isActivatedAstClause(aiClause)) continue;
        const isHandActivation = /(?:^|\s)สั่งใช้\s+จาก(?:บน)?มือ/.test(aiClause.sourceText);
        const isHellActivation = /(?:^|\s)สั่งใช้\s+จาก(?:ใน)?นรก/.test(aiClause.sourceText);
        const isDarkDimensionActivation = /(?:^|\s)สั่งใช้\s+จากมิติมืด/.test(aiClause.sourceText);
        const isMagicZoneActivation = /(?:^|\s)สั่งใช้\s+จาก\s*Magic Zone/.test(aiClause.sourceText);
        if (sourceZone === 'hand' && !isHandActivation) continue;
        if (sourceZone !== 'hand' && isHandActivation) continue;
        if (sourceZone === 'hell' && !isHellActivation) continue;
        if (sourceZone !== 'hell' && isHellActivation) continue;
        if (sourceZone === 'darkDimension' && !isDarkDimensionActivation) continue;
        if (sourceZone !== 'darkDimension' && isDarkDimensionActivation) continue;
        if (isMagicZoneActivation && sourceZone !== 'magicZone') continue;

        const req = analyzeAstClauseRequirements(state, tier2Ast, clauseIndex, {
          actorId: playerId,
          sourceInstanceId: sourceCard.instanceId,
          sourceCardType: sourceCard.card.type
        });
        const label = req.isOncePerTurn
          ? 'เทิร์นละครั้ง สั่งใช้'
          : isHellActivation
            ? 'สั่งใช้จากนรก'
            : isHandActivation
              ? 'สั่งใช้จากมือ'
              : isDarkDimensionActivation
                ? 'สั่งใช้จากมิติมืด'
                : isMagicZoneActivation
                  ? 'สั่งใช้จาก Magic Zone'
                  : 'สั่งใช้';
        let canActivate = false;
        let blockedReason: string | undefined;
        if (blockedByPendingChoice(state)) {
          blockedReason = 'รอแก้ผลหรือเลือกการ์ดอื่นอยู่';
        } else if (req.status === 'UNSUPPORTED') {
          blockedReason = 'ความสามารถนี้ยังไม่รองรับแบบอัตโนมัติ';
        } else if (req.status === 'UNAVAILABLE') {
          blockedReason = req.usedThisTurn
            ? 'ใช้ความสามารถนี้ไปแล้วในเทิร์นนี้ (เทิร์นละครั้ง)'
            : (req.reason ?? 'ยังไม่สามารถสั่งใช้ความสามารถนี้ได้');
        } else {
          canActivate = true;
        }
        aiResults.push({
          abilityIndex: clauseIndex,
          aiClauseIndex: clauseIndex,
          executionTier: 'AI_AST',
          sourceInstanceId: sourceCard.instanceId,
          sourceZone,
          label,
          sourceText: aiClause.sourceText,
          isOncePerTurn: req.isOncePerTurn,
          usedThisTurn: req.usedThisTurn,
          canActivate,
          ...(canActivate ? {} : { blockedReason }),
          costSpec: null,
          targetSpec: null
        });
      }
      return aiResults;
    }
  }

  const parsed = parseCardText(sourceCard.card);
  const activatedClauses = sourceCard.registeredActivatedAbilities?.length
    ? sourceCard.registeredActivatedAbilities
    : parsed.clauses.filter(clause => clause.timing.mode === 'ACTIVATED');
  if (activatedClauses.length === 0) return [];

  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  const results: LegalActivatedAbility[] = [];

  for (let abilityIndex = 0; abilityIndex < activatedClauses.length; abilityIndex += 1) {
    const clause = activatedClauses[abilityIndex];
    const isHandActivation = /(?:^|\s)สั่งใช้\s+จาก(?:บน)?มือ/.test(clause.source) ||
      clause.effects.some(effect =>
        effect.kind === 'rm01_021_manao_hand_summon' ||
        effect.kind === 'cc03_004_hand_summon_attach_mod' ||
        effect.kind === 'bt09_001_shiva_wheelchair_summon'
      );
    const isHellActivation = /(?:^|\s)สั่งใช้\s+จาก(?:ใน)?นรก/.test(clause.source) ||
      /อัญเชิญ\s*Avatar\s*ใบนี้จากในนรกเรา/.test(clause.source) ||
      clause.effects.some(effect =>
        effect.kind === 'kd04_012_hell_exile_attach_mods' ||
        effect.kind === 'cc03_003_indra_hell_end' ||
        effect.kind === 'equip_self_from_hell'
      );
    const isDarkDimensionActivation = /(?:^|\s)สั่งใช้\s+จากมิติมืด/.test(clause.source);
    const isMagicZoneActivation = /(?:^|\s)สั่งใช้\s+จาก(?:บน)?\s*Magic Zone/.test(clause.source);
    if (sourceZone === 'hand' && !isHandActivation) continue;
    if (sourceZone !== 'hand' && isHandActivation) continue;
    if (sourceZone === 'hell' && !isHellActivation) continue;
    if (sourceZone !== 'hell' && isHellActivation) continue;
    if (sourceZone === 'darkDimension' && !isDarkDimensionActivation) continue;
    if (sourceZone !== 'darkDimension' && isDarkDimensionActivation) continue;
    if (isMagicZoneActivation && sourceZone !== 'magicZone') continue;
    if (sourceZone === 'magicZone' && sourceCard.card.type === 'Avatar' && !isMagicZoneActivation) continue;

    const isOncePerTurn = clause.timing.frequency === 'ONCE_PER_TURN';
    const usageKey = `${state.turnNumber}:${playerId}:${sourceCard.instanceId}:card-text:${abilityIndex}`;
    const usedThisTurn = isOncePerTurn && Boolean(state.triggerUsage?.includes(usageKey));
    const label = isOncePerTurn ? 'เทิร์นละครั้ง สั่งใช้' : isHandActivation ? 'สั่งใช้จากมือ' : isHellActivation ? 'สั่งใช้จากนรก' : isDarkDimensionActivation ? 'สั่งใช้จากมิติมืด' : isMagicZoneActivation ? 'สั่งใช้จาก Magic Zone' : 'สั่งใช้';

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
    const explicitlyAnyTurn = /ในเทิร์นใครก็ได้/.test(clause.source);
    const explicitlyEndPhase = clause.timing.phase === 'END';
    const explicitlyLifeAttacked = /เมื่อเราถูกโจมตี LIFE Card Zone/.test(clause.source);
    const explicitlyWendigoTrigger = clause.effects.some(effect => effect.kind === 'bt09_032_wendigo_hand_summon');
    const explicitlyManaoTrigger = clause.effects.some(effect => effect.kind === 'rm01_021_manao_hand_summon');
    const explicitlyPostdromeTrigger = clause.effects.some(effect => effect.kind === 'cc03_004_hand_summon_attach_mod');
    const explicitlyWheelchairTrigger = clause.effects.some(effect => effect.kind === 'bt09_001_shiva_wheelchair_summon');
    const explicitlyCc03049AttackWake = clause.effects.some(effect => effect.kind === 'cc03_049_attack_discard2_wake');
    const explicitlyBattle = /Battle Phase|ช่วง Battle Phase|ช่วงต่อสู้|หลังจากจบการต่อสู้ที่ Avatar ใบนี้โจมตี/.test(clause.source);
    const explicitlyOpponentTurn = /เทิร์นฝ่ายตรงข้าม|ในเทิร์นของฝ่ายตรงข้าม/.test(clause.source);

    if (explicitlyAnyTurn || explicitlyLifeAttacked || explicitlyWendigoTrigger || explicitlyManaoTrigger || explicitlyPostdromeTrigger || explicitlyWheelchairTrigger || explicitlyCc03049AttackWake ? blockedByPendingModal(state) : blockedByPendingChoice(state)) {
      results.push(buildBlocked('รอแก้ผลหรือเลือกการ์ดอื่นอยู่'));
      continue;
    }
    if (sourceZone === 'avatarZone' && ((sourceCard.abilitiesBlankedUntilTurnNumber !== undefined && sourceCard.abilitiesBlankedUntilTurnNumber >= state.turnNumber) || isAvatarLockedByArthurThisTurn(state, playerId, sourceCard))) {
      results.push(buildBlocked('Avatar สูญเสียความสามารถทั้งหมดจนจบเทิร์น'));
      continue;
    }
    if (sourceZone === 'attached' && attachedHostAvatar && ((attachedHostAvatar.abilitiesBlankedUntilTurnNumber !== undefined && attachedHostAvatar.abilitiesBlankedUntilTurnNumber >= state.turnNumber) || isAvatarLockedByArthurThisTurn(state, playerId, attachedHostAvatar))) {
      results.push(buildBlocked('Avatar ที่สวมใส่สูญเสียความสามารถทั้งหมดจนจบเทิร์น'));
      continue;
    }
    if (!isLandMagic && isHospitalRestrictedThisTurn(state, playerId, sourceCard.card.name)) {
      results.push(buildBlocked('การ์ดที่ขึ้นมือจาก "โรงบาล" ไม่สามารถใช้ความสามารถในเทิร์นนี้'));
      continue;
    }
    if (sourceZone === 'avatarZone' && sourceCard.card.type === 'Avatar' && player.activeActionLocks) {
      const usesMill = clause.effects.some(e => e.kind === 'mill_self') || clause.cost?.kind === 'mill';
      const usesScout = clause.effects.some(e => e.kind === 'scout_cards' || e.kind === 'cc03_003_indra_field_scout');
      if (usesMill && player.activeActionLocks.blockAvatarMill) {
        results.push(buildBlocked('ติดสถานะ Overdose ของฝ่ายตรงข้าม — ไม่สามารถใช้ความสามารถ ธรณีสูบ ของ Avatar ได้'));
        continue;
      }
      if (usesScout && player.activeActionLocks.blockAvatarScout) {
        results.push(buildBlocked('ติดสถานะ Overdose ของฝ่ายตรงข้าม — ไม่สามารถใช้ความสามารถ สอดแนม ของ Avatar ได้'));
        continue;
      }
    }

    const lifeAttackReactive =
      (state.battleContext?.targetType === 'LIFE' && state.battleContext.targetPlayerId === playerId && (!state.reactionWindow || state.reactionWindow.priorityPlayerId === playerId)) ||
      (state.reactionWindow?.trigger.type === 'LIFE_ATTACK' &&
        state.reactionWindow.priorityPlayerId === playerId &&
        state.reactionWindow.trigger.actorId !== playerId &&
        (!state.battleContext ||
          (state.battleContext.targetType === 'LIFE' &&
            (!state.battleContext.targetPlayerId || state.battleContext.targetPlayerId === playerId))));
    const wendigoReactive = Boolean(
      state.reactionWindow &&
      state.reactionWindow.priorityPlayerId === playerId &&
      state.reactionWindow.trigger.type === 'AVATAR_SUMMONED' &&
      state.reactionWindow.trigger.actorId !== playerId &&
      (state.players[state.reactionWindow.trigger.actorId]?.summonedAvatarNamesThisTurn?.length ?? 0) >= 3
    );
    const manaoReactive = Boolean(
      state.reactionWindow &&
      state.reactionWindow.priorityPlayerId === playerId &&
      hasEligibleDestroyedManaoForTrigger(state.reactionWindow.trigger, playerId)
    );
    const postdromeReactive = Boolean(
      state.reactionWindow &&
      state.reactionWindow.priorityPlayerId === playerId &&
      hasEligibleDestroyedMigraineForPostdrome(
        state,
        state.reactionWindow.trigger,
        playerId,
        sourceCard.nameOverride ?? sourceCard.card.name
      )
    );
    const wheelchairReactive = Boolean(
      state.reactionWindow &&
      state.reactionWindow.priorityPlayerId === playerId &&
      hasEligibleDestroyedShivaForWheelchair(state, state.reactionWindow.trigger, playerId)
    );
    const cc03049AttackReactive = Boolean(
      sourceZone === 'attached' &&
      attachedHostAvatar &&
      state.currentPhase === 'BATTLE' &&
      activePlayerId === playerId &&
      state.battleContext?.attackerInstanceId === attachedHostAvatar.instanceId &&
      (!state.reactionWindow || state.reactionWindow.priorityPlayerId === playerId)
    );
    const opponentActionInWindow = Boolean(
      state.reactionWindow &&
      (
        state.reactionWindow.trigger.actorId !== playerId ||
        (state.reactionWindow.chain ?? []).some(entry =>
          (entry.entryType === 'REACT_MAGIC' ? entry.playerId : entry.controllerId) !== playerId
        ) ||
        (state.reactionWindow.pendingReaction && state.reactionWindow.pendingReaction.playerId !== playerId)
      )
    );
    const timingAllowed = explicitlyAnyTurn
      ? opponentActionInWindow
      : explicitlyCc03049AttackWake
        ? cc03049AttackReactive
      : explicitlyLifeAttacked
        ? lifeAttackReactive
        : explicitlyWendigoTrigger
          ? wendigoReactive
          : explicitlyManaoTrigger
            ? manaoReactive
            : explicitlyPostdromeTrigger
              ? postdromeReactive
              : explicitlyWheelchairTrigger
                ? wheelchairReactive
                : explicitlyEndPhase
                  ? state.currentPhase === 'END' && activePlayerId === playerId
                  : explicitlyOpponentTurn
                    ? activePlayerId !== playerId
                    : explicitlyBattle ? state.currentPhase === 'BATTLE' && activePlayerId === playerId
                      : state.currentPhase === 'MAIN' && activePlayerId === playerId;
    if (!timingAllowed) {
      results.push(buildBlocked(
        explicitlyAnyTurn ? 'ใช้ได้เมื่อฝ่ายตรงข้ามใช้ความสามารถการ์ด (Reaction Window)'
          : explicitlyCc03049AttackWake ? 'ใช้ได้เฉพาะช่วงที่ Avatar ที่สวมใส่การ์ดนี้กำลังประกาศโจมตี'
          : explicitlyLifeAttacked ? 'ใช้ได้เมื่อถูกโจมตี LIFE Card Zone ขณะอยู่ในสถานะสาหัส'
          : explicitlyWendigoTrigger ? 'ใช้ได้เมื่อฝ่ายตรงข้ามอัญเชิญ Avatar ตั้งแต่ใบที่ 3 ขึ้นไปในเทิร์นนี้'
          : explicitlyManaoTrigger ? 'ใช้ได้เมื่อ Avatar "จ่ามะนาว" Cost ≤ 3 บน Avatar Zone ฝ่ายเราถูกทำลาย'
          : explicitlyPostdromeTrigger ? 'ใช้ได้เมื่อ Avatar "ไมเกรน" ชื่ออื่นบน Avatar Zone เราถูกส่งลงนรกในเทิร์นฝ่ายตรงข้าม'
          : explicitlyWheelchairTrigger ? 'ใช้ได้เมื่อ Avatar "พระอิศวร" บน Avatar Zone ถูกทำลายและลงนรกเรา'
          : explicitlyEndPhase ? 'ใช้ได้เฉพาะช่วง End Phase ของเรา'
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
    if (primaryEffect.kind === 'bt11_070_mango_land_recover') {
      const mangoTreeCount = player.magicZone.filter(
        c => c.card.type === 'Avatar' && (c.nameOverride ?? c.card.name).trim() === 'ต้นมะม่วง'
      ).length;
      if (mangoTreeCount < 4) {
        results.push(buildBlocked(`ต้องมี "ต้นมะม่วง" บน Magic Zone อย่างน้อย 4 ใบ (มี ${mangoTreeCount}/4)`));
        continue;
      }
      const hellMango = player.hell.filter(
        c => c.card.type === 'Avatar' && cardMatchesName(c, 'มะม่วง') && (calculateEffectiveSymbol(c) ?? c.card.symbol ?? '').includes('ต้นไม้')
      );
      if (hellMango.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar "มะม่วง" {ต้นไม้} ในนรก'));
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
        costSpec: null,
        targetSpec: {
          kind: 'hell_choice_pending',
          minCount: 0,
          maxCount: 0,
          candidateIds: [],
          promptTh: 'เลือก Avatar "มะม่วง" {ต้นไม้} 1 ใบจากนรกวางบน Magic Zone'
        }
      });
      continue;
    }

    if (primaryEffect.kind === 'cc01_050_sd_plaza') {
      const canOpt1 = player.hand.length >= 1;
      const canOpt2 =
        getRemainingAvatarSlots(player) > 0 &&
        player.magicZone.some(
          c => c.card.type === 'Avatar' && validateAvatarSummonRules(state, playerId, c, { fromZone: 'magicZone' }) === null
        );
      if (!canOpt1 && !canOpt2) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือสำหรับทิ้ง และไม่มี Avatar ใน Magic Zone ที่อัญเชิญได้'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง เลือกปฏิบัติ',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc03_021_hand_summon') {
      const summonErr = validateAvatarSummonRules(state, playerId, sourceCard, {
        fromZone: 'hand',
        viaSourceCardId: sourceCard.instanceId
      });
      if (summonErr) {
        results.push(buildBlocked(summonErr));
        continue;
      }
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const mangoInMz = player.magicZone.filter(
        c => c.card.type === 'Avatar' && cardMatchesName(c, 'มะม่วง') && (calculateEffectiveSymbol(c) ?? c.card.symbol ?? '').includes('ต้นไม้')
      );
      if (mangoInMz.length < 2) {
        results.push(buildBlocked(`ต้องมี Avatar "มะม่วง" {ต้นไม้} ใน Magic Zone อย่างน้อย 2 ใบ (มี ${mangoInMz.length}/2)`));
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
          kind: 'send_magic_zone_to_hell',
          minCount: 2,
          maxCount: 2,
          candidateIds: mangoInMz.map(c => c.instanceId),
          promptTh: 'เลือก Avatar "มะม่วง" {ต้นไม้} 2 ใบจาก Magic Zone ส่งลงนรกเพื่ออัญเชิญ จักรพรรดิมังกรแห่งภาคีมะม่วง'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'prmo_140_magic_zone_summon') {
      const summonErr = validateAvatarSummonRules(state, playerId, sourceCard, {
        fromZone: 'magicZone',
        viaSourceCardId: sourceCard.instanceId
      });
      if (summonErr) {
        results.push(buildBlocked(summonErr));
        continue;
      }
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const otherMangoInMz = player.magicZone.filter(
        c =>
          c.instanceId !== sourceCard.instanceId &&
          c.card.type === 'Avatar' &&
          cardMatchesName(c, 'มะม่วง') &&
          (calculateEffectiveSymbol(c) ?? c.card.symbol ?? '').includes('ต้นไม้')
      );
      if (otherMangoInMz.length < 5) {
        results.push(buildBlocked(`ต้องมี Avatar "มะม่วง" {ต้นไม้} ใบอื่นบน Magic Zone อย่างน้อย 5 ใบ (มี ${otherMangoInMz.length}/5)`));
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
          kind: 'send_magic_zone_to_hell',
          minCount: 5,
          maxCount: 5,
          candidateIds: otherMangoInMz.map(c => c.instanceId),
          promptTh: 'เลือก Avatar "มะม่วง" {ต้นไม้} ใบอื่น 5 ใบบน Magic Zone ส่งลงนรกเพื่ออัญเชิญจุติ มาโกะ'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'prmo_140_summon_from_magic_zone') {
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const summonableMangos = player.magicZone.filter(
        c =>
          c.card.type === 'Avatar' &&
          cardMatchesName(c, 'มะม่วง') &&
          validateAvatarSummonRules(state, playerId, c, { fromZone: 'magicZone' }) === null
      );
      if (summonableMangos.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar "มะม่วง" บน Magic Zone ที่สามารถอัญเชิญได้'));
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
        costSpec: null,
        targetSpec: {
          kind: 'magic_zone_mango',
          minCount: 1,
          maxCount: 1,
          candidateIds: summonableMangos.map(c => c.instanceId),
          promptTh: 'เลือก Avatar "มะม่วง" 1 ใบจาก Magic Zone เพื่ออัญเชิญ จุติ ลง Avatar Zone'
        }
      });
      continue;
    }

    if (primaryEffect.kind === 'bt09_032_wendigo_hand_summon') {
      const summonRuleError = validateAvatarSummonRules(state, playerId, sourceCard, {
        fromZone: 'hand',
        viaSourceCardId: sourceCard.instanceId
      });
      if (summonRuleError) {
        results.push(buildBlocked(summonRuleError));
        continue;
      }
      if (validateAvatarZone({ avatarZone: [...player.avatarZone, sourceCard] })) {
        results.push(buildBlocked('Avatar Zone เต็มแล้ว ไม่สามารถอัญเชิญ วินดิโก้ ได้'));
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
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'rm01_021_manao_hand_summon') {
      const summonRuleError = validateAvatarSummonRules(state, playerId, sourceCard, {
        fromZone: 'hand',
        viaSourceCardId: sourceCard.instanceId
      });
      if (summonRuleError) {
        results.push(buildBlocked(summonRuleError));
        continue;
      }
      if (validateAvatarZone({ avatarZone: [...player.avatarZone, sourceCard] })) {
        results.push(buildBlocked('Avatar Zone เต็มแล้ว ไม่สามารถอัญเชิญ จ่ามะนาวแขนเหล็ก ได้'));
        continue;
      }
      if (player.isCritical) {
        results.push({
          abilityIndex,
          sourceInstanceId: sourceCard.instanceId,
          sourceZone,
          label: 'สั่งใช้จากมือ (สาหัส: ฟรี Cost)',
          sourceText: clause.source,
          isOncePerTurn,
          usedThisTurn,
          canActivate: true,
          costSpec: null,
          targetSpec: null
        });
        continue;
      }
      const effectiveCost = getEffectiveCost(state, playerId, sourceCard);
      const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
      if (!canPayCost(player.hand, sourceCard, effectiveCost, { colorlessGemInstanceIds })) {
        results.push(buildBlocked(`Cost / GEM ไม่พอสำหรับอัญเชิญ จ่ามะนาวแขนเหล็ก (ต้องการ Cost ${effectiveCost})`));
        continue;
      }
      const otherHand = player.hand.filter(c => c.instanceId !== sourceCard.instanceId);
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: `สั่งใช้จากมือ (จ่าย Cost ${effectiveCost})`,
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: {
          kind: 'rm01_021_gem_payment',
          minCount: 0,
          maxCount: otherHand.length,
          candidateIds: otherHand.map(c => c.instanceId),
          promptTh: `เลือกการ์ดบนมือสำหรับจ่ายค่า Cost ${effectiveCost} เพื่ออัญเชิญ จ่ามะนาวแขนเหล็ก`
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt07_028_wake_self') {
      if (state.battleContext) {
        results.push(buildBlocked('ต้องใช้หลังจากจบการต่อสู้'));
        continue;
      }
      const events = state.gameEvents ?? [];
      let lastTurnStartIdx = -1;
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].event.type === 'TURN_STARTED') {
          lastTurnStartIdx = i;
          break;
        }
      }
      const attackedThisTurn = events.slice(lastTurnStartIdx + 1).some(
        ({ event: ev }) => ev.type === 'BATTLE_ENDED' && ev.attackerId === sourceCard.instanceId
      );
      if (!attackedThisTurn) {
        results.push(buildBlocked('ใช้ได้หลังจากจบการต่อสู้ที่ Avatar ใบนี้โจมตีในเทิร์นนี้'));
        continue;
      }
      const sacrificeCandidates = player.avatarZone.filter(a => a.instanceId !== sourceCard.instanceId);
      if (sacrificeCandidates.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar ใบอื่นบน Avatar Zone ให้เซ่นไหว้'));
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
          kind: 'sacrifice_avatar',
          minCount: 1,
          maxCount: 1,
          candidateIds: sacrificeCandidates.map(c => c.instanceId),
          promptTh: 'เลือก Avatar ใบอื่น 1 ใบเพื่อเซ่นไหว้'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'kd02_001_hand_summon') {
      const summonErr = validateAvatarSummonRules(state, playerId, sourceCard, { fromZone: 'hand', viaSourceCardId: sourceCard.instanceId });
      if (summonErr) {
        results.push(buildBlocked(summonErr));
        continue;
      }
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const distinctHellNames = new Set(
        player.hell.filter(c => c.card.type === 'Avatar' && c.card.symbol?.includes('นรก')).map(c => c.nameOverride ?? c.card.name)
      ).size;
      if (distinctHellNames < 7) {
        results.push(buildBlocked(`ต้องมี Avatar {symbol นรก} ชื่อไม่ซ้ำกันอย่างน้อย 7 ชื่อในนรก (มี ${distinctHellNames})`));
        continue;
      }
      const discardCandidates = player.hand.filter(c => c.instanceId !== sourceCard.instanceId);
      if (discardCandidates.length < 2) {
        results.push(buildBlocked('ต้องมีการ์ดบนมือใบอื่นอย่างน้อย 2 ใบเพื่อทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 2,
          maxCount: 2,
          candidateIds: discardCandidates.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือ 2 ใบเพื่อทิ้ง'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'kd02_001_board_wipe') {
      if (player.deck.length < 5) {
        results.push(buildBlocked('Deck มีการ์ดไม่พอสำหรับ ธรณีสูบ 5 ใบ'));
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
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'kd02_002_lilith_recover') {
      const distinctHellNames = new Set(
        player.hell.filter(c => c.card.type === 'Avatar' && c.card.symbol?.includes('นรก')).map(c => c.nameOverride ?? c.card.name)
      ).size;
      if (distinctHellNames < 4) {
        results.push(buildBlocked(`ต้องมี Avatar {symbol นรก} ชื่อไม่ซ้ำกันอย่างน้อย 4 ชื่อในนรก (มี ${distinctHellNames})`));
        continue;
      }
      if (player.hell.length < 2) {
        results.push(buildBlocked('การ์ดในนรกไม่พอสำหรับเนรเทศ 2 ใบ'));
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
          kind: 'banish_from_hell',
          minCount: 2,
          maxCount: 2,
          candidateIds: player.hell.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดในนรก 2 ใบเพื่อเนรเทศ'
        },
        targetSpec: { kind: 'hell_choice_pending', minCount: 0, maxCount: 0, candidateIds: [], promptTh: '' }
      });
      continue;
    }

    if (primaryEffect.kind === 'kd02_020_hell_gate') {
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const discardCandidates = player.hand.filter(c => c.card.type === 'Avatar' && Boolean(c.card.symbol?.includes('นรก')));
      if (discardCandidates.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar {Symbol นรก} บนมือให้ทิ้ง'));
        continue;
      }
      const hellTargets = player.hell.filter(
        c => c.card.type === 'Avatar' &&
          matchesCardName(c.nameOverride ?? c.card.name, { kind: 'quoted-word', value: 'นายนิรยบาล', matching: 'DELIMITED_WORD_SEQUENCE' }, parseCardNameRules(c.card)) &&
          (c.card.cost ?? 0) <= 4 &&
          validateAvatarSummonRules(state, playerId, c, { fromZone: 'hell' }) === null
      );
      if (hellTargets.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar "นายนิรยบาล" Cost ไม่เกิน 4 ในนรกที่อัญเชิญได้'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: discardCandidates.map(c => c.instanceId),
          promptTh: 'เลือก Avatar {Symbol นรก} 1 ใบจากบนมือเพื่อทิ้ง'
        },
        targetSpec: { kind: 'hell_choice_pending', minCount: 0, maxCount: 0, candidateIds: [], promptTh: '' }
      });
      continue;
    }

    if (primaryEffect.kind === 'virus_summon_from_dark_dimension') {
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const virusInDark = player.darkDimension.filter(
        c => c.card.type === 'Avatar' &&
          matchesCardName(c.nameOverride ?? c.card.name, { kind: 'quoted-word', value: 'ไวรัส', matching: 'DELIMITED_WORD_SEQUENCE' }, parseCardNameRules(c.card))
      ).length;
      if (virusInDark < 5) {
        results.push(buildBlocked(`ต้องมี Avatar "ไวรัส" ในมิติมืดอย่างน้อย 5 ใบ (มี ${virusInDark})`));
        continue;
      }
      if (player.hand.length < 2) {
        results.push(buildBlocked('ต้องมีการ์ดบนมืออย่างน้อย 2 ใบเพื่อทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 2,
          maxCount: 2,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือ 2 ใบเพื่อทิ้ง'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt11_069_malware_zone') {
      const virusHell = player.hell.filter(
        c => c.card.type === 'Avatar' && !c.card.isOnlyOne &&
          matchesCardName(c.nameOverride ?? c.card.name, { kind: 'quoted-word', value: 'ไวรัส', matching: 'DELIMITED_WORD_SEQUENCE' }, parseCardNameRules(c.card))
      );
      if (virusHell.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar "ไวรัส" (ไม่ใช่ Only #1) ในนรกให้เนรเทศ'));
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
          kind: 'banish_from_hell',
          minCount: 1,
          maxCount: 1,
          candidateIds: virusHell.map(c => c.instanceId),
          promptTh: 'เลือก Avatar "ไวรัส" ในนรก 1 ใบเพื่อเนรเทศ'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt09_030_lapine_hell_activate') {
      if (player.deck.length < 3) {
        results.push(buildBlocked('Deck มีการ์ดไม่พอสำหรับ ธรณีสูบ 3 ใบ'));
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
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt06_022_hell_summon') {
      const bankAvatars = player.avatarZone.filter(c => cardMatchesName(c, 'แบงค์', false));
      if (bankAvatars.length < 4) {
        results.push(buildBlocked(`ต้องมี Avatar "แบงค์" บน Avatar Zone อย่างน้อย 4 ใบ (มี ${bankAvatars.length})`));
        continue;
      }
      const summonErr = validateAvatarSummonRules(state, playerId, sourceCard, { fromZone: 'hell' });
      if (summonErr) {
        results.push(buildBlocked(summonErr));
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
          kind: 'sacrifice_avatar',
          minCount: 4,
          maxCount: 4,
          candidateIds: bankAvatars.map(c => c.instanceId),
          promptTh: 'เลือก Avatar "แบงค์" บน Avatar Zone 4 ใบเพื่อส่งลงนรก'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc02_002_hell_summon') {
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const sourceName = sourceCard.nameOverride ?? sourceCard.card.name;
      if (player.avatarZone.some(c => (c.nameOverride ?? c.card.name) === sourceName)) {
        results.push(buildBlocked('มี Avatar ชื่อนี้อยู่บน Avatar Zone แล้ว'));
        continue;
      }
      const summonErr = validateAvatarSummonRules(state, playerId, sourceCard, { fromZone: 'hell' });
      if (summonErr) {
        results.push(buildBlocked(summonErr));
        continue;
      }
      if (player.hand.length === 0) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือให้ทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือ 1 ใบเพื่อทิ้ง'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'prmo_114_hand_summon') {
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const summonErr = validateAvatarSummonRules(state, playerId, sourceCard, { fromZone: 'hand', viaSourceCardId: sourceCard.instanceId });
      if (summonErr) {
        results.push(buildBlocked(summonErr));
        continue;
      }
      const otherPositiveGemCards = player.hand.filter(c => c.instanceId !== sourceCard.instanceId && (c.card.gem ?? 0) > 0);
      const reachable = new Set<number>([0]);
      for (const card of otherPositiveGemCards) {
        const g = card.card.gem ?? 0;
        for (const sum of [...reachable]) {
          if (sum + g <= 3) reachable.add(sum + g);
        }
      }
      if (!reachable.has(3)) {
        results.push(buildBlocked('ไม่มีการ์ดที่มี GEM บนมือที่รวม GEM ให้เท่ากับ 3 ได้'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: otherPositiveGemCards.length,
          candidateIds: otherPositiveGemCards.map(c => c.instanceId),
          requiredExactGemSum: 3,
          promptTh: 'เลือกทิ้งการ์ดอื่นจากมือที่มี GEM ให้ GEM รวมกันเท่ากับ 3'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt06_023_sac_mill_summon_bank') {
      if (player.deck.length < 3) {
        results.push(buildBlocked('Deck มีการ์ดไม่พอสำหรับ ธรณีสูบ 3 ใบ'));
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
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt10_021_modal_search') {
      if (player.hand.length === 0) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือให้ทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือ 1 ใบเพื่อทิ้ง'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc02_035_ecycle') {
      if (player.hand.length === 0) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือให้ทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือ 1 ใบเพื่อทิ้ง'
        },
        targetSpec: {
          kind: 'hell_choice_pending',
          minCount: 0,
          maxCount: 0,
          candidateIds: player.hell.filter(c => c.card.type !== 'Life').map(c => c.instanceId),
          promptTh: 'หลังทิ้งการ์ดบนมือ จะเลือกการ์ดในนรก 1 ใบกลับใต้ Deck แล้วจั่ว 1 ใบ'
        }
      });
      continue;
    }

    if (primaryEffect.kind === 'bt12_016_hitter_summon') {
      if (sourceZone !== 'avatarZone') {
        results.push(buildBlocked('ต้องอยู่บน Avatar Zone เท่านั้น'));
        continue;
      }
      if (player.avatarZone.some(c => cardMatchesName(c, 'ฮิมไลน์', false))) {
        results.push(buildBlocked('บน Avatar Zone มี "ฮิมไลน์" อยู่แล้ว'));
        continue;
      }
      if (player.darkDimension.some(c => (c.nameOverride ?? c.card.name).replace(/\s+/g, '').includes('ฮิตเตอร์นักบวชแห่งปาร์ตี้ผู้กล้า'))) {
        results.push(buildBlocked('ในมิติมืดมี "ฮิตเตอร์ นักบวชแห่งปาร์ตี้ผู้กล้า" อยู่แล้ว'));
        continue;
      }
      const hellHimleins = player.hell.filter(c => c.card.type === 'Avatar' && cardMatchesName(c, 'ฮิมไลน์', false));
      if (hellHimleins.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar "ฮิมไลน์" ในนรกฝ่ายเรา'));
        continue;
      }
      const hasSummonable = hellHimleins.some(c => validateAvatarSummonRules(state, playerId, c, { fromZone: 'hell' }) === null);
      if (!hasSummonable) {
        results.push(buildBlocked('ไม่สามารถอัญเชิญ "ฮิมไลน์" จากนรกได้ในขณะนี้'));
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
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt09_031_lucene_copy_magic') {
      if (player.usedMagicTypesThisTurn.has('Normal')) {
        results.push(buildBlocked('Normal Magic ใช้โควต้าไปแล้วในเทิร์นนี้'));
        continue;
      }
      if (player.hand.length === 0) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือให้ทิ้ง'));
        continue;
      }
      const normalMagics = player.hell.filter(
        c => c.card.type === 'Magic' && c.card.subtype === 'Normal' && !c.card.isOnlyOne
      );
      if (normalMagics.length === 0) {
        results.push(buildBlocked('ไม่มี Normal Magic (ไม่ใช่ Only #1) ในนรกให้เนรเทศ'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือ 1 ใบเพื่อทิ้ง'
        },
        targetSpec: {
          kind: 'hell_choice_pending',
          minCount: 1,
          maxCount: 1,
          candidateIds: normalMagics.map(c => c.instanceId),
          promptTh: 'เลือก Normal Magic ในนรก 1 ใบเพื่อเนรเทศและใช้ความสามารถ'
        }
      });
      continue;
    }

    if (primaryEffect.kind === 'bt08_039_rotc_king_scout') {
      if (player.deck.length === 0) {
        results.push(buildBlocked('Deck ว่าง — ไม่มีการ์ดให้สอดแนม'));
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
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc01_019_silent_lieutenant_lock') {
      const opponentAvatars = state.playerOrder
        .filter(id => id !== playerId)
        .flatMap(id => state.players[id]?.avatarZone ?? []);
      if (opponentAvatars.length === 0) {
        results.push(buildBlocked('ฝ่ายตรงข้ามไม่มี Avatar บน Avatar Zone'));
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
        costSpec: null,
        targetSpec: {
          kind: 'field_card',
          minCount: 1,
          maxCount: 1,
          candidateIds: opponentAvatars.map(a => a.instanceId),
          promptTh: 'เลือก Avatar บน Avatar Zone ของฝ่ายตรงข้าม 1 ใบ (จับนอน + ล็อกไม่ให้ตื่น)'
        }
      });
      continue;
    }

    if (primaryEffect.kind === 'bt09_020_hand_summon') {
      const summonRuleErr = validateAvatarSummonRules(state, playerId, sourceCard);
      if (summonRuleErr) {
        results.push(buildBlocked(summonRuleErr));
        continue;
      }
      const servants = [...player.avatarZone, ...player.magicZone.filter(c => c.card.type === 'Avatar')]
        .filter(c => (c.nameOverride ?? c.card.name).includes('ข้ารับใช้ของ มนุษย์ดาว R18'));
      const needsSlotFree = getRemainingAvatarSlots(player) <= 0;
      const hasBoardServant = player.avatarZone.some(c => (c.nameOverride ?? c.card.name).includes('ข้ารับใช้ของ มนุษย์ดาว R18'));
      if (needsSlotFree && !hasBoardServant) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4) และไม่มีข้ารับใช้บน Avatar Zone ให้ส่งลงนรก'));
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

    if (primaryEffect.kind === 'bt11_003_negate_opponent_ability') {
      const onlyKnightsOnBoard = player.avatarZone.every(avatar => {
        const name = avatar.nameOverride ?? avatar.card.name;
        const rules = parseCardNameRules(avatar.card);
        return (
          matchesCardName(name, { kind: 'quoted-word', value: 'อัศวินตลิ่งชัน', matching: 'DELIMITED_WORD_SEQUENCE' }, rules) ||
          matchesCardName(name, { kind: 'quoted-word', value: 'เซอร์นัท', matching: 'DELIMITED_WORD_SEQUENCE' }, rules) ||
          matchesCardName(name, { kind: 'quoted-word', value: 'ไอ้นัท', matching: 'DELIMITED_WORD_SEQUENCE' }, rules)
        );
      });
      if (!onlyKnightsOnBoard) {
        results.push(buildBlocked('Avatar Zone เราต้องมีเพียง "อัศวินตลิ่งชัน", "เซอร์นัท" หรือ "ไอ้นัท" เท่านั้น'));
        continue;
      }
      if (sourceCard.attachedInstances.length < 2) {
        results.push(buildBlocked('ต้องมีการ์ดที่สวมใส่อยู่อย่างน้อย 2 ใบเพื่อเนรเทศเป็น Cost'));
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
          kind: 'exile_attached',
          minCount: 2,
          maxCount: 2,
          candidateIds: sourceCard.attachedInstances.map(c => c.instanceId),
          promptTh: 'เลือกเนรเทศการ์ดที่สวมใส่อยู่ 2 ใบเพื่อยกเลิกความสามารถของฝ่ายตรงข้าม'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt02_006_rich_man_negate') {
      if (player.hand.length < 1) {
        results.push(buildBlocked('ต้องมีการ์ดบนมืออย่างน้อย 1 ใบเพื่อส่งให้อีกฝ่าย'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกการ์ดบนมือ 1 ใบส่งให้อีกฝ่ายเพื่อยกเลิกความสามารถนั้น (ห้ามใช้ React Magic เทิร์นนี้)'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt10_001_ganesha_negate') {
      if (!hasOpponentAvatarOrMagicActionForGanesha(state, playerId, state.reactionWindow)) {
        results.push(buildBlocked('ใช้ได้เฉพาะเมื่อฝ่ายตรงข้ามใช้ความสามารถของ Avatar หรือ Magic Card'));
        continue;
      }
      const otherGodAvatars = player.avatarZone.filter(
        av =>
          av.instanceId !== sourceCard.instanceId &&
          av.card.type === 'Avatar' &&
          avatarHasSymbol(av, 'เทพ')
      );
      if (otherGodAvatars.length === 0) {
        results.push(buildBlocked('ต้องมี Avatar {Symbol เทพ} ใบอื่นบน Avatar Zone ฝ่ายเราอย่างน้อย 1 ใบเพื่อเซ่นไหว้'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง สั่งใช้ (เซ่นไหว้ {เทพ} ใบอื่น → ยกเลิกความสามารถ)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: {
          kind: 'sacrifice_avatar',
          minCount: 1,
          maxCount: 1,
          candidateIds: otherGodAvatars.map(av => av.instanceId),
          promptTh: 'เลือกเซ่นไหว้ Avatar {Symbol เทพ} ใบอื่นบน Avatar Zone ฝ่ายเรา 1 ใบเพื่อยกเลิกความสามารถนั้น'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt06_004_naga_match_power') {
      const otherNagas = player.avatarZone.filter(
        av =>
          av.instanceId !== sourceCard.instanceId &&
          av.card.type === 'Avatar' &&
          cardMatchesName(av, 'นาค', false) &&
          avatarHasSymbol(av, 'สัตว์มหัศจรรย์')
      );
      if (otherNagas.length === 0) {
        results.push(buildBlocked('ต้องมี Avatar "นาค" {Symbol สัตว์มหัศจรรย์} ใบอื่นบน Avatar Zone ฝ่ายเราอย่างน้อย 1 ใบ'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง สั่งใช้ (ปรับ POWER "นาค" ใบอื่นให้เท่ากับการ์ดใบนี้)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt07_001_flip_own_life_activate') {
      const hasFaceDownLife = player.lifeDeck.some(c => !c.isFaceUp);
      if (!hasFaceDownLife) {
        results.push(buildBlocked('ไม่มี LIFE Card ที่คว่ำอยู่ให้หงาย'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง สั่งใช้ (หงาย LIFE ใบบนสุด → ใช้ความสามารถทันที)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt03_057_expensive_kingdom_search') {
      const hasQualifyingOpponent = state.playerOrder.some(pid => {
        if (pid === playerId || (state.eliminatedPlayerIds ?? []).includes(pid)) return false;
        const opp = state.players[pid];
        if (!opp) return false;
        const totalCost = opp.avatarZone.reduce((sum, av) => sum + calculateEffectiveCost(av), 0);
        return totalCost <= 4;
      });
      if (!hasQualifyingOpponent) {
        results.push(buildBlocked('ผลรวม Cost ของ Avatar บน Avatar Zone ของฝ่ายตรงข้ามต้องเป็น 4 หรือน้อยกว่า'));
        continue;
      }
      if (player.hand.length < 1) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือให้ทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกทิ้งการ์ดบนมือ 1 ใบเพื่อค้นหา "ราชาอาณาจักรของแพง  พระเจ้านิโคไล" จาก Deck'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt10_003_modal_search') {
      if (player.hand.length < 1) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือให้ทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกทิ้งการ์ดบนมือ 1 ใบแล้วเลือกปฏิบัติ (ค้นหา พี่ซี๊ด แก๊งขยะ หรือ เบรกเกต แก๊งขยะ)'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt10_032_hell_summon') {
      const summonedTrashGang = (player.summonedAvatarNamesThisTurn ?? []).some(name => name.includes('แก๊งขยะ'));
      if (!summonedTrashGang) {
        results.push(buildBlocked('ต้องอัญเชิญ Avatar "แก๊งขยะ" ในเทิร์นนี้ก่อน'));
        continue;
      }
      const hasZeedOnField = player.avatarZone.some(av =>
        (av.nameOverride ?? av.card.name).replace(/\s+/g, ' ').trim() === 'พี่ซี๊ด แก๊งขยะ'
      );
      if (hasZeedOnField) {
        results.push(buildBlocked('บน Avatar Zone ฝ่ายเรามี Avatar "พี่ซี๊ด แก๊งขยะ" อยู่แล้ว'));
        continue;
      }
      if (getRemainingAvatarSlots(player) <= 0) {
        results.push(buildBlocked('Avatar Zone เต็ม (4/4)'));
        continue;
      }
      const summonErr = validateAvatarSummonRules(state, playerId, sourceCard, {
        fromZone: 'hell',
        viaSourceCardId: sourceCard.instanceId
      });
      if (summonErr) {
        results.push(buildBlocked(summonErr));
        continue;
      }
      if (player.hand.length < 1) {
        results.push(buildBlocked('ไม่มีการ์ดบนมือให้ทิ้ง'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกทิ้งการ์ดบนมือ 1 ใบเพื่ออัญเชิญ "พี่ซี๊ด แก๊งขยะ" จากนรก'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt11_064_evolve_sir_nat') {
      if (player.hand.length < 1) {
        results.push(buildBlocked('ต้องมีการ์ดบนมืออย่างน้อย 1 ใบเพื่อทิ้งเป็น Cost'));
        continue;
      }
      const sirNatInDeck = player.deck.some(card =>
        card.card.type === 'Avatar' &&
        matchesCardName(card.card.name, { kind: 'quoted-word', value: 'เซอร์นัท', matching: 'DELIMITED_WORD_SEQUENCE' }, parseCardNameRules(card.card))
      );
      if (!sirNatInDeck) {
        results.push(buildBlocked('ไม่มี Avatar "เซอร์นัท" ใน Deck'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกทิ้งการ์ดบนมือ 1 ใบ (พร้อมเซ่นไหว้ Avatar ใบนี้เพื่ออัญเชิญ จุติ "เซอร์นัท" จาก Deck)'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'equip_self_from_hell') {
      if (player.usedMagicTypesThisTurn.has('Modification')) {
        results.push(buildBlocked('ใช้ Modification Magic ไปแล้วในเทิร์นนี้'));
        continue;
      }
      const millCount = primaryEffect.millCount ?? 0;
      if (millCount > 0 && player.deck.length < millCount) {
        results.push(buildBlocked(`การ์ดใน Deck ไม่พอสำหรับธรณีสูบ ${millCount} ใบ`));
        continue;
      }
      const hosts = player.avatarZone.filter(avatar => {
        const name = avatar.nameOverride ?? avatar.card.name;
        const nameMatches = primaryEffect.targetNames.some(targetName =>
          primaryEffect.exactTargetName
            ? name.trim() === targetName.trim()
            : cardMatchesName(avatar, targetName, false)
        );
        return nameMatches && checkModificationEquip(sourceCard.card, avatar.card, avatar, playerId).legal;
      });
      if (hosts.length === 0) {
        results.push(buildBlocked(`ไม่มี ${primaryEffect.targetNames.map(n => `"${n}"`).join(' หรือ ')} บน Avatar Zone ฝ่ายเรา`));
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
        costSpec: null,
        targetSpec: {
          kind: 'field_card',
          minCount: 1,
          maxCount: 1,
          candidateIds: hosts.map(c => c.instanceId),
          promptTh: `เลือก ${primaryEffect.targetNames.map(n => `"${n}"`).join(' หรือ ')} บน Avatar Zone ฝ่ายเราเพื่อสวมใส่${millCount > 0 ? ` (ธรณีสูบ ${millCount} ใบ)` : ''}`
        }
      });
      continue;
    }

    if (primaryEffect.kind === 'equip_from_hell_to_self') {
      const hellMatches = player.hell.filter(card => {
        if (primaryEffect.cardType && card.card.type !== primaryEffect.cardType) return false;
        if (primaryEffect.excludeExactName && card.card.name.trim() === primaryEffect.excludeExactName.trim()) return false;
        return matchesCardName(card.card.name, { kind: 'quoted-word', value: primaryEffect.nameIncludes, matching: 'DELIMITED_WORD_SEQUENCE' }, parseCardNameRules(card.card));
      });
      if (hellMatches.length === 0) {
        results.push(buildBlocked(`ไม่มี "${primaryEffect.nameIncludes}" ที่ตรงเงื่อนไขในนรกฝ่ายเรา`));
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
        costSpec: null,
        targetSpec: {
          kind: 'field_card',
          minCount: 1,
          maxCount: 1,
          candidateIds: hellMatches.map(c => c.instanceId),
          promptTh: `เลือก "${primaryEffect.nameIncludes}" จากนรกฝ่ายเรา 1 ใบมาสวมใส่`
        }
      });
      continue;
    }

    if (primaryEffect.kind === 'bt11_024_penguin_hut_end_turn') {
      const isCritical = isPlayerInCriticalState(player);
      if (!isCritical) {
        results.push(buildBlocked('ใช้ได้เฉพาะขณะอยู่ในสถานะสาหัสเท่านั้น'));
        continue;
      }
      if (hasUsedOncePerGame(state, playerId, 'BT11-024')) {
        results.push(buildBlocked('ใช้ความสามารถของ "เพนกวิ้น ฮัท" ไปแล้ว (จำกัด 1 ครั้งต่อเกม)'));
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
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc03_049_attack_discard2_wake') {
      if (player.hand.length < 2) {
        results.push(buildBlocked('ต้องมีการ์ดบนมืออย่างน้อย 2 ใบเพื่อทิ้งเป็น Cost'));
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
          kind: 'discard_from_hand',
          minCount: 2,
          maxCount: 2,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกทิ้งการ์ดบนมือ 2 ใบ เพื่อเปลี่ยนสภาพ Avatar ที่สวมใส่เป็นสภาพตื่น'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'kd04_017_micro_plaza_search') {
      if (player.hand.length < 1) {
        results.push(buildBlocked('ต้องมีการ์ดบนมืออย่างน้อย 1 ใบเพื่อทิ้งเป็น Cost'));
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
          kind: 'discard_from_hand',
          minCount: 1,
          maxCount: 1,
          candidateIds: player.hand.map(c => c.instanceId),
          promptTh: 'เลือกทิ้งการ์ดบนมือ 1 ใบ เพื่อค้นหา Modification Magic จาก Deck ขึ้นมือแล้วสับ Deck'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc03_004_hand_summon_attach_mod') {
      const summonRuleError = validateAvatarSummonRules(state, playerId, sourceCard, {
        fromZone: 'hand',
        viaSourceCardId: sourceCard.instanceId
      });
      if (summonRuleError) {
        results.push(buildBlocked(summonRuleError));
        continue;
      }
      if (validateAvatarZone({ avatarZone: [...player.avatarZone, sourceCard] })) {
        results.push(buildBlocked('Avatar Zone เต็มแล้ว ไม่สามารถอัญเชิญ โพสโดรมไมเกรน ได้'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'สั่งใช้จากมือ (อัญเชิญ + ติดอาวุธจากนรก)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'kd04_001_critical_migraine_modal') {
      const migraineHellAvatars = player.hell.filter(
        c => c.card.type === 'Avatar' && cardMatchesName(c, 'ไมเกรน', false)
      );
      const distinctNameCount = new Set(
        migraineHellAvatars.map(c => normalizeCardNameText(c.nameOverride ?? c.card.name))
      ).size;
      if (distinctNameCount < 3) {
        results.push(buildBlocked(`ต้องมี Avatar "ไมเกรน" ที่ชื่อแตกต่างกันอย่างน้อย 3 ใบในนรกเพื่อเนรเทศ (ตอนนี้มี ${distinctNameCount} ชื่อ)`));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง สั่งใช้ (เนรเทศ 3 ชื่อ → เลือกปฏิบัติ)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: {
          kind: 'banish_from_hell',
          minCount: 3,
          maxCount: 3,
          distinctNames: true,
          candidateIds: migraineHellAvatars.map(c => c.instanceId),
          promptTh: 'เลือกเนรเทศ Avatar "ไมเกรน" ที่ชื่อแตกต่างกัน 3 ใบจากนรก'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'kd04_012_hell_exile_attach_mods') {
      const migraineAvatars = player.avatarZone.filter(av => cardMatchesName(av, 'ไมเกรน', false));
      if (migraineAvatars.length === 0) {
        results.push(buildBlocked('ต้องมี Avatar "ไมเกรน" อย่างน้อย 1 ใบ บน Avatar Zone ฝ่ายเรา'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'สั่งใช้จากนรก (เนรเทศเพื่อติด {mod} ชื่อแตกต่างกัน)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt10_031_modal') {
      const oppMagicZoneAvatars = player.magicZone.filter(
        c => c.card.type === 'Avatar' && (c.originalOwnerId ?? c.ownerId) !== playerId
      );
      if (oppMagicZoneAvatars.length === 0) {
        results.push(buildBlocked('ต้องมีการ์ด Avatar ของฝ่ายตรงข้ามอย่างน้อย 1 ใบ บน Magic Zone ฝ่ายเราเพื่อเนรเทศ'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง สั่งใช้ (เนรเทศ Avatar ใน Magic Zone → เลือกปฏิบัติ)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: {
          kind: 'banish_from_magic_zone',
          minCount: 1,
          maxCount: 1,
          candidateIds: oppMagicZoneAvatars.map(c => c.instanceId),
          promptTh: 'เลือกเนรเทศการ์ด Avatar ของฝ่ายตรงข้าม 1 ใบ ที่อยู่บน Magic Zone ฝ่ายเรา'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'bt09_001_shiva_wheelchair_summon') {
      const summonRuleError = validateAvatarSummonRules(state, playerId, sourceCard, {
        fromZone: 'hand',
        viaSourceCardId: sourceCard.instanceId
      });
      if (summonRuleError) {
        results.push(buildBlocked(summonRuleError));
        continue;
      }
      if (validateAvatarZone({ avatarZone: [...player.avatarZone, sourceCard] })) {
        results.push(buildBlocked('Avatar Zone เต็มแล้ว ไม่สามารถอัญเชิญ พระอิศวร วีลแชร์ ได้'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'สั่งใช้จากมือ (อัญเชิญ + ลด POWER ฝ่ายตรงข้าม)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc03_001_shiva_destroy_and_buff') {
      const hasNaraiLink = player.avatarZone.some(av => cardMatchesName(av, 'พระนารายณ์ ผู้คุ้มครอง', true));
      if (!hasNaraiLink) {
        results.push(buildBlocked('ต้องมี Avatar "พระนารายณ์ ผู้คุ้มครอง" บน Avatar Zone ฝ่ายเรา (Link)'));
        continue;
      }
      const fieldCardCount =
        (state.landMagicZone ? 1 : 0) +
        state.playerOrder.reduce((sum, pid) => {
          const p = state.players[pid];
          return sum + (p ? p.avatarZone.length + p.constructZone.length + p.magicZone.length : 0);
        }, 0);
      if (fieldCardCount === 0) {
        results.push(buildBlocked('ไม่มีการ์ดบนสนามให้ทำลาย'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง สั่งใช้ (ทำลายการ์ดบนสนาม 1 ใบ + เพิ่ม POWER +2)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc03_003_indra_field_scout') {
      if (player.deck.length < 1) {
        results.push(buildBlocked('Deck เหลือ 0 ใบ ไม่สามารถสอดแนมได้'));
        continue;
      }
      const godHellCards = player.hell.filter(
        c => (calculateEffectiveSymbol(c) ?? c.card.symbol ?? '').includes('เทพ')
      );
      if (godHellCards.length === 0) {
        results.push(buildBlocked('ต้องมีการ์ด {Symbol เทพ} ในนรกเราอย่างน้อย 1 ใบเพื่อเนรเทศ'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'เทิร์นละครั้ง สั่งใช้ (เนรเทศ {เทพ} ในนรก → สอดแนม 3)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: {
          kind: 'banish_from_hell',
          minCount: 1,
          maxCount: 1,
          candidateIds: godHellCards.map(c => c.instanceId),
          promptTh: 'เลือกเนรเทศการ์ด {Symbol เทพ} ในนรกเรา 1 ใบ เพื่อสอดแนม 3 ใบ'
        },
        targetSpec: null
      });
      continue;
    }

    if (primaryEffect.kind === 'cc03_003_indra_hell_end') {
      const godBattleKill = (player.battleDestroyedOpponentAvatarSymbolsThisTurn ?? []).some(sym => sym.includes('เทพ'));
      if (!godBattleKill) {
        results.push(buildBlocked('ในเทิร์นนี้ต้องมี Avatar {Symbol เทพ} ของเราทำลาย Avatar ฝ่ายตรงข้ามจากการต่อสู้'));
        continue;
      }
      const eligibleHellAvatars = player.hell.filter(
        c =>
          c.instanceId !== sourceCard.instanceId &&
          c.card.type === 'Avatar' &&
          (calculateEffectiveSymbol(c) ?? c.card.symbol ?? '').includes('เทพ') &&
          !cardMatchesName(c, 'พระอินทร์ ผู้ช่วยเหลือ', true)
      );
      if (eligibleHellAvatars.length === 0) {
        results.push(buildBlocked('ไม่มี Avatar {Symbol เทพ} ชื่ออื่นในนรกให้เลือกนำขึ้นมือ'));
        continue;
      }
      results.push({
        abilityIndex,
        sourceInstanceId: sourceCard.instanceId,
        sourceZone,
        label: 'สั่งใช้จากนรก (End Phase: เนรเทศใบนี้ → นำ Avatar {เทพ} ขึ้นมือ)',
        sourceText: clause.source,
        isOncePerTurn,
        usedThisTurn,
        canActivate: true,
        costSpec: null,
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

