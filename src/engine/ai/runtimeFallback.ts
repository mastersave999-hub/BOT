import type { Card, CardInstance, GameState, InteractiveTriggerPromptKind } from '../types';
import type { GameEvent } from '../gameEvents';
import type { TriggerAbility, TriggerSourceZone } from '../triggerEngine';
import { classifyCard } from '../hybridMode';
import { recomputeContinuousEffects } from '../continuousEffects';
import {
  EffectCache,
  InMemoryLruEffectCacheStore,
  createReadOnlyJsonArtifactStore,
  currentCacheVersionContext,
  type EffectCacheStatus,
  type EffectCacheStore
} from './effectCache';
import {
  normalizeCardText,
  validateCompiledAst,
  type AiEffectAst,
  type AiEffectClause,
  type CompiledEffectAst
} from './effectAst';
import {
  analyzeAstClauseRequirements,
  compileAstClauseToEffectPlan,
  executeAstClause,
  executeAstOneShot,
  isActivatedAstClause,
  registerAstContinuousEffects,
  type AstAdapterContext,
  type AstClauseRequirements
} from './astEngineAdapter';
import { isTransientCompileFailureReason } from './effectCompilerCore';
import type { ExecutionMode } from './executionMode';
import { getVerifiedStaticAst, toRawAiEffectAst } from './verifiedStaticAsts';

/**
 * Phase 9.5 — live runtime hybrid fallback pipeline.
 *
 * Connects the Phase 9.1-9.4 AI interpreter, deterministic adapters, and
 * versioned cache into the live card-play flow WITHOUT ever replacing the
 * deterministic engine:
 *
 * 1. `VERIFIED_WORKING` cards never enter this module — they execute directly
 *    through the deterministic engine with zero AI calls or latency.
 * 2. Phase 13.1 statically verified cards (`AUTO_VERIFIED` via `getVerifiedStaticAst`)
 *    resolve synchronously at 0ms with zero cache/network/API calls.
 * 3. Unverified cards check the versioned hybrid effect cache (in-memory LRU
 *    plus an optional precompiled JSON artifact loaded read-only).
 * 4. On a cache miss the pipeline calls `/api/ai/resolve-card` with a bounded
 *    5s timeout, then RE-VALIDATES the wire payload against the local Zod
 *    schema and grounding rules — a network response is never trusted.
 * 5. One-shot clauses execute through `executeAstOneShot()` (which runs inside
 *    the `gameTransaction` rollback) and continuous clauses register through
 *    `registerAstContinuousEffects()` + `recomputeContinuousEffects()`.
 * 6. Fail-closed guarantee: on any compile error, timeout, 429, invalid AST,
 *    execution-mode block, or preflight rejection the ORIGINAL state object is
 *    returned untouched — zero Cost paid, zero partial mutations — with a
 *    concise Thai reason so the caller opens the Universal Manual Resolver.
 *
 * The execution-mode registry gate (`AUTO_DISABLED` / `NEEDS_REVIEW` /
 * `MANUAL`) always skips auto-execution while PRESERVING the compiled cache
 * entry, so a future promotion to AUTO can reuse it without a re-compile.
 */

/** Client-side bound on `/api/ai/resolve-card` (leaves headroom for server 9s call + fallback/repair). */
export const RUNTIME_RESOLVE_TIMEOUT_MS = 20000;

/**
 * Model id baked into runtime cache keys. It MUST match the route's default
 * (`process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'`); a deployment that
 * overrides GEMINI_MODEL simply gets cache misses (fail-safe, never wrong).
 */
export const RUNTIME_CACHE_MODEL_ID = 'gemini-3.5-flash-lite';

/** Execution modes that must never auto-execute a compiled effect. */
const AUTO_BLOCKED_MODES: readonly ExecutionMode[] = ['MANUAL', 'NEEDS_REVIEW', 'AUTO_DISABLED'];

export type RuntimeCompileResponse =
  | { fallback: true; reason: string; detail?: string }
  | { fallback: false; compile: CompiledEffectAst & { executionMode?: ExecutionMode; model?: string } };

export type RuntimeFallbackOutcome =
  | {
    outcome: 'EXECUTED';
    state: GameState;
    logs: string[];
    /** Where the compiled AST came from for this execution. */
    source: 'STATIC' | 'CACHE' | 'NETWORK';
    kind: 'ONE_SHOT' | 'CONTINUOUS';
    registeredContinuous?: number;
  }
  | { outcome: 'MANUAL'; state: GameState; code: string; reason: string }
  | { outcome: 'SKIPPED'; state: GameState; reason: string };

export type AiTriggerEvent =
  | 'AVATAR_SUMMONED'
  | 'ATTACK_DECLARED'
  | 'AVATAR_TARGETED'
  | 'BATTLE_STARTED'
  | 'BATTLE_ENDED'
  | 'ON_KILL_AVATAR'
  | 'AVATAR_DESTROYED'
  | 'AVATAR_WOULD_BE_DESTROYED'
  | 'AVATAR_DESTROYED_IN_BATTLE'
  | 'CONSTRUCT_DESTROYED'
  | 'CONSTRUCT_WOULD_BE_DESTROYED'
  | 'DECK_MILLED'
  | 'LIFE_REVEALED'
  | 'MAGIC_PLAYED'
  | 'DUO_ENTERED'
  | 'ABILITY_USED'
  | 'START_MAIN_PHASE'
  | 'END_PHASE'
  | 'PHASE_STARTED'
  | 'TURN_ENDED';

/** Backward-compatible alias preserved for existing callers. */
export type AiAvatarTriggerEvent = AiTriggerEvent;

export interface RuntimeFallbackOptions {
  actorId: string;
  /** Player-chosen targets, consumed in clause order. Never taken from the AI. */
  selectedTargetIds?: string[];
  /** Player-chosen cost cards, consumed in clause order. Never taken from the AI. */
  costInstanceIds?: string[];
  /** Player-chosen option index (0-based) for AI AST modal_choice ("เลือกปฏิบัติ"). */
  selectedModalOptionIndex?: number;
  /** Player-rolled dice results (1..6) for AI AST roll_dice ("ทอยลูกเต๋า"). */
  diceRollResults?: number[];
  eventSubjectInstanceId?: string;
  /** Trigger timing when invoking runtimeFallback on a lifecycle event. */
  triggerEvent?: AiTriggerEvent;
  /** When false, skip จุติ / EXACT_COST clauses during AVATAR_SUMMONED (e.g. free summon). */
  includeJuti?: boolean;
  /** Resume placement execution from this clause index after a NEEDS_INPUT prompt (avoids double-running earlier clauses). */
  startClauseIndex?: number;
  /** Injectable compile transport (tests); defaults to `/api/ai/resolve-card`. */
  fetchCompile?: (printId: string) => Promise<RuntimeCompileResponse>;
  /** Injectable cache (tests); defaults to the module singleton. */
  cache?: EffectCache;
}

// ---------------------------------------------------------------------------
// Runtime cache singleton: read-only precompiled artifact + live LRU + browser localStorage
// ---------------------------------------------------------------------------

const LOCAL_STORAGE_CACHE_KEY = 'bot_ai_effect_ast_cache_v1';
const LOCAL_STORAGE_MAX_ENTRIES = 128;

function readBrowserPersistentEntries(): Record<string, Parameters<EffectCacheStore['set']>[1]> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(LOCAL_STORAGE_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, Parameters<EffectCacheStore['set']>[1]>;
  } catch {
    return {};
  }
}

function writeBrowserPersistentEntry(key: string, entry: Parameters<EffectCacheStore['set']>[1]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  // Never persist failures across reloads — only verified-shape COMPILE_CANDIDATE ASTs.
  if (entry.status !== 'COMPILE_CANDIDATE' || !entry.ast) return;
  try {
    const existing = readBrowserPersistentEntries();
    existing[key] = entry;
    const keys = Object.keys(existing);
    if (keys.length > LOCAL_STORAGE_MAX_ENTRIES) {
      for (const oldKey of keys.slice(0, keys.length - LOCAL_STORAGE_MAX_ENTRIES)) {
        delete existing[oldKey];
      }
    }
    window.localStorage.setItem(LOCAL_STORAGE_CACHE_KEY, JSON.stringify(existing));
  } catch {
    // Quota exceeded or storage disabled — safe no-op.
  }
}

function deleteBrowserPersistentByPrintId(printId: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const existing = readBrowserPersistentEntries();
    let changed = false;
    for (const [k, v] of Object.entries(existing)) {
      if (v?.printId === printId) {
        delete existing[k];
        changed = true;
      }
    }
    if (changed) window.localStorage.setItem(LOCAL_STORAGE_CACHE_KEY, JSON.stringify(existing));
  } catch {
    // Safe no-op
  }
}

class BrowserPersistedLruStore extends InMemoryLruEffectCacheStore {
  private hydrated = false;
  private ensureHydrated(): void {
    if (this.hydrated || typeof window === 'undefined' || !window.localStorage) return;
    this.hydrated = true;
    const entries = readBrowserPersistentEntries();
    for (const [key, entry] of Object.entries(entries)) {
      if (entry?.status === 'COMPILE_CANDIDATE' && entry.ast) {
        super.set(key, entry);
      }
    }
  }
  override get(key: string) {
    this.ensureHydrated();
    return super.get(key);
  }
  override set(key: string, entry: Parameters<EffectCacheStore['set']>[1]) {
    this.ensureHydrated();
    super.set(key, entry);
    writeBrowserPersistentEntry(key, entry);
  }
  override keys() {
    this.ensureHydrated();
    return super.keys();
  }
}

const liveStore = new BrowserPersistedLruStore();
let artifactStore: EffectCacheStore | null = null;

class ChainedEffectCacheStore implements EffectCacheStore {
  constructor(private readonly layers: EffectCacheStore[]) {}
  get(key: string) {
    for (const layer of this.layers) {
      const entry = layer.get(key);
      if (entry !== undefined) return entry;
    }
    return undefined;
  }
  set(key: string, entry: Parameters<EffectCacheStore['set']>[1]) {
    // Writes always land in the live layer; the precompiled artifact is read-only.
    this.layers[this.layers.length - 1].set(key, entry);
  }
  delete(key: string) {
    return this.layers.some(layer => layer.delete(key));
  }
  keys() {
    return [...new Set(this.layers.flatMap(layer => layer.keys()))];
  }
}

export function getRuntimeEffectCache(): EffectCache {
  return new EffectCache(artifactStore ? new ChainedEffectCacheStore([artifactStore, liveStore]) : liveStore);
}

/** Clears cached AI compile entries for a card so the player can retry AI compilation fresh. */
export function invalidateRuntimeCardCache(printId: string): number {
  deleteBrowserPersistentByPrintId(printId);
  return getRuntimeEffectCache().invalidate(printId);
}

/**
 * Loads a precompiled JSON artifact (Phase 9.4 CLI output) as a READ-ONLY
 * cache layer in front of the live session LRU. Safe to call again: the most
 * recent artifact wins.
 */
export function loadPrecompiledEffectArtifact(artifact: unknown): { loaded: number; rejected: number } {
  const { store, loaded, rejected } = createReadOnlyJsonArtifactStore(artifact);
  artifactStore = store;
  return { loaded, rejected };
}

// ---------------------------------------------------------------------------
// Runtime execution-mode overrides (future-proof MANUAL -> AUTO migration)
// ---------------------------------------------------------------------------

const runtimeExecutionModes = new Map<string, ExecutionMode>();

/** Registers a human/verification decision for a printId at runtime. */
export function setRuntimeExecutionMode(printId: string, mode: ExecutionMode): void {
  runtimeExecutionModes.set(printId, mode);
}

export function getRuntimeExecutionMode(printId: string): ExecutionMode | undefined {
  return runtimeExecutionModes.get(printId);
}

export function clearRuntimeExecutionMode(printId: string): void {
  runtimeExecutionModes.delete(printId);
}

export function modeAllowsAutoExecution(mode: ExecutionMode | undefined): boolean {
  return mode === undefined || !AUTO_BLOCKED_MODES.includes(mode);
}

/** Phase 11.2b: tracks in-flight prewarm keys so overlapping deck loads never duplicate fetches. */
const inFlightPrewarmKeys = new Set<string>();

/** Test hygiene: clears the live cache layer and every runtime override. */
export function resetRuntimeFallbackForTests(): void {
  for (const key of liveStore.keys()) liveStore.delete(key);
  runtimeExecutionModes.clear();
  inFlightPrewarmKeys.clear();
  artifactStore = null;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * True only for cards the deterministic engine cannot fully resolve —
 * `VERIFIED_WORKING` cards bypass the AI pipeline entirely (zero calls).
 */
export function shouldAttemptAiResolution(card: Card): boolean {
  if (!normalizeCardText(card.mainEffect ?? '')) return false;
  return classifyCard(card).status !== 'VERIFIED_WORKING';
}

function lookupVerifiedStaticAiAst(card: Card): AiEffectAst | null {
  const verified = getVerifiedStaticAst(card);
  return verified ? toRawAiEffectAst(verified) : null;
}

export interface RuntimeCompilePeek {
  status: EffectCacheStatus | 'NOT_COMPILED';
  compiledAt?: string;
  failureReasons?: string[];
  ast?: AiEffectAst;
  isStaticVerified?: boolean;
}

/** Synchronous cache/static peek for UI surfaces (CardDetailModal / Playmat). Never fetches. */
export function peekRuntimeCompileStatus(card: Card, cache?: EffectCache): RuntimeCompilePeek {
  const effectText = normalizeCardText(card.mainEffect ?? '');
  if (!effectText) return { status: 'NOT_COMPILED' };
  const staticAst = lookupVerifiedStaticAiAst(card);
  if (staticAst) {
    return {
      status: 'COMPILE_CANDIDATE',
      ast: staticAst,
      isStaticVerified: true
    };
  }
  const lookup = (cache ?? getRuntimeEffectCache()).get(card.printId, effectText, currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID));
  if (!lookup.hit) return { status: 'NOT_COMPILED' };
  return {
    status: lookup.entry.status,
    compiledAt: lookup.entry.compiledAt,
    failureReasons: lookup.entry.failureReasons,
    ...(lookup.entry.ast ? { ast: lookup.entry.ast } : {})
  };
}

export type RuntimeAstLoadResult =
  | { ok: true; ast: AiEffectAst; source: 'STATIC' | 'CACHE' | 'NETWORK' }
  | { ok: false; code: string; reason: string };

/**
 * Phase 10: Loads or compiles + locally validates an unverified card's AST
 * without executing any clause yet. Used both by placement/play flows and when
 * inspecting an own Avatar/Construct/Land Magic during Main Phase.
 */
export async function compileCardAstForRuntime(
  card: Card,
  options: Pick<RuntimeFallbackOptions, 'fetchCompile' | 'cache'> = {}
): Promise<RuntimeAstLoadResult> {
  const effectText = normalizeCardText(card.mainEffect ?? '');
  if (!effectText) {
    return { ok: false, code: 'EMPTY_EFFECT_TEXT', reason: 'การ์ดนี้ไม่มีข้อความความสามารถให้คอมไพล์' };
  }

  // Phase 13.1: Static Verified AST fast-path (0ms, zero API / cache storage overhead).
  const staticAst = lookupVerifiedStaticAiAst(card);
  if (staticAst) {
    const overrideMode = getRuntimeExecutionMode(card.printId);
    if (!modeAllowsAutoExecution(overrideMode)) {
      return {
        ok: false,
        code: 'AI_EXECUTION_MODE_BLOCKED',
        reason: thaiFallbackReason('AI_EXECUTION_MODE_BLOCKED', `ExecutionMode=${overrideMode}`)
      };
    }
    return { ok: true, ast: staticAst, source: 'STATIC' };
  }

  const context = currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID);
  const cache = options.cache ?? getRuntimeEffectCache();

  const lookup = cache.get(card.printId, effectText, context);
  if (lookup.hit) {
    const entry = lookup.entry;
    if (entry.status === 'NEEDS_MANUAL' || !entry.ast) {
      return {
        ok: false,
        code: 'AI_COMPILE_NEEDS_MANUAL',
        reason: thaiFallbackReason('AI_COMPILE_NEEDS_MANUAL', entry.failureReasons.join(' | '))
      };
    }
    if (entry.status === 'COMPILED_UNVERIFIED') {
      return {
        ok: false,
        code: 'AI_COMPILE_UNVERIFIED',
        reason: thaiFallbackReason('AI_COMPILE_UNVERIFIED', entry.failureReasons.join(' | '))
      };
    }
    const cacheValidation = validateRuntimeAstForCard(entry.ast, card);
    if (cacheValidation.ok === false) {
      return {
        ok: false,
        code: cacheValidation.code,
        reason: thaiFallbackReason(cacheValidation.code, cacheValidation.reason)
      };
    }
    const overrideMode = getRuntimeExecutionMode(card.printId);
    if (!modeAllowsAutoExecution(overrideMode)) {
      return {
        ok: false,
        code: 'AI_EXECUTION_MODE_BLOCKED',
        reason: thaiFallbackReason('AI_EXECUTION_MODE_BLOCKED', `ExecutionMode=${overrideMode}`)
      };
    }
    return { ok: true, ast: cacheValidation.ast, source: 'CACHE' };
  }

  const response = await fetchCompileResponse(card.printId, options.fetchCompile);
  if (response.kind === 'TRANSIENT') {
    return { ok: false, code: 'AI_COMPILE_TRANSIENT', reason: thaiFallbackReason('AI_COMPILE_TRANSIENT', response.reason) };
  }
  if (response.kind === 'FALLBACK') {
    cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons: [response.reason] });
    return { ok: false, code: 'AI_COMPILE_NEEDS_MANUAL', reason: thaiFallbackReason('AI_COMPILE_NEEDS_MANUAL', response.reason) };
  }
  const compile = response.compile;
  if (compile.status !== 'COMPILE_CANDIDATE' || compile.fullySupported !== true) {
    const reasons = compileFailureReasons(compile);
    cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons });
    return {
      ok: false,
      code: 'AI_COMPILE_NEEDS_MANUAL',
      reason: thaiFallbackReason('AI_COMPILE_NEEDS_MANUAL', reasons.join(' | ') || `status=${compile.status}`)
    };
  }
  const validation = validateCompiledAst({
    status: 'COMPILE_CANDIDATE',
    printId: compile.printId,
    clauses: compile.clauses,
    unsupportedReasons: compile.unsupportedReasons ?? []
  }, effectText, card.printId);
  if (!validation.ok || !validation.ast) {
    const validationDetail = validation.reason ?? 'AST_VALIDATION_FAILED';
    cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons: [validationDetail] });
    return { ok: false, code: 'AI_COMPILE_INVALID', reason: thaiFallbackReason('AI_COMPILE_INVALID', validationDetail) };
  }
  const compiled = validation.ast;
  const ast = rawAstOf(compiled);
  cache.putCompile({ printId: card.printId, mainEffect: effectText, context, ast, fullySupported: true });

  const executionMode = getRuntimeExecutionMode(card.printId) ?? compile.executionMode;
  if (!modeAllowsAutoExecution(executionMode)) {
    return {
      ok: false,
      code: 'AI_EXECUTION_MODE_BLOCKED',
      reason: thaiFallbackReason('AI_EXECUTION_MODE_BLOCKED', `ExecutionMode=${executionMode}`)
    };
  }
  return { ok: true, ast, source: 'NETWORK' };
}

/**
 * Phase 11.2: Clean async cache-miss compile/cache hook for event trigger flows.
 * Compiles and locally validates (including Phase 11.1 completeness gate) an
 * unverified card's AST into the cache without mutating `GameState`, so
 * synchronous `triggerEngine.ts` dispatch can consume it on subsequent events.
 */
export async function prepareAiTriggerAstForEvent(
  card: Card,
  options: Pick<RuntimeFallbackOptions, 'fetchCompile' | 'cache'> = {}
): Promise<RuntimeAstLoadResult> {
  if (!shouldAttemptAiResolution(card)) {
    return { ok: false, code: 'SKIPPED_VERIFIED', reason: 'การ์ดนี้รองรับด้วยเอนจินหลักอยู่แล้ว' };
  }
  return compileCardAstForRuntime(card, options);
}

/**
 * Phase 11.2b: Thai trigger/phase indicators used by `prewarmTriggerCandidates`
 * so deck pre-warming focuses strictly on unverified cards that can fire on
 * lifecycle events (Hell/Mill/Destroy/Phase/Duo/Juti).
 */
const TRIGGER_PREWARM_INDICATOR_RE = /เมื่อ|คำสั่งเสีย|ธรณีสูบ|ในช่วง|ก่อนเริ่ม|คู่หู|\[\s*Link\s*\]|จุติ|จบเทิร์น|ถูกทำลาย|LIFE/i;

export function isPrewarmTriggerCandidate(card: Card): boolean {
  const effectText = normalizeCardText(card.mainEffect ?? '');
  if (!effectText) return false;
  if (classifyCard(card).status === 'VERIFIED_WORKING') return false;
  if (getVerifiedStaticAst(card) !== null) return false;
  return TRIGGER_PREWARM_INDICATOR_RE.test(effectText);
}

export interface PrewarmTriggerSummary {
  compiled: number;
  skippedVerified: number;
  skippedCached: number;
  skippedNonTrigger: number;
  failed: number;
}

/**
 * Phase 11.2b: Non-blocking, deduplicated, concurrency-limited deck pre-warmer.
 * Filters strictly to unverified, uncached cards containing trigger/phase
 * indicators and compiles them in the background via `prepareAiTriggerAstForEvent`.
 * Fail-silent on network errors so gameplay never stalls.
 */
export async function prewarmTriggerCandidates(
  cards: readonly Card[],
  options: Pick<RuntimeFallbackOptions, 'fetchCompile' | 'cache'> & { concurrency?: number } = {}
): Promise<PrewarmTriggerSummary> {
  const summary: PrewarmTriggerSummary = {
    compiled: 0,
    skippedVerified: 0,
    skippedCached: 0,
    skippedNonTrigger: 0,
    failed: 0
  };
  const cache = options.cache ?? getRuntimeEffectCache();
  const context = currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID);
  const seenKeys = new Set<string>();
  const queue: Array<{ card: Card; dedupeKey: string }> = [];

  for (const card of cards) {
    const effectText = normalizeCardText(card.mainEffect ?? '');
    const dedupeKey = `${card.printId}::${effectText}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    if (!effectText) {
      summary.skippedNonTrigger += 1;
      continue;
    }
    if (classifyCard(card).status === 'VERIFIED_WORKING') {
      summary.skippedVerified += 1;
      continue;
    }
    if (getVerifiedStaticAst(card) !== null) {
      summary.skippedVerified += 1;
      continue;
    }
    if (!TRIGGER_PREWARM_INDICATOR_RE.test(effectText)) {
      summary.skippedNonTrigger += 1;
      continue;
    }
    if (!modeAllowsAutoExecution(getRuntimeExecutionMode(card.printId))) {
      summary.skippedNonTrigger += 1;
      continue;
    }
    if (cache.get(card.printId, effectText, context).hit) {
      summary.skippedCached += 1;
      continue;
    }
    if (inFlightPrewarmKeys.has(dedupeKey)) {
      summary.skippedCached += 1;
      continue;
    }
    queue.push({ card, dedupeKey });
  }

  if (queue.length === 0) return summary;

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 2, 4));
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < queue.length) {
      const idx = cursor;
      cursor += 1;
      const item = queue[idx];
      if (!item) break;
      inFlightPrewarmKeys.add(item.dedupeKey);
      try {
        const res = await prepareAiTriggerAstForEvent(item.card, options);
        if (res.ok) summary.compiled += 1;
        else summary.failed += 1;
      } catch {
        summary.failed += 1;
      } finally {
        inFlightPrewarmKeys.delete(item.dedupeKey);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  return summary;
}

export interface InteractiveTriggerCandidate {
  id: string;
  eventType: GameEvent['type'];
  frequency?: 'EACH_EVENT' | 'ONCE_PER_TURN';
  sourceInstanceId: string;
  controllerId: string;
  card: Card;
  clauseIndex: number;
  ast: AiEffectAst;
  promptKind: InteractiveTriggerPromptKind;
  actorRelation?: 'SELF' | 'OPPONENT';
  eventSubject?: 'SOURCE' | 'SOURCE_OR_TARGET';
  requiresExactGemPaid?: boolean;
  requiresPaidCost?: boolean;
  requiresDestroyedDefender?: boolean;
  requiresConstructDestroyed?: boolean;
  phase?: import('../types').Phase;
  allowedZones?: TriggerSourceZone[];
  eventSubjectInstanceId?: string;
}

export interface EvaluatedAiTriggers {
  ready: TriggerAbility[];
  interactive: InteractiveTriggerCandidate[];
}

/**
 * Phase 11.2 / 11.2b — Unified AI Trigger Bridge (100% synchronous & pure).
 *
 * Evaluates static-verified (`AUTO_VERIFIED`) or already-cached, Phase 11.1-validated
 * AI AST clauses matching `event` and splits them into:
 * - `ready`: auto-resolvable `TriggerAbility[]` (directly executable via `triggerEngine.ts`)
 * - `interactive`: `NEEDS_INPUT` triggers that passed Rulebook pp. 12–13 All-or-Nothing
 *   preflight (legal targets/costs/modal options exist) and must be queued for player input.
 *
 * Guarantees:
 * - Zero Double-Firing: `VERIFIED_WORKING` cards always return empty sets.
 * - Fail-Closed (Phase 11.1): Any cached/static AST failing `validateCompiledAst()`,
 *   returning `INCOMPLETE_TRANSLATION`, or with `fullySupported !== true` returns empty sets.
 * - All-or-Nothing (Rulebook pp. 12–13): `UNAVAILABLE` clauses (0 targets, 0 legal costs,
 *   unmet conditions) are cleanly skipped with zero prompts queued and zero `GameState` mutation.
 */
export function evaluateCachedAiTriggeredClauses(
  state: GameState,
  source: CardInstance,
  event: GameEvent,
  options?: { cache?: EffectCache }
): EvaluatedAiTriggers {
  const empty: EvaluatedAiTriggers = { ready: [], interactive: [] };
  const card = source.card;
  const effectText = normalizeCardText(card.mainEffect ?? '');
  if (!effectText) return empty;
  if (classifyCard(card).status === 'VERIFIED_WORKING') return empty;
  if (!modeAllowsAutoExecution(getRuntimeExecutionMode(card.printId))) return empty;

  let ast: AiEffectAst | null = lookupVerifiedStaticAiAst(card);
  if (!ast) {
    const cache = options?.cache ?? getRuntimeEffectCache();
    const context = currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID);
    const lookup = cache.get(card.printId, effectText, context);
    if (!lookup.hit || lookup.entry.status !== 'COMPILE_CANDIDATE' || !lookup.entry.ast) return empty;

    const validated = validateRuntimeAstForCard(lookup.entry.ast, card);
    if (validated.ok === false) return empty;
    ast = validated.ast;
  }

  const subjectId = extractEventSubjectId(event);
  const ready: TriggerAbility[] = [];
  const interactive: InteractiveTriggerCandidate[] = [];

  ast.clauses.forEach((clause, clauseIndex) => {
    if (clause.continuousEffects.length > 0 || clause.timing?.mode === 'CONTINUOUS') return;
    if (isActivatedAstClause(clause)) return;
    if (clause.effects.length === 0) return;

    const spec = mapAiClauseToTriggerSpec(clause, card);
    if (!spec || spec.eventType !== event.type) return;
    if (spec.phase && (event.type === 'PHASE_STARTED' || event.type === 'PHASE_ENDED') && event.phase !== spec.phase) {
      return;
    }

    const adapterContext: AstAdapterContext = {
      actorId: source.controllerId,
      sourceInstanceId: source.instanceId,
      sourceCardType: card.type,
      ...(subjectId ? { eventSubjectInstanceId: subjectId } : {})
    };

    const req = analyzeAstClauseRequirements(state, ast, clauseIndex, adapterContext);
    if (req.status === 'UNAVAILABLE' || req.status === 'UNSUPPORTED') {
      return;
    }

    if (req.status === 'NEEDS_INPUT') {
      const promptKind: InteractiveTriggerPromptKind = req.modalPrompt
        ? 'MODAL'
        : req.costPrompt
          ? 'COST'
          : req.dicePrompt
            ? 'DICE'
            : 'TARGET';
      interactive.push({
        id: `ai-ast:${source.instanceId}:${clauseIndex}`,
        eventType: spec.eventType,
        ...(clause.timing?.frequency === 'ONCE_PER_TURN' ? { frequency: 'ONCE_PER_TURN' as const } : {}),
        sourceInstanceId: source.instanceId,
        controllerId: source.controllerId,
        card,
        clauseIndex,
        ast,
        promptKind,
        ...(spec.actorRelation ? { actorRelation: spec.actorRelation } : {}),
        ...(spec.eventSubject ? { eventSubject: spec.eventSubject } : {}),
        ...(spec.requiresExactGemPaid ? { requiresExactGemPaid: true } : {}),
        ...(spec.requiresPaidCost ? { requiresPaidCost: true } : {}),
        ...(spec.requiresDestroyedDefender ? { requiresDestroyedDefender: true } : {}),
        ...(spec.requiresConstructDestroyed ? { requiresConstructDestroyed: true } : {}),
        ...(spec.phase ? { phase: spec.phase } : {}),
        ...(spec.allowedZones ? { allowedZones: spec.allowedZones } : {}),
        ...(subjectId ? { eventSubjectInstanceId: subjectId } : {})
      });
      return;
    }

    const compiled = compileAstClauseToEffectPlan(state, ast, clauseIndex, adapterContext);
    if (!compiled.ok || !compiled.plan || compiled.plan.effects.length === 0) return;

    ready.push({
      id: `ai-ast:${source.instanceId}:${clauseIndex}`,
      eventType: spec.eventType,
      ...(clause.timing?.frequency === 'ONCE_PER_TURN' ? { frequency: 'ONCE_PER_TURN' as const } : {}),
      ...(spec.actorRelation ? { actorRelation: spec.actorRelation } : {}),
      ...(spec.eventSubject ? { eventSubject: spec.eventSubject } : {}),
      ...(spec.requiresExactGemPaid ? { requiresExactGemPaid: true } : {}),
      ...(spec.requiresPaidCost ? { requiresPaidCost: true } : {}),
      ...(spec.requiresDestroyedDefender ? { requiresDestroyedDefender: true } : {}),
      ...(spec.requiresConstructDestroyed ? { requiresConstructDestroyed: true } : {}),
      ...(spec.phase ? { phase: spec.phase } : {}),
      ...(spec.allowedZones ? { allowedZones: spec.allowedZones } : {}),
      ...(compiled.plan.conditions?.length ? { conditions: compiled.plan.conditions } : {}),
      ...(compiled.plan.costs?.length ? { costs: compiled.plan.costs } : {}),
      effects: compiled.plan.effects
    });
  });

  return { ready, interactive };
}

/**
 * Backward-compatible synchronous helper returning ready-to-execute AI `TriggerAbility[]`.
 */
export function resolveCachedAiTriggeredClauses(
  state: GameState,
  source: CardInstance,
  event: GameEvent,
  options?: { cache?: EffectCache }
): TriggerAbility[] {
  return evaluateCachedAiTriggeredClauses(state, source, event, options).ready;
}

export interface ActivatedClauseInspectorEntry {
  clauseIndex: number;
  sourceText: string;
  isOncePerTurn: boolean;
  usedThisTurn: boolean;
  canActivate: boolean;
  disabledReason?: string;
  requirements: AstClauseRequirements;
}

/**
 * Phase 10: Lists all `ACTIVATED` / `ONCE_PER_TURN` clauses on a compiled AST
 * for an active field Avatar, Construct, or Land Magic, along with live preflight
 * availability (`ใช้แล้วเทิร์นนี้`, Cost shortfall, missing targets, wrong phase, etc.).
 */
export function inspectCompiledActivatedClauses(
  state: GameState,
  source: CardInstance,
  actorId: string,
  ast: AiEffectAst
): ActivatedClauseInspectorEntry[] {
  const entries: ActivatedClauseInspectorEntry[] = [];
  ast.clauses.forEach((clause, clauseIndex) => {
    if (!isActivatedAstClause(clause)) return;
    const requirements = analyzeAstClauseRequirements(state, ast, clauseIndex, {
      actorId,
      sourceInstanceId: source.instanceId,
      sourceCardType: source.card.type
    });
    const canActivate = requirements.status === 'READY' || requirements.status === 'NEEDS_INPUT';
    entries.push({
      clauseIndex,
      sourceText: clause.sourceText,
      isOncePerTurn: requirements.isOncePerTurn,
      usedThisTurn: requirements.usedThisTurn,
      canActivate,
      ...(canActivate ? {} : { disabledReason: requirements.usedThisTurn ? 'ใช้แล้วเทิร์นนี้' : (requirements.reason ?? 'ยังไม่สามารถสั่งใช้ได้') }),
      requirements
    });
  });
  return entries;
}

export type InteractiveRuntimeOutcome =
  | {
      outcome: 'EXECUTED';
      state: GameState;
      logs: string[];
      source: 'STATIC' | 'CACHE' | 'NETWORK';
      kind: 'ONE_SHOT' | 'CONTINUOUS';
      registeredContinuous?: number;
      ast?: AiEffectAst;
    }
  | {
      outcome: 'NEEDS_INPUT';
      state: GameState;
      source: 'STATIC' | 'CACHE' | 'NETWORK';
      ast: AiEffectAst;
      requirements: AstClauseRequirements;
      registeredContinuous?: number;
      logs?: string[];
    }
  | {
      outcome: 'UNAVAILABLE';
      state: GameState;
      code: string;
      reason: string;
    }
  | { outcome: 'MANUAL'; state: GameState; code: string; reason: string }
  | { outcome: 'SKIPPED'; state: GameState; reason: string };

/**
 * Phase 10: Executes one `ACTIVATED` / `ONCE_PER_TURN` clause on a field
 * Avatar, Construct, or Land Magic. Returns `NEEDS_INPUT` when player choices
 * (targets / discard / sacrifice / GEM) are required, `UNAVAILABLE` on legal
 * rule locks (already used this turn, 0 targets, insufficient cost), and falls
 * back to `MANUAL` only when the AST itself is uncompilable or unsupported.
 */
export async function attemptActivatedClauseExecution(
  state: GameState,
  source: CardInstance,
  clauseIndex: number,
  options: RuntimeFallbackOptions & { ast?: AiEffectAst }
): Promise<InteractiveRuntimeOutcome> {
  let ast = options.ast;
  let astSource: 'STATIC' | 'CACHE' | 'NETWORK' = 'CACHE';
  if (!ast) {
    const loaded = await compileCardAstForRuntime(source.card, options);
    if (loaded.ok === false) {
      return { outcome: 'MANUAL', state, code: loaded.code, reason: loaded.reason };
    }
    ast = loaded.ast;
    astSource = loaded.source;
  }

  const context: AstAdapterContext = {
    actorId: options.actorId,
    sourceInstanceId: source.instanceId,
    sourceCardType: source.card.type,
    ...(options.selectedTargetIds?.length ? { selectedTargetIds: options.selectedTargetIds } : {}),
    ...(options.costInstanceIds?.length ? { costInstanceIds: options.costInstanceIds } : {}),
    ...(options.selectedModalOptionIndex !== undefined ? { selectedModalOptionIndex: options.selectedModalOptionIndex } : {}),
    ...(options.diceRollResults?.length ? { diceRollResults: options.diceRollResults } : {}),
    ...(options.eventSubjectInstanceId ? { eventSubjectInstanceId: options.eventSubjectInstanceId } : {})
  };

  const req = analyzeAstClauseRequirements(state, ast, clauseIndex, context);
  if (req.status === 'UNSUPPORTED') {
    const code = req.code ? `AI_ADAPTER_${req.code}` : 'AI_ADAPTER_UNSUPPORTED';
    return {
      outcome: 'MANUAL',
      state,
      code,
      reason: thaiFallbackReason(code, req.reason)
    };
  }
  if (req.status === 'UNAVAILABLE') {
    return {
      outcome: 'UNAVAILABLE',
      state,
      code: req.code ?? 'UNAVAILABLE',
      reason: req.reason ?? 'ยังไม่สามารถสั่งใช้ความสามารถนี้ได้'
    };
  }
  if (req.status === 'NEEDS_INPUT') {
    return {
      outcome: 'NEEDS_INPUT',
      state,
      source: astSource,
      ast,
      requirements: req
    };
  }

  const result = executeAstClause(state, ast, clauseIndex, context);
  if (!result.ok) {
    const code = result.code ? `AI_ADAPTER_${result.code}` : 'AI_ADAPTER_ENGINE_REJECTED';
    return {
      outcome: 'MANUAL',
      state,
      code,
      reason: thaiFallbackReason(code, result.reason)
    };
  }
  return {
    outcome: 'EXECUTED',
    state: result.state,
    logs: [`AI สั่งใช้ความสามารถของ "${source.card.name}" สำเร็จตาม Rule Book 3.2`],
    source: astSource,
    kind: 'ONE_SHOT',
    ast
  };
}

/**
 * Phase 10: Interactive placement & cast resolver for Construct, Land Magic,
 * Magic, and Avatar triggers.
 * - Registers any `CONTINUOUS` clauses via `registerAstContinuousEffects()` +
 *   `recomputeContinuousEffects()`.
 * - Leaves `ACTIVATED` / `ONCE_PER_TURN` clauses to the "สั่งใช้ความสามารถ" button
 *   without failing mixed Construct/Land Magic placements.
 * - Bridges automatic/cast one-shot clauses through `NEEDS_INPUT` when player
 *   selection is required, and enforces All-or-Nothing (`UNAVAILABLE`) on 0 targets.
 */
export async function attemptInteractivePlacementResolution(
  state: GameState,
  source: CardInstance,
  options: RuntimeFallbackOptions & { ast?: AiEffectAst }
): Promise<InteractiveRuntimeOutcome> {
  const card = source.card;
  const classification = classifyCard(card);
  if (classification.status === 'VERIFIED_WORKING') {
    return { outcome: 'SKIPPED', state, reason: 'VERIFIED_WORKING card resolves through the deterministic engine' };
  }
  if (!normalizeCardText(card.mainEffect ?? '')) {
    return { outcome: 'SKIPPED', state, reason: 'Card has no printed effect text to compile' };
  }

  let ast = options.ast;
  let astSource: 'STATIC' | 'CACHE' | 'NETWORK' = 'CACHE';
  if (ast) {
    const validated = validateRuntimeAstForCard(ast, card);
    if (validated.ok === false) {
      return {
        outcome: 'MANUAL',
        state,
        code: validated.code,
        reason: thaiFallbackReason(validated.code, validated.reason)
      };
    }
    ast = validated.ast;
  } else {
    const loaded = await compileCardAstForRuntime(card, options);
    if (loaded.ok === false) {
      return { outcome: 'MANUAL', state, code: loaded.code, reason: loaded.reason };
    }
    ast = loaded.ast;
    astSource = loaded.source;
  }

  const context: AstAdapterContext = {
    actorId: options.actorId,
    sourceInstanceId: source.instanceId,
    sourceCardType: card.type,
    ...(options.selectedTargetIds?.length ? { selectedTargetIds: options.selectedTargetIds } : {}),
    ...(options.costInstanceIds?.length ? { costInstanceIds: options.costInstanceIds } : {}),
    ...(options.selectedModalOptionIndex !== undefined ? { selectedModalOptionIndex: options.selectedModalOptionIndex } : {}),
    ...(options.diceRollResults?.length ? { diceRollResults: options.diceRollResults } : {}),
    ...(options.eventSubjectInstanceId ? { eventSubjectInstanceId: options.eventSubjectInstanceId } : {})
  };

  let workingState = state;
  const logs: string[] = [];
  let registeredContinuous = 0;

  const isResuming = options.startClauseIndex !== undefined;
  const effectiveTriggerEvent: AiTriggerEvent | undefined =
    options.triggerEvent ?? (card.type === 'Avatar' ? 'AVATAR_SUMMONED' : undefined);
  const isInitialPlacementCall =
    !isResuming &&
    (card.type === 'Avatar' ? effectiveTriggerEvent === 'AVATAR_SUMMONED' : options.triggerEvent === undefined);
  const shouldRegisterContinuous = isInitialPlacementCall;

  // Placement/cast/trigger one-shot clauses exclude CONTINUOUS and ACTIVATED/ONCE_PER_TURN
  // (activated abilities are triggered later via "สั่งใช้ความสามารถ"), and strictly filter
  // event-triggered / phase-triggered clauses across ALL card types so deferred triggers
  // wait for their real Rulebook Ver. 3.2 event timing.
  const immediateClauseIndices: number[] = [];
  ast.clauses.forEach((clause, index) => {
    if (options.startClauseIndex !== undefined && index < options.startClauseIndex) return;
    if (clause.continuousEffects.length > 0 || clause.timing?.mode === 'CONTINUOUS') return;
    if (isActivatedAstClause(clause)) return;
    if (clause.effects.length === 0) return;
    if (!clauseMatchesPlacementOrTrigger(card, clause, effectiveTriggerEvent, options.includeJuti)) return;
    immediateClauseIndices.push(index);
  });

  const astHasContinuous = ast.clauses.some(clause => clause.continuousEffects.length > 0);
  const deferContinuousUntilAfterEquip =
    card.type === 'Magic' &&
    card.subtype === 'Modification' &&
    astHasContinuous &&
    immediateClauseIndices.some(idx =>
      ast.clauses[idx].effects.some(effect => effect.kind === 'equip_modification')
    );
  const hasContinuous = shouldRegisterContinuous && !deferContinuousUntilAfterEquip && astHasContinuous;
  if (hasContinuous) {
    const registration = registerAstContinuousEffects(workingState, ast, context);
    if (!registration.ok) {
      const regFailure = registration as { code?: string; reason?: string };
      const code = regFailure.code ?? 'UNKNOWN';
      return {
        outcome: 'MANUAL',
        state,
        code: `AI_REGISTRATION_${code}`,
        reason: thaiFallbackReason(`AI_REGISTRATION_${code}`, regFailure.reason)
      };
    }
    workingState = recomputeContinuousEffects(registration.state);
    registeredContinuous = registration.registeredCount;
    logs.push(`AI ลงทะเบียนผลต่อเนื่องของ "${card.name}" สำเร็จ (${registeredContinuous} ผล)`);
  }

  if (immediateClauseIndices.length === 0) {
    const isExplicitDeferredEvent =
      options.triggerEvent !== undefined && !(card.type === 'Avatar' && options.triggerEvent === 'AVATAR_SUMMONED');
    if (isExplicitDeferredEvent) {
      return {
        outcome: 'SKIPPED',
        state: workingState,
        reason: `ไม่พบความสามารถจังหวะ ${options.triggerEvent} ในผลคอมไพล์ของ "${card.name}"`
      };
    }
    return {
      outcome: 'EXECUTED',
      state: workingState,
      logs: logs.length > 0 ? logs : [`AI วิเคราะห์ความสามารถ "${card.name}" พร้อมสั่งใช้งานบนสนาม`],
      source: astSource,
      kind: registeredContinuous > 0 ? 'CONTINUOUS' : 'ONE_SHOT',
      ...(registeredContinuous > 0 ? { registeredContinuous } : {}),
      ast
    };
  }

  // For single or sequential immediate clauses, analyze each clause in order and
  // consume player-provided inputs on the clause that asked for them so subsequent
  // clauses prompt fresh instead of reusing stale target/cost IDs.
  let activeContext: AstAdapterContext = context;
  for (const clauseIndex of immediateClauseIndices) {
    const req = analyzeAstClauseRequirements(workingState, ast, clauseIndex, activeContext);
    if (req.status === 'UNSUPPORTED') {
      const code = req.code ? `AI_ADAPTER_${req.code}` : 'AI_ADAPTER_UNSUPPORTED';
      return {
        outcome: 'MANUAL',
        state,
        code,
        reason: thaiFallbackReason(code, req.reason)
      };
    }
    if (req.status === 'UNAVAILABLE') {
      return {
        outcome: 'UNAVAILABLE',
        state: workingState,
        code: req.code ?? 'UNAVAILABLE',
        reason: req.reason ?? 'ไม่สามารถแก้ผลความสามารถได้ (All-or-Nothing)'
      };
    }
    if (req.status === 'NEEDS_INPUT') {
      return {
        outcome: 'NEEDS_INPUT',
        state: workingState,
        source: astSource,
        ast,
        requirements: req,
        ...(registeredContinuous > 0 ? { registeredContinuous } : {}),
        ...(logs.length > 0 ? { logs } : {})
      };
    }
    const exec = executeAstClause(workingState, ast, clauseIndex, activeContext);
    if (!exec.ok) {
      const code = exec.code ? `AI_ADAPTER_${exec.code}` : 'AI_ADAPTER_ENGINE_REJECTED';
      return {
        outcome: 'MANUAL',
        state,
        code,
        reason: thaiFallbackReason(code, exec.reason)
      };
    }
    workingState = exec.state;
    // Clear consumed player selections before moving to the next clause.
    activeContext = {
      actorId: options.actorId,
      sourceInstanceId: source.instanceId,
      sourceCardType: card.type,
      ...(options.eventSubjectInstanceId ? { eventSubjectInstanceId: options.eventSubjectInstanceId } : {})
    };
  }

  if (deferContinuousUntilAfterEquip) {
    const registration = registerAstContinuousEffects(workingState, ast, {
      actorId: options.actorId,
      sourceInstanceId: source.instanceId,
      sourceCardType: card.type
    });
    if (!registration.ok) {
      const regFailure = registration as { code?: string; reason?: string };
      const code = regFailure.code ?? 'UNKNOWN';
      return {
        outcome: 'MANUAL',
        state,
        code: `AI_REGISTRATION_${code}`,
        reason: thaiFallbackReason(`AI_REGISTRATION_${code}`, regFailure.reason)
      };
    }
    workingState = recomputeContinuousEffects(registration.state);
    registeredContinuous = registration.registeredCount;
    logs.push(`AI ลงทะเบียนผลต่อเนื่องของ "${card.name}" สำเร็จ (${registeredContinuous} ผล)`);
  }

  logs.push(`AI แก้ผล "${card.name}" สำเร็จตาม Rule Book 3.2`);
  return {
    outcome: 'EXECUTED',
    state: workingState,
    logs,
    source: astSource,
    kind: registeredContinuous > 0 ? 'CONTINUOUS' : 'ONE_SHOT',
    ...(registeredContinuous > 0 ? { registeredContinuous } : {}),
    ast
  };
}

/**
 * Runs the full hybrid fallback for one unverified card against `state`.
 * PURE with respect to `state`: every failure path returns the ORIGINAL state
 * object untouched; the only mutations ever returned come from a successful
 * atomic engine execution.
 */
export async function attemptRuntimeCardResolution(
  state: GameState,
  source: CardInstance,
  options: RuntimeFallbackOptions
): Promise<RuntimeFallbackOutcome> {
  const card = source.card;
  const classification = classifyCard(card);
  if (classification.status === 'VERIFIED_WORKING') {
    return { outcome: 'SKIPPED', state, reason: 'VERIFIED_WORKING card resolves through the deterministic engine' };
  }
  const effectText = normalizeCardText(card.mainEffect ?? '');
  if (!effectText) {
    return { outcome: 'SKIPPED', state, reason: 'Card has no printed effect text to compile' };
  }

  const context = currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID);
  const cache = options.cache ?? getRuntimeEffectCache();
  let ast: AiEffectAst | null = lookupVerifiedStaticAiAst(card);
  let astSource: 'STATIC' | 'CACHE' | 'NETWORK' = ast ? 'STATIC' : 'CACHE';

  if (!ast) {
    const lookup = cache.get(card.printId, effectText, context);
    if (lookup.hit) {
      const entry = lookup.entry;
      if (entry.status === 'NEEDS_MANUAL' || !entry.ast) {
        return manualOutcome(state, 'AI_COMPILE_NEEDS_MANUAL', entry.failureReasons.join(' | '));
      }
      if (entry.status === 'COMPILED_UNVERIFIED') {
        return manualOutcome(state, 'AI_COMPILE_UNVERIFIED', entry.failureReasons.join(' | '));
      }
      const cacheValidation = validateRuntimeAstForCard(entry.ast, card);
      if (cacheValidation.ok === false) {
        return manualOutcome(state, cacheValidation.code, cacheValidation.reason);
      }
      ast = cacheValidation.ast;
    } else {
      astSource = 'NETWORK';
      const response = await fetchCompileResponse(card.printId, options.fetchCompile);
      if (response.kind === 'TRANSIENT') {
        // Transient failures are NEVER cached — retrying later must be possible.
        return manualOutcome(state, 'AI_COMPILE_TRANSIENT', response.reason);
      }
      if (response.kind === 'FALLBACK') {
        cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons: [response.reason] });
        return manualOutcome(state, 'AI_COMPILE_NEEDS_MANUAL', response.reason);
      }
      // Defense in depth: re-validate the wire payload against the LOCAL schema,
      // grounding rules, and layer invariants before anything is cached or run.
      // The route decorates the compile with executionMode/model, so only the
      // strict AST core fields are fed through the strictObject schema.
      const compile = response.compile;
      if (compile.status !== 'COMPILE_CANDIDATE' || compile.fullySupported !== true) {
        const reasons = compileFailureReasons(compile);
        cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons });
        return manualOutcome(state, 'AI_COMPILE_NEEDS_MANUAL', reasons.join(' | ') || `status=${compile.status}`);
      }
      const validation = validateCompiledAst({
        status: 'COMPILE_CANDIDATE',
        printId: compile.printId,
        clauses: compile.clauses,
        unsupportedReasons: compile.unsupportedReasons ?? []
      }, effectText, card.printId);
      if (!validation.ok || !validation.ast) {
        const validationDetail = validation.reason ?? 'AST_VALIDATION_FAILED';
        cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons: [validationDetail] });
        return manualOutcome(state, 'AI_COMPILE_INVALID', validationDetail);
      }
      const compiled = validation.ast;
      const executionMode = getRuntimeExecutionMode(card.printId) ?? compile.executionMode;
      if (!modeAllowsAutoExecution(executionMode)) {
        // Preserve the compiled definition in the cache; only execution is blocked.
        cache.putCompile({ printId: card.printId, mainEffect: effectText, context, ast: rawAstOf(compiled), fullySupported: true });
        return manualOutcome(state, 'AI_EXECUTION_MODE_BLOCKED', `ExecutionMode=${executionMode}`);
      }
      ast = rawAstOf(compiled);
      cache.putCompile({ printId: card.printId, mainEffect: effectText, context, ast, fullySupported: true });
    }
  }

  // The override registry also gates cache hits (rollback without cache loss).
  const overrideMode = getRuntimeExecutionMode(card.printId);
  if (!modeAllowsAutoExecution(overrideMode)) {
    return manualOutcome(state, 'AI_EXECUTION_MODE_BLOCKED', `ExecutionMode=${overrideMode}`);
  }

  return executeCompiledAst(state, ast, source, options, astSource);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function validateRuntimeAstForCard(
  ast: AiEffectAst,
  card: Card
): { ok: true; ast: AiEffectAst } | { ok: false; code: string; reason: string } {
  const effectText = normalizeCardText(card.mainEffect ?? '');
  if (!effectText) {
    return { ok: false, code: 'EMPTY_EFFECT_TEXT', reason: 'การ์ดนี้ไม่มีข้อความความสามารถให้คอมไพล์' };
  }
  const validation = validateCompiledAst({
    status: ast.status,
    printId: ast.printId,
    clauses: ast.clauses,
    unsupportedReasons: ast.unsupportedReasons ?? []
  }, effectText, card.printId);
  if (!validation.ok || !validation.ast || validation.ast.fullySupported !== true || validation.ast.status !== 'COMPILE_CANDIDATE') {
    const code = validation.reason === 'INCOMPLETE_TRANSLATION' ? 'INCOMPLETE_TRANSLATION' : 'AI_COMPILE_INVALID';
    return {
      ok: false,
      code,
      reason: validation.reason ?? 'AST_VALIDATION_FAILED'
    };
  }
  return { ok: true, ast: rawAstOf(validation.ast) };
}

function extractEventSubjectId(event: GameEvent): string | undefined {
  const instanceId = (event as { instanceId?: unknown }).instanceId;
  if (typeof instanceId === 'string') return instanceId;
  if (event.type === 'ATTACK_DECLARED' || event.type === 'BATTLE_ENDED') return event.attackerId;
  if (event.type === 'ATTACK_TARGET_CONFIRMED') return event.targetId;
  return undefined;
}

const REACT_NON_CAST_LIFECYCLE_EVENTS = new Set<string>([
  'DECK_MILLED',
  'CONSTRUCT_DESTROYED',
  'ON_KILL_AVATAR',
  'BATTLE_ENDED',
  'LIFE_REVEALED',
  'DUO_ENTERED',
  'BEFORE_MAIN_PHASE',
  'PHASE_STARTED',
  'TURN_ENDED'
]);

function clauseMatchesExplicitAiTriggerEvent(
  clause: AiEffectClause,
  triggerEvent: AiTriggerEvent,
  includeJuti?: boolean
): boolean {
  const event = clause.timing?.event;
  const phase = clause.timing?.phase;
  const mode = clause.timing?.mode;
  switch (triggerEvent) {
    case 'AVATAR_SUMMONED':
      if (event !== 'AVATAR_SUMMONED' && event !== 'EXACT_COST') return false;
      if (includeJuti === false && (event === 'EXACT_COST' || /^\s*จุติ/.test(clause.sourceText))) return false;
      return true;
    case 'ATTACK_DECLARED':
    case 'AVATAR_TARGETED':
    case 'BATTLE_STARTED':
      return event === 'ATTACK_DECLARED' || event === 'AVATAR_TARGETED' || event === 'BATTLE_STARTED';
    case 'AVATAR_DESTROYED':
      return event === 'AVATAR_DESTROYED' || event === 'AVATAR_DESTROYED_IN_BATTLE';
    case 'AVATAR_WOULD_BE_DESTROYED':
      return event === 'AVATAR_WOULD_BE_DESTROYED';
    case 'AVATAR_DESTROYED_IN_BATTLE':
      return event === 'AVATAR_DESTROYED_IN_BATTLE';
    case 'ON_KILL_AVATAR':
      return event === 'ON_KILL_AVATAR' || event === 'AVATAR_DESTROYED_IN_BATTLE';
    case 'BATTLE_ENDED':
      return event === 'BATTLE_ENDED' || event === 'ON_KILL_AVATAR' || event === 'AVATAR_DESTROYED_IN_BATTLE';
    case 'CONSTRUCT_DESTROYED':
      return event === 'CONSTRUCT_DESTROYED';
    case 'CONSTRUCT_WOULD_BE_DESTROYED':
      return event === 'CONSTRUCT_WOULD_BE_DESTROYED';
    case 'DECK_MILLED':
      return event === 'DECK_MILLED';
    case 'LIFE_REVEALED':
      return event === 'LIFE_REVEALED';
    case 'MAGIC_PLAYED':
      return event === 'MAGIC_PLAYED';
    case 'DUO_ENTERED':
      return event === 'DUO_ENTERED';
    case 'ABILITY_USED':
      return event === 'ABILITY_USED';
    case 'START_MAIN_PHASE':
      return event === 'BEFORE_MAIN_PHASE' ||
        (event === 'PHASE_STARTED' && phase === 'MAIN') ||
        (!event && phase === 'MAIN' && mode === 'AUTOMATIC');
    case 'END_PHASE':
      return event === 'TURN_ENDED' ||
        (event === 'PHASE_STARTED' && phase === 'END') ||
        (!event && phase === 'END');
    case 'PHASE_STARTED':
      return event === 'PHASE_STARTED' || event === 'BEFORE_MAIN_PHASE' || (!event && Boolean(phase));
    case 'TURN_ENDED':
      return event === 'TURN_ENDED' ||
        (event === 'PHASE_STARTED' && phase === 'END') ||
        (!event && phase === 'END');
    default:
      return false;
  }
}

function clauseMatchesPlacementOrTrigger(
  card: Card,
  clause: AiEffectClause,
  effectiveTriggerEvent: AiTriggerEvent | undefined,
  includeJuti?: boolean
): boolean {
  const event = clause.timing?.event;
  const phase = clause.timing?.phase;
  const mode = clause.timing?.mode;

  // Explicit trigger event on any card type (or Avatar summon/attack/destroy/etc.)
  if (effectiveTriggerEvent !== undefined) {
    if (card.type === 'Avatar' && effectiveTriggerEvent === 'AVATAR_SUMMONED') {
      // On Avatar summon: block non-summon lifecycle events and phase triggers.
      if (event && event !== 'AVATAR_SUMMONED' && event !== 'EXACT_COST') return false;
      if (!event && phase && (phase !== 'MAIN' || mode === 'AUTOMATIC')) return false;
      if (includeJuti === false && (event === 'EXACT_COST' || /^\s*จุติ/.test(clause.sourceText))) return false;
      return true;
    }
    return clauseMatchesExplicitAiTriggerEvent(clause, effectiveTriggerEvent, includeJuti);
  }

  // Non-Avatar placement/cast timing (Construct, Land Magic, Modification Magic, Normal/React Magic):
  if (card.type === 'Construct' || card.subtype === 'Land' || card.subtype === 'Modification') {
    // Permanents MUST NOT fire event-triggered or phase-triggered clauses during initial placement.
    if (event) return false;
    if (phase) return false;
    return true;
  }

  if (card.type === 'Magic' && card.subtype === 'React') {
    // React Magic may carry its cast-window event (e.g. ATTACK_DECLARED / AVATAR_SUMMONED),
    // but must never fire non-cast lifecycle triggers or Draw/End phase triggers on cast.
    if (event && REACT_NON_CAST_LIFECYCLE_EVENTS.has(event)) return false;
    if (phase === 'END' || phase === 'DRAW') return false;
    return true;
  }

  // Normal Magic (and other non-permanent casts): never fire deferred event or phase triggers on cast.
  if (event) return false;
  if (phase && (phase === 'END' || phase === 'DRAW' || mode === 'AUTOMATIC')) return false;
  return true;
}

interface BridgedTriggerSpec {
  eventType: GameEvent['type'];
  actorRelation?: 'SELF' | 'OPPONENT';
  eventSubject?: 'SOURCE' | 'SOURCE_OR_TARGET';
  requiresExactGemPaid?: boolean;
  requiresPaidCost?: boolean;
  requiresDestroyedDefender?: boolean;
  requiresConstructDestroyed?: boolean;
  phase?: import('../types').Phase;
  allowedZones?: TriggerSourceZone[];
}

function inferPhaseActorRelation(clause: AiEffectClause): 'SELF' | 'OPPONENT' | undefined {
  if (clause.timing?.actorRelation) return clause.timing.actorRelation;
  const text = clause.sourceText;
  if (/ผู้เล่นทุกคน|ทั้งสองฝ่าย|ทุกเทิร์น|ของทั้ง\s*2\s*ฝ่าย/.test(text)) return undefined;
  if (/ฝ่ายตรงข้าม/.test(text.split(':')[0] ?? text)) return 'OPPONENT';
  // Rulebook Ver. 3.2 p. 24: phase/turn triggers without explicit player default to controller's turn.
  return 'SELF';
}

function inferAllowedZones(clause: AiEffectClause): TriggerSourceZone[] | undefined {
  const prefix = clause.sourceText.split(':')[0] ?? clause.sourceText;
  if (/Magic\s*Zone/i.test(prefix)) {
    return ['avatarZone', 'constructZone', 'magicZone', 'landMagicZone', 'attached'];
  }
  return undefined;
}

function mapAiClauseToTriggerSpec(clause: AiEffectClause, card: Card): BridgedTriggerSpec | null {
  const timing = clause.timing;
  if (!timing) return null;
  const prefix = clause.sourceText.split(':')[0] ?? clause.sourceText;
  const allowedZones = inferAllowedZones(clause);
  const explicitEvent = timing.event;

  if (!explicitEvent) {
    if (!timing.phase) return null;
    return {
      eventType: 'PHASE_STARTED',
      phase: timing.phase,
      actorRelation: inferPhaseActorRelation(clause),
      ...(allowedZones ? { allowedZones } : {})
    };
  }

  switch (explicitEvent) {
    case 'AVATAR_SUMMONED':
      return {
        eventType: 'AVATAR_SUMMONED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : (/^\s*จุติ/.test(clause.sourceText) || (card.type === 'Avatar' && /ใบนี้/.test(prefix)))
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(/^\s*จุติ/.test(clause.sourceText) ? { requiresPaidCost: true } : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'EXACT_COST':
      return {
        eventType: 'AVATAR_SUMMONED',
        requiresExactGemPaid: true,
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : card.type === 'Avatar'
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'AVATAR_DESTROYED':
      return {
        eventType: 'AVATAR_DESTROYED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : (/^\s*คำสั่งเสีย/.test(clause.sourceText) || (card.type === 'Avatar' && /ใบนี้/.test(prefix)))
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'AVATAR_DESTROYED_IN_BATTLE':
      if (/ถูกทำลาย/.test(prefix)) {
        return {
          eventType: 'AVATAR_DESTROYED',
          ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
          eventSubject: timing.eventSubject ?? 'SOURCE',
          ...(allowedZones ? { allowedZones } : {})
        };
      }
      return {
        eventType: 'BATTLE_ENDED',
        requiresDestroyedDefender: true,
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : card.type === 'Avatar'
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'ON_KILL_AVATAR':
      return {
        eventType: 'BATTLE_ENDED',
        requiresDestroyedDefender: true,
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : card.type === 'Avatar'
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'ATTACK_DECLARED':
    case 'AVATAR_TARGETED':
    case 'BATTLE_STARTED':
      return {
        eventType: 'ATTACK_DECLARED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : (card.type === 'Avatar' && /ใบนี้|เมื่อโจมตี|เมื่อต่อสู้/.test(prefix))
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'BATTLE_ENDED':
      return {
        eventType: 'BATTLE_ENDED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : (card.type === 'Avatar' && /ใบนี้/.test(prefix))
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'DECK_MILLED':
      return {
        eventType: 'DECK_MILLED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : /ใบนี้|นี้ถูก\s*ธรณีสูบ|ตกนรกจากกอง/.test(prefix)
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'CONSTRUCT_DESTROYED':
      return {
        eventType: 'CONSTRUCT_LEFT',
        requiresConstructDestroyed: true,
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : (card.type === 'Construct' && /ใบนี้/.test(prefix))
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'LIFE_REVEALED':
      return {
        eventType: 'LIFE_REVEALED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject ? { eventSubject: timing.eventSubject } : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'MAGIC_PLAYED':
      return {
        eventType: 'MAGIC_PLAYED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject ? { eventSubject: timing.eventSubject } : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'DUO_ENTERED':
      return {
        eventType: 'DUO_ENTERED',
        ...(timing.actorRelation ? { actorRelation: timing.actorRelation } : {}),
        ...(timing.eventSubject
          ? { eventSubject: timing.eventSubject }
          : card.type === 'Avatar'
            ? { eventSubject: 'SOURCE' as const }
            : {}),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'BEFORE_MAIN_PHASE':
      return {
        eventType: 'PHASE_STARTED',
        phase: 'MAIN',
        actorRelation: inferPhaseActorRelation(clause),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'PHASE_STARTED':
      return {
        eventType: 'PHASE_STARTED',
        ...(timing.phase ? { phase: timing.phase } : {}),
        actorRelation: inferPhaseActorRelation(clause),
        ...(allowedZones ? { allowedZones } : {})
      };
    case 'TURN_ENDED':
      if (timing.phase === 'END' && /End\s*Phase/i.test(prefix)) {
        return {
          eventType: 'PHASE_STARTED',
          phase: 'END',
          actorRelation: inferPhaseActorRelation(clause),
          ...(allowedZones ? { allowedZones } : {})
        };
      }
      return {
        eventType: 'TURN_ENDED',
        actorRelation: inferPhaseActorRelation(clause),
        ...(allowedZones ? { allowedZones } : {})
      };
    default:
      return null;
  }
}

type FetchOutcome =
  | { kind: 'FALLBACK'; reason: string }
  | { kind: 'TRANSIENT'; reason: string }
  | { kind: 'COMPILE'; compile: CompiledEffectAst & { executionMode?: ExecutionMode } };

async function fetchCompileResponse(
  printId: string,
  inject?: (printId: string) => Promise<RuntimeCompileResponse>
): Promise<FetchOutcome> {
  let response: RuntimeCompileResponse;
  try {
    response = inject ? await inject(printId) : await defaultFetchCompile(printId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'NETWORK_ERROR';
    return { kind: 'TRANSIENT', reason: detail || 'NETWORK_ERROR' };
  }
  if (!response || typeof response !== 'object' || typeof (response as { fallback?: unknown }).fallback !== 'boolean') {
    // A malformed transport payload is infrastructure noise, not a card fact.
    return { kind: 'TRANSIENT', reason: 'INVALID_RESPONSE' };
  }
  if (response.fallback) {
    const detailed = response.detail ? `${response.reason}: ${response.detail}` : response.reason;
    return isTransientReason(response.reason)
      ? { kind: 'TRANSIENT', reason: detailed }
      : { kind: 'FALLBACK', reason: detailed };
  }
  // strict:false: discriminated-union narrowing is unreliable, so read the
  // compile payload through an explicit cast after the fallback check above.
  const compile = (response as { compile?: CompiledEffectAst & { executionMode?: ExecutionMode } }).compile;
  if (!compile || typeof compile !== 'object') return { kind: 'TRANSIENT', reason: 'INVALID_RESPONSE' };
  return { kind: 'COMPILE', compile };
}

async function defaultFetchCompile(printId: string): Promise<RuntimeCompileResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RUNTIME_RESOLVE_TIMEOUT_MS);
  try {
    const response = await fetch('/api/ai/resolve-card', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ printId }),
      signal: controller.signal
    });
    if (response.status === 429) return { fallback: true, reason: 'RATE_LIMITED' };
    if (!response.ok) return { fallback: true, reason: `HTTP_${response.status}` };
    return (await response.json()) as RuntimeCompileResponse;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return { fallback: true, reason: 'TIMEOUT' };
    return { fallback: true, reason: 'NETWORK_ERROR' };
  } finally {
    clearTimeout(timer);
  }
}

function isTransientReason(reason: string): boolean {
  return isTransientCompileFailureReason(reason) || /^HTTP_5\d\d$/.test(reason);
}

function rawAstOf(compiled: CompiledEffectAst): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId: compiled.printId,
    clauses: compiled.clauses,
    unsupportedReasons: compiled.unsupportedReasons
  };
}

function compileFailureReasons(compiled: CompiledEffectAst): string[] {
  return [
    ...compiled.unsupportedReasons,
    ...compiled.clauses.flatMap(clause => clause.unresolved)
  ].filter(reason => reason.length > 0);
}

/**
 * Rule Book 3.2 fail-closed routing: an AST that mixes one-shot effects and
 * continuous auras in one compile has no single verified execution path, so it
 * routes to the Universal Manual Resolver instead of being partially applied.
 */
function astExecutionShape(ast: AiEffectAst): 'ONE_SHOT' | 'CONTINUOUS' | 'MIXED' {
  const hasOneShot = ast.clauses.some(clause => clause.effects.length > 0);
  const hasContinuous = ast.clauses.some(clause => clause.continuousEffects.length > 0);
  if (hasOneShot && hasContinuous) return 'MIXED';
  return hasContinuous ? 'CONTINUOUS' : 'ONE_SHOT';
}

function executeCompiledAst(
  state: GameState,
  ast: AiEffectAst,
  source: CardInstance,
  options: RuntimeFallbackOptions,
  astSource: 'STATIC' | 'CACHE' | 'NETWORK'
): RuntimeFallbackOutcome {
  const shape = astExecutionShape(ast);
  if (shape === 'MIXED') return manualOutcome(state, 'AI_AST_MIXED_CLAUSES');

  const context: AstAdapterContext = {
    actorId: options.actorId,
    sourceInstanceId: source.instanceId,
    sourceCardType: source.card.type,
    ...(options.selectedTargetIds?.length ? { selectedTargetIds: options.selectedTargetIds } : {}),
    ...(options.costInstanceIds?.length ? { costInstanceIds: options.costInstanceIds } : {}),
    ...(options.selectedModalOptionIndex !== undefined ? { selectedModalOptionIndex: options.selectedModalOptionIndex } : {}),
    ...(options.diceRollResults?.length ? { diceRollResults: options.diceRollResults } : {}),
    ...(options.eventSubjectInstanceId ? { eventSubjectInstanceId: options.eventSubjectInstanceId } : {})
  };

  if (shape === 'CONTINUOUS') {
    const registration = registerAstContinuousEffects(state, ast, context);
    if (!registration.ok) {
      const regFailure = registration as { code?: string; reason?: string };
      const code = regFailure.code ?? 'UNKNOWN';
      return manualOutcome(state, `AI_REGISTRATION_${code}`, regFailure.reason);
    }
    const recomputed = recomputeContinuousEffects(registration.state);
    return {
      outcome: 'EXECUTED',
      state: recomputed,
      logs: [`AI ลงทะเบียนผลต่อเนื่องของ "${source.card.name}" สำเร็จ (${registration.registeredCount} ผล)`],
      source: astSource,
      kind: 'CONTINUOUS',
      registeredContinuous: registration.registeredCount
    };
  }

  // executeAstOneShot compiles the plan with full preflight (zero Cost on any
  // rejection) and resolves it inside the gameTransaction rollback.
  const result = executeAstOneShot(state, ast, context);
  if (!result.ok) {
    return manualOutcome(
      state,
      result.code ? `AI_ADAPTER_${result.code}` : 'AI_ADAPTER_ENGINE_REJECTED',
      result.reason
    );
  }
  return {
    outcome: 'EXECUTED',
    state: result.state,
    logs: [`AI แก้ผล "${source.card.name}" สำเร็จตาม Rule Book 3.2`],
    source: astSource,
    kind: 'ONE_SHOT'
  };
}

function manualOutcome(state: GameState, code: string, detail?: string): RuntimeFallbackOutcome {
  return { outcome: 'MANUAL', state, code, reason: thaiFallbackReason(code, detail) };
}

export function describeFallbackDetail(detail?: string): string {
  const trimmed = detail?.trim();
  if (!trimmed) return '';
  if (trimmed === 'MISSING_API_KEY') return 'Missing GEMINI_API_KEY (ยังไม่ได้ตั้งค่าคีย์บนเซิร์ฟเวอร์)';
  if (trimmed === 'TIMEOUT') return 'API Timeout (คำขอหมดเวลา 5 วินาที)';
  if (trimmed === 'RATE_LIMITED') return 'Rate Limited (429 — เรียก API ถี่เกินกำหนด)';
  if (trimmed === 'NETWORK_ERROR') return 'Network Error (เชื่อมต่อ API ไม่สำเร็จ)';
  if (trimmed === 'INVALID_RESPONSE') return 'Invalid API Response (รูปแบบข้อมูลจาก API ไม่ถูกต้อง)';
  if (trimmed === 'CARD_NOT_FOUND') return 'ไม่พบการ์ดในคลัง (CARD_NOT_FOUND)';
  if (trimmed === 'NO_EFFECT_TEXT' || trimmed === 'EMPTY_EFFECT_TEXT') return 'การ์ดไม่มีข้อความความสามารถให้คอมไพล์';
  if (trimmed === 'AST_VALIDATION_FAILED') return 'ผลคอมไพล์ไม่ผ่านการตรวจสอบ Schema/Grounding';
  const httpMatch = /^HTTP_(\d+)$/.exec(trimmed);
  if (httpMatch) return `HTTP ${httpMatch[1]} Error จาก /api/ai/resolve-card`;
  return trimmed;
}

/** Concise Thai fallback reasons shown before the Universal Manual Resolver opens. */
export function thaiFallbackReason(code: string, detail?: string): string {
  const known = THAI_FALLBACK_REASONS[code];
  const base = known ?? (
    code.startsWith('AI_ADAPTER_') || code.startsWith('AI_REGISTRATION_')
      ? 'เอนจินตรวจสอบผลจาก AI แล้วไม่ผ่าน (ไม่มีการเปลี่ยนแปลงสถานะเกม) — เปิดตัวแก้ผลด้วยมือ'
      : 'การแก้ผลอัตโนมัติด้วย AI ไม่สำเร็จ — เปิดตัวแก้ผลด้วยมือ'
  );
  const formattedDetail = describeFallbackDetail(detail);
  return formattedDetail ? `${base} [${formattedDetail}]` : base;
}

const THAI_FALLBACK_REASONS: Record<string, string> = {
  AI_COMPILE_TRANSIENT: 'AI ขัดข้องชั่วคราว (หมดเวลา/เครือข่าย/429) — เปิดตัวแก้ผลด้วยมือ ลองใหม่ได้ภายหลัง',
  AI_COMPILE_NEEDS_MANUAL: 'AI แปลความสามารถการ์ดนี้ไม่ได้ครบถ้วน — เปิดตัวแก้ผลด้วยมือ',
  AI_COMPILE_UNVERIFIED: 'ผลคอมไพล์ AI ยังมีส่วนที่ไม่ยืนยัน — เปิดตัวแก้ผลด้วยมือ',
  AI_COMPILE_INVALID: 'ผลจาก AI ไม่ผ่านการตรวจสอบ schema — เปิดตัวแก้ผลด้วยมือ',
  INCOMPLETE_TRANSLATION: 'ผลจาก AI แปลความสามารถไม่ครบทุกส่วนตามข้อความการ์ด — เปิดตัวแก้ผลด้วยมือ',
  AI_EXECUTION_MODE_BLOCKED: 'การ์ดนี้ถูกตั้งค่าให้แก้ผลด้วยมือ — เปิดตัวแก้ผลด้วยมือ',
  AI_AST_MIXED_CLAUSES: 'ผลคอมไพล์ผสมผลชั่วขณะและผลต่อเนื่อง — เปิดตัวแก้ผลด้วยมือ'
};
