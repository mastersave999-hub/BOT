import type { Card, CardInstance, GameState } from '../types';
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
import { normalizeCardText, validateCompiledAst, type AiEffectAst, type CompiledEffectAst } from './effectAst';
import {
  executeAstOneShot,
  inspectAstInputRequirement,
  registerAstContinuousEffects,
  type AstActivationTiming,
  type AstAdapterContext,
  type AstInputRequirement
} from './astEngineAdapter';
import { isTransientCompileFailureReason } from './effectCompilerCore';
import type { ExecutionMode } from './executionMode';

/**
 * Phase 9.5 — live runtime hybrid fallback pipeline.
 *
 * Connects the Phase 9.1-9.4 AI interpreter, deterministic adapters, and
 * versioned cache into the live card-play flow WITHOUT ever replacing the
 * deterministic engine:
 *
 * 1. `VERIFIED_WORKING` cards never enter this module — they execute directly
 *    through the deterministic engine with zero AI calls or latency.
 * 2. Unverified cards check the versioned hybrid effect cache (in-memory LRU
 *    plus an optional precompiled JSON artifact loaded read-only).
 * 3. On a cache miss the pipeline calls `/api/ai/resolve-card` with a bounded
 *    5s timeout, then RE-VALIDATES the wire payload against the local Zod
 *    schema and grounding rules — a network response is never trusted.
 * 4. One-shot clauses execute through `executeAstOneShot()` (which runs inside
 *    the `gameTransaction` rollback) and continuous clauses register through
 *    `registerAstContinuousEffects()` + `recomputeContinuousEffects()`.
 * 5. Fail-closed guarantee: on any compile error, timeout, 429, invalid AST,
 *    execution-mode block, or preflight rejection the ORIGINAL state object is
 *    returned untouched — zero Cost paid, zero partial mutations — with a
 *    concise Thai reason so the caller opens the Universal Manual Resolver.
 *
 * The execution-mode registry gate (`AUTO_DISABLED` / `NEEDS_REVIEW` /
 * `MANUAL`) always skips auto-execution while PRESERVING the compiled cache
 * entry, so a future promotion to AUTO can reuse it without a re-compile.
 */

/** Client-side bound on `/api/ai/resolve-card` (the route itself allows 5s). */
export const RUNTIME_RESOLVE_TIMEOUT_MS = 5000;

/**
 * Model id baked into runtime cache keys. It MUST match the route's default
 * (`process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'`); a deployment that
 * overrides GEMINI_MODEL simply gets cache misses (fail-safe, never wrong).
 */
export const RUNTIME_CACHE_MODEL_ID = 'gemini-3.5-flash-lite';

/** Execution modes that must never auto-execute a compiled effect. */
const AUTO_BLOCKED_MODES: readonly ExecutionMode[] = ['MANUAL', 'NEEDS_REVIEW', 'AUTO_DISABLED'];

export type RuntimeCompileResponse =
  | { fallback: true; reason: string }
  | { fallback: false; compile: CompiledEffectAst & { executionMode?: ExecutionMode; model?: string } };

export type RuntimeFallbackOutcome =
  | {
    outcome: 'EXECUTED';
    state: GameState;
    logs: string[];
    /** Where the compiled AST came from for this execution. */
    source: 'CACHE' | 'NETWORK';
    kind: 'ONE_SHOT' | 'CONTINUOUS' | 'MIXED';
    registeredContinuous?: number;
  }
  | {
    outcome: 'NEEDS_INPUT';
    state: GameState;
    requirement: AstInputRequirement;
    source: 'CACHE' | 'NETWORK';
  }
  | { outcome: 'MANUAL'; state: GameState; code: string; reason: string }
  | { outcome: 'SKIPPED'; state: GameState; reason: string };

export interface RuntimeFallbackOptions {
  actorId: string;
  /** Optional trigger/activation timing filter (SUMMON_JUTI, CONSTRUCT_BUILD, LAND_MAGIC, ACTIVATED, etc.). */
  activationTiming?: AstActivationTiming;
  /** Whether exact GEM cost was paid (for จุติ-พอดี). */
  exactGemPaid?: boolean;
  /** Player-chosen targets, consumed in clause order. Never taken from the AI. */
  selectedTargetIds?: string[];
  /** Player-chosen cost cards, consumed in clause order. Never taken from the AI. */
  costInstanceIds?: string[];
  eventSubjectInstanceId?: string;
  /** Injectable compile transport (tests); defaults to `/api/ai/resolve-card`. */
  fetchCompile?: (printId: string) => Promise<RuntimeCompileResponse>;
  /** Injectable cache (tests); defaults to the module singleton. */
  cache?: EffectCache;
}

// ---------------------------------------------------------------------------
// Runtime cache singleton: read-only precompiled artifact layer + live LRU
// ---------------------------------------------------------------------------

const liveStore = new InMemoryLruEffectCacheStore();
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

let precompiledLoadAttempted = false;

/**
 * Best-effort browser loader: fetches `/precompiled-card-effects.json` once
 * on client startup if present. Missing 404s or invalid JSON are ignored
 * silently so matches without a precompiled artifact work identically.
 */
export async function ensurePrecompiledArtifactLoaded(): Promise<void> {
  if (precompiledLoadAttempted || artifactStore !== null || typeof window === 'undefined') return;
  precompiledLoadAttempted = true;
  try {
    const response = await fetch('/precompiled-card-effects.json', { cache: 'force-cache' });
    if (!response.ok) return;
    const json: unknown = await response.json();
    loadPrecompiledEffectArtifact(json);
  } catch {
    // Optional artifact; silent no-op when absent.
  }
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

function modeAllowsAutoExecution(mode: ExecutionMode | undefined): boolean {
  return mode === undefined || !AUTO_BLOCKED_MODES.includes(mode);
}

/** Test hygiene: clears the live cache layer and every runtime override. */
export function resetRuntimeFallbackForTests(): void {
  for (const key of liveStore.keys()) liveStore.delete(key);
  runtimeExecutionModes.clear();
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

export interface RuntimeCompilePeek {
  status: EffectCacheStatus | 'NOT_COMPILED';
  compiledAt?: string;
  failureReasons?: string[];
}

/** Synchronous cache peek for UI surfaces (CardDetailModal). Never fetches. */
export function peekRuntimeCompileStatus(card: Card): RuntimeCompilePeek {
  const effectText = normalizeCardText(card.mainEffect ?? '');
  if (!effectText) return { status: 'NOT_COMPILED' };
  const lookup = getRuntimeEffectCache().get(card.printId, effectText, currentCacheVersionContext(RUNTIME_CACHE_MODEL_ID));
  if (!lookup.hit) return { status: 'NOT_COMPILED' };
  return {
    status: lookup.entry.status,
    compiledAt: lookup.entry.compiledAt,
    failureReasons: lookup.entry.failureReasons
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
  let ast: AiEffectAst | null = null;
  let astSource: 'CACHE' | 'NETWORK' = 'CACHE';

  const lookup = cache.get(card.printId, effectText, context);
  if (lookup.hit) {
    const entry = lookup.entry;
    if (entry.status === 'NEEDS_MANUAL' || !entry.ast) {
      return manualOutcome(state, 'AI_COMPILE_NEEDS_MANUAL');
    }
    if (entry.status === 'COMPILED_UNVERIFIED') {
      return manualOutcome(state, 'AI_COMPILE_UNVERIFIED');
    }
    ast = entry.ast;
  } else {
    astSource = 'NETWORK';
    const response = await fetchCompileResponse(card.printId, options.fetchCompile);
    if (response.kind === 'TRANSIENT') {
      // Transient failures are NEVER cached — retrying later must be possible.
      return manualOutcome(state, 'AI_COMPILE_TRANSIENT');
    }
    if (response.kind === 'FALLBACK') {
      cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons: [response.reason] });
      return manualOutcome(state, 'AI_COMPILE_NEEDS_MANUAL');
    }
    // Defense in depth: re-validate the wire payload against the LOCAL schema,
    // grounding rules, and layer invariants before anything is cached or run.
    // The route decorates the compile with executionMode/model, so only the
    // strict AST core fields are fed through the strictObject schema.
    const compile = response.compile;
    if (compile.status !== 'COMPILE_CANDIDATE' || compile.fullySupported !== true) {
      cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons: compileFailureReasons(compile) });
      return manualOutcome(state, 'AI_COMPILE_NEEDS_MANUAL');
    }
    const validation = validateCompiledAst({
      status: 'COMPILE_CANDIDATE',
      printId: compile.printId,
      clauses: compile.clauses,
      unsupportedReasons: compile.unsupportedReasons ?? []
    }, effectText, card.printId);
    if (!validation.ok || !validation.ast) {
      cache.putFailure({ printId: card.printId, mainEffect: effectText, context, reasons: [validation.reason ?? 'AST_VALIDATION_FAILED'] });
      return manualOutcome(state, 'AI_COMPILE_INVALID');
    }
    const compiled = validation.ast;
    const executionMode = getRuntimeExecutionMode(card.printId) ?? compile.executionMode;
    if (!modeAllowsAutoExecution(executionMode)) {
      // Preserve the compiled definition in the cache; only execution is blocked.
      cache.putCompile({ printId: card.printId, mainEffect: effectText, context, ast: rawAstOf(compiled), fullySupported: true });
      return manualOutcome(state, 'AI_EXECUTION_MODE_BLOCKED');
    }
    ast = rawAstOf(compiled);
    cache.putCompile({ printId: card.printId, mainEffect: effectText, context, ast, fullySupported: true });
  }

  // The override registry also gates cache hits (rollback without cache loss).
  const overrideMode = getRuntimeExecutionMode(card.printId);
  if (!modeAllowsAutoExecution(overrideMode)) {
    return manualOutcome(state, 'AI_EXECUTION_MODE_BLOCKED');
  }

  return executeCompiledAst(state, ast, source, options, astSource);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

type FetchOutcome =
  | { kind: 'FALLBACK'; reason: string }
  | { kind: 'TRANSIENT' }
  | { kind: 'COMPILE'; compile: CompiledEffectAst & { executionMode?: ExecutionMode } };

async function fetchCompileResponse(
  printId: string,
  inject?: (printId: string) => Promise<RuntimeCompileResponse>
): Promise<FetchOutcome> {
  let response: RuntimeCompileResponse;
  try {
    response = inject ? await inject(printId) : await defaultFetchCompile(printId);
  } catch {
    return { kind: 'TRANSIENT' };
  }
  if (!response || typeof response !== 'object' || typeof (response as { fallback?: unknown }).fallback !== 'boolean') {
    // A malformed transport payload is infrastructure noise, not a card fact.
    return { kind: 'TRANSIENT' };
  }
  if (response.fallback) {
    return isTransientReason(response.reason) ? { kind: 'TRANSIENT' } : { kind: 'FALLBACK', reason: response.reason };
  }
  // strict:false: discriminated-union narrowing is unreliable, so read the
  // compile payload through an explicit cast after the fallback check above.
  const compile = (response as { compile?: CompiledEffectAst & { executionMode?: ExecutionMode } }).compile;
  if (!compile || typeof compile !== 'object') return { kind: 'TRANSIENT' };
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
  astSource: 'CACHE' | 'NETWORK'
): RuntimeFallbackOutcome {
  const shape = astExecutionShape(ast);
  const hasContinuous = shape === 'CONTINUOUS' || shape === 'MIXED';
  const hasOneShot = shape === 'ONE_SHOT' || shape === 'MIXED';

  const context: AstAdapterContext = {
    actorId: options.actorId,
    sourceInstanceId: source.instanceId,
    sourceCardType: source.card.type,
    ...(options.activationTiming ? { activationTiming: options.activationTiming } : {}),
    ...(options.exactGemPaid !== undefined ? { exactGemPaid: options.exactGemPaid } : {}),
    ...(options.selectedTargetIds?.length ? { selectedTargetIds: options.selectedTargetIds } : {}),
    ...(options.costInstanceIds?.length ? { costInstanceIds: options.costInstanceIds } : {}),
    ...(options.eventSubjectInstanceId ? { eventSubjectInstanceId: options.eventSubjectInstanceId } : {})
  };

  let workingState = state;
  let registeredCount = 0;
  const logs: string[] = [];

  // Register continuous effects first (except when explicitly activating an ACTIVATED ability,
  // where continuous effects are already on the field card).
  if (hasContinuous && options.activationTiming !== 'ACTIVATED') {
    const registration = registerAstContinuousEffects(workingState, ast, context);
    if (!registration.ok) {
      const code = (registration as { code?: string }).code ?? 'UNKNOWN';
      return manualOutcome(state, `AI_REGISTRATION_${code}`);
    }
    workingState = recomputeContinuousEffects(registration.state);
    registeredCount = registration.registeredCount;
    logs.push(`AI ลงทะเบียนผลต่อเนื่องของ "${source.card.name}" สำเร็จ (${registeredCount} ผล)`);
  }

  if (!hasOneShot) {
    return {
      outcome: 'EXECUTED',
      state: workingState,
      logs,
      source: astSource,
      kind: 'CONTINUOUS',
      registeredContinuous: registeredCount
    };
  }

  // executeAstOneShot compiles the plan with full preflight (zero Cost on any
  // rejection) and resolves it inside the gameTransaction rollback.
  const result = executeAstOneShot(workingState, ast, context);
  if (!result.ok) {
    if (result.code === 'NO_MATCHING_TIMING_CLAUSE') {
      if (registeredCount > 0) {
        return {
          outcome: 'EXECUTED',
          state: workingState,
          logs,
          source: astSource,
          kind: 'CONTINUOUS',
          registeredContinuous: registeredCount
        };
      }
      if (options.activationTiming && options.activationTiming !== 'ACTIVATED' && options.activationTiming !== 'ANY') {
        return {
          outcome: 'SKIPPED',
          state,
          reason: `การ์ด "${source.card.name}" ไม่มีความสามารถที่ทำงานในจังหวะนี้`
        };
      }
    }
    if (result.code === 'MISSING_TARGET_BINDING' || result.code === 'MISSING_COST_BINDING') {
      const requirement = inspectAstInputRequirement(workingState, ast, context);
      if (requirement && requirement.candidateIds.length > 0) {
        return {
          outcome: 'NEEDS_INPUT',
          state: workingState,
          requirement,
          source: astSource
        };
      }
      return manualOutcome(state, 'AI_ADAPTER_NO_LEGAL_TARGET');
    }
    return manualOutcome(state, result.code ? `AI_ADAPTER_${result.code}` : 'AI_ADAPTER_ENGINE_REJECTED');
  }

  const finalState = recomputeContinuousEffects(result.state);
  logs.push(`AI แก้ผล "${source.card.name}" สำเร็จตาม Rule Book 3.2`);
  return {
    outcome: 'EXECUTED',
    state: finalState,
    logs,
    source: astSource,
    kind: registeredCount > 0 ? 'MIXED' : 'ONE_SHOT',
    ...(registeredCount > 0 ? { registeredContinuous: registeredCount } : {})
  };
}

function manualOutcome(state: GameState, code: string): RuntimeFallbackOutcome {
  return { outcome: 'MANUAL', state, code, reason: thaiFallbackReason(code) };
}

/** Concise Thai fallback reasons shown before the Universal Manual Resolver opens. */
export function thaiFallbackReason(code: string): string {
  const known = THAI_FALLBACK_REASONS[code];
  if (known) return known;
  if (code.startsWith('AI_ADAPTER_') || code.startsWith('AI_REGISTRATION_')) {
    return 'เอนจินตรวจสอบผลจาก AI แล้วไม่ผ่าน (ไม่มีการเปลี่ยนแปลงสถานะเกม) — เปิดตัวแก้ผลด้วยมือ';
  }
  return 'การแก้ผลอัตโนมัติด้วย AI ไม่สำเร็จ — เปิดตัวแก้ผลด้วยมือ';
}

const THAI_FALLBACK_REASONS: Record<string, string> = {
  AI_COMPILE_TRANSIENT: 'AI ขัดข้องชั่วคราว (หมดเวลา/เครือข่าย/429) — เปิดตัวแก้ผลด้วยมือ ลองใหม่ได้ภายหลัง',
  AI_COMPILE_NEEDS_MANUAL: 'AI แปลความสามารถการ์ดนี้ไม่ได้ครบถ้วน — เปิดตัวแก้ผลด้วยมือ',
  AI_COMPILE_UNVERIFIED: 'ผลคอมไพล์ AI ยังมีส่วนที่ไม่ยืนยัน — เปิดตัวแก้ผลด้วยมือ',
  AI_COMPILE_INVALID: 'ผลจาก AI ไม่ผ่านการตรวจสอบ schema — เปิดตัวแก้ผลด้วยมือ',
  AI_EXECUTION_MODE_BLOCKED: 'การ์ดนี้ถูกตั้งค่าให้แก้ผลด้วยมือ — เปิดตัวแก้ผลด้วยมือ',
  AI_AST_MIXED_CLAUSES: 'ผลคอมไพล์ผสมผลชั่วขณะและผลต่อเนื่อง — เปิดตัวแก้ผลด้วยมือ',
  AI_ADAPTER_ONCE_PER_TURN_ALREADY_USED: 'ความสามารถนี้ใช้ได้เทิร์นละครั้ง และใช้ไปแล้วในเทิร์นนี้',
  AI_ADAPTER_NO_LEGAL_TARGET: 'ไม่มีเป้าหมายหรือเงื่อนไขที่ถูกต้องสำหรับความสามารถนี้ (All-or-Nothing)'
};
