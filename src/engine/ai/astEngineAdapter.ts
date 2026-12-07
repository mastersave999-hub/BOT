import { matchesCardName } from '../cardTextAdapter';
import { getOriginalOwnerId, getRemainingAvatarSlots, isHospitalRestrictedThisTurn, validateAvatarSummonRules } from '../gameRules';
import { canPayGenericGemCost, validateGenericGemPayment } from '../gemPayment';
import { isCardAbilitiesBlanked, recomputeContinuousEffects } from '../continuousEffects';
import { calculateEffectiveColor, calculateEffectiveCost, calculateEffectiveSymbol, calculateNetPower, cardMatchesName } from '../layers';
import { checkModificationEquip } from '../equipLegality';
import {
  resolveEffectPlan,
  type EffectCondition,
  type EffectCost,
  type EffectDefinition,
  type EffectPlan,
  type EffectResolution
} from '../effectResolver';
import type { AiEffectAst, AiEffectClause } from './effectAst';
import type { CardInstance, ContinuousPowerEffect, GameState } from '../types';

/**
 * Phase 9.2 — deterministic AST-to-engine adapter for ONE-SHOT effects.
 *
 * This module is a COMPILER, not a resolver: it translates a validated
 * `CompiledEffectAst` (Phase 9.1) into the engine's existing `EffectPlan`
 * structures and executes them exclusively through `resolveEffectPlan()` +
 * the `gameTransaction.ts` rollback. It never re-implements effect logic,
 * never mutates `GameState` directly, and never lets the AI pick
 * `instanceId`s — player-chosen targets and cost cards arrive only through
 * `AstAdapterContext` (fed by the pending-choice / target-selection pipeline).
 *
 * Fail-closed contract (Rule Book 3.2 pp.12-13 All-or-Nothing):
 * - Any AST that is not a fully supported `COMPILE_CANDIDATE` is rejected.
 * - Any clause without a verified deterministic mapping is rejected with an
 *   explicit reason so the caller routes to `beginManualOverride()`.
 * - Preflight validation runs across ALL clauses BEFORE any Cost is paid;
 *   execution itself is one atomic transaction, so a mid-plan failure rolls
 *   back to the original state with zero partial mutations.
 * - Continuous ONE-SHOT execution is out of scope: clauses that carry
 *   continuous effects are rejected here and must go through the Phase 9.3
 *   registration bridge (`registerAstContinuousEffects`) instead.
 */

type AstSelector = NonNullable<AiEffectClause['selector']>;
type AstEffect = AiEffectClause['effects'][number];

export const SUPPORTED_ONE_SHOT_AST_KINDS = [
  'draw_self',
  'draw_cards',
  'modify_power',
  'schedule_avatar_destruction',
  'set_power',
  'change_symbol',
  'change_name',
  'flip_life',
  'destroy_avatar',
  'bounce_avatar',
  'banish_avatar',
  'destroy_construct',
  'bounce_construct',
  'banish_construct',
  'return_to_deck',
  'sacrifice_avatar',
  'scout_cards',
  'mill_self',
  'mill_cards',
  'discard_cards',
  'set_avatar_rest',
  'blank_avatar_abilities',
  'cancel_pending_magic',
  'search_deck_to_hand',
  'search_deck_or_hell_to_hand',
  'recover_from_hell',
  'summon_from_hell',
  'summon_from_hand',
  'summon_from_deck',
  'grant_keyword',
  'change_control',
  'banish_from_hell',
  'search_deck',
  'return_to_hand',
  'send_to_dark_dimension',
  'create_token',
  'relocate_to_magic_zone',
  'schedule_delayed_self_summon',
  'swap_cost_power',
  'destroy_magic_or_land_card',
  'bounce_from_magic_zone',
  'suppress_ready_after_attack',
  'grant_destruction_shield',
  'grant_control_change_immunity',
  'schedule_delayed_removal',
  'cancel_attack',
  'cancel_chain_ability',
  'reveal_opponent_hand',
  'if_condition',
  'roll_dice',
  'declare_alternative_win',
  'guess_top_deck',
  'equip_modification',
  'modal_choice'
] as const;

export type SupportedOneShotAstKind = (typeof SUPPORTED_ONE_SHOT_AST_KINDS)[number];

const SUPPORTED_ONE_SHOT_KIND_SET = new Set<string>(SUPPORTED_ONE_SHOT_AST_KINDS);

const SUPPORTED_COST_KINDS = new Set<string>([
  'discard_from_hand',
  'sacrifice_avatar',
  'pay_gem',
  'mill',
  'banish',
  'flip_life',
  'destroy_avatar_in_magic_zone'
]);

export type AstAdapterFailureCode =
  | 'INVALID_ACTOR'
  | 'AST_NOT_COMPILE_CANDIDATE'
  | 'AST_HAS_UNRESOLVED_CLAUSES'
  | 'AST_HAS_UNSUPPORTED_REASONS'
  | 'CONTINUOUS_EFFECTS_ARE_PHASE_9_3'
  | 'ONCE_PER_TURN_NOT_TRACKED'
  | 'ALREADY_USED_THIS_TURN'
  | 'ABILITIES_BLANKED'
  | 'HOSPITAL_RESTRICTED'
  | 'WRONG_PHASE'
  | 'NOT_CONTROLLER'
  | 'CONDITION_NOT_MET'
  | 'INSUFFICIENT_COST'
  | 'UNSUPPORTED_EFFECT_KIND'
  | 'UNSUPPORTED_COST_KIND'
  | 'UNSUPPORTED_DURATION'
  | 'MISSING_TARGET_BINDING'
  | 'MISSING_COST_BINDING'
  | 'ILLEGAL_TARGET'
  | 'ILLEGAL_COST'
  | 'AMBIGUOUS_OPPONENT_CONDITION'
  | 'NO_LEGAL_TARGET'
  | 'AMBIGUOUS_SEARCH_REQUIRES_PLAYER_CHOICE'
  | 'PENDING_CHOICE_MUST_BE_FINAL_STEP'
  | 'EMPTY_PLAN'
  | 'ENGINE_REJECTED';

export type AstAdapterFailure = { ok: false; code: AstAdapterFailureCode; reason: string };

export interface AstAdapterContext {
  /** Player executing the effect; every Cost is paid by this player. */
  actorId: string;
  /** Instance of the card whose text produced the AST (source_avatar binding). */
  sourceInstanceId?: string;
  /** Instance bound to `event_subject` by the trigger pipeline, when present. */
  eventSubjectInstanceId?: string;
  /** Card type of the ability's source, matched against DESTRUCTION shield conditions. */
  sourceCardType?: string;
  /**
   * Player-chosen targets from the target-selection pipeline, consumed in
   * clause order. NEVER taken from the AI output.
   */
  selectedTargetIds?: string[];
  /**
   * Player-chosen cost cards (hand discards / sacrifices), consumed in clause
   * order. NEVER taken from the AI output.
   */
  costInstanceIds?: string[];
  /**
   * Player-chosen 0-based option index for `modal_choice` ("เลือกปฏิบัติ") when
   * `executeAllIf` is not active. NEVER taken from the AI output.
   */
  selectedModalOptionIndex?: number;
  /**
   * Player-rolled dice results (1..6 per die) from the interactive Dice Roller
   * for `roll_dice` ("ทอยลูกเต๋า") clauses.
   */
  diceRollResults?: number[];
}

export type AstAdapterResult =
  | { ok: true; plan: EffectPlan; /** True when execution ends in a pendingDeckChoice/pendingHellChoice. */ pendingChoiceRequired: boolean }
  | AstAdapterFailure;

export type AstExecutionResult = EffectResolution & { code?: AstAdapterFailureCode };

const ALL_ZONES = ['deck', 'hand', 'lifeDeck', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'] as const;
type ZoneName = (typeof ALL_ZONES)[number];

const fail = (code: AstAdapterFailureCode, reason: string): AstAdapterFailure => ({ ok: false, code, reason });

/** AD_MUA house Rule 2/3: eliminated players and their cards leave the game. */
export function survivingPlayerIds(state: GameState): string[] {
  const eliminated = new Set(state.eliminatedPlayerIds ?? []);
  return state.playerOrder.filter(id => !eliminated.has(id) && !!state.players[id]);
}

export function survivingOpponentIds(state: GameState, actorId: string): string[] {
  return survivingPlayerIds(state).filter(id => id !== actorId);
}

function zonesForSelector(selector: AstSelector | null | undefined): ZoneName[] {
  if (!selector || selector.zones.length === 0) return [...ALL_ZONES];
  const zones = new Set<ZoneName>();
  for (const label of selector.zones) {
    if (label === 'บนสนาม') { zones.add('avatarZone'); zones.add('constructZone'); zones.add('magicZone'); }
    else if (label === 'ในนรก') zones.add('hell');
    else if (label === 'ในมิติดำ') zones.add('darkDimension');
    else if (label === 'จาก Deck') zones.add('deck');
    else if (label === 'บนมือ') zones.add('hand');
    else if (label === 'LIFE') zones.add('lifeDeck');
    else if (label === 'Magic Zone') zones.add('magicZone');
    else if (label === 'Avatar Zone') zones.add('avatarZone');
    else if (label === 'Construct Zone') zones.add('constructZone');
  }
  return [...zones];
}

function selectorMatchesCard(card: CardInstance, selector: AstSelector | null | undefined): boolean {
  if (!selector) return true;
  if (selector.cardTypes.length > 0 && !selector.cardTypes.includes(card.card.type)) return false;
  if (selector.symbol !== undefined && !(calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(selector.symbol)) return false;
  if (selector.color !== undefined && card.card.color !== selector.color) return false;
  if (selector.cost && (selector.cost.comparison === 'at_most'
    ? card.card.cost > selector.cost.value
    : card.card.cost < selector.cost.value)) return false;
  if (selector.power) {
    const netPower = calculateNetPower(card);
    if (selector.power.comparison === 'at_most'
      ? netPower > selector.power.value
      : netPower < selector.power.value) return false;
  }
  if (selector.rested !== undefined && card.isRested !== selector.rested) return false;
  if (selector.keywords && selector.keywords.length > 0 && !selector.keywords.some(keyword =>
    (card.card.mainEffect ?? '').includes(keyword) ||
    (card.keywordGrants ?? []).some(grant => grant.keyword === keyword) ||
    (card.grantedKeywords ?? []).includes(keyword))) return false;
  const nameRefs = [
    ...(selector.name ? [selector.name] : []),
    ...(selector.alternateNames ?? [])
  ];
  if (nameRefs.length > 0 && !nameRefs.some(ref => matchesCardName(card.card.name, ref))) return false;
  return true;
}

/**
 * Translates an AST selector into the set of legal candidate instanceIds
 * against the CURRENT GameState. `controller: 'opponent'` spans every
 * surviving opponent (DUEL pair or 3-4 player AD_MUA).
 */
export function resolveSelectorCandidates(
  state: GameState,
  selector: AstSelector | null | undefined,
  actorId: string
): string[] {
  const controller = selector?.controller ?? 'either';
  const playerIds = controller === 'self' ? [actorId]
    : controller === 'opponent' ? survivingOpponentIds(state, actorId)
    : [actorId, ...survivingOpponentIds(state, actorId)];
  const zones = zonesForSelector(selector);
  const candidates: string[] = [];
  for (const playerId of playerIds) {
    const player = state.players[playerId];
    if (!player) continue;
    for (const zone of zones) {
      for (const card of player[zone]) {
        if (selectorMatchesCard(card, selector)) candidates.push(card.instanceId);
      }
    }
  }
  if (state.landMagicZone && (!selector || selector.zones.length === 0 ||
    selector.zones.includes('บนสนาม') || selector.zones.includes('Land Magic Zone'))) {
    const land = state.landMagicZone;
    const landOwnerAllowed = playerIds.includes(land.controllerId);
    if (landOwnerAllowed && selectorMatchesCard(land, selector)) {
      candidates.push(land.instanceId);
    }
  }
  return candidates;
}

/** Mirrors the engine's Avatar lookup: Avatar Zones plus relocated Magic-Zone Avatars. */
function findFieldAvatar(state: GameState, instanceId: string): { playerId: string; avatar: CardInstance } | undefined {
  for (const playerId of survivingPlayerIds(state)) {
    const avatar = state.players[playerId]?.avatarZone.find(item => item.instanceId === instanceId);
    if (avatar) return { playerId, avatar };
  }
  for (const playerId of survivingPlayerIds(state)) {
    const avatar = state.players[playerId]?.magicZone.find(item => item.instanceId === instanceId && item.card.type === 'Avatar');
    if (avatar) return { playerId, avatar };
  }
  return undefined;
}

function findCardAnywhere(state: GameState, instanceId: string): CardInstance | undefined {
  for (const playerId of survivingPlayerIds(state)) {
    const player = state.players[playerId];
    for (const zone of ALL_ZONES) {
      const found = player[zone].find(item => item.instanceId === instanceId);
      if (found) return found;
    }
  }
  return state.landMagicZone?.instanceId === instanceId ? state.landMagicZone : undefined;
}

function validateOneShotEffectSupported(effect: AstEffect): AstAdapterFailure | null {
  if (!SUPPORTED_ONE_SHOT_KIND_SET.has(effect.kind)) {
    return fail('UNSUPPORTED_EFFECT_KIND', `Effect kind "${effect.kind}" has no verified one-shot adapter mapping`);
  }
  if (effect.kind === 'if_condition') {
    for (const sub of effect.thenEffects) {
      const subFail = validateOneShotEffectSupported(sub);
      if (subFail) return subFail;
    }
    for (const sub of effect.elseEffects ?? []) {
      const subFail = validateOneShotEffectSupported(sub);
      if (subFail) return subFail;
    }
  }
  if (effect.kind === 'modal_choice') {
    if (!Array.isArray(effect.options) || effect.options.length < 2) {
      return fail('UNSUPPORTED_EFFECT_KIND', 'Modal choice requires at least 2 options');
    }
    for (const branch of effect.options) {
      for (const optClause of branch) {
        if (optClause.unresolved.length > 0) {
          return fail('AST_HAS_UNRESOLVED_CLAUSES', `Modal option "${optClause.sourceText}" has unresolved fragments`);
        }
        if (optClause.continuousEffects.length > 0 || optClause.timing?.mode === 'CONTINUOUS') {
          return fail('CONTINUOUS_EFFECTS_ARE_PHASE_9_3', `Modal option "${optClause.sourceText}" is continuous; one-shot only`);
        }
        if (optClause.effects.length === 0) {
          return fail('EMPTY_PLAN', `Modal option "${optClause.sourceText}" has no one-shot effect`);
        }
        if (optClause.cost && !SUPPORTED_COST_KINDS.has(optClause.cost.kind)) {
          return fail('UNSUPPORTED_COST_KIND', `Modal option cost kind "${optClause.cost.kind}" is unsupported`);
        }
        for (const sub of optClause.effects) {
          const subFail = validateOneShotEffectSupported(sub as AstEffect);
          if (subFail) return subFail;
        }
      }
    }
  }
  return null;
}

/** Static (state-independent) fail-closed preflight across every clause. */
function staticPreflightFailure(ast: AiEffectAst): AstAdapterFailure | null {
  if (ast.status !== 'COMPILE_CANDIDATE') {
    return fail('AST_NOT_COMPILE_CANDIDATE', `AST status "${ast.status}" is not executable; route to the Universal Manual Resolver`);
  }
  if (ast.unsupportedReasons.length > 0) {
    return fail('AST_HAS_UNSUPPORTED_REASONS', `Compiler reported unsupported reasons: ${ast.unsupportedReasons.join('; ')}`);
  }
  for (const clause of ast.clauses) {
    if (clause.unresolved.length > 0) {
      return fail('AST_HAS_UNRESOLVED_CLAUSES', `Clause "${clause.sourceText}" has unresolved fragments: ${clause.unresolved.join('; ')}`);
    }
    if (clause.continuousEffects.length > 0 || clause.timing?.mode === 'CONTINUOUS') {
      return fail('CONTINUOUS_EFFECTS_ARE_PHASE_9_3', `Clause "${clause.sourceText}" is a continuous effect; Phase 9.2 executes one-shot effects only`);
    }
    if (clause.timing?.frequency === 'ONCE_PER_TURN') {
      return fail('ONCE_PER_TURN_NOT_TRACKED', `Clause "${clause.sourceText}" is once per turn; the adapter cannot enforce the usage cap`);
    }
    if (clause.effects.length === 0) {
      return fail('EMPTY_PLAN', `Clause "${clause.sourceText}" has no one-shot effect to execute`);
    }
    for (const effect of clause.effects) {
      const unsupported = validateOneShotEffectSupported(effect);
      if (unsupported) return unsupported;
    }
    if (clause.cost && !SUPPORTED_COST_KINDS.has(clause.cost.kind)) {
      return fail('UNSUPPORTED_COST_KIND', `Cost kind "${clause.cost.kind}" cannot be compiled into an engine cost step`);
    }
  }
  return null;
}

/**
 * Resolves a condition's player scope. An opponent-scoped condition is
 * deterministic only when exactly one opponent survives (DUEL always, AD_MUA
 * with a single survivor); otherwise it fails closed.
 */
function conditionPlayerId(state: GameState, controller: 'self' | 'opponent', actorId: string): string | null {
  if (controller === 'self') return state.players[actorId] ? actorId : null;
  const opponents = survivingOpponentIds(state, actorId);
  return opponents.length === 1 ? opponents[0] : null;
}

function compileConditionList(
  state: GameState,
  rawConditions: AiEffectClause['conditions'],
  sourceText: string,
  actorId: string,
  sourceInstanceId?: string
): { ok: true; conditions: EffectCondition[] } | AstAdapterFailure {
  const conditions: EffectCondition[] = [];
  for (const condition of rawConditions) {
    const playerId = conditionPlayerId(state, condition.controller, actorId);
    if (!playerId) {
      return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${sourceText}" scopes a condition to "opponent" but ${survivingOpponentIds(state, actorId).length} surviving opponents make it ambiguous`);
    }
    if (condition.kind === 'avatar_name') {
      conditions.push({ kind: 'player_has_avatar', playerId, nameIncludes: condition.name.value, matching: condition.name.matching });
    } else if (condition.kind === 'avatar_symbol') {
      conditions.push({ kind: 'player_has_avatar_symbol', playerId, symbol: condition.symbol });
    } else if (condition.kind === 'avatar_color') {
      conditions.push({ kind: 'player_has_avatar_color', playerId, color: condition.color });
    } else if (condition.kind === 'hell_count') {
      conditions.push({
        kind: 'player_hell_count', playerId, minimum: condition.minimum,
        ...(condition.cardType ? { cardType: condition.cardType } : {}),
        ...(condition.nameIncludes ? { nameIncludes: condition.nameIncludes } : {}),
        ...(condition.matching ? { matching: condition.matching } : {}),
        ...(condition.uniqueNames ? { uniqueNames: true } : {})
      });
    } else if (condition.kind === 'zone_count') {
      conditions.push({ kind: 'player_zone_count', playerId, zone: condition.zone, comparison: condition.comparison, value: condition.value });
    } else if (condition.kind === 'construct_name') {
      conditions.push({ kind: 'player_has_construct', playerId, nameIncludes: condition.name.value, matching: condition.name.matching });
    } else if (condition.kind === 'face_up_life') {
      conditions.push({
        kind: 'face_up_life',
        playerId,
        comparison: condition.comparison,
        value: condition.value,
        ...(condition.moreThanOpponent ? { moreThanOpponent: true } : {})
      });
    } else if (condition.kind === 'power_threshold') {
      conditions.push({
        kind: 'power_threshold',
        playerId,
        target: condition.target ?? 'self',
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        comparison: condition.comparison,
        value: condition.value
      });
    } else if (condition.kind === 'cost_comparison') {
      conditions.push({
        kind: 'cost_comparison',
        playerId,
        ...(sourceInstanceId ? { sourceInstanceId } : {}),
        comparison: condition.comparison,
        ...(condition.value !== undefined ? { value: condition.value } : {})
      });
    } else {
      conditions.push({ kind: 'player_is_critical', playerId });
    }
  }
  return { ok: true, conditions };
}

function compileConditions(
  state: GameState,
  clause: AiEffectClause,
  actorId: string,
  sourceInstanceId?: string
): { ok: true; conditions: EffectCondition[] } | AstAdapterFailure {
  return compileConditionList(state, clause.conditions, clause.sourceText, actorId, sourceInstanceId);
}

function compileCostStep(
  state: GameState,
  clause: AiEffectClause,
  actorId: string,
  costQueue: string[],
  sourceInstanceId?: string
): { ok: true; costs: EffectCost[] } | AstAdapterFailure {
  const cost = clause.cost!;
  const selector = 'selector' in cost ? cost.selector ?? null : null;
  if (cost.kind === 'pay_gem') {
    const requiredAmount = cost.amount;
    if (costQueue.length === 0) {
      return fail('MISSING_COST_BINDING', `Clause "${clause.sourceText}" requires ${requiredAmount} GEM from hand but no cost cards were provided`);
    }
    const hand = state.players[actorId]?.hand ?? [];
    const eligibleIds = new Set(
      hand
        .filter(card => card.instanceId !== sourceInstanceId && (card.card.gem ?? 0) > 0 && selectorMatchesCard(card, selector))
        .map(card => card.instanceId)
    );
    const takenIds: string[] = [];
    let accumulated = 0;
    for (const id of costQueue) {
      const card = hand.find(item => item.instanceId === id);
      if (!card) {
        return fail('ILLEGAL_COST', `Clause "${clause.sourceText}" pays GEM with card ${id} that is not in ${actorId}'s hand`);
      }
      if (!eligibleIds.has(id)) {
        return fail('ILLEGAL_COST', `Cost card ${id} has GEM 0 or does not satisfy the clause selector`);
      }
      if (takenIds.includes(id)) {
        return fail('ILLEGAL_COST', `Duplicate GEM cost card ${id}`);
      }
      takenIds.push(id);
      accumulated += card.card.gem ?? 0;
      if (accumulated >= requiredAmount) break;
    }
    if (accumulated < requiredAmount) {
      return fail('MISSING_COST_BINDING', `Clause "${clause.sourceText}" requires ${requiredAmount} GEM but selected cards provide only ${accumulated}`);
    }
    const validation = validateGenericGemPayment(hand, takenIds, requiredAmount, eligibleIds);
    if (!validation.valid || (validation.effectiveSelectedIds?.length ?? 0) !== takenIds.length) {
      return fail('ILLEGAL_COST', `Clause "${clause.sourceText}" GEM payment is invalid or overpays beyond minimal coverage`);
    }
    costQueue.splice(0, takenIds.length);
    return { ok: true, costs: [{ kind: 'pay_gem', playerId: actorId, instanceIds: takenIds, requiredAmount }] };
  }
  if (cost.kind === 'mill') {
    const deck = state.players[actorId]?.deck ?? [];
    if (deck.length < cost.count) {
      return fail('INSUFFICIENT_COST', `Clause "${clause.sourceText}" mills ${cost.count} card(s) as Cost but Deck holds only ${deck.length}`);
    }
    return { ok: true, costs: [{ kind: 'mill', playerId: actorId, count: cost.count }] };
  }
  if (cost.kind === 'flip_life') {
    const player = state.players[actorId];
    if (!player) return fail('INVALID_ACTOR', `Actor ${actorId} does not exist`);
    if (cost.face === 'down' && player.isCritical) {
      return fail('INSUFFICIENT_COST', `Clause "${clause.sourceText}" cannot flip LIFE face-down while Critical`);
    }
    const eligible = player.lifeDeck.filter(card => cost.face === 'up' ? !card.isFaceUp : card.isFaceUp);
    if (eligible.length < cost.count) {
      return fail('INSUFFICIENT_COST', `Clause "${clause.sourceText}" requires flipping ${cost.count} LIFE card(s) as Cost`);
    }
    return { ok: true, costs: [{ kind: 'flip_life', playerId: actorId, face: cost.face, count: cost.count }] };
  }
  const isSelfBanish =
    cost.kind === 'banish' &&
    cost.count === 1 &&
    /เนรเทศ\s*(?:การ์ด|Avatar|Construct|Magic)\s*ใบนี้/.test(clause.sourceText.split(':')[0] ?? clause.sourceText);
  if (isSelfBanish) {
    if (!sourceInstanceId) {
      return fail('MISSING_COST_BINDING', `Clause "${clause.sourceText}" banishes itself as Cost but has no sourceInstanceId`);
    }
    const activatedFromHell = /สั่งใช้\s*จาก(?:ใน\s*)?นรก/.test(clause.sourceText);
    const selfCard = activatedFromHell
      ? state.players[actorId]?.hell.find(card => card.instanceId === sourceInstanceId)
      : findCardAnywhere(state, sourceInstanceId);
    if (!selfCard || selfCard.card.type === 'Life') {
      return fail('INSUFFICIENT_COST', `Clause "${clause.sourceText}" requires source card in ${activatedFromHell ? 'Hell' : 'play'} to banish as Cost`);
    }
    if (costQueue[0] === sourceInstanceId) {
      costQueue.splice(0, 1);
    }
    return { ok: true, costs: [{ kind: 'banish_cards', playerId: actorId, instanceIds: [sourceInstanceId] }] };
  }
  const count = 'count' in cost ? cost.count : 1;
  if (costQueue.length < count) {
    return fail('MISSING_COST_BINDING', `Clause "${clause.sourceText}" requires ${count} cost card(s) but the context provides only ${costQueue.length}`);
  }
  const ids = costQueue.splice(0, count);
  if (cost.kind === 'discard_from_hand') {
    const hand = state.players[actorId]?.hand ?? [];
    const selected = ids.map(id => hand.find(card => card.instanceId === id));
    if (selected.some(card => !card || card.instanceId === sourceInstanceId)) {
      return fail('ILLEGAL_COST', `Clause "${clause.sourceText}" discards a card that is not in ${actorId}'s hand`);
    }
    for (const card of selected as CardInstance[]) {
      if (!selectorMatchesCard(card, selector)) {
        return fail('ILLEGAL_COST', `Cost card ${card.instanceId} does not satisfy the clause selector`);
      }
    }
    return { ok: true, costs: [{ kind: 'discard_from_hand', playerId: actorId, instanceIds: ids }] };
  }
  if (cost.kind === 'sacrifice_avatar') {
    const avatarZone = state.players[actorId]?.avatarZone ?? [];
    const selected = ids.map(id => avatarZone.find(card => card.instanceId === id));
    if (selected.some(card => !card || card.card.type !== 'Avatar' || card.controllerId !== actorId)) {
      return fail('ILLEGAL_COST', `Clause "${clause.sourceText}" sacrifices an Avatar ${actorId} does not control`);
    }
    for (const card of selected as CardInstance[]) {
      if (!selectorMatchesCard(card, selector)) {
        return fail('ILLEGAL_COST', `Cost card ${card.instanceId} does not satisfy the clause selector`);
      }
    }
    return { ok: true, costs: ids.map(instanceId => ({ kind: 'sacrifice_avatar' as const, playerId: actorId, instanceId })) };
  }
  if (cost.kind === 'banish') {
    const banishSelector: AstSelector = selector
      ? { ...selector, controller: 'self' }
      : { controller: 'self', cardTypes: [], zones: ['ในนรก'] };
    const candidates = new Set(resolveSelectorCandidates(state, banishSelector, actorId));
    if (ids.some(id => !candidates.has(id)) || new Set(ids).size !== ids.length) {
      return fail('ILLEGAL_COST', `Clause "${clause.sourceText}" banishes an ineligible card as Cost`);
    }
    return { ok: true, costs: [{ kind: 'banish_cards', playerId: actorId, instanceIds: ids }] };
  }
  if (cost.kind === 'destroy_avatar_in_magic_zone') {
    const magicZone = state.players[actorId]?.magicZone ?? [];
    const selected = ids.map(id => magicZone.find(card => card.instanceId === id && card.card.type === 'Avatar'));
    if (selected.some(card => !card)) {
      return fail('ILLEGAL_COST', `Clause "${clause.sourceText}" destroys an Avatar not in ${actorId}'s Magic Zone`);
    }
    for (const card of selected as CardInstance[]) {
      if (!selectorMatchesCard(card, selector)) {
        return fail('ILLEGAL_COST', `Cost card ${card.instanceId} does not satisfy the clause selector`);
      }
    }
    return { ok: true, costs: ids.map(instanceId => ({ kind: 'destroy_avatar_in_magic_zone' as const, playerId: actorId, instanceId })) };
  }
  return fail('UNSUPPORTED_COST_KIND', `Cost kind "${(cost as { kind: string }).kind}" cannot be compiled into an engine cost step`);
}

type AstDuration = 'END_OF_BATTLE' | 'END_OF_TURN' | 'NEXT_DRAW_PHASE' | 'PERMANENT';

function expiresAtFor(duration: AstDuration): 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE' {
  return duration === 'NEXT_DRAW_PHASE' ? 'DRAW_PHASE' : duration === 'END_OF_BATTLE' ? 'END_OF_BATTLE' : 'END_OF_TURN';
}

type EffectStepResult =
  | { ok: true; effect?: EffectDefinition; effects?: EffectDefinition[]; pendingChoice?: boolean }
  | AstAdapterFailure;

function findAttachedHostAvatarId(state: GameState, sourceInstanceId?: string): string | undefined {
  if (!sourceInstanceId) return undefined;
  for (const pid of survivingPlayerIds(state)) {
    const player = state.players[pid];
    if (!player) continue;
    for (const host of player.avatarZone) {
      if (host.attachedInstances.some(attached => attached.instanceId === sourceInstanceId)) {
        return host.instanceId;
      }
    }
  }
  return undefined;
}

function isAoeAvatarTarget(target: string): target is 'all_opponent_avatars' | 'all_own_avatars' | 'all_avatars' {
  return target === 'all_opponent_avatars' || target === 'all_own_avatars' || target === 'all_avatars';
}

function resolveAoeAvatarTargets(
  state: GameState,
  actorId: string,
  target: 'all_opponent_avatars' | 'all_own_avatars' | 'all_avatars',
  candidates: string[] | null
): string[] {
  const playerIds = target === 'all_own_avatars'
    ? [actorId]
    : target === 'all_opponent_avatars'
      ? survivingOpponentIds(state, actorId)
      : survivingPlayerIds(state);
  const candidateSet = candidates ? new Set(candidates) : null;
  const result: string[] = [];
  for (const pid of playerIds) {
    const player = state.players[pid];
    if (!player) continue;
    for (const card of player.avatarZone) {
      if (!candidateSet || candidateSet.has(card.instanceId)) result.push(card.instanceId);
    }
    for (const card of player.magicZone) {
      if (card.card.type === 'Avatar' && (!candidateSet || candidateSet.has(card.instanceId))) {
        result.push(card.instanceId);
      }
    }
  }
  return result;
}

function takeTargets(queue: string[], count: number, clause: AiEffectClause): { ok: true; ids: string[] } | AstAdapterFailure {
  if (queue.length < count) {
    return fail('MISSING_TARGET_BINDING', `Clause "${clause.sourceText}" requires ${count} player-selected target(s) but the context provides only ${queue.length}`);
  }
  return { ok: true, ids: queue.splice(0, count) };
}

function takeSelectedAvatarTarget(
  queue: string[],
  clause: AiEffectClause,
  sharedAvatarTarget?: { id?: string; freshlySummoned?: boolean }
): { ok: true; targetId: string } | AstAdapterFailure {
  if (sharedAvatarTarget?.id) {
    return { ok: true, targetId: sharedAvatarTarget.id };
  }
  const ids = takeTargets(queue, 1, clause);
  if (ids.ok === false) return ids;
  if (sharedAvatarTarget) sharedAvatarTarget.id = ids.ids[0];
  return { ok: true, targetId: ids.ids[0] };
}

function requireInCandidates(ids: string[], candidates: string[] | null, clause: AiEffectClause): AstAdapterFailure | null {
  if (!candidates) return null;
  for (const id of ids) {
    if (!candidates.includes(id)) {
      return fail('ILLEGAL_TARGET', `Target ${id} is not a legal candidate for clause "${clause.sourceText}"`);
    }
  }
  return null;
}

function validateAvatarTarget(state: GameState, targetId: string, clause: AiEffectClause, candidates: string[] | null): AstAdapterFailure | null {
  if (!findFieldAvatar(state, targetId)) {
    return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${clause.sourceText}" is not an Avatar on a surviving player's field`);
  }
  return requireInCandidates([targetId], candidates, clause);
}

function compileEffectStep(
  state: GameState,
  clause: AiEffectClause,
  effect: AstEffect,
  actorId: string,
  context: AstAdapterContext,
  targetQueue: string[],
  candidates: string[] | null,
  sharedAvatarTarget?: { id?: string; freshlySummoned?: boolean }
): EffectStepResult {
  const label = clause.sourceText;
  switch (effect.kind) {
    case 'draw_self': {
      const deckCount = (state.players[actorId]?.deck ?? []).filter(card => card.card.type !== 'Life').length;
      const drawCount = effect.fillHandTo !== undefined
        ? effect.fillHandTo - (state.players[actorId]?.hand ?? []).filter(c => c.instanceId !== context.sourceInstanceId).length
        : effect.count;
      if (drawCount <= 0 && effect.fillHandTo !== undefined) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" draws up to ${effect.fillHandTo} cards in hand but hand already has at least ${effect.fillHandTo}`);
      }
      if (deckCount < drawCount) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" draws ${drawCount} but the Deck holds only ${deckCount} drawable card(s)`);
      }
      return { ok: true, effect: { kind: 'draw', playerId: actorId, count: drawCount } };
    }
    case 'draw_cards': {
      const targetPlayerId = conditionPlayerId(state, effect.player, actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" draws for "${effect.player}" but surviving opponents are ambiguous`);
      }
      const deckCount = (state.players[targetPlayerId]?.deck ?? []).filter(card => card.card.type !== 'Life').length;
      const drawCount = effect.fillHandTo !== undefined
        ? effect.fillHandTo - (state.players[targetPlayerId]?.hand ?? []).filter(c => c.instanceId !== context.sourceInstanceId).length
        : effect.count;
      if (drawCount <= 0 && effect.fillHandTo !== undefined) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" draws up to ${effect.fillHandTo} cards in hand but hand already has at least ${effect.fillHandTo}`);
      }
      if (deckCount < drawCount) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" draws ${drawCount} but Deck holds only ${deckCount} drawable card(s)`);
      }
      return { ok: true, effect: { kind: 'draw', playerId: targetPlayerId, count: drawCount } };
    }
    case 'mill_self':
      return { ok: true, effect: { kind: 'mill', playerId: actorId, count: effect.count } };
    case 'mill_cards': {
      const targetPlayerId = conditionPlayerId(state, effect.player, actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" mills "${effect.player}" but surviving opponents are ambiguous`);
      }
      return { ok: true, effect: { kind: 'mill', playerId: targetPlayerId, count: effect.count } };
    }
    case 'modify_power':
    case 'set_power':
    case 'change_symbol':
    case 'change_name': {
      const makeStatEffect = (targetId: string): EffectDefinition => {
        if (effect.kind === 'modify_power') {
          let resolvedScale: { playerId: string; everyN: number; cardType?: string; nameIncludes?: string; uniqueNames?: boolean } | undefined;
          if (effect.scalePerHellCards) {
            const scalePid = conditionPlayerId(state, effect.scalePerHellCards.controller, actorId);
            if (scalePid) {
              resolvedScale = {
                playerId: scalePid,
                everyN: effect.scalePerHellCards.everyN ?? 1,
                ...(effect.scalePerHellCards.cardType ? { cardType: effect.scalePerHellCards.cardType } : {}),
                ...(effect.scalePerHellCards.nameIncludes ? { nameIncludes: effect.scalePerHellCards.nameIncludes } : {}),
                ...(effect.scalePerHellCards.uniqueNames ? { uniqueNames: true } : {})
              };
            }
          }
          return effect.duration === 'PERMANENT'
            ? { kind: 'modify_power', targetId, amount: effect.amount, permanent: true, ...(resolvedScale ? { scalePerHellCards: resolvedScale } : {}) }
            : { kind: 'modify_power', targetId, amount: effect.amount,
              layer: effect.duration === 'END_OF_BATTLE' ? 4 : 1,
              expiresAt: expiresAtFor(effect.duration),
              ...(resolvedScale ? { scalePerHellCards: resolvedScale } : {}) };
        }
        if (effect.kind === 'set_power') {
          return {
            kind: 'set_power', targetId, value: effect.value,
            layer: effect.duration === 'END_OF_BATTLE' ? 4 : 1,
            expiresAt: expiresAtFor(effect.duration)
          };
        }
        if (effect.kind === 'change_name') {
          return effect.duration === 'PERMANENT'
            ? { kind: 'change_name', targetId, name: effect.newName, layer: 1, permanent: true }
            : { kind: 'change_name', targetId, name: effect.newName, layer: 1, expiresAt: expiresAtFor(effect.duration) };
        }
        return {
          kind: 'change_symbol', targetId, symbol: effect.symbol,
          ...(effect.nullify ? { nullify: true } : {}),
          layer: 1, expiresAt: expiresAtFor(effect.duration)
        };
      };
      if (effect.target === 'summoned_avatar') {
        if (!sharedAvatarTarget?.id) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" modifies summoned Avatar POWER without a prior summon target`);
        }
        return { ok: true, effect: makeStatEffect(sharedAvatarTarget.id) };
      }
      if (isAoeAvatarTarget(effect.target)) {
        const aoeTargets = resolveAoeAvatarTargets(state, actorId, effect.target, candidates);
        if (aoeTargets.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no matching Avatar for ${effect.target}`);
        }
        return { ok: true, effects: aoeTargets.map(makeStatEffect) };
      }
      const bound = bindSelectedOrSourceTarget(clause, effect, context, targetQueue, candidates, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      if (!(sharedAvatarTarget?.freshlySummoned && sharedAvatarTarget.id === bound.targetId)) {
        const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
        if (invalid) return invalid;
      }
      return { ok: true, effect: makeStatEffect(bound.targetId) };
    }
    case 'destroy_avatar':
    case 'bounce_avatar':
    case 'banish_avatar': {
      if (effect.target === 'attached_host') {
        const hostId = findAttachedHostAvatarId(state, context.sourceInstanceId);
        if (!hostId) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" targets the attached host Avatar but none is attached`);
        }
        return { ok: true, effect: { kind: effect.kind, targetId: hostId } };
      }
      if (isAoeAvatarTarget(effect.target)) {
        const aoeTargets = resolveAoeAvatarTargets(state, actorId, effect.target, candidates);
        if (aoeTargets.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no matching Avatar for ${effect.target}`);
        }
        return { ok: true, effects: aoeTargets.map(targetId => ({ kind: effect.kind, targetId })) };
      }
      if (effect.target === 'selected_avatar' && effect.count !== undefined && effect.count > 1) {
        if (candidates && candidates.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
        }
        const minCount = effect.upTo ? 1 : effect.count;
        if (!effect.upTo && candidates && candidates.length < minCount) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" requires ${minCount} targets but only ${candidates.length} legal candidate(s) exist`);
        }
        const desiredCount = effect.upTo
          ? Math.max(1, Math.min(effect.count, targetQueue.length))
          : effect.count;
        const picked = takeTargets(targetQueue, desiredCount, clause);
        if (picked.ok === false) return picked;
        if (new Set(picked.ids).size !== picked.ids.length) {
          return fail('ILLEGAL_TARGET', `Clause "${label}" requires distinct Avatar targets`);
        }
        for (const id of picked.ids) {
          const invalid = validateAvatarTarget(state, id, clause, candidates);
          if (invalid) return invalid;
        }
        return { ok: true, effects: picked.ids.map(targetId => ({ kind: effect.kind, targetId })) };
      }
      let targetId: string;
      if (effect.target === 'event_subject') {
        if (!context.eventSubjectInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" targets the event subject but the context has no eventSubjectInstanceId`);
        }
        targetId = context.eventSubjectInstanceId;
      } else {
        if (candidates && candidates.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
        }
        const bound = takeSelectedAvatarTarget(targetQueue, clause, sharedAvatarTarget);
        if (bound.ok === false) return bound;
        targetId = bound.targetId;
      }
      const invalid = validateAvatarTarget(state, targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: effect.kind, targetId } };
    }
    case 'destroy_construct':
    case 'bounce_construct':
    case 'banish_construct': {
      if (candidates && candidates.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
      }
      const ids = takeTargets(targetQueue, 1, clause);
      if (ids.ok === false) return ids;
      const targetId = ids.ids[0];
      const found = survivingPlayerIds(state).some(playerId =>
        state.players[playerId].constructZone.some(card => card.instanceId === targetId));
      if (!found) {
        return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" is not a Construct on a surviving player's field`);
      }
      const illegal = requireInCandidates([targetId], candidates, clause);
      if (illegal) return illegal;
      return { ok: true, effect: { kind: effect.kind, targetId } };
    }
    case 'return_to_deck': {
      if (effect.target === 'opponent_hand_reveal') {
        const oppId = conditionPlayerId(state, 'opponent', actorId);
        if (!oppId) {
          return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" reveals opponent hand card but surviving opponents are ambiguous`);
        }
        const oppHand = state.players[oppId]?.hand ?? [];
        const clauseDrawsForOpp = clause.effects.some(
          other => other.kind === 'draw_cards' && other.player === 'opponent' && other.count > 0
        );
        if (oppHand.length === 0 && !clauseDrawsForOpp) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" requires opponent to have at least 1 card in hand`);
        }
        const sourceCardName = (context.sourceInstanceId ? findCardAnywhere(state, context.sourceInstanceId)?.card.name : undefined) ?? clause.sourceText;
        if (targetQueue.length > 0) {
          const picked = targetQueue.shift()!;
          return {
            ok: true,
            effect: {
              kind: 'return_to_deck',
              instanceIds: [picked],
              position: effect.position,
              opponentHandReveal: { playerId: oppId, sourceCardName }
            }
          };
        }
        return {
          ok: true,
          pendingChoice: oppHand.length > 1 || (oppHand.length + (clauseDrawsForOpp ? 1 : 0)) > 1,
          effect: {
            kind: 'return_to_deck',
            instanceIds: [],
            position: effect.position,
            opponentHandReveal: { playerId: oppId, sourceCardName }
          }
        };
      }
      if (effect.target === 'random_opponent_hand') {
        const oppId = conditionPlayerId(state, 'opponent', actorId);
        if (!oppId) {
          return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" returns cards from opponent hand but surviving opponents are ambiguous`);
        }
        const oppHand = state.players[oppId]?.hand ?? [];
        if (oppHand.length < effect.count) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" needs ${effect.count} card(s) in opponent hand but found ${oppHand.length}`);
        }
        const pool = [...oppHand];
        let seed = `${state.id}:${state.turnNumber}:${state.eventLog.length}:random-hand-to-deck:${oppId}`
          .split('')
          .reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 2166136261);
        const pickedIds: string[] = [];
        for (let k = 0; k < effect.count; k += 1) {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          const idx = seed % pool.length;
          pickedIds.push(pool.splice(idx, 1)[0].instanceId);
        }
        return { ok: true, effect: { kind: 'return_to_deck', instanceIds: pickedIds, position: effect.position } };
      }
      if (effect.target === 'source_card') {
        if (!context.sourceInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" returns the source card to Deck but the context has no sourceInstanceId`);
        }
        const sourceCard = findCardAnywhere(state, context.sourceInstanceId);
        if (!sourceCard || sourceCard.card.type === 'Life') {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" cannot find the source card in any surviving player's zone`);
        }
        return { ok: true, effect: { kind: 'return_to_deck', instanceIds: [sourceCard.instanceId], position: effect.position } };
      }
      if (candidates && candidates.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
      }
      const ids = takeTargets(targetQueue, effect.count, clause);
      if (ids.ok === false) return ids;
      const cards = ids.ids.map(id => findCardAnywhere(state, id));
      if (cards.some(card => !card)) {
        return fail('ILLEGAL_TARGET', `Clause "${label}" returns a card that does not exist in any surviving player's zone`);
      }
      if (cards.some(card => card!.card.type === 'Life')) {
        return fail('ILLEGAL_TARGET', `Clause "${label}" cannot return LIFE cards to the Main Deck`);
      }
      const owners = new Set((cards as CardInstance[]).map(card => getOriginalOwnerId(card)));
      if (owners.size !== 1) {
        return fail('ILLEGAL_TARGET', `Clause "${label}" returns cards to a single owner's Deck`);
      }
      const illegal = requireInCandidates(ids.ids, candidates, clause);
      if (illegal) return illegal;
      return { ok: true, effect: { kind: 'return_to_deck', instanceIds: ids.ids, position: effect.position } };
    }
    case 'scout_cards': {
      const deck = state.players[actorId]?.deck ?? [];
      if (!effect.destination) {
        // Deterministic AUTO: look at the top cards, then shuffle them back.
        return { ok: true, effect: { kind: 'scout_cards', playerId: actorId, count: effect.count, selectionMin: 0, selectionMax: 0 } };
      }
      const maxSelect = effect.selectionMax ?? effect.count;
      if (maxSelect > deck.length) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" scouts ${maxSelect} card(s) but the Deck holds only ${deck.length}`);
      }
      return { ok: true, pendingChoice: true, effect: {
        kind: 'scout_cards', playerId: actorId, count: effect.count,
        destination: effect.destination,
        ...(effect.deckPosition ? { deckPosition: effect.deckPosition } : {}),
        selectionMin: effect.selectionMin ?? 0,
        selectionMax: maxSelect,
        ...(effect.unselectedDeckPosition ? { unselectedDeckPosition: effect.unselectedDeckPosition } : {}),
        ...(effect.topOrderAllowed || (effect.destination === 'deck' && effect.deckPosition === 'top') ? { topOrderAllowed: true } : {}),
        ...(effect.bottomOrderAllowed ? { bottomOrderAllowed: true } : {})
      } };
    }
    case 'search_deck_to_hand': {
      const deck = state.players[actorId]?.deck ?? [];
      const matches = deck.filter(card => card.card.type === effect.cardType && matchesCardName(card.card.name, effect.name));
      if (matches.length < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" searches for ${effect.count} "${effect.name.value}" but the Deck holds ${matches.length} match(es)`);
      }
      if (matches.length > effect.count) {
        return fail('AMBIGUOUS_SEARCH_REQUIRES_PLAYER_CHOICE', `Clause "${label}" matches ${matches.length} cards for ${effect.count} slot(s); route through the Deck-search pending choice (Universal Manual Resolver) instead of letting the AI pick`);
      }
      // Rule Book 3.2: a Deck search ALWAYS shuffles the Deck afterwards,
      // regardless of what the AST claims.
      return { ok: true, effect: {
        kind: 'search_to_hand', playerId: actorId,
        instanceIds: matches.map(card => card.instanceId),
        name: effect.name.value, matching: effect.name.matching,
        cardType: effect.cardType, shuffle: true
      } };
    }
    case 'search_deck_or_hell_to_hand': {
      if (effect.count !== 1) {
        return fail('UNSUPPORTED_EFFECT_KIND', `Clause "${label}": the engine's deterministic Deck-or-Hell search resolves exactly one card; count ${effect.count} is not supported`);
      }
      const player = state.players[actorId];
      const matches = (card: CardInstance) => card.card.type === effect.cardType && matchesCardName(card.card.name, effect.name);
      if (!player || ![...player.deck, ...player.hell].some(matches)) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no "${effect.name.value}" in Deck or Hell`);
      }
      return { ok: true, effect: {
        kind: 'search_deck_or_hell_to_hand', playerId: actorId,
        name: effect.name.value, matching: effect.name.matching,
        cardType: effect.cardType, count: 1
      } };
    }
    case 'recover_from_hell': {
      const targetPlayerId = conditionPlayerId(state, effect.player ?? 'self', actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" targets an opponent's Hell but multiple opponents are alive`);
      }
      const hell = state.players[targetPlayerId]?.hell ?? [];
      const references = effect.name ? [effect.name, ...(effect.alternateNames ?? [])] : [];
      const matches = hell.filter(card => card.card.type !== 'Life' &&
        (!effect.cardType || effect.cardType === 'ANY' || card.card.type === effect.cardType) &&
        (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (references.length === 0 || references.some(reference => matchesCardName(card.card.name, reference))));
      if (matches.length < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" recovers ${effect.count} card(s) but Hell holds ${matches.length} match(es)`);
      }
      const names = references.length ? { names: references.map(reference => ({ value: reference.value, matching: reference.matching })) } : {};
      const shared = {
        destination: effect.destination,
        ...(effect.cardType ? { cardType: effect.cardType } : {}),
        ...(effect.magicSubtype ? { magicSubtype: effect.magicSubtype } : {}),
        ...(effect.color ? { color: effect.color } : {}),
        ...(effect.symbol ? { symbol: effect.symbol } : {}),
        ...(effect.costAtLeast !== undefined ? { costAtLeast: effect.costAtLeast } : {}),
        ...(effect.costAtMost !== undefined ? { costAtMost: effect.costAtMost } : {}),
        ...(effect.hospitalRestrict ? { hospitalRestrict: true } : {}),
        ...names
      };
      const matchIds = new Set(matches.map(card => card.instanceId));
      const queuedSlice = targetQueue.slice(0, effect.count);
      if (queuedSlice.length === effect.count &&
        new Set(queuedSlice).size === effect.count &&
        queuedSlice.every(id => matchIds.has(id))) {
        const chosenIds = targetQueue.splice(0, effect.count);
        return { ok: true, effect: {
          kind: 'recover_from_hell', playerId: targetPlayerId, count: effect.count,
          instanceIds: chosenIds, ...shared
        } };
      }
      if (matches.length === effect.count) {
        // Deterministic: Hell holds exactly the requested number of matches.
        return { ok: true, effect: {
          kind: 'recover_from_hell', playerId: targetPlayerId, count: effect.count,
          instanceIds: matches.map(card => card.instanceId), ...shared
        } };
      }
      // Ambiguous: the existing pendingHellChoice pipeline lets the player choose.
      return { ok: true, pendingChoice: true, effect: {
        kind: 'recover_from_hell', playerId: targetPlayerId, count: effect.count,
        instanceIds: [], ...shared
      } };
    }
    case 'banish_from_hell': {
      const targetPlayerId = conditionPlayerId(state, effect.player ?? 'self', actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" targets an opponent's Hell but multiple opponents are alive`);
      }
      const hell = state.players[targetPlayerId]?.hell ?? [];
      const references = effect.name ? [effect.name, ...(effect.alternateNames ?? [])] : [];
      const matches = hell.filter(card => card.card.type !== 'Life' &&
        (!effect.cardType || effect.cardType === 'ANY' || card.card.type === effect.cardType) &&
        (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (references.length === 0 || references.some(reference => matchesCardName(card.card.name, reference))));
      if (matches.length < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" banishes ${effect.count} card(s) from Hell but Hell holds ${matches.length} match(es)`);
      }
      const names = references.length ? { names: references.map(reference => ({ value: reference.value, matching: reference.matching })) } : {};
      const shared = {
        ...(effect.cardType ? { cardType: effect.cardType } : {}),
        ...(effect.magicSubtype ? { magicSubtype: effect.magicSubtype } : {}),
        ...(effect.color ? { color: effect.color } : {}),
        ...(effect.symbol ? { symbol: effect.symbol } : {}),
        ...(effect.costAtLeast !== undefined ? { costAtLeast: effect.costAtLeast } : {}),
        ...(effect.costAtMost !== undefined ? { costAtMost: effect.costAtMost } : {}),
        ...names
      };
      const matchIds = new Set(matches.map(card => card.instanceId));
      const queuedSlice = targetQueue.slice(0, effect.count);
      if (queuedSlice.length === effect.count &&
        new Set(queuedSlice).size === effect.count &&
        queuedSlice.every(id => matchIds.has(id))) {
        const chosenIds = targetQueue.splice(0, effect.count);
        return { ok: true, effect: {
          kind: 'banish_from_hell', playerId: targetPlayerId, count: effect.count,
          instanceIds: chosenIds, ...shared
        } };
      }
      if (matches.length === effect.count) {
        return { ok: true, effect: {
          kind: 'banish_from_hell', playerId: targetPlayerId, count: effect.count,
          instanceIds: matches.map(card => card.instanceId), ...shared
        } };
      }
      return { ok: true, pendingChoice: true, effect: {
        kind: 'banish_from_hell', playerId: targetPlayerId, count: effect.count,
        instanceIds: [], ...shared
      } };
    }
    case 'search_deck': {
      const deck = state.players[actorId]?.deck ?? [];
      const matches = deck.filter(card => card.card.type !== 'Life' &&
        (!effect.cardType || card.card.type === effect.cardType) &&
        (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.name || matchesCardName(card.card.name, effect.name)) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost));
      if (matches.length < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" searches for ${effect.count} card(s) but Deck holds ${matches.length} match(es)`);
      }
      const shared = {
        ...(effect.cardType ? { cardType: effect.cardType } : {}),
        ...(effect.magicSubtype ? { magicSubtype: effect.magicSubtype } : {}),
        ...(effect.name ? { name: { value: effect.name.value, matching: effect.name.matching } } : {}),
        ...(effect.color ? { color: effect.color } : {}),
        ...(effect.symbol ? { symbol: effect.symbol } : {}),
        ...(effect.costAtLeast !== undefined ? { costAtLeast: effect.costAtLeast } : {}),
        ...(effect.costAtMost !== undefined ? { costAtMost: effect.costAtMost } : {})
      };
      if (matches.length === effect.count) {
        return { ok: true, effect: {
          kind: 'search_deck', playerId: actorId, count: effect.count,
          instanceIds: matches.map(card => card.instanceId), ...shared
        } };
      }
      return { ok: true, pendingChoice: true, effect: {
        kind: 'search_deck', playerId: actorId, count: effect.count,
        instanceIds: [], ...shared
      } };
    }
    case 'summon_from_hell': {
      const actor = state.players[actorId];
      const freedBySacrifice = clause.cost?.kind === 'sacrifice_avatar' ? clause.cost.count : 0;
      if (!actor || (getRemainingAvatarSlots(actor) + freedBySacrifice) < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" cannot summon from Hell because Avatar Zone is full`);
      }
      if (effect.target === 'source_card') {
        if (!context.sourceInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" summons the source Avatar from Hell but has no sourceInstanceId`);
        }
        const sourceCard = actor.hell.find(card => card.instanceId === context.sourceInstanceId && card.card.type === 'Avatar');
        if (!sourceCard ||
          /Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(sourceCard.card.mainEffect ?? '') ||
          validateAvatarSummonRules(state, actorId, sourceCard, { fromZone: 'hell' }) !== null) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" cannot summon source Avatar from Hell`);
        }
        if (sharedAvatarTarget) {
          sharedAvatarTarget.id = sourceCard.instanceId;
          sharedAvatarTarget.freshlySummoned = true;
        }
        return { ok: true, effect: {
          kind: 'summon_from_hell', playerId: actorId, instanceId: sourceCard.instanceId,
          rested: effect.rested, cardType: 'Avatar'
        } };
      }
      const references = effect.name ? [effect.name, ...(effect.alternateNames ?? [])] : [];
      const matches = actor.hell.filter(card => card.card.type === 'Avatar' &&
        (references.length === 0 || references.some(reference => matchesCardName(card.card.name, reference))) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.textBoxIncludes || (card.card.mainEffect ?? '').includes(effect.textBoxIncludes)) &&
        (effect.powerAtMost === undefined || card.card.power <= effect.powerAtMost) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '') &&
        validateAvatarSummonRules(state, actorId, card, { fromZone: 'hell' }) === null);
      if (matches.length < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" summons ${effect.count} Avatar(s) but Hell holds ${matches.length} legal match(es)`);
      }
      const filters = {
        ...(references.length ? { names: references.map(reference => ({ value: reference.value, matching: reference.matching })) } : {}),
        ...(effect.color ? { color: effect.color } : {}),
        ...(effect.symbol ? { symbol: effect.symbol } : {}),
        ...(effect.textBoxIncludes ? { textBoxIncludes: effect.textBoxIncludes } : {}),
        ...(effect.powerAtMost !== undefined ? { powerAtMost: effect.powerAtMost } : {}),
        ...(effect.costAtLeast !== undefined ? { costAtLeast: effect.costAtLeast } : {}),
        ...(effect.costAtMost !== undefined ? { costAtMost: effect.costAtMost } : {})
      };
      const matchIds = new Set(matches.map(card => card.instanceId));
      if (targetQueue.length >= 1 && matchIds.has(targetQueue[0])) {
        const chosenId = targetQueue.splice(0, 1)[0];
        if (sharedAvatarTarget) {
          sharedAvatarTarget.id = chosenId;
          sharedAvatarTarget.freshlySummoned = true;
        }
        return { ok: true, effect: {
          kind: 'summon_from_hell', playerId: actorId, instanceId: chosenId,
          rested: effect.rested, cardType: 'Avatar', ...filters
        } };
      }
      if (matches.length === effect.count) {
        if (sharedAvatarTarget) {
          sharedAvatarTarget.id = matches[0].instanceId;
          sharedAvatarTarget.freshlySummoned = true;
        }
        return { ok: true, effect: {
          kind: 'summon_from_hell', playerId: actorId, instanceId: matches[0].instanceId,
          rested: effect.rested, cardType: 'Avatar', ...filters
        } };
      }
      return { ok: true, pendingChoice: true, effect: {
        kind: 'summon_from_hell', playerId: actorId, instanceId: '',
        rested: effect.rested, cardType: 'Avatar', ...filters
      } };
    }
    case 'return_to_hand': {
      let targetId: string;
      if (effect.target === 'source_avatar') {
        if (!context.sourceInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" targets the source Avatar but the context has no sourceInstanceId`);
        }
        targetId = context.sourceInstanceId;
      } else {
        if (candidates && candidates.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
        }
        const ids = takeTargets(targetQueue, 1, clause);
        if (ids.ok === false) return ids;
        targetId = ids.ids[0];
      }
      if (effect.target === 'selected_avatar') {
        const invalid = validateAvatarTarget(state, targetId, clause, candidates);
        if (invalid) return invalid;
      } else {
        const card = findCardAnywhere(state, targetId);
        if (!card || card.card.type === 'Life') {
          return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" is not a legal card to return to hand`);
        }
        if (effect.target === 'selected_construct' && !survivingPlayerIds(state).some(pid => state.players[pid].constructZone.some(c => c.instanceId === targetId))) {
          return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" is not a Construct on the field`);
        }
        const illegal = requireInCandidates([targetId], candidates, clause);
        if (illegal) return illegal;
      }
      return { ok: true, effect: { kind: 'return_to_hand', targetId } };
    }
    case 'send_to_dark_dimension': {
      let targetId: string;
      if (effect.target === 'source_avatar') {
        if (!context.sourceInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" targets the source Avatar but the context has no sourceInstanceId`);
        }
        targetId = context.sourceInstanceId;
      } else if (effect.target === 'event_subject') {
        if (!context.eventSubjectInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" targets the event subject but the context has no eventSubjectInstanceId`);
        }
        targetId = context.eventSubjectInstanceId;
      } else {
        if (candidates && candidates.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
        }
        const ids = takeTargets(targetQueue, 1, clause);
        if (ids.ok === false) return ids;
        targetId = ids.ids[0];
      }
      if (effect.target === 'selected_avatar' || effect.target === 'event_subject') {
        const card = findCardAnywhere(state, targetId);
        if (!card || card.card.type === 'Life') {
          return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" does not exist`);
        }
        if (effect.target === 'selected_avatar' && (!clause.selector || !clause.selector.zones.includes('ในนรก')) && !findFieldAvatar(state, targetId)) {
          return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" is not an Avatar on a surviving player's field`);
        }
        const illegal = requireInCandidates([targetId], candidates, clause);
        if (illegal) return illegal;
      } else {
        const card = findCardAnywhere(state, targetId);
        if (!card || card.card.type === 'Life') {
          return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" is not a legal card to send to Dark Dimension`);
        }
        const illegal = requireInCandidates([targetId], candidates, clause);
        if (illegal) return illegal;
      }
      return { ok: true, effect: { kind: 'send_to_dark_dimension', targetId } };
    }
    case 'create_token': {
      const player = state.players[actorId];
      if (!player || player.avatarZone.length + effect.count > 6) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" creates ${effect.count} Token(s) but Avatar Zone has no space`);
      }
      return { ok: true, effect: {
        kind: 'create_token',
        playerId: actorId,
        count: effect.count,
        name: effect.name,
        power: effect.power,
        color: effect.color,
        ...(effect.symbol ? { symbol: effect.symbol } : {}),
        ...(effect.rested !== undefined ? { rested: effect.rested } : {})
      } };
    }
    case 'if_condition': {
      const compiledConds = compileConditionList(state, effect.conditions, label, actorId, context.sourceInstanceId);
      if (compiledConds.ok === false) return compiledConds;
      const passed = compiledConds.conditions.every(c => evaluateEffectConditionAgainstState(state, c));
      const branch = passed ? effect.thenEffects : (effect.elseEffects ?? []);
      const compiledBranch: EffectDefinition[] = [];
      let pendingChoice = false;
      for (const sub of branch) {
        const subResult = compileEffectStep(state, clause, sub as AstEffect, actorId, context, targetQueue, candidates, sharedAvatarTarget);
        if (subResult.ok === false) return subResult;
        if (subResult.pendingChoice) pendingChoice = true;
        if (subResult.effects) compiledBranch.push(...subResult.effects);
        else if (subResult.effect) compiledBranch.push(subResult.effect);
      }
      return {
        ok: true,
        ...(pendingChoice ? { pendingChoice: true } : {}),
        effect: {
          kind: 'if_condition',
          conditions: compiledConds.conditions,
          thenEffects: passed ? compiledBranch : [],
          elseEffects: passed ? [] : compiledBranch
        }
      };
    }
    case 'grant_keyword': {
      if (effect.target === 'all_opponent_avatars') {
        const oppTargets = resolveAoeAvatarTargets(state, actorId, 'all_opponent_avatars', candidates);
        if (oppTargets.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no opponent Avatar to grant keyword`);
        }
        return {
          ok: true,
          effects: oppTargets.map(targetId => ({
            kind: 'grant_keyword' as const, targetId, playerId: actorId, keyword: effect.keyword,
            ...(effect.expiresAtTurnNumberOffset ? { expiresAtTurnNumberOffset: effect.expiresAtTurnNumberOffset } : {})
          }))
        };
      }
      let targetId: string;
      if (effect.target === 'all_own_avatars') {
        targetId = '';
      } else if (effect.target === 'source_avatar') {
        if (!context.sourceInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" targets the source Avatar but the context has no sourceInstanceId`);
        }
        targetId = context.sourceInstanceId;
      } else {
        if (candidates && candidates.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
        }
        const bound = takeSelectedAvatarTarget(targetQueue, clause, sharedAvatarTarget);
        if (bound.ok === false) return bound;
        targetId = bound.targetId;
        const invalid = validateAvatarTarget(state, targetId, clause, candidates);
        if (invalid) return invalid;
      }
      return { ok: true, effect: {
        kind: 'grant_keyword', targetId, playerId: actorId, keyword: effect.keyword,
        ...(effect.expiresAtTurnNumberOffset ? { expiresAtTurnNumberOffset: effect.expiresAtTurnNumberOffset } : {})
      } };
    }
    case 'change_control': {
      if (candidates && candidates.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
      }
      const bound = takeSelectedAvatarTarget(targetQueue, clause, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      const targetId = bound.targetId;
      const found = findFieldAvatar(state, targetId);
      if (!found) {
        return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" is not an Avatar on a surviving player's Avatar Zone`);
      }
      const illegal = requireInCandidates([targetId], candidates, clause);
      if (illegal) return illegal;
      if (found.avatar.controllerId === actorId) {
        return fail('ILLEGAL_TARGET', `Clause "${label}" cannot take control of an Avatar ${actorId} already controls`);
      }
      if (effect.duration === 'PERMANENT') {
        return { ok: true, effect: { kind: 'change_avatar_control', targetId, controllerId: actorId } };
      }
      if (effect.duration === 'END_OF_TURN') {
        return { ok: true, effect: { kind: 'change_avatar_control_temporary', targetId, controllerId: actorId } };
      }
      return fail('UNSUPPORTED_DURATION', `Clause "${label}" control-change duration ${effect.duration} has no verified engine mapping`);
    }
    case 'flip_life': {
      const targetPlayerId = conditionPlayerId(state, effect.player, actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" flips LIFE for "${effect.player}" but surviving opponents are ambiguous`);
      }
      const player = state.players[targetPlayerId];
      if (!player) return fail('INVALID_ACTOR', `Target player ${targetPlayerId} does not exist`);
      if (effect.face === 'down' && player.isCritical && !effect.allowWhileCritical) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" cannot flip LIFE face-down while Critical`);
      }
      const eligible = player.lifeDeck.filter(card => effect.face === 'up' ? !card.isFaceUp : card.isFaceUp);
      if (eligible.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no eligible LIFE card to flip ${effect.face}`);
      }
      return {
        ok: true,
        effect: {
          kind: 'flip_life',
          playerId: targetPlayerId,
          face: effect.face,
          count: Math.min(effect.count, eligible.length),
          ...(effect.allowWhileCritical ? { allowWhileCritical: true } : {}),
          ...(effect.random ? { random: true } : {})
        }
      };
    }
    case 'sacrifice_avatar': {
      const bound = bindSelectedOrSourceTarget(clause, effect, context, targetQueue, candidates);
      if (bound.ok === false) return bound;
      const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: 'sacrifice_avatar', targetId: bound.targetId } };
    }
    case 'schedule_avatar_destruction': {
      const bound = bindSelectedOrSourceTarget(clause, effect, context, targetQueue, candidates);
      if (bound.ok === false) return bound;
      const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: 'schedule_avatar_destruction', targetId: bound.targetId, playerId: actorId } };
    }
    case 'discard_cards': {
      const targetPlayerId = conditionPlayerId(state, effect.player, actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" discards from "${effect.player}" but surviving opponents are ambiguous`);
      }
      const hand = state.players[targetPlayerId]?.hand ?? [];
      const eligibleHand = hand.filter(c => c.instanceId !== context.sourceInstanceId);
      if (eligibleHand.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" requires discarding from hand but hand is empty`);
      }
      let instanceIds: string[] | undefined;
      if (effect.player === 'self' && !effect.random && eligibleHand.length > effect.count) {
        const ids = takeTargets(targetQueue, effect.count, clause);
        if (ids.ok === false) return ids;
        const handSet = new Set(eligibleHand.map(c => c.instanceId));
        if (ids.ids.some(id => !handSet.has(id)) || new Set(ids.ids).size !== ids.ids.length) {
          return fail('ILLEGAL_TARGET', `Selected discard cards are not legal cards in ${actorId}'s hand`);
        }
        instanceIds = ids.ids;
      }
      return {
        ok: true,
        effect: {
          kind: 'discard_cards',
          playerId: targetPlayerId,
          count: effect.count,
          ...(effect.random !== undefined ? { random: effect.random } : {}),
          ...(instanceIds ? { instanceIds } : {})
        }
      };
    }
    case 'roll_dice': {
      const rolls = context.diceRollResults;
      const needed = effect.count ?? 1;
      if (!rolls || rolls.length < needed || rolls.slice(0, needed).some(r => !Number.isInteger(r) || r < 1 || r > 6)) {
        return fail('MISSING_TARGET_BINDING', `Clause "${label}" requires rolling ${needed} die/dice first`);
      }
      const resolvedSubEffects = resolveRollDiceSubEffects(effect, rolls.slice(0, needed));
      const compiledEffects: EffectDefinition[] = [];
      let pendingChoice = false;
      for (const sub of resolvedSubEffects) {
        const subResult = compileEffectStep(state, clause, sub, actorId, context, targetQueue, candidates, sharedAvatarTarget);
        if (subResult.ok === false) return subResult;
        if (subResult.pendingChoice) pendingChoice = true;
        if (subResult.effects) compiledEffects.push(...subResult.effects);
        else if (subResult.effect) compiledEffects.push(subResult.effect);
      }
      return {
        ok: true,
        ...(pendingChoice ? { pendingChoice: true } : {}),
        effects: compiledEffects
      };
    }
    case 'set_avatar_rest': {
      const toggleExtra = effect.toggle ? { toggle: true } : {};
      if (effect.target === 'all_avatars_except_attacker') {
        const attackerId = state.battleContext?.attackerInstanceId ?? context.eventSubjectInstanceId;
        const aoeTargets = resolveAoeAvatarTargets(state, actorId, 'all_avatars', candidates)
          .filter(id => id !== attackerId);
        if (aoeTargets.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no non-attacker Avatar on field`);
        }
        return {
          ok: true,
          effects: aoeTargets.map(targetId => ({
            kind: 'set_avatar_rest' as const,
            targetId,
            rested: effect.rested,
            ...toggleExtra
          }))
        };
      }
      if (isAoeAvatarTarget(effect.target)) {
        const aoeTargets = resolveAoeAvatarTargets(state, actorId, effect.target, candidates);
        if (aoeTargets.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no matching Avatar for ${effect.target}`);
        }
        return {
          ok: true,
          effects: aoeTargets.map(targetId => ({
            kind: 'set_avatar_rest' as const,
            targetId,
            rested: effect.rested,
            ...toggleExtra
          }))
        };
      }
      const bound = bindSelectedOrSourceTarget(clause, effect, context, targetQueue, candidates, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: 'set_avatar_rest', targetId: bound.targetId, rested: effect.rested, ...toggleExtra } };
    }
    case 'blank_avatar_abilities': {
      if (effect.target === 'all_field') {
        return { ok: true, effect: { kind: 'blank_avatar_abilities', targetScope: 'ALL_FIELD' } };
      }
      if (candidates && candidates.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
      }
      const bound = takeSelectedAvatarTarget(targetQueue, clause, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      const targetId = bound.targetId;
      const invalid = validateAvatarTarget(state, targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: 'blank_avatar_abilities', targetScope: 'SINGLE', targetId } };
    }
    case 'summon_from_hand': {
      const player = state.players[actorId];
      if (!player || getRemainingAvatarSlots(player) <= 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" summons from hand but Avatar Zone has no open slot`);
      }
      const matches = player.hand.filter(card =>
        card.card.type === 'Avatar' &&
        card.instanceId !== context.sourceInstanceId &&
        (!effect.name || matchesCardName(card.card.name, effect.name)) &&
        (!effect.symbol || (card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.color || card.card.color === effect.color) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (effect.powerAtMost === undefined || card.card.power <= effect.powerAtMost)
      );
      if (matches.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no eligible Avatar in hand to summon`);
      }
      let targetId: string;
      if (matches.length === 1) {
        targetId = matches[0].instanceId;
      } else {
        const ids = takeTargets(targetQueue, 1, clause);
        if (ids.ok === false) return ids;
        targetId = ids.ids[0];
        if (!matches.some(c => c.instanceId === targetId)) {
          return fail('ILLEGAL_TARGET', `Selected hand card ${targetId} does not match summon_from_hand filter`);
        }
      }
      if (sharedAvatarTarget) {
        sharedAvatarTarget.id = targetId;
        sharedAvatarTarget.freshlySummoned = true;
      }
      return {
        ok: true,
        effect: {
          kind: 'summon_from_hand',
          playerId: actorId,
          instanceId: targetId,
          ...(effect.rested ? { rested: true } : {})
        }
      };
    }
    case 'summon_from_deck': {
      const player = state.players[actorId];
      if (!player || getRemainingAvatarSlots(player) <= 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" summons from Deck but Avatar Zone has no open slot`);
      }
      const matches = player.deck.filter(card =>
        card.card.type === 'Avatar' &&
        (!effect.name || matchesCardName(card.card.name, effect.name)) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.color || card.card.color === effect.color) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (effect.powerAtMost === undefined || card.card.power <= effect.powerAtMost) &&
        validateAvatarSummonRules(state, actorId, card, { fromZone: 'deck' }) === null
      );
      if (matches.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no eligible Avatar in Deck to summon`);
      }
      let targetId: string;
      if (matches.length === 1) {
        targetId = matches[0].instanceId;
      } else {
        const ids = takeTargets(targetQueue, 1, clause);
        if (ids.ok === false) return ids;
        targetId = ids.ids[0];
        if (!matches.some(c => c.instanceId === targetId)) {
          return fail('ILLEGAL_TARGET', `Selected deck card ${targetId} does not match summon_from_deck filter`);
        }
      }
      if (sharedAvatarTarget) {
        sharedAvatarTarget.id = targetId;
        sharedAvatarTarget.freshlySummoned = true;
      }
      return {
        ok: true,
        effect: {
          kind: 'summon_from_deck',
          playerId: actorId,
          instanceId: targetId,
          ...(effect.name ? { nameIncludes: effect.name.value } : {})
        }
      };
    }
    case 'cancel_pending_magic':
      return { ok: true, effect: { kind: 'cancel_pending_magic' } };
    case 'schedule_delayed_removal': {
      let targetId: string;
      if (effect.target === 'source_avatar') {
        if (!context.sourceInstanceId) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" schedules delayed removal on source Avatar without sourceInstanceId`);
        }
        targetId = context.sourceInstanceId;
      } else if (effect.target === 'attached_host') {
        const hostId = findAttachedHostAvatarId(state, context.sourceInstanceId);
        if (!hostId) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" targets the attached host Avatar but none is attached`);
        }
        targetId = hostId;
      } else if (effect.target === 'summoned_avatar') {
        if (!sharedAvatarTarget?.id) {
          return fail('MISSING_TARGET_BINDING', `Clause "${label}" schedules delayed removal for summoned Avatar but no summon target was bound`);
        }
        targetId = sharedAvatarTarget.id;
      } else {
        if (candidates && candidates.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
        }
        const bound = takeSelectedAvatarTarget(targetQueue, clause, sharedAvatarTarget);
        if (bound.ok === false) return bound;
        targetId = bound.targetId;
        if (!(sharedAvatarTarget?.freshlySummoned && sharedAvatarTarget.id === targetId)) {
          const invalid = validateAvatarTarget(state, targetId, clause, candidates);
          if (invalid) return invalid;
        }
      }
      return {
        ok: true,
        effect: {
          kind: 'schedule_delayed_removal',
          playerId: actorId,
          instanceId: targetId,
          zone: 'avatarZone',
          action: effect.action,
          timing: effect.timing ?? 'END_OF_CURRENT_TURN'
        }
      };
    }
    case 'cancel_attack': {
      const pending = state.reactionWindow?.pendingAction;
      const isBattlePending = pending?.type === 'START_ATTACK' || pending?.type === 'RESOLVE_COMBAT' || pending?.type === 'RESOLVE_LIFE_ATTACK';
      if (!state.battleContext && !isBattlePending) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" requires an active attack to cancel`);
      }
      return { ok: true, effect: { kind: 'cancel_attack' } };
    }
    case 'cancel_chain_ability': {
      if (!state.reactionWindow) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" requires an active reaction window / chain to cancel`);
      }
      const targetPlayerId = effect.player === 'opponent' ? conditionPlayerId(state, 'opponent', actorId) : null;
      return {
        ok: true,
        effect: {
          kind: 'cancel_chain_ability',
          targetScope: effect.targetScope ?? 'ANY_ABILITY',
          ...(targetPlayerId ? { playerId: targetPlayerId } : {})
        }
      };
    }
    case 'reveal_opponent_hand': {
      const targetPlayerId = conditionPlayerId(state, 'opponent', actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" reveals opponent hand but surviving opponents are ambiguous`);
      }
      return { ok: true, effect: { kind: 'reveal_opponent_hand', viewerId: actorId, targetPlayerId } };
    }
    case 'declare_alternative_win': {
      const winnerId = conditionPlayerId(state, effect.winner ?? 'self', actorId);
      if (!winnerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" declares win for "${effect.winner}" but surviving opponents are ambiguous`);
      }
      return { ok: true, effect: { kind: 'declare_alternative_win', winnerId, reason: effect.reason } };
    }
    case 'equip_modification': {
      if (!context.sourceInstanceId) {
        return fail('MISSING_TARGET_BINDING', `Clause "${label}" equips the source Modification Magic without a sourceInstanceId binding`);
      }
      const legalHosts = legalModificationHostIds(state, actorId, context.sourceInstanceId, effect);
      if (legalHosts.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal Avatar host matching equip restrictions`);
      }
      let targetAvatarId: string | undefined;
      if (targetQueue.length > 0) {
        const picked = targetQueue.shift()!;
        if (!legalHosts.includes(picked)) {
          return fail('ILLEGAL_TARGET', `Selected host ${picked} does not satisfy Modification Magic equip restrictions`);
        }
        targetAvatarId = picked;
      } else if (legalHosts.length === 1) {
        targetAvatarId = legalHosts[0];
      } else {
        return fail('MISSING_TARGET_BINDING', `Clause "${label}" requires selecting 1 legal Avatar host (${legalHosts.length} available)`);
      }
      return {
        ok: true,
        effect: {
          kind: 'equip_modification',
          playerId: actorId,
          sourceInstanceId: context.sourceInstanceId,
          targetAvatarId,
          ...(effect.countsAsModificationMagic ? { countsAsModificationMagic: true } : {})
        }
      };
    }
    case 'guess_top_deck': {
      const targetPlayerId = conditionPlayerId(state, effect.player ?? 'opponent', actorId);
      if (!targetPlayerId) {
        return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${label}" guesses top deck of "${effect.player}" but surviving opponents are ambiguous`);
      }
      const onMatchEffects: EffectDefinition[] = [];
      for (const sub of effect.onMatchEffects ?? []) {
        const compiled = compileEffectStep(state, clause, sub as AstEffect, actorId, context, targetQueue, candidates, sharedAvatarTarget);
        if (compiled.ok === false) return compiled;
        if (compiled.effects) onMatchEffects.push(...compiled.effects);
        else if (compiled.effect) onMatchEffects.push(compiled.effect);
      }
      const onMissEffects: EffectDefinition[] = [];
      for (const sub of effect.onMissEffects ?? []) {
        const compiled = compileEffectStep(state, clause, sub as AstEffect, actorId, context, targetQueue, candidates, sharedAvatarTarget);
        if (compiled.ok === false) return compiled;
        if (compiled.effects) onMissEffects.push(...compiled.effects);
        else if (compiled.effect) onMissEffects.push(compiled.effect);
      }
      const hasDeckCards = (state.players[targetPlayerId]?.deck.length ?? 0) > 0;
      return {
        ok: true,
        ...(hasDeckCards ? { pendingChoice: true } : {}),
        effect: {
          kind: 'guess_top_deck',
          casterPlayerId: actorId,
          targetPlayerId,
          ...(context.sourceInstanceId ? { sourceInstanceId: context.sourceInstanceId } : {}),
          scoutCount: effect.scoutCount ?? 1,
          onMatchEffects,
          onMissEffects
        }
      };
    }
    case 'relocate_to_magic_zone': {
      const bound = bindSelectedOrSourceTarget(clause, effect, context, targetQueue, candidates, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: 'relocate_avatar_to_magic_zone', targetId: bound.targetId, controllerId: actorId } };
    }
    case 'schedule_delayed_self_summon': {
      if (!context.sourceInstanceId) {
        return fail('MISSING_TARGET_BINDING', `Clause "${label}" schedules delayed self summon without sourceInstanceId`);
      }
      return { ok: true, effect: { kind: 'schedule_delayed_summon', targetId: context.sourceInstanceId, playerId: actorId } };
    }
    case 'swap_cost_power': {
      if (effect.target !== 'selected_avatar' || effect.duration !== 'END_OF_BATTLE') {
        return fail('UNSUPPORTED_DURATION', `Clause "${label}" swap_cost_power only supports selected_avatar until END_OF_BATTLE`);
      }
      if (candidates && candidates.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate for its selector`);
      }
      const bound = takeSelectedAvatarTarget(targetQueue, clause, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      const targetId = bound.targetId;
      const invalid = validateAvatarTarget(state, targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: 'swap_cost_and_power', targetId, expiresAt: 'END_OF_BATTLE' } };
    }
    case 'destroy_magic_or_land_card':
      return { ok: true, effect: { kind: 'destroy_magic_or_land_card', actorId } };
    case 'bounce_from_magic_zone': {
      if (candidates && candidates.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal candidate in Magic Zone`);
      }
      const ids = takeTargets(targetQueue, 1, clause);
      if (ids.ok === false) return ids;
      const targetId = ids.ids[0];
      return { ok: true, effect: { kind: 'bounce_avatar_from_magic_zone', targetId, actorId } };
    }
    case 'suppress_ready_after_attack': {
      if (!context.sourceInstanceId) {
        return fail('MISSING_TARGET_BINDING', `Clause "${label}" requires sourceInstanceId`);
      }
      return { ok: true, effect: { kind: 'suppress_ready_after_attack', targetId: context.sourceInstanceId } };
    }
    case 'grant_destruction_shield': {
      const targetMode = effect.target ?? 'source_avatar';
      const combatExtra = effect.combatOnly ? { combatOnly: true } : {};
      if (targetMode === 'all_own_avatars') {
        const ownTargets = resolveAoeAvatarTargets(state, actorId, 'all_own_avatars', candidates);
        if (ownTargets.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no own Avatar on field`);
        }
        return {
          ok: true,
          effects: ownTargets.map(targetId => ({
            kind: 'grant_destruction_shield' as const,
            targetId,
            ...(effect.attackerPowerLessThan !== undefined ? { attackerPowerLessThan: effect.attackerPowerLessThan } : {}),
            ...(effect.sourceCardType ? { sourceCardType: effect.sourceCardType } : {}),
            ...combatExtra
          }))
        };
      }
      if (targetMode === 'selected_construct') {
        if (candidates && candidates.length === 0) {
          return fail('NO_LEGAL_TARGET', `Clause "${label}" has no legal Construct candidate`);
        }
        const ids = takeTargets(targetQueue, 1, clause);
        if (ids.ok === false) return ids;
        const targetId = ids.ids[0];
        const exists = survivingPlayerIds(state).some(pid => state.players[pid]?.constructZone.some(c => c.instanceId === targetId));
        if (!exists) {
          return fail('ILLEGAL_TARGET', `Target ${targetId} for clause "${label}" is not a Construct on a surviving player's field`);
        }
        const illegal = requireInCandidates([targetId], candidates, clause);
        if (illegal) return illegal;
        return {
          ok: true,
          effect: {
            kind: 'grant_destruction_shield',
            targetId,
            ...(effect.attackerPowerLessThan !== undefined ? { attackerPowerLessThan: effect.attackerPowerLessThan } : {}),
            ...(effect.sourceCardType ? { sourceCardType: effect.sourceCardType } : {}),
            ...combatExtra
          }
        };
      }
      const bound = bindSelectedOrSourceTarget(clause, { target: targetMode }, context, targetQueue, candidates, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
      if (invalid) return invalid;
      return {
        ok: true,
        effect: {
          kind: 'grant_destruction_shield',
          targetId: bound.targetId,
          ...(effect.attackerPowerLessThan !== undefined ? { attackerPowerLessThan: effect.attackerPowerLessThan } : {}),
          ...(effect.sourceCardType ? { sourceCardType: effect.sourceCardType } : {}),
          ...combatExtra
        }
      };
    }
    case 'grant_control_change_immunity': {
      const targetMode = effect.target ?? 'source_avatar';
      const bound = bindSelectedOrSourceTarget(clause, { target: targetMode }, context, targetQueue, candidates, sharedAvatarTarget);
      if (bound.ok === false) return bound;
      const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: 'grant_control_change_immunity', targetId: bound.targetId } };
    }
    default:
      return fail('UNSUPPORTED_EFFECT_KIND', `Effect kind "${(effect as { kind: string }).kind}" has no verified one-shot adapter mapping`);
  }
}

function bindSelectedOrSourceTarget(
  clause: AiEffectClause,
  effect: { target: string },
  context: AstAdapterContext,
  targetQueue: string[],
  candidates: string[] | null,
  sharedAvatarTarget?: { id?: string; freshlySummoned?: boolean }
): { ok: true; targetId: string } | AstAdapterFailure {
  if (effect.target === 'source_avatar') {
    if (!context.sourceInstanceId) {
      return fail('MISSING_TARGET_BINDING', `Clause "${clause.sourceText}" targets the source Avatar but the context has no sourceInstanceId`);
    }
    return { ok: true, targetId: context.sourceInstanceId };
  }
  if (candidates && candidates.length === 0) {
    return fail('NO_LEGAL_TARGET', `Clause "${clause.sourceText}" has no legal candidate for its selector`);
  }
  return takeSelectedAvatarTarget(targetQueue, clause, sharedAvatarTarget);
}

type ModalEffectAst = Extract<AstEffect, { kind: 'modal_choice' }>;

function evaluateExecuteAllFlag(
  state: GameState,
  effect: ModalEffectAst,
  sourceText: string,
  actorId: string
): { ok: true; executeAll: boolean } | AstAdapterFailure {
  if (!effect.executeAllIf) return { ok: true, executeAll: false };
  const compiled = compileConditionList(state, [effect.executeAllIf], sourceText, actorId);
  if (compiled.ok === false) return compiled;
  return {
    ok: true,
    executeAll: compiled.conditions.every(c => evaluateEffectConditionAgainstState(state, c))
  };
}

function compileClauseBodyIntoPlan(
  state: GameState,
  clause: AiEffectClause,
  actorId: string,
  context: AstAdapterContext,
  targetQueue: string[],
  costQueue: string[],
  conditions: EffectCondition[],
  costs: EffectCost[],
  effects: EffectDefinition[],
  sequence: NonNullable<EffectPlan['sequence']>,
  stateFlags: { pendingChoiceRequired: boolean }
): AstAdapterFailure | null {
  const compiledConditions = compileConditions(state, clause, actorId, context.sourceInstanceId);
  if (compiledConditions.ok === false) return compiledConditions;
  conditions.push(...compiledConditions.conditions);

  const selector = clause.selector ?? null;
  const candidates = selector ? resolveSelectorCandidates(state, selector, actorId) : null;

  if (clause.cost) {
    if (stateFlags.pendingChoiceRequired) {
      return fail('PENDING_CHOICE_MUST_BE_FINAL_STEP', `Clause "${clause.sourceText}" cannot pay a cost after a pending player choice`);
    }
    const compiledCosts = compileCostStep(state, clause, actorId, costQueue, context.sourceInstanceId);
    if (compiledCosts.ok === false) return compiledCosts;
    for (const cost of compiledCosts.costs) {
      costs.push(cost);
      sequence.push({ kind: 'cost', cost });
    }
  }

  const sharedAvatarTarget: { id?: string; freshlySummoned?: boolean } = {};

  for (const effect of clause.effects) {
    if (effect.kind === 'modal_choice') {
      const execFlag = evaluateExecuteAllFlag(state, effect, clause.sourceText, actorId);
      if (execFlag.ok === false) return execFlag;
      const dummyAst: AiEffectAst = {
        status: 'COMPILE_CANDIDATE',
        printId: 'MODAL_EVAL',
        clauses: [clause],
        unsupportedReasons: []
      };
      const branchStatuses = effect.options.map((branch, idx) =>
        evaluateModalBranchLegality(state, dummyAst, 0, branch as AiEffectClause[], context, idx)
      );
      const unsupportedBranch = branchStatuses.find(b => b.unsupported);
      if (unsupportedBranch?.unsupported) {
        return fail(unsupportedBranch.unsupported.code, unsupportedBranch.unsupported.reason);
      }
      const legalIndices = branchStatuses.filter(b => b.legal).map(b => b.index);
      if (legalIndices.length === 0) {
        return fail('NO_LEGAL_TARGET', `Clause "${clause.sourceText}": ไม่มีตัวเลือกใน "เลือกปฏิบัติ" ที่สามารถทำงานได้ (All-or-Nothing)`);
      }

      let activeIndices: number[];
      if (execFlag.executeAll) {
        activeIndices = legalIndices;
      } else {
        const selected = context.selectedModalOptionIndex;
        if (selected === undefined) {
          return fail('MISSING_TARGET_BINDING', effect.promptLabel);
        }
        const chosenStatus = branchStatuses[selected];
        if (!chosenStatus || !chosenStatus.legal) {
          return fail('ILLEGAL_TARGET', chosenStatus?.unavailableReason ?? 'ตัวเลือกที่เลือกไม่สามารถทำงานได้');
        }
        activeIndices = [selected];
      }

      for (const idx of activeIndices) {
        for (const optClause of effect.options[idx]) {
          const branchFail = compileClauseBodyIntoPlan(
            state,
            optClause as AiEffectClause,
            actorId,
            context,
            targetQueue,
            costQueue,
            conditions,
            costs,
            effects,
            sequence,
            stateFlags
          );
          if (branchFail) return branchFail;
        }
      }
      continue;
    }

    if (stateFlags.pendingChoiceRequired) {
      return fail('PENDING_CHOICE_MUST_BE_FINAL_STEP', `Clause "${clause.sourceText}" opens a player choice and must be the final step`);
    }
    const compiled = compileEffectStep(state, clause, effect, actorId, context, targetQueue, candidates, sharedAvatarTarget);
    if (compiled.ok === false) return compiled;
    if (compiled.pendingChoice) {
      stateFlags.pendingChoiceRequired = true;
    }
    const emitted = compiled.effects ?? (compiled.effect ? [compiled.effect] : []);
    for (const step of emitted) {
      effects.push(step);
      sequence.push({ kind: 'effect', effect: step });
    }
  }

  return null;
}

/**
 * Deterministically compiles a validated AST into an `EffectPlan`.
 * Preflight runs across ALL clauses before any Cost step is emitted, so a
 * rejection here means zero Costs paid and zero mutations.
 */
export function compileAstToEffectPlan(
  state: GameState,
  ast: AiEffectAst,
  context: AstAdapterContext
): AstAdapterResult {
  const staticFailure = staticPreflightFailure(ast);
  if (staticFailure) return staticFailure;
  const actorId = context.actorId;
  if (!state.players[actorId]) {
    return fail('INVALID_ACTOR', `Actor ${actorId} does not exist in the game state`);
  }
  const targetQueue = [...(context.selectedTargetIds ?? [])];
  const costQueue = [...(context.costInstanceIds ?? [])];
  const conditions: EffectCondition[] = [];
  const costs: EffectCost[] = [];
  const effects: EffectDefinition[] = [];
  const sequence: NonNullable<EffectPlan['sequence']> = [];
  const stateFlags = { pendingChoiceRequired: false };

  for (const clause of ast.clauses) {
    const clauseFail = compileClauseBodyIntoPlan(
      state,
      clause,
      actorId,
      context,
      targetQueue,
      costQueue,
      conditions,
      costs,
      effects,
      sequence,
      stateFlags
    );
    if (clauseFail) return clauseFail;
  }

  if (effects.length === 0) {
    return fail('EMPTY_PLAN', 'The AST compiles to no engine effect steps');
  }
  return {
    ok: true,
    pendingChoiceRequired: stateFlags.pendingChoiceRequired,
    plan: {
      actorId,
      ...(context.sourceCardType ? { sourceCardType: context.sourceCardType } : {}),
      ...(context.sourceInstanceId ? { sourceInstanceId: context.sourceInstanceId } : {}),
      ...(conditions.length ? { conditions } : {}),
      ...(costs.length ? { costs } : {}),
      effects,
      sequence
    }
  };
}

/**
 * Compiles and executes a one-shot AST through `resolveEffectPlan()`.
 * On any failure the returned state is the ORIGINAL state (transaction
 * rollback) and `reason`/`code` explain why the caller must route to
 * `beginManualOverride()`.
 */
export function executeAstOneShot(
  state: GameState,
  ast: AiEffectAst,
  context: AstAdapterContext
): AstExecutionResult {
  const compiled = compileAstToEffectPlan(state, ast, context);
  if (compiled.ok === false) return { ok: false, state, logs: [], reason: compiled.reason, code: compiled.code };
  const result = resolveEffectPlan(state, compiled.plan);
  return result.ok ? result : { ...result, code: 'ENGINE_REJECTED' };
}

// ---------------------------------------------------------------------------
// Phase 10 — Interactive clause inspection, activated abilities, & target/cost bridging
// ---------------------------------------------------------------------------

export interface AstCostPrompt {
  kind: 'discard_from_hand' | 'sacrifice_avatar' | 'pay_gem' | 'banish' | 'destroy_avatar_in_magic_zone';
  /** Number of cards for discard/sacrifice/banish, or required GEM sum for pay_gem. */
  requiredCount: number;
  candidateIds: string[];
  label: string;
}

export interface AstTargetPrompt {
  requiredCount: number;
  minCount?: number;
  targetKind: 'AVATAR' | 'CONSTRUCT' | 'CARD';
  candidateIds: string[];
  label: string;
}

export interface AstModalPromptOption {
  index: number;
  label: string;
  legal: boolean;
  unavailableReason?: string;
}

export interface AstModalPrompt {
  promptLabel: string;
  options: AstModalPromptOption[];
}

export interface AstDicePrompt {
  count: number;
  mode: 'even_odd' | 'exact' | 'at_least' | 'scale_power' | 'scale_scout';
  targetValue?: number;
  label: string;
}

export interface AstClauseRequirements {
  clauseIndex: number;
  sourceText: string;
  isActivated: boolean;
  isOncePerTurn: boolean;
  usedThisTurn: boolean;
  status: 'READY' | 'NEEDS_INPUT' | 'UNAVAILABLE' | 'UNSUPPORTED';
  reason?: string;
  code?: AstAdapterFailureCode;
  costPrompt?: AstCostPrompt;
  targetPrompt?: AstTargetPrompt;
  modalPrompt?: AstModalPrompt;
  dicePrompt?: AstDicePrompt;
}

type RollDiceEffectAst = Extract<AstEffect, { kind: 'roll_dice' }>;

export function resolveRollDiceSubEffects(effect: RollDiceEffectAst, rolls: number[]): AstEffect[] {
  const total = rolls.reduce((sum, r) => sum + r, 0);
  if (effect.mode === 'scale_power') {
    return [{
      kind: 'modify_power',
      amount: total,
      target: effect.target ?? 'source_avatar',
      duration: effect.duration ?? 'END_OF_TURN'
    } as AstEffect];
  }
  if (effect.mode === 'scale_scout') {
    return [{
      kind: 'scout_cards',
      count: total,
      ...(effect.destination ? { destination: effect.destination } : {})
    } as AstEffect];
  }
  const matched = effect.mode === 'even_odd'
    ? rolls.every(r => r % 2 === 0)
    : effect.mode === 'exact'
      ? rolls.some(r => r === (effect.targetValue ?? 6))
      : total >= (effect.targetValue ?? 4);
  return ((matched ? effect.onMatchEffects : effect.onMissEffects) ?? []) as AstEffect[];
}

export type ActiveFieldZone = 'avatarZone' | 'constructZone' | 'magicZone' | 'landMagicZone';

export interface ActiveFieldSource {
  instance: CardInstance;
  playerId?: string;
  zone: ActiveFieldZone;
}

export function isActivatedAstClause(clause: AiEffectClause): boolean {
  if (clause.effects.length === 0 && clause.continuousEffects.length > 0) {
    return false;
  }
  if (clause.timing?.mode === 'ACTIVATED') return true;
  return clause.timing?.frequency === 'ONCE_PER_TURN' &&
    clause.timing?.mode !== 'AUTOMATIC' &&
    !clause.timing?.event &&
    (!clause.timing?.phase || clause.timing.phase === 'MAIN');
}

export function findActiveFieldSource(state: GameState, sourceInstanceId: string): ActiveFieldSource | undefined {
  for (const playerId of survivingPlayerIds(state)) {
    const player = state.players[playerId];
    if (!player) continue;
    for (const zone of ['avatarZone', 'constructZone', 'magicZone'] as const) {
      const found = player[zone].find(card => card.instanceId === sourceInstanceId);
      if (found) return { instance: found, playerId, zone };
    }
  }
  if (state.landMagicZone?.instanceId === sourceInstanceId) {
    return { instance: state.landMagicZone, zone: 'landMagicZone' };
  }
  return undefined;
}

function evaluateEffectConditionAgainstState(state: GameState, condition: EffectCondition): boolean {
  const player = 'playerId' in condition ? state.players[condition.playerId] : undefined;
  switch (condition.kind) {
    case 'player_has_avatar':
      return !!player?.avatarZone.some(avatar => condition.matching === 'EXACT_CARD_NAME'
        ? avatar.card.name.trim() === condition.nameIncludes
        : matchesCardName(avatar.card.name, {
          kind: 'quoted-word',
          value: condition.nameIncludes,
          matching: 'DELIMITED_WORD_SEQUENCE'
        }));
    case 'player_has_avatar_symbol':
      return !!player?.avatarZone.some(avatar => calculateEffectiveSymbol(avatar)?.includes(condition.symbol));
    case 'player_has_avatar_color':
      return !!player?.avatarZone.some(avatar => avatar.card.color === condition.color);
    case 'player_hell_count': {
      if (!player) return false;
      const matched = player.hell.filter(card =>
        (condition.cardType === undefined || card.card.type === condition.cardType) &&
        (condition.nameIncludes === undefined || (condition.matching === 'EXACT_CARD_NAME'
          ? card.card.name.trim() === condition.nameIncludes
          : matchesCardName(card.card.name, {
            kind: 'quoted-word',
            value: condition.nameIncludes,
            matching: 'DELIMITED_WORD_SEQUENCE'
          }))));
      const count = condition.uniqueNames ? new Set(matched.map(c => c.card.name.trim())).size : matched.length;
      return count >= condition.minimum;
    }
    case 'player_zone_count': {
      if (!player) return false;
      const count = player[condition.zone].length;
      if (condition.comparison === 'at_least') return count >= condition.value;
      if (condition.comparison === 'at_most') return count <= condition.value;
      return count === condition.value;
    }
    case 'player_has_construct':
      return !!player && player.constructZone.some(construct => condition.matching === 'EXACT_CARD_NAME'
        ? construct.card.name.trim() === condition.nameIncludes
        : matchesCardName(construct.card.name, {
          kind: 'quoted-word',
          value: condition.nameIncludes,
          matching: 'DELIMITED_WORD_SEQUENCE'
        }));
    case 'player_is_critical':
      return !!player?.isCritical;
    case 'target_exists':
      return !!findFieldAvatar(state, condition.targetId);
    case 'face_up_life': {
      if (!player) return false;
      const ownFaceUp = player.lifeDeck.filter(card => card.isFaceUp).length;
      const baseMatch = condition.comparison === 'at_least'
        ? ownFaceUp >= condition.value
        : condition.comparison === 'at_most'
          ? ownFaceUp <= condition.value
          : ownFaceUp === condition.value;
      if (!baseMatch) return false;
      if (!condition.moreThanOpponent) return true;
      const opponents = survivingOpponentIds(state, condition.playerId)
        .map(id => state.players[id])
        .filter(Boolean);
      if (opponents.length === 0) return false;
      const maxOppFaceUp = Math.max(...opponents.map(opp => opp.lifeDeck.filter(c => c.isFaceUp).length));
      return ownFaceUp > maxOppFaceUp;
    }
    case 'power_threshold': {
      if (!player) return false;
      const targets = condition.target === 'self'
        ? player.avatarZone.filter(a => a.instanceId === condition.sourceInstanceId)
        : player.avatarZone;
      return targets.some(avatar => {
        const net = calculateNetPower(avatar);
        return condition.comparison === 'at_least' ? net >= condition.value : net <= condition.value;
      });
    }
    case 'cost_comparison': {
      if (!player) return false;
      const source = condition.sourceInstanceId ? findFieldAvatar(state, condition.sourceInstanceId)?.avatar : undefined;
      const selfCost = source ? calculateEffectiveCost(source) : 0;
      const threshold = condition.value ?? selfCost;
      if (condition.comparison === 'less_than_self') {
        return player.avatarZone.some(a => calculateEffectiveCost(a) < selfCost);
      }
      if (condition.comparison === 'greater_than_self') {
        return player.avatarZone.some(a => calculateEffectiveCost(a) > selfCost);
      }
      return player.avatarZone.some(a => calculateEffectiveCost(a) <= threshold);
    }
  }
}

function defaultAvatarCandidates(state: GameState): string[] {
  const ids: string[] = [];
  for (const playerId of survivingPlayerIds(state)) {
    const player = state.players[playerId];
    if (!player) continue;
    for (const card of player.avatarZone) ids.push(card.instanceId);
    for (const card of player.magicZone) {
      if (card.card.type === 'Avatar') ids.push(card.instanceId);
    }
  }
  return ids;
}

function defaultConstructCandidates(state: GameState): string[] {
  const ids: string[] = [];
  for (const playerId of survivingPlayerIds(state)) {
    const player = state.players[playerId];
    if (!player) continue;
    for (const card of player.constructZone) ids.push(card.instanceId);
  }
  return ids;
}

function defaultFieldCardCandidates(state: GameState): string[] {
  const ids: string[] = [];
  for (const playerId of survivingPlayerIds(state)) {
    const player = state.players[playerId];
    if (!player) continue;
    for (const zone of ['avatarZone', 'constructZone', 'magicZone'] as const) {
      for (const card of player[zone]) {
        if (card.card.type !== 'Life') ids.push(card.instanceId);
      }
    }
  }
  if (state.landMagicZone) ids.push(state.landMagicZone.instanceId);
  return ids;
}

function staticEffectSupportFailure(effect: AstEffect): { code: AstAdapterFailureCode; reason: string } | null {
  if (!SUPPORTED_ONE_SHOT_KIND_SET.has(effect.kind)) {
    return { code: 'UNSUPPORTED_EFFECT_KIND', reason: `ยังไม่รองรับคำสั่ง "${effect.kind}"` };
  }
  if (effect.kind === 'search_deck_or_hell_to_hand' && effect.count !== 1) {
    return { code: 'UNSUPPORTED_EFFECT_KIND', reason: 'การค้นหา Deck/นรก รองรับครั้งละ 1 ใบเท่านั้น' };
  }
  if (effect.kind === 'change_control' && effect.duration !== 'PERMANENT' && effect.duration !== 'END_OF_TURN') {
    return { code: 'UNSUPPORTED_DURATION', reason: `ไม่รองรับระยะเวลาเปลี่ยนการควบคุม "${effect.duration}"` };
  }
  if (effect.kind === 'swap_cost_power') {
    const swap = effect as { target: string; duration: string };
    if (swap.target !== 'selected_avatar' || swap.duration !== 'END_OF_BATTLE') {
      return { code: 'UNSUPPORTED_DURATION', reason: `ไม่รองรับการสลับ POWER กับ Cost แบบ "${swap.duration}"` };
    }
  }
  if (effect.kind === 'if_condition') {
    for (const sub of effect.thenEffects) {
      const subFail = staticEffectSupportFailure(sub as AstEffect);
      if (subFail) return subFail;
    }
    for (const sub of effect.elseEffects ?? []) {
      const subFail = staticEffectSupportFailure(sub as AstEffect);
      if (subFail) return subFail;
    }
  }
  if (effect.kind === 'roll_dice') {
    for (const sub of effect.onMatchEffects ?? []) {
      const subFail = staticEffectSupportFailure(sub as AstEffect);
      if (subFail) return subFail;
    }
    for (const sub of effect.onMissEffects ?? []) {
      const subFail = staticEffectSupportFailure(sub as AstEffect);
      if (subFail) return subFail;
    }
  }
  if (effect.kind === 'modal_choice') {
    if (!Array.isArray(effect.options) || effect.options.length < 2) {
      return { code: 'UNSUPPORTED_EFFECT_KIND', reason: 'เลือกปฏิบัติต้องมีอย่างน้อย 2 ตัวเลือก' };
    }
    for (const branch of effect.options) {
      for (const optClause of branch) {
        if (optClause.unresolved.length > 0) {
          return { code: 'AST_HAS_UNRESOLVED_CLAUSES', reason: optClause.unresolved.join('; ') };
        }
        if (optClause.continuousEffects.length > 0 || optClause.timing?.mode === 'CONTINUOUS') {
          return { code: 'CONTINUOUS_EFFECTS_ARE_PHASE_9_3', reason: 'ตัวเลือกในเลือกปฏิบัติต้องเป็นผลชั่วขณะ' };
        }
        if (optClause.effects.length === 0) {
          return { code: 'EMPTY_PLAN', reason: 'ตัวเลือกในเลือกปฏิบัติไม่มีขั้นตอนการทำงาน' };
        }
        if (optClause.cost && !SUPPORTED_COST_KINDS.has(optClause.cost.kind)) {
          return { code: 'UNSUPPORTED_COST_KIND', reason: `ยังไม่รองรับการจ่าย Cost แบบ "${optClause.cost.kind}"` };
        }
        for (const sub of optClause.effects) {
          const subFail = staticEffectSupportFailure(sub as AstEffect);
          if (subFail) return subFail;
        }
      }
    }
  }
  return null;
}

function staticClauseSupportFailure(ast: AiEffectAst, clause: AiEffectClause): { code: AstAdapterFailureCode; reason: string } | null {
  if (ast.status !== 'COMPILE_CANDIDATE') {
    return { code: 'AST_NOT_COMPILE_CANDIDATE', reason: `AST status "${ast.status}" is not executable` };
  }
  if (ast.unsupportedReasons.length > 0) {
    return { code: 'AST_HAS_UNSUPPORTED_REASONS', reason: ast.unsupportedReasons.join('; ') };
  }
  if (clause.unresolved.length > 0) {
    return { code: 'AST_HAS_UNRESOLVED_CLAUSES', reason: clause.unresolved.join('; ') };
  }
  if (clause.continuousEffects.length > 0 || clause.timing?.mode === 'CONTINUOUS') {
    return { code: 'CONTINUOUS_EFFECTS_ARE_PHASE_9_3', reason: 'ผลต่อเนื่องทำงานอัตโนมัติบนสนาม ไม่ใช่ความสามารถสั่งใช้' };
  }
  if (clause.effects.length === 0) {
    return { code: 'EMPTY_PLAN', reason: 'ไม่มีขั้นตอนการทำงานในความสามารถนี้' };
  }
  for (const effect of clause.effects) {
    const unsupported = staticEffectSupportFailure(effect);
    if (unsupported) return unsupported;
  }
  if (clause.cost && !SUPPORTED_COST_KINDS.has(clause.cost.kind)) {
    return { code: 'UNSUPPORTED_COST_KIND', reason: `ยังไม่รองรับการจ่าย Cost แบบ "${clause.cost.kind}"` };
  }
  return null;
}

/**
 * Phase 10: Preflight analyzer for one AST clause.
 * Inspects field controller/phase/once-per-turn/blanking/hospital restrictions,
 * conditions, Cost affordability, and legal target candidates BEFORE paying any Cost.
 * Never mutates GameState and never falls back prematurely when player input is
 * simply needed.
 */
export function analyzeAstClauseRequirements(
  state: GameState,
  ast: AiEffectAst,
  clauseIndex: number,
  context: AstAdapterContext
): AstClauseRequirements {
  const clause = ast.clauses[clauseIndex];
  if (!clause) {
    return {
      clauseIndex,
      sourceText: '',
      isActivated: false,
      isOncePerTurn: false,
      usedThisTurn: false,
      status: 'UNSUPPORTED',
      code: 'EMPTY_PLAN',
      reason: `ไม่พบความสามารถลำดับที่ ${clauseIndex + 1}`
    };
  }
  const isActivated = isActivatedAstClause(clause);
  const isActivatedFromHell = isActivated && /สั่งใช้\s*จาก(?:ใน\s*)?นรก/.test(clause.sourceText);
  const isOncePerTurn = clause.timing?.frequency === 'ONCE_PER_TURN';
  const activeFieldSource = context.sourceInstanceId ? findActiveFieldSource(state, context.sourceInstanceId) : undefined;
  const activeHellSource = isActivatedFromHell && context.sourceInstanceId
    ? state.players[context.actorId]?.hell.find(card => card.instanceId === context.sourceInstanceId)
    : undefined;
  const activeSourceInstance = activeFieldSource?.instance ?? activeHellSource;
  const usedThisTurn = !!activeSourceInstance?.aiActivatedClausesThisTurn?.includes(clauseIndex);

  const staticFailure = staticClauseSupportFailure(ast, clause);
  if (staticFailure) {
    return {
      clauseIndex,
      sourceText: clause.sourceText,
      isActivated,
      isOncePerTurn,
      usedThisTurn,
      status: 'UNSUPPORTED',
      code: staticFailure.code,
      reason: staticFailure.reason
    };
  }

  const actorId = context.actorId;
  if (!state.players[actorId] || !survivingPlayerIds(state).includes(actorId)) {
    return {
      clauseIndex,
      sourceText: clause.sourceText,
      isActivated,
      isOncePerTurn,
      usedThisTurn,
      status: 'UNAVAILABLE',
      code: 'INVALID_ACTOR',
      reason: 'ไม่พบผู้เล่นที่สั่งใช้ความสามารถ'
    };
  }

  if (isActivated) {
    if (isActivatedFromHell) {
      if (!context.sourceInstanceId || !activeHellSource) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NOT_CONTROLLER',
          reason: 'การ์ดต้องอยู่ในนรกของคุณจึงจะสั่งใช้ความสามารถนี้ได้'
        };
      }
    } else {
      if (!context.sourceInstanceId || !activeFieldSource) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NOT_CONTROLLER',
          reason: 'การ์ดต้องอยู่บนสนามจึงจะสั่งใช้ความสามารถได้'
        };
      }
      if (activeFieldSource.zone !== 'landMagicZone' && activeFieldSource.instance.controllerId !== actorId) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NOT_CONTROLLER',
          reason: 'สั่งใช้ความสามารถได้เฉพาะการ์ดที่คุณควบคุมอยู่เท่านั้น'
        };
      }
    }
    const activeTurnPlayerId = state.playerOrder[state.currentTurnPlayerIndex];
    const requiredPhase = clause.timing?.phase ?? 'MAIN';
    if (activeTurnPlayerId !== actorId || state.currentPhase !== requiredPhase) {
      return {
        clauseIndex,
        sourceText: clause.sourceText,
        isActivated,
        isOncePerTurn,
        usedThisTurn,
        status: 'UNAVAILABLE',
        code: 'WRONG_PHASE',
        reason: `ความสามารถสั่งใช้ใช้ได้ใน ${requiredPhase} Phase ของคุณเท่านั้น`
      };
    }
    if (activeFieldSource && isCardAbilitiesBlanked(activeFieldSource.instance, state.turnNumber)) {
      return {
        clauseIndex,
        sourceText: clause.sourceText,
        isActivated,
        isOncePerTurn,
        usedThisTurn,
        status: 'UNAVAILABLE',
        code: 'ABILITIES_BLANKED',
        reason: 'ความสามารถของการ์ดนี้ถูกทำให้ไร้ผลในเทิร์นนี้'
      };
    }
    if (activeSourceInstance && activeFieldSource?.zone !== 'landMagicZone' && isHospitalRestrictedThisTurn(state, actorId, activeSourceInstance.card.name)) {
      return {
        clauseIndex,
        sourceText: clause.sourceText,
        isActivated,
        isOncePerTurn,
        usedThisTurn,
        status: 'UNAVAILABLE',
        code: 'HOSPITAL_RESTRICTED',
        reason: 'ถูกจำกัดการใช้ความสามารถจากการ์ด "โรงบาล" ในเทิร์นนี้'
      };
    }
    if (isOncePerTurn && usedThisTurn) {
      return {
        clauseIndex,
        sourceText: clause.sourceText,
        isActivated,
        isOncePerTurn,
        usedThisTurn: true,
        status: 'UNAVAILABLE',
        code: 'ALREADY_USED_THIS_TURN',
        reason: 'ใช้แล้วเทิร์นนี้ (เทิร์นละครั้ง)'
      };
    }
  }

  const branchResult = inspectSingleClauseBody(state, ast, clause, clauseIndex, context, {
    isActivated,
    isOncePerTurn,
    usedThisTurn,
    isActivatedFromHell,
    activeHellSource
  });
  return branchResult;
}

function evaluateModalBranchLegality(
  state: GameState,
  ast: AiEffectAst,
  clauseIndex: number,
  branch: AiEffectClause[],
  context: AstAdapterContext,
  optionIndex: number
): {
  index: number;
  label: string;
  legal: boolean;
  unavailableReason?: string;
  unsupported?: { code: AstAdapterFailureCode; reason: string };
} {
  const label = branch.map(c => c.sourceText).join(' ');
  const checkCtx: AstAdapterContext = {
    actorId: context.actorId,
    sourceInstanceId: context.sourceInstanceId,
    sourceCardType: context.sourceCardType,
    eventSubjectInstanceId: context.eventSubjectInstanceId
  };
  for (const optClause of branch) {
    const res = inspectSingleClauseBody(state, ast, optClause, clauseIndex, checkCtx, {
      isActivated: false,
      isOncePerTurn: false,
      usedThisTurn: false
    });
    if (res.status === 'UNSUPPORTED') {
      return {
        index: optionIndex,
        label,
        legal: false,
        unsupported: { code: res.code ?? 'UNSUPPORTED_EFFECT_KIND', reason: res.reason ?? 'ตัวเลือกไม่รองรับ' }
      };
    }
    if (res.status === 'UNAVAILABLE') {
      return {
        index: optionIndex,
        label,
        legal: false,
        unavailableReason: res.reason ?? 'ตัวเลือกนี้ไม่สามารถทำงานได้ในขณะนี้'
      };
    }
  }
  return { index: optionIndex, label, legal: true };
}

function inspectSingleClauseBody(
  state: GameState,
  ast: AiEffectAst,
  clause: AiEffectClause,
  clauseIndex: number,
  context: AstAdapterContext,
  meta: {
    isActivated: boolean;
    isOncePerTurn: boolean;
    usedThisTurn: boolean;
    isActivatedFromHell?: boolean;
    activeHellSource?: CardInstance;
  }
): AstClauseRequirements {
  const { isActivated, isOncePerTurn, usedThisTurn, isActivatedFromHell = false, activeHellSource } = meta;
  const actorId = context.actorId;
  const compiledConditions = compileConditions(state, clause, actorId, context.sourceInstanceId);
  if (compiledConditions.ok === false) {
    return {
      clauseIndex,
      sourceText: clause.sourceText,
      isActivated,
      isOncePerTurn,
      usedThisTurn,
      status: 'UNAVAILABLE',
      code: compiledConditions.code,
      reason: compiledConditions.reason
    };
  }
  for (const cond of compiledConditions.conditions) {
    if (!evaluateEffectConditionAgainstState(state, cond)) {
      return {
        clauseIndex,
        sourceText: clause.sourceText,
        isActivated,
        isOncePerTurn,
        usedThisTurn,
        status: 'UNAVAILABLE',
        code: 'CONDITION_NOT_MET',
        reason: 'เงื่อนไขการใช้ความสามารถยังไม่ครบ'
      };
    }
  }

  // Cost preflight
  let costPrompt: AstCostPrompt | undefined;
  if (clause.cost) {
    const cost = clause.cost;
    const costSelector = 'selector' in cost ? cost.selector ?? null : null;
    const providedCosts = context.costInstanceIds ?? [];
    if (cost.kind === 'discard_from_hand') {
      const hand = state.players[actorId]?.hand ?? [];
      const candidates = hand
        .filter(card => card.instanceId !== context.sourceInstanceId && selectorMatchesCard(card, costSelector))
        .map(card => card.instanceId);
      if (candidates.length < cost.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'INSUFFICIENT_COST',
          reason: `การ์ดบนมือไม่พอจ่าย Cost (ต้องการ ${cost.count} ใบ)`
        };
      }
      const validProvided = providedCosts.filter(id => candidates.includes(id));
      if (new Set(validProvided).size < cost.count || providedCosts.length < cost.count) {
        costPrompt = {
          kind: 'discard_from_hand',
          requiredCount: cost.count,
          candidateIds: candidates,
          label: `เลือกการ์ดบนมือ ${cost.count} ใบเพื่อทิ้งจ่าย Cost`
        };
      }
    } else if (cost.kind === 'sacrifice_avatar') {
      const avatarZone = state.players[actorId]?.avatarZone ?? [];
      const candidates = avatarZone
        .filter(card => card.card.type === 'Avatar' && card.controllerId === actorId && selectorMatchesCard(card, costSelector))
        .map(card => card.instanceId);
      if (candidates.length < cost.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'INSUFFICIENT_COST',
          reason: `Avatar บนสนามไม่พอสังเวยจ่าย Cost (ต้องการ ${cost.count} ใบ)`
        };
      }
      const validProvided = providedCosts.filter(id => candidates.includes(id));
      if (new Set(validProvided).size < cost.count || providedCosts.length < cost.count) {
        costPrompt = {
          kind: 'sacrifice_avatar',
          requiredCount: cost.count,
          candidateIds: candidates,
          label: `เลือก Avatar ฝ่ายเรา ${cost.count} ใบเพื่อสังเวยจ่าย Cost`
        };
      }
    } else if (cost.kind === 'pay_gem') {
      const hand = state.players[actorId]?.hand ?? [];
      const candidates = hand
        .filter(card => card.instanceId !== context.sourceInstanceId && (card.card.gem ?? 0) > 0 && selectorMatchesCard(card, costSelector))
        .map(card => card.instanceId);
      const eligibleSet = new Set(candidates);
      if (!canPayGenericGemCost(hand, cost.amount, eligibleSet)) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'INSUFFICIENT_COST',
          reason: `GEM บนมือไม่พอจ่าย Cost (ต้องการ GEM รวม ${cost.amount})`
        };
      }
      const paymentCheck = validateGenericGemPayment(hand, providedCosts, cost.amount, eligibleSet);
      if (!paymentCheck.valid || (paymentCheck.effectiveSelectedIds?.length ?? 0) !== providedCosts.length) {
        costPrompt = {
          kind: 'pay_gem',
          requiredCount: cost.amount,
          candidateIds: candidates,
          label: `เลือกการ์ดบนมือให้มี GEM รวมกันอย่างน้อย ${cost.amount} เพื่อทิ้งจ่าย Cost`
        };
      }
    } else if (cost.kind === 'mill') {
      const deckLen = state.players[actorId]?.deck.length ?? 0;
      if (deckLen < cost.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'INSUFFICIENT_COST',
          reason: `การ์ดใน Deck เหลือ ${deckLen} ใบ ไม่พอธรณีสูบจ่าย Cost ${cost.count} ใบ`
        };
      }
    } else if (cost.kind === 'flip_life') {
      const player = state.players[actorId];
      if (!player || (cost.face === 'down' && player.isCritical)) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'INSUFFICIENT_COST',
          reason: 'ไม่สามารถคว่ำ LIFE จ่าย Cost ขณะอยู่ในสถานะ Critical'
        };
      }
      const eligible = player.lifeDeck.filter(card => cost.face === 'up' ? !card.isFaceUp : card.isFaceUp);
      if (eligible.length < cost.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'INSUFFICIENT_COST',
          reason: `LIFE Card ไม่พอจ่าย Cost (ต้องการ ${cost.count} ใบ)`
        };
      }
    } else if (cost.kind === 'banish') {
      const isSelfBanish =
        cost.count === 1 &&
        /เนรเทศ\s*(?:การ์ด|Avatar|Construct|Magic)\s*ใบนี้/.test(clause.sourceText.split(':')[0] ?? clause.sourceText);
      if (isSelfBanish) {
        const selfCard = isActivatedFromHell
          ? activeHellSource
          : (context.sourceInstanceId ? findCardAnywhere(state, context.sourceInstanceId) : undefined);
        if (!selfCard || selfCard.card.type === 'Life') {
          return {
            clauseIndex,
            sourceText: clause.sourceText,
            isActivated,
            isOncePerTurn,
            usedThisTurn,
            status: 'UNAVAILABLE',
            code: 'INSUFFICIENT_COST',
            reason: 'ไม่พบการ์ดใบนี้สำหรับเนรเทศจ่าย Cost'
          };
        }
      } else {
        const banishSelector: AstSelector = costSelector
          ? { ...costSelector, controller: 'self' }
          : { controller: 'self', cardTypes: [], zones: ['ในนรก'] };
        const candidates = resolveSelectorCandidates(state, banishSelector, actorId);
        if (candidates.length < cost.count) {
          return {
            clauseIndex,
            sourceText: clause.sourceText,
            isActivated,
            isOncePerTurn,
            usedThisTurn,
            status: 'UNAVAILABLE',
            code: 'INSUFFICIENT_COST',
            reason: `การ์ดสำหรับส่งไปมิติมืดจ่าย Cost ไม่พอ (ต้องการ ${cost.count} ใบ)`
          };
        }
        const validProvided = providedCosts.filter(id => candidates.includes(id));
        if (new Set(validProvided).size < cost.count || providedCosts.length < cost.count) {
          costPrompt = {
            kind: 'banish',
            requiredCount: cost.count,
            candidateIds: candidates,
            label: `เลือกการ์ด ${cost.count} ใบเพื่อส่งไปมิติมืดจ่าย Cost`
          };
        }
      }
    } else if (cost.kind === 'destroy_avatar_in_magic_zone') {
      const magicZone = state.players[actorId]?.magicZone ?? [];
      const candidates = magicZone
        .filter(card => card.card.type === 'Avatar' && selectorMatchesCard(card, costSelector))
        .map(card => card.instanceId);
      if (candidates.length < cost.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'INSUFFICIENT_COST',
          reason: `Avatar ใน Magic Zone ไม่พอจ่าย Cost (ต้องการ ${cost.count} ใบ)`
        };
      }
      const validProvided = providedCosts.filter(id => candidates.includes(id));
      if (new Set(validProvided).size < cost.count || providedCosts.length < cost.count) {
        costPrompt = {
          kind: 'destroy_avatar_in_magic_zone',
          requiredCount: cost.count,
          candidateIds: candidates,
          label: `เลือก Avatar ใน Magic Zone ${cost.count} ใบเพื่อทำลายจ่าย Cost`
        };
      }
    }
  }

  // Effect target & mandatory precondition preflight (All-or-Nothing BEFORE paying Cost)
  const selector = clause.selector ?? null;
  const selectorCandidates = selector ? resolveSelectorCandidates(state, selector, actorId) : null;
  const selectorSet = selectorCandidates ? new Set(selectorCandidates) : null;

  let requiredTargetCount = 0;
  let minTargetCount = 0;
  let selectedAvatarCounted = false;
  let targetKind: 'AVATAR' | 'CONSTRUCT' | 'CARD' = 'AVATAR';
  let targetCandidatePool: string[] | null = null;
  let modalPrompt: AstModalPrompt | undefined;
  let dicePrompt: AstDicePrompt | undefined;

  const inspectEffectRequirements = (effect: AstEffect): AstClauseRequirements | null => {
    if (effect.kind === 'modal_choice') {
      const execFlag = evaluateExecuteAllFlag(state, effect, clause.sourceText, actorId);
      if (execFlag.ok === false) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: execFlag.code,
          reason: execFlag.reason
        };
      }
      const branchStatuses = effect.options.map((branch, idx) =>
        evaluateModalBranchLegality(state, ast, clauseIndex, branch as AiEffectClause[], context, idx)
      );
      const unsupportedBranch = branchStatuses.find(b => b.unsupported);
      if (unsupportedBranch?.unsupported) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNSUPPORTED',
          code: unsupportedBranch.unsupported.code,
          reason: unsupportedBranch.unsupported.reason
        };
      }
      const optionSummaries: AstModalPromptOption[] = branchStatuses.map(b => ({
        index: b.index,
        label: b.label,
        legal: b.legal,
        ...(b.unavailableReason ? { unavailableReason: b.unavailableReason } : {})
      }));
      const legalBranches = branchStatuses.filter(b => b.legal);
      if (legalBranches.length === 0) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มีตัวเลือกใน "เลือกปฏิบัติ" ที่สามารถทำงานได้ (All-or-Nothing)'
        };
      }
      const branchesToInspect = execFlag.executeAll
        ? legalBranches.map(b => effect.options[b.index])
        : (() => {
            const chosenIndex = context.selectedModalOptionIndex;
            if (chosenIndex === undefined || !branchStatuses[chosenIndex]?.legal) {
              modalPrompt = {
                promptLabel: effect.promptLabel,
                options: optionSummaries
              };
              return null;
            }
            return [effect.options[chosenIndex]];
          })();
      if (branchesToInspect) {
        for (const branch of branchesToInspect) {
          for (const optClause of branch) {
            const optReq = inspectSingleClauseBody(state, ast, optClause as AiEffectClause, clauseIndex, context, {
              isActivated: false,
              isOncePerTurn: false,
              usedThisTurn: false
            });
            if (optReq.status === 'UNSUPPORTED') return optReq;
            if (optReq.status === 'UNAVAILABLE' && !execFlag.executeAll) return optReq;
            if (optReq.status === 'NEEDS_INPUT') {
              if (!costPrompt && optReq.costPrompt) costPrompt = optReq.costPrompt;
              if (optReq.targetPrompt) {
                requiredTargetCount += optReq.targetPrompt.requiredCount;
                minTargetCount += optReq.targetPrompt.minCount ?? optReq.targetPrompt.requiredCount;
                targetKind = optReq.targetPrompt.targetKind;
                targetCandidatePool = targetCandidatePool
                  ? targetCandidatePool.filter(id => optReq.targetPrompt!.candidateIds.includes(id))
                  : optReq.targetPrompt.candidateIds;
              }
            }
          }
        }
      }
      return null;
    }
    if (effect.kind === 'if_condition') {
      const compiledIfConds = compileConditionList(state, effect.conditions, clause.sourceText, actorId, context.sourceInstanceId);
      if (compiledIfConds.ok === false) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: compiledIfConds.code,
          reason: compiledIfConds.reason
        };
      }
      const passed = compiledIfConds.conditions.every(cond => evaluateEffectConditionAgainstState(state, cond));
      const activeBranch = passed ? effect.thenEffects : (effect.elseEffects ?? []);
      for (const sub of activeBranch) {
        const subIssue = inspectEffectRequirements(sub as AstEffect);
        if (subIssue) return subIssue;
      }
      return null;
    }
    if (effect.kind === 'draw_self') {
      const currentHandCount = (state.players[actorId]?.hand ?? [])
        .filter(card => card.instanceId !== context.sourceInstanceId).length;
      const neededCount = effect.fillHandTo !== undefined
        ? Math.max(0, effect.fillHandTo - currentHandCount)
        : effect.count;
      if (effect.fillHandTo !== undefined && neededCount <= 0) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `การ์ดบนมือมีครบ ${effect.fillHandTo} ใบแล้ว`
        };
      }
      const deckCount = (state.players[actorId]?.deck ?? []).filter(card => card.card.type !== 'Life').length;
      if (deckCount < neededCount) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `การ์ดใน Deck เหลือ ${deckCount} ใบ ไม่พอจั่ว ${neededCount} ใบ`
        };
      }
      return null;
    }
    if (effect.kind === 'create_token') {
      const player = state.players[actorId];
      if (!player || player.avatarZone.length + effect.count > 6) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'Avatar Zone เต็ม ไม่สามารถสร้าง Token เพิ่มได้'
        };
      }
      return null;
    }
    if (effect.kind === 'search_deck_to_hand') {
      const deck = state.players[actorId]?.deck ?? [];
      const matches = deck.filter(card => card.card.type === effect.cardType && matchesCardName(card.card.name, effect.name));
      if (matches.length < effect.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `ไม่พบการ์ด "${effect.name.value}" เพียงพอใน Deck`
        };
      }
      if (matches.length > effect.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNSUPPORTED',
          code: 'AMBIGUOUS_SEARCH_REQUIRES_PLAYER_CHOICE',
          reason: `พบ "${effect.name.value}" หลายใบใน Deck — เปิดตัวแก้ผลด้วยมือเพื่อเลือก`
        };
      }
      return null;
    }
    if (effect.kind === 'search_deck') {
      const deck = state.players[actorId]?.deck ?? [];
      const matches = deck.filter(card => card.card.type !== 'Life' &&
        (!effect.cardType || card.card.type === effect.cardType) &&
        (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.name || matchesCardName(card.card.name, effect.name)) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost));
      if (matches.length < effect.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `ไม่พบการ์ดที่ตรงเงื่อนไขครบ ${effect.count} ใบใน Deck`
        };
      }
      return null;
    }
    if (effect.kind === 'search_deck_or_hell_to_hand') {
      const player = state.players[actorId];
      const hasMatch = !!player && [...player.deck, ...player.hell].some(
        card => card.card.type === effect.cardType && matchesCardName(card.card.name, effect.name)
      );
      if (!hasMatch) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `ไม่พบ "${effect.name.value}" ใน Deck หรือนรก`
        };
      }
      return null;
    }
    const clauseHasOtherFieldTarget = clause.effects.some(other =>
      other !== effect &&
      (('target' in other && (other.target === 'selected_avatar' || other.target === 'selected_construct' || other.target === 'selected_card')))
    );
    const clauseHasMillBeforeSelfHell = clause.effects.some(other =>
      other.kind === 'mill_self' || (other.kind === 'mill_cards' && other.player === 'self')
    );
    if (effect.kind === 'recover_from_hell') {
      const targetPlayerId = conditionPlayerId(state, effect.player ?? 'self', actorId);
      if (!targetPlayerId) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุนรกของฝ่ายตรงข้ามได้ชัดเจน'
        };
      }
      const hell = state.players[targetPlayerId]?.hell ?? [];
      const references = effect.name ? [effect.name, ...(effect.alternateNames ?? [])] : [];
      const matches = hell.filter(card => card.card.type !== 'Life' &&
        (!effect.cardType || effect.cardType === 'ANY' || card.card.type === effect.cardType) &&
        (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (references.length === 0 || references.some(reference => matchesCardName(card.card.name, reference))));
      if (matches.length < effect.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `มีการ์ดในนรกไม่ครบ ${effect.count} ใบสำหรับนำกลับมา`
        };
      }
      if (matches.length > effect.count && !clauseHasOtherFieldTarget && !targetCandidatePool &&
        !(targetPlayerId === actorId && clauseHasMillBeforeSelfHell)) {
        requiredTargetCount += effect.count;
        minTargetCount += effect.count;
        targetKind = 'CARD';
        targetCandidatePool = matches.map(card => card.instanceId);
      }
      return null;
    }
    if (effect.kind === 'banish_from_hell') {
      const targetPlayerId = conditionPlayerId(state, effect.player ?? 'self', actorId);
      if (!targetPlayerId) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุนรกของฝ่ายตรงข้ามได้ชัดเจน'
        };
      }
      const hell = state.players[targetPlayerId]?.hell ?? [];
      const references = effect.name ? [effect.name, ...(effect.alternateNames ?? [])] : [];
      const matches = hell.filter(card => card.card.type !== 'Life' &&
        (!effect.cardType || effect.cardType === 'ANY' || card.card.type === effect.cardType) &&
        (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (references.length === 0 || references.some(reference => matchesCardName(card.card.name, reference))));
      if (matches.length < effect.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `มีการ์ดในนรกไม่ครบ ${effect.count} ใบสำหรับส่งไปมิติมืด`
        };
      }
      if (matches.length > effect.count && !clauseHasOtherFieldTarget && !targetCandidatePool &&
        !(targetPlayerId === actorId && clauseHasMillBeforeSelfHell)) {
        requiredTargetCount += effect.count;
        minTargetCount += effect.count;
        targetKind = 'CARD';
        targetCandidatePool = matches.map(card => card.instanceId);
      }
      return null;
    }
    if (effect.kind === 'summon_from_hell') {
      const actor = state.players[actorId];
      const freedBySacrifice = clause.cost?.kind === 'sacrifice_avatar' ? clause.cost.count : 0;
      if (!actor || (getRemainingAvatarSlots(actor) + freedBySacrifice) < effect.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'Avatar Zone เต็ม ไม่สามารถอัญเชิญ Avatar จากนรกได้'
        };
      }
      if (effect.target === 'source_card') {
        const sourceCard = context.sourceInstanceId
          ? actor.hell.find(card => card.instanceId === context.sourceInstanceId && card.card.type === 'Avatar')
          : undefined;
        if (!sourceCard ||
          /Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(sourceCard.card.mainEffect ?? '') ||
          validateAvatarSummonRules(state, actorId, sourceCard, { fromZone: 'hell' }) !== null) {
          return {
            clauseIndex,
            sourceText: clause.sourceText,
            isActivated,
            isOncePerTurn,
            usedThisTurn,
            status: 'UNAVAILABLE',
            code: 'NO_LEGAL_TARGET',
            reason: 'ไม่สามารถอัญเชิญ Avatar ใบนี้จากนรกได้'
          };
        }
        return null;
      }
      const references = effect.name ? [effect.name, ...(effect.alternateNames ?? [])] : [];
      const matches = actor.hell.filter(card => card.card.type === 'Avatar' &&
        (references.length === 0 || references.some(reference => matchesCardName(card.card.name, reference))) &&
        (!effect.color || card.card.color === effect.color) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.textBoxIncludes || (card.card.mainEffect ?? '').includes(effect.textBoxIncludes)) &&
        (effect.powerAtMost === undefined || card.card.power <= effect.powerAtMost) &&
        (effect.costAtLeast === undefined || (card.card.cost ?? 0) >= effect.costAtLeast) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        !/Avatar ใบนี้ไม่สามารถถูกอัญเชิญจากนรกได้/.test(card.card.mainEffect ?? '') &&
        validateAvatarSummonRules(state, actorId, card, { fromZone: 'hell' }) === null);
      if (matches.length < effect.count) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar ในนรกที่ตรงเงื่อนไขสำหรับอัญเชิญ'
        };
      }
      if (matches.length > effect.count && !clauseHasOtherFieldTarget && !targetCandidatePool && !clauseHasMillBeforeSelfHell) {
        requiredTargetCount += effect.count;
        minTargetCount += effect.count;
        targetKind = 'CARD';
        targetCandidatePool = matches.map(card => card.instanceId);
      }
      return null;
    }
    if (effect.kind === 'scout_cards') {
      const deck = state.players[actorId]?.deck ?? [];
      if (effect.destination && (effect.selectionMax ?? effect.count) > deck.length) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'การ์ดใน Deck ไม่พอสำหรับสอดแนม'
        };
      }
      return null;
    }

    if (effect.kind === 'draw_cards') {
      const targetPlayerId = conditionPlayerId(state, effect.player, actorId);
      if (!targetPlayerId) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุฝ่ายตรงข้ามสำหรับจั่วการ์ดได้ชัดเจน'
        };
      }
      const currentHandCount = (state.players[targetPlayerId]?.hand ?? [])
        .filter(card => card.instanceId !== context.sourceInstanceId).length;
      const neededCount = effect.fillHandTo !== undefined
        ? Math.max(0, effect.fillHandTo - currentHandCount)
        : effect.count;
      if (effect.fillHandTo !== undefined && neededCount <= 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: `การ์ดบนมือมีครบ ${effect.fillHandTo} ใบแล้ว`
        };
      }
      const deckCount = (state.players[targetPlayerId]?.deck ?? []).filter(card => card.card.type !== 'Life').length;
      if (deckCount < neededCount) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: `การ์ดใน Deck เหลือ ${deckCount} ใบ ไม่พอจั่ว ${neededCount} ใบ`
        };
      }
      return null;
    }
    if (effect.kind === 'flip_life') {
      const targetPlayerId = conditionPlayerId(state, effect.player, actorId);
      if (!targetPlayerId) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุฝ่ายตรงข้ามสำหรับพลิก LIFE ได้ชัดเจน'
        };
      }
      const player = state.players[targetPlayerId];
      if (!player || (effect.face === 'down' && player.isCritical && !effect.allowWhileCritical)) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่สามารถคว่ำ LIFE Card ได้ขณะอยู่ในสถานะ Critical'
        };
      }
      const eligible = player.lifeDeck.filter(card => effect.face === 'up' ? !card.isFaceUp : card.isFaceUp);
      if (eligible.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: effect.face === 'up' ? 'ไม่มี LIFE Card ที่คว่ำอยู่ให้หงาย' : 'ไม่มี LIFE Card ที่หงายอยู่ให้คว่ำ'
        };
      }
      return null;
    }
    if (effect.kind === 'discard_cards') {
      const targetPlayerId = conditionPlayerId(state, effect.player, actorId);
      if (!targetPlayerId) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุฝ่ายตรงข้ามสำหรับทิ้งการ์ดบนมือได้ชัดเจน'
        };
      }
      const eligibleHand = (state.players[targetPlayerId]?.hand ?? [])
        .filter(c => c.instanceId !== context.sourceInstanceId);
      if (eligibleHand.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มีการ์ดบนมือให้ทิ้ง'
        };
      }
      if (effect.player === 'self' && !effect.random && eligibleHand.length > effect.count) {
        const handIds = eligibleHand.map(c => c.instanceId);
        requiredTargetCount += effect.count;
        minTargetCount += effect.count;
        targetKind = 'CARD';
        targetCandidatePool = targetCandidatePool
          ? targetCandidatePool.filter(id => handIds.includes(id))
          : handIds;
      }
      return null;
    }
    if (effect.kind === 'roll_dice') {
      const needed = effect.count ?? 1;
      const rolls = context.diceRollResults;
      const hasValidRolls = !!rolls && rolls.length >= needed &&
        rolls.slice(0, needed).every(r => Number.isInteger(r) && r >= 1 && r <= 6);
      if (!hasValidRolls) {
        const modeHint = effect.mode === 'even_odd'
          ? 'ออกคู่ / ออกคี่'
          : effect.mode === 'exact'
            ? `ทอยให้ได้แต้ม ${effect.targetValue ?? 6}`
            : effect.mode === 'at_least'
              ? `ทอยให้ได้ตั้งแต่ ${effect.targetValue ?? 4} ขึ้นไป`
              : effect.mode === 'scale_power'
                ? 'เพิ่ม POWER ตามแต้มลูกเต๋า'
                : 'สอดแนมตามจำนวนแต้มลูกเต๋า';
        dicePrompt = {
          count: needed,
          mode: effect.mode,
          ...(effect.targetValue !== undefined ? { targetValue: effect.targetValue } : {}),
          label: `กดทอยลูกเต๋า ${needed} ลูก (${modeHint})`
        };
        return null;
      }
      const activeSubEffects = resolveRollDiceSubEffects(effect, rolls.slice(0, needed));
      for (const sub of activeSubEffects) {
        const subIssue = inspectEffectRequirements(sub);
        if (subIssue) return subIssue;
      }
      return null;
    }
    if (effect.kind === 'summon_from_hand') {
      const player = state.players[actorId];
      if (!player || getRemainingAvatarSlots(player) <= 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'Avatar Zone เต็ม ไม่สามารถอัญเชิญ Avatar จากมือได้'
        };
      }
      const matches = player.hand.filter(card =>
        card.card.type === 'Avatar' &&
        card.instanceId !== context.sourceInstanceId &&
        (!effect.name || matchesCardName(card.card.name, effect.name)) &&
        (!effect.symbol || (card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.color || card.card.color === effect.color) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (effect.powerAtMost === undefined || card.card.power <= effect.powerAtMost)
      );
      if (matches.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar บนมือที่ตรงเงื่อนไขสำหรับอัญเชิญ'
        };
      }
      if (matches.length > 1) {
        const matchIds = matches.map(c => c.instanceId);
        requiredTargetCount += 1;
        minTargetCount += 1;
        targetKind = 'CARD';
        targetCandidatePool = targetCandidatePool
          ? targetCandidatePool.filter(id => matchIds.includes(id))
          : matchIds;
      }
      return null;
    }
    if (effect.kind === 'summon_from_deck') {
      const player = state.players[actorId];
      if (!player || getRemainingAvatarSlots(player) <= 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'Avatar Zone เต็ม ไม่สามารถอัญเชิญ Avatar จาก Deck ได้'
        };
      }
      const matches = player.deck.filter(card =>
        card.card.type === 'Avatar' &&
        (!effect.name || matchesCardName(card.card.name, effect.name)) &&
        (!effect.symbol || (calculateEffectiveSymbol(card) ?? card.card.symbol ?? '').includes(effect.symbol)) &&
        (!effect.color || card.card.color === effect.color) &&
        (effect.costAtMost === undefined || (card.card.cost ?? 0) <= effect.costAtMost) &&
        (effect.powerAtMost === undefined || card.card.power <= effect.powerAtMost) &&
        validateAvatarSummonRules(state, actorId, card, { fromZone: 'deck' }) === null
      );
      if (matches.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar ใน Deck ที่ตรงเงื่อนไขสำหรับอัญเชิญ'
        };
      }
      if (matches.length > 1) {
        const matchIds = matches.map(c => c.instanceId);
        requiredTargetCount += 1;
        minTargetCount += 1;
        targetKind = 'CARD';
        targetCandidatePool = targetCandidatePool
          ? targetCandidatePool.filter(id => matchIds.includes(id))
          : matchIds;
      }
      return null;
    }
    if ((effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar') &&
      effect.target === 'attached_host') {
      if (!findAttachedHostAvatarId(state, context.sourceInstanceId)) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่พบ Avatar ที่สวมใส่การ์ดใบนี้อยู่'
        };
      }
      return null;
    }
    if (effect.kind === 'return_to_deck' && effect.target === 'random_opponent_hand') {
      const oppId = conditionPlayerId(state, 'opponent', actorId);
      if (!oppId) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุมือของฝ่ายตรงข้ามได้ชัดเจน'
        };
      }
      const oppHand = state.players[oppId]?.hand ?? [];
      if (oppHand.length < effect.count) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'การ์ดบนมือฝ่ายตรงข้ามไม่เพียงพอ'
        };
      }
      return null;
    }
    if (effect.kind === 'set_avatar_rest' && effect.target === 'all_avatars_except_attacker') {
      const attackerId = state.battleContext?.attackerInstanceId ?? context.eventSubjectInstanceId;
      const aoeTargets = resolveAoeAvatarTargets(state, actorId, 'all_avatars', selectorCandidates)
        .filter(id => id !== attackerId);
      if (aoeTargets.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar อื่นบนสนามให้เปลี่ยนสภาพ'
        };
      }
      return null;
    }
    if (effect.kind === 'grant_destruction_shield' && effect.target === 'all_own_avatars') {
      const ownTargets = resolveAoeAvatarTargets(state, actorId, 'all_own_avatars', selectorCandidates);
      if (ownTargets.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar ฝ่ายเราบนสนามสำหรับป้องกันการถูกทำลาย'
        };
      }
      return null;
    }
    if (effect.kind === 'schedule_delayed_removal') {
      if (effect.target === 'attached_host' && !findAttachedHostAvatarId(state, context.sourceInstanceId)) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่พบ Avatar ที่สวมใส่การ์ดใบนี้อยู่'
        };
      }
      if (effect.target !== 'selected_avatar') return null;
    }
    if (effect.kind === 'cancel_attack') {
      const pending = state.reactionWindow?.pendingAction;
      const isBattlePending = pending?.type === 'START_ATTACK' || pending?.type === 'RESOLVE_COMBAT' || pending?.type === 'RESOLVE_LIFE_ATTACK';
      if (!state.battleContext && !isBattlePending) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มีการโจมตีที่กำลังดำเนินการอยู่'
        };
      }
      return null;
    }
    if (effect.kind === 'cancel_chain_ability') {
      if (!state.reactionWindow) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มีความสามารถใน Chain หรือหน้าต่างตอบโต้ให้ยกเลิก'
        };
      }
      return null;
    }
    if (effect.kind === 'reveal_opponent_hand') {
      const oppId = conditionPlayerId(state, 'opponent', actorId);
      if (!oppId) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุมือของฝ่ายตรงข้ามที่จะเปิดดูได้ชัดเจน'
        };
      }
      return null;
    }
    if (effect.kind === 'destroy_magic_or_land_card') {
      const hasOppMagic = survivingOpponentIds(state, actorId).some(pid => (state.players[pid]?.magicZone.length ?? 0) > 0);
      if (!hasOppMagic && !state.landMagicZone) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มีการ์ดใน Magic Zone ฝ่ายตรงข้ามหรือ Land Magic Zone ให้ทำลาย'
        };
      }
      return null;
    }
    if (effect.kind === 'bounce_from_magic_zone') {
      const magicAvatars = survivingPlayerIds(state).flatMap(pid =>
        (state.players[pid]?.magicZone ?? []).filter(c => c.card.type === 'Avatar').map(c => c.instanceId)
      );
      const filtered = selectorSet ? magicAvatars.filter(id => selectorSet.has(id)) : magicAvatars;
      if (filtered.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar ใน Magic Zone ให้ส่งกลับขึ้นมือ'
        };
      }
      requiredTargetCount += 1;
      minTargetCount += 1;
      targetKind = 'AVATAR';
      targetCandidatePool = targetCandidatePool
        ? targetCandidatePool.filter(id => filtered.includes(id))
        : filtered;
      return null;
    }

    // AoE avatar effects require at least 1 matching Avatar (All-or-Nothing)
    if (
      ('target' in effect && typeof effect.target === 'string' && isAoeAvatarTarget(effect.target)) &&
      (effect.kind === 'modify_power' || effect.kind === 'set_power' || effect.kind === 'change_symbol' ||
       effect.kind === 'change_name' || effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' ||
       effect.kind === 'banish_avatar' || effect.kind === 'set_avatar_rest' || effect.kind === 'grant_keyword')
    ) {
      const aoeTargets = resolveAoeAvatarTargets(state, actorId, effect.target, selectorCandidates);
      if (aoeTargets.length === 0) {
        return {
          clauseIndex, sourceText: clause.sourceText, isActivated, isOncePerTurn, usedThisTurn,
          status: 'UNAVAILABLE', code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar เป้าหมายที่ตรงเงื่อนไขบนสนาม (All-or-Nothing)'
        };
      }
      return null;
    }

    const needsSelectedAvatar =
      ((effect.kind === 'modify_power' || effect.kind === 'set_power' || effect.kind === 'change_symbol' ||
        effect.kind === 'change_name' || effect.kind === 'grant_keyword' || effect.kind === 'set_avatar_rest' ||
        effect.kind === 'sacrifice_avatar' || effect.kind === 'schedule_avatar_destruction' ||
        effect.kind === 'schedule_delayed_removal' ||
        effect.kind === 'relocate_to_magic_zone' || effect.kind === 'grant_destruction_shield' ||
        effect.kind === 'grant_control_change_immunity') &&
        effect.target === 'selected_avatar') ||
      ((effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar') &&
        effect.target === 'selected_avatar') ||
      ((effect.kind === 'return_to_hand' || effect.kind === 'send_to_dark_dimension') &&
        effect.target === 'selected_avatar' && (!clause.selector || !clause.selector.zones.includes('ในนรก'))) ||
      (effect.kind === 'blank_avatar_abilities' && effect.target === 'selected_avatar') ||
      effect.kind === 'swap_cost_power' ||
      effect.kind === 'change_control';

    if (needsSelectedAvatar) {
      const basePool = defaultAvatarCandidates(state);
      const filtered = basePool.filter(id => {
        if (selectorSet && !selectorSet.has(id)) return false;
        if (effect.kind === 'change_control') {
          const found = findFieldAvatar(state, id);
          if (!found || found.avatar.controllerId === actorId) return false;
        }
        return true;
      });
      if (filtered.length === 0) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Avatar เป้าหมายที่ถูกต้องบนสนาม (All-or-Nothing)'
        };
      }
      const isMultiRemoval =
        effect.kind === 'destroy_avatar' || effect.kind === 'bounce_avatar' || effect.kind === 'banish_avatar';
      const requestedCount = isMultiRemoval ? (effect.count ?? 1) : 1;
      const isUpTo = isMultiRemoval && Boolean(effect.upTo);
      if (!isUpTo && filtered.length < requestedCount) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `มี Avatar เป้าหมายที่ถูกต้องไม่ครบ ${requestedCount} ใบ (All-or-Nothing)`
        };
      }
      const effectiveMaxCount = isUpTo ? Math.min(requestedCount, filtered.length) : requestedCount;
      const effectiveMinCount = isUpTo ? Math.min(1, effectiveMaxCount) : effectiveMaxCount;
      if (!selectedAvatarCounted) {
        requiredTargetCount += effectiveMaxCount;
        minTargetCount += effectiveMinCount;
        selectedAvatarCounted = true;
      }
      targetKind = 'AVATAR';
      targetCandidatePool = targetCandidatePool
        ? targetCandidatePool.filter(id => filtered.includes(id))
        : filtered;
      return null;
    }

    if (effect.kind === 'destroy_construct' || effect.kind === 'bounce_construct' || effect.kind === 'banish_construct' ||
      (effect.kind === 'grant_destruction_shield' && effect.target === 'selected_construct') ||
      ((effect.kind === 'return_to_hand' || effect.kind === 'send_to_dark_dimension') && effect.target === 'selected_construct')) {
      const basePool = defaultConstructCandidates(state);
      const filtered = selectorSet ? basePool.filter(id => selectorSet.has(id)) : basePool;
      if (filtered.length === 0) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'ไม่มี Construct เป้าหมายที่ถูกต้องบนสนาม (All-or-Nothing)'
        };
      }
      requiredTargetCount += 1;
      minTargetCount += 1;
      targetKind = 'CONSTRUCT';
      targetCandidatePool = targetCandidatePool
        ? targetCandidatePool.filter(id => filtered.includes(id))
        : filtered;
      return null;
    }

    if (effect.kind === 'equip_modification') {
      if (!context.sourceInstanceId) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'MISSING_TARGET_BINDING',
          reason: 'ไม่พบการ์ด Modification Magic ต้นทางสำหรับสวมใส่'
        };
      }
      const legalHosts = legalModificationHostIds(state, actorId, context.sourceInstanceId, effect);
      if (legalHosts.length === 0) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: effect.countsAsModificationMagic && state.players[actorId]?.usedMagicTypesThisTurn.has('Modification')
            ? 'ใช้ Modification Magic ไปแล้วในเทิร์นนี้'
            : 'ไม่มี Avatar บนสนามที่ตรงตามเงื่อนไขการสวมใส่ (All-or-Nothing)'
        };
      }
      const providedTargets = context.selectedTargetIds ?? [];
      if (providedTargets.length > 0 && !legalHosts.includes(providedTargets[0])) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'ILLEGAL_TARGET',
          reason: 'Avatar ที่เลือกไม่ตรงตามเงื่อนไขการสวมใส่ของการ์ดใบนี้'
        };
      }
      if (legalHosts.length > 1) {
        requiredTargetCount += 1;
        minTargetCount += 1;
        targetKind = 'AVATAR';
        targetCandidatePool = targetCandidatePool
          ? targetCandidatePool.filter(id => legalHosts.includes(id))
          : legalHosts;
      }
      return null;
    }

    if (effect.kind === 'return_to_deck' && effect.target === 'source_card') {
      const sourceCard = context.sourceInstanceId ? findCardAnywhere(state, context.sourceInstanceId) : undefined;
      if (!sourceCard || sourceCard.card.type === 'Life') {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'ไม่พบการ์ดใบนี้สำหรับนำกลับเข้า Deck'
        };
      }
      return null;
    }
    if (effect.kind === 'return_to_deck' && effect.target === 'opponent_hand_reveal') {
      const oppId = conditionPlayerId(state, 'opponent', actorId);
      if (!oppId) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'AMBIGUOUS_OPPONENT_CONDITION',
          reason: 'ไม่สามารถระบุมือของฝ่ายตรงข้ามได้ชัดเจน'
        };
      }
      const oppHandCount = state.players[oppId]?.hand.length ?? 0;
      const clauseDrawsForOpp = clause.effects.some(
        other => other.kind === 'draw_cards' && other.player === 'opponent' && other.count > 0
      );
      if (oppHandCount < effect.count && !clauseDrawsForOpp) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: 'การ์ดบนมือฝ่ายตรงข้ามไม่เพียงพอ'
        };
      }
      return null;
    }
    if (effect.kind === 'return_to_deck' ||
      ((effect.kind === 'return_to_hand' || effect.kind === 'send_to_dark_dimension') &&
        (effect.target === 'selected_card' || (effect.target === 'selected_avatar' && !!clause.selector?.zones.includes('ในนรก'))))) {
      const neededCount = effect.kind === 'return_to_deck' ? effect.count : 1;
      const basePool = selectorCandidates ?? defaultFieldCardCandidates(state);
      const filtered = basePool.filter(id => {
        const card = findCardAnywhere(state, id);
        return !!card && card.card.type !== 'Life';
      });
      if (filtered.length < neededCount) {
        return {
          clauseIndex,
          sourceText: clause.sourceText,
          isActivated,
          isOncePerTurn,
          usedThisTurn,
          status: 'UNAVAILABLE',
          code: 'NO_LEGAL_TARGET',
          reason: `มีการ์ดเป้าหมายไม่ครบ ${neededCount} ใบ (All-or-Nothing)`
        };
      }
      requiredTargetCount += neededCount;
      minTargetCount += neededCount;
      targetKind = 'CARD';
      targetCandidatePool = targetCandidatePool
        ? targetCandidatePool.filter(id => filtered.includes(id))
        : filtered;
    }
    return null;
  };

  for (const effect of clause.effects) {
    const issue = inspectEffectRequirements(effect);
    if (issue) return issue;
  }

  let targetPrompt: AstTargetPrompt | undefined;
  if (requiredTargetCount > 0 && targetCandidatePool) {
    const effectiveMinTargetCount = minTargetCount > 0
      ? Math.min(minTargetCount, requiredTargetCount)
      : requiredTargetCount;
    const providedTargets = context.selectedTargetIds ?? [];
    const candidateSet = new Set(targetCandidatePool);
    const uniqueProvided = new Set(providedTargets);
    const allProvidedLegal =
      providedTargets.length >= effectiveMinTargetCount &&
      providedTargets.length <= requiredTargetCount &&
      uniqueProvided.size === providedTargets.length &&
      providedTargets.every(id => candidateSet.has(id));
    if (!allProvidedLegal) {
      const isUpToRange = effectiveMinTargetCount < requiredTargetCount;
      targetPrompt = {
        requiredCount: requiredTargetCount,
        ...(isUpToRange ? { minCount: effectiveMinTargetCount } : {}),
        targetKind,
        candidateIds: targetCandidatePool,
        label: isUpToRange
          ? targetKind === 'AVATAR'
            ? `เลือก Avatar เป้าหมายไม่เกิน ${requiredTargetCount} ใบ`
            : targetKind === 'CONSTRUCT'
              ? `เลือก Construct เป้าหมายไม่เกิน ${requiredTargetCount} ใบ`
              : `เลือกการ์ดเป้าหมายไม่เกิน ${requiredTargetCount} ใบ`
          : targetKind === 'AVATAR'
            ? `เลือก Avatar เป้าหมาย ${requiredTargetCount} ใบ`
            : targetKind === 'CONSTRUCT'
              ? `เลือก Construct เป้าหมาย ${requiredTargetCount} ใบ`
              : `เลือกการ์ดเป้าหมาย ${requiredTargetCount} ใบ`
      };
    }
  }

  return {
    clauseIndex,
    sourceText: clause.sourceText,
    isActivated,
    isOncePerTurn,
    usedThisTurn,
    status: costPrompt || targetPrompt || modalPrompt || dicePrompt ? 'NEEDS_INPUT' : 'READY',
    ...(costPrompt ? { costPrompt } : {}),
    ...(targetPrompt ? { targetPrompt } : {}),
    ...(modalPrompt ? { modalPrompt } : {}),
    ...(dicePrompt ? { dicePrompt } : {})
  };
}

/**
 * Phase 10: Compiles a single validated AST clause (including ACTIVATED and
 * ONCE_PER_TURN clauses) into an `EffectPlan`.
 */
export function compileAstClauseToEffectPlan(
  state: GameState,
  ast: AiEffectAst,
  clauseIndex: number,
  context: AstAdapterContext
): AstAdapterResult {
  const req = analyzeAstClauseRequirements(state, ast, clauseIndex, context);
  if (req.status === 'UNSUPPORTED' || req.status === 'UNAVAILABLE') {
    return fail(req.code ?? 'ENGINE_REJECTED', req.reason ?? 'ความสามารถไม่สามารถทำงานได้');
  }
  if (req.status === 'NEEDS_INPUT') {
    if (req.modalPrompt) {
      return fail('MISSING_TARGET_BINDING', req.modalPrompt.promptLabel);
    }
    if (req.costPrompt) {
      return fail('MISSING_COST_BINDING', req.costPrompt.label);
    }
    return fail('MISSING_TARGET_BINDING', req.targetPrompt?.label ?? 'ต้องเลือกเป้าหมายก่อนสั่งใช้');
  }

  const clause = ast.clauses[clauseIndex];
  const actorId = context.actorId;
  const targetQueue = [...(context.selectedTargetIds ?? [])];
  const costQueue = [...(context.costInstanceIds ?? [])];
  const conditions: EffectCondition[] = [];
  const costs: EffectCost[] = [];
  const effects: EffectDefinition[] = [];
  const sequence: NonNullable<EffectPlan['sequence']> = [];
  const stateFlags = { pendingChoiceRequired: false };

  const clauseFail = compileClauseBodyIntoPlan(
    state,
    clause,
    actorId,
    context,
    targetQueue,
    costQueue,
    conditions,
    costs,
    effects,
    sequence,
    stateFlags
  );
  if (clauseFail) return clauseFail;

  if (effects.length === 0) {
    return fail('EMPTY_PLAN', 'The clause compiles to no engine effect steps');
  }
  return {
    ok: true,
    pendingChoiceRequired: stateFlags.pendingChoiceRequired,
    plan: {
      actorId,
      ...(context.sourceCardType ? { sourceCardType: context.sourceCardType } : {}),
      ...(context.sourceInstanceId ? { sourceInstanceId: context.sourceInstanceId } : {}),
      ...(conditions.length ? { conditions } : {}),
      ...(costs.length ? { costs } : {}),
      effects,
      sequence
    }
  };
}

function markClauseActivatedOnField(
  state: GameState,
  sourceInstanceId: string,
  clauseIndex: number
): GameState {
  const patchCard = (card: CardInstance): CardInstance => {
    if (card.instanceId !== sourceInstanceId) return card;
    const prev = card.aiActivatedClausesThisTurn ?? [];
    if (prev.includes(clauseIndex)) return card;
    return { ...card, aiActivatedClausesThisTurn: [...prev, clauseIndex] };
  };
  let found = false;
  const players = Object.fromEntries(
    Object.entries(state.players).map(([pid, player]) => {
      const hasInZone =
        player.avatarZone.some(c => c.instanceId === sourceInstanceId) ||
        player.constructZone.some(c => c.instanceId === sourceInstanceId) ||
        player.magicZone.some(c => c.instanceId === sourceInstanceId) ||
        player.hell.some(c => c.instanceId === sourceInstanceId);
      if (!hasInZone) return [pid, player];
      found = true;
      return [pid, {
        ...player,
        avatarZone: player.avatarZone.map(patchCard),
        constructZone: player.constructZone.map(patchCard),
        magicZone: player.magicZone.map(patchCard),
        hell: player.hell.map(patchCard)
      }];
    })
  );
  const landMagicZone = state.landMagicZone?.instanceId === sourceInstanceId
    ? (() => { found = true; return patchCard(state.landMagicZone!); })()
    : state.landMagicZone;
  return found ? { ...state, players, landMagicZone } : state;
}

/**
 * Phase 10: Executes one validated AST clause (including ACTIVATED and
 * ONCE_PER_TURN abilities on Avatar, Construct, or Land Magic) atomically via
 * `resolveEffectPlan()`, recording per-turn usage only on success and
 * recomputing continuous auras afterwards.
 */
export function executeAstClause(
  state: GameState,
  ast: AiEffectAst,
  clauseIndex: number,
  context: AstAdapterContext
): AstExecutionResult {
  const compiled = compileAstClauseToEffectPlan(state, ast, clauseIndex, context);
  if (compiled.ok === false) return { ok: false, state, logs: [], reason: compiled.reason, code: compiled.code };
  const result = resolveEffectPlan(state, compiled.plan);
  if (!result.ok) return { ...result, code: 'ENGINE_REJECTED' };

  const clause = ast.clauses[clauseIndex];
  let nextState = result.state;
  if (clause?.timing?.frequency === 'ONCE_PER_TURN' && context.sourceInstanceId) {
    nextState = markClauseActivatedOnField(nextState, context.sourceInstanceId, clauseIndex);
  }
  nextState = recomputeContinuousEffects(nextState);
  return { ok: true, state: nextState, logs: result.logs };
}

// ---------------------------------------------------------------------------
// Phase 9.3 — continuous effect registration bridge
// ---------------------------------------------------------------------------

export type AstContinuousFailureCode =
  | 'AST_NOT_COMPILE_CANDIDATE'
  | 'AST_HAS_UNSUPPORTED_REASONS'
  | 'AST_HAS_UNRESOLVED_CLAUSES'
  | 'NO_CONTINUOUS_CLAUSES'
  | 'MISSING_SOURCE_BINDING'
  | 'SOURCE_NOT_ON_FIELD'
  | 'LAYER_MISMATCH'
  | 'LAYER_ASSIGNMENT_AMBIGUOUS';

export type AstContinuousRegistrationResult =
  | { ok: true; state: GameState; sourceInstanceId: string; registeredCount: number }
  | { ok: false; code: AstContinuousFailureCode; reason: string };

function legalModificationHostIds(
  state: GameState,
  actorId: string,
  sourceInstanceId: string,
  effect: Extract<AstEffect, { kind: 'equip_modification' }>
): string[] {
  const actor = state.players[actorId];
  if (!actor) return [];
  if (effect.countsAsModificationMagic && actor.usedMagicTypesThisTurn.has('Modification')) {
    return [];
  }
  const allowedZones: ReadonlyArray<'hand' | 'magicZone' | 'hell'> =
    effect.fromZone === 'hell'
      ? ['hell']
      : effect.fromZone === 'hand'
        ? ['hand']
        : ['hand', 'magicZone', 'hell'];
  let sourceCard: CardInstance | undefined;
  for (const z of allowedZones) {
    const found = actor[z].find(card => card.instanceId === sourceInstanceId);
    if (found) {
      sourceCard = found;
      break;
    }
  }
  if (!sourceCard) return [];

  const normColor = (c: string | undefined) => (c ?? '').trim().replace(/^สี/, '');
  const hostIds: string[] = [];
  for (const pid of survivingPlayerIds(state)) {
    if (effect.controller === 'self' && pid !== actorId) continue;
    if (effect.controller === 'opponent' && pid === actorId) continue;
    const p = state.players[pid];
    if (!p) continue;
    for (const avatar of p.avatarZone) {
      const legality = checkModificationEquip(sourceCard.card, avatar.card, avatar, actorId);
      if (!legality.legal) continue;
      if (effect.symbol && !(calculateEffectiveSymbol(avatar) ?? '').includes(effect.symbol)) continue;
      if (effect.name && !cardMatchesName(avatar, effect.name.value, effect.name.kind === 'exact-name')) continue;
      if (effect.color && normColor(calculateEffectiveColor(avatar)) !== normColor(effect.color)) continue;
      if (effect.costAtMost !== undefined && calculateEffectiveCost(avatar) > effect.costAtMost) continue;
      if (effect.costAtLeast !== undefined && calculateEffectiveCost(avatar) < effect.costAtLeast) continue;
      if (
        effect.textBoxIncludes &&
        !(avatar.card.mainEffect ?? '').normalize('NFC').includes(effect.textBoxIncludes.normalize('NFC'))
      ) continue;
      hostIds.push(avatar.instanceId);
    }
  }
  return hostIds;
}

/**
 * Rule Book 3.2 pp.15-17: Layer 1 is a direct effect on the source Avatar
 * itself or an attached Modification Magic on its host Avatar; every indirect
 * aura (from Avatar, Construct, or Land Magic) is Layer 2.
 */
function continuousLayerFailure(
  effect: AiEffectClause['continuousEffects'][number],
  sourceCardType: string,
  sourceLabel: string,
  sourceCardSubtype?: string | null
): { code: AstContinuousFailureCode; reason: string } | null {
  const isAttachedModHostBuff =
    sourceCardType === 'Magic' &&
    sourceCardSubtype === 'Modification' &&
    effect.onlyAttachedHost === true;
  if (isAttachedModHostBuff) {
    if (effect.layer !== 1) {
      return { code: 'LAYER_MISMATCH', reason: `Attached Modification Magic host buff on ${sourceLabel} must be Layer 1, got Layer ${effect.layer}` };
    }
    return null;
  }
  const selfTargeted = effect.targetSelf === true;
  if (selfTargeted && effect.layer !== 1) {
    return { code: 'LAYER_MISMATCH', reason: `Self-targeting continuous effect on ${sourceLabel} must be Layer 1, got Layer ${effect.layer}` };
  }
  if (!selfTargeted && effect.layer !== 2) {
    return { code: 'LAYER_MISMATCH', reason: `Indirect continuous aura from ${sourceLabel} must be Layer 2, got Layer ${effect.layer}` };
  }
  if (effect.layer === 1 && sourceCardType !== 'Avatar') {
    return { code: 'LAYER_ASSIGNMENT_AMBIGUOUS', reason: `Layer 1 is reserved for direct effects on the source Avatar itself or attached Modification Magic; ${sourceLabel} (${sourceCardType}) cannot carry a self-targeting Layer 1 effect` };
  }
  return null;
}

/**
 * Phase 9.3 — registers validated CONTINUOUS clauses from a compiled AST onto
 * the source `CardInstance` so the existing `recomputeContinuousEffects()`
 * pipeline evaluates them automatically.
 *
 * Contract:
 * - Purely deterministic: no Gemini call, no network, no AI output trusted
 *   beyond the already-validated AST.
 * - Writes ONLY the dedicated `aiCompiledContinuousEffects` field, isolated
 *   from `cardTextContinuousEffects`, so parser re-registration (PR #53 fix)
 *   never overwrites or wipes AI registrations.
 * - Registration is idempotent: the field is REPLACED, never appended, so
 *   re-registering the same source can never duplicate modifiers.
 * - Fails closed on any ambiguity: non-candidate ASTs, unresolved clauses,
 *   sources not on an active field zone, and ambiguous layer assignments.
 */
export function registerAstContinuousEffects(
  state: GameState,
  ast: AiEffectAst,
  context: AstAdapterContext
): AstContinuousRegistrationResult {
  if (ast.status !== 'COMPILE_CANDIDATE') {
    return { ok: false, code: 'AST_NOT_COMPILE_CANDIDATE', reason: `AST status "${ast.status}" is not registrable; route to the Universal Manual Resolver` };
  }
  if (ast.unsupportedReasons.length > 0) {
    return { ok: false, code: 'AST_HAS_UNSUPPORTED_REASONS', reason: `Compiler reported unsupported reasons: ${ast.unsupportedReasons.join('; ')}` };
  }
  const continuous: AiEffectClause['continuousEffects'] = [];
  for (const clause of ast.clauses) {
    if (clause.unresolved.length > 0) {
      return { ok: false, code: 'AST_HAS_UNRESOLVED_CLAUSES', reason: `Clause "${clause.sourceText}" has unresolved fragments: ${clause.unresolved.join('; ')}` };
    }
    continuous.push(...clause.continuousEffects);
  }
  if (continuous.length === 0) {
    return { ok: false, code: 'NO_CONTINUOUS_CLAUSES', reason: 'The AST carries no continuous effect to register' };
  }
  if (!context.sourceInstanceId) {
    return { ok: false, code: 'MISSING_SOURCE_BINDING', reason: 'Registering continuous effects requires the source instance binding' };
  }

  // The source must already sit on an active field zone (Avatar Zone,
  // Construct Zone, relocated Magic-Zone Avatar, attached Modification Magic,
  // or the shared Land Magic Zone).
  let sourceLocation: {
    playerId?: string;
    zone: 'avatarZone' | 'constructZone' | 'magicZone' | 'landMagicZone' | 'attached';
    hostAvatarId?: string;
    cardType: string;
    cardSubtype?: string | null;
  } | undefined;
  for (const playerId of survivingPlayerIds(state)) {
    const player = state.players[playerId];
    if (!player) continue;
    for (const zone of ['avatarZone', 'constructZone', 'magicZone'] as const) {
      const found = player[zone].find(card => card.instanceId === context.sourceInstanceId);
      if (found) sourceLocation = { playerId, zone, cardType: found.card.type, cardSubtype: found.card.subtype };
    }
    if (!sourceLocation) {
      for (const host of player.avatarZone) {
        const attached = host.attachedInstances.find(card => card.instanceId === context.sourceInstanceId);
        if (attached) {
          sourceLocation = {
            playerId,
            zone: 'attached',
            hostAvatarId: host.instanceId,
            cardType: attached.card.type,
            cardSubtype: attached.card.subtype
          };
          break;
        }
      }
    }
  }
  if (!sourceLocation && state.landMagicZone?.instanceId === context.sourceInstanceId) {
    sourceLocation = { zone: 'landMagicZone', cardType: state.landMagicZone.card.type, cardSubtype: state.landMagicZone.card.subtype };
  }
  if (!sourceLocation) {
    return { ok: false, code: 'SOURCE_NOT_ON_FIELD', reason: `Source ${context.sourceInstanceId} is not on an active field zone; continuous effects only register from Avatar, Construct, Modification, or Land Magic zones` };
  }
  const isLandSource = sourceLocation.zone === 'landMagicZone';
  const isAttachedMod = sourceLocation.zone === 'attached';
  const isFieldSource = sourceLocation.cardType === 'Avatar' || sourceLocation.cardType === 'Construct' || isLandSource || isAttachedMod;
  if (!isFieldSource) {
    return { ok: false, code: 'SOURCE_NOT_ON_FIELD', reason: `Source ${context.sourceInstanceId} (${sourceLocation.cardType}) is not an Avatar, Construct, Modification, or Land Magic continuous source` };
  }

  // Validate every effect's layer assignment BEFORE writing anything, then
  // normalize into the engine's `ContinuousPowerEffect` shape (the AST schema
  // guarantees layer/powerMod are present; the guard keeps this fail-closed).
  const typedContinuous: ContinuousPowerEffect[] = [];
  for (const effect of continuous) {
    if (effect.layer !== 1 && effect.layer !== 2) {
      return { ok: false, code: 'LAYER_MISMATCH', reason: `Continuous effect on ${context.sourceInstanceId} has no unambiguous layer assignment` };
    }
    const layerFailure = continuousLayerFailure(
      effect,
      sourceLocation.cardType,
      `${context.sourceInstanceId} (${sourceLocation.cardType})`,
      sourceLocation.cardSubtype
    );
    if (layerFailure) return { ok: false, ...layerFailure };
    typedContinuous.push({ ...effect, layer: effect.layer, powerMod: effect.powerMod });
  }

  const writeRegistration = (card: CardInstance): CardInstance =>
    card.instanceId === context.sourceInstanceId
      ? { ...card, aiCompiledContinuousEffects: typedContinuous }
      : card;

  let players = state.players;
  if (sourceLocation.playerId) {
    const player = players[sourceLocation.playerId];
    if (!player) {
      return { ok: false, code: 'SOURCE_NOT_ON_FIELD', reason: `Source ${context.sourceInstanceId} sits on a player who no longer exists in the game state` };
    }
    if (sourceLocation.zone === 'attached') {
      const updatedAvatars = player.avatarZone.map(host =>
        host.instanceId === sourceLocation!.hostAvatarId
          ? { ...host, attachedInstances: host.attachedInstances.map(writeRegistration) }
          : host
      );
      players = { ...players, [sourceLocation.playerId]: { ...player, avatarZone: updatedAvatars } };
    } else {
      const zoneCards = sourceLocation.zone === 'avatarZone' ? player.avatarZone
        : sourceLocation.zone === 'constructZone' ? player.constructZone
        : player.magicZone;
      const updated = zoneCards.map(writeRegistration);
      const patched = sourceLocation.zone === 'avatarZone' ? { avatarZone: updated }
        : sourceLocation.zone === 'constructZone' ? { constructZone: updated }
        : { magicZone: updated };
      players = { ...players, [sourceLocation.playerId]: { ...player, ...patched } };
    }
  }
  const landMagicZone = isLandSource && state.landMagicZone
    ? writeRegistration(state.landMagicZone)
    : state.landMagicZone;
  return {
    ok: true,
    state: { ...state, players, landMagicZone },
    sourceInstanceId: context.sourceInstanceId,
    registeredCount: continuous.length
  };
}
