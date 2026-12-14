import { avatarHasKeyword, executeCardAbility, getUnsupportedEffectReason, hasCompleteCardTextExecution, parseCardAbility } from './abilityEngine';
import { parseCardText } from './cardTextAdapter';
import { abortCombatIfParticipantsMissing } from './combatEngine';
import { battlePower, isUnityBlockedByConstruct } from './combatKeywords';
import { recomputeContinuousEffects } from './continuousEffects';
import { registerEffectDestructionReactionOpener, registerPostEffectDestructionReactionOpener, resolveEffectPlan } from './effectResolver';
import {
  canUseMagicTypeThisTurn,
  getColorlessGemInstanceIds,
  getEffectiveCost,
  getOriginalOwnerId,
  getRemainingAvatarSlots,
  hasUsedOncePerGame,
  isHospitalRestrictedThisTurn,
  isPlayerInCriticalState,
  moveCardBetweenZones,
  resolveExitPreventionChainEntry,
  validateAvatarSummonRules,
  validateAvatarZone
} from './gameRules';
import { canPayCost } from './gemPayment';
import { calculateEffectiveSymbol, calculateNetPower, cardMatchesDelimitedName, cardMatchesName } from './layers';
import { dispatchTriggersForEvent } from './triggerEngine';
import type {
  Card,
  CardInstance,
  DeferredReactionAction,
  GameState,
  ReactionChainEntry,
  ReactionTrigger,
  ReactionTriggerType,
  ReactionWindow
} from './types';
import { appendGameEvents } from './gameEvents';
import canonicalCatalogData from '../../cards_clean.json';

const REACT_MAGIC_TIMING_TEXT = /โดยถือว่าเป็นการใช้\s*React Magic|ถือว่าเป็นการใช้\s*React Magic|โดยถือว่าเป็นการใช้\s*\{react\}/;
const OPPONENT_TURN_TEXT = /เทิร์นฝ่ายตรงข้าม|เทิร์นอีกฝ่าย/;
const OWN_BATTLE_TEXT = /Battle Phase เรา|Battle Phase ของเรา/;

const RULE_TEXT_CANCEL_IMMUNITY = /#\s*(?:ไม่สามารถถูกยกเลิกได้|ห้ามยกเลิก|การ(?:ใช้งาน|ใช้)การ์ดใบนี้ไม่สามารถถูกยกเลิกได้|ผลของการ์ดใบนี้ไม่สามารถถูกยกเลิกได้)/;

export function isRuleTextProtected(card: Card): boolean {
  return !!card.ruleTextProtected || RULE_TEXT_CANCEL_IMMUNITY.test(card.mainEffect ?? '');
}

export interface ReactionEligibility {
  eligible: boolean;
  reason?: string;
  treatedAsReact: boolean;
}

const REPEAT_REACT_EXEMPT_PRINT_IDS = new Set([
  'BT05-058',
  'KD02-017',
  'PRMO-100',
  'SL02-007',
  'RM01-045',
  'CC03-058'
]);

function isRepeatReactExemptCard(card: Card): boolean {
  return card.name === 'อย่าให้มีครั้งที่ 2' || REPEAT_REACT_EXEMPT_PRINT_IDS.has(card.printId);
}

function getBattleAvatars(state: GameState): { attacker?: CardInstance; defender?: CardInstance } {
  const battle = state.battleContext;
  if (!battle) return {};
  const findOnField = (id?: string) => id
    ? state.playerOrder.map(pid => state.players[pid]?.avatarZone.find(a => a.instanceId === id)).find(Boolean)
    : undefined;
  return {
    attacker: findOnField(battle.attackerInstanceId),
    defender: battle.targetType === 'AVATAR' ? findOnField(battle.targetInstanceId) : undefined
  };
}

export function findStealableRestedOpponentAvatars(state: GameState, playerId: string): CardInstance[] {
  const result: CardInstance[] = [];
  for (const oppId of state.playerOrder) {
    if (oppId === playerId) continue;
    const opp = state.players[oppId];
    if (!opp) continue;
    for (const av of opp.avatarZone) {
      const hasDuoPartner = Boolean(av.duoWithInstanceId) || opp.avatarZone.some(other => other.duoWithInstanceId === av.instanceId);
      if (av.card.type === 'Avatar' && av.isRested && !av.controlChangeImmune && !hasDuoPartner) {
        result.push(av);
      }
    }
  }
  return result;
}

export function findBt12065Candidates(
  state: GameState,
  playerId: string
): Array<{ himlein: CardInstance; mod: CardInstance }> {
  const battle = state.battleContext;
  const player = state.players[playerId];
  if (!battle || battle.targetType !== 'AVATAR' || battle.targetPlayerId !== playerId || !battle.targetInstanceId || !player) {
    return [];
  }
  const targetAvatar = player.avatarZone.find(av => av.instanceId === battle.targetInstanceId);
  if (!targetAvatar || cardMatchesName(targetAvatar, 'ฮิมไลน์', false)) return [];
  const pairs: Array<{ himlein: CardInstance; mod: CardInstance }> = [];
  for (const av of player.avatarZone) {
    if (!cardMatchesName(av, 'ฮิมไลน์', false)) continue;
    for (const att of av.attachedInstances) {
      if (att.card.type === 'Magic' && att.card.subtype === 'Modification') {
        pairs.push({ himlein: av, mod: att });
      }
    }
  }
  return pairs;
}

export function findBt10063CostCandidates(state: GameState, playerId: string): CardInstance[] {
  const player = state.players[playerId];
  if (!player) return [];
  return player.avatarZone.filter(
    av =>
      av.card.type === 'Avatar' &&
      cardMatchesName(av, 'มะม่วง') &&
      (calculateEffectiveSymbol(av) ?? av.card.symbol ?? '').includes('ต้นไม้')
  );
}

export function findBt10063TargetCandidates(state: GameState, playerId: string): CardInstance[] {
  const result: CardInstance[] = [];
  for (const oppId of state.playerOrder) {
    if (oppId === playerId) continue;
    const opp = state.players[oppId];
    if (!opp) continue;
    result.push(...opp.avatarZone, ...opp.constructZone, ...opp.magicZone);
  }
  if (state.landMagicZone && state.landMagicZone.controllerId !== playerId) {
    result.push(state.landMagicZone);
  }
  return result;
}

export function hasEligibleDestroyedManaoForTrigger(trigger: ReactionTrigger | undefined, playerId: string): boolean {
  if (!trigger || (trigger.type !== 'AVATAR_DESTROYED_IN_BATTLE' && trigger.type !== 'AVATAR_DESTROYED')) {
    return false;
  }
  return Boolean(
    trigger.destroyedAvatars?.some(
      item => item.controllerId === playerId && item.cost <= 3 && item.name.includes('จ่ามะนาว')
    )
  );
}

/**
 * CC03-004 ("หุ่นนักรบผู้กล้า : โพสโดรมไมเกรน"):
 * True when an opponent's turn AVATAR_DESTROYED / AVATAR_DESTROYED_IN_BATTLE trigger
 * sent one of playerId's "ไมเกรน" Avatars with a different name than Postdrome Migraine to Hell.
 */
export function hasEligibleDestroyedMigraineForPostdrome(
  state: GameState,
  trigger: ReactionTrigger | undefined,
  playerId: string,
  postdromeName: string = 'หุ่นนักรบผู้กล้า : โพสโดรมไมเกรน'
): boolean {
  if (!trigger || (trigger.type !== 'AVATAR_DESTROYED_IN_BATTLE' && trigger.type !== 'AVATAR_DESTROYED')) {
    return false;
  }
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  if (activePlayerId === playerId) return false;
  const selfNorm = postdromeName.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
  return Boolean(
    trigger.destroyedAvatars?.some(item => {
      if (item.controllerId !== playerId || !item.name.includes('ไมเกรน')) return false;
      const itemNorm = item.name.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
      return itemNorm !== selfNorm;
    })
  );
}

/**
 * BT09-001 พระอิศวร วีลแชร์:
 * True when an Avatar named "พระอิศวร" on Avatar Zone was destroyed and sent to playerId's Hell.
 */
export function hasEligibleDestroyedShivaForWheelchair(
  state: GameState,
  trigger: ReactionTrigger | undefined,
  playerId: string
): boolean {
  if (!trigger || (trigger.type !== 'AVATAR_DESTROYED_IN_BATTLE' && trigger.type !== 'AVATAR_DESTROYED')) {
    return false;
  }
  const hell = state.players[playerId]?.hell ?? [];
  return Boolean(
    trigger.destroyedAvatars?.some(item =>
      item.name.includes('พระอิศวร') &&
      hell.some(h => h.instanceId === item.instanceId)
    )
  );
}

function findCardInStateByInstanceId(state: GameState, instanceId?: string): CardInstance | undefined {
  if (!instanceId) return undefined;
  if (state.landMagicZone?.instanceId === instanceId) return state.landMagicZone;
  for (const pid of state.playerOrder) {
    const p = state.players[pid];
    if (!p) continue;
    const zones = [p.avatarZone, p.constructZone, p.magicZone, p.hand, p.hell, p.darkDimension, p.lifeDeck, p.deck];
    for (const z of zones) {
      for (const card of z) {
        if (card.instanceId === instanceId) return card;
        const att = card.attachedInstances.find(a => a.instanceId === instanceId);
        if (att) return att;
      }
    }
  }
  return undefined;
}

/**
 * BT10-001 พระพิฆเนศ:
 * True when the active reaction window contains an opponent's Avatar or Magic ability / Magic play
 * (excludes Construct and Life abilities).
 */
export function hasOpponentAvatarOrMagicActionForGanesha(
  state: GameState,
  playerId: string,
  window: ReactionWindow | undefined = state.reactionWindow
): boolean {
  if (!window) return false;
  const isAvatarOrMagicCard = (card?: CardInstance) =>
    !card || card.card.type === 'Avatar' || card.card.type === 'Magic';

  for (let i = (window.chain?.length ?? 0) - 1; i >= 0; i -= 1) {
    const entry = window.chain![i];
    if (entry.entryType === 'REACT_MAGIC') {
      if (entry.playerId !== playerId) return true;
    } else if (!entry.cancelled && entry.controllerId !== playerId) {
      const entryCard = findCardInStateByInstanceId(state, entry.sourceCardId);
      if (isAvatarOrMagicCard(entryCard)) return true;
    }
  }
  if (window.pendingReaction && window.pendingReaction.playerId !== playerId) {
    return true;
  }
  if (window.pendingAction && window.pendingAction.actorId !== playerId) {
    const pa = window.pendingAction;
    if (pa.type === 'RESOLVE_MAGIC') return true;
    if ((pa.type === 'SUMMON_JUTI' || pa.type === 'RESOLVE_ABILITY') && isAvatarOrMagicCard(pa.sourceCard)) {
      return true;
    }
  }
  if (
    (window.trigger.type === 'MAGIC_PLAYED' || window.trigger.type === 'ABILITY_USED') &&
    window.trigger.actorId !== playerId
  ) {
    if (window.trigger.type === 'MAGIC_PLAYED') return true;
    const trigCard = findCardInStateByInstanceId(state, window.trigger.sourceInstanceId);
    if (isAvatarOrMagicCard(trigCard)) return true;
  }
  return false;
}

/**
 * SD02-016 ("ระเบิดVery Fat Man"):
 * Finds 3 distinct Avatar instances matching delimited "กุ่ย", "ฮอล", and "นาย" across
 * controller's hand and/or Avatar Zone (preferring hand before Avatar Zone unless explicit preferredIds are supplied).
 */
export function findSd02016CostTriple(
  state: GameState,
  playerId: string,
  preferredIds?: string[]
): CardInstance[] | null {
  const player = state.players[playerId];
  if (!player) return null;
  const allCandidates: CardInstance[] = [
    ...player.hand.filter(c => c.card.type === 'Avatar'),
    ...player.avatarZone.filter(c => c.card.type === 'Avatar')
  ];
  const pool = preferredIds && preferredIds.length === 3
    ? preferredIds
        .map(id => allCandidates.find(c => c.instanceId === id))
        .filter((c): c is CardInstance => Boolean(c))
    : allCandidates;
  if (preferredIds && preferredIds.length === 3 && pool.length !== 3) return null;
  const kuiList = pool.filter(c => cardMatchesDelimitedName(c, 'กุ่ย'));
  const hallList = pool.filter(c => cardMatchesDelimitedName(c, 'ฮอล'));
  const naiList = pool.filter(c => cardMatchesDelimitedName(c, 'นาย'));
  for (const k of kuiList) {
    for (const h of hallList) {
      if (h.instanceId === k.instanceId) continue;
      for (const n of naiList) {
        if (n.instanceId === k.instanceId || n.instanceId === h.instanceId) continue;
        return [k, h, n];
      }
    }
  }
  return null;
}

function isSd02016VeryFatManCard(card: Card): boolean {
  return (
    card.printId === 'SD02-016' ||
    card.printId.startsWith('SD02-016-') ||
    /ส่ง\s*Avatar\s*["“]กุ่ย["”]\s*,\s*["“]ฮอล["”]\s*และ\s*["“]นาย["”]\s*อย่างละ\s*1\s*ใบ/.test(card.mainEffect ?? '')
  );
}

function getReactionTargetRequirement(card: Card): {
  requiresAvatarTarget: boolean;
  targetScope: 'ANY_AVATAR' | 'OWN_AVATAR' | 'OPPONENT_AVATAR' | 'NONE';
  defaultSourceTarget?: boolean;
  autoPickOwnBattlePower8?: boolean;
  autoPickOwnBattleAvatar?: boolean;
  autoPickSingleRestedOpponentAvatar?: boolean;
  autoPickBt12065Himlein?: boolean;
  requiresOpponentFieldCardTarget?: boolean;
  requiresBt10063CostAvatar?: boolean;
  requiresBattlingAvatar?: boolean;
} {
  const effect = card.mainEffect ?? '';
  const textParsed = parseCardText(card);
  if (textParsed.status === 'PARSED_READY') {
    const effects = textParsed.clauses
      .filter(clause => clause.timing.mode !== 'ACTIVATED')
      .flatMap(clause => clause.effects);
    if (effects.some(effect => effect.kind === 'bt10_063_mango_roots')) {
      return {
        requiresAvatarTarget: false,
        targetScope: 'NONE',
        requiresOpponentFieldCardTarget: true,
        requiresBt10063CostAvatar: true
      };
    }
    if (effects.some(effect => effect.kind === 'bt12_065_himlein_redirect')) {
      return { requiresAvatarTarget: true, targetScope: 'OWN_AVATAR', autoPickBt12065Himlein: true };
    }
    if (effects.some(effect => effect.kind === 'bt01_042_ricky_counterfeiter')) {
      return { requiresAvatarTarget: true, targetScope: 'OPPONENT_AVATAR', autoPickSingleRestedOpponentAvatar: true };
    }
    if (effects.some(effect => effect.kind === 'bt09_061_watch_battle_win')) {
      return { requiresAvatarTarget: true, targetScope: 'OWN_AVATAR', autoPickOwnBattlePower8: true };
    }
    if (effects.some(effect => effect.kind === 'blank_avatar_abilities' && effect.target === 'selected_avatar')) {
      return { requiresAvatarTarget: true, targetScope: 'OPPONENT_AVATAR', defaultSourceTarget: true };
    }
    if (effects.some(effect => effect.kind === 'cc03_044_bkk_moon')) {
      return { requiresAvatarTarget: true, targetScope: 'OPPONENT_AVATAR' };
    }
    if (effects.some(effect => effect.kind === 'cc01_046_zero_base_power')) {
      return { requiresAvatarTarget: true, targetScope: 'ANY_AVATAR', requiresBattlingAvatar: true };
    }
    if (effects.some(effect => effect.kind === 'kd04_020_battle_mod_recover' ||
      effect.kind === 'prevent_avatar_destruction' ||
      effect.kind === 'bt07_061_end_show_bounce' ||
      effect.kind === 'sd06_014_go_monty' ||
      effect.kind === 'bt11_060_hijack_react' ||
      effect.kind === 'cc01_045_shop_rule' ||
      effect.kind === 'sd02_016_very_fat_man') ||
      effects.some(effect => effect.kind === 'blank_avatar_abilities' && effect.targetScope === 'ALL_FIELD')) {
      return { requiresAvatarTarget: false, targetScope: 'NONE' };
    }
  }
  const parsed = parseCardAbility(card);
  if (/เมื่อ\s*Avatar\s*ฝ่ายเราต่อสู้/.test(effect) && /Avatar\s*ใบนั้น/.test(effect) && parsed.powerMod !== 0) {
    return { requiresAvatarTarget: true, targetScope: 'OWN_AVATAR', autoPickOwnBattleAvatar: true };
  }
  const requiresAvatarTarget = parsed.needsTargetAvatar || parsed.destroysTarget || parsed.bouncesTarget || parsed.resetsPower || parsed.powerMod !== 0;
  return { requiresAvatarTarget, targetScope: parsed.targetScope };
}

/** True when a React card explicitly targets a chained Magic/Ability activation rather than a root combat/declaration timing. */
function isExplicitChainResponseCard(card: Card, triggerType: ReactionTriggerType): boolean {
  const effect = card.mainEffect ?? '';
  const condition = effect.split(/[：:]/, 1)[0].trim().replace(/\s+/g, ' ');
  if (triggerType === 'MAGIC_PLAYED') {
    return /ใช้\s*Magic Card|ใช้การ์ด\s*Magic|ใช้\s*\{react\}/.test(condition) ||
      /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card/.test(effect) ||
      /ยกเลิกผลของการ์ดใบนั้น/.test(effect) ||
      !!magicCancellationType(effect);
  }
  if (triggerType === 'ABILITY_USED') {
    return /ใช้ความสามารถ/.test(condition) || /ยกเลิก.*(?:ความสามารถ|Ability)/i.test(effect);
  }
  return false;
}

function triggerMatchesCardText(card: Card, trigger: ReactionTrigger, playerId: string, state?: GameState): boolean {
  const effect = card.mainEffect ?? '';
  const condition = effect.split(/[：:]/, 1)[0].trim();
  const normalized = condition.replace(/\s+/g, ' ');

  if (/เมื่อเข้าสู่\s*Battle\s*Phase/i.test(normalized)) {
    return trigger.type === 'BEFORE_PHASE_CHANGE' && (trigger.nextPhase === undefined || trigger.nextPhase === 'BATTLE');
  }
  // Rule Book 3.2 pp.23 & 25: Combat (ต่อสู้) exists ONLY for Avatar vs. Avatar;
  // Construct and LIFE attacks are NOT combat and cannot trigger combat-timing Reacts.
  if (/กำลังต่อสู้/.test(normalized)) {
    if (!state?.battleContext || state.battleContext.targetType !== 'AVATAR' || !state.battleContext.targetInstanceId) return false;
    return trigger.type === 'COMBAT_STARTED' || trigger.type === 'AVATAR_TARGETED' || trigger.type === 'MAGIC_PLAYED' || trigger.type === 'ABILITY_USED';
  }
  if (/เมื่อ\s*Avatar\s*ฝ่ายเราต่อสู้/.test(normalized)) {
    if (!state?.battleContext || state.battleContext.targetType !== 'AVATAR' || !state.battleContext.targetInstanceId) return false;
    if (trigger.type !== 'COMBAT_STARTED' && trigger.type !== 'AVATAR_TARGETED' && trigger.type !== 'MAGIC_PLAYED' && trigger.type !== 'ABILITY_USED') {
      return false;
    }
    const { attacker, defender } = getBattleAvatars(state);
    return attacker?.controllerId === playerId || defender?.controllerId === playerId;
  }
  // CC01-045 ("กฎร้าน"): playable in any Reaction Window when both players control an Avatar (board condition checked in hasRequiredBoardCondition).
  if (/^เมื่อทั้ง\s*2\s*ฝ่าย\s*ควบคุม\s*Avatar\s*บน\s*Avatar\s+Zone/.test(normalized)) {
    return true;
  }

  const specificType: ReactionTriggerType | null =
    /ประกาศโจมตี|สั่งโจมตี|เมื่อ\s*Avatar\s*อีกฝ่ายโจมตี/.test(normalized)
      ? 'ATTACK_DECLARED'
      : /เป็นเป้าโจมตี|เป็นเป้าหมายการโจมตี/.test(normalized)
        ? 'AVATAR_TARGETED'
        : /ใช้\s*Magic Card|ใช้การ์ด\s*Magic|ใช้\s*\{react\}/.test(normalized)
          ? 'MAGIC_PLAYED'
          : /ใช้ความสามารถ/.test(normalized)
            ? 'ABILITY_USED'
            : /Avatar\s*บนสนามของเรา\s*ถูกทำลายจากการต่อสู้/.test(normalized)
              ? 'AVATAR_DESTROYED_IN_BATTLE'
              : /Avatar.*(?:จะถูกทำลาย|ถูกทำลาย)|Avatar.*ทำลาย/.test(normalized)
                ? /จะถูกทำลาย/.test(normalized)
                  ? 'AVATAR_WOULD_BE_DESTROYED'
                  : 'AVATAR_DESTROYED'
                : /อัญเชิญ/.test(normalized) && /Avatar/.test(normalized)
                  ? 'AVATAR_SUMMONED'
                  : null;

  if (specificType === null) {
    // Only untimed React effects use the Rule Book's general response window; unknown explicit timings stay blocked.
    const hasExplicitActionTiming = /เมื่อ|อัตโนมัติ|ประกาศโจมตี|เป็นเป้าโจมตี|ใช้\s*Magic|ใช้ความสามารถ|ถูกทำลาย|อัญเชิญ/.test(normalized);
    if (hasExplicitActionTiming) return false;
    if (trigger.type === 'BEFORE_PHASE_CHANGE' && /ก่อนเปลี่ยน Phase|ก่อนเข้าสู่ Phase/i.test(normalized)) return true;
    return true;
  }
  if (specificType !== trigger.type) return false;
  if (specificType === 'AVATAR_DESTROYED_IN_BATTLE') {
    return trigger.destroyedControllerIds
      ? trigger.destroyedControllerIds.includes(playerId)
      : trigger.actorId === playerId;
  }
  if (/ฝ่ายตรงข้าม|อีกฝ่าย/.test(normalized) && trigger.actorId === playerId) return false;
  if (specificType === 'MAGIC_PLAYED' && /ใช้\s*(?:การ์ด\s*)?\{react\}/.test(normalized)) {
    if (!state) return false;
    const window = state.reactionWindow;
    const sourceId = trigger.sourceInstanceId;
    const matchedChainEntry = sourceId
      ? [...(window?.chain ?? [])].reverse().find(entry => entry.entryType === 'REACT_MAGIC' && entry.sourceCard.instanceId === sourceId)
      : [...(window?.chain ?? [])].reverse().find(entry => entry.entryType === 'REACT_MAGIC' && entry.playerId === trigger.actorId);
    const pendingMagic = window?.pendingAction?.type === 'RESOLVE_MAGIC' &&
      (!sourceId || window.pendingAction.sourceCard.instanceId === sourceId)
      ? window.pendingAction.sourceCard
      : undefined;
    const actor = state.players[trigger.actorId];
    const zoneCard = sourceId
      ? actor?.magicZone.find(c => c.instanceId === sourceId) ?? actor?.hell.find(c => c.instanceId === sourceId)
      : undefined;
    const targetCard = matchedChainEntry?.entryType === 'REACT_MAGIC'
      ? matchedChainEntry.sourceCard.card
      : pendingMagic?.card ?? zoneCard?.card;
    if (!targetCard || effectiveMagicSubtype(targetCard) !== 'React') {
      return false;
    }
  }
  if (/ความสามารถของ\s*Avatar\s*บน\s*Avatar Zone/.test(normalized) && state) {
    const actor = state.players[trigger.actorId];
    const sourceId = trigger.sourceInstanceId ?? trigger.targetInstanceId;
    if (sourceId && !actor?.avatarZone.some(avatar => avatar.instanceId === sourceId)) {
      return false;
    }
  }

  const namedAvatar = normalized.match(/Avatar\s*["“]([^"”]+)["”]/)?.[1];
  if (namedAvatar && trigger.targetCardName && !trigger.targetCardName.includes(namedAvatar)) {
    return false;
  }

  return true;
}

function hasRequiredBoardCondition(card: Card, state: GameState, playerId: string): boolean {
  const effect = card.mainEffect ?? '';
  const player = state.players[playerId];
  if (!player) return false;

  // CC01-045 ("กฎร้าน"): requires BOTH players to control ≥1 Avatar on Avatar Zone.
  if (/เมื่อทั้ง\s*2\s*ฝ่าย\s*ควบคุม\s*Avatar\s*บน\s*Avatar\s+Zone/.test(effect)) {
    if (player.avatarZone.length === 0) return false;
    const hasOppWithAvatar = state.playerOrder.some(
      id => id !== playerId && !(state.eliminatedPlayerIds ?? []).includes(id) && (state.players[id]?.avatarZone.length ?? 0) > 0
    );
    if (!hasOppWithAvatar) return false;
  }

  if (/POWER\s*ตั้งแต่\s*8\s*ขึ้นไป.*กำลังต่อสู้อยู่/.test(effect)) {
    const battle = state.battleContext;
    if (!battle) return false;
    const { attacker, defender } = getBattleAvatars(state);
    const attackerOk = attacker?.controllerId === playerId && battlePower(battle.snapshotPower, attacker) >= 8;
    const defenderOk = defender?.controllerId === playerId && calculateNetPower(defender) >= 8;
    if (!attackerOk && !defenderOk) return false;
  }

  if (/เลือก\s*Modification\s*Magic\s*จากในนรกฝ่ายเรา/.test(effect)) {
    const battle = state.battleContext;
    if (!battle || battle.targetType !== 'AVATAR' || !battle.targetInstanceId) return false;
    const { attacker, defender } = getBattleAvatars(state);
    if (attacker?.controllerId !== playerId && defender?.controllerId !== playerId) return false;
    if (!player.hell.some(item => item.card.type === 'Magic' && item.card.subtype === 'Modification')) return false;
  }

  const requiredAvatar = effect.match(/(?:หาก|ถ้า)บน Avatar Zone ฝ่ายเรามี\s*["“]([^"”]+)["”]/)?.[1];
  if (requiredAvatar && !player.avatarZone.some(avatar => avatar.card.name.includes(requiredAvatar))) {
    return false;
  }

  const requiredSacrifice = effect.match(/ส่ง Avatar\s*["“]([^"”]+)["”].*?จาก Avatar Zone ฝ่ายเรา ลงนรก/);
  if (requiredSacrifice && !player.avatarZone.some(avatar => avatar.card.name.includes(requiredSacrifice[1]))) {
    return false;
  }

  const requiredDestroyOwn = effect.match(/ทำลาย\s*["“]([^"”]+)["”]\s*บน\s*Avatar Zone\s*(?:ฝ่าย)?เรา\s*1\s*ใบ/);
  if (requiredDestroyOwn) {
    const hasOwn = player.avatarZone.some(avatar => (avatar.nameOverride ?? avatar.card.name).includes(requiredDestroyOwn[1]));
    if (!hasOwn) return false;
    if (/เลือก\s*Avatar\s*บน\s*Avatar Zone\s*ฝ่ายตรงข้าม/.test(effect)) {
      const hasOpp = state.playerOrder.some(pid => pid !== playerId && (state.players[pid]?.avatarZone.length ?? 0) > 0);
      if (!hasOpp) return false;
    }
  }

  if (effect.includes('ที่มีชื่อแตกต่างกับ Avatar ที่ส่งไป')) {
    const rickyOnField = player.avatarZone.filter(avatar => avatar.card.name.includes('ริกกี้'));
    const rickyInDeck = player.deck.some(
      avatar => avatar.card.type === 'Avatar' && avatar.card.name.includes('ริกกี้') &&
        rickyOnField.every(fieldAvatar => fieldAvatar.card.name !== avatar.card.name)
    );
    if (rickyOnField.length === 0 || !rickyInDeck) return false;
  }

  if (/เปลี่ยนการควบคุม\s*Avatar\s*ที่อยู่ในสภาพนอน\s*จากบนสนามอีกฝ่ายมาบนสนามฝ่ายเรา/.test(effect)) {
    if (getRemainingAvatarSlots(player) <= 0) return false;
    if (findStealableRestedOpponentAvatars(state, playerId).length === 0) return false;
  }

  if (/เปลี่ยนเป้าหมายการโจมตีมาที่\s*["“]ฮิมไลน์["”]/.test(effect)) {
    if (findBt12065Candidates(state, playerId).length === 0) return false;
  }

  if (getReactionTargetRequirement(card).requiresBt10063CostAvatar) {
    if (findBt10063CostCandidates(state, playerId).length === 0) return false;
    if (findBt10063TargetCandidates(state, playerId).length === 0) return false;
  }

  // BT07-061 ("ขอจบรายการแต่เพียงเท่านี้"): requires "ยานรายการ เถียงทันหน่วง" on controller's Construct Zone
  // and a threatened "พี่หน่วง" Avatar on field.
  if (/นำ\s*["“]ยานรายการ เถียงทันหน่วง["”]\s*จาก\s*Construct\s*Zone\s*ฝ่ายเรา\s*ลงนรก/.test(effect)) {
    const hasStudioConstruct = player.constructZone.some(c =>
      cardMatchesName(c, 'ยานรายการ เถียงทันหน่วง', false)
    );
    if (!hasStudioConstruct) return false;
    const triggerTargetId = state.reactionWindow?.trigger.targetInstanceId;
    if (triggerTargetId) {
      const threatenedAvatar = state.playerOrder
        .flatMap(pid => state.players[pid]?.avatarZone ?? [])
        .find(av => av.instanceId === triggerTargetId);
      if (!threatenedAvatar || !cardMatchesName(threatenedAvatar, 'พี่หน่วง', false)) {
        return false;
      }
    }
  }

  // CC01-046 ("ขอให้ทั้งตัวมีแต่---"): requires active Avatar-vs-Avatar combat with a battling Avatar on field.
  if (/เลือก\s*Avatar\s*ที่กำลังต่อสู้\s*1\s*ใบ/.test(effect)) {
    if (!state.battleContext || state.battleContext.targetType !== 'AVATAR' || !state.battleContext.targetInstanceId) {
      return false;
    }
    const { attacker, defender } = getBattleAvatars(state);
    if (!attacker && !defender) return false;
  }

  // SD02-016 ("ระเบิดVery Fat Man"): requires 3 distinct Avatars ("กุ่ย", "ฮอล", "นาย") across hand and/or Avatar Zone.
  if (isSd02016VeryFatManCard(card)) {
    if (!findSd02016CostTriple(state, playerId)) return false;
  }

  return true;
}

export function isReactionEffectExecutable(card: Card): boolean {
  const textParsed = parseCardText(card);
  if (textParsed.status === 'PARSED_READY' && hasCompleteCardTextExecution(textParsed)) {
    return true;
  }
  const effect = card.mainEffect ?? '';
  const parsed = parseCardAbility(card);
  if (getUnsupportedEffectReason(card)) return false;
  const cancelsMagic = /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card/.test(effect) || /ยกเลิกผลของการ์ดใบนั้น/.test(effect) || !!magicCancellationType(effect);
  const cancelsAbility = !cancelsMagic && /ยกเลิก.*(?:ความสามารถ|Ability)/i.test(effect);
  const hasSupportedEffect = cancelsMagic || cancelsAbility || parsed.drawCount > 0 || parsed.powerMod !== 0 ||
    parsed.resetsPower || parsed.destroysTarget || parsed.destroysAllOpponentAvatars ||
    parsed.bouncesTarget || parsed.summonsFromHell || parsed.recoversFromHell > 0 || parsed.destroysMagicOrLandCard;
  if (!hasSupportedEffect) return false;
  if (/ยกเลิก(?!การใช้\s*(?:Magic Card|(?:Normal|Modification|React|Land)\s*Magic)|ความสามารถ\s*Magic Card|.*(?:ความสามารถ|Ability)|ผลของการ์ดใบนั้น)|ป้องกัน|สอดแนม|ค้นหา|สุ่ม|เปลี่ยนสภาพ|สับ Deck|เตะไข่/.test(effect)) return false;
  if (/ทิ้ง\s*Avatar|เซ่นไหว้|นอน Avatar/.test(effect)) return false;
  if (/(?:หาก|ถ้า)/.test(effect) && !/(?:หาก|ถ้า)บน Avatar Zone ฝ่ายเรามี\s*[\"“][^\"”]+[\"”]/.test(effect)) return false;
  return true;
}

const CANONICAL_REACT_PRINT_IDS = new Set(['SD05-020', 'CC02-061', 'APFD-002', 'SD06-014', 'PRMO-157', 'BT11-060']);

export function isCanonicalReactMagic(card: Card): boolean {
  return card.type === 'Magic' && (
    card.subtype === 'React' ||
    card.name === 'ชายจากอนาคต' ||
    card.name === 'ไปเลยมอนตี้' ||
    CANONICAL_REACT_PRINT_IDS.has(card.printId)
  );
}

type CanonicalCardRecord = Pick<Card, 'name' | 'type' | 'cost' | 'gem' | 'gemColor'> & { gemColors?: string[] };
let canonicalCardByKey: Map<string, CanonicalCardRecord> | null = null;
let canonicalCardById: Map<string, CanonicalCardRecord> | null = null;

function getCanonicalCardRecord(card: Card): CanonicalCardRecord | undefined {
  if (!canonicalCardByKey || !canonicalCardById) {
    canonicalCardByKey = new Map();
    canonicalCardById = new Map();
    for (const raw of canonicalCatalogData as Array<Partial<Card>>) {
      if (!raw.printId || !raw.name || !raw.type || raw.type === 'Life') continue;
      const entry: CanonicalCardRecord = {
        name: raw.name,
        type: raw.type,
        cost: raw.cost ?? 0,
        gem: raw.gem ?? 0,
        gemColor: raw.gemColor ?? null,
        ...(raw.gemColors?.length ? { gemColors: raw.gemColors } : {})
      };
      canonicalCardByKey.set(`${raw.printId}|${raw.rarity ?? ''}`, entry);
      if (!canonicalCardById.has(raw.printId)) {
        canonicalCardById.set(raw.printId, entry);
      }
    }
  }
  const exact = canonicalCardByKey.get(`${card.printId}|${card.rarity ?? ''}`) ?? canonicalCardById.get(card.printId);
  return exact && exact.name === card.name && exact.type === card.type ? exact : undefined;
}

export function normalizeCanonicalCard(card: Card): Card {
  let next = card;
  if (isCanonicalReactMagic(next) && next.subtype !== 'React') {
    next = { ...next, subtype: 'React' };
  }
  if (next.type === 'Magic' || next.type === 'Avatar' || next.type === 'Construct') {
    const canonical = getCanonicalCardRecord(next);
    const sameGemColors =
      (next.gemColors?.join(',') ?? '') === (canonical?.gemColors?.join(',') ?? '');
    if (
      canonical &&
      (next.gem !== canonical.gem ||
        (next.type === 'Magic' && next.cost !== canonical.cost) ||
        (next.gemColor ?? null) !== (canonical.gemColor ?? null) ||
        !sameGemColors)
    ) {
      next = {
        ...next,
        ...(next.type === 'Magic' ? { cost: canonical.cost } : {}),
        gem: canonical.gem,
        gemColor: canonical.gemColor,
        ...(canonical.gemColors?.length ? { gemColors: canonical.gemColors } : { gemColors: undefined })
      };
    }
  }
  return next;
}

export function effectiveMagicSubtype(card: Card): NonNullable<Card['subtype']> {
  const overrideMatch = (card.mainEffect ?? '').match(/โดยถือว่าเป็นการใช้\s*(?:(Normal|Modification|React|Land)\s*Magic|\{react\})/i);
  const override = overrideMatch?.[1] as NonNullable<Card['subtype']> | undefined ?? (overrideMatch ? 'React' as const : undefined);
  const implicitReact = REACT_MAGIC_TIMING_TEXT.test(card.mainEffect ?? '') ? 'React' : undefined;
  const canonicalReact = isCanonicalReactMagic(card) ? 'React' as const : undefined;
  return (override ?? implicitReact ?? canonicalReact ?? card.subtype ?? 'Normal') as NonNullable<Card['subtype']>;
}

export function magicCancellationType(text: string): NonNullable<Card['subtype']> | undefined {
  const type = text.match(/ยกเลิกการใช้\s*(Normal|Modification|React|Land)\s*Magic/i)?.[1];
  return type as NonNullable<Card['subtype']> | undefined;
}

export function canCancelMagicCard(cancellationText: string, targetCard: Card): boolean {
  const type = magicCancellationType(cancellationText);
  if (targetCard.type !== 'Magic') return false;
  // "อย่าให้มีครั้งที่ 2" (BT05-058 / KD02-017 / PRMO-100 / SL02-007 / RM01-045):
  // cancels the effect of the opponent's React Magic itself.
  if (/ยกเลิกผลของการ์ดใบนั้น/.test(cancellationText)) {
    if (/ใช้\s*(?:การ์ด\s*)?\{react\}/.test(cancellationText)) {
      return effectiveMagicSubtype(targetCard) === 'React';
    }
    return true;
  }
  return type ? effectiveMagicSubtype(targetCard) === type : /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card/i.test(cancellationText);
}

export function isNormalMagicTreatedAsReact(card: Card): boolean {
  return card.type === 'Magic' && !isCanonicalReactMagic(card) && effectiveMagicSubtype(card) === 'React';
}

export function canUseNormalMagicAsReactOnOwnBattle(state: GameState, playerId: string, card: Card): boolean {
  return isNormalMagicTreatedAsReact(card) &&
    state.playerOrder[state.currentTurnPlayerIndex] === playerId &&
    state.currentPhase === 'BATTLE' &&
    OWN_BATTLE_TEXT.test(card.mainEffect ?? '') &&
    hasRequiredBoardCondition(card, state, playerId) &&
    (state.players[playerId]?.reactMagicBudget?.ownTurnRemaining ?? 0) > 0;
}

function getWindowPriorityOrder(state: GameState, window: ReactionWindow): string[] {
  if (window.priorityOrder?.length === state.playerOrder.length) return window.priorityOrder;
  const ownerIndex = state.playerOrder.indexOf(window.turnOwnerId);
  return [...state.playerOrder.slice(ownerIndex + 1), ...state.playerOrder.slice(0, ownerIndex + 1)];
}

function rotatePriorityOrder(state: GameState, playerId: string): string[] {
  const index = state.playerOrder.indexOf(playerId);
  return [...state.playerOrder.slice(index + 1), ...state.playerOrder.slice(0, index + 1)];
}

export function isHoldPriorityEnabled(
  state: GameState,
  playerId: string,
  overrideHoldPriorityPlayerIds?: string[]
): boolean {
  const list = overrideHoldPriorityPlayerIds ?? state.holdPriorityPlayerIds;
  return Boolean(list?.includes(playerId));
}

export function getEligibleCombatKeywordHelpersForReaction(
  state: GameState,
  playerId: string,
  window: ReactionWindow
): Array<{ avatar: CardInstance; keyword: 'สามัคคี' | 'แทงหลัง' }> {
  if (window.trigger.type !== 'ATTACK_DECLARED') return [];
  if (window.trigger.actorId !== playerId) return [];
  if ((window.chain?.length ?? 0) > 0) return [];
  const player = state.players[playerId];
  if (!player) return [];
  const attackerInstanceId = state.battleContext?.attackerInstanceId ?? window.trigger.sourceInstanceId ?? window.trigger.targetInstanceId;
  if (!attackerInstanceId) return [];
  const unityBlocked = isUnityBlockedByConstruct(state, playerId);
  const helpers: Array<{ avatar: CardInstance; keyword: 'สามัคคี' | 'แทงหลัง' }> = [];
  for (const avatar of player.avatarZone) {
    if (avatar.card.type === 'Construct' || avatar.isRested || avatar.instanceId === attackerInstanceId) continue;
    if (!unityBlocked && avatarHasKeyword(avatar, 'สามัคคี', state.turnNumber)) {
      helpers.push({ avatar, keyword: 'สามัคคี' });
    } else if (avatarHasKeyword(avatar, 'แทงหลัง', state.turnNumber)) {
      helpers.push({ avatar, keyword: 'แทงหลัง' });
    }
  }
  return helpers;
}

export function hasEligibleCombatKeywordForReaction(
  state: GameState,
  playerId: string,
  window: ReactionWindow
): boolean {
  return getEligibleCombatKeywordHelpersForReaction(state, playerId, window).length > 0;
}

export function hasLegalReactionAction(
  state: GameState,
  playerId: string,
  window: ReactionWindow = state.reactionWindow!
): boolean {
  if (!window) return false;
  const player = state.players[playerId];
  if (!player) return false;
  const candidateWindow: ReactionWindow = { ...window, priorityPlayerId: playerId };
  const candidateState: GameState = { ...state, reactionWindow: candidateWindow };
  const hasHandReact = player.hand.some(({ card }) =>
    getReactionEligibility(candidateState, playerId, card).eligible
  );
  if (hasHandReact) return true;
  if (hasEligibleReactiveFieldOrHandAbility(state, playerId, candidateWindow)) return true;
  if (hasEligibleCombatKeywordForReaction(state, playerId, candidateWindow)) return true;
  return false;
}

function hasValidReactionTarget(
  card: Card,
  state: GameState,
  playerId: string,
  window: ReactionWindow
): boolean {
  const req = getReactionTargetRequirement(card);
  const player = state.players[playerId];
  if (!player) return false;
  if (req.requiresBt10063CostAvatar) {
    return findBt10063CostCandidates(state, playerId).length > 0 &&
      findBt10063TargetCandidates(state, playerId).length > 0;
  }
  if (req.requiresOpponentFieldCardTarget) {
    return findBt10063TargetCandidates(state, playerId).length > 0;
  }
  if (req.autoPickBt12065Himlein) {
    return findBt12065Candidates(state, playerId).length > 0;
  }
  if (req.autoPickSingleRestedOpponentAvatar) {
    return getRemainingAvatarSlots(player) > 0 &&
      findStealableRestedOpponentAvatars(state, playerId).length > 0;
  }
  if (req.autoPickOwnBattlePower8) {
    if (!state.battleContext) return false;
    const { attacker, defender } = getBattleAvatars(state);
    const attackerOk = attacker?.controllerId === playerId && battlePower(state.battleContext.snapshotPower, attacker) >= 8;
    const defenderOk = defender?.controllerId === playerId && calculateNetPower(defender) >= 8;
    return attackerOk || defenderOk;
  }
  if (req.autoPickOwnBattleAvatar) {
    if (!state.battleContext) return false;
    const { attacker, defender } = getBattleAvatars(state);
    return attacker?.controllerId === playerId || defender?.controllerId === playerId;
  }
  if (!req.requiresAvatarTarget) return true;

  const effectText = card.mainEffect ?? '';
  const hasExplicitTargetPrompt = /เลือก\s*(?:Avatar|การ์ด)/.test(effectText);
  const implicitTargetId = req.defaultSourceTarget
    ? (window.trigger.sourceInstanceId ?? window.trigger.targetInstanceId)
    : window.trigger.targetInstanceId;

  if (!hasExplicitTargetPrompt && implicitTargetId) {
    const ownerOfImplicit = state.playerOrder.find(pid =>
      state.players[pid]?.avatarZone.some(av => av.instanceId === implicitTargetId)
    );
    if (ownerOfImplicit) {
      if (req.targetScope === 'OWN_AVATAR' && ownerOfImplicit !== playerId) return false;
      if (req.targetScope === 'OPPONENT_AVATAR' && ownerOfImplicit === playerId) return false;
    }
    return true;
  }

  const mentionsOpponent = /ฝ่ายตรงข้าม|อีกฝ่าย/.test(effectText.split(/หาก|ถ้า/, 1)[0]);
  const mentionsOwn = /ฝ่ายเรา|ของเรา/.test(effectText.split(/หาก|ถ้า/, 1)[0]);
  const effectiveScope =
    req.targetScope === 'OPPONENT_AVATAR' && !mentionsOpponent && !mentionsOwn && /บนสนาม/.test(effectText)
      ? 'ANY_AVATAR'
      : req.targetScope;

  if (effectiveScope === 'OWN_AVATAR') {
    return player.avatarZone.length > 0;
  }
  if (effectiveScope === 'OPPONENT_AVATAR') {
    return state.playerOrder.some(pid => pid !== playerId && (state.players[pid]?.avatarZone.length ?? 0) > 0);
  }
  return state.playerOrder.some(pid => (state.players[pid]?.avatarZone.length ?? 0) > 0);
}

function hasRedactedHand(state: GameState, playerId: string): boolean {
  const player = state.players[playerId];
  return Boolean(player?.hand.some(card => card.card.printId === 'hidden-private-card'));
}

export function isReactionWindowStructurallyValid(state: GameState): boolean {
  const window = state.reactionWindow;
  if (!window || window.turnOwnerId !== state.playerOrder[state.currentTurnPlayerIndex]) return false;
  if (!window.priorityPlayerId || !state.playerOrder.includes(window.priorityPlayerId)) return false;
  if (window.passedPlayerIds.includes(window.priorityPlayerId)) return false;
  if (window.pendingReaction && window.pendingReaction.playerId !== window.priorityPlayerId) return false;
  if (window.revision !== undefined && (!Number.isInteger(window.revision) || window.revision < 0)) return false;
  const priorityOrder = getWindowPriorityOrder(state, window);
  if (priorityOrder.length !== state.playerOrder.length || new Set(priorityOrder).size !== state.playerOrder.length) return false;
  if (window.passedPlayerIds.length >= priorityOrder.length) return false;
  const expectedPassed = priorityOrder.slice(0, window.passedPlayerIds.length);
  const expectedPriority = priorityOrder[window.passedPlayerIds.length];
  return window.priorityPlayerId === expectedPriority &&
    window.passedPlayerIds.every((playerId, index) => playerId === expectedPassed[index]);
}

export function getReactionEligibility(
  state: GameState,
  playerId: string,
  card: Card,
  trigger: ReactionTrigger | undefined = state.reactionWindow?.trigger
): ReactionEligibility {
  if (!trigger || !state.reactionWindow) {
    return { eligible: false, reason: 'No valid Reaction Window is open.', treatedAsReact: false };
  }

  const window = state.reactionWindow;
  if (window.priorityPlayerId !== playerId) {
    return { eligible: false, reason: 'Priority belongs to another player.', treatedAsReact: false };
  }
  const player = state.players[playerId];
  if (state.battleContext?.blockOpponentReactMagic) {
    const { attacker } = getBattleAvatars(state);
    if (attacker && attacker.controllerId !== playerId) {
      return { eligible: false, reason: 'อีกฝ่ายไม่สามารถใช้งาน React Magic ได้จนจบการต่อสู้นี้', treatedAsReact: false };
    }
  }
  if (isHospitalRestrictedThisTurn(state, playerId, card.name)) {
    return { eligible: false, reason: `"${card.name}" ขึ้นมือจาก "โรงบาล" — ไม่สามารถใช้งานได้ในเทิร์นนี้`, treatedAsReact: false };
  }
  if (player?.reactMagicLockedTurn === state.turnNumber) {
    return { eligible: false, reason: 'ในเทิร์นนี้เราไม่สามารถใช้ React Magic ได้ (ผลจาก "คนรวย")', treatedAsReact: false };
  }
  // "อย่าให้มีครั้งที่ 2" (BT05-058 / KD02-017): usable even when React Magic was already used
  // this turn; its own shared once-per-turn limit is tracked through triggerUsage instead.
  const reactQuotaExempt = isRepeatReactExemptCard(card);
  if (reactQuotaExempt) {
    const usageKey = `${state.turnNumber}:${playerId}:react-exempt:อย่าให้มีครั้งที่ 2`;
    if (state.triggerUsage?.includes(usageKey)) {
      return { eligible: false, reason: 'This card has already been used this turn.', treatedAsReact: false };
    }
  }
  if (
    window.pendingReaction ||
    !player ||
    (!reactQuotaExempt && !canUseMagicTypeThisTurn(player, 'React'))
  ) {
    return { eligible: false, reason: 'React Magic is unavailable at this time.', treatedAsReact: false };
  }

  const isPrintedReact = isCanonicalReactMagic(card);
  const treatedAsReact = isNormalMagicTreatedAsReact(card);
  if (!isPrintedReact && !treatedAsReact) {
    return { eligible: false, reason: 'This card is not a React Magic.', treatedAsReact: false };
  }
  if (!isReactionEffectExecutable(card)) {
    return { eligible: false, reason: 'This card effect is not implemented; the engine blocks unsupported effects rather than resolving them incorrectly.', treatedAsReact };
  }

  // Rule Book 3.2 pp.18–19: if this player already passed on the window's root
  // timing (e.g. Combat Step) and the other player then played a React Magic or
  // ability, this player STILL gets priority to chain a response targeting that
  // card (e.g. ชายจากอนาคต), while being locked out of retroactively playing a
  // root/combat-timing React they already passed on.
  const passedRootTiming = !!window.rootTimingPassedPlayerIds?.includes(playerId);
  const isChainedResponseWindow = (window.chain?.length ?? 0) > 0 &&
    (trigger.type === 'MAGIC_PLAYED' || trigger.type === 'ABILITY_USED');
  if (passedRootTiming && isChainedResponseWindow && !isExplicitChainResponseCard(card, trigger.type)) {
    return {
      eligible: false,
      reason: 'ได้ผ่านสิทธิ์ตอบโต้ในจังหวะหลักไปแล้ว สามารถตอบโต้เฉพาะการ์ดหรือความสามารถที่เพิ่งสั่งใช้เท่านั้น (Rulebook pp. 18–19)',
      treatedAsReact
    };
  }

  const handInstance = player.hand.find(item => item.card === card) ??
    player.hand.find(item => item.card.printId === card.printId && item.card.name === card.name);
  const effectiveCost = handInstance ? getEffectiveCost(state, playerId, handInstance) : (card.cost ?? 0);
  if (effectiveCost > 0) {
    const probeInstance: CardInstance = handInstance ?? {
      instanceId: '__react_cost_probe__',
      card,
      ownerId: playerId,
      controllerId: playerId,
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: []
    };
    const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
    if (!canPayCost(player.hand, probeInstance, effectiveCost, { colorlessGemInstanceIds })) {
      return { eligible: false, reason: 'GEM บนมือไม่เพียงพอสำหรับจ่ายค่าร่ายของการ์ดนี้', treatedAsReact };
    }
  }

  if (treatedAsReact) {
    const effect = card.mainEffect ?? '';
    const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
    const hasOpponentTiming = OPPONENT_TURN_TEXT.test(effect) && activePlayerId !== playerId;
    const hasOwnBattleTiming = OWN_BATTLE_TEXT.test(effect) && activePlayerId === playerId && state.currentPhase === 'BATTLE';
    if (!hasOpponentTiming && !hasOwnBattleTiming) {
      return { eligible: false, reason: 'The card text does not allow this timing.', treatedAsReact: true };
    }
    if (!hasRequiredBoardCondition(card, state, playerId)) {
      return { eligible: false, reason: 'A card-specific condition is not satisfied.', treatedAsReact: true };
    }
    if (!hasValidReactionTarget(card, state, playerId, window)) {
      return { eligible: false, reason: 'ไม่มีเป้าหมายที่ถูกต้องบนสนามสำหรับการ์ดตอบโต้ใบนี้', treatedAsReact: true };
    }
    return { eligible: true, treatedAsReact: true };
  }

  if (!triggerMatchesCardText(card, trigger, playerId, state)) {
    return { eligible: false, reason: 'This card text does not match the pending action.', treatedAsReact: false };
  }

  if (!hasRequiredBoardCondition(card, state, playerId)) {
    return { eligible: false, reason: 'A card-specific condition is not satisfied.', treatedAsReact: false };
  }

  if (!hasValidReactionTarget(card, state, playerId, window)) {
    return { eligible: false, reason: 'ไม่มีเป้าหมายที่ถูกต้องบนสนามสำหรับการ์ดตอบโต้ใบนี้', treatedAsReact: false };
  }

  return { eligible: true, treatedAsReact: false };
}

function nextEligiblePriority(state: GameState, window: ReactionWindow): string | null {
  const order = state.playerOrder;
  const currentIndex = order.indexOf(window.priorityPlayerId);
  for (let offset = 1; offset <= order.length; offset += 1) {
    const candidateId = order[(currentIndex + offset) % order.length];
    if (candidateId && !window.passedPlayerIds.includes(candidateId)) return candidateId;
  }
  return null;
}

function hasEligibleReactiveFieldOrHandAbility(
  state: GameState,
  playerId: string,
  window: ReactionWindow
): boolean {
  const player = state.players[playerId];
  if (!player) return false;
  const trigger = window.trigger;

  // 1) Activated destruction-prevention shields on field (Rule Book 3.2 p.24)
  if (trigger.type === 'AVATAR_WOULD_BE_DESTROYED') {
    const hasActivatedShield = player.avatarZone.some(avatar =>
      (!trigger.targetInstanceId || avatar.instanceId === trigger.targetInstanceId) &&
      avatar.preventionShields?.some(shield =>
        shield.kind === 'DESTRUCTION' && shield.mode === 'ACTIVATED' && shield.usesRemaining !== 0
      )
    );
    if (hasActivatedShield) return true;
  }

  // 1b) Awake โล่มนุษย์ (Bodyguard) on defending player's Avatar Zone during attack declaration / targeting.
  // In Ad-Mua, once a target player is confirmed (AVATAR_TARGETED), only that defending seat's Bodyguard applies.
  const defendingPlayerId = state.battleContext?.targetPlayerId;
  const isPotentialDefender = trigger.actorId !== playerId && (!defendingPlayerId || defendingPlayerId === playerId);
  if ((trigger.type === 'ATTACK_DECLARED' || trigger.type === 'AVATAR_TARGETED') && isPotentialDefender) {
    const hasAwakeBodyguard = player.avatarZone.some(avatar =>
      !avatar.isRested &&
      (avatar.abilitiesBlankedUntilTurnNumber === undefined || avatar.abilitiesBlankedUntilTurnNumber < state.turnNumber) &&
      ((avatar.card.mainEffect ?? '').includes('โล่มนุษย์') ||
        (avatar.keywordGrants ?? []).some(grant => grant.keyword === 'โล่มนุษย์'))
    );
    if (hasAwakeBodyguard) return true;
  }

  // 1c) Attached attack-time activated abilities (e.g. CC03-049 แคนเซอร์บลาสเตอร์: discard 2 to wake attacking host)
  if (
    (trigger.type === 'ATTACK_DECLARED' || trigger.type === 'AVATAR_TARGETED' || trigger.type === 'LIFE_ATTACK') &&
    trigger.actorId === playerId &&
    state.currentPhase === 'BATTLE' &&
    state.battleContext?.attackerInstanceId &&
    player.hand.length >= 2
  ) {
    const attacker = player.avatarZone.find(av => av.instanceId === state.battleContext?.attackerInstanceId);
    if (
      attacker &&
      (attacker.abilitiesBlankedUntilTurnNumber === undefined || attacker.abilitiesBlankedUntilTurnNumber < state.turnNumber)
    ) {
      const hasReadyCancerBlaster = attacker.attachedInstances.some(att => {
        const parsed = parseCardText(att.card);
        if (parsed.status !== 'PARSED_READY') return false;
        const activatedClauses = att.registeredActivatedAbilities?.length
          ? att.registeredActivatedAbilities
          : parsed.clauses.filter(c => c.timing.mode === 'ACTIVATED');
        return activatedClauses.some((clause, abilityIndex) => {
          if (!clause.effects.some(effect => effect.kind === 'cc03_049_attack_discard2_wake')) return false;
          const usageKey = `${state.turnNumber}:${playerId}:${att.instanceId}:card-text:${abilityIndex}`;
          return !state.triggerUsage?.includes(usageKey);
        });
      });
      if (hasReadyCancerBlaster) return true;
    }
  }

  // 2) Hand-activated LIFE_ATTACK responses (e.g. BT11-024 เพนกวิ้น ฮัท while Critical, once per game per player)
  // Scoped strictly to the defending player whose LIFE Card Zone is actually being attacked.
  const isCriticalPlayer = isPlayerInCriticalState(player);
  if (
    trigger.type === 'LIFE_ATTACK' &&
    isPotentialDefender &&
    isCriticalPlayer &&
    (!state.battleContext || state.battleContext.targetType === 'LIFE') &&
    !hasUsedOncePerGame(state, playerId, 'BT11-024')
  ) {
    const hasLifeHandAbility = player.hand.some(card => {
      if (card.card.type !== 'Avatar') return false;
      const parsed = parseCardText(card.card);
      return parsed.status === 'PARSED_READY' && parsed.clauses.some(clause =>
        clause.timing.mode === 'ACTIVATED' &&
        clause.effects.some(effect => effect.kind === 'bt11_024_penguin_hut_end_turn')
      );
    });
    if (hasLifeHandAbility) return true;
  }

  // 2b) BT09-032 วินดิโก้: hand summon when opponent summons their 3rd+ Avatar this turn.
  if (
    trigger.type === 'AVATAR_SUMMONED' &&
    trigger.actorId !== playerId &&
    (state.players[trigger.actorId]?.summonedAvatarNamesThisTurn?.length ?? 0) >= 3 &&
    getRemainingAvatarSlots(player) > 0
  ) {
    const hasWendigo = player.hand.some(card => {
      if (card.card.type !== 'Avatar') return false;
      if (isHospitalRestrictedThisTurn(state, playerId, card.card.name)) return false;
      if (validateAvatarSummonRules(state, playerId, card, { fromZone: 'hand', viaSourceCardId: card.instanceId }) !== null) return false;
      const parsed = parseCardText(card.card);
      return parsed.status === 'PARSED_READY' && parsed.clauses.some(clause =>
        clause.timing.mode === 'ACTIVATED' &&
        clause.effects.some(effect => effect.kind === 'bt09_032_wendigo_hand_summon')
      );
    });
    if (hasWendigo) return true;
  }

  // 2c) RM01-021 จ่ามะนาวแขนเหล็ก: hand summon when own "จ่ามะนาว" (Cost <= 3) is destroyed in battle or by effect.
  if (hasEligibleDestroyedManaoForTrigger(trigger, playerId) && getRemainingAvatarSlots(player) > 0) {
    const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, playerId, player.hand);
    const hasManaoHandSummon = player.hand.some(card => {
      if (card.card.type !== 'Avatar') return false;
      if (isHospitalRestrictedThisTurn(state, playerId, card.card.name)) return false;
      if (validateAvatarSummonRules(state, playerId, card, { fromZone: 'hand', viaSourceCardId: card.instanceId }) !== null) return false;
      const parsed = parseCardText(card.card);
      const isManaoCard = parsed.status === 'PARSED_READY' && parsed.clauses.some(clause =>
        clause.timing.mode === 'ACTIVATED' &&
        clause.effects.some(effect => effect.kind === 'rm01_021_manao_hand_summon')
      );
      if (!isManaoCard) return false;
      if (player.isCritical) return true;
      const effectiveCost = getEffectiveCost(state, playerId, card);
      return canPayCost(player.hand, card, effectiveCost, { colorlessGemInstanceIds });
    });
    if (hasManaoHandSummon) return true;
  }

  // 2d) CC03-004 โพสโดรมไมเกรน: hand summon on opponent's turn when another "ไมเกรน" Avatar on our Avatar Zone is sent to Hell.
  if (hasEligibleDestroyedMigraineForPostdrome(state, trigger, playerId) && getRemainingAvatarSlots(player) > 0) {
    const hasPostdromeHandSummon = player.hand.some(card => {
      if (card.card.type !== 'Avatar') return false;
      if (isHospitalRestrictedThisTurn(state, playerId, card.card.name)) return false;
      if (!hasEligibleDestroyedMigraineForPostdrome(state, trigger, playerId, card.nameOverride ?? card.card.name)) return false;
      if (validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) !== null) return false;
      if (validateAvatarSummonRules(state, playerId, card, { fromZone: 'hand', viaSourceCardId: card.instanceId }) !== null) return false;
      const parsed = parseCardText(card.card);
      return parsed.status === 'PARSED_READY' && parsed.clauses.some(clause =>
        clause.timing.mode === 'ACTIVATED' &&
        clause.effects.some(effect => effect.kind === 'cc03_004_hand_summon_attach_mod')
      );
    });
    if (hasPostdromeHandSummon) return true;
  }

  // 2e) BT09-001 พระอิศวร วีลแชร์: hand summon when an Avatar "พระอิศวร" on Avatar Zone is destroyed and sent to our Hell.
  if (hasEligibleDestroyedShivaForWheelchair(state, trigger, playerId) && getRemainingAvatarSlots(player) > 0) {
    const hasShivaWheelchair = player.hand.some(card => {
      if (card.card.type !== 'Avatar') return false;
      if (isHospitalRestrictedThisTurn(state, playerId, card.card.name)) return false;
      if (validateAvatarZone({ avatarZone: [...player.avatarZone, card] }) !== null) return false;
      if (validateAvatarSummonRules(state, playerId, card, { fromZone: 'hand', viaSourceCardId: card.instanceId }) !== null) return false;
      const parsed = parseCardText(card.card);
      return parsed.status === 'PARSED_READY' && parsed.clauses.some(clause =>
        clause.timing.mode === 'ACTIVATED' &&
        clause.effects.some(effect => effect.kind === 'bt09_001_shiva_wheelchair_summon')
      );
    });
    if (hasShivaWheelchair) return true;
  }

  // 3) Any-turn field ability negation (e.g. BT11-003 เซอร์นัท ผู้นำแห่งอัศวินตลิ่งชัน)
  if (
    (trigger.type === 'MAGIC_PLAYED' || trigger.type === 'ABILITY_USED') &&
    trigger.actorId !== playerId
  ) {
    const onlyKnightsOnBoard = player.avatarZone.every(avatar => {
      const name = avatar.nameOverride ?? avatar.card.name;
      return name.includes('อัศวินตลิ่งชัน') || name.includes('เซอร์นัท') || name.includes('ไอ้นัท');
    });
    if (onlyKnightsOnBoard) {
      const hasQuickNegate = player.avatarZone.some(avatar => {
        if (avatar.abilitiesBlankedUntilTurnNumber !== undefined && avatar.abilitiesBlankedUntilTurnNumber >= state.turnNumber) {
          return false;
        }
        if (avatar.attachedInstances.length < 2) return false;
        const parsed = parseCardText(avatar.card);
        const clauseIndex = parsed.clauses.findIndex(clause =>
          clause.timing.mode === 'ACTIVATED' &&
          clause.effects.some(effect => effect.kind === 'bt11_003_negate_opponent_ability')
        );
        if (clauseIndex === -1) return false;
        const usageKey = `${state.turnNumber}:${playerId}:${avatar.instanceId}:text-activate:${clauseIndex}`;
        return !(state.triggerUsage ?? []).includes(usageKey);
      });
      if (hasQuickNegate) return true;
    }
    // 3b) BT02-006 คนรวย: any-turn OPT ability negation by giving 1 hand card to opponent.
    if (player.hand.length >= 1) {
      const hasRichManNegate = player.avatarZone.some(avatar => {
        if (avatar.abilitiesBlankedUntilTurnNumber !== undefined && avatar.abilitiesBlankedUntilTurnNumber >= state.turnNumber) {
          return false;
        }
        const parsed = parseCardText(avatar.card);
        const activatedClauses = parsed.clauses.filter(clause => clause.timing.mode === 'ACTIVATED');
        const actIndex = activatedClauses.findIndex(clause =>
          clause.effects.some(effect => effect.kind === 'bt02_006_rich_man_negate')
        );
        if (actIndex === -1) return false;
        const clauseIndex = parsed.clauses.findIndex(clause =>
          clause.timing.mode === 'ACTIVATED' &&
          clause.effects.some(effect => effect.kind === 'bt02_006_rich_man_negate')
        );
        const cardTextKey = `${state.turnNumber}:${playerId}:${avatar.instanceId}:card-text:${actIndex}`;
        const legacyKey = `${state.turnNumber}:${playerId}:${avatar.instanceId}:text-activate:${clauseIndex}`;
        return !(state.triggerUsage ?? []).includes(cardTextKey) && !(state.triggerUsage ?? []).includes(legacyKey);
      });
      if (hasRichManNegate) return true;
    }
  }

  // 3c) BT10-001 พระพิฆเนศ: any-turn OPT negate opponent's Avatar or Magic ability by sacrificing 1 OTHER {เทพ} Avatar.
  if (hasOpponentAvatarOrMagicActionForGanesha(state, playerId, window)) {
    const hasGaneshaNegate = player.avatarZone.some(avatar => {
      if (avatar.abilitiesBlankedUntilTurnNumber !== undefined && avatar.abilitiesBlankedUntilTurnNumber >= state.turnNumber) {
        return false;
      }
      const parsed = parseCardText(avatar.card);
      const activatedClauses = parsed.clauses.filter(clause => clause.timing.mode === 'ACTIVATED');
      const actIndex = activatedClauses.findIndex(clause =>
        clause.effects.some(effect => effect.kind === 'bt10_001_ganesha_negate')
      );
      if (actIndex === -1) return false;
      const clauseIndex = parsed.clauses.findIndex(clause =>
        clause.timing.mode === 'ACTIVATED' &&
        clause.effects.some(effect => effect.kind === 'bt10_001_ganesha_negate')
      );
      const cardTextKey = `${state.turnNumber}:${playerId}:${avatar.instanceId}:card-text:${actIndex}`;
      const legacyKey = `${state.turnNumber}:${playerId}:${avatar.instanceId}:text-activate:${clauseIndex}`;
      if ((state.triggerUsage ?? []).includes(cardTextKey) || (state.triggerUsage ?? []).includes(legacyKey)) {
        return false;
      }
      return player.avatarZone.some(other =>
        other.instanceId !== avatar.instanceId &&
        other.card.type === 'Avatar' &&
        (calculateEffectiveSymbol(other) ?? other.card.symbol ?? '').includes('เทพ')
      );
    });
    if (hasGaneshaNegate) return true;
  }

  return false;
}

export function openReactionWindow(
  state: GameState,
  trigger: ReactionTrigger,
  pendingAction?: ReactionWindow['pendingAction'],
  options?: { forceOpen?: boolean; holdPriorityPlayerIds?: string[] }
): GameState {
  // Rule Book 3.2 p.18 defines Duel priority (Opponent FIRST, then Turn Player);
  // the AD_MUA house rules extend the same window clockwise across every surviving player.
  if (state.reactionWindow || state.pendingDeckChoice || state.pendingHellChoice || state.pendingModalChoice || state.pendingDeckSearchVerification || state.pendingEndPhaseDiscardPlayerId || !state.playerOrder.includes(trigger.actorId)) return state;
  const turnOwnerId = state.playerOrder[state.currentTurnPlayerIndex];
  if (!turnOwnerId) return state;
  // AVATAR_WOULD_BE_DESTROYED may be triggered by an opponent's React Magic (e.g. อุบัติเหตุ!!!).
  // AVATAR_SUMMONED may also be triggered by an opponent's React Magic / off-turn summon (e.g. ชายจากอนาคต).
  if (
    trigger.type !== 'AVATAR_WOULD_BE_DESTROYED' &&
    trigger.type !== 'AVATAR_DESTROYED' &&
    trigger.type !== 'AVATAR_SUMMONED' &&
    trigger.type !== 'AVATAR_DESTROYED_IN_BATTLE' &&
    turnOwnerId !== trigger.actorId
  ) return state;

  const actorIndex = state.playerOrder.indexOf(trigger.actorId);
  const opponentPriorityOrder = [
    ...state.playerOrder.slice(actorIndex + 1),
    ...state.playerOrder.slice(0, actorIndex)
  ];
  const priorityPlayerId = opponentPriorityOrder[0];
  if (!priorityPlayerId) return state;

  const nextSequence = (state.reactionSequence ?? 0) + 1;
  const fullPriorityOrder = [...opponentPriorityOrder, trigger.actorId];
  const provisional: ReactionWindow = {
    id: `${state.id}:${nextSequence}:${trigger.type}`,
    trigger,
    rootTrigger: trigger,
    rootTimingPassedPlayerIds: [],
    turnOwnerId,
    priorityPlayerId,
    passedPlayerIds: [],
    priorityOrder: fullPriorityOrder,
    chain: [],
    revision: 0,
    pendingAction
  };

  if (options?.forceOpen) {
    return { ...state, reactionSequence: nextSequence, reactionWindow: provisional };
  }

  // Smart Auto-Pass: skip leading players in priorityOrder who have 0 legal non-pass
  // actions and do NOT have Hold Priority / Bluff Mode enabled. If all players
  // auto-pass, skip the Reaction Window completely without flashing an empty prompt.
  const autoPassedIds: string[] = [];
  let firstPausingPlayerId: string | null = null;
  for (const candidateId of fullPriorityOrder) {
    const candidateWindow: ReactionWindow = {
      ...provisional,
      priorityPlayerId: candidateId,
      passedPlayerIds: autoPassedIds,
      rootTimingPassedPlayerIds: autoPassedIds
    };
    const shouldPause =
      hasRedactedHand(state, candidateId) ||
      isHoldPriorityEnabled(state, candidateId, options?.holdPriorityPlayerIds) ||
      hasLegalReactionAction(state, candidateId, candidateWindow);
    if (shouldPause) {
      firstPausingPlayerId = candidateId;
      break;
    }
    autoPassedIds.push(candidateId);
  }

  if (!firstPausingPlayerId) {
    return state;
  }

  return {
    ...state,
    reactionSequence: nextSequence,
    reactionWindow: {
      ...provisional,
      priorityPlayerId: firstPausingPlayerId,
      passedPlayerIds: autoPassedIds,
      rootTimingPassedPlayerIds: autoPassedIds
    }
  };
}

/**
 * Detects Avatars that newly entered any surviving player's `avatarZone`
 * between `prevState` and `nextState` (via Hell/Deck/Hand/Token/React/Ability
 * summons) and opens an `AVATAR_SUMMONED` Reaction Window if any player holds
 * an eligible response (e.g. SD01-017 อุบัติเหตุ!!!).
 */
export function openAvatarSummonedWindowForNewAvatars(
  prevState: GameState,
  nextState: GameState
): GameState {
  if (
    nextState.reactionWindow ||
    nextState.pendingDeckChoice ||
    nextState.pendingHellChoice ||
    nextState.pendingModalChoice ||
    nextState.pendingDeckSearchVerification ||
    nextState.pendingEndPhaseDiscardPlayerId
  ) {
    return nextState;
  }
  for (const playerId of nextState.playerOrder) {
    const prevIds = new Set((prevState.players[playerId]?.avatarZone ?? []).map(c => c.instanceId));
    const newlySummoned = (nextState.players[playerId]?.avatarZone ?? []).filter(c => !prevIds.has(c.instanceId));
    for (const summoned of newlySummoned) {
      const windowState = openReactionWindow(nextState, {
        type: 'AVATAR_SUMMONED',
        actorId: playerId,
        targetInstanceId: summoned.instanceId,
        targetCardName: summoned.card.name,
        sourceCardName: summoned.card.name
      });
      if (windowState !== nextState) {
        return windowState;
      }
    }
  }
  return nextState;
}

// Rule Book 3.2 pp.12,18–19: responses enter a LIFO chain and priority restarts with the next player (Opponent first).
export function queueReactionCard(
  state: GameState,
  playerId: string,
  cardInstanceId: string,
  targetAvatarId?: string,
  options?: { costAttachmentId?: string; costAvatarId?: string; costInstanceIds?: string[] }
): { ok: false; state: GameState; reason: string } | { ok: true; state: GameState } {
  const window = state.reactionWindow;
  if (!window || !isReactionWindowStructurallyValid(state)) {
    return { ok: false, state, reason: 'No valid Reaction Window is open.' };
  }
  if (window.pendingReaction) return { ok: false, state, reason: 'A reaction card is already being resolved.' };
  const player = state.players[playerId];
  const sourceCard = player?.hand.find(card => card.instanceId === cardInstanceId);
  if (!player || !sourceCard) return { ok: false, state, reason: 'The selected card is not in your hand.' };
  const eligibility = getReactionEligibility(state, playerId, sourceCard.card);
  if (!eligibility.eligible) return { ok: false, state, reason: eligibility.reason ?? 'This card is not eligible.' };

  let sd02016CostTriple: CardInstance[] | null = null;
  if (isSd02016VeryFatManCard(sourceCard.card)) {
    sd02016CostTriple = findSd02016CostTriple(state, playerId, options?.costInstanceIds);
    if (!sd02016CostTriple) {
      return { ok: false, state, reason: 'ต้องมี Avatar "กุ่ย", "ฮอล" และ "นาย" อย่างละ 1 ใบ บนมือและ/หรือบนสนามเราเพื่อส่งลงนรกเป็น Cost' };
    }
  }

  const req = getReactionTargetRequirement(sourceCard.card);
  let selectedTargetId = req.defaultSourceTarget
    ? (targetAvatarId ?? window.trigger.sourceInstanceId ?? window.trigger.targetInstanceId)
    : (req.autoPickOwnBattlePower8 || req.autoPickOwnBattleAvatar || req.autoPickSingleRestedOpponentAvatar || req.autoPickBt12065Himlein || req.requiresOpponentFieldCardTarget)
      ? targetAvatarId
      : (targetAvatarId ?? window.trigger.targetInstanceId);
  let bt10063CostAvatar: CardInstance | undefined;
  if (req.requiresBt10063CostAvatar) {
    const costCandidates = findBt10063CostCandidates(state, playerId);
    if (costCandidates.length === 0) {
      return { ok: false, state, reason: 'ไม่มี Avatar "มะม่วง" {ต้นไม้} บน Avatar Zone ฝ่ายเราสำหรับทำลายเป็น Cost' };
    }
    bt10063CostAvatar = options?.costAvatarId
      ? costCandidates.find(av => av.instanceId === options.costAvatarId)
      : costCandidates[0];
    if (!bt10063CostAvatar) {
      return { ok: false, state, reason: 'กรุณาเลือก Avatar "มะม่วง" {ต้นไม้} บน Avatar Zone ฝ่ายเรา 1 ใบเพื่อทำลายเป็น Cost' };
    }
    const targetCandidates = findBt10063TargetCandidates(state, playerId);
    if (targetCandidates.length === 0) {
      return { ok: false, state, reason: 'ไม่มีการ์ดบนสนามของฝ่ายตรงข้ามให้ทำลาย' };
    }
    if (!selectedTargetId) {
      if (targetCandidates.length === 1) {
        selectedTargetId = targetCandidates[0].instanceId;
      } else {
        return { ok: false, state, reason: 'กรุณาเลือกการ์ดบนสนามของฝ่ายตรงข้าม 1 ใบเพื่อทำลาย' };
      }
    } else if (!targetCandidates.some(card => card.instanceId === selectedTargetId)) {
      return { ok: false, state, reason: 'เป้าหมายต้องเป็นการ์ดบนสนามของฝ่ายตรงข้าม' };
    }
  }
  let bt12065ChosenPair: { himlein: CardInstance; mod: CardInstance } | undefined;
  if (req.autoPickBt12065Himlein) {
    const candidates = findBt12065Candidates(state, playerId);
    if (candidates.length === 0) {
      return { ok: false, state, reason: 'ไม่มี "ฮิมไลน์" ที่สวมใส่ {mod} บนสนาม หรือเป้าหมายการโจมตีคือ "ฮิมไลน์" อยู่แล้ว' };
    }
    if (options?.costAttachmentId) {
      bt12065ChosenPair = candidates.find(
        pair =>
          pair.mod.instanceId === options.costAttachmentId &&
          (!selectedTargetId || pair.himlein.instanceId === selectedTargetId)
      );
    } else if (selectedTargetId) {
      bt12065ChosenPair = candidates.find(pair => pair.himlein.instanceId === selectedTargetId);
    } else {
      bt12065ChosenPair = candidates[0];
    }
    if (!bt12065ChosenPair) {
      return { ok: false, state, reason: 'กรุณาเลือก {mod} ที่สวมใส่อยู่กับ "ฮิมไลน์" 1 ใบเพื่อนำกลับเข้าใต้ Deck' };
    }
    selectedTargetId = bt12065ChosenPair.himlein.instanceId;
  }
  if (req.autoPickSingleRestedOpponentAvatar) {
    if (getRemainingAvatarSlots(player) <= 0) {
      return { ok: false, state, reason: 'Avatar Zone เต็ม ไม่สามารถเปลี่ยนการควบคุม Avatar มาได้' };
    }
    const stealable = findStealableRestedOpponentAvatars(state, playerId);
    if (stealable.length === 0) {
      return { ok: false, state, reason: 'ไม่มี Avatar ในสภาพนอนของฝ่ายตรงข้ามที่สามารถเปลี่ยนการควบคุมได้' };
    }
    if (!selectedTargetId) {
      if (stealable.length === 1) {
        selectedTargetId = stealable[0].instanceId;
      } else {
        return { ok: false, state, reason: 'กรุณาเลือก Avatar ในสภาพนอนของฝ่ายตรงข้าม 1 ใบ' };
      }
    } else if (!stealable.some(avatar => avatar.instanceId === selectedTargetId)) {
      return { ok: false, state, reason: 'ต้องเลือก Avatar ในสภาพนอนของฝ่ายตรงข้ามที่สามารถเปลี่ยนการควบคุมได้' };
    }
  }
  if (req.autoPickOwnBattlePower8 && !selectedTargetId && state.battleContext) {
    const { attacker, defender } = getBattleAvatars(state);
    if (attacker?.controllerId === playerId && battlePower(state.battleContext.snapshotPower, attacker) >= 8) {
      selectedTargetId = attacker.instanceId;
    } else if (defender?.controllerId === playerId && calculateNetPower(defender) >= 8) {
      selectedTargetId = defender.instanceId;
    }
  }
  if (req.autoPickOwnBattleAvatar && !selectedTargetId && state.battleContext) {
    const { attacker, defender } = getBattleAvatars(state);
    if (attacker?.controllerId === playerId) {
      selectedTargetId = attacker.instanceId;
    } else if (defender?.controllerId === playerId) {
      selectedTargetId = defender.instanceId;
    }
  }
  if (req.requiresAvatarTarget && !selectedTargetId) {
    return { ok: false, state, reason: 'This React Magic requires a legal target.' };
  }
  if (selectedTargetId && req.requiresAvatarTarget) {
    const targetOwnerId = state.playerOrder.find(id =>
      state.players[id]?.avatarZone.some(avatar => avatar.instanceId === selectedTargetId)
    );
    if (!targetOwnerId) return { ok: false, state, reason: 'The selected Avatar is not on the field.' };
    if (req.targetScope === 'OWN_AVATAR' && targetOwnerId !== playerId) {
      return { ok: false, state, reason: 'The selected Avatar must be controlled by the reacting player.' };
    }
    if (req.targetScope === 'OPPONENT_AVATAR' && targetOwnerId === playerId) {
      return { ok: false, state, reason: 'The selected Avatar must be controlled by an opponent.' };
    }
    if (req.autoPickOwnBattlePower8 && state.battleContext) {
      const { attacker, defender } = getBattleAvatars(state);
      const isAttacker = attacker?.instanceId === selectedTargetId;
      const isDefender = defender?.instanceId === selectedTargetId;
      const combatPow = isAttacker && attacker
        ? battlePower(state.battleContext.snapshotPower, attacker)
        : isDefender && defender
          ? calculateNetPower(defender)
          : 0;
      if ((!isAttacker && !isDefender) || combatPow < 8) {
        return { ok: false, state, reason: 'ต้องเลือก Avatar ของเราที่กำลังต่อสู้และมี POWER ตั้งแต่ 8 ขึ้นไป' };
      }
    }
    if (req.requiresBattlingAvatar) {
      const battle = state.battleContext;
      const isBattling = Boolean(
        battle &&
        battle.targetType === 'AVATAR' &&
        battle.targetInstanceId &&
        (selectedTargetId === battle.attackerInstanceId || selectedTargetId === battle.targetInstanceId)
      );
      if (!isBattling) {
        return { ok: false, state, reason: 'ต้องเลือก Avatar ที่กำลังต่อสู้อยู่ในการต่อสู้นี้เท่านั้น' };
      }
    }
  }

  const ownTurnUse = window.turnOwnerId === playerId;
  const exemptUsageKey = `${state.turnNumber}:${playerId}:react-exempt:อย่าให้มีครั้งที่ 2`;
  const updatedPlayer = {
    ...player,
    hand: player.hand.filter(card => card.instanceId !== cardInstanceId),
    magicZone: [...player.magicZone, { ...sourceCard, isFaceUp: true }],
    reactMagicBudget: {
      ...(player.reactMagicBudget ?? { ownTurnRemaining: 1, opponentTurnRemaining: 1 }),
      ownTurnRemaining: Math.max(0, (player.reactMagicBudget?.ownTurnRemaining ?? 1) - Number(ownTurnUse)),
      opponentTurnRemaining: Math.max(0, (player.reactMagicBudget?.opponentTurnRemaining ?? 1) - Number(!ownTurnUse))
    },
    usedMagicTypesThisTurn: new Set(player.usedMagicTypesThisTurn)
  };
  updatedPlayer.usedMagicTypesThisTurn.add('React');
  let nextPlayers: GameState['players'] = { ...state.players, [playerId]: updatedPlayer };
  let extraEvents: import('./gameEvents').GameEvent[] = [];
  if (bt12065ChosenPair) {
    const { himlein, mod } = bt12065ChosenPair;
    const modOwnerId = getOriginalOwnerId(mod);
    const curReactPlayer = nextPlayers[playerId];
    nextPlayers = {
      ...nextPlayers,
      [playerId]: {
        ...curReactPlayer,
        avatarZone: curReactPlayer.avatarZone.map(av =>
          av.instanceId === himlein.instanceId
            ? { ...av, attachedInstances: av.attachedInstances.filter(att => att.instanceId !== mod.instanceId) }
            : av
        )
      }
    };
    const modOwner = nextPlayers[modOwnerId];
    if (!modOwner) return { ok: false, state, reason: 'Cannot locate owner deck for Modification cost.' };
    nextPlayers = {
      ...nextPlayers,
      [modOwnerId]: {
        ...modOwner,
        deck: [
          ...modOwner.deck,
          { ...mod, controllerId: modOwnerId, isFaceUp: false, isRested: false, attachedInstances: [], layerModifiers: [] }
        ]
      }
    };
    extraEvents = [{
      type: 'CARD_MOVED',
      instanceId: mod.instanceId,
      ownerId: modOwnerId,
      controllerId: modOwnerId,
      from: 'attached',
      to: 'deck',
      actorId: playerId,
      eventId: `${state.id}:${state.gameEvents?.length ?? 0}:bt12-065-cost:${mod.instanceId}`
    }];
  }
  const chainEntry: ReactionChainEntry = {
    entryType: 'REACT_MAGIC',
    playerId,
    sourceCard,
    treatedAsReact: eligibility.treatedAsReact,
    targetAvatarId: selectedTargetId,
    respondedTo: window.trigger
  };
  const priorityOrder = rotatePriorityOrder(state, playerId);
  let nextState: GameState = {
    ...state,
    players: nextPlayers,
    triggerUsage: isRepeatReactExemptCard(sourceCard.card) && !state.triggerUsage?.includes(exemptUsageKey)
      ? [...(state.triggerUsage ?? []), exemptUsageKey]
      : state.triggerUsage,
    reactionWindow: {
      ...window,
      rootTrigger: window.rootTrigger ?? window.trigger,
      rootTimingPassedPlayerIds: window.rootTimingPassedPlayerIds ?? [],
      trigger: {
        type: 'MAGIC_PLAYED',
        actorId: playerId,
        sourceCardName: sourceCard.card.name,
        sourceInstanceId: sourceCard.instanceId
      },
      priorityOrder,
      priorityPlayerId: priorityOrder[0],
      passedPlayerIds: [],
      chain: [...(window.chain ?? []), chainEntry],
      revision: (window.revision ?? 0) + 1
    }
  };
  if (bt12065ChosenPair) {
    nextState = recomputeContinuousEffects(appendGameEvents(nextState, extraEvents));
  }
  if (bt10063CostAvatar) {
    const prevEventCount = nextState.gameEvents?.length ?? 0;
    const destroyedCost = moveCardBetweenZones(nextState, {
      instanceId: bt10063CostAvatar.instanceId,
      actorId: playerId,
      destination: 'hell',
      destinationPlayerId: getOriginalOwnerId(bt10063CostAvatar),
      effectMove: true,
      cause: 'EFFECT',
      sourceCardName: sourceCard.card.name
    });
    if (!destroyedCost.ok) {
      return { ok: false, state, reason: 'ไม่สามารถทำลาย Avatar "มะม่วง" {ต้นไม้} เป็น Cost ได้' };
    }
    nextState = recomputeContinuousEffects(destroyedCost.state);
    const newEvents = (nextState.gameEvents ?? []).slice(prevEventCount);
    for (const { event: ev } of newEvents) {
      if (ev.type === 'AVATAR_DESTROYED') {
        nextState = dispatchTriggersForEvent(nextState, ev);
      }
    }
  }
  if (sd02016CostTriple) {
    for (const costCard of sd02016CostTriple) {
      const movedCost = moveCardBetweenZones(nextState, {
        instanceId: costCard.instanceId,
        actorId: playerId,
        destination: 'hell',
        destinationPlayerId: getOriginalOwnerId(costCard),
        effectMove: true,
        cause: 'PLAYER_ACTION',
        skipExitPrevention: true,
        skipReplacement: true,
        sourceCardName: sourceCard.card.name
      });
      if (!movedCost.ok) {
        return { ok: false, state, reason: `ไม่สามารถส่ง "${costCard.card.name}" ลงนรกเป็น Cost ของ "${sourceCard.card.name}" ได้` };
      }
      nextState = movedCost.state;
    }
    const costPaidMarker = `sd02-016-cost-paid:${window.id}:${sourceCard.instanceId}`;
    nextState = recomputeContinuousEffects({
      ...nextState,
      triggerUsage: [...(nextState.triggerUsage ?? []), costPaidMarker]
    });
  }
  return { ok: true, state: nextState };
}

export type ReactionPassResult =
  | { ok: false; state: GameState; reason: string }
  | { ok: true; state: GameState; pendingAction?: ReactionWindow['pendingAction']; logs?: string[]; resolvedCard?: string };

export function isPlacedOnMagicZoneAfterResolve(card: Card): boolean {
  return card.printId === 'CC02-042' || /นำการ์ดใบนี้\s*วางไว้บน\s*Magic Zone/.test(card.mainEffect ?? '');
}

/** Rulebook "Normal Magic": after its effect resolves, the card leaves the Magic Zone for Hell.
 *  Exported so the direct Main-Phase cast path in the Playmat reuses the exact same rule. */
export function sendResolvedMagicToHell(state: GameState, playerId: string, instance: CardInstance): GameState {
  const player = state.players[playerId];
  if (!player) return state;
  // Never duplicate a card that already moved to another zone during resolution
  // (e.g. "เครื่องบิน Super Air" transforming into Avatar Zone, or BT01-042 attaching to an Avatar).
  const hasNestedAttachment = (attachments: CardInstance[], targetId: string): boolean =>
    attachments.some(item => item.instanceId === targetId || hasNestedAttachment(item.attachedInstances, targetId));
  const inAnotherZone = state.playerOrder.some(pid => {
    const p = state.players[pid];
    if (!p) return false;
    return [p.avatarZone, p.constructZone, p.hand, p.deck, p.lifeDeck, p.hell, p.darkDimension].some(zone =>
      zone.some(card => card.instanceId === instance.instanceId)
    ) || p.avatarZone.some(avatar => hasNestedAttachment(avatar.attachedInstances, instance.instanceId));
  }) || state.landMagicZone?.instanceId === instance.instanceId;
  if (inAnotherZone) {
    if (!player.magicZone.some(card => card.instanceId === instance.instanceId)) return state;
    return {
      ...state,
      players: {
        ...state.players,
        [playerId]: {
          ...player,
          magicZone: player.magicZone.filter(card => card.instanceId !== instance.instanceId)
        }
      }
    };
  }
  return {
    ...state,
    players: {
      ...state.players,
      [playerId]: {
        ...player,
        magicZone: player.magicZone.filter(card => card.instanceId !== instance.instanceId),
        hell: [...player.hell, instance]
      }
    }
  };
}

/** Finalizes a resolved Magic card: keeps Magic-Zone persistent cards (e.g. CC02-042) in Magic Zone, otherwise moves to Hell. */
export function finalizeResolvedMagic(state: GameState, playerId: string, instance: CardInstance): GameState {
  if (isPlacedOnMagicZoneAfterResolve(instance.card)) {
    const player = state.players[playerId];
    if (!player) return state;
    return {
      ...state,
      players: {
        ...state.players,
        [playerId]: {
          ...player,
          magicZone: player.magicZone.map(card =>
            card.instanceId === instance.instanceId
              ? { ...card, isFaceUp: true, placedOnMagicZoneTurn: state.turnNumber }
              : card
          )
        }
      }
    };
  }
  return sendResolvedMagicToHell(state, playerId, instance);
}

export type CancellationTargetKind = 'MAGIC_PLAY' | 'ABILITY' | 'CHAIN_ENTRY';

function applyCancellation(
  state: GameState,
  actorId: string,
  targetInstanceId: string,
  targetKind: CancellationTargetKind
): { state: GameState; applied: boolean } {
  const window = state.reactionWindow;
  if (!window) return { state, applied: false };
  const chain = [...(window.chain ?? [])];
  let nextState = state;
  let pendingAction = window.pendingAction;
  let applied = false;
  if (targetKind === 'CHAIN_ENTRY') {
    const index = chain.findIndex(entry => entry.entryType === 'TRIGGER_ABILITY' || entry.entryType === 'ACTIVATED_ABILITY'
      ? entry.sourceCardId === targetInstanceId || entry.triggerId === targetInstanceId
      : entry.sourceCard.instanceId === targetInstanceId);
    const entry = chain[index];
    if (!entry) return { state, applied: false };
    if (entry.entryType === 'TRIGGER_ABILITY' || entry.entryType === 'ACTIVATED_ABILITY') {
      chain[index] = { ...entry, cancelled: true };
    } else {
      if (isRuleTextProtected(entry.sourceCard.card)) return { state, applied: false };
      chain.splice(index, 1);
      nextState = sendResolvedMagicToHell(nextState, entry.playerId, entry.sourceCard);
    }
    applied = true;
  } else if (pendingAction && 'sourceCard' in pendingAction && pendingAction.sourceCard.instanceId === targetInstanceId && !isRuleTextProtected(pendingAction.sourceCard.card)) {
    if (targetKind === 'MAGIC_PLAY' && pendingAction.type === 'RESOLVE_MAGIC') {
      nextState = sendResolvedMagicToHell(nextState, pendingAction.actorId, pendingAction.sourceCard);
      pendingAction = undefined;
      applied = true;
    } else if (targetKind === 'ABILITY' && pendingAction.type !== 'RESOLVE_MAGIC') {
      pendingAction = undefined;
      applied = true;
    }
  }
  if (!applied) return { state, applied: false };
  const eventId = `${state.id}:${state.gameEvents?.length ?? 0}:cancel:${targetKind}:${targetInstanceId}:${actorId}`;
  nextState = appendGameEvents({
    ...nextState,
    reactionWindow: { ...window, chain, pendingAction, revision: (window.revision ?? 0) + 1 }
  }, [{ type: 'ACTION_CANCELLED', actorId, targetInstanceId, targetKind, eventId }]);
  return { state: nextState, applied: true };
}

/** Cancels only an unresolved action/chain entry inside an open Reaction Window. */
export function cancelReactionTarget(
  state: GameState,
  actorId: string,
  target: { kind: CancellationTargetKind; instanceId: string }
): { ok: true; state: GameState } | { ok: false; state: GameState; reason: string } {
  const window = state.reactionWindow;
  if (!window || window.priorityPlayerId !== actorId || window.pendingReaction) {
    return { ok: false, state, reason: 'Cancellation requires priority in an open Reaction Window.' };
  }
  const result = applyCancellation(state, actorId, target.instanceId, target.kind);
  return result.applied
    ? { ok: true, state: result.state }
    : { ok: false, state, reason: 'The selected action or chain entry is no longer pending.' };
}

function resolveQueuedReaction(state: GameState, window: ReactionWindow, entry: ReactionChainEntry) {
  if (entry.entryType === 'ACTIVATED_ABILITY' && entry.exitPreventionTargetId) {
    const result = resolveExitPreventionChainEntry(state, entry.exitPreventionTargetId, !entry.cancelled);
    return { state: result.state, logs: [entry.cancelled
      ? `${entry.triggerId}: prevention cancelled; field exit resumed`
      : `${entry.triggerId}: prevention resolved; field exit prevented`] };
  }
  if (entry.entryType === 'TRIGGER_ABILITY' || entry.entryType === 'ACTIVATED_ABILITY') {
    if (entry.cancelled) return { state, logs: [`${entry.triggerId}: trigger cancelled`] };
    const conditions = entry.entryType === 'TRIGGER_ABILITY' ? entry.conditions : undefined;
    const resolved = resolveEffectPlan(state, {
      actorId: entry.controllerId,
      sourceInstanceId: entry.sourceCardId,
      ...(conditions?.length ? { conditions } : {}),
      ...(entry.entryType === 'TRIGGER_ABILITY' && entry.costs?.length ? { costs: entry.costs } : {}),
      effects: entry.effects
    });
    if (!resolved.ok) return { state, logs: [`${entry.triggerId}: trigger failed and was rolled back (${resolved.reason ?? 'invalid effect'})`] };
    return { state: resolved.state, logs: [`${entry.triggerId}: trigger resolved`] };
  }
  const req = getReactionTargetRequirement(entry.sourceCard.card);
  const targetOwnerId = entry.targetAvatarId
    ? state.playerOrder.find(id => state.players[id]?.avatarZone.some(avatar => avatar.instanceId === entry.targetAvatarId))
    : undefined;
  const targetIsLegal = req.requiresOpponentFieldCardTarget
    ? Boolean(entry.targetAvatarId && findBt10063TargetCandidates(state, entry.playerId).some(card => card.instanceId === entry.targetAvatarId))
    : !req.requiresAvatarTarget || (!!targetOwnerId &&
      (req.targetScope !== 'OWN_AVATAR' || targetOwnerId === entry.playerId) &&
      (req.targetScope !== 'OPPONENT_AVATAR' || targetOwnerId !== entry.playerId));
  if (!targetIsLegal) {
    return {
      state: sendResolvedMagicToHell(state, entry.playerId, entry.sourceCard),
      logs: [`${entry.sourceCard.card.name}: เป้าหมายไม่ถูกต้องหรือไม่อยู่บนสนาม ผลทั้งหมดจึงไม่ทำงาน`]
    };
  }

  const cancelsPlayedMagic =
    /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card/.test(entry.sourceCard.card.mainEffect ?? '') ||
    /ยกเลิกผลของการ์ดใบนั้น/.test(entry.sourceCard.card.mainEffect ?? '') ||
    !!magicCancellationType(entry.sourceCard.card.mainEffect ?? '');
  const cancelsAbility = !cancelsPlayedMagic && /ยกเลิก.*(?:ความสามารถ|Ability)/i.test(entry.sourceCard.card.mainEffect ?? '');
  let nextState = state;
  let chain = [...(window.chain ?? [])];
  let pendingAction = window.pendingAction;
  let canceledTarget: { instanceId: string; kind: CancellationTargetKind } | undefined;
  if (cancelsAbility) {
    const requestedTarget = entry.respondedTo.targetInstanceId;
    const index = chain.findIndex(item =>
      (item.entryType === 'TRIGGER_ABILITY' || item.entryType === 'ACTIVATED_ABILITY') &&
      (item.sourceCardId === requestedTarget || item.triggerId === requestedTarget)
    );
    const targetIndex = index >= 0 ? index : chain.findLastIndex(item =>
      item.entryType === 'TRIGGER_ABILITY' || item.entryType === 'ACTIVATED_ABILITY'
    );
    const target = chain[targetIndex];
    if (target && (target.entryType === 'TRIGGER_ABILITY' || target.entryType === 'ACTIVATED_ABILITY')) {
      chain[targetIndex] = { ...target, cancelled: true };
      canceledTarget = { instanceId: target.sourceCardId, kind: 'CHAIN_ENTRY' };
    }
  }
  if (cancelsPlayedMagic && entry.respondedTo.type === 'MAGIC_PLAYED') {
    const fallbackChainMagic = [...chain].reverse().find(item => item.entryType === 'REACT_MAGIC');
    const targetId = entry.respondedTo.sourceInstanceId ??
      (fallbackChainMagic?.entryType === 'REACT_MAGIC' ? fallbackChainMagic.sourceCard.instanceId : undefined) ??
      (pendingAction?.type === 'RESOLVE_MAGIC' ? pendingAction.sourceCard.instanceId : undefined);
    if (targetId) {
      const chainIndex = chain.findIndex(item => item.entryType === 'REACT_MAGIC' && item.sourceCard.instanceId === targetId &&
        canCancelMagicCard(entry.sourceCard.card.mainEffect ?? '', item.sourceCard.card));
      const canceledEntry = chain[chainIndex];
      if (canceledEntry?.entryType === 'REACT_MAGIC' && !isRuleTextProtected(canceledEntry.sourceCard.card)) {
        chain = chain.filter((_, index) => index !== chainIndex);
        nextState = sendResolvedMagicToHell(nextState, canceledEntry.playerId, canceledEntry.sourceCard);
        canceledTarget = { instanceId: targetId, kind: 'CHAIN_ENTRY' };
      } else if (pendingAction?.type === 'RESOLVE_MAGIC' && pendingAction.sourceCard.instanceId === targetId &&
        canCancelMagicCard(entry.sourceCard.card.mainEffect ?? '', pendingAction.sourceCard.card) && !isRuleTextProtected(pendingAction.sourceCard.card)) {
        nextState = sendResolvedMagicToHell(nextState, pendingAction.actorId, pendingAction.sourceCard);
        pendingAction = undefined;
        canceledTarget = { instanceId: targetId, kind: 'MAGIC_PLAY' };
      }
    }
  }

  if (cancelsPlayedMagic || cancelsAbility) {
    if (canceledTarget) {
      const eventId = `${state.id}:${state.gameEvents?.length ?? 0}:cancel:${canceledTarget.kind}:${canceledTarget.instanceId}:${entry.playerId}`;
      nextState = appendGameEvents(nextState, [{
        type: 'ACTION_CANCELLED', actorId: entry.playerId, targetInstanceId: canceledTarget.instanceId,
        targetKind: canceledTarget.kind, eventId
      }]);
    }
    return {
      state: sendResolvedMagicToHell(nextState, entry.playerId, entry.sourceCard),
      logs: [`${entry.sourceCard.card.name}: ยกเลิกผลของ Magic ที่ระบุ`],
      chain,
      pendingAction
    };
  }

  const effectiveTargetId =
    entry.targetAvatarId ??
    (entry.respondedTo.type === 'ATTACK_DECLARED'
      ? (entry.respondedTo.sourceInstanceId ?? state.battleContext?.attackerInstanceId)
      : (entry.respondedTo.type === 'AVATAR_WOULD_BE_DESTROYED' || entry.respondedTo.type === 'AVATAR_SUMMONED')
        ? entry.respondedTo.targetInstanceId
        : undefined);
  const result = executeCardAbility(nextState, entry.playerId, entry.sourceCard, 'MAGIC_CAST', effectiveTargetId);
  if (
    pendingAction?.type === 'RESOLVE_COMBAT' &&
    result.state.battleContext?.targetType === 'AVATAR' &&
    result.state.battleContext.targetInstanceId &&
    result.state.battleContext.targetInstanceId !== pendingAction.targetAvatarId
  ) {
    pendingAction = {
      ...pendingAction,
      targetAvatarId: result.state.battleContext.targetInstanceId,
      targetPlayerId: result.state.battleContext.targetPlayerId
    };
  }
  return {
    state: finalizeResolvedMagic(result.state, entry.playerId, entry.sourceCard),
    logs: result.logs,
    chain,
    pendingAction
  };
}

export function beginReactionCard(
  state: GameState,
  playerId: string,
  cardInstanceId: string
): { ok: false; state: GameState; reason: string } | { ok: true; state: GameState } {
  const window = state.reactionWindow;
  if (!window) return { ok: false, state, reason: 'No valid Reaction Window is open.' };
  if (window.priorityPlayerId !== playerId) {
    return { ok: false, state, reason: 'Priority belongs to another player.' };
  }
  if (window.pendingReaction) {
    return { ok: false, state, reason: 'A reaction card is already being resolved.' };
  }

  const player = state.players[playerId];
  const sourceCard = player?.hand.find(card => card.instanceId === cardInstanceId);
  if (!player || !sourceCard) return { ok: false, state, reason: 'The selected card is not in your hand.' };
  const eligibility = getReactionEligibility(state, playerId, sourceCard.card);
  if (!eligibility.eligible) return { ok: false, state, reason: eligibility.reason ?? 'This card is not eligible.' };

  const isOwnTurnUse = window.turnOwnerId === playerId;
  const exemptUsageKey = `${state.turnNumber}:${playerId}:react-exempt:อย่าให้มีครั้งที่ 2`;
  const reactMagicBudget = {
    ...(player.reactMagicBudget ?? { ownTurnRemaining: 1, opponentTurnRemaining: 1 }),
    ownTurnRemaining: Math.max(0, (player.reactMagicBudget?.ownTurnRemaining ?? 1) - Number(isOwnTurnUse)),
    opponentTurnRemaining: Math.max(0, (player.reactMagicBudget?.opponentTurnRemaining ?? 1) - Number(!isOwnTurnUse))
  };
  const usedMagicTypesThisTurn = new Set(player.usedMagicTypesThisTurn);
  usedMagicTypesThisTurn.add('React');
  const updatedPlayer = {
    ...player,
    hand: player.hand.filter(card => card.instanceId !== cardInstanceId),
    magicZone: [...player.magicZone, { ...sourceCard, isFaceUp: true }],
    reactMagicBudget,
    usedMagicTypesThisTurn
  };
  return {
    ok: true,
    state: {
      ...state,
      players: { ...state.players, [playerId]: updatedPlayer },
      triggerUsage: isRepeatReactExemptCard(sourceCard.card) && !state.triggerUsage?.includes(exemptUsageKey)
        ? [...(state.triggerUsage ?? []), exemptUsageKey]
        : state.triggerUsage,
      reactionWindow: {
        ...window,
        pendingReaction: { playerId, sourceCard, treatedAsReact: eligibility.treatedAsReact }
      }
    }
  };
}

export function resolveReactionCard(
  state: GameState,
  targetAvatarId?: string
): { ok: false; state: GameState; reason: string } | { ok: true; state: GameState; logs: string[]; pendingAction?: DeferredReactionAction } {
  const window = state.reactionWindow;
  const pendingReaction = window?.pendingReaction;
  if (!window || !pendingReaction) return { ok: false, state, reason: 'No reaction card is awaiting resolution.' };

  const req = getReactionTargetRequirement(pendingReaction.sourceCard.card);
  let targetId = req.defaultSourceTarget
    ? (targetAvatarId ?? window.trigger.sourceInstanceId ?? window.trigger.targetInstanceId)
    : (req.autoPickOwnBattlePower8 || req.autoPickOwnBattleAvatar || req.autoPickSingleRestedOpponentAvatar || req.requiresOpponentFieldCardTarget)
      ? targetAvatarId
      : (targetAvatarId ?? window.trigger.targetInstanceId);
  if (req.requiresOpponentFieldCardTarget) {
    const fieldTargets = findBt10063TargetCandidates(state, pendingReaction.playerId);
    if (fieldTargets.length === 0) {
      return { ok: false, state, reason: 'ไม่มีการ์ดบนสนามของฝ่ายตรงข้ามให้ทำลาย' };
    }
    if (!targetId) {
      if (fieldTargets.length === 1) {
        targetId = fieldTargets[0].instanceId;
      } else {
        return { ok: false, state, reason: 'กรุณาเลือกการ์ดบนสนามของฝ่ายตรงข้าม 1 ใบเพื่อทำลาย' };
      }
    } else if (!fieldTargets.some(card => card.instanceId === targetId)) {
      return { ok: false, state, reason: 'เป้าหมายต้องเป็นการ์ดบนสนามของฝ่ายตรงข้าม' };
    }
  }
  if (req.autoPickSingleRestedOpponentAvatar) {
    const reactPlayer = state.players[pendingReaction.playerId];
    if (!reactPlayer || getRemainingAvatarSlots(reactPlayer) <= 0) {
      return { ok: false, state, reason: 'Avatar Zone เต็ม ไม่สามารถเปลี่ยนการควบคุม Avatar มาได้' };
    }
    const stealable = findStealableRestedOpponentAvatars(state, pendingReaction.playerId);
    if (stealable.length === 0) {
      return { ok: false, state, reason: 'ไม่มี Avatar ในสภาพนอนของฝ่ายตรงข้ามที่สามารถเปลี่ยนการควบคุมได้' };
    }
    if (!targetId) {
      if (stealable.length === 1) {
        targetId = stealable[0].instanceId;
      } else {
        return { ok: false, state, reason: 'กรุณาเลือก Avatar ในสภาพนอนของฝ่ายตรงข้าม 1 ใบ' };
      }
    } else if (!stealable.some(avatar => avatar.instanceId === targetId)) {
      return { ok: false, state, reason: 'ต้องเลือก Avatar ในสภาพนอนของฝ่ายตรงข้ามที่สามารถเปลี่ยนการควบคุมได้' };
    }
  }
  if (req.autoPickOwnBattlePower8 && !targetId && state.battleContext) {
    const { attacker, defender } = getBattleAvatars(state);
    if (attacker?.controllerId === pendingReaction.playerId && battlePower(state.battleContext.snapshotPower, attacker) >= 8) {
      targetId = attacker.instanceId;
    } else if (defender?.controllerId === pendingReaction.playerId && calculateNetPower(defender) >= 8) {
      targetId = defender.instanceId;
    }
  }
  if (req.autoPickOwnBattleAvatar && !targetId && state.battleContext) {
    const { attacker, defender } = getBattleAvatars(state);
    if (attacker?.controllerId === pendingReaction.playerId) {
      targetId = attacker.instanceId;
    } else if (defender?.controllerId === pendingReaction.playerId) {
      targetId = defender.instanceId;
    }
  }
  if (req.requiresAvatarTarget && !targetId) {
    return { ok: false, state, reason: 'This React Magic requires a legal target.' };
  }
  if (req.requiresAvatarTarget && targetId) {
    const targetOwnerId = state.playerOrder.find(id =>
      state.players[id]?.avatarZone.some(avatar => avatar.instanceId === targetId)
    );
    if (!targetOwnerId) return { ok: false, state, reason: 'The selected Avatar is no longer on the field.' };
    if (req.targetScope === 'OWN_AVATAR' && targetOwnerId !== pendingReaction.playerId) {
      return { ok: false, state, reason: 'The selected Avatar must be controlled by the reacting player.' };
    }
    if (req.targetScope === 'OPPONENT_AVATAR' && targetOwnerId === pendingReaction.playerId) {
      return { ok: false, state, reason: 'The selected Avatar must be controlled by an opponent.' };
    }
  }

  const cancelledOriginalMagic = window.pendingAction?.type === 'RESOLVE_MAGIC' &&
    !isRuleTextProtected(window.pendingAction.sourceCard.card) &&
    canCancelMagicCard(pendingReaction.sourceCard.card.mainEffect ?? '', window.pendingAction.sourceCard.card);
  const result = cancelledOriginalMagic
    ? { state, logs: [`${pendingReaction.sourceCard.card.name}: ยกเลิกผลของ Magic ที่ระบุ`] }
    : executeCardAbility(state, pendingReaction.playerId, pendingReaction.sourceCard, 'MAGIC_CAST', targetId);
  let staged = result.state;
  if (cancelledOriginalMagic && window.pendingAction?.type === 'RESOLVE_MAGIC') {
    const canceled = window.pendingAction.sourceCard;
    staged = sendResolvedMagicToHell(staged, window.pendingAction.actorId, canceled);
    staged = appendGameEvents(staged, [{
      type: 'ACTION_CANCELLED', actorId: pendingReaction.playerId, targetInstanceId: canceled.instanceId,
      targetKind: 'MAGIC_PLAY', eventId: `${state.id}:${state.gameEvents?.length ?? 0}:cancel:MAGIC_PLAY:${canceled.instanceId}:${pendingReaction.playerId}`
    }]);
  }
  const resolvedState = finalizeResolvedMagic(staged, pendingReaction.playerId, pendingReaction.sourceCard);
  const hadBattle = !!state.battleContext;
  const guardedState = abortCombatIfParticipantsMissing(resolvedState);
  const combatAborted = hadBattle && !guardedState.battleContext;
  const { reactionWindow: _reactionWindow, ...closedState } = guardedState;
  const isStaleBattleAction = combatAborted &&
    (window.pendingAction?.type === 'START_ATTACK' ||
      window.pendingAction?.type === 'RESOLVE_COMBAT' ||
      window.pendingAction?.type === 'RESOLVE_LIFE_ATTACK');
  return {
    ok: true,
    state: closedState,
    logs: result.logs,
    pendingAction: (cancelledOriginalMagic || isStaleBattleAction) ? undefined : window.pendingAction
  };
}

function finalizeDeferredEffectDestroy(
  closedState: GameState,
  pendingAction: ReactionWindow['pendingAction']
): { state: GameState; pendingAction: ReactionWindow['pendingAction']; logs?: string[] } {
  if (pendingAction?.type !== 'RESOLVE_EFFECT_DESTROY') {
    return { state: closedState, pendingAction };
  }
  const stillOnBoard = closedState.playerOrder.some(pid =>
    closedState.players[pid]?.avatarZone.some(avatar => avatar.instanceId === pendingAction.targetAvatarId)
  );
  if (!stillOnBoard) {
    return { state: closedState, pendingAction: undefined };
  }
  const resolved = resolveEffectPlan(closedState, {
    actorId: pendingAction.actorId,
    ...(pendingAction.sourceCardType ? { sourceCardType: pendingAction.sourceCardType } : {}),
    ...(pendingAction.sourceCardSymbol ? { sourceCardSymbol: pendingAction.sourceCardSymbol } : {}),
    effects: [{
      kind: 'destroy_avatar',
      targetId: pendingAction.targetAvatarId,
      destructionReactionChecked: true
    }]
  });
  return {
    state: resolved.ok ? resolved.state : closedState,
    pendingAction: undefined
  };
}

const MAX_SMART_AUTO_PASS_STEPS = 64;

export interface ReactionPassOptions {
  holdPriorityPlayerIds?: string[];
  /** Disable Smart Auto-Pass cascading (only used when callers explicitly test step-by-step empty-hand passes). */
  disableSmartAutoPass?: boolean;
}

function stepSingleReactionPass(state: GameState, playerId: string): ReactionPassResult {
  const window = state.reactionWindow;
  if (!window) return { ok: false, state, reason: 'No valid Reaction Window is open.' };
  if (window.priorityPlayerId !== playerId) {
    return { ok: false, state, reason: 'Priority belongs to another player.' };
  }
  if (window.pendingReaction) {
    return { ok: false, state, reason: 'Resolve the selected reaction card before passing.' };
  }

  const passedPlayerIds = [...window.passedPlayerIds, playerId];
  const isOnRootTiming = (window.chain?.length ?? 0) === 0;
  const existingRootPassed = window.rootTimingPassedPlayerIds ?? [];
  const rootTimingPassedPlayerIds = isOnRootTiming && !existingRootPassed.includes(playerId)
    ? [...existingRootPassed, playerId]
    : existingRootPassed;
  const nextPlayerId = nextEligiblePriority(state, { ...window, passedPlayerIds });
  if (nextPlayerId) {
    return {
      ok: true,
      state: {
        ...state,
        reactionWindow: {
          ...window,
          rootTrigger: window.rootTrigger ?? window.trigger,
          rootTimingPassedPlayerIds,
          priorityPlayerId: nextPlayerId,
          passedPlayerIds,
          revision: (window.revision ?? 0) + 1
        }
      }
    };
  }

  const chain = [...(window.chain ?? [])];
  const top = chain.pop();
  if (!top) {
    const { reactionWindow: _reactionWindow, ...closedState } = state;
    const finalized = finalizeDeferredEffectDestroy(closedState, window.pendingAction);
    return { ok: true, state: finalized.state, pendingAction: finalized.pendingAction };
  }

  const hadBattle = !!state.battleContext;
  const resolutionState = { ...state, reactionWindow: { ...window, chain } };
  const resolved = resolveQueuedReaction(resolutionState, { ...window, chain }, top);
  const guardedResolvedState = abortCombatIfParticipantsMissing(resolved.state);
  const combatAborted = hadBattle && !guardedResolvedState.battleContext;
  const returnedChain = guardedResolvedState.reactionWindow?.chain ?? chain;
  const baseChain = 'chain' in resolved ? resolved.chain : chain;
  const additions = returnedChain.filter(candidate => !chain.some(item =>
    item.entryType === candidate.entryType && (item.entryType === 'REACT_MAGIC'
      ? candidate.entryType === 'REACT_MAGIC' && item.sourceCard.instanceId === candidate.sourceCard.instanceId
      : candidate.entryType !== 'REACT_MAGIC' && item.triggerId === candidate.triggerId)
  ));
  const remainingChain = [...baseChain, ...additions];
  const rawPendingAction = 'pendingAction' in resolved ? resolved.pendingAction : window.pendingAction;
  const pendingAction = combatAborted &&
    (rawPendingAction?.type === 'START_ATTACK' ||
      rawPendingAction?.type === 'RESOLVE_COMBAT' ||
      rawPendingAction?.type === 'RESOLVE_LIFE_ATTACK')
    ? undefined
    : rawPendingAction;
  const logs = resolved.logs;
  if (remainingChain.length > 0 && !combatAborted) {
    const resolverId = top.entryType === 'REACT_MAGIC' ? top.playerId : top.controllerId;
    const priorityOrder = rotatePriorityOrder(state, resolverId);
    const nextTop = remainingChain[remainingChain.length - 1];
    const respondedStillInChain = !top.respondedTo.sourceInstanceId ||
      remainingChain.some(item =>
        item.entryType === 'REACT_MAGIC'
          ? item.sourceCard.instanceId === top.respondedTo.sourceInstanceId
          : item.sourceCardId === top.respondedTo.sourceInstanceId
      );
    const nextTrigger: ReactionTrigger = !respondedStillInChain
      ? (nextTop?.entryType === 'REACT_MAGIC'
          ? {
              type: 'MAGIC_PLAYED',
              actorId: nextTop.playerId,
              sourceCardName: nextTop.sourceCard.card.name,
              sourceInstanceId: nextTop.sourceCard.instanceId
            }
          : (window.rootTrigger ?? window.trigger))
      : top.respondedTo;
    return {
      ok: true,
      ...(top.entryType === 'REACT_MAGIC' ? { resolvedCard: top.sourceCard.card.name } : {}),
      logs,
      state: {
        ...guardedResolvedState,
        reactionWindow: {
          ...window,
          pendingAction,
          rootTrigger: window.rootTrigger ?? window.trigger,
          rootTimingPassedPlayerIds,
          trigger: nextTrigger,
          priorityOrder,
          priorityPlayerId: priorityOrder[0],
          passedPlayerIds: [],
          chain: remainingChain,
          revision: (window.revision ?? 0) + 1
        }
      }
    };
  }

  const { reactionWindow: _reactionWindow, ...closedState } = guardedResolvedState;
  const finalized = finalizeDeferredEffectDestroy(closedState, pendingAction);
  return {
    ok: true,
    ...(top.entryType === 'REACT_MAGIC' ? { resolvedCard: top.sourceCard.card.name } : {}),
    logs,
    state: finalized.state,
    pendingAction: finalized.pendingAction
  };
}

export function passReactionPriority(
  state: GameState,
  playerId: string,
  options?: ReactionPassOptions
): ReactionPassResult {
  const firstStep = stepSingleReactionPass(state, playerId);
  if (!firstStep.ok || options?.disableSmartAutoPass) {
    return firstStep;
  }

  let currentState = firstStep.state;
  const combinedLogs: string[] = [...(firstStep.logs ?? [])];
  let resolvedCard = firstStep.resolvedCard;
  let pendingAction = firstStep.pendingAction;

  // Smart Auto-Pass cascade: while the window remains open (and no pending choice/modal
  // interrupted resolution), automatically pass any subsequent priority player who has
  // 0 legal non-pass actions and has NOT enabled Hold Priority / Bluff Mode.
  for (let steps = 0; steps < MAX_SMART_AUTO_PASS_STEPS; steps += 1) {
    const rw = currentState.reactionWindow;
    if (
      !rw ||
      rw.pendingReaction ||
      currentState.pendingDeckChoice ||
      currentState.pendingHellChoice ||
      currentState.pendingModalChoice ||
      currentState.pendingTopDeckGuess ||
      currentState.pendingExitPrevention ||
      currentState.pendingDestructionReplacement
    ) {
      break;
    }
    const nextPriorityId = rw.priorityPlayerId;
    if (
      isHoldPriorityEnabled(currentState, nextPriorityId, options?.holdPriorityPlayerIds) ||
      hasLegalReactionAction(currentState, nextPriorityId, rw)
    ) {
      break;
    }
    const nextStep = stepSingleReactionPass(currentState, nextPriorityId);
    if (!nextStep.ok) break;
    currentState = nextStep.state;
    if (nextStep.logs?.length) combinedLogs.push(...nextStep.logs);
    if (nextStep.resolvedCard) resolvedCard = nextStep.resolvedCard;
    if (nextStep.pendingAction) pendingAction = nextStep.pendingAction;
  }

  return {
    ok: true,
    state: currentState,
    ...(resolvedCard ? { resolvedCard } : {}),
    ...(combinedLogs.length > 0 ? { logs: combinedLogs } : {}),
    ...(pendingAction ? { pendingAction } : {})
  };
}

/**
 * Evaluates an already-open Reaction Window (e.g. after `queueReactionCard`,
 * `dispatchTriggersForEvent`, or Host receiving a Guest `SYNC`) and auto-passes
 * the current priority player(s) if they have 0 legal non-pass actions and
 * Hold Priority / Bluff Mode is disabled.
 */
export function advanceSmartAutoPass(
  state: GameState,
  options?: Pick<ReactionPassOptions, 'holdPriorityPlayerIds'>
): {
  state: GameState;
  autoPassed: boolean;
  pendingAction?: ReactionWindow['pendingAction'];
  logs?: string[];
  resolvedCard?: string;
} {
  const rw = state.reactionWindow;
  if (
    !rw ||
    rw.pendingReaction ||
    state.pendingDeckChoice ||
    state.pendingHellChoice ||
    state.pendingModalChoice ||
    state.pendingTopDeckGuess ||
    state.pendingExitPrevention ||
    state.pendingDestructionReplacement
  ) {
    return { state, autoPassed: false };
  }
  const priorityId = rw.priorityPlayerId;
  // Deadlock safety guard: if priorityPlayerId is somehow stale/eliminated (not in playerOrder),
  // recover by resolving or advancing to the next surviving non-passed player.
  if (!priorityId || !state.playerOrder.includes(priorityId)) {
    const survivingOrder = getWindowPriorityOrder(state, rw).filter(id => state.playerOrder.includes(id));
    const survivingPassed = rw.passedPlayerIds.filter(id => state.playerOrder.includes(id));
    const recoveredPriority = survivingOrder.find(id => !survivingPassed.includes(id));
    if (!recoveredPriority) {
      const { reactionWindow: _rw, ...closedState } = state;
      const finalized = finalizeDeferredEffectDestroy(closedState, rw.pendingAction);
      return {
        state: finalized.state,
        autoPassed: true,
        ...(finalized.pendingAction ? { pendingAction: finalized.pendingAction } : {}),
        ...(finalized.logs ? { logs: finalized.logs } : {})
      };
    }
    const recoveredState: GameState = {
      ...state,
      reactionWindow: {
        ...rw,
        priorityOrder: survivingOrder,
        passedPlayerIds: survivingPassed,
        priorityPlayerId: recoveredPriority,
        revision: (rw.revision ?? 0) + 1
      }
    };
    const cascaded = advanceSmartAutoPass(recoveredState, options);
    return {
      ...cascaded,
      autoPassed: true
    };
  }
  if (
    isHoldPriorityEnabled(state, priorityId, options?.holdPriorityPlayerIds) ||
    hasLegalReactionAction(state, priorityId, rw)
  ) {
    return { state, autoPassed: false };
  }
  const passed = passReactionPriority(state, priorityId, options);
  if (!passed.ok) {
    return { state, autoPassed: false };
  }
  return {
    state: passed.state,
    autoPassed: true,
    ...(passed.pendingAction ? { pendingAction: passed.pendingAction } : {}),
    ...(passed.logs ? { logs: passed.logs } : {}),
    ...(passed.resolvedCard ? { resolvedCard: passed.resolvedCard } : {})
  };
}

/**
 * Authoritative Host re-evaluation of a Guest-opened Reaction Window after
 * canonical hidden zones and per-player `holdPriorityPlayerIds` have been restored.
 *
 * - For a brand-new root window (`chain.length === 0 && revision === 0`), Host
 *   NEVER trusts the Guest's local auto-pass guesses over redacted Host hands:
 *   Host re-evaluates `priorityOrder` from index 0 using canonical hands and
 *   synced `holdPriorityPlayerIds`.
 * - If Smart Auto-Pass skips every player, `reactionWindow` closes atomically
 *   (`closed: true`) and returns `pendingAction` so Host resolves and broadcasts
 *   the final post-action state in one transition.
 * - If any player pauses, `priorityPlayerId` is guaranteed to be a valid member
 *   of `state.playerOrder`, and `changed: true` signals Host to broadcast the
 *   authoritative window back to Guest so both clients agree 100%.
 */
export function reevaluateReactionWindowOnHost(
  state: GameState,
  options?: Pick<ReactionPassOptions, 'holdPriorityPlayerIds'>
): {
  state: GameState;
  changed: boolean;
  closed: boolean;
  pendingAction?: ReactionWindow['pendingAction'];
  logs?: string[];
  resolvedCard?: string;
} {
  const rw = state.reactionWindow;
  if (
    !rw ||
    rw.pendingReaction ||
    state.pendingDeckChoice ||
    state.pendingHellChoice ||
    state.pendingModalChoice ||
    state.pendingTopDeckGuess ||
    state.pendingExitPrevention ||
    state.pendingDestructionReplacement
  ) {
    return { state, changed: false, closed: false };
  }

  if ((rw.chain?.length ?? 0) === 0 && (rw.revision ?? 0) === 0) {
    const priorityOrder = getWindowPriorityOrder(state, rw).filter(id => state.playerOrder.includes(id));
    const autoPassedIds: string[] = [];
    let firstPausingPlayerId: string | null = null;
    for (const candidateId of priorityOrder) {
      const candidateWindow: ReactionWindow = {
        ...rw,
        rootTrigger: rw.rootTrigger ?? rw.trigger,
        priorityOrder,
        priorityPlayerId: candidateId,
        passedPlayerIds: autoPassedIds,
        rootTimingPassedPlayerIds: autoPassedIds
      };
      const shouldPause =
        isHoldPriorityEnabled(state, candidateId, options?.holdPriorityPlayerIds) ||
        hasLegalReactionAction(state, candidateId, candidateWindow);
      if (shouldPause) {
        firstPausingPlayerId = candidateId;
        break;
      }
      autoPassedIds.push(candidateId);
    }

    if (!firstPausingPlayerId) {
      const { reactionWindow: _reactionWindow, ...closedState } = state;
      const finalized = finalizeDeferredEffectDestroy(closedState, rw.pendingAction);
      return {
        state: finalized.state,
        changed: true,
        closed: true,
        ...(finalized.pendingAction ? { pendingAction: finalized.pendingAction } : {}),
        ...(finalized.logs ? { logs: finalized.logs } : {})
      };
    }

    const windowMutated =
      rw.priorityPlayerId !== firstPausingPlayerId ||
      rw.passedPlayerIds.length !== autoPassedIds.length ||
      rw.passedPlayerIds.some((id, idx) => id !== autoPassedIds[idx]);
    const nextWindow: ReactionWindow = {
      ...rw,
      rootTrigger: rw.rootTrigger ?? rw.trigger,
      priorityOrder,
      priorityPlayerId: firstPausingPlayerId,
      passedPlayerIds: autoPassedIds,
      rootTimingPassedPlayerIds: autoPassedIds,
      revision: windowMutated ? (rw.revision ?? 0) + 1 : (rw.revision ?? 0)
    };
    return {
      state: { ...state, reactionWindow: nextWindow },
      changed: windowMutated,
      closed: false
    };
  }

  const auto = advanceSmartAutoPass(state, options);
  return {
    state: auto.state,
    changed: auto.autoPassed,
    closed: !auto.state.reactionWindow,
    ...(auto.pendingAction ? { pendingAction: auto.pendingAction } : {}),
    ...(auto.logs ? { logs: auto.logs } : {}),
    ...(auto.resolvedCard ? { resolvedCard: auto.resolvedCard } : {})
  };
}

export function closeReactionWindowAfterResponse(state: GameState): GameState {
  if (!state.reactionWindow) return state;
  const { reactionWindow: _reactionWindow, ...closedState } = state;
  return closedState;
}

export function getEligibleReactionCards(state: GameState, playerId: string) {
  const player = state.players[playerId];
  if (!player || !state.reactionWindow) return [];
  return player.hand.filter(({ card }) => getReactionEligibility(state, playerId, card).eligible);
}

registerEffectDestructionReactionOpener((state, targetAvatar, actorId, sourceCardType, sourceCardSymbol) =>
  openReactionWindow(
    state,
    {
      type: 'AVATAR_WOULD_BE_DESTROYED',
      actorId,
      targetInstanceId: targetAvatar.instanceId,
      targetCardName: targetAvatar.card.name
    },
    {
      type: 'RESOLVE_EFFECT_DESTROY',
      actorId,
      targetAvatarId: targetAvatar.instanceId,
      ...(sourceCardType ? { sourceCardType } : {}),
      ...(sourceCardSymbol ? { sourceCardSymbol } : {})
    }
  )
);

registerPostEffectDestructionReactionOpener((state, destroyedAvatars, actorId) => {
  if (destroyedAvatars.length === 0) return state;
  const primary = destroyedAvatars[0];
  const destroyedControllerIds = [...new Set(destroyedAvatars.map(item => item.controllerId))];
  return openReactionWindow(state, {
    type: 'AVATAR_DESTROYED',
    actorId,
    targetInstanceId: primary.instanceId,
    targetCardName: primary.name,
    destroyedControllerIds,
    destroyedAvatars
  });
});
