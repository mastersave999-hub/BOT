import type { GameState } from '../types';
import {
  advanceFromPhase,
  applyAiAttackDeclaration,
  applyAiDeferredAction,
  applyHandAction,
  runAiTurnStep,
  type AiStepOutcome
} from './aiDriver';
import type { HandActionKind } from '../legalActions';
import { buildAiContext, type AiActionOption, type AiContext } from './aiContextBuilder';
import { getEligibleReactionCards, passReactionPriority, queueReactionCard } from '../reactionEngine';
import { resolveDeckChoice } from '../deckOperations';
import { resolveHellChoice } from '../hellChoice';

/**
 * Phase 2 of the Hybrid AI Opponent plan: the Gemini "brain" bridge.
 *
 * `runAiTurnStepWithBrain` keeps the pure heuristic driver from PR #42 as the
 * authoritative executor and adds an optional LLM planning layer:
 *  - Fast path: trivial/forced decisions never leave the machine (0 API calls).
 *  - Strategic decisions (MAIN sequencing, BATTLE targets, REACTION windows,
 *    multi-option Deck/Hell choices) are routed through `/api/ai/decide`.
 *  - Every LLM decision is re-validated by the same engine gates the human UI
 *    uses; an illegal actionId or invalid GEM subset is discarded and the
 *    deterministic heuristic move is executed instead.
 *  - A session quota guard caps LLM calls at <= 5 per AI turn and enters a 30s
 *    cooldown after a rate limit or timeout, falling back to the heuristic
 *    driver for the remainder.
 */

export interface AiLlmDecision {
  reasoning: string;
  actionId: string;
  gemPaymentIds?: string[];
  targetIds?: string[];
  choiceIds?: string[];
}

const MAX_LLM_CALLS_PER_TURN = 5;
const COOLDOWN_MS = 30_000;
const CLIENT_TIMEOUT_MS = 8000;
const DECIDE_ENDPOINT = '/api/ai/decide';

// Session quota state (module scope: one local match per browser tab).
let quotaTurnKey = '';
let quotaCallsUsed = 0;
let cooldownUntil = 0;

/** Clears the quota counter and cooldown; used by tests and new matches. */
export function resetAiBrainQuota(): void {
  quotaTurnKey = '';
  quotaCallsUsed = 0;
  cooldownUntil = 0;
}

function enterCooldown(): void {
  cooldownUntil = Date.now() + COOLDOWN_MS;
}

/**
 * True when the next AI decision is trivial/forced and must stay local:
 * mandatory DRAW phase, an empty Reaction window, a single-option forced
 * choice, or the deterministic End Phase excess discard.
 */
export function isAiFastPath(state: GameState, aiPlayerId: string): boolean {
  if (state.pendingEndPhaseDiscardPlayerId === aiPlayerId) return true;
  if (state.pendingDeckChoice?.authorizedViewerId === aiPlayerId) {
    return state.pendingDeckChoice.candidateInstanceIds.length <= 1;
  }
  if (state.pendingHellChoice?.authorizedViewerId === aiPlayerId) {
    return state.pendingHellChoice.candidateInstanceIds.length <= 1;
  }
  const window = state.reactionWindow;
  if (window && window.priorityPlayerId === aiPlayerId && !window.pendingReaction) {
    return getEligibleReactionCards(state, aiPlayerId).length === 0;
  }
  if (state.playerOrder[state.currentTurnPlayerIndex] === aiPlayerId) {
    if (state.currentPhase === 'DRAW') return true;
    // Single-option forced choice (e.g. only PASS is legal).
    return buildAiContext(state, aiPlayerId).legalActions.length <= 1;
  }
  return true;
}

interface LlmRequestResult {
  decision: AiLlmDecision;
  context: AiContext;
}

async function requestLlmDecision(state: GameState, aiPlayerId: string): Promise<LlmRequestResult | null> {
  const turnKey = `${state.turnNumber}:${aiPlayerId}`;
  if (turnKey !== quotaTurnKey) {
    quotaTurnKey = turnKey;
    quotaCallsUsed = 0;
  }
  if (quotaCallsUsed >= MAX_LLM_CALLS_PER_TURN) return null;
  if (Date.now() < cooldownUntil) return null;
  quotaCallsUsed += 1;

  const context = buildAiContext(state, aiPlayerId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
  try {
    const response = await fetch(DECIDE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(context),
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!response.ok) {
      enterCooldown();
      return null;
    }
    const data = (await response.json()) as
      | { fallback: true; reason: string }
      | { fallback: false; decision: Partial<AiLlmDecision> };
    if (data?.fallback === true) {
      // Rate limit and timeout trigger the 30s cooldown; other fallbacks are
      // one-off and the heuristic simply takes this single decision.
      if (data.reason === 'RATE_LIMITED' || data.reason === 'TIMEOUT') enterCooldown();
      return null;
    }
    const decision = data?.decision;
    if (!decision || typeof decision.actionId !== 'string' || typeof decision.reasoning !== 'string') return null;
    const stringArray = (value: unknown): string[] | undefined =>
      Array.isArray(value) && value.every(item => typeof item === 'string') ? (value as string[]) : undefined;
    return {
      decision: {
        reasoning: decision.reasoning,
        actionId: decision.actionId,
        gemPaymentIds: stringArray(decision.gemPaymentIds),
        targetIds: stringArray(decision.targetIds),
        choiceIds: stringArray(decision.choiceIds)
      },
      context
    };
  } catch {
    // Client-side timeout or network failure: cool down and let heuristics play.
    clearTimeout(timer);
    enterCooldown();
    return null;
  }
}

function appendPlanLog(state: GameState, aiPlayerId: string, reasoning: string): { state: GameState; log: string } {
  const log = `[AI] คิดแผน: ${reasoning.slice(0, 240)}`;
  return {
    state: {
      ...state,
      eventLog: [
        ...state.eventLog,
        { timestamp: Date.now(), type: 'AI_PLAN', description: log, actorId: aiPlayerId }
      ]
    },
    log
  };
}

/** Applies an LLM decision through the authoritative engine gates. */
function applyLlmDecision(
  state: GameState,
  aiPlayerId: string,
  decision: AiLlmDecision,
  context: AiContext
): AiStepOutcome | null {
  const option: AiActionOption | undefined = context.legalActions.find(action => action.actionId === decision.actionId);
  if (!option) return null; // hallucinated actionId → heuristic fallback
  const aiName = state.players[aiPlayerId]?.name ?? aiPlayerId;
  const targetId = decision.targetIds?.[0];

  const withPlan = (outcome: AiStepOutcome): AiStepOutcome => {
    const plan = appendPlanLog(outcome.state, aiPlayerId, decision.reasoning);
    return { ...outcome, state: plan.state, logs: [plan.log, ...outcome.logs] };
  };

  switch (option.kind) {
    case 'SUMMON':
    case 'CAST':
    case 'SET':
    case 'ACTIVATE_HAND': {
      const card = state.players[aiPlayerId]?.hand.find(item => item.instanceId === option.cardInstanceId);
      if (!card) return null;
      const result = applyHandAction(state, aiPlayerId, card, option.kind as HandActionKind, {
        gemPaymentIds: decision.gemPaymentIds,
        targetAvatarId: targetId
      });
      if (!result) return null; // illegal move or invalid GEM subset → fallback
      return withPlan({ kind: 'APPLIED', state: result.state, logs: result.logs });
    }
    case 'DECLARE_ATTACK': {
      if (!option.cardInstanceId) return null;
      const outcome = applyAiAttackDeclaration(state, aiPlayerId, option.cardInstanceId, targetId);
      if (outcome.kind === 'WAITING') return null;
      return withPlan(outcome);
    }
    case 'CAST_REACT': {
      if (!option.cardInstanceId) return null;
      const queued = queueReactionCard(state, aiPlayerId, option.cardInstanceId, targetId);
      if (!queued.ok) return null;
      const logs = [`${aiName} ตอบโต้ด้วย "${option.cardName ?? option.cardInstanceId}"`];
      return withPlan({ kind: 'APPLIED', state: queued.state, logs });
    }
    case 'PASS': {
      if (decision.actionId === 'PASS:reaction') {
        const passed = passReactionPriority(state, aiPlayerId);
        if (!passed.ok) return null;
        const logs = passed.logs ?? [`${aiName} ผ่านสิทธิ์ตอบโต้`];
        const nextState = {
          ...passed.state,
          eventLog: [...passed.state.eventLog, { timestamp: Date.now(), type: 'REACTION', description: logs[0], actorId: aiPlayerId }]
        };
        const pendingAction = passed.pendingAction;
        if (pendingAction && pendingAction.actorId === aiPlayerId) {
          const applied = applyAiDeferredAction(nextState, pendingAction, aiPlayerId);
          return withPlan({
            kind: applied.kind === 'DONE' ? 'DONE' : 'APPLIED',
            state: applied.state,
            logs: [...logs, ...applied.logs],
            winnerId: applied.winnerId
          });
        }
        return withPlan({ kind: 'APPLIED', state: nextState, logs, pendingAction });
      }
      const phase = decision.actionId.split(':')[1];
      if (phase !== 'MAIN' && phase !== 'BATTLE') return null;
      const outcome = advanceFromPhase(state, aiPlayerId, phase);
      if (outcome.kind === 'WAITING') return null;
      return withPlan(outcome);
    }
    case 'DECK_CHOICE': {
      const pending = state.pendingDeckChoice;
      if (!pending || pending.authorizedViewerId !== aiPlayerId) return null;
      const choiceIds = decision.choiceIds ?? [];
      if (choiceIds.length < pending.minSelect || choiceIds.length > pending.maxSelect) return null;
      if (!choiceIds.every(id => pending.candidateInstanceIds.includes(id))) return null;
      const result = resolveDeckChoice(state, aiPlayerId, choiceIds, pending.expectedRevision, {
        commandId: pending.commandId ?? `ai-deck-choice:${pending.expectedRevision}:${aiPlayerId}`
      });
      if (!result.ok) return null;
      const logs = [`${aiName} เลือกการ์ดจาก ${pending.kind === 'SCOUT' ? 'Scout' : 'Deck Search'} (ส่วนที่เหลือถูกสับตามกติกา)`];
      return withPlan({ kind: 'APPLIED', state: result.state, logs, winnerId: result.winnerId });
    }
    case 'HELL_CHOICE': {
      const pending = state.pendingHellChoice;
      if (!pending || pending.authorizedViewerId !== aiPlayerId) return null;
      const choiceIds = decision.choiceIds ?? [];
      if (choiceIds.length < pending.minSelect || choiceIds.length > pending.maxSelect) return null;
      if (!choiceIds.every(id => pending.candidateInstanceIds.includes(id))) return null;
      const result = resolveHellChoice(state, aiPlayerId, choiceIds, pending.expectedRevision,
        pending.commandId ?? `ai-hell-choice:${pending.expectedRevision}:${aiPlayerId}`);
      if (!result.ok) return null;
      const logs = [`${aiName} เลือกการ์ดจาก Hell`];
      return withPlan({ kind: 'APPLIED', state: result.state, logs });
    }
    case 'DISCARD':
      // End Phase discard is deterministic and always takes the fast path.
      return null;
  }
}

/**
 * Applies exactly one AI decision, consulting the Gemini brain for strategic
 * decisions and the deterministic heuristic driver everywhere else. The engine
 * remains the final authority over every move the LLM proposes.
 */
export async function runAiTurnStepWithBrain(state: GameState, aiPlayerId: string): Promise<AiStepOutcome> {
  if (isAiFastPath(state, aiPlayerId)) return runAiTurnStep(state, aiPlayerId);
  const request = await requestLlmDecision(state, aiPlayerId);
  if (request) {
    const applied = applyLlmDecision(state, aiPlayerId, request.decision, request.context);
    if (applied) return applied;
  }
  return runAiTurnStep(state, aiPlayerId);
}
