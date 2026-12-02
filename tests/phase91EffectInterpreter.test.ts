import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_EFFECT_AST_SCHEMA_VERSION,
  aiEffectAstSchema,
  normalizeCardText,
  validateCompiledAst,
  type AiEffectAst
} from '../src/engine/ai/effectAst.js';
import {
  demoteToManual,
  disableAuto,
  effectHash,
  isAutoExecutable,
  isVerificationStale,
  modeAfterAiCompile,
  modeAfterGameStateVerification
} from '../src/engine/ai/executionMode.js';
import { POST, RESOLVE_CARD_TIMEOUT_MS } from '../src/app/api/ai/resolve-card/route.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CONTINUOUS_TEXT = 'ต่อเนื่อง: Avatar เผ่าผีฝ่ายเราทั้งหมด POWER +200';

function continuousAst(overrides: Partial<AiEffectAst> = {}): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId: 'BT02-015',
    clauses: [{
      sourceText: CONTINUOUS_TEXT,
      timing: { mode: 'CONTINUOUS' },
      conditions: [],
      selector: { controller: 'self', cardTypes: ['Avatar'], zones: [] },
      effects: [],
      continuousEffects: [{
        layer: 2,
        powerMod: 200,
        targetCardType: 'Avatar',
        targetController: 'SOURCE_CONTROLLER',
        targetSymbols: ['ผี']
      }],
      unresolved: []
    }],
    unsupportedReasons: [],
    ...overrides
  } as AiEffectAst;
}

// SD01-001: 'จุติ (เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) : เลือก Avatar 1 ใบ POWER -4 จนจบเทิร์น'
const JUTI_TEXT = 'จุติ (เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) : เลือก Avatar 1 ใบ POWER -4 จนจบเทิร์น';

function jutiAst(): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId: 'SD01-001',
    clauses: [{
      sourceText: JUTI_TEXT,
      timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
      conditions: [],
      effects: [{ kind: 'modify_power', amount: -4, target: 'selected_avatar', duration: 'END_OF_TURN' }],
      continuousEffects: [],
      unresolved: []
    }],
    unsupportedReasons: []
  } as AiEffectAst;
}

// ---------------------------------------------------------------------------
// A. Interpreter schema tests
// ---------------------------------------------------------------------------

describe('Phase 9.1 effect AST schema', () => {
  it('accepts a valid continuous compile candidate', () => {
    const parsed = aiEffectAstSchema.safeParse(continuousAst());
    expect(parsed.success).toBe(true);
  });

  it('rejects an effect kind that does not exist in the engine', () => {
    const ast = continuousAst();
    (ast.clauses[0] as Record<string, unknown>).effects = [{ kind: 'turn_all_cards_face_down', count: 1 }];
    expect(aiEffectAstSchema.safeParse(ast).success).toBe(false);
  });

  it('rejects smuggled fields on a clause (no instanceIds / code channels)', () => {
    const ast = continuousAst() as Record<string, unknown>;
    const clause = { ...(ast.clauses as Array<Record<string, unknown>>)[0], instanceIds: ['avatar-1'] };
    expect(aiEffectAstSchema.safeParse({ ...ast, clauses: [clause] }).success).toBe(false);
  });

  it('rejects an unknown timing event', () => {
    const ast = continuousAst();
    (ast.clauses[0] as Record<string, unknown>).timing = { mode: 'AUTOMATIC', event: 'SOMEONE_SHOUTED' };
    expect(aiEffectAstSchema.safeParse(ast).success).toBe(false);
  });

  it('preserves the order of multiple clauses', () => {
    const ast = continuousAst({
      clauses: [
        { sourceText: 'จั่วการ์ด 2 ใบ', timing: { mode: 'ACTIVATED' }, conditions: [], effects: [{ kind: 'draw_self', count: 2 }], continuousEffects: [], unresolved: [] },
        { sourceText: CONTINUOUS_TEXT, timing: { mode: 'CONTINUOUS' }, conditions: [], effects: [], continuousEffects: [{ layer: 2, powerMod: 200 }], unresolved: [] }
      ]
    });
    const parsed = aiEffectAstSchema.safeParse(ast);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.clauses.map(clause => clause.sourceText)).toEqual(['จั่วการ์ด 2 ใบ', CONTINUOUS_TEXT]);
  });

  it('accepts a cost + effect clause (All-or-Nothing split)', () => {
    const ast = jutiAst();
    ast.clauses[0].cost = { kind: 'discard_from_hand', count: 2 };
    expect(aiEffectAstSchema.safeParse(ast).success).toBe(true);
  });
});

describe('Phase 9.1 deterministic AST validation', () => {
  it('marks a fully translated compile as COMPILE_CANDIDATE', () => {
    const result = validateCompiledAst(continuousAst(), CONTINUOUS_TEXT, 'BT02-015');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ast.status).toBe('COMPILE_CANDIDATE');
      expect(result.ast.fullySupported).toBe(true);
      expect(result.ast.schemaVersion).toBe(AI_EFFECT_AST_SCHEMA_VERSION);
      expect(result.ast.ruleVersion).toBe('3.2');
    }
  });

  it('fails closed on an ungrounded (hallucinated) clause', () => {
    const ast = continuousAst();
    ast.clauses[0].sourceText = 'ทำลายการ์ดทุกใบบนสนามทั้งหมด';
    expect(validateCompiledAst(ast, CONTINUOUS_TEXT, 'BT02-015')).toEqual({ ok: false, reason: 'UNGROUNDED_CLAUSE' });
  });

  it('fails closed on a layer mismatch (non-self effect claimed as layer 1)', () => {
    const ast = continuousAst();
    ast.clauses[0].continuousEffects = [{ layer: 1, powerMod: 200, targetController: 'SOURCE_CONTROLLER', targetSymbols: ['ผี'] }];
    expect(validateCompiledAst(ast, CONTINUOUS_TEXT, 'BT02-015')).toEqual({ ok: false, reason: 'LAYER_MISMATCH' });
  });

  it('accepts layer 1 only for a self-targeted continuous effect', () => {
    const ast = continuousAst();
    ast.clauses[0].continuousEffects = [{ layer: 1, powerMod: 200, targetSelf: true }];
    const result = validateCompiledAst(ast, CONTINUOUS_TEXT, 'BT02-015');
    expect(result.ok).toBe(true);
  });

  it('downgrades a compile with unresolved clauses to NEEDS_MANUAL', () => {
    const ast = continuousAst();
    ast.clauses[0].unresolved = ['dynamic condition is not represented'];
    const result = validateCompiledAst(ast, CONTINUOUS_TEXT, 'BT02-015');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ast.status).toBe('NEEDS_MANUAL');
      expect(result.ast.fullySupported).toBe(false);
    }
  });

  it('downgrades a compile with unsupported reasons to NEEDS_MANUAL', () => {
    const ast = continuousAst({ unsupportedReasons: ['trigger lifecycle not supported'] });
    const result = validateCompiledAst(ast, CONTINUOUS_TEXT, 'BT02-015');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ast.status).toBe('NEEDS_MANUAL');
  });

  it('fails closed on a silent empty clause', () => {
    const ast = continuousAst();
    ast.clauses[0].effects = [];
    ast.clauses[0].continuousEffects = [];
    expect(validateCompiledAst(ast, CONTINUOUS_TEXT, 'BT02-015')).toEqual({ ok: false, reason: 'EMPTY_CLAUSE' });
  });

  it('fails closed on invalid schema, empty compile, or printId mismatch', () => {
    expect(validateCompiledAst({ nope: true }, CONTINUOUS_TEXT, 'BT02-015')).toEqual({ ok: false, reason: 'INVALID_SCHEMA' });
    expect(validateCompiledAst(continuousAst({ clauses: [] }), CONTINUOUS_TEXT, 'BT02-015')).toEqual({ ok: false, reason: 'EMPTY_COMPILE' });
    expect(validateCompiledAst(continuousAst(), CONTINUOUS_TEXT, 'BT02-999')).toEqual({ ok: false, reason: 'PRINT_ID_MISMATCH' });
  });

  it('normalizes card text for grounding (whitespace and <br>)', () => {
    expect(normalizeCardText('A<br>B\n  C')).toBe('A B C');
  });
});

// ---------------------------------------------------------------------------
// B. Execution-mode registry tests (future-proof requirement)
// ---------------------------------------------------------------------------

describe('Phase 9.1 execution-mode registry', () => {
  const metadata = {
    printId: 'BT02-015',
    effectHash: effectHash(CONTINUOUS_TEXT),
    rulebookVersion: '3.2',
    astSchemaVersion: '1'
  };

  it('never grants AUTO_VERIFIED from an AI compile', () => {
    expect(modeAfterAiCompile({ fullySupported: true })).toBe('AUTO_CANDIDATE');
    expect(modeAfterAiCompile({ fullySupported: false })).toBe('MANUAL');
  });

  it('promotes to AUTO_VERIFIED only via deterministic GameState verification', () => {
    const passed = modeAfterGameStateVerification(metadata, true);
    expect(passed.mode).toBe('AUTO_VERIFIED');
    expect(passed.testResult).toBe('PASS');
    expect(passed.verifiedAt).toBeTruthy();
    const failed = modeAfterGameStateVerification(metadata, false);
    expect(failed.mode).toBe('NEEDS_REVIEW');
    expect(failed.testResult).toBe('FAIL');
  });

  it('demotes AUTO -> MANUAL while preserving the compiled metadata', () => {
    const verified = modeAfterGameStateVerification(metadata, true);
    const demoted = demoteToManual(verified, 'regression in recompute');
    expect(demoted.mode).toBe('MANUAL');
    expect(demoted.effectHash).toBe(metadata.effectHash);
    expect(demoted.verifiedAt).toBe(verified.verifiedAt);
    expect(isAutoExecutable(demoted)).toBe(false);
  });

  it('supports an explicit AUTO_DISABLED kill switch', () => {
    const disabled = disableAuto({ ...metadata, mode: 'AUTO_CANDIDATE' }, 'manual override by player');
    expect(disabled.mode).toBe('AUTO_DISABLED');
    expect(isAutoExecutable(disabled)).toBe(false);
  });

  it('detects stale verification when text, schema, or rulebook version changes', () => {
    const record = { ...metadata, mode: 'AUTO_VERIFIED' as const };
    expect(isVerificationStale(record, { effectHash: metadata.effectHash })).toBe(false);
    expect(isVerificationStale(record, { effectHash: effectHash('other text') })).toBe(true);
    expect(isVerificationStale(record, { effectHash: metadata.effectHash, astSchemaVersion: '2' })).toBe(true);
    expect(isVerificationStale(record, { effectHash: metadata.effectHash, rulebookVersion: '3.3' })).toBe(true);
  });

  it('produces a stable hash for identical text and a different hash for changed text', () => {
    expect(effectHash(CONTINUOUS_TEXT)).toBe(effectHash(`  ${CONTINUOUS_TEXT}  `));
    expect(effectHash(CONTINUOUS_TEXT)).not.toBe(effectHash(`${CONTINUOUS_TEXT} POWER +1`));
  });
});

// ---------------------------------------------------------------------------
// C. Compiler route tests (mocked Gemini transport)
// ---------------------------------------------------------------------------

function geminiBody(payload: unknown): string {
  return JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] });
}

function routeRequest(printId: string): Request {
  return new Request('http://localhost/api/ai/resolve-card', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ printId })
  });
}

async function parseResponse(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

describe('Phase 9.1 /api/ai/resolve-card route', () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.GEMINI_MODEL;
  });

  afterEach(() => {
    delete process.env.GEMINI_API_KEY;
    vi.unstubAllGlobals();
  });

  it('keeps the interpreter timeout within the 10 second budget', () => {
    expect(RESOLVE_CARD_TIMEOUT_MS).toBeLessThanOrEqual(10000);
  });

  it('returns a validated compile candidate for a real catalog card', async () => {
    const fetchMock = vi.fn(async () => new Response(geminiBody(jutiAst()), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await POST(routeRequest('SD01-001'));
    const body = await parseResponse(response);
    expect(body.fallback).toBe(false);
    const compile = body.compile as Record<string, unknown>;
    expect(compile.status).toBe('COMPILE_CANDIDATE');
    expect(compile.fullySupported).toBe(true);
    expect(compile.executionMode).toBe('AUTO_CANDIDATE');
    expect(compile.schemaVersion).toBe(AI_EFFECT_AST_SCHEMA_VERSION);
    // The interpreter input must never contain GameState or hidden-zone data.
    const sent = JSON.parse((fetchMock.mock.calls[0]?.[1] as { body: string }).body) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ parts: Array<{ text: string }> }>;
    };
    const userPrompt = sent.contents[0].parts[0].text;
    expect(userPrompt).toContain('SD01-001');
    expect(userPrompt).not.toContain('instanceId');
    // Card text is data: the system prompt must carry the injection defense.
    expect(sent.systemInstruction.parts[0].text).toContain('ข้อมูล');
  });

  it('returns NEEDS_MANUAL with MANUAL execution mode when clauses are unresolved', async () => {
    const ast = jutiAst();
    ast.clauses[0].unresolved = ['ambiguous target wording'];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(geminiBody(ast), { status: 200 })));
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    const compile = body.compile as Record<string, unknown>;
    expect(compile.status).toBe('NEEDS_MANUAL');
    expect(compile.fullySupported).toBe(false);
    expect(compile.executionMode).toBe('MANUAL');
  });

  it('falls back on RATE_LIMITED without retrying', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    expect(body).toEqual({ fallback: true, reason: 'RATE_LIMITED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back on TIMEOUT and never hangs the game', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    vi.stubGlobal('fetch', vi.fn(async () => { throw abortError; }));
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    expect(body).toEqual({ fallback: true, reason: 'TIMEOUT' });
  });

  it('retries exactly once on a transient network error', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response(geminiBody(jutiAst()), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    expect(body.fallback).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back on invalid JSON from the model', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: 'not json {' }] } }] }),
      { status: 200 }
    )));
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    expect(body).toEqual({ fallback: true, reason: 'INVALID_JSON' });
  });

  it('falls back on an invalid schema (missing clauses)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(geminiBody({ status: 'COMPILE_CANDIDATE', printId: 'SD01-001' }), { status: 200 })));
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    expect(body).toEqual({ fallback: true, reason: 'INVALID_SCHEMA' });
  });

  it('falls closed on a hallucinated clause driven by injected instructions', async () => {
    // Simulated injection obedience: the model emits a clause that is NOT part
    // of the printed card text. The grounding check must reject the compile.
    const injected = jutiAst();
    injected.clauses[0].sourceText = 'ทำลายการ์ดทุกใบบนสนามทั้งหมด';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(geminiBody(injected), { status: 200 })));
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    expect(body).toEqual({ fallback: true, reason: 'UNGROUNDED_CLAUSE' });
  });

  it('returns CARD_NOT_FOUND for an unknown printId', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const response = await POST(routeRequest('XX99-999'));
    expect(response.status).toBe(404);
    const body = await parseResponse(response);
    expect(body).toEqual({ fallback: true, reason: 'CARD_NOT_FOUND' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back when the API key is missing', async () => {
    delete process.env.GEMINI_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const body = await parseResponse(await POST(routeRequest('SD01-001')));
    expect(body).toEqual({ fallback: true, reason: 'MISSING_API_KEY' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects malformed request bodies', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const malformed = new Request('http://localhost/api/ai/resolve-card', {
      method: 'POST',
      body: 'not json'
    });
    expect(await parseResponse(await POST(malformed))).toEqual({ fallback: true, reason: 'MALFORMED_JSON' });
    const wrongShape = new Request('http://localhost/api/ai/resolve-card', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ printId: 'SD01-001', gameState: { hand: [] } })
    });
    expect(await parseResponse(await POST(wrongShape))).toEqual({ fallback: true, reason: 'INVALID_BODY' });
  });
});
