import type { CardInstance, DeferredReactionAction, GameState, MagicSubtype, TopDeckGuessType } from '../types';
import {
  applySummonCostHooks,
  beginEndPhaseDiscard,
  declineExitPrevention,
  discardToHandLimit,
  getEffectiveCost,
  getColorlessGemInstanceIds,
  moveCardBetweenZones,
  normalizeCardNameText,
  recordMagicTypeUsage,
  validateMagicPlay
} from '../gameRules';
import { resolveDestructionReplacement } from '../replacement';
import {
  getEffectiveGemValue,
  getGemPaymentCardUnavailableReason,
  validateGemPayment
} from '../gemPayment';
import { deriveLegalActivatedAbilities, deriveLegalAvatarActions, deriveLegalHandActions, type ActivatedAbilitySourceZone, type HandActionKind, type LegalActivatedAbility } from '../legalActions';
import {
  avatarHasKeyword,
  executeCardAbility,
  expireModifiersAt,
  hasOnSummonAutoAbility,
  parseCardAbility,
  recomputeContinuousAuras,
  transferLayerFourModifiers
} from '../abilityEngine';
import {
  canCancelMagicCard,
  effectiveMagicSubtype,
  finalizeResolvedMagic,
  findBt10063CostCandidates,
  findBt10063TargetCandidates,
  findBt12065Candidates,
  findStealableRestedOpponentAvatars,
  getEligibleReactionCards,
  isRuleTextProtected,
  openAvatarSummonedWindowForNewAvatars,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard,
  sendResolvedMagicToHell
} from '../reactionEngine';
import { calculateNetPower, cardMatchesName } from '../layers';
import { checkModificationEquip } from '../equipLegality';
import { battlePower, confirmAttackTarget, declareAttack, declareDuo, getLegalDuoPartnerIds, resolveDeclaredBattle, validateAttackTarget } from '../combatKeywords';
import { recomputeContinuousEffects } from '../continuousEffects';
import { resolveAvatarCombat } from '../combatEngine';
import { activateRegisteredCardTextAbility } from '../cardTextAdapter';
import { confirmNoSearchTarget, resolveDeckChoice } from '../deckOperations';
import { resolveTopDeckGuess } from '../effectResolver';
import { resolveHellChoice } from '../hellChoice';
import { resolveModalChoice } from '../modalChoice';
import { isKd01015EligibleAvatar } from '../modalContinuation';
import { autoApproveManualOverride, classifyCard } from '../hybridMode';
import { executeAstClause } from './astEngineAdapter';
import { peekRuntimeCompileStatus } from './runtimeFallback';
import { eliminateDeckedOutPlayers, eliminatePlayer, executeDrawPhase, finishEndPhaseTurn, nextPhaseAfterMain, transitionGamePhase } from '../turnEngine';
import { applyMulligan } from '../mulligan';
import { appendGameEvents, type GameEvent } from '../gameEvents';
import { dispatchTriggersForEvent } from '../triggerEngine';

/**
 * Phase A+B of the Hybrid AI Opponent plan: a pure, deterministic AI driver.
 *
 * Every decision is derived from the public game state through the same engine
 * gates the human UI uses (deriveLegalHandActions, getEffectiveCost, canPayCost /
 * validateGemPayment, validateMagicPlay), so the AI can never take an action the
 * engine would reject and always pays its Cost + matching GEM colors exactly.
 * The React layer (Playmat) only schedules delays and dispatches the returned
 * states — no game logic lives there anymore.
 */

export interface AiStepOutcome {
  kind: 'APPLIED' | 'WAITING' | 'DONE';
  state: GameState;
  logs: string[];
  /** Deck-out / combat loss winner detected while applying this step. */
  winnerId?: string;
  /**
   * A deferred reaction action that closed with the window but belongs to the
   * human player; the React layer must route it through its existing
   * finishDeferredReactionAction pipeline (UI prompts, notifications).
   */
  pendingAction?: DeferredReactionAction;
  reason?: string;
}

type EventLogEntry = GameState['eventLog'][number];

function appendEventLog(state: GameState, descriptions: string[], type: string, actorId: string): GameState {
  if (descriptions.length === 0) return state;
  const entries: EventLogEntry[] = descriptions.map(description => ({
    timestamp: Date.now(),
    type,
    description,
    actorId
  }));
  return { ...state, eventLog: [...state.eventLog, ...entries] };
}

function otherPlayerId(state: GameState, playerId: string): string | undefined {
  return state.playerOrder.find(id => id !== playerId);
}

/** True when the instance is a face-up Avatar on any player's field. */
function isFaceUpAvatarOnField(state: GameState, instanceId: string): boolean {
  return state.playerOrder.some(id =>
    state.players[id]?.avatarZone.some(card => card.instanceId === instanceId && card.isFaceUp));
}

/** Deck-out (DUEL) / elimination (AD_MUA) win detection shared by every step. */
function detectDeckOut(state: GameState): { state: GameState; eliminatedIds: string[]; winnerId?: string } {
  return eliminateDeckedOutPlayers(state, 'การ์ดในเด็คหมดและถูกกำจัดออกจากเกม');
}

/** Parse "X ... lost the game" combat events into eliminations / a winner id. */
function detectCombatLoss(state: GameState, events: string[]): { state: GameState; winnerId?: string } {
  let nextState = state;
  let winnerId: string | undefined;
  for (const event of events) {
    let loser = nextState.playerOrder.find(id => {
      const name = nextState.players[id]?.name;
      return !!name && (
        event.includes(`${name} has lost the game`) ||
        event.includes(`${name} took lethal damage and has lost`)
      );
    });
    if (!loser) {
      const match = event.match(/^(.+?)\s+(?:has lost the game|took lethal damage and has lost)/);
      if (match) {
        loser = nextState.playerOrder.find(id => nextState.players[id]?.name === match[1]);
      }
    }
    if (!loser) continue;
    if (nextState.mode === 'AD_MUA') {
      // Ad-Mua rule 4: a combat loss eliminates the player; the match continues
      // until only one survivor remains.
      const elimination = eliminatePlayer(nextState, loser, 'LIFE หมดและถูกกำจัดออกจากเกม');
      nextState = elimination.state;
      winnerId = elimination.winnerId ?? undefined;
      continue;
    }
    return { state: nextState, winnerId: otherPlayerId(nextState, loser) };
  }
  return { state: nextState, winnerId };
}

// ---------------------------------------------------------------------------
// GEM payment: the AI must pay exact Cost with matching GEM colors.
// ---------------------------------------------------------------------------

/**
 * Picks a legal GEM payment for `targetCard` (Rule Book 3.2 Cost Step).
 * Prefers an exact total, then fewer discarded cards, then spending
 * unplayable (UNSUPPORTED/AMBIGUOUS) cards before verified ones.
 */
export function selectGemPayment(
  hand: CardInstance[],
  targetCard: CardInstance,
  requiredCost: number,
  colorlessGemInstanceIds: ReadonlySet<string> = new Set()
): string[] | null {
  if (requiredCost === 0) return [];
  const candidates = hand
    .filter(card =>
      card.instanceId !== targetCard.instanceId &&
      getEffectiveGemValue(card, targetCard) > 0 &&
      getGemPaymentCardUnavailableReason(card, targetCard, { colorlessGemInstanceIds }) === null)
    .sort((left, right) => getEffectiveGemValue(right, targetCard) - getEffectiveGemValue(left, targetCard))
    .slice(0, 16);
  if (candidates.length === 0) return null;

  const supportRank = (card: CardInstance) =>
    classifyCard(card.card).status === 'VERIFIED_WORKING' ? 0 : 1;

  interface PaymentPlan {
    ids: string[];
    exact: boolean;
    size: number;
    supportSpent: number;
    waste: number;
  }
  const improves = (candidate: PaymentPlan, best: PaymentPlan | null): boolean => {
    if (!best) return true;
    if (candidate.exact !== best.exact) return candidate.exact;
    if (candidate.size !== best.size) return candidate.size < best.size;
    if (candidate.supportSpent !== best.supportSpent) return candidate.supportSpent > best.supportSpent;
    return candidate.waste < best.waste;
  };

  let best: PaymentPlan | null = null;
  const count = candidates.length;
  for (let mask = 1; mask < (1 << count); mask += 1) {
    let total = 0;
    let smallestGem = Number.POSITIVE_INFINITY;
    const ids: string[] = [];
    let supportSpent = 0;
    for (let index = 0; index < count; index += 1) {
      if ((mask & (1 << index)) === 0) continue;
      const candidate = candidates[index];
      const gem = getEffectiveGemValue(candidate, targetCard);
      total += gem;
      if (gem < smallestGem) smallestGem = gem;
      ids.push(candidate.instanceId);
      supportSpent += supportRank(candidate);
    }
    // Same validity rule as validateGemPayment: covers the Cost, no card redundant.
    if (total < requiredCost || total - smallestGem >= requiredCost) continue;
    const plan: PaymentPlan = {
      ids,
      exact: total === requiredCost,
      size: ids.length,
      supportSpent,
      waste: total - requiredCost
    };
    if (improves(plan, best)) best = plan;
  }
  if (!best) return null;
  // The engine is the final authority; never dispatch an illegal payment.
  const validation = validateGemPayment(hand, targetCard, best.ids, requiredCost, { colorlessGemInstanceIds });
  return validation.valid ? best.ids : null;
}

// ---------------------------------------------------------------------------
// Card value heuristics
// ---------------------------------------------------------------------------

interface CardValueContext {
  state: GameState;
  aiPlayerId: string;
}

/** Higher keep-score = more worth holding; the lowest scores are discarded first. */
function endPhaseDiscardKeepScore(card: CardInstance, context: CardValueContext): number {
  const parsed = parseCardAbility(card.card);
  const verification = classifyCard(card.card).status;
  let score = 10 - (verification === 'VERIFIED_WORKING' ? 0 : verification === 'AMBIGUOUS' ? 5 : 10);
  if (card.card.type === 'Avatar') score += 6 + card.card.power / 10;
  else if (card.card.type === 'Magic') score += 5 + parsed.drawCount;
  else if (card.card.type === 'Construct') score += 4;
  score -= card.card.cost * 0.5;
  const player = context.state.players[context.aiPlayerId];
  if (player && card.card.type === 'Construct' &&
    player.constructZone.some(owned => owned.card.name === card.card.name)) {
    score -= 8; // duplicate Construct can never be set
  }
  return score;
}

function deckChoiceCandidateScore(card: CardInstance): number {
  const parsed = parseCardAbility(card.card);
  const verification = classifyCard(card.card).status;
  let score = 10 - (verification === 'VERIFIED_WORKING' ? 0 : verification === 'AMBIGUOUS' ? 6 : 12);
  if (card.card.type === 'Avatar') {
    score += 6 + card.card.power / 10;
    if (card.card.cost <= 3) score += 3; // smooth curve: playable next turn
  } else if (card.card.type === 'Magic') {
    score += 5 + parsed.drawCount * 2 + (parsed.destroysTarget ? 3 : 0);
  } else if (card.card.type === 'Construct') {
    score += 4;
  } else if (card.card.type === 'Life') {
    score += 2;
  }
  return score;
}

function hellChoiceCandidateScore(card: CardInstance, pendingCardType: string): number {
  const verification = classifyCard(card.card).status;
  let score = 8 - (verification === 'VERIFIED_WORKING' ? 0 : verification === 'AMBIGUOUS' ? 5 : 10);
  if (card.card.type === 'Avatar') score += 6 + card.card.power / 10;
  else if (card.card.type === 'Magic') score += 4;
  else if (card.card.type === 'Construct') score += 3;
  if (pendingCardType !== 'ANY' && card.card.type !== pendingCardType) score -= 100; // the effect only accepts this type
  return score;
}

function chooseAbilityTarget(
  state: GameState,
  aiPlayerId: string,
  parsed: ReturnType<typeof parseCardAbility>
): string | undefined {
  const ai = state.players[aiPlayerId];
  // Ad-Mua: every other surviving seat is a legal effect target; the strongest
  // opposing Avatar across all opponents is preferred.
  const opponents = state.playerOrder
    .filter(id => id !== aiPlayerId)
    .map(id => state.players[id])
    .filter((player): player is NonNullable<typeof player> => !!player);
  const wantsOpponent = parsed.targetScope === 'OPPONENT_AVATAR' ||
    (parsed.targetScope === 'ANY_AVATAR' &&
      (parsed.destroysTarget || parsed.bouncesTarget || parsed.resetsPower || parsed.powerMod < 0));
  if (wantsOpponent) {
    const opponentAvatars = opponents.flatMap(opponent => opponent.avatarZone);
    if (opponentAvatars.length > 0) {
      const target = [...opponentAvatars].sort((a, b) => calculateNetPower(b) - calculateNetPower(a))[0];
      return target?.instanceId;
    }
  }
  if (!ai || ai.avatarZone.length === 0) return undefined;
  const sorted = [...ai.avatarZone].sort((a, b) => calculateNetPower(b) - calculateNetPower(a));
  // A negative effect on our own side should hit the weakest Avatar.
  if (parsed.powerMod < 0 && parsed.targetScope !== 'OPPONENT_AVATAR') {
    return sorted[sorted.length - 1]?.instanceId;
  }
  return sorted[0]?.instanceId;
}

// ---------------------------------------------------------------------------
// Pending-state resolvers (Phase B)
// ---------------------------------------------------------------------------

function resolveEndPhaseDiscardForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const pending = state.pendingEndPhaseDiscardPlayerId;
  const player = state.players[aiPlayerId];
  if (!pending || pending !== aiPlayerId || !player) {
    return { kind: 'WAITING', state, logs: [], reason: 'End Phase discard is not the AI decision' };
  }
  const required = Math.max(0, player.hand.length - 7);
  const context: CardValueContext = { state, aiPlayerId };
  const discardIds = [...player.hand]
    .sort((a, b) => endPhaseDiscardKeepScore(a, context) - endPhaseDiscardKeepScore(b, context))
    .slice(0, required)
    .map(card => card.instanceId);
  const result = discardToHandLimit(state, aiPlayerId, discardIds);
  if (!result.ok) {
    return { kind: 'WAITING', state, logs: [], reason: result.reason ?? 'End Phase discard failed' };
  }
  const discardedNames = player.hand
    .filter(card => discardIds.includes(card.instanceId))
    .map(card => `"${card.card.name}"`);
  const finished = finishEndPhaseTurn(result.state);
  const nextPlayerId = finished.playerOrder[finished.currentTurnPlayerIndex];
  const nextPlayerName = finished.players[nextPlayerId]?.name ?? nextPlayerId;
  const logs = [
    `${player.name} ทิ้งการ์ดเกินลิมิต ${required} ใบ (${discardedNames.join(', ')})`,
    `จบเทิร์นของ ${player.name} — เริ่มเทิร์นของ ${nextPlayerName}`
  ];
  return { kind: 'DONE', state: appendEventLog(finished, logs, 'TURN_CHANGE', aiPlayerId), logs };
}

function resolveDeckChoiceForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const pending = state.pendingDeckChoice;
  if (!pending || pending.authorizedViewerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Deck choice is not authorized for the AI' };
  }
  const continuation = state.pendingChoiceContinuation;
  const deckOwner = state.players[pending.deckOwnerId];
  const selectableIds = pending.selectableInstanceIds ?? pending.candidateInstanceIds;
  const scoreCandidate = (card: CardInstance): number =>
    deckChoiceCandidateScore(card) +
    (pending.summonWithJuti && parseCardAbility(card.card).hasJuti ? 25 : 0);
  const candidates = selectableIds
    .map(instanceId => deckOwner?.deck.find(card => card.instanceId === instanceId))
    .filter((card): card is CardInstance => !!card)
    .sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
  const goodCount = candidates.filter(card => scoreCandidate(card) > 0).length;
  const selectCount = Math.min(pending.maxSelect, candidates.length, Math.max(pending.minSelect, goodCount));
  const selected = candidates.slice(0, Math.max(0, selectCount)).map(card => card.instanceId);
  const selectedSet = new Set(selected);
  const unselectedIds = pending.candidateInstanceIds.filter(id => !selectedSet.has(id));
  const wasJutiDeckSummon = Boolean(pending.summonWithJuti);
  const beforeAvatarIds = new Set((state.players[pending.deckOwnerId]?.avatarZone ?? []).map(c => c.instanceId));
  const result = resolveDeckChoice(state, aiPlayerId, selected, pending.expectedRevision, {
    commandId: pending.commandId ?? `ai-deck-choice:${pending.expectedRevision}:${aiPlayerId}`,
    ...(pending.topOrderAllowed ? { topOrderIds: selected } : {}),
    ...(pending.bottomOrderAllowed ? { bottomOrderIds: unselectedIds } : {})
  });
  if (!result.ok) {
    return { kind: 'WAITING', state, logs: [], reason: result.reason ?? 'Deck choice failed' };
  }
  const chosenNames = selected.length > 0
    ? selected
      .map(instanceId => deckOwner?.deck.find(card => card.instanceId === instanceId)?.card.name)
      .filter(Boolean).map(name => `"${name}"`).join(', ')
    : 'ไม่เลือกการ์ด';
  const logs = [`${state.players[aiPlayerId]?.name ?? aiPlayerId} เลือกการ์ดจาก ${pending.kind === 'SCOUT' ? 'Scout' : 'Deck Search'}: ${chosenNames}`];
  let resolvedState = result.state;
  if (wasJutiDeckSummon && !resolvedState.pendingDeckChoice) {
    const newlySummoned = (resolvedState.players[pending.deckOwnerId]?.avatarZone ?? []).filter(
      c => !beforeAvatarIds.has(c.instanceId)
    );
    for (const summoned of newlySummoned) {
      const parsed = parseCardAbility(summoned.card);
      if (parsed.hasJuti) {
        const targetId = parsed.needsTargetAvatar ? chooseAbilityTarget(resolvedState, pending.deckOwnerId, parsed) : undefined;
        const jutiRes = executeCardAbility(resolvedState, pending.deckOwnerId, summoned, 'SUMMON_JUTI', targetId);
        resolvedState = appendEventLog(recomputeContinuousAuras(jutiRes.state), jutiRes.logs, 'ABILITY', pending.deckOwnerId);
        logs.push(...jutiRes.logs);
      }
    }
  }
  if (!resolvedState.pendingDeckChoice && continuation?.kind === 'POST_SUMMON_COST_FOLLOWUP' && continuation.deferredSummonJuti) {
    const deferred = continuation.deferredSummonJuti;
    const deferredAvatar = resolvedState.players[continuation.actorId]?.avatarZone.find(c => c.instanceId === deferred.summonedInstanceId);
    if (deferredAvatar) {
      const parsed = parseCardAbility(deferredAvatar.card);
      const targetId = parsed.needsTargetAvatar ? chooseAbilityTarget(resolvedState, continuation.actorId, parsed) : undefined;
      const jutiRes = executeCardAbility(resolvedState, continuation.actorId, deferredAvatar, 'SUMMON_JUTI', targetId);
      resolvedState = appendEventLog(recomputeContinuousAuras(jutiRes.state), jutiRes.logs, 'ABILITY', continuation.actorId);
      logs.push(...jutiRes.logs);
    }
  }
  const deckOut = detectDeckOut(resolvedState);
  return {
    kind: deckOut.state.winnerId ? 'DONE' : 'APPLIED',
    state: appendEventLog(deckOut.state, logs, 'DECK_CHOICE', aiPlayerId),
    logs,
    winnerId: deckOut.state.winnerId ?? result.winnerId ?? deckOut.winnerId
  };
}

function resolveTopDeckGuessForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const pending = state.pendingTopDeckGuess;
  if (!pending || pending.casterPlayerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Top-deck guess is not authorized for the AI' };
  }
  const targetPlayer = state.players[pending.targetPlayerId];
  let declaredGuess: TopDeckGuessType = pending.allowedGuesses.includes('Avatar') ? 'Avatar' : pending.allowedGuesses[0];
  if (targetPlayer) {
    const publicCards = [
      ...targetPlayer.avatarZone,
      ...targetPlayer.constructZone,
      ...targetPlayer.magicZone,
      ...targetPlayer.hell,
      ...targetPlayer.darkDimension
    ];
    const seenAvatars = publicCards.filter(c => c.card.type === 'Avatar').length;
    const seenMagic = publicCards.filter(c => c.card.type === 'Magic').length;
    const seenConstruct = publicCards.filter(c => c.card.type === 'Construct').length;
    const estimates: Array<{ type: TopDeckGuessType; score: number }> = [
      { type: 'Avatar' as TopDeckGuessType, score: Math.max(0, 32 - seenAvatars) },
      { type: 'Magic' as TopDeckGuessType, score: Math.max(0, 12 - seenMagic) },
      { type: 'Construct' as TopDeckGuessType, score: Math.max(0, 6 - seenConstruct) }
    ].filter(item => pending.allowedGuesses.includes(item.type));
    estimates.sort((a, b) => b.score - a.score);
    if (estimates[0]) declaredGuess = estimates[0].type;
  }
  const result = resolveTopDeckGuess(
    state,
    aiPlayerId,
    declaredGuess,
    pending.expectedRevision,
    pending.commandId ?? `ai-top-guess:${pending.expectedRevision}:${aiPlayerId}`
  );
  if (!result.ok) {
    return { kind: 'WAITING', state, logs: [], reason: result.reason ?? 'Top-deck guess failed' };
  }
  return {
    kind: result.state.winnerId ? 'DONE' : 'APPLIED',
    state: result.state,
    logs: result.logs,
    ...(result.state.winnerId ? { winnerId: result.state.winnerId } : {})
  };
}

function resolveHellChoiceForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const pending = state.pendingHellChoice;
  if (!pending || pending.authorizedViewerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Hell choice is not authorized for the AI' };
  }
  const owner = state.players[pending.playerId];
  const lookupPool = pending.allPlayersHell
    ? state.playerOrder.flatMap(pid => state.players[pid]?.hell ?? [])
    : [...(owner?.hell ?? []), ...(owner?.darkDimension ?? [])];
  const candidates = pending.candidateInstanceIds
    .map(instanceId => lookupPool.find(card => card.instanceId === instanceId))
    .filter((card): card is CardInstance => !!card)
    .sort((a, b) => hellChoiceCandidateScore(b, pending.cardType) - hellChoiceCandidateScore(a, pending.cardType));
  const goodCount = candidates.filter(card => hellChoiceCandidateScore(card, pending.cardType) > 0).length;
  const selectCount = Math.min(pending.maxSelect, Math.max(pending.minSelect, goodCount));
  const selected: string[] = [];
  let runningCost = 0;
  const seenNames = new Set<string>();
  for (const card of candidates) {
    if (selected.length >= selectCount) break;
    if (pending.uniqueNamesOnly) {
      const normalizedName = normalizeCardNameText(card.nameOverride ?? card.card.name);
      if (seenNames.has(normalizedName)) continue;
      seenNames.add(normalizedName);
    }
    const c = card.card.cost ?? 0;
    if (pending.totalCostAtMost !== undefined && runningCost + c > pending.totalCostAtMost) {
      if (selected.length >= pending.minSelect) continue;
    }
    selected.push(card.instanceId);
    runningCost += c;
  }
  const result = resolveHellChoice(state, aiPlayerId, selected, pending.expectedRevision,
    pending.commandId ?? `ai-hell-choice:${pending.expectedRevision}:${aiPlayerId}`);
  if (!result.ok) {
    const reason = 'reason' in result ? result.reason : 'Hell choice failed';
    return { kind: 'WAITING', state, logs: [], reason };
  }
  const chosenNames = selected.length > 0
    ? selected
      .map(instanceId => candidates.find(card => card.instanceId === instanceId)?.card.name)
      .filter(Boolean).map(name => `"${name}"`).join(', ')
    : 'ไม่เลือกการ์ด';
  const logs = [`${state.players[aiPlayerId]?.name ?? aiPlayerId} เลือกการ์ดจาก Hell: ${chosenNames}`];
  return { kind: 'APPLIED', state: appendEventLog(result.state, logs, 'HELL_CHOICE', aiPlayerId), logs };
}

function resolveModalChoiceForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const pending = state.pendingModalChoice;
  if (!pending || pending.authorizedViewerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Modal choice is not authorized for the AI' };
  }
  const legalOptions = pending.options.filter(opt => opt.legal);
  if (legalOptions.length === 0) {
    return { kind: 'WAITING', state, logs: [], reason: 'No legal modal choice option available' };
  }
  let chosen = legalOptions[0];
  if (pending.kind === 'BT09_032_KEEP_ONE' && legalOptions.length > 1) {
    const owner = state.players[aiPlayerId];
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const av = cardId ? owner?.avatarZone.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: av ? calculateNetPower(av) * 10 + (av.card.cost ?? 0) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'KD01_015' && legalOptions.length > 1) {
    const owner = state.players[pending.playerId];
    const bestHellScore = (owner?.hell ?? [])
      .filter(isKd01015EligibleAvatar)
      .reduce((best, card) => Math.max(best, hellChoiceCandidateScore(card, 'Avatar')), -Infinity);
    const bestDeckScore = (owner?.deck ?? [])
      .filter(isKd01015EligibleAvatar)
      .reduce((best, card) => Math.max(best, deckChoiceCandidateScore(card)), -Infinity);
    const opt1 = legalOptions.find(opt => opt.index === 1);
    const opt2 = legalOptions.find(opt => opt.index === 2);
    if (opt1 && opt2) {
      chosen = bestHellScore >= bestDeckScore ? opt1 : opt2;
    }
  } else if (pending.kind === 'CC01_050_CHOICE' && legalOptions.length > 1) {
    // Prefer summoning an Avatar from Magic Zone when legal; otherwise discard & scout 3.
    const opt2 = legalOptions.find(opt => opt.index === 2);
    if (opt2) chosen = opt2;
  } else if (pending.kind === 'CC01_050_DISCARD_HAND' && legalOptions.length > 1) {
    const owner = state.players[aiPlayerId];
    const context: CardValueContext = { state, aiPlayerId };
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const handCard = cardId ? owner?.hand.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: handCard ? endPhaseDiscardKeepScore(handCard, context) : Infinity };
    }).sort((a, b) => a.score - b.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'CC01_050_SUMMON_MAGIC_ZONE' && legalOptions.length > 1) {
    const owner = state.players[aiPlayerId];
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const mzCard = cardId ? owner?.magicZone.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: mzCard ? mzCard.card.power * 10 + mzCard.card.cost : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'PRMO_153_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const oppAv = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.avatarZone ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      return { opt, score: oppAv ? calculateNetPower(oppAv) * 10 + oppAv.card.cost : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT10_003_CHOICE' && legalOptions.length > 1) {
    const owner = state.players[pending.playerId];
    const hasSeedInDeck = (owner?.deck ?? []).some(c => c.card.name.trim() === 'พี่ซี๊ด แก๊งขยะ');
    const hasSeedOnBoardOrHand =
      (owner?.avatarZone ?? []).some(c => (c.nameOverride ?? c.card.name).trim() === 'พี่ซี๊ด แก๊งขยะ') ||
      (owner?.hand ?? []).some(c => c.card.name.trim() === 'พี่ซี๊ด แก๊งขยะ');
    const hasBreakgateInDeck = (owner?.deck ?? []).some(c => c.card.name.trim() === 'เบรกเกต แก๊งขยะ');
    const opt1 = legalOptions.find(opt => opt.index === 1);
    const opt2 = legalOptions.find(opt => opt.index === 2);
    if (opt1 && hasSeedInDeck && !hasSeedOnBoardOrHand) {
      chosen = opt1;
    } else if (opt2 && hasBreakgateInDeck) {
      chosen = opt2;
    } else if (opt1 && hasSeedInDeck) {
      chosen = opt1;
    }
  } else if (pending.kind === 'KD04_004_EVOLVE_MIGRAINE') {
    const evolveOpt = legalOptions.find(opt => opt.index === 1);
    if (evolveOpt) chosen = evolveOpt;
  } else if (pending.kind === 'CC03_004_BATTLE_EVOLVE' && legalOptions.length > 1) {
    const owner = state.players[pending.playerId];
    const targetOptions = legalOptions.filter(opt => Boolean(pending.optionCardIds?.[opt.index]));
    if (targetOptions.length > 0) {
      const scored = targetOptions.map(opt => {
        const cardId = pending.optionCardIds?.[opt.index];
        const hellCard = cardId ? owner?.hell.find(c => c.instanceId === cardId) : undefined;
        return { opt, score: hellCard ? (hellCard.card.power ?? 0) * 10 + (hellCard.card.cost ?? 0) : -Infinity };
      }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
      if (scored[0]) chosen = scored[0].opt;
    }
  } else if (pending.kind === 'CC01_045_SHOP_RULE_MODE' && legalOptions.length > 1) {
    // Prefer Option 1 (send opponent Avatar directly to Hell); fallback to Option 2.
    const opt1 = legalOptions.find(opt => opt.index === 1);
    if (opt1) chosen = opt1;
  } else if (pending.kind === 'CC01_045_SHOP_RULE_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const oppAv = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.avatarZone ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      if (oppAv) {
        return { opt, score: 1000 + calculateNetPower(oppAv) * 10 + (oppAv.card.cost ?? 0) };
      }
      const ownAv = cardId ? state.players[aiPlayerId]?.avatarZone.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: ownAv ? -(calculateNetPower(ownAv) * 10 + (ownAv.card.cost ?? 0)) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'KD04_001_CRITICAL_MIGRAINE_MODAL' && legalOptions.length > 1) {
    const owner = state.players[pending.playerId];
    const source = owner?.avatarZone.find(av => av.instanceId === pending.sourceCardInstanceId);
    const hasModsInHell = (owner?.hell ?? []).some(
      c => c.card.type === 'Magic' && c.card.subtype === 'Modification' && (c.card.name.includes('อาวุธหุ่นนักรบผู้กล้า') || c.card.name.includes('อาวุธนักรบผู้กล้า'))
    );
    const opt1 = legalOptions.find(opt => opt.index === 1);
    const opt2 = legalOptions.find(opt => opt.index === 2);
    if (opt1 && hasModsInHell && (source?.attachedInstances.length ?? 0) < 2) {
      chosen = opt1;
    } else if (opt2) {
      chosen = opt2;
    }
  } else if (pending.kind === 'KD04_012_TARGET_MIGRAINE' && legalOptions.length > 1) {
    const owner = state.players[pending.playerId];
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const av = cardId ? owner?.avatarZone.find(c => c.instanceId === cardId) : undefined;
      if (!av) return { opt, score: -Infinity };
      const readyBonus = pending.hellTargetId === 'EXILE_ATTACH_MODS' ? 0 : (av.isRested ? 0 : 100);
      return { opt, score: readyBonus + calculateNetPower(av) * 10 + (av.card.cost ?? 0) };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT10_031_CHOICE' && legalOptions.length > 1) {
    const owner = state.players[pending.playerId];
    const top5HasTarget = (owner?.deck ?? []).slice(0, 5).some(
      c => cardMatchesName(c, 'คุณเก่ง', false) || cardMatchesName(c, 'ทนาย', false) || cardMatchesName(c, 'พี่หน่วง', false)
    );
    const opt1 = legalOptions.find(opt => opt.index === 1);
    const opt2 = legalOptions.find(opt => opt.index === 2);
    if (opt1 && top5HasTarget) {
      chosen = opt1;
    } else if (opt2) {
      chosen = opt2;
    }
  } else if (pending.kind === 'BT10_031_HELL_TO_MAGIC' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const oppHellCard = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.hell ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      return { opt, score: oppHellCard ? (oppHellCard.card.power ?? 0) * 10 + (oppHellCard.card.cost ?? 0) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT07_027_DISCARD_TO_5' && legalOptions.length > 1) {
    // Discard highest-GEM cards first to minimize hand GEM total for BT07-027 comparison; break ties by lowest keep value.
    const owner = state.players[aiPlayerId];
    const context: CardValueContext = { state, aiPlayerId };
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const handCard = cardId ? owner?.hand.find(c => c.instanceId === cardId) : undefined;
      const gem = handCard?.card.gem ?? 0;
      const keep = handCard ? endPhaseDiscardKeepScore(handCard, context) : 0;
      return { opt, score: gem * 100 - keep };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT07_027_REWARD_CHOICE' && legalOptions.length > 1) {
    const owner = state.players[aiPlayerId];
    const opt1 = legalOptions.find(opt => opt.index === 1);
    const opt2 = legalOptions.find(opt => opt.index === 2);
    const opt3 = legalOptions.find(opt => opt.index === 3);
    const avatarCount = owner?.avatarZone.length ?? 0;
    const deckCount = owner?.deck.length ?? 0;
    if (opt3) {
      chosen = opt3;
    } else if (opt2 && (avatarCount >= 2 || (deckCount < 2 && avatarCount >= 1))) {
      chosen = opt2;
    } else if (opt1) {
      chosen = opt1;
    } else if (opt2) {
      chosen = opt2;
    }
  } else if (pending.kind === 'BT07_027_STEAL_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const oppAv = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.avatarZone ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      return { opt, score: oppAv ? calculateNetPower(oppAv) * 10 + (oppAv.card.cost ?? 0) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT02_043_RPS_CASTER' || pending.kind === 'BT02_043_RPS_OPPONENT') {
    // Deterministic pick offset by caster/opponent role so AI vs AI never loops indefinitely on ties.
    const roleOffset = aiPlayerId === pending.rpsCasterId ? 0 : 1;
    const pickIndex = (((state.turnNumber + (pending.rpsRound ?? 1) + roleOffset) % 3) + 1);
    const picked = legalOptions.find(opt => opt.index === pickIndex);
    if (picked) chosen = picked;
  } else if (pending.kind === 'BT02_043_DESTROY_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const oppAv = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.avatarZone ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      if (oppAv) {
        return { opt, score: 1000 + calculateNetPower(oppAv) * 10 + (oppAv.card.cost ?? 0) };
      }
      const ownAv = cardId ? state.players[aiPlayerId]?.avatarZone.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: ownAv ? -(calculateNetPower(ownAv) * 10 + (ownAv.card.cost ?? 0)) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT11_068_TRANSFER_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const ownAv = cardId ? state.players[aiPlayerId]?.avatarZone.find(c => c.instanceId === cardId) : undefined;
      if (ownAv) {
        const geduBonus = ownAv.card.printId === 'BT12-042' ? 500 : 0;
        return { opt, score: 1000 + geduBonus + calculateNetPower(ownAv) * 10 + (ownAv.card.cost ?? 0) };
      }
      const oppAv = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.avatarZone ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      return { opt, score: oppAv ? -(calculateNetPower(oppAv) * 10 + (oppAv.card.cost ?? 0)) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'CC03_001_SUMMON_NARAI' && legalOptions.length > 1) {
    // Prefer summoning Narai from Deck (option 2) to preserve hand advantage.
    const deckOpt = legalOptions.find(opt => opt.index === 2);
    if (deckOpt) chosen = deckOpt;
  } else if (pending.kind === 'CC03_001_DESTROY_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      if (!cardId) return { opt, score: -Infinity };
      if (state.landMagicZone?.instanceId === cardId) {
        return { opt, score: 250 };
      }
      for (const pid of state.playerOrder) {
        const p = state.players[pid];
        if (!p) continue;
        const isOpp = pid !== aiPlayerId;
        const av = p.avatarZone.find(c => c.instanceId === cardId);
        if (av) {
          const val = 1000 + calculateNetPower(av) * 20 + (av.card.cost ?? 0) * 5;
          return { opt, score: isOpp ? val : -val };
        }
        const con = p.constructZone.find(c => c.instanceId === cardId);
        if (con) {
          const val = 600 + (con.card.cost ?? 0) * 5;
          return { opt, score: isOpp ? val : -val };
        }
        const mag = p.magicZone.find(c => c.instanceId === cardId);
        if (mag) {
          const val = 450 + (mag.card.cost ?? 0) * 5;
          return { opt, score: isOpp ? val : -val };
        }
      }
      return { opt, score: -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'CC03_001_BUFF_ALLY' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      if (!cardId) return { opt, score: -1000 }; // Skip option only if no ally exists
      const ownAv = state.players[aiPlayerId]?.avatarZone.find(c => c.instanceId === cardId);
      if (!ownAv) return { opt, score: -500 };
      return { opt, score: (ownAv.isRested ? 0 : 100) + calculateNetPower(ownAv) * 10 + (ownAv.card.cost ?? 0) };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'CC03_003_HELL_RECOVER' && legalOptions.length > 1) {
    const handCount = state.players[aiPlayerId]?.hand.length ?? 0;
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const hellCard = cardId ? state.players[aiPlayerId]?.hell.find(c => c.instanceId === cardId) : undefined;
      if (!hellCard) return { opt, score: -Infinity };
      const onlyPenalty = hellCard.card.isOnlyOne && handCount <= 1 ? -40 : 0;
      return { opt, score: (hellCard.card.power ?? 0) * 15 + (hellCard.card.cost ?? 0) * 4 + onlyPenalty };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (
    (pending.kind === 'CC03_003_ONLY_DISCARD' ||
      pending.kind === 'CC03_042_SELECT_AVATAR_1' ||
      pending.kind === 'CC03_042_SELECT_AVATAR_2') &&
    legalOptions.length > 1
  ) {
    const context: CardValueContext = { state, aiPlayerId };
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const handCard = cardId ? state.players[aiPlayerId]?.hand.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: handCard ? endPhaseDiscardKeepScore(handCard, context) : Infinity };
    }).sort((a, b) => a.score - b.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT09_001_PICK_HELL_SHIVA' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const hellCard = cardId ? state.players[aiPlayerId]?.hell.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: hellCard ? (hellCard.card.power ?? 0) * 20 + (hellCard.card.cost ?? 0) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'BT09_001_DEBUFF_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const oppAv = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.avatarZone ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      return { opt, score: oppAv ? calculateNetPower(oppAv) * 10 + (oppAv.card.cost ?? 0) : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (
    (pending.kind === 'BT05_004_TRISTAN_DESTROY' || pending.kind === 'BT08_059_CLARENT_DESTROY_MAGIC') &&
    legalOptions.length > 1
  ) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      if (!cardId) return { opt, score: -Infinity };
      if (state.landMagicZone?.instanceId === cardId) {
        return { opt, score: 500 + (state.landMagicZone.card.cost ?? 0) * 10 };
      }
      for (const pid of state.playerOrder) {
        if (pid === aiPlayerId) continue;
        const opp = state.players[pid];
        if (!opp) continue;
        const av = opp.avatarZone.find(c => c.instanceId === cardId);
        if (av) return { opt, score: 1000 + calculateNetPower(av) * 20 + (av.card.cost ?? 0) * 5 };
        for (const host of opp.avatarZone) {
          const att = host.attachedInstances.find(c => c.instanceId === cardId);
          if (att) return { opt, score: 700 + (att.card.cost ?? 0) * 10 };
        }
        const con = opp.constructZone.find(c => c.instanceId === cardId);
        if (con) return { opt, score: 650 + (con.card.cost ?? 0) * 10 };
        const mag = opp.magicZone.find(c => c.instanceId === cardId);
        if (mag) return { opt, score: 600 + (mag.card.cost ?? 0) * 10 };
      }
      return { opt, score: 0 };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'CC01_007_EVOLVE_HERO' && legalOptions.length > 1) {
    const deckOpt = legalOptions.find(opt => opt.index > 0 && pending.optionZones?.[opt.index] === 'deck');
    const handOpt = legalOptions.find(opt => opt.index > 0 && pending.optionZones?.[opt.index] === 'hand');
    chosen = deckOpt ?? handOpt ?? legalOptions[0];
  } else if (
    (pending.kind === 'CC01_014_EQUIP_TARGET' || pending.kind === 'CC01_014_TRANSFER_TARGET') &&
    legalOptions.length > 1
  ) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const ownAv = cardId ? state.players[aiPlayerId]?.avatarZone.find(c => c.instanceId === cardId) : undefined;
      if (!ownAv) return { opt, score: -Infinity };
      return { opt, score: (ownAv.isRested ? 0 : 100) + calculateNetPower(ownAv) * 10 + (ownAv.card.cost ?? 0) };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'PRMO_059_DISCARD_HAND' && legalOptions.length > 1) {
    const context: CardValueContext = { state, aiPlayerId };
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const handCard = cardId ? state.players[aiPlayerId]?.hand.find(c => c.instanceId === cardId) : undefined;
      return { opt, score: handCard ? endPhaseDiscardKeepScore(handCard, context) : Infinity };
    }).sort((a, b) => a.score - b.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  } else if (pending.kind === 'PRMO_059_DESTROY_TARGET' && legalOptions.length > 1) {
    const scored = legalOptions.map(opt => {
      const cardId = pending.optionCardIds?.[opt.index];
      const oppAv = cardId
        ? state.playerOrder
            .filter(pid => pid !== aiPlayerId)
            .flatMap(pid => state.players[pid]?.avatarZone ?? [])
            .find(c => c.instanceId === cardId)
        : undefined;
      return { opt, score: oppAv ? calculateNetPower(oppAv) * 20 + (oppAv.card.cost ?? 0) * 5 : -Infinity };
    }).sort((a, b) => b.score - a.score || a.opt.index - b.opt.index);
    if (scored[0]) chosen = scored[0].opt;
  }
  const result = resolveModalChoice(
    state,
    aiPlayerId,
    chosen.index,
    pending.expectedRevision,
    pending.commandId ?? `ai-modal-choice:${pending.expectedRevision}:${aiPlayerId}`
  );
  if (!result.ok) {
    const reason = 'reason' in result ? result.reason : 'Modal choice failed';
    return { kind: 'WAITING', state, logs: [], reason };
  }
  const logs = [`${state.players[aiPlayerId]?.name ?? aiPlayerId} เลือกปฏิบัติ "${pending.sourceCardName}": ${chosen.label}`];
  return { kind: 'APPLIED', state: appendEventLog(result.state, logs, 'ABILITY', aiPlayerId), logs };
}

/** Rule Book 3.2 p.3: a Deck Search with no target needs public verification. */
function resolveSearchVerificationForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const pending = state.pendingDeckSearchVerification;
  if (!pending || !pending.verifierPlayerIds.includes(aiPlayerId)) {
    return { kind: 'WAITING', state, logs: [], reason: 'Search verification is not the AI decision' };
  }
  const result = confirmNoSearchTarget(state, aiPlayerId, pending.expectedRevision,
    `ai-search-verify:${pending.expectedRevision}:${aiPlayerId}`);
  if (!result.ok) {
    return { kind: 'WAITING', state, logs: [], reason: result.reason ?? 'Search verification failed' };
  }
  const logs = [`${state.players[aiPlayerId]?.name ?? aiPlayerId} ยืนยันผลการค้นเด็ค (ไม่พบเป้าหมาย)`];
  return { kind: 'APPLIED', state: appendEventLog(result.state, logs, 'DECK_CHOICE', aiPlayerId), logs };
}

function resolveManualOverrideForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const pending = state.pendingManualOverride;
  if (!pending || pending.actorId === aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Manual override is not awaiting AI approval' };
  }
  const result = autoApproveManualOverride(state, aiPlayerId);
  if (!result.ok) {
    return { kind: 'WAITING', state, logs: [], reason: result.reason ?? 'Manual override approval failed' };
  }
  const logs = [`${state.players[aiPlayerId]?.name ?? aiPlayerId} อนุมัติ Manual Override` +
    (pending.context?.cardName ? ` สำหรับ "${pending.context.cardName}"` : '')];
  return { kind: 'APPLIED', state: appendEventLog(result.state, logs, 'MANUAL_OVERRIDE', aiPlayerId), logs };
}

// ---------------------------------------------------------------------------
// Reaction window policy (Phase B item 5)
// ---------------------------------------------------------------------------

interface ReactionDecision {
  play: CardInstance;
  targetAvatarId?: string;
  costAttachmentId?: string;
  costAvatarId?: string;
  reason: string;
}

/**
 * Defensive reaction policy: react only when the window threatens one of our
 * Avatars (destruction / targeting / attack declaration) and an eligible
 * VERIFIED_WORKING card answers it. Everything else is passed.
 */
export function chooseAiReaction(state: GameState, aiPlayerId: string): ReactionDecision | null {
  const window = state.reactionWindow;
  if (!window || window.priorityPlayerId !== aiPlayerId || window.pendingReaction) return null;
  const eligible = getEligibleReactionCards(state, aiPlayerId)
    .filter(card => classifyCard(card.card).status === 'VERIFIED_WORKING');
  if (eligible.length === 0) return null;

  const trigger = window.trigger;
  const ownAvatarIds = new Set(state.players[aiPlayerId]?.avatarZone.map(card => card.instanceId) ?? []);
  const targetIsOwnAvatar = !!trigger.targetInstanceId && ownAvatarIds.has(trigger.targetInstanceId);

  if (trigger.type === 'MAGIC_PLAYED' && trigger.actorId !== aiPlayerId) {
    const chainTop = trigger.sourceInstanceId
      ? [...(window.chain ?? [])]
          .reverse()
          .find(entry => entry.entryType === 'REACT_MAGIC' && entry.sourceCard.instanceId === trigger.sourceInstanceId)
      : undefined;
    const targetMagicCard = chainTop?.entryType === 'REACT_MAGIC'
      ? chainTop.sourceCard
      : (window.pendingAction?.type === 'RESOLVE_MAGIC' &&
          (!trigger.sourceInstanceId || window.pendingAction.sourceCard.instanceId === trigger.sourceInstanceId))
        ? window.pendingAction.sourceCard
        : undefined;
    const isProtectedMagic = !!targetMagicCard && isRuleTextProtected(targetMagicCard.card);
    if (targetMagicCard && !isProtectedMagic) {
      const cancelCard = eligible.find(card => {
        const effectText = card.card.mainEffect ?? '';
        const isMagicCancel = /ยกเลิก(?:การใช้|ความสามารถ)\s*Magic Card|ยกเลิกผลของการ์ดใบนั้น/i.test(effectText) ||
          /ยกเลิกการใช้\s*(?:Normal|Modification|React|Land)\s*Magic/i.test(effectText);
        return isMagicCancel && canCancelMagicCard(effectText, targetMagicCard.card);
      });
      if (cancelCard) {
        return { play: cancelCard, reason: `ยกเลิก "${targetMagicCard.card.name}" ของฝ่ายตรงข้าม` };
      }
    }
  }

  // BEFORE_PHASE_CHANGE -> BATTLE: BT09-062 (ตัดเน็ต) blanks all Avatars on the field.
  if (trigger.type === 'BEFORE_PHASE_CHANGE' && trigger.nextPhase === 'BATTLE') {
    const cutNet = eligible.find(card => /เมื่อเข้าสู่ Battle Phase/.test(card.card.mainEffect ?? ''));
    const opponentHasAbilityAvatar = state.playerOrder.some(id => id !== aiPlayerId &&
      (state.players[id]?.avatarZone ?? []).some(av => (av.card.mainEffect ?? '').trim().length > 0));
    if (cutNet && opponentHasAbilityAvatar) {
      return { play: cutNet, reason: 'ตัดความสามารถของ Avatar ทุกใบบนสนามก่อนเข้าสู่ Battle Phase' };
    }
    return null;
  }

  // ABILITY_USED by opponent Avatar: KD03-017 (เชาว์ปัญญาลิง - ชิงปัญญาเรา).
  if (trigger.type === 'ABILITY_USED' && trigger.actorId !== aiPlayerId && trigger.sourceInstanceId) {
    const blankReact = eligible.find(card => /เมื่อฝ่ายตรงข้ามใช้ความสามารถของ Avatar/.test(card.card.mainEffect ?? ''));
    if (blankReact) {
      return { play: blankReact, targetAvatarId: trigger.sourceInstanceId, reason: 'ปิดความสามารถของ Avatar ฝ่ายตรงข้ามจนจบเทิร์น' };
    }
    return null;
  }

  // AVATAR_TARGETED: BT12-065 (ถ้าเป็นฮิมไลน์ก็คงทำแบบนี้) redirects an attack on another own Avatar to "ฮิมไลน์".
  if (trigger.type === 'AVATAR_TARGETED' && targetIsOwnAvatar) {
    const bt12065 = eligible.find(card => /เปลี่ยนเป้าหมายการโจมตีมาที่\s*"ฮิมไลน์"\s*แทน/.test(card.card.mainEffect ?? ''));
    if (bt12065) {
      const candidates = findBt12065Candidates(state, aiPlayerId);
      const targetAv = state.players[aiPlayerId]?.avatarZone.find(c => c.instanceId === trigger.targetInstanceId);
      const best = [...candidates].sort((a, b) => calculateNetPower(b.himlein) - calculateNetPower(a.himlein))[0];
      if (best && (!targetAv || calculateNetPower(best.himlein) >= calculateNetPower(targetAv))) {
        return {
          play: bt12065,
          targetAvatarId: best.himlein.instanceId,
          costAttachmentId: best.mod.instanceId,
          reason: `ตอบโต้ด้วย ${bt12065.card.name} เปลี่ยนเป้าหมายการโจมตีมาที่ "${best.himlein.card.name}"`
        };
      }
    }
  }

  // AVATAR_DESTROYED_IN_BATTLE: BT01-042 (ริกกี้ นักปลอมแปลง) steals highest-POWER rested opponent Avatar.
  if (trigger.type === 'AVATAR_DESTROYED_IN_BATTLE') {
    const ricky = eligible.find(card => /เปลี่ยนการควบคุม\s*Avatar\s*ที่อยู่ในสภาพนอน\s*จากบนสนามอีกฝ่ายมาบนสนามฝ่ายเรา/.test(card.card.mainEffect ?? ''));
    const stealable = findStealableRestedOpponentAvatars(state, aiPlayerId)
      .sort((a, b) => calculateNetPower(b) - calculateNetPower(a));
    if (ricky && stealable[0]) {
      return {
        play: ricky,
        targetAvatarId: stealable[0].instanceId,
        reason: `ตอบโต้ด้วย ${ricky.card.name} เปลี่ยนการควบคุม "${stealable[0].card.name}" และสวมใส่เป็น Modification Magic`
      };
    }
    return null;
  }

  // Own battle reactions: BT09-061 (POWER >= 8 battle win -> flip opponent LIFE) and KD04-020 (Mod recover + -1 POWER).
  if (trigger.type === 'ATTACK_DECLARED' && trigger.actorId === aiPlayerId && trigger.targetInstanceId) {
    const ownAttacker = state.players[aiPlayerId]?.avatarZone.find(card => card.instanceId === trigger.targetInstanceId);
    if (ownAttacker && calculateNetPower(ownAttacker) >= 8) {
      const bt09061 = eligible.find(card => /POWER ตั้งแต่ 8 ขึ้นไป/.test(card.card.mainEffect ?? ''));
      if (bt09061) {
        return { play: bt09061, targetAvatarId: ownAttacker.instanceId, reason: 'เตรียมหงาย LIFE ฝ่ายตรงข้ามเมื่อชนะการต่อสู้' };
      }
    }
    const ownHasModInHell = (state.players[aiPlayerId]?.hell ?? []).some(c => c.card.type === 'Magic' && c.card.subtype === 'Modification');
    if (ownAttacker && ownHasModInHell) {
      const kd04020 = eligible.find(card => /เลือก Modification Magic จากในนรกฝ่ายเรา/.test(card.card.mainEffect ?? ''));
      if (kd04020) {
        return { play: kd04020, reason: 'เก็บ Modification จากนรกขึ้นมือและลด POWER คู่ต่อสู้' };
      }
    }
  }

  const attackDeclaredByOpponent = trigger.type === 'ATTACK_DECLARED' &&
    !!trigger.targetInstanceId &&
    state.playerOrder.some(id => id !== aiPlayerId &&
      state.players[id]?.avatarZone.some(card => card.instanceId === trigger.targetInstanceId));
  if (trigger.type === 'ATTACK_DECLARED' ? !attackDeclaredByOpponent : !targetIsOwnAvatar) return null;

  for (const card of eligible) {
    const parsed = parseCardAbility(card.card);
    if (trigger.type === 'ATTACK_DECLARED') {
      // The defender is not chosen yet, so only removing the attacker helps.
      if ((parsed.destroysTarget || parsed.bouncesTarget) && parsed.targetScope !== 'OWN_AVATAR') {
        return { play: card, targetAvatarId: trigger.targetInstanceId, reason: 'กำจัดผู้โจมตีเพื่อหยุดการโจมตี' };
      }
      continue;
    }
    // Buff / shield our threatened Avatar.
    if (parsed.powerMod > 0 || parsed.hasHumanShield || parsed.hasGrit) {
      const targetId = parsed.targetScope === 'OPPONENT_AVATAR'
        ? undefined
        : (trigger.targetInstanceId ?? chooseAbilityTarget(state, aiPlayerId, parsed));
      if (!parsed.needsTargetAvatar || targetId) {
        return { play: card, targetAvatarId: targetId, reason: 'ป้องกัน Avatar ของเราจากการถูกทำลาย' };
      }
    }
    // BT10-063 (ไปคุยกับรากมะม่วง): destroy lowest-POWER own Mango Plant Avatar to destroy strongest opponent field card.
    if (/ทำลาย\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{Symbol\s+ต้นไม้\}\s*1\s*ใบ/.test(card.card.mainEffect ?? '')) {
      const costCandidates = findBt10063CostCandidates(state, aiPlayerId)
        .sort((a, b) => calculateNetPower(a) - calculateNetPower(b));
      const targetCandidates = findBt10063TargetCandidates(state, aiPlayerId)
        .sort((a, b) => {
          const score = (c: CardInstance) => (c.card.type === 'Avatar' ? 100 + calculateNetPower(c) * 10 : c.card.type === 'Construct' ? 50 : 30);
          return score(b) - score(a);
        });
      if (costCandidates[0] && targetCandidates[0]) {
        return {
          play: card,
          targetAvatarId: targetCandidates[0].instanceId,
          costAvatarId: costCandidates[0].instanceId,
          reason: `ทำลาย "${costCandidates[0].card.name}" เพื่อทำลาย "${targetCandidates[0].card.name}" ของฝ่ายตรงข้าม`
        };
      }
    }
    // Remove the source of the threat.
    if (parsed.destroysTarget || parsed.bouncesTarget) {
      const sourceId = trigger.sourceInstanceId ?? trigger.targetInstanceId;
      if (sourceId && !ownAvatarIds.has(sourceId) && parsed.targetScope !== 'OWN_AVATAR') {
        return { play: card, targetAvatarId: sourceId, reason: 'กำจัดแหล่งของการทำลาย' };
      }
    }
  }
  return null;
}

function runAiReactionStep(state: GameState, aiPlayerId: string): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  const window = state.reactionWindow;
  if (!ai || !window) {
    return { kind: 'WAITING', state, logs: [], reason: 'No reaction window for the AI' };
  }
  const decision = chooseAiReaction(state, aiPlayerId);
  if (decision) {
    const queued = queueReactionCard(
      state,
      aiPlayerId,
      decision.play.instanceId,
      decision.targetAvatarId,
      (decision.costAttachmentId || decision.costAvatarId)
        ? {
            ...(decision.costAttachmentId ? { costAttachmentId: decision.costAttachmentId } : {}),
            ...(decision.costAvatarId ? { costAvatarId: decision.costAvatarId } : {})
          }
        : undefined
    );
    if (queued.ok) {
      const logs = [`${ai.name} ตอบโต้ด้วย "${decision.play.card.name}" — ${decision.reason}`];
      return { kind: 'APPLIED', state: appendEventLog(queued.state, logs, 'REACTION', aiPlayerId), logs };
    }
  }
  // Check reactive hand-activated abilities (BT09-032 Wendigo on opponent's 3rd+ summon, RM01-021 Manao on Manao destruction).
  if (!window.pendingReaction) {
    for (const handCard of ai.hand) {
      const abilities = deriveLegalActivatedAbilities(state, aiPlayerId, handCard, 'hand').filter(ab => ab.canActivate);
      for (const ab of abilities) {
        let costInstanceIds: string[] = [];
        if (ab.costSpec?.kind === 'rm01_021_gem_payment') {
          const reqCost = getEffectiveCost(state, aiPlayerId, handCard);
          const colorlessIds = getColorlessGemInstanceIds(state, aiPlayerId, ai.hand);
          const payment = selectGemPayment(ai.hand, handCard, reqCost, colorlessIds);
          if (!payment) continue;
          costInstanceIds = payment;
        } else if (ab.costSpec !== null || ab.targetSpec !== null) {
          continue;
        }
        const activated = activateRegisteredCardTextAbility(state, handCard.instanceId, ab.abilityIndex, {
          actorId: aiPlayerId,
          ...(costInstanceIds.length > 0 ? { costInstanceIds } : {})
        });
        if (activated.ok) {
          const logs = [`${ai.name} สั่งใช้จากบนมือ "${handCard.card.name}"`];
          return {
            kind: 'APPLIED',
            state: appendEventLog(recomputeContinuousAuras(activated.state), logs, 'ABILITY', aiPlayerId),
            logs
          };
        }
      }
    }
    // Check attached attack-time activated abilities (e.g. CC03-049 แคนเซอร์บลาสเตอร์) when AI is attacking with spare hand cards.
    const attackingId = state.battleContext?.attackerInstanceId;
    const attackingHost = attackingId ? ai.avatarZone.find(av => av.instanceId === attackingId) : undefined;
    if (attackingHost && attackingHost.isRested && ai.hand.length >= 3) {
      for (const att of attackingHost.attachedInstances) {
        const abilities = deriveLegalActivatedAbilities(state, aiPlayerId, att, 'attached').filter(ab => ab.canActivate);
        for (const ab of abilities) {
          if (ab.costSpec?.kind === 'discard_from_hand' && ab.costSpec.minCount === 2 && ai.hand.length >= 3) {
            const context: CardValueContext = { state, aiPlayerId };
            const discardIds = [...ai.hand]
              .sort((a, b) => endPhaseDiscardKeepScore(a, context) - endPhaseDiscardKeepScore(b, context))
              .slice(0, 2)
              .map(c => c.instanceId);
            const activated = activateRegisteredCardTextAbility(state, att.instanceId, ab.abilityIndex, {
              actorId: aiPlayerId,
              costInstanceIds: discardIds
            });
            if (activated.ok) {
              const logs = [`${ai.name} สั่งใช้ "${att.card.name}" ทิ้งการ์ด 2 ใบเพื่อเปลี่ยน "${attackingHost.card.name}" เป็นสภาพตื่น`];
              return {
                kind: 'APPLIED',
                state: appendEventLog(recomputeContinuousAuras(activated.state), logs, 'ABILITY', aiPlayerId),
                logs
              };
            }
          }
        }
      }
    }
  }
  const passed = passReactionPriority(state, aiPlayerId);
  if (!passed.ok) {
    const reason = 'reason' in passed ? passed.reason : 'Passing priority failed';
    return { kind: 'WAITING', state, logs: [], reason };
  }
  const logs = passed.logs ?? [`${ai.name} ผ่านสิทธิ์ตอบโต้`];
  const nextState = appendEventLog(passed.state, logs, 'REACTION', aiPlayerId);
  const pendingAction = passed.pendingAction;
  if (pendingAction && pendingAction.actorId === aiPlayerId) {
    const applied = applyAiDeferredAction(nextState, pendingAction, aiPlayerId);
    return {
      kind: applied.kind === 'DONE' ? 'DONE' : 'APPLIED',
      state: applied.state,
      logs: [...logs, ...applied.logs],
      winnerId: applied.winnerId
    };
  }
  return { kind: 'APPLIED', state: nextState, logs, pendingAction };
}

// ---------------------------------------------------------------------------
// Deferred reaction actions (AI actor only)
// ---------------------------------------------------------------------------

interface CombatResolution {
  state: GameState;
  events: string[];
}

function closePendingBattle(state: GameState): GameState {
  if (!state.battleContext) return state;
  const closed = transferLayerFourModifiers(expireModifiersAt(recomputeContinuousEffects(state), 'END_OF_BATTLE'));
  const { battleContext: _battleContext, ...rest } = closed;
  return rest;
}

/** Pure mirror of the Playmat's resolveCombatAction, including destruction windows. */
function resolveAiCombat(
  state: GameState,
  attackerPlayerId: string,
  targetPlayerId: string,
  attackerInstanceId: string,
  targetAvatarId: string,
  checkedAvatarIds: string[] = []
): CombatResolution {
  const context = state.battleContext;
  let declared: GameState;
  let freshlyTargeted = false;
  if (context && context.attackerInstanceId === attackerInstanceId && context.targetType === 'PENDING') {
    const confirmed = confirmAttackTarget(state, { type: 'AVATAR', playerId: targetPlayerId, instanceId: targetAvatarId });
    if (!confirmed.ok) {
      return { state: closePendingBattle(state), events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง'] };
    }
    declared = confirmed.state;
    freshlyTargeted = true;
  } else if (context && context.attackerInstanceId === attackerInstanceId && context.targetType !== 'PENDING') {
    // Re-entry after a deferred AVATAR_TARGETED or AVATAR_WOULD_BE_DESTROYED Reaction Window: target is already confirmed.
    if (context.targetPlayerId !== targetPlayerId || context.targetInstanceId !== targetAvatarId) {
      return { state: closePendingBattle(state), events: ['เป้าหมายของการโจมตีที่ประกาศไว้ไม่ตรงกัน'] };
    }
    declared = state;
  } else {
    // Defensive fallback when called outside the two-step declaration pipeline.
    const pending = declareAttack(state, attackerInstanceId);
    if (!pending) return { state, events: [] };
    const confirmed = confirmAttackTarget(pending, { type: 'AVATAR', playerId: targetPlayerId, instanceId: targetAvatarId });
    if (!confirmed.ok) {
      return { state: closePendingBattle(pending), events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง'] };
    }
    declared = confirmed.state;
    freshlyTargeted = true;
  }

  if (!declared.battleContext) {
    return {
      state: declared,
      events: [`เป้าหมายถูกส่งลงนรกก่อนการต่อสู้`]
    };
  }

  const attacker = declared.players[attackerPlayerId]?.avatarZone.find(card => card.instanceId === attackerInstanceId);
  const target = declared.players[targetPlayerId]?.avatarZone.find(card => card.instanceId === targetAvatarId);
  if (!attacker || !target) {
    const closed = resolveDeclaredBattle(declared);
    return {
      state: closed.ok ? closed.state : closePendingBattle(declared),
      events: [`${attacker?.card.name ?? 'Avatar'} — เป้าหมายไม่อยู่บนสนาม การโจมตีสิ้นสุดลง`]
    };
  }

  if (freshlyTargeted) {
    const targetWindow = openReactionWindow(
      declared,
      {
        type: 'AVATAR_TARGETED',
        actorId: attackerPlayerId,
        targetInstanceId: target.instanceId,
        targetCardName: target.card.name,
        sourceCardName: attacker.card.name
      },
      {
        type: 'RESOLVE_COMBAT',
        actorId: attackerPlayerId,
        sourceCard: attacker,
        targetPlayerId,
        targetAvatarId: target.instanceId
      }
    );
    if (targetWindow !== declared) {
      return {
        state: targetWindow,
        events: [`${attacker.card.name} เลือกโจมตี "${target.card.name}" — เปิด Reaction Window`]
      };
    }
  }

  const preview = resolveAvatarCombat(
    attacker,
    target,
    battlePower(declared.battleContext!.snapshotPower, attacker),
    declared.turnNumber
  );
  const leavingAvatars = [
    ...(preview.attackerDestroyed ? [attacker] : []),
    ...(preview.defenderDestroyed ? [target] : [])
  ].sort((left, right) => Number(left.controllerId !== attackerPlayerId) - Number(right.controllerId !== attackerPlayerId));
  for (const leaving of leavingAvatars) {
    const automaticShield = leaving.preventionShields?.some(shield =>
      shield.kind === 'DESTRUCTION' && (shield.mode ?? 'AUTOMATIC') === 'AUTOMATIC' && shield.usesRemaining !== 0);
    if (checkedAvatarIds.includes(leaving.instanceId) || automaticShield) continue;
    const reactionState = openReactionWindow(declared, {
      type: 'AVATAR_WOULD_BE_DESTROYED',
      actorId: attackerPlayerId,
      targetInstanceId: leaving.instanceId,
      targetCardName: leaving.card.name,
      sourceCardName: attacker.card.name
    }, {
      type: 'RESOLVE_COMBAT',
      actorId: attackerPlayerId,
      sourceCard: attacker,
      targetPlayerId,
      targetAvatarId,
      checkedAvatarIds: [...checkedAvatarIds, leaving.instanceId]
    });
    if (reactionState !== declared) {
      return { state: reactionState, events: [`${leaving.card.name} กำลังจะออกจากสนาม — เปิด Reaction Window`] };
    }
  }
  const result = resolveDeclaredBattle(declared);
  if (!result.ok) return { state: closePendingBattle(declared), events: [result.reason ?? 'การต่อสู้ไม่สำเร็จ'] };
  return { state: appendEventLog(result.state, result.events, 'COMBAT', attackerPlayerId), events: result.events };
}

/** Direct LIFE attack mirrors the Playmat's handleAttackLifeZone two-step confirm + LIFE_ATTACK Reaction Window + resolve path. */
function resolveAiLifeAttack(
  state: GameState,
  attackerPlayerId: string,
  targetPlayerId: string,
  attackerInstanceId: string,
  options?: { skipReactionWindow?: boolean }
): CombatResolution {
  const context = state.battleContext;
  let declared: GameState;
  if (context && context.attackerInstanceId === attackerInstanceId && context.targetType === 'PENDING') {
    const confirmed = confirmAttackTarget(state, { type: 'LIFE', playerId: targetPlayerId });
    if (!confirmed.ok) {
      return { state: closePendingBattle(state), events: ['reason' in confirmed ? confirmed.reason : 'การโจมตี LIFE ไม่ถูกต้อง'] };
    }
    declared = confirmed.state;
  } else if (context && context.attackerInstanceId === attackerInstanceId && context.targetType === 'LIFE' && context.targetPlayerId === targetPlayerId) {
    declared = state;
  } else {
    const pending = declareAttack(state, attackerInstanceId);
    if (!pending) return { state, events: ['การโจมตี LIFE ไม่ถูกต้อง'] };
    const confirmed = confirmAttackTarget(pending, { type: 'LIFE', playerId: targetPlayerId });
    if (!confirmed.ok) {
      return { state: closePendingBattle(pending), events: ['reason' in confirmed ? confirmed.reason : 'การโจมตี LIFE ไม่ถูกต้อง'] };
    }
    declared = confirmed.state;
  }
  if (!options?.skipReactionWindow) {
    const attackerCard = declared.players[attackerPlayerId]?.avatarZone
      .find(card => card.instanceId === attackerInstanceId);
    if (attackerCard) {
      const lifeWindow = openReactionWindow(
        declared,
        {
          type: 'LIFE_ATTACK',
          actorId: attackerPlayerId,
          sourceInstanceId: attackerCard.instanceId,
          sourceCardName: attackerCard.card.name,
          targetCardName: 'LIFE Card Zone'
        },
        {
          type: 'RESOLVE_LIFE_ATTACK',
          actorId: attackerPlayerId,
          sourceCard: attackerCard,
          targetPlayerId
        }
      );
      if (lifeWindow !== declared) {
        const attackerName = declared.players[attackerPlayerId]?.name ?? attackerPlayerId;
        const msg = `${attackerName} โจมตี LIFE Card Zone ด้วย "${attackerCard.card.name}" — เปิด Reaction Window`;
        return {
          state: appendEventLog(lifeWindow, [msg], 'ATTACK_LIFE', attackerPlayerId),
          events: [msg]
        };
      }
    }
  }
  const result = resolveDeclaredBattle(declared);
  if (!result.ok) return { state: closePendingBattle(declared), events: [result.reason ?? 'การโจมตี LIFE ไม่สำเร็จ'] };
  return { state: appendEventLog(result.state, result.events, 'ATTACK_LIFE', attackerPlayerId), events: result.events };
}

function resolveAiConstructAttack(
  state: GameState,
  attackerPlayerId: string,
  targetPlayerId: string,
  attackerInstanceId: string,
  targetConstructId: string
): CombatResolution {
  const context = state.battleContext;
  let declared: GameState;
  if (context && context.attackerInstanceId === attackerInstanceId && context.targetType === 'PENDING') {
    const confirmed = confirmAttackTarget(state, {
      type: 'CONSTRUCT',
      playerId: targetPlayerId,
      instanceId: targetConstructId
    });
    if (!confirmed.ok) {
      return {
        state: closePendingBattle(state),
        events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมาย Construct ไม่ถูกต้อง']
      };
    }
    declared = confirmed.state;
  } else if (
    context &&
    context.attackerInstanceId === attackerInstanceId &&
    context.targetType === 'CONSTRUCT' &&
    context.targetPlayerId === targetPlayerId &&
    context.targetInstanceId === targetConstructId
  ) {
    declared = state;
  } else {
    const pending = declareAttack(state, attackerInstanceId);
    if (!pending) return { state, events: ['การโจมตี Construct ไม่ถูกต้อง'] };
    const confirmed = confirmAttackTarget(pending, {
      type: 'CONSTRUCT',
      playerId: targetPlayerId,
      instanceId: targetConstructId
    });
    if (!confirmed.ok) {
      return {
        state: closePendingBattle(pending),
        events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมาย Construct ไม่ถูกต้อง']
      };
    }
    declared = confirmed.state;
  }
  const result = resolveDeclaredBattle(declared);
  if (!result.ok) return { state: closePendingBattle(declared), events: [result.reason ?? 'การโจมตี Construct ไม่สำเร็จ'] };
  return { state: appendEventLog(result.state, result.events, 'COMBAT', attackerPlayerId), events: result.events };
}

export interface AttackTargetChoice {
  targetPlayerId: string;
  targetType: 'AVATAR' | 'CONSTRUCT' | 'LIFE';
  /** undefined = direct LIFE attack */
  targetInstanceId?: string;
}

function scoreConstructThreat(construct: CardInstance, constructPower: number): number {
  const hasContinuous = (construct.continuousEffects?.length ?? 0) > 0 ||
    (construct.cardTextContinuousEffects?.length ?? 0) > 0 ||
    (construct.aiCompiledContinuousEffects?.length ?? 0) > 0 ||
    /ต่อเนื่อง/.test(construct.card.mainEffect ?? '');
  const hasActivated = (construct.registeredActivatedAbilities?.length ?? 0) > 0 ||
    /สั่งใช้|เทิร์นละครั้ง/.test(construct.card.mainEffect ?? '');
  const hasHighImpactText = /ทำลาย|POWER|Cost|โล่มนุษย์|ลูกฮึด|สามัคคี|สอดแนม|นรก|มิติมืด/.test(construct.card.mainEffect ?? '');
  const hasAutomaticShield = construct.preventionShields?.some(shield =>
    shield.kind === 'DESTRUCTION' && (shield.mode ?? 'AUTOMATIC') === 'AUTOMATIC' && shield.usesRemaining !== 0
  ) ?? false;
  const threatBonus =
    Math.min(8, construct.card.cost * 1.5 + constructPower * 0.5) +
    (hasContinuous ? 5 : 0) +
    (hasActivated ? 3 : 0) +
    (hasHighImpactText ? 3 : 0) -
    (hasAutomaticShield ? 10 : 0);
  return 18 + threatBonus;
}

function chooseBestCombatTarget(
  state: GameState,
  aiPlayerId: string,
  attacker: CardInstance,
  preferredTargetId?: string
): { choice: AttackTargetChoice; score: number } | null {
  const attackerPower = calculateNetPower(attacker);
  const canBypassShield = avatarHasKeyword(attacker, 'แทงหลัง', state.turnNumber) || avatarHasKeyword(attacker, 'เตะไข่', state.turnNumber);
  const directLifeAllowed = avatarHasKeyword(attacker, 'เตะไข่', state.turnNumber);

  if (preferredTargetId) {
    for (const opponentId of state.playerOrder) {
      if (opponentId === aiPlayerId) continue;
      const opponent = state.players[opponentId];
      if (!opponent) continue;
      if (preferredTargetId === opponentId || preferredTargetId === `${opponentId}:LIFE`) {
        if (!validateAttackTarget(state, attacker.instanceId, { type: 'LIFE', playerId: opponentId })) {
          return { choice: { targetPlayerId: opponentId, targetType: 'LIFE' }, score: 100 };
        }
      }
      const preferredAvatar = opponent.avatarZone.find(card => card.instanceId === preferredTargetId);
      if (preferredAvatar && !validateAttackTarget(state, attacker.instanceId, {
        type: 'AVATAR',
        playerId: opponentId,
        instanceId: preferredAvatar.instanceId
      })) {
        return {
          choice: { targetPlayerId: opponentId, targetType: 'AVATAR', targetInstanceId: preferredAvatar.instanceId },
          score: 25
        };
      }
      const preferredConstruct = opponent.constructZone.find(card => card.instanceId === preferredTargetId);
      if (
        preferredConstruct &&
        attackerPower > calculateNetPower(preferredConstruct) &&
        !validateAttackTarget(state, attacker.instanceId, {
          type: 'CONSTRUCT',
          playerId: opponentId,
          instanceId: preferredConstruct.instanceId
        })
      ) {
        return {
          choice: { targetPlayerId: opponentId, targetType: 'CONSTRUCT', targetInstanceId: preferredConstruct.instanceId },
          score: scoreConstructThreat(preferredConstruct, calculateNetPower(preferredConstruct))
        };
      }
    }
  }

  let best: { choice: AttackTargetChoice; score: number } | null = null;
  for (const opponentId of state.playerOrder) {
    if (opponentId === aiPlayerId) continue;
    const opponent = state.players[opponentId];
    if (!opponent) continue;
    const shieldAvatars = opponent.avatarZone.filter(avatar => avatarHasKeyword(avatar, 'โล่มนุษย์', state.turnNumber));
    const readyShieldAvatars = shieldAvatars.filter(avatar => !avatar.isRested);

    for (const defender of opponent.avatarZone) {
      if (validateAttackTarget(state, attacker.instanceId, {
        type: 'AVATAR',
        playerId: opponentId,
        instanceId: defender.instanceId
      })) continue;
      const mustHitShield = shieldAvatars.length > 0 && !avatarHasKeyword(defender, 'โล่มนุษย์', state.turnNumber) && !canBypassShield;
      if (mustHitShield) continue;
      const defenderPower = calculateNetPower(defender);
      let score: number;
      if (attackerPower > defenderPower) score = 20 + defenderPower;
      else if (attackerPower === defenderPower) score = 4; // even trade
      else continue;
      if (!best || score > best.score) {
        best = { choice: { targetPlayerId: opponentId, targetType: 'AVATAR', targetInstanceId: defender.instanceId }, score };
      }
    }

    // Rulebook v3.2 Construct attack ("ต่อยปูนขำๆ"): only attack Constructs when
    // attacker POWER strictly exceeds Construct POWER and no ready โล่มนุษย์ intercepts.
    if (readyShieldAvatars.length === 0) {
      for (const construct of opponent.constructZone) {
        if (validateAttackTarget(state, attacker.instanceId, {
          type: 'CONSTRUCT',
          playerId: opponentId,
          instanceId: construct.instanceId
        })) continue;
        const constructPower = calculateNetPower(construct);
        if (attackerPower <= constructPower) continue;
        const score = scoreConstructThreat(construct, constructPower);
        if (!best || score > best.score) {
          best = {
            choice: { targetPlayerId: opponentId, targetType: 'CONSTRUCT', targetInstanceId: construct.instanceId },
            score
          };
        }
      }
    }

    if (opponent.avatarZone.length === 0 || directLifeAllowed) {
      const isLethalLife = (opponent.isCritical || opponent.lifeDeck.every(c => c.isFaceUp)) && attackerPower > 0;
      const lifeScore = isLethalLife ? 100 : 12 + (opponent.avatarZone.length === 0 ? 8 : 0);
      if (!best || lifeScore > best.score) {
        best = { choice: { targetPlayerId: opponentId, targetType: 'LIFE' }, score: lifeScore };
      }
    }
  }
  return best;
}

/** Picks the best legal target for an attacker, honouring the โล่มนุษย์ shield rule and Construct combat rules. */
export function chooseCombatTarget(
  state: GameState,
  aiPlayerId: string,
  attacker: CardInstance,
  preferredTargetId?: string
): AttackTargetChoice | null {
  return chooseBestCombatTarget(state, aiPlayerId, attacker, preferredTargetId)?.choice ?? null;
}

/**
 * Fallback legal target selector used only when an attack has ALREADY been
 * declared (`declareAttack` committed) and a Reaction Window changed the board
 * so no favorable trade remains: chooses any legal target to finish the battle.
 */
function chooseFallbackAttackTarget(state: GameState, aiPlayerId: string, attacker: CardInstance): AttackTargetChoice | null {
  const canBypassShield = avatarHasKeyword(attacker, 'แทงหลัง', state.turnNumber) || avatarHasKeyword(attacker, 'เตะไข่', state.turnNumber);
  for (const opponentId of state.playerOrder) {
    if (opponentId === aiPlayerId) continue;
    const opponent = state.players[opponentId];
    if (!opponent) continue;
    if (!validateAttackTarget(state, attacker.instanceId, { type: 'LIFE', playerId: opponentId })) {
      return { targetPlayerId: opponentId, targetType: 'LIFE' };
    }
    const readyShield = !canBypassShield
      ? opponent.avatarZone.find(avatar => !avatar.isRested && avatarHasKeyword(avatar, 'โล่มนุษย์', state.turnNumber))
      : undefined;
    if (readyShield && !validateAttackTarget(state, attacker.instanceId, { type: 'AVATAR', playerId: opponentId, instanceId: readyShield.instanceId })) {
      return { targetPlayerId: opponentId, targetType: 'AVATAR', targetInstanceId: readyShield.instanceId };
    }
    // Prefer a face-up Construct fallback ("ต่อยปูนขำๆ" loses nothing) over suiciding into a stronger Avatar.
    const legalConstruct = opponent.constructZone.find(construct =>
      !validateAttackTarget(state, attacker.instanceId, {
        type: 'CONSTRUCT',
        playerId: opponentId,
        instanceId: construct.instanceId
      })
    );
    if (legalConstruct) {
      return { targetPlayerId: opponentId, targetType: 'CONSTRUCT', targetInstanceId: legalConstruct.instanceId };
    }
    const weakestLegal = [...opponent.avatarZone]
      .sort((a, b) => calculateNetPower(a) - calculateNetPower(b))
      .find(avatar => !validateAttackTarget(state, attacker.instanceId, {
        type: 'AVATAR',
        playerId: opponentId,
        instanceId: avatar.instanceId
      }));
    if (weakestLegal) {
      return { targetPlayerId: opponentId, targetType: 'AVATAR', targetInstanceId: weakestLegal.instanceId };
    }
  }
  return null;
}

/** Applies a deferred reaction action owned by the AI player. */
export function applyAiDeferredAction(state: GameState, action: DeferredReactionAction, aiPlayerId: string): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  if (!ai) return { kind: 'WAITING', state, logs: [], reason: 'AI player not found' };
  let nextState = state;
  const logs: string[] = [];

  switch (action.type) {
    case 'SUMMON_JUTI': {
      const parsed = parseCardAbility(action.sourceCard.card);
      if (!action.paidCost || !parsed.hasJuti) break;
      const targetId = parsed.needsTargetAvatar ? chooseAbilityTarget(nextState, aiPlayerId, parsed) : undefined;
      if (parsed.needsTargetAvatar && !targetId) break;
      const result = executeCardAbility(nextState, aiPlayerId, action.sourceCard, 'SUMMON_JUTI', targetId);
      nextState = appendEventLog(result.state, result.logs, 'ABILITY', aiPlayerId);
      logs.push(...result.logs);
      break;
    }
    case 'RESOLVE_ABILITY': {
      if (action.abilityTrigger === 'AI_ACTIVATE') {
        const peek = peekRuntimeCompileStatus(action.sourceCard.card);
        if (peek.ast) {
          const exec = executeAstClause(nextState, peek.ast, action.abilityIndex ?? 0, {
            actorId: aiPlayerId,
            sourceInstanceId: action.sourceCard.instanceId,
            sourceCardType: action.sourceCard.card.type,
            ...(action.costInstanceIds?.length ? { costInstanceIds: action.costInstanceIds } : {}),
            ...(action.targetInstanceIds?.length ? { selectedTargetIds: action.targetInstanceIds } : {}),
            ...(action.selectedModalOptionIndex !== undefined
              ? { selectedModalOptionIndex: action.selectedModalOptionIndex }
              : {})
          });
          if (exec.ok) {
            const msg = `AI สั่งใช้ความสามารถของ "${action.sourceCard.card.name}" สำเร็จตาม Rule Book 3.2`;
            nextState = appendEventLog(exec.state, [msg], 'ABILITY', aiPlayerId);
            logs.push(msg);
          } else {
            logs.push(exec.reason ?? `ไม่สามารถสั่งใช้ความสามารถของ "${action.sourceCard.card.name}" ได้`);
          }
        }
      } else if (action.abilityTrigger === 'CARD_TEXT_ACTIVATE') {
        const res = activateRegisteredCardTextAbility(nextState, action.sourceCard.instanceId, action.abilityIndex ?? 0, {
          actorId: aiPlayerId,
          ...(action.costInstanceIds?.length ? { costInstanceIds: action.costInstanceIds } : {}),
          ...(action.targetInstanceIds?.length ? { targetInstanceIds: action.targetInstanceIds } : {})
        });
        if (res.ok) {
          const cardLabel = action.sourceCard.nameOverride ?? action.sourceCard.card.name;
          const msg = `⚡ ${ai.name} สั่งใช้ความสามารถของ "${cardLabel}"`;
          nextState = appendEventLog(recomputeContinuousAuras(res.state), [msg], 'ABILITY', aiPlayerId);
          logs.push(msg);
        } else if (res.reason) {
          logs.push(res.reason);
        }
      } else {
        const result = executeCardAbility(nextState, aiPlayerId, action.sourceCard, action.abilityTrigger);
        nextState = appendEventLog(result.state, result.logs, 'ABILITY', aiPlayerId);
        logs.push(...result.logs);
      }
      break;
    }
    case 'RESOLVE_MAGIC': {
      const subtype = effectiveMagicSubtype(action.sourceCard.card);
      if (subtype === 'Land') {
        const currentActor = nextState.players[aiPlayerId];
        if (currentActor) {
          nextState = {
            ...nextState,
            players: {
              ...nextState.players,
              [aiPlayerId]: {
                ...currentActor,
                magicZone: currentActor.magicZone.filter(c => c.instanceId !== action.sourceCard.instanceId)
              }
            }
          };
        }
        if (nextState.landMagicZone) {
          const prevOwner = nextState.players[nextState.landMagicZone.ownerId];
          if (prevOwner) {
            nextState = {
              ...nextState,
              players: {
                ...nextState.players,
                [prevOwner.id]: { ...prevOwner, hell: [...prevOwner.hell, nextState.landMagicZone] }
              }
            };
          }
        }
        const landInstance: CardInstance = { ...action.sourceCard, controllerId: aiPlayerId, isFaceUp: true };
        nextState = { ...nextState, landMagicZone: landInstance };
        nextState = recomputeContinuousAuras(nextState);
        const result = executeCardAbility(nextState, aiPlayerId, landInstance, 'LAND_MAGIC');
        nextState = appendEventLog(result.state, [
          `${ai.name} ร่าย Land Magic "${action.sourceCard.card.name}" ลงใน Land Magic Zone`,
          ...result.logs
        ], 'MAGIC_LAND', aiPlayerId);
        logs.push(...result.logs);
        break;
      }
      if (subtype === 'Modification') {
        const currentActor = nextState.players[aiPlayerId];
        const target = currentActor?.avatarZone.find(avatar => avatar.instanceId === action.targetAvatarId);
        if (!currentActor || !target || !checkModificationEquip(action.sourceCard.card, target.card, target).legal) {
          nextState = sendResolvedMagicToHell(nextState, aiPlayerId, action.sourceCard);
          logs.push(`${action.sourceCard.card.name}: ไม่มี Avatar เป้าหมายที่สวมใส่ได้ — การ์ดลงนรก`);
          break;
        }
        const attachedMod: CardInstance = { ...action.sourceCard, controllerId: aiPlayerId, isFaceUp: true };
        nextState = {
          ...nextState,
          players: {
            ...nextState.players,
            [aiPlayerId]: {
              ...currentActor,
              magicZone: currentActor.magicZone.filter(c => c.instanceId !== action.sourceCard.instanceId),
              avatarZone: currentActor.avatarZone.map(avatar =>
                avatar.instanceId === target.instanceId
                  ? { ...avatar, attachedInstances: [...(avatar.attachedInstances || []), attachedMod] }
                  : avatar)
            }
          }
        };
        nextState = recomputeContinuousAuras(nextState);
        const equipLog = `${ai.name} สวมใส่ "${action.sourceCard.card.name}" ให้กับ "${target.card.name}"`;
        nextState = appendEventLog(nextState, [equipLog], 'EQUIP', aiPlayerId);
        const modPlayedEvent: GameEvent = {
          type: 'MAGIC_PLAYED',
          instanceId: attachedMod.instanceId,
          playerId: aiPlayerId,
          subtype: 'Modification',
          cardName: attachedMod.card.name,
          eventId: `${nextState.id}:${nextState.gameEvents?.length ?? 0}:ai-mod-equip:${attachedMod.instanceId}`
        };
        nextState = appendGameEvents(nextState, [modPlayedEvent]);
        nextState = dispatchTriggersForEvent(nextState, modPlayedEvent);
        logs.push(equipLog);
        break;
      }
      const parsed = parseCardAbility(action.sourceCard.card);
      const targetId = action.targetAvatarId ??
        (parsed.needsTargetAvatar ? chooseAbilityTarget(nextState, aiPlayerId, parsed) : undefined);
      if (parsed.needsTargetAvatar && !targetId) {
        // No legal target: the Magic still leaves the field for Hell.
        nextState = sendResolvedMagicToHell(nextState, aiPlayerId, action.sourceCard);
        logs.push(`${action.sourceCard.card.name}: ไม่มีเป้าหมายที่ถูกต้อง — การ์ดลงนรก`);
        break;
      }
      const result = executeCardAbility(nextState, aiPlayerId, action.sourceCard, 'MAGIC_CAST', targetId);
      nextState = appendEventLog(
        result.state,
        [`✨ ${ai.name} ร่าย Magic "${action.sourceCard.card.name}"`, ...result.logs],
        'MAGIC',
        aiPlayerId
      );
      if (
        !nextState.pendingModalChoice &&
        !nextState.pendingHellChoice &&
        !nextState.pendingDeckChoice &&
        !nextState.pendingDeckSearchVerification
      ) {
        nextState = finalizeResolvedMagic(nextState, aiPlayerId, action.sourceCard);
      }
      logs.push(...result.logs);
      break;
    }
    case 'RESOLVE_COMBAT': {
      const combat = resolveAiCombat(
        nextState,
        action.actorId,
        action.targetPlayerId,
        action.sourceCard.instanceId,
        action.targetAvatarId,
        action.checkedAvatarIds ?? []
      );
      nextState = combat.state;
      logs.push(...combat.events);
      break;
    }
    case 'RESOLVE_LIFE_ATTACK': {
      if (!nextState.battleContext || nextState.battleContext.targetType !== 'LIFE') {
        break;
      }
      const combat = resolveAiLifeAttack(
        nextState,
        action.actorId,
        action.targetPlayerId,
        action.sourceCard.instanceId,
        { skipReactionWindow: true }
      );
      nextState = combat.state;
      logs.push(...combat.events);
      break;
    }
    case 'START_ATTACK': {
      const attacker = nextState.players[action.actorId]?.avatarZone
        .find(card => card.instanceId === action.sourceCard.instanceId);
      if (!attacker) {
        // The attacker left the field during its own ATTACK_DECLARED window (e.g. a
        // React Magic destroyed it): close battleContext and expire Layer 4 modifiers
        // identically to Playmat's finishDeferredReactionAction.
        if (nextState.battleContext) {
          const closed = resolveDeclaredBattle(nextState);
          if (closed.ok) {
            nextState = appendEventLog(closed.state, closed.events, 'COMBAT', aiPlayerId);
            logs.push(...closed.events);
          } else {
            nextState = closePendingBattle(nextState);
          }
        }
        break;
      }
      // ON_ATTACK fires strictly AFTER declareAttack took the Layer 3 Snapshot.
      const parsed = parseCardAbility(attacker.card);
      if (parsed.hasOnAttack) {
        const result = executeCardAbility(nextState, aiPlayerId, attacker, 'ON_ATTACK');
        nextState = appendEventLog(result.state, result.logs, 'ABILITY', aiPlayerId);
        logs.push(...result.logs);
      }
      const freshAttacker = nextState.players[aiPlayerId]?.avatarZone
        .find(card => card.instanceId === action.sourceCard.instanceId);
      if (!freshAttacker) {
        if (nextState.battleContext) {
          const closed = resolveDeclaredBattle(nextState);
          if (closed.ok) {
            nextState = appendEventLog(closed.state, closed.events, 'COMBAT', aiPlayerId);
            logs.push(...closed.events);
          } else {
            nextState = closePendingBattle(nextState);
          }
        }
        break;
      }
      const target = chooseCombatTarget(nextState, aiPlayerId, freshAttacker, action.preferredTargetId) ??
        (nextState.battleContext ? chooseFallbackAttackTarget(nextState, aiPlayerId, freshAttacker) : null);
      if (!target) {
        nextState = closePendingBattle(nextState);
        logs.push(`${ai.name} ไม่พบเป้าหมายที่โจมตีได้ — งดโจมตี`);
        break;
      }
      const combat = target.targetType === 'CONSTRUCT' && target.targetInstanceId
        ? resolveAiConstructAttack(nextState, aiPlayerId, target.targetPlayerId, freshAttacker.instanceId, target.targetInstanceId)
        : target.targetType === 'AVATAR' && target.targetInstanceId
          ? resolveAiCombat(nextState, aiPlayerId, target.targetPlayerId, freshAttacker.instanceId, target.targetInstanceId)
          : resolveAiLifeAttack(nextState, aiPlayerId, target.targetPlayerId, freshAttacker.instanceId);
      nextState = combat.state;
      logs.push(...combat.events);
      break;
    }
    case 'ADVANCE_PHASE': {
      const actorName = nextState.players[action.actorId]?.name ?? 'ผู้เล่น';
      if (action.nextPhase === 'BATTLE' || action.nextPhase === 'END') {
        const phaseLogs = [`${actorName} เข้าสู่ ${action.nextPhase === 'BATTLE' ? 'Battle' : 'End'} Phase`];
        nextState = appendEventLog(
          transitionGamePhase(nextState, action.actorId, action.nextPhase),
          phaseLogs,
          'PHASE_CHANGE',
          action.actorId
        );
        logs.push(...phaseLogs);
      } else if (action.nextPhase === 'DRAW') {
        const activePlayer = nextState.players[action.actorId];
        if (nextState.currentPhase === 'END' && (activePlayer?.hand.length ?? 0) > 7) {
          const discardState = beginEndPhaseDiscard(nextState, action.actorId);
          if (!discardState.ok) {
            return { kind: 'WAITING', state: nextState, logs, reason: discardState.reason };
          }
          nextState = discardState.state;
          logs.push(`${actorName} ต้องทิ้งการ์ดเกินลิมิตก่อนจบเทิร์น`);
          break;
        }
        nextState = finishEndPhaseTurn(nextState);
        const nextPlayerId = nextState.playerOrder[nextState.currentTurnPlayerIndex];
        const nextPlayerName = nextState.players[nextPlayerId]?.name ?? nextPlayerId;
        const turnLogs = [`จบเทิร์นของ ${actorName} — เริ่มเทิร์นของ ${nextPlayerName}`];
        nextState = appendEventLog(nextState, turnLogs, 'TURN_CHANGE', action.actorId);
        logs.push(...turnLogs);
        const deckOut = detectDeckOut(nextState);
        return { kind: 'DONE', state: deckOut.state, logs, winnerId: deckOut.winnerId };
      }
      break;
    }
    case 'AI_TURN_CONTINUATION': {
      logs.push(...action.logs);
      break;
    }
  }
  const deckOut = detectDeckOut(nextState);
  nextState = deckOut.state;
  const combat = detectCombatLoss(nextState, logs);
  nextState = combat.state;
  const stillAiTurn = nextState.playerOrder[nextState.currentTurnPlayerIndex] === aiPlayerId;
  return {
    kind: deckOut.winnerId || combat.winnerId || !stillAiTurn ? 'DONE' : 'APPLIED',
    state: nextState,
    logs,
    winnerId: deckOut.winnerId ?? combat.winnerId
  };
}

// ---------------------------------------------------------------------------
// Main Phase: legal hand actions with legitimate Cost/GEM payment (Phase A)
// ---------------------------------------------------------------------------

interface ScoredHandAction {
  card: CardInstance;
  kind: HandActionKind;
  score: number;
}

export function chooseMainPhaseAction(state: GameState, aiPlayerId: string): ScoredHandAction | null {
  const ai = state.players[aiPlayerId];
  if (!ai) return null;
  let best: ScoredHandAction | null = null;
  for (const card of ai.hand) {
    // AI never wastes cards on unmodeled no-op effects: only fully verified cards.
    if (classifyCard(card.card).status !== 'VERIFIED_WORKING') continue;
    for (const action of deriveLegalHandActions(state, aiPlayerId, card)) {
      const parsed = parseCardAbility(card.card);
      let score = 0;
      if (action.kind === 'SUMMON') {
        score = 10 + card.card.power / 10 + (parsed.hasJuti ? 2 : 0) - card.card.cost * 0.5;
      } else if (action.kind === 'CAST') {
        const subtype = effectiveMagicSubtype(card.card);
        if (subtype === 'Land') {
          if (state.landMagicZone && state.landMagicZone.ownerId === aiPlayerId) continue;
          score = 3;
        } else if (subtype === 'Modification') {
          const hasTarget = ai.avatarZone.some(avatar => checkModificationEquip(card.card, avatar.card).legal);
          if (!hasTarget) continue;
          score = 6 + Math.max(0, parsed.powerMod);
        } else {
          if (!card.card.mainEffect.trim()) continue; // vanilla Magic would be a wasted no-op
          score = 8 + parsed.drawCount * 3 + (parsed.destroysAllOpponentAvatars ? 12 : 0) +
            (parsed.destroysTarget ? 8 : 0) + (parsed.recoversFromHell > 0 ? 4 : 0) +
            (parsed.powerMod > 0 ? 2 : 0);
        }
      } else if (action.kind === 'SET') {
        score = 5;
      } else if (action.kind === 'ACTIVATE_HAND') {
        score = 12 + card.card.power / 10;
      } else {
        continue; // CAST_REACT belongs to the reaction policy, not the Main Phase
      }
      if (!best || score > best.score) best = { card, kind: action.kind, score };
    }
  }
  return best && best.score > 0 ? best : null;
}

interface HandActionResult {
  state: GameState;
  logs: string[];
}

/** Applies one legal hand action with an exact, rule-compliant GEM payment. */
export function applyHandAction(
  state: GameState,
  aiPlayerId: string,
  handCard: CardInstance,
  kind: HandActionKind,
  /** Optional LLM-brain overrides; both are re-validated by the engine gates. */
  overrides: { gemPaymentIds?: string[]; targetAvatarId?: string } = {}
): HandActionResult | null {
  const ai = state.players[aiPlayerId];
  if (!ai) return null;
  // The engine gate is re-checked here so the AI can never dispatch an illegal action.
  if (!deriveLegalHandActions(state, aiPlayerId, handCard).some(action => action.kind === kind)) return null;

  const requiredCost = getEffectiveCost(state, aiPlayerId, handCard);
  const requiresGemPayment = (handCard.card.type === 'Avatar' || handCard.card.type === 'Construct') && requiredCost > 0;
  let discardIds: string[] = [];
  if (requiresGemPayment) {
    const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, aiPlayerId, ai.hand);
    let payment: string[] | null = null;
    if (overrides.gemPaymentIds) {
      // LLM-proposed payment: the engine is still the final authority. An
      // invalid subset aborts the whole LLM move so the caller falls back.
      const proposed = overrides.gemPaymentIds.filter(id =>
        id !== handCard.instanceId && ai.hand.some(card => card.instanceId === id));
      const validation = validateGemPayment(ai.hand, handCard, proposed, requiredCost, { colorlessGemInstanceIds });
      if (validation.valid) payment = proposed;
    }
    if (!payment) {
      if (overrides.gemPaymentIds) return null; // invalid LLM GEM subset → discard the move
      payment = selectGemPayment(ai.hand, handCard, requiredCost, colorlessGemInstanceIds);
      if (!payment) return null;
      const validation = validateGemPayment(ai.hand, handCard, payment, requiredCost, { colorlessGemInstanceIds });
      if (!validation.valid) return null;
    }
    discardIds = payment;
  }
  const paidCost = requiredCost === 0 || discardIds.length > 0;
  const discardedCards = ai.hand.filter(card => discardIds.includes(card.instanceId));
  const remainingHand = ai.hand.filter(card =>
    card.instanceId !== handCard.instanceId && !discardIds.includes(card.instanceId));
  const paymentNote = discardedCards.length > 0
    ? ` (จ่าย Cost ${requiredCost} ด้วย GEM ${discardedCards.map(card => `"${card.card.name}"`).join(' + ')})`
    : '';
  const aiName = ai.name;

  if (handCard.card.type === 'Avatar' && kind === 'ACTIVATE_HAND') {
    const abilities = deriveLegalActivatedAbilities(state, aiPlayerId, handCard, 'hand').filter(a => a.canActivate && a.executionTier !== 'AI_AST');
    const ability = abilities[0];
    if (!ability) return null;
    const sacrificeIds = ability.costSpec?.kind === 'optional_servant_sacrifice'
      ? ability.costSpec.candidateIds.slice(0, ability.costSpec.maxCount)
      : [];
    const costInstanceIds = ability.costSpec?.kind === 'send_magic_zone_to_hell'
      ? ability.costSpec.candidateIds
          .map(id => ai.magicZone.find(c => c.instanceId === id))
          .filter((c): c is CardInstance => !!c)
          .sort((a, b) => Number(a.card.name === 'ต้นมะม่วง') - Number(b.card.name === 'ต้นมะม่วง') || a.card.power - b.card.power)
          .slice(0, ability.costSpec.minCount)
          .map(c => c.instanceId)
      : [];
    if (ability.costSpec?.kind === 'send_magic_zone_to_hell' && costInstanceIds.length < ability.costSpec.minCount) {
      return null;
    }
    const activated = activateRegisteredCardTextAbility(state, handCard.instanceId, ability.abilityIndex, {
      actorId: aiPlayerId,
      ...(costInstanceIds.length > 0 ? { costInstanceIds } : {}),
      targetInstanceIds: sacrificeIds
    });
    if (!activated.ok) return null;
    let nextState = recomputeContinuousAuras(activated.state);
    const logs = [`${aiName} สั่งใช้ความสามารถจากมือของ "${handCard.card.name}"${sacrificeIds.length ? ` (ส่งข้ารับใช้ ${sacrificeIds.length} ใบลงนรก)` : ''}`];
    const summoned = nextState.players[aiPlayerId]?.avatarZone.find(c => c.instanceId === handCard.instanceId);
    if (summoned && parseCardAbility(summoned.card).hasJuti) {
      const galPower = calculateNetPower(summoned);
      const validJutiTarget = nextState.playerOrder
        .filter(id => id !== aiPlayerId)
        .flatMap(id => nextState.players[id]?.avatarZone ?? [])
        .filter(av => calculateNetPower(av) < galPower)
        .sort((a, b) => calculateNetPower(b) - calculateNetPower(a))[0];
      if (validJutiTarget) {
        const jutiRes = executeCardAbility(nextState, aiPlayerId, summoned, 'SUMMON_JUTI', validJutiTarget.instanceId);
        nextState = appendEventLog(jutiRes.state, jutiRes.logs, 'ABILITY', aiPlayerId);
        logs.push(...jutiRes.logs);
      }
    }
    const logged = appendEventLog(nextState, logs, 'ABILITY', aiPlayerId);
    return { state: openAvatarSummonedWindowForNewAvatars(state, logged), logs };
  }

  if (handCard.card.type === 'Avatar' && kind === 'SUMMON') {
    const summoned: CardInstance = { ...handCard, isFaceUp: true, isRested: false };
    let nextState: GameState = {
      ...state,
      players: {
        ...state.players,
        [aiPlayerId]: {
          ...ai,
          hand: remainingHand,
          hell: [...ai.hell, ...discardedCards],
          avatarZone: [...ai.avatarZone, summoned],
          summonedAvatarNamesThisTurn: [...(ai.summonedAvatarNamesThisTurn ?? []), handCard.card.name]
        }
      }
    };
    const costHookResult = applySummonCostHooks(nextState, aiPlayerId, discardedCards, summoned);
    nextState = recomputeContinuousAuras(costHookResult.state);
    const logs = [
      `${aiName} อัญเชิญ Avatar "${handCard.card.name}" (PWR ${handCard.card.power})${paymentNote}`,
      ...costHookResult.logs
    ];
    const parsed = parseCardAbility(handCard.card);
    const hasSummonTrigger = (paidCost && parsed.hasJuti) || hasOnSummonAutoAbility(summoned.card);
    const summonWindow = openReactionWindow(
      nextState,
      {
        type: 'AVATAR_SUMMONED',
        actorId: aiPlayerId,
        targetInstanceId: summoned.instanceId,
        targetCardName: summoned.card.name,
        sourceCardName: summoned.card.name
      },
      hasSummonTrigger
        ? { type: 'SUMMON_JUTI', actorId: aiPlayerId, sourceCard: summoned, paidCost }
        : undefined
    );
    if (summonWindow !== nextState) {
      return { state: summonWindow, logs };
    }
    if (hasSummonTrigger && nextState.pendingDeckChoice) {
      const existingCont = nextState.pendingChoiceContinuation;
      nextState = {
        ...nextState,
        pendingChoiceContinuation: existingCont?.kind === 'POST_SUMMON_COST_FOLLOWUP'
          ? {
              ...existingCont,
              deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost }
            }
          : {
              kind: 'POST_SUMMON_COST_FOLLOWUP',
              actorId: aiPlayerId,
              playerId: aiPlayerId,
              deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost }
            }
      };
    } else if (hasSummonTrigger && !nextState.pendingDeckChoice) {
      const targetId = parsed.needsTargetAvatar ? chooseAbilityTarget(nextState, aiPlayerId, parsed) : undefined;
      const result = executeCardAbility(nextState, aiPlayerId, summoned, 'SUMMON_JUTI', targetId);
      nextState = appendEventLog(result.state, result.logs, 'ABILITY', aiPlayerId);
      logs.push(...result.logs);
    }
    return { state: nextState, logs };
  }

  if (handCard.card.type === 'Construct' && kind === 'SET') {
    const movement = moveCardBetweenZones(state, {
      instanceId: handCard.instanceId,
      actorId: aiPlayerId,
      destination: 'constructZone',
      destinationPlayerId: aiPlayerId
    });
    if (!movement.ok) return null;
    const movedPlayer = movement.state.players[aiPlayerId];
    let nextState: GameState = {
      ...movement.state,
      players: {
        ...movement.state.players,
        [aiPlayerId]: { ...movedPlayer, hand: remainingHand, hell: [...ai.hell, ...discardedCards] }
      }
    };
    nextState = recomputeContinuousAuras(nextState);
    return {
      state: nextState,
      logs: [`${aiName} วาง Construct "${handCard.card.name}" ลงใน Construct Zone${paymentNote}`]
    };
  }

  if (handCard.card.type === 'Magic' && kind === 'CAST') {
    const subtype: MagicSubtype = effectiveMagicSubtype(handCard.card);
    const restriction = validateMagicPlay(state, aiPlayerId, subtype, false, handCard);
    if (restriction) return null;
    const parsed = parseCardAbility(handCard.card);
    const magicUsage = recordMagicTypeUsage(ai, subtype, handCard);
    const updatedAi = {
      ...ai,
      hand: remainingHand,
      hell: [...ai.hell, ...discardedCards],
      ...magicUsage
    };
    let nextState: GameState = { ...state, players: { ...state.players, [aiPlayerId]: updatedAi } };

    if (subtype === 'Land') {
      const stagedMagic: CardInstance = { ...handCard, isFaceUp: true };
      const stagedPlayer = { ...updatedAi, magicZone: [...updatedAi.magicZone, stagedMagic] };
      const stagedState: GameState = { ...nextState, players: { ...nextState.players, [aiPlayerId]: stagedPlayer } };
      const magicWindow = openReactionWindow(
        stagedState,
        {
          type: 'MAGIC_PLAYED',
          actorId: aiPlayerId,
          sourceCardName: handCard.card.name,
          sourceInstanceId: handCard.instanceId
        },
        { type: 'RESOLVE_MAGIC', actorId: aiPlayerId, sourceCard: stagedMagic }
      );
      if (magicWindow !== stagedState) {
        return { state: magicWindow, logs: [`${aiName} ร่าย Land Magic "${handCard.card.name}" — เปิด Reaction Window ก่อนออกผล`] };
      }
      if (nextState.landMagicZone) {
        const prevOwner = nextState.players[nextState.landMagicZone.ownerId];
        if (prevOwner) {
          nextState = {
            ...nextState,
            players: {
              ...nextState.players,
              [prevOwner.id]: { ...prevOwner, hell: [...prevOwner.hell, nextState.landMagicZone] }
            }
          };
        }
      }
      const landInstance: CardInstance = { ...handCard, isFaceUp: true };
      nextState = { ...nextState, landMagicZone: landInstance };
      nextState = recomputeContinuousAuras(nextState);
      const result = executeCardAbility(nextState, aiPlayerId, landInstance, 'LAND_MAGIC');
      nextState = appendEventLog(nextState, [
        `${aiName} ร่าย Land Magic "${handCard.card.name}" ลงใน Land Magic Zone`,
        ...result.logs
      ], 'MAGIC_LAND', aiPlayerId);
      return { state: nextState, logs: [`ร่าย Land Magic "${handCard.card.name}"`, ...result.logs] };
    }

    if (subtype === 'Modification') {
      const equipable = [...updatedAi.avatarZone]
        .filter(avatar => checkModificationEquip(handCard.card, avatar.card).legal);
      const target = overrides.targetAvatarId
        ? equipable.find(avatar => avatar.instanceId === overrides.targetAvatarId)
        : equipable.sort((a, b) => calculateNetPower(b) - calculateNetPower(a))[0];
      if (!target) return null;
      const stagedMagic: CardInstance = { ...handCard, isFaceUp: true };
      const stagedPlayer = { ...updatedAi, magicZone: [...updatedAi.magicZone, stagedMagic] };
      const stagedState: GameState = { ...nextState, players: { ...nextState.players, [aiPlayerId]: stagedPlayer } };
      const magicWindow = openReactionWindow(
        stagedState,
        {
          type: 'MAGIC_PLAYED',
          actorId: aiPlayerId,
          targetInstanceId: target.instanceId,
          targetCardName: target.card.name,
          sourceCardName: handCard.card.name,
          sourceInstanceId: handCard.instanceId
        },
        { type: 'RESOLVE_MAGIC', actorId: aiPlayerId, sourceCard: stagedMagic, targetAvatarId: target.instanceId }
      );
      if (magicWindow !== stagedState) {
        return { state: magicWindow, logs: [`${aiName} ร่าย Modification Magic "${handCard.card.name}" — เปิด Reaction Window ก่อนสวมใส่`] };
      }
      const updatedAvatars = updatedAi.avatarZone.map(avatar =>
        avatar.instanceId === target.instanceId
          ? { ...avatar, attachedInstances: [...(avatar.attachedInstances || []), handCard] }
          : avatar);
      nextState = {
        ...nextState,
        players: { ...nextState.players, [aiPlayerId]: { ...updatedAi, avatarZone: updatedAvatars } }
      };
      nextState = recomputeContinuousAuras(nextState);
      const logs = [`${aiName} สวมใส่ "${handCard.card.name}" ให้กับ "${target.card.name}"`];
      nextState = appendEventLog(nextState, logs, 'EQUIP', aiPlayerId);
      const modPlayedEvent: GameEvent = {
        type: 'MAGIC_PLAYED',
        instanceId: handCard.instanceId,
        playerId: aiPlayerId,
        subtype: 'Modification',
        cardName: handCard.card.name,
        eventId: `${nextState.id}:${nextState.gameEvents?.length ?? 0}:ai-mod-equip:${handCard.instanceId}`
      };
      nextState = appendGameEvents(nextState, [modPlayedEvent]);
      nextState = dispatchTriggersForEvent(nextState, modPlayedEvent);
      return { state: nextState, logs };
    }

    // Normal Magic (React timing is handled by the reaction policy instead).
    // An LLM-proposed target is honored only when it is a real face-up Avatar;
    // otherwise the heuristic target choice applies.
    const overrideTargetId = overrides.targetAvatarId && isFaceUpAvatarOnField(state, overrides.targetAvatarId)
      ? overrides.targetAvatarId
      : undefined;
    const targetId = parsed.needsTargetAvatar
      ? (overrideTargetId ?? chooseAbilityTarget(state, aiPlayerId, parsed))
      : undefined;
    if (parsed.needsTargetAvatar && !targetId) return null;
    updatedAi.magicZone = [...updatedAi.magicZone, { ...handCard, isFaceUp: true }];
    nextState = { ...state, players: { ...state.players, [aiPlayerId]: updatedAi } };
    const magicWindow = openReactionWindow(
      nextState,
      {
        type: 'MAGIC_PLAYED',
        actorId: aiPlayerId,
        ...(targetId ? {
          targetInstanceId: targetId,
          targetCardName: state.playerOrder
            .map(id => state.players[id])
            .flatMap(player => player?.avatarZone ?? [])
            .find(avatar => avatar.instanceId === targetId)?.card.name
        } : {}),
        sourceCardName: handCard.card.name,
        sourceInstanceId: handCard.instanceId
      },
      { type: 'RESOLVE_MAGIC', actorId: aiPlayerId, sourceCard: handCard, targetAvatarId: targetId }
    );
    if (magicWindow !== nextState) {
      return { state: magicWindow, logs: [`${aiName} ร่าย "${handCard.card.name}" — เปิด Reaction Window ก่อนออกผล`] };
    }
    const result = executeCardAbility(nextState, aiPlayerId, handCard, 'MAGIC_CAST', targetId);
    nextState = appendEventLog(
      result.state,
      [`✨ ${aiName} ร่าย Magic "${handCard.card.name}"`, ...result.logs],
      'MAGIC',
      aiPlayerId
    );
    if (
      !nextState.pendingModalChoice &&
      !nextState.pendingHellChoice &&
      !nextState.pendingDeckChoice &&
      !nextState.pendingDeckSearchVerification
    ) {
      nextState = finalizeResolvedMagic(nextState, aiPlayerId, handCard);
    }
    return { state: openAvatarSummonedWindowForNewAvatars(state, nextState), logs: [`ร่าย Magic "${handCard.card.name}"`, ...result.logs] };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Turn-phase steps
// ---------------------------------------------------------------------------

function runAiDrawStep(state: GameState, aiPlayerId: string): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  if (!ai) return { kind: 'WAITING', state, logs: [], reason: 'AI player not found' };
  const nextState = recomputeContinuousAuras(executeDrawPhase(state));
  const logs = [`${ai.name} จั่วการ์ดและเข้าสู่ Main Phase`];
  const deckOut = detectDeckOut(nextState);
  if (deckOut.winnerId) {
    return {
      kind: 'DONE',
      state: appendEventLog(deckOut.state, [...logs, `${ai.name} หมดเด็ค — จบเกม`], 'AI_TURN', aiPlayerId),
      logs,
      winnerId: deckOut.winnerId
    };
  }
  const aiEliminated = deckOut.eliminatedIds.includes(aiPlayerId);
  return {
    kind: aiEliminated ? 'DONE' : 'APPLIED',
    state: appendEventLog(
      deckOut.state,
      aiEliminated ? [...logs, `${ai.name} การ์ดในเด็คหมดและถูกกำจัดออกจากเกม`] : logs,
      'AI_TURN',
      aiPlayerId
    ),
    logs
  };
}

export function advanceFromPhase(state: GameState, aiPlayerId: string, phase: 'MAIN' | 'BATTLE'): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  if (!ai) return { kind: 'WAITING', state, logs: [], reason: 'AI player not found' };
  const nextPhase = phase === 'MAIN' ? nextPhaseAfterMain(state, aiPlayerId) : 'END';
  const reactionState = openReactionWindow(
    state,
    { type: 'BEFORE_PHASE_CHANGE', actorId: aiPlayerId, nextPhase },
    { type: 'ADVANCE_PHASE', actorId: aiPlayerId, nextPhase }
  );
  if (reactionState !== state) {
    return {
      kind: 'APPLIED',
      state: reactionState,
      logs: [`${ai.name} กำลังจะ${nextPhase === 'BATTLE' ? 'เข้าสู่ Battle Phase' : 'จบเทิร์น'} — เปิด Reaction Window`]
    };
  }
  return applyAiDeferredAction(state, { type: 'ADVANCE_PHASE', actorId: aiPlayerId, nextPhase }, aiPlayerId);
}

function detectTransitionDeckOut(
  before: GameState,
  after: GameState
): { state: GameState; eliminatedIds: string[]; winnerId?: string } {
  const newlyEmptied = after.playerOrder.some(id => {
    const beforeCount = before.players[id]?.deck.filter(c => c.card.type !== 'Life').length ?? 0;
    const afterCount = after.players[id]?.deck.filter(c => c.card.type !== 'Life').length ?? 0;
    return beforeCount > 0 && afterCount === 0;
  });
  return newlyEmptied ? detectDeckOut(after) : { state: after, eliminatedIds: [] };
}

function tryAiFieldActivatedAbility(state: GameState, aiPlayerId: string): AiStepOutcome | null {
  const ai = state.players[aiPlayerId];
  if (!ai) return null;
  const sources: Array<{ card: CardInstance; zone: ActivatedAbilitySourceZone }> = [
    ...ai.constructZone.map(card => ({ card, zone: 'constructZone' as const })),
    ...ai.avatarZone.map(card => ({ card, zone: 'avatarZone' as const })),
    ...ai.magicZone.map(card => ({ card, zone: 'magicZone' as const })),
    ...ai.hell.map(card => ({ card, zone: 'hell' as const })),
    ...(state.landMagicZone ? [{ card: state.landMagicZone, zone: 'landMagicZone' as const }] : [])
  ];
    for (const { card, zone } of sources) {
    const abilities: LegalActivatedAbility[] = deriveLegalActivatedAbilities(state, aiPlayerId, card, zone)
      .filter(ability => ability.canActivate && ability.executionTier !== 'AI_AST');
    for (const ability of abilities) {
      if (zone === 'landMagicZone' && /Modification\s+Magic\s*1\s*ใบ\s+จาก\s*(?:ใน\s*)?Deck/.test(ability.sourceText)) {
        const hasModInDeck = ai.deck.some(c => c.card.type === 'Magic' && c.card.subtype === 'Modification');
        if (!hasModInDeck) continue;
      }
      if (zone === 'hell' && /เนรเทศ\s+การ์ดใบนี้ในนรก/.test(ability.sourceText)) {
        const hasHeroModInHell = ai.hell.some(
          c => c.card.type === 'Magic' && c.card.subtype === 'Modification' && (c.card.name.includes('อาวุธหุ่นนักรบผู้กล้า') || c.card.name.includes('อาวุธนักรบผู้กล้า'))
        );
        if (!hasHeroModInHell) continue;
      }
      let costInstanceIds: string[] = [];
      let targetInstanceIds: string[] = [];
      if (ability.targetSpec?.kind === 'hand_blue_avatar') {
        const bestBlue = ability.targetSpec.candidateIds
          .map(id => ai.hand.find(c => c.instanceId === id))
          .filter((c): c is CardInstance => !!c)
          .sort((a, b) => b.card.power - a.card.power)[0];
        if (!bestBlue) continue;
        const discounted = getEffectiveCost(state, aiPlayerId, bestBlue, { magicZoneDiscount: 2 });
        const colorlessGemInstanceIds = getColorlessGemInstanceIds(state, aiPlayerId, ai.hand);
        const payment = discounted > 0
          ? selectGemPayment(ai.hand, bestBlue, discounted, colorlessGemInstanceIds)
          : [];
        if (payment === null) continue;
        targetInstanceIds = [bestBlue.instanceId];
        costInstanceIds = payment;
      } else {
        if (ability.costSpec) {
          if (ability.costSpec.kind === 'discard_from_hand') {
            if (ai.hand.length <= ability.costSpec.minCount) continue; // keep at least 1 card unless free
            const sortedDiscard = ability.costSpec.candidateIds
              .map(id => ai.hand.find(c => c.instanceId === id))
              .filter((c): c is CardInstance => !!c)
              .sort((a, b) => a.card.power - b.card.power);
            costInstanceIds = sortedDiscard.slice(0, ability.costSpec.minCount).map(c => c.instanceId);
          } else if (ability.costSpec.kind === 'sacrifice_avatar') {
            const weakest = ability.costSpec.candidateIds
              .map(id => ai.avatarZone.find(c => c.instanceId === id))
              .filter((c): c is CardInstance => !!c)
              .sort((a, b) => calculateNetPower(a) - calculateNetPower(b));
            costInstanceIds = weakest.slice(0, ability.costSpec.minCount).map(c => c.instanceId);
          } else if (ability.costSpec.kind === 'send_magic_zone_to_hell') {
            const sortedMz = ability.costSpec.candidateIds
              .map(id => ai.magicZone.find(c => c.instanceId === id))
              .filter((c): c is CardInstance => !!c)
              .sort((a, b) => Number(a.card.name === 'ต้นมะม่วง') - Number(b.card.name === 'ต้นมะม่วง') || a.card.power - b.card.power);
            costInstanceIds = sortedMz.slice(0, ability.costSpec.minCount).map(c => c.instanceId);
          } else if (ability.costSpec.kind === 'banish_from_hell') {
            const hellPool = ability.costSpec.candidateIds
              .map(id => ai.hell.find(c => c.instanceId === id))
              .filter((c): c is CardInstance => !!c)
              .sort((a, b) => (a.card.power ?? 0) - (b.card.power ?? 0));
            if (ability.costSpec.distinctNames) {
              const seen = new Set<string>();
              const distinctIds: string[] = [];
              for (const item of hellPool) {
                const norm = normalizeCardNameText(item.nameOverride ?? item.card.name);
                if (seen.has(norm)) continue;
                seen.add(norm);
                distinctIds.push(item.instanceId);
                if (distinctIds.length >= ability.costSpec.minCount) break;
              }
              costInstanceIds = distinctIds;
            } else {
              costInstanceIds = hellPool.slice(0, ability.costSpec.minCount).map(c => c.instanceId);
            }
          }
          if (costInstanceIds.length < ability.costSpec.minCount) continue;
        }
        if (ability.targetSpec && ability.targetSpec.minCount > 0) {
          if (ability.targetSpec.kind === 'magic_zone_mango') {
            const sortedTargets = ability.targetSpec.candidateIds
              .map(id => ai.magicZone.find(c => c.instanceId === id))
              .filter((c): c is CardInstance => !!c)
              .sort((a, b) => b.card.power - a.card.power || b.card.cost - a.card.cost);
            targetInstanceIds = sortedTargets.slice(0, ability.targetSpec.minCount).map(c => c.instanceId);
          } else {
            targetInstanceIds = ability.targetSpec.candidateIds.slice(0, ability.targetSpec.minCount);
          }
          if (targetInstanceIds.length < ability.targetSpec.minCount) continue;
        }
      }
      const prevAvatarIds = new Set(ai.avatarZone.map(av => av.instanceId));
      const activated = activateRegisteredCardTextAbility(state, card.instanceId, ability.abilityIndex, {
        actorId: aiPlayerId,
        costInstanceIds,
        targetInstanceIds
      });
      if (!activated.ok) continue;
      let recomputed = recomputeContinuousAuras(activated.state);
      const newlySummoned = (recomputed.players[aiPlayerId]?.avatarZone ?? []).find(av => !prevAvatarIds.has(av.instanceId));
      const hadPaidCostEvent = (recomputed.gameEvents ?? []).slice(state.gameEvents?.length ?? 0).some(
        ({ event }) => event.type === 'AVATAR_SUMMONED' && event.instanceId === newlySummoned?.instanceId && event.paidCost === true
      );
      if (newlySummoned && hadPaidCostEvent && parseCardAbility(newlySummoned.card).hasJuti && !recomputed.pendingDeckChoice && !recomputed.pendingHellChoice && !recomputed.pendingModalChoice) {
        const jutiRes = executeCardAbility(recomputed, aiPlayerId, newlySummoned, 'SUMMON_JUTI');
        recomputed = recomputeContinuousAuras(jutiRes.state);
      }
      const logs = [`${ai.name} สั่งใช้ความสามารถของ "${card.card.name}" (${ability.label})`];
      const deckOut = detectTransitionDeckOut(state, appendEventLog(recomputed, logs, 'ABILITY', aiPlayerId));
      const aiEliminated = deckOut.eliminatedIds.includes(aiPlayerId);
      const finalState = deckOut.winnerId || aiEliminated
        ? deckOut.state
        : openAvatarSummonedWindowForNewAvatars(state, deckOut.state);
      return {
        kind: deckOut.winnerId || aiEliminated ? 'DONE' : 'APPLIED',
        state: finalState,
        logs,
        winnerId: deckOut.winnerId
      };
    }
  }
  return null;
}

function runAiMainStep(state: GameState, aiPlayerId: string): AiStepOutcome {
  const choice = chooseMainPhaseAction(state, aiPlayerId);
  if (choice) {
    const result = applyHandAction(state, aiPlayerId, choice.card, choice.kind);
    if (result) {
      const deckOut = detectTransitionDeckOut(state, result.state);
      const aiEliminated = deckOut.eliminatedIds.includes(aiPlayerId);
      const winnerId = deckOut.state.winnerId ?? deckOut.winnerId;
      return {
        kind: winnerId || aiEliminated ? 'DONE' : 'APPLIED',
        state: deckOut.state,
        logs: result.logs,
        winnerId
      };
    }
  }
  const activated = tryAiFieldActivatedAbility(state, aiPlayerId);
  if (activated) return activated;
  const aiPlayer = state.players[aiPlayerId];
  if (aiPlayer) {
    for (const avatar of aiPlayer.avatarZone) {
      const partnerIds = getLegalDuoPartnerIds(state, aiPlayerId, avatar.instanceId);
      if (partnerIds.length > 0) {
        const partnerId = partnerIds[0];
        const paired = declareDuo(state, avatar.instanceId, partnerId);
        if (paired) {
          const partnerCard = aiPlayer.avatarZone.find(c => c.instanceId === partnerId);
          const logs = [`${aiPlayer.name} ประกาศ คู่หู: "${avatar.card.name}" กับ "${partnerCard?.card.name ?? partnerId}"`];
          return {
            kind: paired.winnerId ? 'DONE' : 'APPLIED',
            state: appendEventLog(paired, logs, 'DUO', aiPlayerId),
            logs,
            ...(paired.winnerId ? { winnerId: paired.winnerId } : {})
          };
        }
      }
    }
  }
  return advanceFromPhase(state, aiPlayerId, 'MAIN');
}

function runAiBattleStep(state: GameState, aiPlayerId: string): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  if (!ai) return { kind: 'WAITING', state, logs: [], reason: 'AI player not found' };
  if (state.battleContext && !state.reactionWindow) {
    if (state.battleContext.targetType === 'PENDING') {
      const pendingAttacker = ai.avatarZone.find(card => card.instanceId === state.battleContext?.attackerInstanceId);
      if (pendingAttacker) {
        return applyAiDeferredAction(
          state,
          { type: 'START_ATTACK', actorId: aiPlayerId, sourceCard: pendingAttacker },
          aiPlayerId
        );
      }
    }
    // A declared battle was interrupted before resolution; finish or clean it up.
    const result = resolveDeclaredBattle(state);
    if (result.ok) {
      const logged = appendEventLog(result.state, result.events, 'COMBAT', aiPlayerId);
      const combat = detectCombatLoss(logged, result.events);
      return {
        kind: combat.winnerId ? 'DONE' : 'APPLIED',
        state: combat.state,
        logs: result.events,
        winnerId: combat.winnerId
      };
    }
    return {
      kind: 'APPLIED',
      state: closePendingBattle(state),
      logs: [result.reason ?? 'จบการโจมตีที่ค้างอยู่']
    };
  }
  let best: { attacker: CardInstance; score: number } | null = null;
  for (const avatar of ai.avatarZone) {
    if (!deriveLegalAvatarActions(state, aiPlayerId, avatar).some(action => action.kind === 'DECLARE_ATTACK')) continue;
    const candidate = chooseBestCombatTarget(state, aiPlayerId, avatar);
    if (!candidate) continue;
    if (!best || candidate.score > best.score) best = { attacker: avatar, score: candidate.score };
  }
  if (!best) return advanceFromPhase(state, aiPlayerId, 'BATTLE');
  return applyAiAttackDeclaration(state, aiPlayerId, best.attacker.instanceId);
}

/**
 * Declares an attack with one specific Avatar through the unified two-step
 * pipeline (`declareAttack` -> `ATTACK_DECLARED` Reaction Window -> `START_ATTACK`
 * -> `ON_ATTACK` -> `confirmAttackTarget` -> `resolveDeclaredBattle`).
 * Used by both the heuristic battle step and the LLM brain (Phase 2).
 */
export function applyAiAttackDeclaration(
  state: GameState,
  aiPlayerId: string,
  attackerInstanceId: string,
  preferredTargetId?: string
): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  const attacker = ai?.avatarZone.find(card => card.instanceId === attackerInstanceId);
  if (!ai || !attacker) {
    return { kind: 'WAITING', state, logs: [], reason: 'Attacker not found' };
  }
  if (!deriveLegalAvatarActions(state, aiPlayerId, attacker).some(action => action.kind === 'DECLARE_ATTACK')) {
    return { kind: 'WAITING', state, logs: [], reason: 'Attack declaration is not legal' };
  }
  // Step 1: Rest attacker, take Layer 3 Snapshot BEFORE ON_ATTACK, and set targetType: 'PENDING'.
  const declared = declareAttack(state, attacker.instanceId);
  if (!declared) {
    return { kind: 'WAITING', state, logs: [], reason: 'Attack declaration failed' };
  }
  const declaredAttacker = declared.players[aiPlayerId]?.avatarZone
    .find(card => card.instanceId === attacker.instanceId) ?? attacker;

  // Step 2: Open ATTACK_DECLARED Reaction Window with START_ATTACK deferred until resolution.
  const attackWindow = openReactionWindow(
    declared,
    {
      type: 'ATTACK_DECLARED',
      actorId: aiPlayerId,
      targetInstanceId: declaredAttacker.instanceId,
      targetCardName: declaredAttacker.card.name,
      sourceCardName: declaredAttacker.card.name
    },
    {
      type: 'START_ATTACK',
      actorId: aiPlayerId,
      sourceCard: declaredAttacker,
      ...(preferredTargetId ? { preferredTargetId } : {})
    }
  );
  if (attackWindow !== declared) {
    return {
      kind: 'APPLIED',
      state: attackWindow,
      logs: [`${ai.name} ประกาศโจมตีด้วย "${declaredAttacker.card.name}" — เปิด Reaction Window`]
    };
  }
  return applyAiDeferredAction(
    declared,
    {
      type: 'START_ATTACK',
      actorId: aiPlayerId,
      sourceCard: declaredAttacker,
      ...(preferredTargetId ? { preferredTargetId } : {})
    },
    aiPlayerId
  );
}

function runAiEndStep(state: GameState, aiPlayerId: string): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  if (!ai) return { kind: 'WAITING', state, logs: [], reason: 'AI player not found' };
  if (ai.hand.length > 7) {
    const discardState = beginEndPhaseDiscard(state, aiPlayerId);
    if (!discardState.ok) {
      return { kind: 'WAITING', state, logs: [], reason: discardState.reason };
    }
    return {
      kind: 'APPLIED',
      state: discardState.state,
      logs: [`${ai.name} ต้องทิ้งการ์ด ${ai.hand.length - 7} ใบก่อนจบเทิร์น`]
    };
  }
  // END → DRAW passes the turn directly (the human path opens no window here).
  return applyAiDeferredAction(state, { type: 'ADVANCE_PHASE', actorId: aiPlayerId, nextPhase: 'DRAW' }, aiPlayerId);
}

// ---------------------------------------------------------------------------
// Step machine entry points
// ---------------------------------------------------------------------------

/**
 * Rule Book 3.2 p.19 opening-hand Mulligan for the AI. The AI keeps any hand
 * that already holds a playable body (Avatar or Construct) and otherwise
 * replaces its whole opening hand, so AI matches never stall on the gate.
 */
function resolveMulliganForAi(state: GameState, aiPlayerId: string): AiStepOutcome {
  const ai = state.players[aiPlayerId];
  if (!ai) return { kind: 'WAITING', state, logs: [], reason: 'AI player not found' };
  const hasPlayableBody = ai.hand.some(card => card.card.type === 'Avatar' || card.card.type === 'Construct');
  const selectedIds = hasPlayableBody ? [] : ai.hand.map(card => card.instanceId);
  const result = applyMulligan(state, aiPlayerId, selectedIds);
  if (!result.ok) {
    return { kind: 'WAITING', state, logs: [], reason: result.reason ?? 'AI Mulligan failed' };
  }
  const logs = [selectedIds.length > 0
    ? `${ai.name} เปลี่ยนการ์ดตั้งต้น ${selectedIds.length} ใบ (Mulligan)`
    : `${ai.name} ไม่เปลี่ยนการ์ดตั้งต้น (Mulligan)`];
  return { kind: 'APPLIED', state: result.state, logs };
}

/** True when the AI owns the next decision in the current state. */
export function shouldAiAct(state: GameState, aiPlayerId: string): boolean {
  if (state.winnerId) return false;
  // Eliminated Ad-Mua seats must never be scheduled.
  if (!state.playerOrder.includes(aiPlayerId)) return false;
  // Every pending decision gate is exclusive: never fall through to the turn
  // player while another seat owns the current gate, or multi-AI matches stall.
  if (state.pendingMulliganPlayerId) {
    return state.pendingMulliganPlayerId === aiPlayerId;
  }
  if (state.pendingEndPhaseDiscardPlayerId) {
    return state.pendingEndPhaseDiscardPlayerId === aiPlayerId;
  }
  if (state.pendingDeckChoice) {
    return state.pendingDeckChoice.authorizedViewerId === aiPlayerId;
  }
  if (state.pendingHellChoice) {
    return state.pendingHellChoice.authorizedViewerId === aiPlayerId;
  }
  if (state.pendingModalChoice) {
    return state.pendingModalChoice.authorizedViewerId === aiPlayerId;
  }
  if (state.pendingTopDeckGuess) {
    return state.pendingTopDeckGuess.casterPlayerId === aiPlayerId;
  }
  if (state.pendingManualOverride) {
    // Multi-approver Ad-Mua: a seat that already responded must not block the scheduler.
    const pending = state.pendingManualOverride;
    if (pending.actorId === aiPlayerId) return false;
    if (pending.requiredApproverIds && !pending.requiredApproverIds.includes(aiPlayerId)) return false;
    return !pending.approvals.includes(aiPlayerId) && !pending.rejections.includes(aiPlayerId);
  }
  if (state.pendingDeckSearchVerification) {
    return state.pendingDeckSearchVerification.verifierPlayerIds.includes(aiPlayerId);
  }
  if (state.pendingExitPrevention && !state.pendingExitPrevention.usedActivatedPrevention) {
    return state.pendingExitPrevention.preventionPlayerId === aiPlayerId;
  }
  if (state.pendingDestructionReplacement) {
    return state.pendingDestructionReplacement.decisionPlayerId === aiPlayerId;
  }
  if (state.reactionWindow) {
    return state.reactionWindow.priorityPlayerId === aiPlayerId && !state.reactionWindow.pendingReaction;
  }
  return state.playerOrder[state.currentTurnPlayerIndex] === aiPlayerId;
}

/**
 * Applies exactly one AI decision to the given state and returns the next state.
 * Deterministic and side-effect free: the React layer schedules the delays.
 */
export function runAiTurnStep(state: GameState, aiPlayerId: string): AiStepOutcome {
  if (state.winnerId) {
    return { kind: 'DONE', state, logs: [], reason: state.winReason ?? 'Game already ended', winnerId: state.winnerId };
  }
  const ai = state.players[aiPlayerId];
  if (!ai) return { kind: 'WAITING', state, logs: [], reason: 'AI player not found' };

  // Rule Book 3.2 p.19: the opening-hand Mulligan resolves before any phase step.
  if (state.pendingMulliganPlayerId === aiPlayerId) {
    return resolveMulliganForAi(state, aiPlayerId);
  }
  if (state.pendingMulliganPlayerId && state.pendingMulliganPlayerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Opening Mulligan is pending for the opponent' };
  }

  if (state.pendingEndPhaseDiscardPlayerId === aiPlayerId) {
    return resolveEndPhaseDiscardForAi(state, aiPlayerId);
  }
  if (state.pendingDeckChoice?.authorizedViewerId === aiPlayerId) {
    return resolveDeckChoiceForAi(state, aiPlayerId);
  }
  if (state.pendingHellChoice?.authorizedViewerId === aiPlayerId) {
    return resolveHellChoiceForAi(state, aiPlayerId);
  }
  if (state.pendingModalChoice?.authorizedViewerId === aiPlayerId) {
    return resolveModalChoiceForAi(state, aiPlayerId);
  }
  if (state.pendingTopDeckGuess?.casterPlayerId === aiPlayerId) {
    return resolveTopDeckGuessForAi(state, aiPlayerId);
  }
  if (state.pendingTopDeckGuess && state.pendingTopDeckGuess.casterPlayerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Top-deck guess is pending for the opponent' };
  }
  if (state.pendingManualOverride && state.pendingManualOverride.actorId !== aiPlayerId) {
    return resolveManualOverrideForAi(state, aiPlayerId);
  }
  if (state.pendingDeckSearchVerification) {
    if (state.pendingDeckSearchVerification.verifierPlayerIds.includes(aiPlayerId)) {
      return resolveSearchVerificationForAi(state, aiPlayerId);
    }
    return { kind: 'WAITING', state, logs: [], reason: 'Deck Search verification is pending' };
  }
  if (state.pendingExitPrevention && state.pendingExitPrevention.preventionPlayerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Exit-prevention choice is pending for the opponent' };
  }
  if (state.pendingExitPrevention?.preventionPlayerId === aiPlayerId &&
    !state.pendingExitPrevention.usedActivatedPrevention) {
    const pending = state.pendingExitPrevention;
    const result = declineExitPrevention(state, aiPlayerId, pending.expectedRevision);
    if (!result.ok) {
      return { kind: 'WAITING', state, logs: [], reason: result.reason };
    }
    const logs = [`${ai.name} ไม่ใช้การ์ดป้องกันการออกจากสนาม`];
    return { kind: 'APPLIED', state: appendEventLog(result.state, logs, 'REACTION', aiPlayerId), logs };
  }
  if (state.pendingDestructionReplacement && state.pendingDestructionReplacement.decisionPlayerId !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Destruction replacement choice is pending for the opponent' };
  }
  if (state.pendingDestructionReplacement?.decisionPlayerId === aiPlayerId) {
    const pending = state.pendingDestructionReplacement;
    const targetAvatar = ai.avatarZone.find(a => a.instanceId === pending.targetCardId);
    const targetPower = targetAvatar ? calculateNetPower(targetAvatar) : 0;
    const context: CardValueContext = { state, aiPlayerId };
    const bestCandidate = [...pending.candidates].sort((a, b) => {
      const rank = (cand: typeof a) =>
        cand.action === 'HALVE_BASE_POWER_REPLACEMENT' ? 0 : cand.sourceZone === 'hell' ? 0 : cand.sourceZone === 'attached' || cand.sourceZone === 'hand' ? 1 : 2;
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      if (a.sourceZone === 'hand' && b.sourceZone === 'hand') {
        const aHand = ai.hand.find(c => c.instanceId === a.substituteInstanceId);
        const bHand = ai.hand.find(c => c.instanceId === b.substituteInstanceId);
        return (aHand ? endPhaseDiscardKeepScore(aHand, context) : Infinity) -
          (bHand ? endPhaseDiscardKeepScore(bHand, context) : Infinity);
      }
      const aCard = a.sourceZone === 'avatarZone' ? ai.avatarZone.find(c => c.instanceId === a.substituteInstanceId) : undefined;
      const bCard = b.sourceZone === 'avatarZone' ? ai.avatarZone.find(c => c.instanceId === b.substituteInstanceId) : undefined;
      return (aCard ? calculateNetPower(aCard) : 0) - (bCard ? calculateNetPower(bCard) : 0);
    })[0];
    const subAvatar = bestCandidate?.sourceZone === 'avatarZone'
      ? ai.avatarZone.find(c => c.instanceId === bestCandidate.substituteInstanceId)
      : undefined;
    const useSubstitute =
      !!bestCandidate &&
      (bestCandidate.action === 'HALVE_BASE_POWER_REPLACEMENT' ||
        bestCandidate.sourceZone !== 'avatarZone' ||
        (subAvatar ? calculateNetPower(subAvatar) : 0) <= targetPower);
    const result = resolveDestructionReplacement(
      state,
      aiPlayerId,
      useSubstitute
        ? {
            choice: 'SUBSTITUTE',
            substituteInstanceId: bestCandidate.substituteInstanceId,
            ...(bestCandidate.action === 'EQUIP_FROM_HELL_REPLACEMENT' ? { wakeTarget: true } : {})
          }
        : { choice: 'DECLINE' },
      pending.expectedRevision
    );
    if (!result.ok) {
      return { kind: 'WAITING', state, logs: [], reason: result.reason };
    }
    const logs = [useSubstitute ? `${ai.name} เลือก ${bestCandidate.label}` : `${ai.name} ไม่ใช้สิทธิ์ตายแทน`];
    return { kind: 'APPLIED', state: appendEventLog(result.state, logs, 'REACTION', aiPlayerId), logs };
  }
  if (state.reactionWindow) {
    if (state.reactionWindow.priorityPlayerId !== aiPlayerId) {
      return { kind: 'WAITING', state, logs: [], reason: 'Reaction priority belongs to the opponent' };
    }
    return runAiReactionStep(state, aiPlayerId);
  }
  if (state.playerOrder[state.currentTurnPlayerIndex] !== aiPlayerId) {
    return { kind: 'WAITING', state, logs: [], reason: 'Not the AI turn' };
  }

  switch (state.currentPhase) {
    case 'DRAW':
      return runAiDrawStep(state, aiPlayerId);
    case 'MAIN':
      return runAiMainStep(state, aiPlayerId);
    case 'BATTLE':
      return runAiBattleStep(state, aiPlayerId);
    case 'END':
      return runAiEndStep(state, aiPlayerId);
  }
}
