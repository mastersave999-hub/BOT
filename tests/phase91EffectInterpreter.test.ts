import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cardCatalog from '../cards_clean.json';
import {
  AI_EFFECT_AST_SCHEMA_VERSION,
  aiEffectAstSchema,
  checkSemanticCompleteness,
  normalizeCardText,
  stripReminderText,
  validateCompiledAst,
  type AiEffectAst,
  type AiEffectClause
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
import { classifyCard } from '../src/engine/hybridMode.js';
import type { Card } from '../src/engine/types.js';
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

// ---------------------------------------------------------------------------
// D. Phase 11.1 — Semantic Completeness Gate regression tests (12 cases)
// ---------------------------------------------------------------------------

function makeGateClause(overrides: Partial<AiEffectClause> & { sourceText: string }): AiEffectClause {
  return {
    conditions: [],
    effects: [],
    continuousEffects: [],
    unresolved: [],
    ...overrides
  } as AiEffectClause;
}

function makeGateAst(printId: string, clauses: AiEffectClause[], unsupportedReasons: string[] = []): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId,
    clauses,
    unsupportedReasons
  };
}

describe('Phase 11.1 Semantic Completeness Gate', () => {
  // 1. Multi-effect card where AI omits the second effect
  it('1. rejects multi-effect cards when AI silently omits the second effect (draw + destroy -> only draw)', () => {
    const cardText = 'จั่วการ์ด 1 ใบ และทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ';

    // Case 1a: AI quotes the full text but only emits draw_self(1) with unresolved: []
    const omittedActionAst = makeGateAst('GATE-001', [
      makeGateClause({
        sourceText: cardText,
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    const res1 = validateCompiledAst(omittedActionAst, cardText, 'GATE-001');
    expect(res1).toEqual({ ok: false, reason: 'INCOMPLETE_TRANSLATION' });
    expect(res1.ast?.fullySupported).not.toBe(true);

    // Case 1b: AI truncates sourceText to only the first half to bypass clause-body checks
    const truncatedClauseAst = makeGateAst('GATE-001', [
      makeGateClause({
        sourceText: 'จั่วการ์ด 1 ใบ',
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    const res2 = validateCompiledAst(truncatedClauseAst, cardText, 'GATE-001');
    expect(res2).toEqual({ ok: false, reason: 'INCOMPLETE_TRANSLATION' });
    expect(res2.ast?.fullySupported).not.toBe(true);

    // Case 1c: Multi-line card where AI drops the entire second clause
    const twoClauseText = 'จุติ : จั่วการ์ด 1 ใบ\nคำสั่งเสีย : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ';
    const missingSecondLineAst = makeGateAst('GATE-001', [
      makeGateClause({
        sourceText: 'จุติ : จั่วการ์ด 1 ใบ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(missingSecondLineAst, twoClauseText, 'GATE-001')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });
  });

  // 2. Missing destruction effect + false-positive protection for negation/trigger wording
  it('2. rejects missing destruction effects while avoiding false positives on negation and destroy-trigger phrases', () => {
    // True positive: real destruction omitted (only power debuff emitted)
    const destroyText = 'เลือก Avatar ฝ่ายตรงข้าม 1 ใบ POWER -2 จนจบเทิร์น และทำลาย Construct ฝ่ายตรงข้าม 1 ใบ';
    const missingDestroyAst = makeGateAst('GATE-002', [
      makeGateClause({
        sourceText: destroyText,
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'modify_power', amount: -2, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]);
    expect(validateCompiledAst(missingDestroyAst, destroyText, 'GATE-002')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // Negative test 2a: "ไม่ถูกทำลายจากการต่อสู้" must NOT falsely require destroy_avatar
    const shieldText = 'ต่อเนื่อง : Avatar ใบนี้ไม่ถูกทำลายจากการต่อสู้';
    const shieldAst = makeGateAst('GATE-002B', [
      makeGateClause({
        sourceText: shieldText,
        timing: { mode: 'CONTINUOUS' },
        effects: [{ kind: 'grant_destruction_shield', target: 'source_avatar' }]
      })
    ]);
    const shieldResult = validateCompiledAst(shieldAst, shieldText, 'GATE-002B');
    expect(shieldResult.ok).toBe(true);
    expect(shieldResult.ast?.fullySupported).toBe(true);

    // Negative test 2b: "เมื่อ Avatar ใบอื่นถูกทำลาย" trigger must NOT falsely require destroy_avatar
    const destroyTriggerText = 'เมื่อ Avatar ใบอื่นถูกทำลาย : จั่วการ์ด 1 ใบ';
    const destroyTriggerAst = makeGateAst('GATE-002C', [
      makeGateClause({
        sourceText: destroyTriggerText,
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    const triggerResult = validateCompiledAst(destroyTriggerAst, destroyTriggerText, 'GATE-002C');
    expect(triggerResult.ok).toBe(true);
    expect(triggerResult.ast?.fullySupported).toBe(true);
  });

  // 3. Missing exile ("เนรเทศ" / มิติมืด) effect
  it('3. rejects missing exile (เนรเทศ / มิติมืด) effects', () => {
    const banishText = 'จั่วการ์ด 1 ใบ และเนรเทศ Avatar ฝ่ายตรงข้าม 1 ใบ';
    const omittedBanishAst = makeGateAst('GATE-003', [
      makeGateClause({
        sourceText: banishText,
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(omittedBanishAst, banishText, 'GATE-003')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    const darkDimText = 'ส่ง Avatar ฝ่ายตรงข้าม 1 ใบไปยังมิติมืด';
    const wrongActionAst = makeGateAst('GATE-003B', [
      makeGateClause({
        sourceText: darkDimText,
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]);
    expect(validateCompiledAst(wrongActionAst, darkDimText, 'GATE-003B')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });
  });

  // 4. Missing Cost (pre-colon per Rulebook v3.2)
  it('4. rejects missing or mismatched pre-colon Cost clauses (Rulebook v3.2)', () => {
    const discardCostText = 'ทิ้งการ์ดบนมือ 1 ใบ : จั่วการ์ด 2 ใบ';
    const missingCostAst = makeGateAst('GATE-004', [
      makeGateClause({
        sourceText: discardCostText,
        effects: [{ kind: 'draw_self', count: 2 }]
      })
    ]);
    expect(validateCompiledAst(missingCostAst, discardCostText, 'GATE-004')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    const sacrificeCostText = 'เซ่นไหว้ Avatar ฝ่ายเรา 1 ใบ : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ';
    const wrongCostKindAst = makeGateAst('GATE-004B', [
      makeGateClause({
        sourceText: sacrificeCostText,
        cost: { kind: 'discard_from_hand', count: 1 },
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]);
    expect(validateCompiledAst(wrongCostKindAst, sacrificeCostText, 'GATE-004B')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // Complete cost passes
    const validCostAst = makeGateAst('GATE-004', [
      makeGateClause({
        sourceText: discardCostText,
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{ kind: 'draw_self', count: 2 }]
      })
    ]);
    const validCostResult = validateCompiledAst(validCostAst, discardCostText, 'GATE-004');
    expect(validCostResult.ok).toBe(true);
    expect(validCostResult.ast?.fullySupported).toBe(true);
  });

  // 5. Missing Condition ("ถ้า..." / "หาก...")
  it('5. rejects missing or mismatched conditions (ถ้า... / หาก...)', () => {
    const hellCondText = 'ถ้าในนรกฝ่ายเรามี Avatar ตั้งแต่ 3 ใบขึ้นไป : จั่วการ์ด 2 ใบ';
    const missingCondAst = makeGateAst('GATE-005', [
      makeGateClause({
        sourceText: hellCondText,
        conditions: [],
        effects: [{ kind: 'draw_self', count: 2 }]
      })
    ]);
    expect(validateCompiledAst(missingCondAst, hellCondText, 'GATE-005')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    const criticalCondText = 'หากเราอยู่ในสถานะ Critical : เลือก Avatar ฝ่ายเรา 1 ใบ POWER +3 จนจบเทิร์น';
    const missingCriticalAst = makeGateAst('GATE-005B', [
      makeGateClause({
        sourceText: criticalCondText,
        conditions: [],
        selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'modify_power', amount: 3, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]);
    expect(validateCompiledAst(missingCriticalAst, criticalCondText, 'GATE-005B')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // Properly represented condition passes
    const validCondAst = makeGateAst('GATE-005', [
      makeGateClause({
        sourceText: hellCondText,
        conditions: [{ kind: 'hell_count', controller: 'self', minimum: 3, cardType: 'Avatar' }],
        effects: [{ kind: 'draw_self', count: 2 }]
      })
    ]);
    const validCondResult = validateCompiledAst(validCondAst, hellCondText, 'GATE-005');
    expect(validCondResult.ok).toBe(true);
    expect(validCondResult.ast?.fullySupported).toBe(true);
  });

  // 6. Missing Target restrictions (Cost cap, Symbol/Color filter, and non-{only})
  it('6. rejects omitted target restrictions (Cost cap, Symbol, Color, and non-{only} exclusions)', () => {
    // 6a: Missing Cost cap
    const costCapText = 'ทำลาย Avatar ฝ่ายตรงข้ามที่มี Cost 3 หรือต่ำกว่า 1 ใบ';
    const missingCostCapAst = makeGateAst('GATE-006A', [
      makeGateClause({
        sourceText: costCapText,
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]);
    expect(validateCompiledAst(missingCostCapAst, costCapText, 'GATE-006A')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 6b: Missing Symbol filter
    const symbolText = 'ค้นหา Avatar {symbol ตำรวจ} 1 ใบจาก Deck ขึ้นมือ';
    const missingSymbolAst = makeGateAst('GATE-006B', [
      makeGateClause({
        sourceText: symbolText,
        effects: [{ kind: 'search_deck', cardType: 'Avatar', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(missingSymbolAst, symbolText, 'GATE-006B')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 6c: Missing Color filter
    const colorText = 'ค้นหา Avatar สีฟ้า 1 ใบจาก Deck ขึ้นมือ';
    const missingColorAst = makeGateAst('GATE-006C', [
      makeGateClause({
        sourceText: colorText,
        effects: [{ kind: 'search_deck', cardType: 'Avatar', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(missingColorAst, colorText, 'GATE-006C')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 6d: Unrepresented non-{only} exclusion silently dropped -> rejected with INCOMPLETE_TRANSLATION
    const nonOnlyText = 'นำ Avatar Cost 5 หรือต่ำกว่า จากนรกฝ่ายเรา ขึ้นมือ 1 ใบ ยกเว้นการ์ด {only}';
    const silentNonOnlyAst = makeGateAst('GATE-006D', [
      makeGateClause({
        sourceText: nonOnlyText,
        effects: [{ kind: 'recover_from_hell', cardType: 'Avatar', costAtMost: 5, count: 1, destination: 'hand' }]
      })
    ]);
    expect(validateCompiledAst(silentNonOnlyAst, nonOnlyText, 'GATE-006D')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 6e: Same non-{only} card explicitly surfacing unresolved -> downgraded safely to NEEDS_MANUAL (fullySupported: false)
    const explicitUnresolvedAst = makeGateAst('GATE-006D', [
      makeGateClause({
        sourceText: nonOnlyText,
        effects: [{ kind: 'recover_from_hell', cardType: 'Avatar', costAtMost: 5, count: 1, destination: 'hand' }],
        unresolved: ['ยกเว้นการ์ด {only} ยังไม่รองรับในตัวกรอง AST']
      })
    ]);
    const manualRes = validateCompiledAst(explicitUnresolvedAst, nonOnlyText, 'GATE-006D');
    expect(manualRes.ok).toBe(true);
    expect(manualRes.ast?.status).toBe('NEEDS_MANUAL');
    expect(manualRes.ast?.fullySupported).toBe(false);
  });

  // 7. Incorrect Timing / Trigger mismatch
  it('7. rejects incorrect timing, trigger event, once-per-turn, or phase restrictions', () => {
    // 7a: คำสั่งเสีย mapped to ATTACK_DECLARED
    const lastWordText = 'คำสั่งเสีย : จั่วการ์ด 1 ใบ';
    const wrongTriggerAst = makeGateAst('GATE-007A', [
      makeGateClause({
        sourceText: lastWordText,
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(wrongTriggerAst, lastWordText, 'GATE-007A')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 7b: เทิร์นละครั้ง สั่งใช้ missing ONCE_PER_TURN
    const optActivatedText = 'เทิร์นละครั้ง สั่งใช้ : จั่วการ์ด 1 ใบ';
    const missingOptAst = makeGateAst('GATE-007B', [
      makeGateClause({
        sourceText: optActivatedText,
        timing: { mode: 'ACTIVATED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(missingOptAst, optActivatedText, 'GATE-007B')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 7c: Explicit phase restriction omitted
    const phaseText = 'เทิร์นละครั้ง สั่งใช้ ในช่วง Main Phase : จั่วการ์ด 1 ใบ';
    const missingPhaseAst = makeGateAst('GATE-007C', [
      makeGateClause({
        sourceText: phaseText,
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(missingPhaseAst, phaseText, 'GATE-007C')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });
  });

  // 8. Missing or wrong Duration
  it('8. rejects missing, mismatched, or silently downgraded durations', () => {
    // 8a: จนจบเทิร์น mapped to PERMANENT
    const eotText = 'เลือก Avatar ฝ่ายเรา 1 ใบ POWER +3 จนจบเทิร์น';
    const wrongPermanentAst = makeGateAst('GATE-008A', [
      makeGateClause({
        sourceText: eotText,
        selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'modify_power', amount: 3, target: 'selected_avatar', duration: 'PERMANENT' }]
      })
    ]);
    expect(validateCompiledAst(wrongPermanentAst, eotText, 'GATE-008A')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 8b: จนจบการต่อสู้ mapped to END_OF_TURN
    const eobText = 'เมื่อโจมตี : Avatar ใบนี้ POWER +2 จนจบการต่อสู้';
    const wrongEobAst = makeGateAst('GATE-008B', [
      makeGateClause({
        sourceText: eobText,
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'modify_power', amount: 2, target: 'source_avatar', duration: 'END_OF_TURN' }]
      })
    ]);
    expect(validateCompiledAst(wrongEobAst, eobText, 'GATE-008B')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 8c: จนถึง Draw Phase ถัดไป mapped to END_OF_TURN
    const nextDrawText = 'เลือก Avatar ฝ่ายตรงข้าม 1 ใบ POWER -2 จนถึง Draw Phase ถัดไป';
    const wrongNextDrawAst = makeGateAst('GATE-008C', [
      makeGateClause({
        sourceText: nextDrawText,
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'modify_power', amount: -2, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]);
    expect(validateCompiledAst(wrongNextDrawAst, nextDrawText, 'GATE-008C')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // 8d: Unsupported opponent-next-turn duration silently downgraded to END_OF_TURN
    const oppNextTurnText = 'เลือก Avatar ฝ่ายเรา 1 ใบ POWER +2 จนจบเทิร์นถัดไปของฝ่ายตรงข้าม';
    const downgradedDurationAst = makeGateAst('GATE-008D', [
      makeGateClause({
        sourceText: oppNextTurnText,
        selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'modify_power', amount: 2, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]);
    expect(validateCompiledAst(downgradedDurationAst, oppNextTurnText, 'GATE-008D')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });
  });

  // 9. Incorrect effect sequence / broken dependency order
  it('9. rejects reversed effect sequences and out-of-order clauses', () => {
    // 9a: Intra-clause reversed effect sequence
    const seqText = 'จั่วการ์ด 2 ใบ จากนั้น ทิ้งการ์ดบนมือ 1 ใบ';
    const reversedEffectAst = makeGateAst('GATE-009A', [
      makeGateClause({
        sourceText: seqText,
        effects: [
          { kind: 'discard_cards', player: 'self', count: 1 },
          { kind: 'draw_self', count: 2 }
        ]
      })
    ]);
    expect(validateCompiledAst(reversedEffectAst, seqText, 'GATE-009A')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });

    // Correct sequence passes
    const orderedEffectAst = makeGateAst('GATE-009A', [
      makeGateClause({
        sourceText: seqText,
        effects: [
          { kind: 'draw_self', count: 2 },
          { kind: 'discard_cards', player: 'self', count: 1 }
        ]
      })
    ]);
    expect(validateCompiledAst(orderedEffectAst, seqText, 'GATE-009A').ok).toBe(true);

    // 9b: Cross-clause reversed order
    const multiLineText = 'จุติ : จั่วการ์ด 1 ใบ\nคำสั่งเสีย : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ';
    const reversedClausesAst = makeGateAst('GATE-009B', [
      makeGateClause({
        sourceText: 'คำสั่งเสีย : ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      }),
      makeGateClause({
        sourceText: 'จุติ : จั่วการ์ด 1 ใบ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(reversedClausesAst, multiLineText, 'GATE-009B')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });
  });

  // 10. Valid single-effect and multi-effect Thai ASTs (including (...) reminder text)
  it('10. accepts valid single-effect and multi-effect Thai ASTs including parenthetical reminder text', () => {
    expect(stripReminderText(JUTI_TEXT)).toBe('จุติ : เลือก Avatar 1 ใบ POWER -4 จนจบเทิร์น');

    // Single-effect with parenthetical reminder text
    const singleRes = validateCompiledAst(jutiAst(), JUTI_TEXT, 'SD01-001');
    expect(singleRes.ok).toBe(true);
    expect(singleRes.ast?.fullySupported).toBe(true);

    // Multi-effect single clause with cost + target restriction + duration + reminder text
    const complexText =
      'จุติ (เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) ทิ้งการ์ดบนมือ 1 ใบ : จั่วการ์ด 1 ใบ และทำลาย Avatar ฝ่ายตรงข้ามที่มี Cost 3 หรือต่ำกว่า 1 ใบ';
    const complexAst = makeGateAst('GATE-010A', [
      makeGateClause({
        sourceText: complexText,
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        cost: { kind: 'discard_from_hand', count: 1 },
        selector: {
          controller: 'opponent',
          cardTypes: ['Avatar'],
          zones: ['บนสนาม'],
          cost: { comparison: 'at_most', value: 3 }
        },
        effects: [
          { kind: 'draw_self', count: 1 },
          { kind: 'destroy_avatar', target: 'selected_avatar' }
        ]
      })
    ]);
    const complexRes = validateCompiledAst(complexAst, complexText, 'GATE-010A');
    expect(complexRes.ok).toBe(true);
    expect(complexRes.ast?.fullySupported).toBe(true);
    expect(checkSemanticCompleteness(complexAst, complexText)).toEqual({ complete: true, issues: [] });

    // Multi-clause card with ธรณีสูบ reminder text
    const millReminderText =
      'จุติ (เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) : ธรณีสูบ (ส่งการ์ดใบบนสุดจาก Deck ตกนรก) 2 ใบ\nคำสั่งเสีย : ค้นหา Avatar {symbol ตำรวจ} สีฟ้า 1 ใบจาก Deck ขึ้นมือ';
    const multiClauseAst = makeGateAst('GATE-010B', [
      makeGateClause({
        sourceText: 'จุติ (เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) : ธรณีสูบ (ส่งการ์ดใบบนสุดจาก Deck ตกนรก) 2 ใบ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'mill_self', count: 2 }]
      }),
      makeGateClause({
        sourceText: 'คำสั่งเสีย : ค้นหา Avatar {symbol ตำรวจ} สีฟ้า 1 ใบจาก Deck ขึ้นมือ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'search_deck', cardType: 'Avatar', symbol: 'ตำรวจ', color: 'สีฟ้า', count: 1 }]
      })
    ]);
    const multiRes = validateCompiledAst(multiClauseAst, millReminderText, 'GATE-010B');
    expect(multiRes.ok).toBe(true);
    expect(multiRes.ast?.fullySupported).toBe(true);
  });

  // 11. Existing VERIFIED_WORKING cards remain unaffected
  it('11. keeps existing VERIFIED_WORKING catalog cards unaffected', () => {
    const catalog = cardCatalog as unknown as Card[];
    const verifiedIds = ['SD01-001', 'SD01-002', 'SD01-003', 'SD01-004', 'SD01-005'];
    for (const printId of verifiedIds) {
      const card = catalog.find(item => item.printId === printId);
      expect(card).toBeDefined();
      expect(classifyCard(card!).status).toBe('VERIFIED_WORKING');
    }
  });

  // 12. Existing deterministic validation & route fail-closed propagation for INCOMPLETE_TRANSLATION
  it('12. propagates INCOMPLETE_TRANSLATION fail-closed through /api/ai/resolve-card without granting AUTO_CANDIDATE', async () => {
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.GEMINI_MODEL;
    try {
      // SD01-001 printed text has POWER -4 จนจบเทิร์น; simulate AI returning wrong duration (PERMANENT) with unresolved: []
      const incompleteSd01 = jutiAst();
      incompleteSd01.clauses[0].effects = [
        { kind: 'modify_power', amount: -4, target: 'selected_avatar', duration: 'PERMANENT' }
      ];
      vi.stubGlobal('fetch', vi.fn(async () => new Response(geminiBody(incompleteSd01), { status: 200 })));
      const body = await parseResponse(await POST(routeRequest('SD01-001')));
      expect(body).toEqual({ fallback: true, reason: 'INCOMPLETE_TRANSLATION' });
    } finally {
      delete process.env.GEMINI_API_KEY;
      vi.unstubAllGlobals();
    }
  });

  // 13. Phase 12.1: Passive Trigger-Header ธรณีสูบ is DECK_MILLED timing, NOT a Mill Cost
  it('13. accepts passive DECK_MILLED trigger headers without a mill Cost and rejects missing DECK_MILLED timing', () => {
    // BT01-015 real printed text
    const bt01015Text = 'เมื่อการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ(การ์ดตกนรกจาก Deck) : ทั้งสองฝ่าย ธรณีสูบ 2ใบ';
    const bt01015Ast = makeGateAst('BT01-015', [
      makeGateClause({
        sourceText: bt01015Text,
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [
          { kind: 'mill_cards', player: 'self', count: 2 },
          { kind: 'mill_cards', player: 'opponent', count: 2 }
        ]
      })
    ]);
    expect(checkSemanticCompleteness(bt01015Ast, bt01015Text)).toEqual({ complete: true, issues: [] });
    const bt01015Res = validateCompiledAst(bt01015Ast, bt01015Text, 'BT01-015');
    expect(bt01015Res.ok).toBe(true);
    expect(bt01015Res.ast?.fullySupported).toBe(true);

    // BT01-018 real printed text
    const bt01018Text = 'เมื่อการ์ดใบนี้ตกนรกด้วยผลของ ธรณีสูบ(การ์ดตกนรกจาก Deck) : นำการ์ดใบนี้กลับ Deck แล้วสับ';
    const bt01018Ast = makeGateAst('BT01-018', [
      makeGateClause({
        sourceText: bt01018Text,
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'return_to_deck', target: 'source_card', count: 1, position: 'shuffle' }]
      })
    ]);
    expect(checkSemanticCompleteness(bt01018Ast, bt01018Text)).toEqual({ complete: true, issues: [] });
    expect(validateCompiledAst(bt01018Ast, bt01018Text, 'BT01-018').ok).toBe(true);

    // CC02-014 real printed text
    const cc02014Text = 'อัตโนมัติ เทิร์นละครั้ง เมื่อมีการ ธรณีสูบ : จั่วการ์ด 1 ใบ';
    const cc02014Ast = makeGateAst('CC02-014', [
      makeGateClause({
        sourceText: cc02014Text,
        timing: { mode: 'AUTOMATIC', frequency: 'ONCE_PER_TURN', event: 'DECK_MILLED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(checkSemanticCompleteness(cc02014Ast, cc02014Text)).toEqual({ complete: true, issues: [] });
    expect(validateCompiledAst(cc02014Ast, cc02014Text, 'CC02-014').ok).toBe(true);

    // Fail-closed: if the AI drops DECK_MILLED timing on BT01-015 / BT01-018 / CC02-014, reject with INCOMPLETE_TRANSLATION
    const missingTimingAst = makeGateAst('BT01-015', [
      makeGateClause({
        sourceText: bt01015Text,
        timing: undefined,
        effects: [
          { kind: 'mill_cards', player: 'self', count: 2 },
          { kind: 'mill_cards', player: 'opponent', count: 2 }
        ]
      })
    ]);
    const timingCheck = checkSemanticCompleteness(missingTimingAst, bt01015Text);
    expect(timingCheck.complete).toBe(false);
    expect(timingCheck.issues.some(i => i.includes('TIMING_MISSING_MILL_TRIGGER'))).toBe(true);
    expect(validateCompiledAst(missingTimingAst, bt01015Text, 'BT01-015')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });
  });

  // 14. Phase 12.1: Genuine Mill Costs before ":" MUST remain strictly enforced (100% fail-closed)
  it('14. strictly enforces genuine active Mill Costs before ":" and rejects omitted mill Cost with INCOMPLETE_TRANSLATION', () => {
    const millCostCases = [
      {
        id: 'MILL-COST-1',
        text: 'ธรณีสูบ 3 ใบ : จั่วการ์ด 1 ใบ',
        timing: undefined,
        millCount: 3,
        effect: { kind: 'draw_self' as const, count: 1 }
      },
      {
        id: 'MILL-COST-2',
        text: 'ทำการธรณีสูบ 2 ใบ : จั่วการ์ด 1 ใบ',
        timing: undefined,
        millCount: 2,
        effect: { kind: 'draw_self' as const, count: 1 }
      },
      {
        id: 'MILL-COST-3',
        text: 'จุติ ธรณีสูบ 9 ใบ : จั่วการ์ด 2 ใบ',
        timing: { mode: 'AUTOMATIC' as const, event: 'AVATAR_SUMMONED' as const, eventSubject: 'SOURCE' as const },
        millCount: 9,
        effect: { kind: 'draw_self' as const, count: 2 }
      },
      {
        id: 'BT06-063',
        text: 'เทิร์นละครั้ง สั่งใช้ ธรณีสูบ 2 ใบ : เลือก Avatar "เทพธิดาแห่งวัลฮัลลา" 1 ใบ ในนรกฝ่ายเรานำกลับขึ้นมือ',
        timing: { mode: 'ACTIVATED' as const, frequency: 'ONCE_PER_TURN' as const },
        millCount: 2,
        effect: {
          kind: 'recover_from_hell' as const,
          cardType: 'Avatar' as const,
          name: { kind: 'quoted-word' as const, value: 'เทพธิดาแห่งวัลฮัลลา', matching: 'DELIMITED_WORD_SEQUENCE' as const },
          count: 1,
          destination: 'hand' as const
        }
      },
      {
        id: 'MILL-COST-5',
        text: 'เมื่อโจมตี ธรณีสูบ 1 ใบ : จั่วการ์ด 1 ใบ',
        timing: { mode: 'AUTOMATIC' as const, event: 'ATTACK_DECLARED' as const, eventSubject: 'SOURCE' as const },
        millCount: 1,
        effect: { kind: 'draw_self' as const, count: 1 }
      }
    ];

    for (const tc of millCostCases) {
      // Omitting cost -> MUST fail closed with INCOMPLETE_TRANSLATION
      const missingCostAst = makeGateAst(tc.id, [
        makeGateClause({
          sourceText: tc.text,
          timing: tc.timing,
          cost: undefined,
          effects: [tc.effect]
        })
      ]);
      const checkMissing = checkSemanticCompleteness(missingCostAst, tc.text);
      expect(checkMissing.complete, `${tc.id} should fail without mill cost`).toBe(false);
      expect(checkMissing.issues.some(i => i.includes('MISSING_OR_MISMATCHED_COST:mill'))).toBe(true);
      expect(validateCompiledAst(missingCostAst, tc.text, tc.id)).toEqual({
        ok: false,
        reason: 'INCOMPLETE_TRANSLATION'
      });

      // Providing cost.kind === 'mill' -> MUST pass
      const validCostAst = makeGateAst(tc.id, [
        makeGateClause({
          sourceText: tc.text,
          timing: tc.timing,
          cost: { kind: 'mill', count: tc.millCount },
          effects: [tc.effect]
        })
      ]);
      const checkValid = checkSemanticCompleteness(validCostAst, tc.text);
      expect(checkValid, `${tc.id} should pass with mill cost`).toEqual({ complete: true, issues: [] });
      expect(validateCompiledAst(validCostAst, tc.text, tc.id).ok).toBe(true);
    }
  });

  // 15. Phase 12.1: Hell recovery wording ("ในนรกเรา นำกลับขึ้นมือ") maps cleanly to recover_from_hell without weakening field bounce checks
  it('15. disambiguates Hell recovery phrasing from field bounce without weakening bounce detection', () => {
    const bt01013Text = 'คำสั่งเสีย (เมื่อAvatarใบนี้ถูกทำลาย) : เลือก Avatar {symbol สัตว์} Cost ไม่เกิน 4 ในนรกเรา นำกลับขึ้นมือ';
    const bt01013Ast = makeGateAst('BT01-013', [
      makeGateClause({
        sourceText: bt01013Text,
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
        effects: [
          {
            kind: 'recover_from_hell',
            cardType: 'Avatar',
            symbol: 'สัตว์',
            costAtMost: 4,
            count: 1,
            destination: 'hand'
          }
        ]
      })
    ]);
    expect(checkSemanticCompleteness(bt01013Ast, bt01013Text)).toEqual({ complete: true, issues: [] });
    expect(validateCompiledAst(bt01013Ast, bt01013Text, 'BT01-013').ok).toBe(true);

    // Genuine field bounce STILL requires bounce_avatar / return_to_hand
    const bounceText = 'เลือก Avatar บนสนามฝ่ายตรงข้าม 1 ใบ นำกลับขึ้นมือ';
    const missingBounceAst = makeGateAst('BOUNCE-ONLY', [
      makeGateClause({
        sourceText: bounceText,
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]);
    expect(validateCompiledAst(missingBounceAst, bounceText, 'BOUNCE-ONLY')).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRANSLATION'
    });
  });
});

