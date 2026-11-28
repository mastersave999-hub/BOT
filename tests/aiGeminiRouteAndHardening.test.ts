import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types.js';
import { POST } from '../src/app/api/ai/decide/route.js';
import { buildAiContext } from '../src/engine/ai/aiContextBuilder.js';
import { runAiTurnStepWithBrain, resetAiBrainQuota } from '../src/engine/ai/aiBrain.js';

// ---------------------------------------------------------------------------
// Test state helpers (mirroring tests/aiDriverAndContext.test.ts)
// ---------------------------------------------------------------------------

interface CardOptions {
  type?: Card['type'];
  subtype?: Card['subtype'];
  cost?: number;
  gem?: number;
  gemColor?: string | null;
  color?: string;
  power?: number;
  mainEffect?: string;
  name?: string;
}

function makeCard(instanceId: string, options: CardOptions = {}): CardInstance {
  const color = options.color ?? 'แดง';
  return {
    instanceId,
    ownerId: 'p2',
    controllerId: 'p2',
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    card: {
      printId: instanceId,
      name: options.name ?? instanceId,
      type: options.type ?? 'Magic',
      subtype: options.subtype ?? null,
      soi: 1,
      cost: options.cost ?? 0,
      gem: options.gem ?? 0,
      gemColor: options.gemColor === undefined ? color : options.gemColor,
      power: options.power ?? 0,
      symbol: null,
      color,
      rarity: 'C',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      mainEffect: options.mainEffect ?? '',
      imageUrl: 'https://cdn.bottcg.com/cards/test.png'
    }
  };
}

function makePlayer(id: string, name: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat: id === 'p1' ? 0 : 1,
    deck: [],
    hand: [],
    lifeDeck: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...overrides
  };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  const p1 = overrides.players?.p1 ?? makePlayer('p1', 'Human');
  const p2 = overrides.players?.p2 ?? makePlayer('p2', 'Bot');
  return {
    id: 'game-ai',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 1,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 1,
    players: { p1, p2 },
    landMagicZone: null,
    eventLog: [],
    stateRevision: 0,
    ...overrides
  };
}

const AI = 'p2';

/** A MAIN-phase state where the AI can summon an Avatar (Cost 2) or pass. */
function makeSummonState(): GameState {
  const avatar = makeCard('avatar-1', { type: 'Avatar', cost: 2, power: 5, name: 'นักดาบแดง' });
  const gemA = makeCard('gem-1', { gem: 1, gemColor: 'แดง', name: 'GEM แดง 1' });
  const gemB = makeCard('gem-2', { gem: 1, gemColor: 'แดง', name: 'GEM แดง 2' });
  const wrongGem = makeCard('gem-blue', { gem: 3, gemColor: 'ฟ้า', color: 'ฟ้า', name: 'GEM ฟ้า' });
  return makeState({
    players: {
      p1: makePlayer('p1', 'Human'),
      p2: makePlayer('p2', 'Bot', { hand: [avatar, gemA, gemB, wrongGem] })
    }
  });
}

// ---------------------------------------------------------------------------
// Gemini fetch mocking helpers
// ---------------------------------------------------------------------------

function geminiBody(decision: unknown): string {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify(decision) }] } }]
  });
}

/** Gemini payload whose text part is raw (already-shaped) model output. */
function geminiRawTextBody(text: string): string {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text }] } }]
  });
}

function okResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

function makeRouteRequest(payload: unknown): Request {
  return new Request('http://localhost/api/ai/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload)
  });
}

async function extractJson(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

const VALID_DECISION = {
  reasoning: 'อัญเชิญ Avatar เพื่อเตรียมบุกเทิร์นนี้',
  actionId: 'SUMMON:avatar-1',
  gemPaymentIds: ['gem-1', 'gem-2']
};

beforeEach(() => {
  resetAiBrainQuota();
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.GEMINI_MODEL;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.GEMINI_API_KEY;
});

// ---------------------------------------------------------------------------
// /api/ai/decide route
// ---------------------------------------------------------------------------

describe('POST /api/ai/decide', () => {
  it('returns a structured decision for a valid context and legal actionId', async () => {
    const fetchMock = vi.fn(async () => okResponse(geminiBody(VALID_DECISION)));
    vi.stubGlobal('fetch', fetchMock);
    const context = buildAiContext(makeSummonState(), AI);

    const response = await POST(makeRouteRequest(context));
    const body = await extractJson(response);

    expect(response.status).toBe(200);
    expect(body.fallback).toBe(false);
    expect(body.decision).toEqual(VALID_DECISION);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentBody = JSON.parse(String(init.body));
    expect(sentBody.generationConfig.responseSchema.properties.actionId).toBeDefined();
    expect(sentBody.systemInstruction.parts[0].text).toContain('v3.2');
  });

  it('falls back cleanly when GEMINI_API_KEY is missing', async () => {
    delete process.env.GEMINI_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(makeRouteRequest(buildAiContext(makeSummonState(), AI)));
    const body = await extractJson(response);

    expect(response.status).toBe(200);
    expect(body).toEqual({ fallback: true, reason: 'MISSING_API_KEY' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects malformed payloads with 400', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const response = await POST(makeRouteRequest('{not json'));
    expect(response.status).toBe(400);
    const body = await extractJson(response);
    expect(body.fallback).toBe(true);
  });

  it('rejects an invalid context shape with 400', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const response = await POST(makeRouteRequest({ aiPlayerId: 'p2', nonsense: true }));
    expect(response.status).toBe(400);
  });

  it('rejects oversized payloads with 413', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const context = buildAiContext(makeSummonState(), AI) as unknown as Record<string, unknown>;
    context.lastGameEvents = ['x'.repeat(300_000)];
    const response = await POST(makeRouteRequest(context));
    expect(response.status).toBe(413);
  });

  it('falls back with RATE_LIMITED on a Gemini 429', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('{"error":"quota"}', 429)));
    const response = await POST(makeRouteRequest(buildAiContext(makeSummonState(), AI)));
    const body = await extractJson(response);
    expect(body).toEqual({ fallback: true, reason: 'RATE_LIMITED' });
  });

  it('falls back with INVALID_JSON on malformed Gemini output', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(geminiRawTextBody('{broken json not parseable'))));
    const response = await POST(makeRouteRequest(buildAiContext(makeSummonState(), AI)));
    const body = await extractJson(response);
    expect(body).toEqual({ fallback: true, reason: 'INVALID_JSON' });
  });

  it('falls back with ILLEGAL_ACTION_ID when Gemini invents an action', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(geminiBody({
      reasoning: 'หลอน',
      actionId: 'SUMMON:does-not-exist'
    }))));
    const response = await POST(makeRouteRequest(buildAiContext(makeSummonState(), AI)));
    const body = await extractJson(response);
    expect(body).toEqual({ fallback: true, reason: 'ILLEGAL_ACTION_ID' });
  });

  it('falls back with TIMEOUT after the 8000ms AbortController deadline', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = POST(makeRouteRequest(buildAiContext(makeSummonState(), AI)));
    await vi.advanceTimersByTimeAsync(8100);
    const response = await pending;
    const body = await extractJson(response);
    expect(body).toEqual({ fallback: true, reason: 'TIMEOUT' });
  });

  it('retries once on a transient network error and then succeeds', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(okResponse(geminiBody(VALID_DECISION)));
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(makeRouteRequest(buildAiContext(makeSummonState(), AI)));
    const body = await extractJson(response);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(body.fallback).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: aiDriver + /api/ai/decide
// ---------------------------------------------------------------------------

describe('runAiTurnStepWithBrain end-to-end', () => {
  it('executes a valid Gemini decision (actionId + gemPaymentIds) through the engine', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      // The client posts the redacted context; reply with a legal decision.
      const context = JSON.parse(String(init.body));
      expect(context.opponent.handCount).toBeDefined(); // count only — no hidden identities
      return okResponse(JSON.stringify({ fallback: false, decision: VALID_DECISION }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const state = makeSummonState();

    const outcome = await runAiTurnStepWithBrain(state, AI);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const ai = outcome.state.players.p2;
    expect(ai.avatarZone.some(card => card.instanceId === 'avatar-1')).toBe(true);
    // The LLM-proposed GEM subset was honored and moved to Hell as payment.
    const hellNames = ai.hell.map(card => card.instanceId);
    expect(hellNames).toContain('gem-1');
    expect(hellNames).toContain('gem-2');
    expect(hellNames).not.toContain('avatar-1');
    // Transparent Thai plan summary in the public Match Action Log.
    expect(outcome.logs.some(log => log.startsWith('[AI] คิดแผน: อัญเชิญ Avatar'))).toBe(true);
    expect(outcome.state.eventLog.some(entry => entry.type === 'AI_PLAN')).toBe(true);
  });

  it('discards a hallucinated actionId and executes the heuristic move', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(JSON.stringify({
      fallback: false,
      decision: { reasoning: 'หลอน', actionId: 'SUMMON:hallucinated-id' }
    }))));
    const state = makeSummonState();

    const outcome = await runAiTurnStepWithBrain(state, AI);

    // Heuristic driver still summons the same Avatar with a legal payment.
    expect(outcome.state.players.p2.avatarZone.some(card => card.instanceId === 'avatar-1')).toBe(true);
    expect(outcome.state.players.p2.hell.some(card => card.instanceId === 'gem-blue')).toBe(false);
    expect(outcome.logs.some(log => log.startsWith('[AI] คิดแผน'))).toBe(false);
  });

  it('discards an illegal GEM subset and falls back to the heuristic payment', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(JSON.stringify({
      fallback: false,
      decision: {
        reasoning: 'จ่ายด้วย GEM ฟ้า (ผิดสี)',
        actionId: 'SUMMON:avatar-1',
        gemPaymentIds: ['gem-blue']
      }
    }))));
    const state = makeSummonState();

    const outcome = await runAiTurnStepWithBrain(state, AI);

    expect(outcome.state.players.p2.avatarZone.some(card => card.instanceId === 'avatar-1')).toBe(true);
    // The wrong-color GEM was never burned; the heuristic exact payment was used.
    expect(outcome.state.players.p2.hell.map(card => card.instanceId).sort()).toEqual(['gem-1', 'gem-2']);
    expect(outcome.state.players.p2.hand.some(card => card.instanceId === 'gem-blue')).toBe(true);
    expect(outcome.logs.some(log => log.startsWith('[AI] คิดแผน'))).toBe(false);
  });

  it('falls back without stalling when the route answers 429', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse('{"error":"rate limited"}', 429)));
    const state = makeSummonState();

    const outcome = await runAiTurnStepWithBrain(state, AI);

    expect(outcome.kind).not.toBe('WAITING');
    expect(outcome.state.players.p2.avatarZone.some(card => card.instanceId === 'avatar-1')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Fast path: 0 API calls for trivial/forced decisions
// ---------------------------------------------------------------------------

describe('fast path (0 fetch calls)', () => {
  it('resolves the mandatory DRAW phase locally', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // Non-empty decks (4+ cards): an empty hand draws up to 3 cards.
    const deckCards = (prefix: string) => [1, 2, 3, 4].map(index =>
      makeCard(`${prefix}-deck-${index}`, { name: `การ์ดเด็ค ${prefix} ${index}` }));
    const state = makeState({
      currentPhase: 'DRAW',
      players: {
        p1: makePlayer('p1', 'Human', { deck: deckCards('p1') }),
        p2: makePlayer('p2', 'Bot', { deck: deckCards('p2') })
      }
    });

    const outcome = await runAiTurnStepWithBrain(state, AI);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome.kind).toBe('APPLIED');
    expect(outcome.state.currentPhase).toBe('MAIN');
  });

  it('passes an empty Reaction window locally', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const state = makeState({
      currentTurnPlayerIndex: 0, // human's turn
      reactionWindow: {
        id: 'rw-1',
        trigger: { type: 'MAGIC_PLAYED', actorId: 'p1', sourceCardName: 'Magic ของมนุษย์' },
        turnOwnerId: 'p1',
        priorityPlayerId: AI,
        passedPlayerIds: []
      }
    });

    const outcome = await runAiTurnStepWithBrain(state, AI);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome.kind).not.toBe('WAITING');
  });

  it('resolves the deterministic End Phase discard locally', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const filler = Array.from({ length: 9 }, (_, index) => makeCard(`filler-${index}`, { name: `ฟาง ${index}` }));
    const state = makeState({
      currentPhase: 'END',
      pendingEndPhaseDiscardPlayerId: AI,
      pendingEndPhaseDiscardRevision: 0,
      players: { p1: makePlayer('p1', 'Human'), p2: makePlayer('p2', 'Bot', { hand: filler }) }
    });

    const outcome = await runAiTurnStepWithBrain(state, AI);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome.state.players.p2.hand.length).toBeLessThanOrEqual(7);
  });
});

// ---------------------------------------------------------------------------
// Session quota & cooldown guard
// ---------------------------------------------------------------------------

describe('quota & cooldown guard', () => {
  it('caps LLM calls at 5 per AI turn, then stays local', async () => {
    const fetchMock = vi.fn(async () => okResponse(JSON.stringify({
      fallback: false,
      decision: { reasoning: 'จบ Main Phase รอบุกเทิร์นหน้า', actionId: 'PASS:MAIN' }
    })));
    vi.stubGlobal('fetch', fetchMock);
    const state = makeSummonState();

    for (let step = 0; step < 6; step += 1) {
      await runAiTurnStepWithBrain(state, AI);
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('enters a 30s cooldown after a 429 and stops calling the route', async () => {
    const fetchMock = vi.fn(async () => okResponse('{"error":"rate limited"}', 429));
    vi.stubGlobal('fetch', fetchMock);
    const state = makeSummonState();

    await runAiTurnStepWithBrain(state, AI);
    await runAiTurnStepWithBrain(state, AI);

    expect(fetchMock).toHaveBeenCalledTimes(1); // second decision stayed local
  });
});
