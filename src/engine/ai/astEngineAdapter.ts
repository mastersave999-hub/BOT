import { matchesCardName } from '../cardTextAdapter';
import { getOriginalOwnerId } from '../gameRules';
import {
  resolveEffectPlan,
  type EffectCondition,
  type EffectCost,
  type EffectDefinition,
  type EffectPlan,
  type EffectResolution
} from '../effectResolver';
import type { AiEffectAst, AiEffectClause } from './effectAst';
import type { CardInstance, GameState } from '../types';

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
 * - Continuous effects are Phase 9.3 scope and are rejected here.
 */

type AstSelector = NonNullable<AiEffectClause['selector']>;
type AstEffect = AiEffectClause['effects'][number];

export const SUPPORTED_ONE_SHOT_AST_KINDS = [
  'draw_self',
  'modify_power',
  'set_power',
  'change_symbol',
  'destroy_avatar',
  'bounce_avatar',
  'banish_avatar',
  'destroy_construct',
  'return_to_deck',
  'scout_cards',
  'mill_self',
  'search_deck_to_hand',
  'search_deck_or_hell_to_hand',
  'recover_from_hell',
  'summon_from_hell',
  'grant_keyword',
  'change_control'
] as const;

export type SupportedOneShotAstKind = (typeof SUPPORTED_ONE_SHOT_AST_KINDS)[number];

const SUPPORTED_ONE_SHOT_KIND_SET = new Set<string>(SUPPORTED_ONE_SHOT_AST_KINDS);

const SUPPORTED_COST_KINDS = new Set<string>(['discard_from_hand', 'sacrifice_avatar']);

export type AstAdapterFailureCode =
  | 'INVALID_ACTOR'
  | 'AST_NOT_COMPILE_CANDIDATE'
  | 'AST_HAS_UNRESOLVED_CLAUSES'
  | 'AST_HAS_UNSUPPORTED_REASONS'
  | 'CONTINUOUS_EFFECTS_ARE_PHASE_9_3'
  | 'ONCE_PER_TURN_NOT_TRACKED'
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
  if (selector.symbol !== undefined && !(card.card.symbol ?? '').includes(selector.symbol)) return false;
  if (selector.cost && (selector.cost.comparison === 'at_most'
    ? card.card.cost > selector.cost.value
    : card.card.cost < selector.cost.value)) return false;
  if (selector.rested !== undefined && card.isRested !== selector.rested) return false;
  if (selector.keywords && selector.keywords.length > 0 && !selector.keywords.some(keyword =>
    (card.card.mainEffect ?? '').includes(keyword) ||
    (card.keywordGrants ?? []).some(grant => grant.keyword === keyword) ||
    (card.grantedKeywords ?? []).includes(keyword))) return false;
  if (selector.name && !matchesCardName(card.card.name, selector.name)) return false;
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
      if (!SUPPORTED_ONE_SHOT_KIND_SET.has(effect.kind)) {
        return fail('UNSUPPORTED_EFFECT_KIND', `Effect kind "${effect.kind}" has no verified one-shot adapter mapping`);
      }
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

function compileConditions(
  state: GameState,
  clause: AiEffectClause,
  actorId: string
): { ok: true; conditions: EffectCondition[] } | AstAdapterFailure {
  const conditions: EffectCondition[] = [];
  for (const condition of clause.conditions) {
    const playerId = conditionPlayerId(state, condition.controller, actorId);
    if (!playerId) {
      return fail('AMBIGUOUS_OPPONENT_CONDITION', `Clause "${clause.sourceText}" scopes a condition to "opponent" but ${survivingOpponentIds(state, actorId).length} surviving opponents make it ambiguous`);
    }
    if (condition.kind === 'avatar_name') {
      conditions.push({ kind: 'player_has_avatar', playerId, nameIncludes: condition.name.value, matching: condition.name.matching });
    } else if (condition.kind === 'avatar_symbol') {
      conditions.push({ kind: 'player_has_avatar_symbol', playerId, symbol: condition.symbol });
    } else if (condition.kind === 'hell_count') {
      conditions.push({
        kind: 'player_hell_count', playerId, minimum: condition.minimum,
        ...(condition.cardType ? { cardType: condition.cardType } : {}),
        ...(condition.nameIncludes ? { nameIncludes: condition.nameIncludes } : {}),
        ...(condition.matching ? { matching: condition.matching } : {})
      });
    } else if (condition.kind === 'zone_count') {
      conditions.push({ kind: 'player_zone_count', playerId, zone: condition.zone, comparison: condition.comparison, value: condition.value });
    } else if (condition.kind === 'construct_name') {
      conditions.push({ kind: 'player_has_construct', playerId, nameIncludes: condition.name.value, matching: condition.name.matching });
    } else {
      conditions.push({ kind: 'player_is_critical', playerId });
    }
  }
  return { ok: true, conditions };
}

function compileCostStep(
  state: GameState,
  clause: AiEffectClause,
  actorId: string,
  costQueue: string[]
): { ok: true; costs: EffectCost[] } | AstAdapterFailure {
  const cost = clause.cost!;
  const count = cost.count;
  if (costQueue.length < count) {
    return fail('MISSING_COST_BINDING', `Clause "${clause.sourceText}" requires ${count} cost card(s) but the context provides only ${costQueue.length}`);
  }
  const ids = costQueue.splice(0, count);
  const selector = 'selector' in cost ? cost.selector ?? null : null;
  if (cost.kind === 'discard_from_hand') {
    const hand = state.players[actorId]?.hand ?? [];
    const selected = ids.map(id => hand.find(card => card.instanceId === id));
    if (selected.some(card => !card)) {
      return fail('ILLEGAL_COST', `Clause "${clause.sourceText}" discards a card that is not in ${actorId}'s hand`);
    }
    for (const card of selected as CardInstance[]) {
      if (!selectorMatchesCard(card, selector)) {
        return fail('ILLEGAL_COST', `Cost card ${card.instanceId} does not satisfy the clause selector`);
      }
    }
    return { ok: true, costs: [{ kind: 'discard_from_hand', playerId: actorId, instanceIds: ids }] };
  }
  // sacrifice_avatar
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

type AstDuration = 'END_OF_BATTLE' | 'END_OF_TURN' | 'NEXT_DRAW_PHASE' | 'PERMANENT';

function expiresAtFor(duration: AstDuration): 'END_OF_TURN' | 'END_OF_BATTLE' | 'DRAW_PHASE' {
  return duration === 'NEXT_DRAW_PHASE' ? 'DRAW_PHASE' : duration === 'END_OF_BATTLE' ? 'END_OF_BATTLE' : 'END_OF_TURN';
}

type EffectStepResult =
  | { ok: true; effect: EffectDefinition; pendingChoice?: boolean }
  | AstAdapterFailure;

function takeTargets(queue: string[], count: number, clause: AiEffectClause): { ok: true; ids: string[] } | AstAdapterFailure {
  if (queue.length < count) {
    return fail('MISSING_TARGET_BINDING', `Clause "${clause.sourceText}" requires ${count} player-selected target(s) but the context provides only ${queue.length}`);
  }
  return { ok: true, ids: queue.splice(0, count) };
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
  candidates: string[] | null
): EffectStepResult {
  const label = clause.sourceText;
  switch (effect.kind) {
    case 'draw_self': {
      const deckCount = (state.players[actorId]?.deck ?? []).filter(card => card.card.type !== 'Life').length;
      if (deckCount < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" draws ${effect.count} but the Deck holds only ${deckCount} drawable card(s)`);
      }
      return { ok: true, effect: { kind: 'draw', playerId: actorId, count: effect.count } };
    }
    case 'mill_self':
      return { ok: true, effect: { kind: 'mill', playerId: actorId, count: effect.count } };
    case 'modify_power':
    case 'set_power':
    case 'change_symbol': {
      const bound = bindSelectedOrSourceTarget(clause, effect, context, targetQueue, candidates);
      if (bound.ok === false) return bound;
      const invalid = validateAvatarTarget(state, bound.targetId, clause, candidates);
      if (invalid) return invalid;
      if (effect.kind === 'modify_power') {
        return { ok: true, effect: effect.duration === 'PERMANENT'
          ? { kind: 'modify_power', targetId: bound.targetId, amount: effect.amount, permanent: true }
          : { kind: 'modify_power', targetId: bound.targetId, amount: effect.amount,
            layer: effect.duration === 'END_OF_BATTLE' ? 4 : 1,
            expiresAt: expiresAtFor(effect.duration) } };
      }
      if (effect.kind === 'set_power') {
        return { ok: true, effect: {
          kind: 'set_power', targetId: bound.targetId, value: effect.value,
          layer: effect.duration === 'END_OF_BATTLE' ? 4 : 1,
          expiresAt: expiresAtFor(effect.duration)
        } };
      }
      return { ok: true, effect: {
        kind: 'change_symbol', targetId: bound.targetId, symbol: effect.symbol,
        layer: 1, expiresAt: expiresAtFor(effect.duration)
      } };
    }
    case 'destroy_avatar':
    case 'bounce_avatar':
    case 'banish_avatar': {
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
        const ids = takeTargets(targetQueue, 1, clause);
        if (ids.ok === false) return ids;
        targetId = ids.ids[0];
      }
      const invalid = validateAvatarTarget(state, targetId, clause, candidates);
      if (invalid) return invalid;
      return { ok: true, effect: { kind: effect.kind, targetId } };
    }
    case 'destroy_construct': {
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
      return { ok: true, effect: { kind: 'destroy_construct', targetId } };
    }
    case 'return_to_deck': {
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
        ...(effect.unselectedDeckPosition ? { unselectedDeckPosition: effect.unselectedDeckPosition } : {})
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
      const hell = state.players[actorId]?.hell ?? [];
      const references = effect.name ? [effect.name, ...(effect.alternateNames ?? [])] : [];
      const matches = hell.filter(card => card.card.type === effect.cardType &&
        (!effect.magicSubtype || card.card.subtype === effect.magicSubtype) &&
        (references.length === 0 || references.some(reference => matchesCardName(card.card.name, reference))));
      if (matches.length < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" recovers ${effect.count} card(s) but Hell holds ${matches.length} match(es)`);
      }
      const names = references.length ? { names: references.map(reference => ({ value: reference.value, matching: reference.matching })) } : {};
      if (matches.length === effect.count) {
        // Deterministic: Hell holds exactly the requested number of matches.
        return { ok: true, effect: {
          kind: 'recover_from_hell', playerId: actorId, count: effect.count,
          instanceIds: matches.map(card => card.instanceId),
          destination: effect.destination, cardType: effect.cardType,
          ...(effect.magicSubtype ? { magicSubtype: effect.magicSubtype } : {}),
          ...names
        } };
      }
      // Ambiguous: the existing pendingHellChoice pipeline lets the player choose.
      return { ok: true, pendingChoice: true, effect: {
        kind: 'recover_from_hell', playerId: actorId, count: effect.count,
        instanceIds: [], destination: effect.destination, cardType: effect.cardType,
        ...(effect.magicSubtype ? { magicSubtype: effect.magicSubtype } : {}),
        ...names
      } };
    }
    case 'summon_from_hell': {
      const hell = state.players[actorId]?.hell ?? [];
      const matches = hell.filter(card => card.card.type === 'Avatar' &&
        (!effect.name || matchesCardName(card.card.name, effect.name)) &&
        (!effect.symbol || (card.card.symbol ?? '').includes(effect.symbol)) &&
        (effect.powerAtMost === undefined || card.card.power <= effect.powerAtMost));
      if (matches.length < effect.count) {
        return fail('NO_LEGAL_TARGET', `Clause "${label}" summons ${effect.count} Avatar(s) but Hell holds ${matches.length} match(es)`);
      }
      const filters = {
        ...(effect.name ? { names: [{ value: effect.name.value, matching: effect.name.matching }] } : {}),
        ...(effect.symbol ? { symbol: effect.symbol } : {}),
        ...(effect.powerAtMost !== undefined ? { powerAtMost: effect.powerAtMost } : {})
      };
      if (matches.length === effect.count) {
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
    case 'grant_keyword': {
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
        const ids = takeTargets(targetQueue, 1, clause);
        if (ids.ok === false) return ids;
        targetId = ids.ids[0];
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
      const ids = takeTargets(targetQueue, 1, clause);
      if (ids.ok === false) return ids;
      const targetId = ids.ids[0];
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
    default:
      return fail('UNSUPPORTED_EFFECT_KIND', `Effect kind "${(effect as { kind: string }).kind}" has no verified one-shot adapter mapping`);
  }
}

function bindSelectedOrSourceTarget(
  clause: AiEffectClause,
  effect: Extract<AstEffect, { target: 'selected_avatar' | 'source_avatar' }>,
  context: AstAdapterContext,
  targetQueue: string[],
  candidates: string[] | null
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
  const ids = takeTargets(targetQueue, 1, clause);
  if (ids.ok === false) return ids;
  return { ok: true, targetId: ids.ids[0] };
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
  let pendingChoiceRequired = false;

  for (const [clauseIndex, clause] of ast.clauses.entries()) {
    const compiledConditions = compileConditions(state, clause, actorId);
    if (compiledConditions.ok === false) return compiledConditions;
    conditions.push(...compiledConditions.conditions);

    const selector = clause.selector ?? null;
    const candidates = selector ? resolveSelectorCandidates(state, selector, actorId) : null;

    // Pre-colon Cost steps come before the clause's post-colon Effect steps.
    if (clause.cost) {
      const compiledCosts = compileCostStep(state, clause, actorId, costQueue);
      if (compiledCosts.ok === false) return compiledCosts;
      for (const cost of compiledCosts.costs) {
        costs.push(cost);
        sequence.push({ kind: 'cost', cost });
      }
    }

    for (const effect of clause.effects) {
      const compiled = compileEffectStep(state, clause, effect, actorId, context, targetQueue, candidates);
      if (compiled.ok === false) return compiled;
      if (compiled.pendingChoice) {
        // A pending player choice must be the plan's final step; anything after
        // it would run before the choice resolves and break All-or-Nothing.
        if (clauseIndex !== ast.clauses.length - 1 || clause.effects.length !== 1) {
          return fail('PENDING_CHOICE_MUST_BE_FINAL_STEP', `Clause "${clause.sourceText}" opens a player choice and must be the final single-effect clause`);
        }
        pendingChoiceRequired = true;
      }
      effects.push(compiled.effect);
      sequence.push({ kind: 'effect', effect: compiled.effect });
    }
  }

  if (effects.length === 0) {
    return fail('EMPTY_PLAN', 'The AST compiles to no engine effect steps');
  }
  return {
    ok: true,
    pendingChoiceRequired,
    plan: {
      actorId,
      ...(context.sourceCardType ? { sourceCardType: context.sourceCardType } : {}),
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
