import type { EffectCondition, EffectCost, EffectDefinition } from './effectResolver';
import { resolveEffectPlan } from './effectResolver';
import { parseCardText, toTriggerAbility } from './cardTextAdapter';
import { isCardAbilitiesBlanked, recomputeContinuousEffects } from './continuousEffects';
import {
  evaluateCachedAiTriggeredClauses,
  resolveCachedAiTriggeredClauses,
  type InteractiveTriggerCandidate
} from './ai/runtimeFallback';
import {
  analyzeAstClauseRequirements,
  compileAstClauseToEffectPlan,
  registerAstContinuousEffects,
  type AstAdapterContext,
  type AstClauseRequirements
} from './ai/astEngineAdapter';
import { normalizeCardText, validateCompiledAst } from './ai/effectAst';
import type { EffectCache } from './ai/effectCache';
import type { GameEvent } from './gameEvents';
import type { CardInstance, GameState, PendingInteractiveTrigger, ReactionTrigger } from './types';

export type TriggerFrequency = 'EACH_EVENT' | 'ONCE_PER_TURN';

export type TriggerSourceZone =
  | 'avatarZone'
  | 'constructZone'
  | 'magicZone'
  | 'landMagicZone'
  | 'attached'
  | 'hell';

export interface TriggerBridgeOptions {
  /** Optional injectable AI EffectCache (for tests); defaults to runtime singleton. */
  aiCache?: EffectCache;
}

export interface TriggerAbility {
  id: string;
  eventType: GameEvent['type'];
  frequency?: TriggerFrequency;
  /** Optional predicates keep trigger matching typed; card text is never parsed here. */
  sourceInstanceId?: string;
  actorRelation?: 'SELF' | 'OPPONENT';
  eventSubject?: 'SOURCE' | 'SOURCE_OR_TARGET';
  /** Effects with an empty targetId bind to the event's subject (e.g. the attacking Avatar). */
  targetFromEvent?: 'EVENT_SUBJECT';
  requiresExactGemPaid?: boolean;
  requiresPaidCost?: boolean;
  requiresDestroyedDefender?: boolean;
  requiresAnyOpponentBattleKill?: boolean;
  requiresConstructDestroyed?: boolean;
  requiresMagicSubtype?: import('./types').MagicSubtype;
  requiresHeroWeaponMagic?: boolean;
  phase?: import('./types').Phase;
  /** Optional explicit zone whitelist (e.g. when printed text permits triggering from Magic Zone or Hell). */
  allowedZones?: TriggerSourceZone[];
  conditions?: EffectCondition[];
  effects: EffectDefinition[];
  costs?: EffectCost[];
}

export interface TriggerMatch {
  ability: TriggerAbility;
  source: CardInstance;
  controllerId: string;
  event: GameEvent;
}

export interface TriggerResolution {
  ok: boolean;
  state: GameState;
  resolved: string[];
  pending: TriggerMatch[];
  /** Phase 11.2b: newly queued NEEDS_INPUT AI triggers awaiting controller selection. */
  pendingInteractive?: PendingInteractiveTrigger[];
  reason?: string;
}

export interface InteractiveTriggerSelection {
  actorId: string;
  selectedTargetIds?: string[];
  costInstanceIds?: string[];
  selectedModalOptionIndex?: number;
  diceRollResults?: number[];
}

export type InteractiveTriggerResolveOutcome =
  | { ok: true; status: 'RESOLVED'; state: GameState; logs: string[] }
  | { ok: true; status: 'NEEDS_INPUT'; state: GameState; trigger: PendingInteractiveTrigger; requirements: AstClauseRequirements }
  | { ok: false; status: 'UNAVAILABLE'; state: GameState; reason: string }
  | { ok: false; status: 'MANUAL'; state: GameState; code: string; reason: string }
  | { ok: false; status: 'REJECTED'; state: GameState; reason: string };

interface TriggerCandidateEntry {
  source: CardInstance;
  zone: TriggerSourceZone;
}

function allFieldCardEntries(state: GameState): TriggerCandidateEntry[] {
  const entries: TriggerCandidateEntry[] = [];
  const visit = (card: CardInstance, zone: TriggerSourceZone) => {
    entries.push({ source: card, zone });
    card.attachedInstances.forEach(attached => visit(attached, 'attached'));
  };
  for (const playerId of state.playerOrder) {
    const player = state.players[playerId];
    if (!player) continue;
    player.avatarZone.forEach(card => visit(card, 'avatarZone'));
    player.constructZone.forEach(card => visit(card, 'constructZone'));
    player.magicZone.forEach(card => visit(card, 'magicZone'));
  }
  if (state.landMagicZone) visit(state.landMagicZone, 'landMagicZone');
  return entries;
}

function eventActorId(event: GameEvent): string | undefined {
  if ('playerId' in event && typeof event.playerId === 'string') return event.playerId;
  if ('actorId' in event && typeof event.actorId === 'string') return event.actorId;
  const controllerId = (event as { controllerId?: unknown }).controllerId;
  return typeof controllerId === 'string' ? controllerId : undefined;
}

function eventSubjectId(event: GameEvent): string | undefined {
  const instanceId = (event as { instanceId?: unknown }).instanceId;
  if (typeof instanceId === 'string') return instanceId;
  if (event.type === 'ATTACK_DECLARED' || event.type === 'BATTLE_ENDED') return event.attackerId;
  if (event.type === 'UNITE_APPLIED') return event.attackerInstanceId;
  if (event.type === 'ATTACK_TARGET_CONFIRMED') return event.targetId;
  return undefined;
}

/**
 * Deterministic trigger abilities of a card (explicitly registered or parsed
 * from printed card text by `cardTextAdapter`).
 */
function deterministicTriggerAbilitiesOf(source: CardInstance): TriggerAbility[] {
  const baseAbilities: TriggerAbility[] = source.triggerAbilities
    ? [...source.triggerAbilities]
    : (() => {
        const parsed = parseCardText(source.card);
        if (parsed.status !== 'PARSED_READY') return [];
        return parsed.clauses.flatMap((clause, index) => {
          const ability = toTriggerAbility(clause, `${source.instanceId}:trigger:${index}`, source.controllerId,
            { sourceInstanceId: source.instanceId });
          return ability ? [ability] : [];
        });
      })();
  if (
    source.grantedMangoLastWords &&
    !baseAbilities.some(ability => ability.effects.some(effect => effect.kind === 'mango_last_words_to_magic_zone'))
  ) {
    baseAbilities.push({
      id: `granted-mango-last-words:${source.instanceId}`,
      eventType: 'AVATAR_DESTROYED',
      sourceInstanceId: source.instanceId,
      eventSubject: 'SOURCE',
      effects: [{ kind: 'mango_last_words_to_magic_zone', playerId: source.controllerId, sourceInstanceId: source.instanceId }]
    });
  }
  return baseAbilities;
}

function bindTriggerEffectsForEvent(ability: TriggerAbility, event: GameEvent): TriggerAbility['effects'] {
  const subjectId = eventSubjectId(event);
  return ability.effects.map(effect => {
    let nextEffect = effect;
    if (ability.targetFromEvent === 'EVENT_SUBJECT' && subjectId && 'targetId' in nextEffect && !nextEffect.targetId) {
      nextEffect = { ...nextEffect, targetId: subjectId };
    }
    if (event.type === 'AVATAR_DESTROYED' && nextEffect.kind === 'mango_last_words_to_magic_zone') {
      nextEffect = {
        ...nextEffect,
        destroyedByActorId: event.actorId,
        ...(event.sourceCardName ? { destroyedByCardName: event.sourceCardName } : {})
      };
    }
    if (
      event.type === 'UNITE_APPLIED' &&
      (nextEffect.kind === 'bt10_003_unite_buff' ||
        nextEffect.kind === 'bt10_013_unite_summon' ||
        nextEffect.kind === 'bt10_047_unite_wake')
    ) {
      nextEffect = {
        ...nextEffect,
        supporterCardName: event.supporterCardName
      };
    }
    return nextEffect;
  });
}

/**
 * Resolves trigger abilities for a card & event with strict Zero Double-Firing Precedence:
 * 1. Explicit `source.triggerAbilities` always wins.
 * 2. Deterministic `parseCardText` handlers for `event.type` always win.
 * 3. Only when neither handles `event.type` does the synchronous Phase 11.2 bridge
 *    consult already-cached, Phase 11.1-validated AI ASTs.
 */
function triggerAbilitiesForEvent(
  state: GameState,
  source: CardInstance,
  event: GameEvent,
  options?: TriggerBridgeOptions
): TriggerAbility[] {
  const deterministic = deterministicTriggerAbilitiesOf(source);
  if (source.triggerAbilities !== undefined) return deterministic;
  if (deterministic.some(ability => ability.eventType === event.type)) return deterministic;
  const aiBridged = resolveCachedAiTriggeredClauses(state, source, event, { cache: options?.aiCache });
  return aiBridged.length > 0 ? [...deterministic, ...aiBridged] : deterministic;
}

/**
 * Rulebook Ver. 3.2 (pp. 9, 23) zone legality gate:
 * - Avatar relocated into `magicZone` MUST NOT fire normal field triggers unless
 *   its ability explicitly permits `magicZone`.
 * - Constructs fire from `constructZone` (or `hell` when destroyed / milled).
 * - Cards in `hell` fire ONLY for Hell-eligible events (`AVATAR_DESTROYED` self,
 *   destroyed `CONSTRUCT_LEFT` self, `DECK_MILLED` self) unless explicitly whitelisted.
 */
function isZoneLegalForTrigger(
  source: CardInstance,
  zone: TriggerSourceZone,
  ability: TriggerAbility,
  event: GameEvent
): boolean {
  if (ability.allowedZones?.includes(zone)) return true;
  if (zone === 'hell') {
    if (event.type === 'AVATAR_DESTROYED' && event.instanceId === source.instanceId) return true;
    if (event.type === 'CONSTRUCT_LEFT' && event.destroyed === true && event.instanceId === source.instanceId) return true;
    if (event.type === 'DECK_MILLED' && event.cardInstanceIds.includes(source.instanceId)) return true;
    return false;
  }
  if (zone === 'magicZone' && (source.card.type === 'Avatar' || source.card.type === 'Construct')) {
    return false;
  }
  if (zone === 'constructZone' && source.card.type === 'Avatar') {
    return false;
  }
  return true;
}

/**
 * Rulebook Ver. 3.2 (pp. 7, 23) battle survival gate:
 * On `BATTLE_ENDED`, an Avatar that was itself destroyed in that battle
 * (e.g. mutual combat destruction) MUST NOT fire its `ON_KILL_AVATAR` / `BATTLE_ENDED`
 * field triggers (only its Hell `คำสั่งเสีย` / `AVATAR_DESTROYED` triggers apply).
 */
function wasDestroyedInThisBattle(source: CardInstance, event: GameEvent): boolean {
  if (event.type !== 'BATTLE_ENDED') return false;
  if (source.instanceId === event.attackerId && event.destroyedAttacker === true) return true;
  if (source.instanceId === event.targetId && event.destroyedDefender === true) return true;
  return false;
}

function matchesTriggerPredicates(
  source: CardInstance,
  zone: TriggerSourceZone,
  predicates: Pick<
    TriggerAbility,
    | 'eventType'
    | 'sourceInstanceId'
    | 'actorRelation'
    | 'eventSubject'
    | 'requiresExactGemPaid'
    | 'requiresPaidCost'
    | 'requiresDestroyedDefender'
    | 'requiresAnyOpponentBattleKill'
    | 'requiresConstructDestroyed'
    | 'requiresMagicSubtype'
    | 'requiresHeroWeaponMagic'
    | 'phase'
    | 'allowedZones'
  >,
  event: GameEvent,
  actorId: string | undefined,
  subjectId: string | undefined,
  state?: GameState
): boolean {
  if (predicates.eventType !== event.type) return false;
  if (predicates.sourceInstanceId && predicates.sourceInstanceId !== source.instanceId) return false;
  if (!isZoneLegalForTrigger(source, zone, predicates as TriggerAbility, event)) return false;
  if (predicates.actorRelation) {
    if (actorId === undefined) return false;
    const matchesActor = predicates.actorRelation === 'SELF'
      ? actorId === source.controllerId
      : actorId !== source.controllerId;
    if (!matchesActor) return false;
  }
  if (predicates.eventSubject === 'SOURCE') {
    if (event.type === 'DECK_MILLED') {
      if (!event.cardInstanceIds.includes(source.instanceId)) return false;
    } else if (subjectId !== source.instanceId) {
      return false;
    }
  } else if (predicates.eventSubject === 'SOURCE_OR_TARGET') {
    if (event.type === 'ATTACK_DECLARED' || event.type === 'BATTLE_ENDED') {
      if (event.attackerId !== source.instanceId && event.targetId !== source.instanceId) return false;
    } else if (subjectId !== source.instanceId) {
      return false;
    }
  }
  if (predicates.requiresExactGemPaid && !(event.type === 'AVATAR_SUMMONED' && event.exactGemPaid === true)) return false;
  if (predicates.requiresPaidCost && !(event.type === 'AVATAR_SUMMONED' && event.paidCost === true)) return false;
  if (predicates.requiresDestroyedDefender && !(event.type === 'BATTLE_ENDED' && event.destroyedDefender === true)) return false;
  if (predicates.requiresAnyOpponentBattleKill) {
    const killedAsAttacker = event.type === 'BATTLE_ENDED' && event.attackerId === source.instanceId && event.destroyedDefender === true && !event.destroyedAttacker;
    const killedAsDefender = event.type === 'BATTLE_ENDED' && event.targetId === source.instanceId && event.destroyedAttacker === true && !event.destroyedDefender;
    if (!killedAsAttacker && !killedAsDefender) return false;
  }
  if (predicates.requiresConstructDestroyed && !(event.type === 'CONSTRUCT_LEFT' && event.destroyed === true)) return false;
  if (predicates.requiresMagicSubtype && !(event.type === 'MAGIC_PLAYED' && event.subtype === predicates.requiresMagicSubtype)) return false;
  if (predicates.requiresHeroWeaponMagic) {
    if (event.type !== 'MAGIC_PLAYED') return false;
    let magicName = event.cardName;
    if (!magicName && state) {
      for (const pid of state.playerOrder) {
        const p = state.players[pid];
        if (!p) continue;
        const found =
          p.magicZone.find(c => c.instanceId === event.instanceId) ??
          p.avatarZone.flatMap(a => a.attachedInstances).find(c => c.instanceId === event.instanceId) ??
          p.hell.find(c => c.instanceId === event.instanceId);
        if (found) {
          magicName = found.nameOverride ?? found.card.name;
          break;
        }
      }
    }
    const isHeroWeapon = Boolean(magicName && (magicName.includes('อาวุธหุ่นนักรบผู้กล้า') || magicName.includes('อาวุธนักรบผู้กล้า')));
    if (!isHeroWeapon) return false;
  }
  if (predicates.phase && !((event.type === 'PHASE_STARTED' || event.type === 'PHASE_ENDED') && event.phase === predicates.phase)) return false;
  return true;
}

function gatherTriggerCandidates(state: GameState, event: GameEvent): TriggerCandidateEntry[] {
  const candidates = allFieldCardEntries(state);
  if (event.type === 'AVATAR_DESTROYED' || event.type === 'CONSTRUCT_LEFT') {
    for (const player of Object.values(state.players)) {
      const destroyed = player.hell.find(card => card.instanceId === event.instanceId);
      if (destroyed && !candidates.some(entry => entry.source.instanceId === destroyed.instanceId)) {
        candidates.push({ source: destroyed, zone: 'hell' });
      }
    }
  }
  if (event.type === 'DECK_MILLED') {
    const milledSet = new Set(event.cardInstanceIds);
    for (const card of state.players[event.playerId]?.hell ?? []) {
      if (milledSet.has(card.instanceId) && !candidates.some(entry => entry.source.instanceId === card.instanceId)) {
        candidates.push({ source: card, zone: 'hell' });
      }
    }
  }
  return candidates;
}

/** Discovers explicitly-declared, deterministic, and cached AI-bridged triggers from the immutable event snapshot. */
export function collectTriggers(state: GameState, event: GameEvent, options?: TriggerBridgeOptions): TriggerMatch[] {
  const actorId = eventActorId(event);
  const subjectId = eventSubjectId(event);
  const candidates = gatherTriggerCandidates(state, event);
  return candidates.flatMap(({ source, zone }) => {
    if (isCardAbilitiesBlanked(source, state.turnNumber)) return [];
    if (event.type === 'AVATAR_DESTROYED' && event.instanceId === source.instanceId && event.wasAbilitiesBlanked) return [];
    if (wasDestroyedInThisBattle(source, event)) return [];
    return triggerAbilitiesForEvent(state, source, event, options)
      .filter(ability => matchesTriggerPredicates(source, zone, ability, event, actorId, subjectId, state))
      .map(ability => ({ ability, source, controllerId: source.controllerId, event }));
  });
}

/**
 * Phase 11.2b: Synchronously discovers NEEDS_INPUT AI-bridged triggers matching
 * `event` that passed Rulebook pp. 12–13 All-or-Nothing preflight, enforcing:
 * - Zero Double-Firing Precedence (never queues for explicit `triggerAbilities` or deterministic handlers)
 * - Phase 11.1 Fail-Closed (never queues `INCOMPLETE_TRANSLATION` or `fullySupported !== true`)
 * - Rulebook Ver. 3.2 Zone Legality, Battle Survival, and p. 23 LIFO ordering
 */
export function collectInteractiveTriggers(
  state: GameState,
  event: GameEvent,
  options?: TriggerBridgeOptions
): PendingInteractiveTrigger[] {
  const actorId = eventActorId(event);
  const subjectId = eventSubjectId(event);
  const candidates = gatherTriggerCandidates(state, event);
  const matched: InteractiveTriggerCandidate[] = [];

  for (const { source, zone } of candidates) {
    if (isCardAbilitiesBlanked(source, state.turnNumber)) continue;
    if (event.type === 'AVATAR_DESTROYED' && event.instanceId === source.instanceId && event.wasAbilitiesBlanked) continue;
    if (wasDestroyedInThisBattle(source, event)) continue;
    // Zero Double-Firing Precedence: deterministic / explicit handlers always win.
    if (source.triggerAbilities !== undefined) continue;
    const deterministic = deterministicTriggerAbilitiesOf(source);
    if (deterministic.some(ability => ability.eventType === event.type)) continue;

    const evaluated = evaluateCachedAiTriggeredClauses(state, source, event, { cache: options?.aiCache });
    for (const item of evaluated.interactive) {
      if (!matchesTriggerPredicates(source, zone, item, event, actorId, subjectId)) continue;
      const usageKey = `${state.turnNumber}:${item.controllerId}:${item.sourceInstanceId}:${item.id}`;
      if (item.frequency === 'ONCE_PER_TURN' && state.triggerUsage?.includes(usageKey)) continue;
      if ((state.triggerLoopCounts?.[usageKey] ?? 0) >= 64) continue;
      matched.push(item);
    }
  }

  if (matched.length === 0) return [];

  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  const turnFirstOrder = [activePlayerId, ...state.playerOrder.filter(id => id !== activePlayerId)];
  // Rulebook Ver. 3.2 p. 23: simultaneous Last Words (`AVATAR_DESTROYED`) trigger Turn Player first
  // and resolve LAST in LIFO (so Opponent resolves first, Turn Player resolves last).
  const controllerOrder = event.type === 'AVATAR_DESTROYED' ? [...turnFirstOrder].reverse() : turnFirstOrder;
  const rank = new Map(controllerOrder.map((id, index) => [id, index]));

  return matched
    .map((item, index) => ({ item, index }))
    .sort((a, b) =>
      (rank.get(a.item.controllerId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.item.controllerId) ?? Number.MAX_SAFE_INTEGER) ||
      a.index - b.index
    )
    .map(({ item }) => ({
      id: `${event.eventId}:${item.id}`,
      eventId: event.eventId,
      sourceInstanceId: item.sourceInstanceId,
      card: item.card,
      controllerId: item.controllerId,
      eventType: item.eventType,
      clauseIndex: item.clauseIndex,
      ast: item.ast,
      promptKind: item.promptKind,
      ...(item.frequency ? { frequency: item.frequency } : {}),
      ...(item.eventSubjectInstanceId ? { eventSubjectInstanceId: item.eventSubjectInstanceId } : {}),
      turnNumber: state.turnNumber
    }));
}

function enqueuePendingInteractiveTriggers(
  state: GameState,
  event: GameEvent,
  additions: PendingInteractiveTrigger[]
): GameState {
  if (additions.length === 0) return state;
  const existing = state.pendingInteractiveTriggers ?? [];
  const existingIds = new Set(existing.map(item => item.id));
  const fresh = additions.filter(item => !existingIds.has(item.id));
  if (fresh.length === 0) return state;
  // Rulebook Ver. 3.2 p. 23 LIFO for sequential simultaneous `AVATAR_DESTROYED` events:
  // when Turn Player's Last Words was queued first and Opponent's arrives right after,
  // place the newer Last Words at the front so it resolves first (Turn Player resolves last).
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  const shouldPrependLifo =
    event.type === 'AVATAR_DESTROYED' &&
    existing.length > 0 &&
    existing.every(item => item.eventType === 'AVATAR_DESTROYED' && item.controllerId === activePlayerId) &&
    fresh.every(item => item.controllerId !== activePlayerId);
  const nextQueue = shouldPrependLifo ? [...fresh, ...existing] : [...existing, ...fresh];
  return {
    ...state,
    pendingInteractiveTriggers: nextQueue
  };
}

function reactionTriggerForEvent(state: GameState, event: GameEvent): ReactionTrigger | undefined {
  const actorId: string | undefined = 'playerId' in event && typeof event.playerId === 'string' ? event.playerId :
    'actorId' in event && typeof event.actorId === 'string' ? event.actorId :
      'controllerId' in event && typeof event.controllerId === 'string' ? event.controllerId : undefined;
  if (!actorId || !state.players[actorId]) return undefined;
  if (event.type === 'AVATAR_SUMMONED') return { type: 'AVATAR_SUMMONED', actorId, targetInstanceId: event.instanceId };
  if (event.type === 'ATTACK_DECLARED') return { type: 'ATTACK_DECLARED', actorId, sourceInstanceId: event.attackerId, targetInstanceId: event.targetId };
  if (event.type === 'ATTACK_TARGET_CONFIRMED') return { type: 'AVATAR_TARGETED', actorId, targetInstanceId: event.targetId };
  if (event.type === 'MAGIC_PLAYED') return { type: 'MAGIC_PLAYED', actorId, sourceInstanceId: event.instanceId };
  if (event.type === 'AVATAR_DESTROYED') return { type: 'AVATAR_DESTROYED', actorId, targetInstanceId: event.instanceId };
  if (event.type === 'PHASE_STARTED' || event.type === 'PHASE_ENDED') {
    return { type: 'BEFORE_PHASE_CHANGE', actorId, ...(event.type === 'PHASE_STARTED' ? { nextPhase: event.phase } : {}) };
  }
  return { type: 'ABILITY_USED', actorId };
}

/** Queues a deterministic event snapshot as a cancelable LIFO trigger chain and enqueues NEEDS_INPUT AI triggers. */
export function dispatchTriggersForEvent(state: GameState, event: GameEvent, options?: TriggerBridgeOptions): GameState {
  if (state.processedTriggerEventIds?.includes(event.eventId)) return state;
  const matches = collectTriggers(state, event, options);
  const interactiveMatches = collectInteractiveTriggers(state, event, options);
  if (matches.length === 0) {
    const withInteractive = enqueuePendingInteractiveTriggers(state, event, interactiveMatches);
    return {
      ...withInteractive,
      processedTriggerEventIds: [...(withInteractive.processedTriggerEventIds ?? []), event.eventId]
    };
  }
  if (matches.length > 64) return state;
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  const controllerRank = new Map([activePlayerId, ...state.playerOrder.filter(id => id !== activePlayerId)]
    .map((id, index) => [id, index]));
  const ordered = matches.map((match, index) => ({ match, index })).sort((a, b) =>
    (controllerRank.get(a.match.controllerId) ?? Number.MAX_SAFE_INTEGER) - (controllerRank.get(b.match.controllerId) ?? Number.MAX_SAFE_INTEGER) || a.index - b.index
  );
  const actorTrigger = reactionTriggerForEvent(state, event);
  if (!actorTrigger) return state;
  const fresh = ordered.filter(({ match }) => {
    const key = `${state.turnNumber}:${match.controllerId}:${match.source.instanceId}:${match.ability.id}`;
    return !state.triggerUsage?.includes(key) && (state.triggerLoopCounts?.[key] ?? 0) < 64;
  });
  if (!fresh.length) return { ...state, processedTriggerEventIds: [...(state.processedTriggerEventIds ?? []), event.eventId] };
  const additions = [...fresh].reverse().map(({ match }) => ({
    entryType: 'TRIGGER_ABILITY' as const,
    sourceCardId: match.source.instanceId,
    controllerId: match.controllerId,
    triggerId: `${match.source.instanceId}:${match.ability.id}`,
    effects: bindTriggerEffectsForEvent(match.ability, event),
    ...(match.ability.costs?.length ? { costs: match.ability.costs } : {}),
    ...(match.ability.conditions?.length ? { conditions: match.ability.conditions } : {}),
    cancelled: false,
    eventId: event.eventId,
    respondedTo: { ...actorTrigger, targetInstanceId: match.source.instanceId }
  }));
  const existingWindow = state.reactionWindow;
  const turnOwnerId = state.playerOrder[state.currentTurnPlayerIndex];
  if (!turnOwnerId) return state;
  // AD_MUA house rules: priority rotates clockwise from the next surviving player
  // after the turn owner; for DUEL this reduces to the previous [opponent, owner].
  const ownerIndex = state.playerOrder.indexOf(turnOwnerId);
  const priorityOrder = [...state.playerOrder.slice(ownerIndex + 1), ...state.playerOrder.slice(0, ownerIndex + 1)];
  const priorityPlayerId = priorityOrder[0];
  if (!priorityPlayerId) return state;
  const nextSequence = (state.reactionSequence ?? 0) + Number(!existingWindow);
  const reactionWindow = existingWindow
    ? { ...existingWindow, chain: [...(existingWindow.chain ?? []), ...additions], revision: (existingWindow.revision ?? 0) + 1 }
    : {
        id: `${state.id}:${nextSequence}:trigger:${event.eventId}`,
        trigger: actorTrigger,
        turnOwnerId,
        priorityPlayerId,
        passedPlayerIds: [],
        priorityOrder,
        chain: additions,
        revision: 0
      };
  const usageKeys = fresh.filter(({ match }) => match.ability.frequency === 'ONCE_PER_TURN').map(({ match }) =>
    `${state.turnNumber}:${match.controllerId}:${match.source.instanceId}:${match.ability.id}`);
  const triggerLoopCounts = { ...(state.triggerLoopCounts ?? {}) };
  for (const { match } of fresh) {
    const key = `${state.turnNumber}:${match.controllerId}:${match.source.instanceId}:${match.ability.id}`;
    triggerLoopCounts[key] = (triggerLoopCounts[key] ?? 0) + 1;
  }
  const withInteractive = enqueuePendingInteractiveTriggers(state, event, interactiveMatches);
  return {
    ...withInteractive,
    reactionSequence: nextSequence,
    reactionWindow,
    triggerLoopCounts,
    triggerUsage: [...(withInteractive.triggerUsage ?? []), ...usageKeys],
    processedTriggerEventIds: [...(withInteractive.processedTriggerEventIds ?? []), event.eventId]
  };
}

/**
 * Resolves a finite snapshot. Same-controller simultaneous triggers follow the supplied
 * controller order (the controller chooses the order); otherwise deterministic active-player
 * first ordering is used as a documented Duel implementation convention.
 */
export function resolveTriggeredEvent(
  state: GameState,
  event: GameEvent,
  controllerOrder?: string[],
  triggerOrder?: string[],
  options?: TriggerBridgeOptions
): TriggerResolution {
  if (state.reactionWindow) return { ok: false, state, resolved: [], pending: [], reason: 'Resolve the open Reaction Window before queued triggers' };
  if (state.processedTriggerEventIds?.includes(event.eventId)) return { ok: true, state, resolved: [], pending: [] };
  const turnPlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  const rank = new Map((controllerOrder?.length ? controllerOrder : [turnPlayerId, ...state.playerOrder.filter(id => id !== turnPlayerId)]).map((id, index) => [id, index]));
  const abilityRank = new Map((triggerOrder ?? []).map((id, index) => [id, index]));
  const matches = collectTriggers(state, event, options).sort((a, b) =>
    (rank.get(a.controllerId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.controllerId) ?? Number.MAX_SAFE_INTEGER) ||
    (abilityRank.get(`${a.source.instanceId}:${a.ability.id}`) ?? Number.MAX_SAFE_INTEGER) - (abilityRank.get(`${b.source.instanceId}:${b.ability.id}`) ?? Number.MAX_SAFE_INTEGER));
  if (matches.length > 64) return { ok: false, state, resolved: [], pending: matches, reason: 'Trigger recursion/volume limit exceeded' };
  let current = state;
  const resolved: string[] = [];
  for (const match of matches) {
    const { ability, source, controllerId } = match;
    const usageKey = `${state.turnNumber}:${controllerId}:${source.instanceId}:${ability.id}`;
    if (ability.frequency === 'ONCE_PER_TURN' && current.triggerUsage?.includes(usageKey)) continue;
    if (!current.players[controllerId] || ability.effects.length === 0) {
      return { ok: false, state, resolved: [], pending: matches, reason: 'Trigger has no valid controller or effects' };
    }
    const boundEffects = bindTriggerEffectsForEvent(ability, event);
    const result = resolveEffectPlan(current, {
      actorId: controllerId, ...(ability.conditions?.length ? { conditions: ability.conditions } : {}),
      ...(ability.costs?.length ? { costs: ability.costs } : {}), effects: boundEffects
    });
    if (!result.ok) return { ok: false, state, resolved: [], pending: matches, reason: result.reason ?? 'Trigger resolution failed' };
    current = result.state;
    if (ability.frequency === 'ONCE_PER_TURN') current = {
      ...current,
      triggerUsage: [...(current.triggerUsage ?? []), usageKey]
    };
    resolved.push(`${source.instanceId}:${ability.id}`);
  }
  const interactiveMatches = collectInteractiveTriggers(current, event, options);
  current = enqueuePendingInteractiveTriggers(current, event, interactiveMatches);
  current = { ...current, processedTriggerEventIds: [...(current.processedTriggerEventIds ?? []), event.eventId] };
  return {
    ok: true,
    state: current,
    resolved,
    pending: [],
    ...(interactiveMatches.length > 0 ? { pendingInteractive: interactiveMatches } : {})
  };
}

function removePendingInteractiveTrigger(state: GameState, triggerId: string): GameState {
  const remaining = (state.pendingInteractiveTriggers ?? []).filter(item => item.id !== triggerId);
  return {
    ...state,
    pendingInteractiveTriggers: remaining.length > 0 ? remaining : undefined
  };
}

/**
 * Phase 11.2b: Pure synchronous dismissal of a queued interactive trigger
 * (controller-authorized only). Used when a player cancels an optional prompt
 * or switches to the Manual Resolver escape hatch.
 */
export function dismissPendingInteractiveTrigger(
  state: GameState,
  triggerId: string,
  actorId: string
): GameState {
  const trigger = state.pendingInteractiveTriggers?.find(item => item.id === triggerId);
  if (!trigger || trigger.controllerId !== actorId) return state;
  return removePendingInteractiveTrigger(state, triggerId);
}

/**
 * Phase 11.2b: Pure synchronous resolution of a queued `PendingInteractiveTrigger`
 * once its controller provides `selectedTargetIds`, `costInstanceIds`,
 * `selectedModalOptionIndex`, and/or `diceRollResults`.
 *
 * Enforces:
 * - Controller ownership (`selection.actorId === trigger.controllerId`)
 * - Phase 11.1 fail-closed re-validation (`validateCompiledAst`)
 * - Multi-step `NEEDS_INPUT` support (e.g. choosing modal option -> selecting target)
 * - Atomic execution via `compileAstClauseToEffectPlan()` + `resolveEffectPlan()`
 * - Per-turn `ONCE_PER_TURN` deduplication via `triggerUsage`
 */
export function resolvePendingInteractiveTrigger(
  state: GameState,
  triggerId: string,
  selection: InteractiveTriggerSelection
): InteractiveTriggerResolveOutcome {
  const trigger = state.pendingInteractiveTriggers?.find(item => item.id === triggerId);
  if (!trigger) {
    return { ok: false, status: 'REJECTED', state, reason: 'ไม่พบ trigger ที่รอการเลือกในคิว' };
  }
  if (selection.actorId !== trigger.controllerId) {
    return { ok: false, status: 'REJECTED', state, reason: 'เฉพาะผู้ควบคุมการ์ดเท่านั้นที่เลือกเป้าหมาย/Cost ของ trigger นี้ได้' };
  }

  const effectText = normalizeCardText(trigger.card.mainEffect ?? '');
  const validation = validateCompiledAst({
    status: trigger.ast.status,
    printId: trigger.ast.printId,
    clauses: trigger.ast.clauses,
    unsupportedReasons: trigger.ast.unsupportedReasons ?? []
  }, effectText, trigger.card.printId);
  if (!validation.ok || !validation.ast || validation.ast.fullySupported !== true || validation.ast.status !== 'COMPILE_CANDIDATE') {
    const code = validation.reason === 'INCOMPLETE_TRANSLATION' ? 'INCOMPLETE_TRANSLATION' : 'AI_COMPILE_INVALID';
    return {
      ok: false,
      status: 'MANUAL',
      state: removePendingInteractiveTrigger(state, triggerId),
      code,
      reason: validation.reason ?? 'AST_VALIDATION_FAILED'
    };
  }

  const adapterContext: AstAdapterContext = {
    actorId: trigger.controllerId,
    sourceInstanceId: trigger.sourceInstanceId,
    sourceCardType: trigger.card.type,
    ...(selection.selectedTargetIds?.length ? { selectedTargetIds: selection.selectedTargetIds } : {}),
    ...(selection.costInstanceIds?.length ? { costInstanceIds: selection.costInstanceIds } : {}),
    ...(selection.selectedModalOptionIndex !== undefined ? { selectedModalOptionIndex: selection.selectedModalOptionIndex } : {}),
    ...(selection.diceRollResults?.length ? { diceRollResults: selection.diceRollResults } : {}),
    ...(trigger.eventSubjectInstanceId ? { eventSubjectInstanceId: trigger.eventSubjectInstanceId } : {})
  };

  const req = analyzeAstClauseRequirements(state, trigger.ast, trigger.clauseIndex, adapterContext);
  if (req.status === 'NEEDS_INPUT') {
    return { ok: true, status: 'NEEDS_INPUT', state, trigger, requirements: req };
  }
  if (req.status === 'UNAVAILABLE') {
    return {
      ok: false,
      status: 'UNAVAILABLE',
      state: removePendingInteractiveTrigger(state, triggerId),
      reason: req.reason ?? 'ไม่สามารถแก้ผลความสามารถได้ (All-or-Nothing)'
    };
  }
  if (req.status === 'UNSUPPORTED') {
    return {
      ok: false,
      status: 'MANUAL',
      state: removePendingInteractiveTrigger(state, triggerId),
      code: req.code ? `AI_ADAPTER_${req.code}` : 'AI_ADAPTER_UNSUPPORTED',
      reason: req.reason ?? 'ความสามารถไม่รองรับ'
    };
  }

  const compiled = compileAstClauseToEffectPlan(state, trigger.ast, trigger.clauseIndex, adapterContext);
  if (!compiled.ok || !compiled.plan || compiled.plan.effects.length === 0) {
    const failure = compiled as { code?: string; reason?: string };
    return {
      ok: false,
      status: 'MANUAL',
      state: removePendingInteractiveTrigger(state, triggerId),
      code: failure.code ? `AI_ADAPTER_${failure.code}` : 'AI_ADAPTER_ENGINE_REJECTED',
      reason: failure.reason ?? 'ไม่สามารถคอมไพล์แผนความสามารถได้'
    };
  }

  const withoutTrigger = removePendingInteractiveTrigger(state, triggerId);
  const resolved = resolveEffectPlan(withoutTrigger, compiled.plan);
  if (!resolved.ok) {
    return {
      ok: false,
      status: 'MANUAL',
      state,
      code: 'AI_ADAPTER_ENGINE_REJECTED',
      reason: resolved.reason ?? 'การแก้ผลความสามารถไม่สำเร็จ'
    };
  }

  let postResolveState = resolved.state;
  const equippedModification = compiled.plan.effects.some(effect => effect.kind === 'equip_modification');
  const astHasContinuous = trigger.ast.clauses.some(clause => clause.continuousEffects.length > 0);
  if (equippedModification && astHasContinuous) {
    const registration = registerAstContinuousEffects(postResolveState, trigger.ast, {
      actorId: trigger.controllerId,
      sourceInstanceId: trigger.sourceInstanceId,
      sourceCardType: trigger.card.type
    });
    if (registration.ok) {
      postResolveState = registration.state;
    }
  }

  const usageKey = `${state.turnNumber}:${trigger.controllerId}:${trigger.sourceInstanceId}:ai-ast:${trigger.sourceInstanceId}:${trigger.clauseIndex}`;
  const triggerLoopCounts = { ...(postResolveState.triggerLoopCounts ?? {}) };
  triggerLoopCounts[usageKey] = (triggerLoopCounts[usageKey] ?? 0) + 1;
  const nextTriggerUsage =
    trigger.frequency === 'ONCE_PER_TURN' && !postResolveState.triggerUsage?.includes(usageKey)
      ? [...(postResolveState.triggerUsage ?? []), usageKey]
      : postResolveState.triggerUsage;

  const finalState = recomputeContinuousEffects({
    ...postResolveState,
    triggerLoopCounts,
    ...(nextTriggerUsage ? { triggerUsage: nextTriggerUsage } : {})
  });
  return {
    ok: true,
    status: 'RESOLVED',
    state: finalState,
    logs: [`AI แก้ผล Trigger "${trigger.card.name}" สำเร็จตาม Rule Book 3.2`]
  };
}
