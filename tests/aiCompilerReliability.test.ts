import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPILE_RESPONSE_SCHEMA,
  compileCardEffect,
  sanitizeCompilerOutput
} from '../src/engine/ai/effectCompilerCore.js';
import { extractGeminiText } from '../src/engine/ai/geminiClient.js';
import {
  executeAstOneShot,
  registerAstContinuousEffects,
  resolveSelectorCandidates
} from '../src/engine/ai/astEngineAdapter.js';
import {
  attemptInteractivePlacementResolution,
  resetRuntimeFallbackForTests
} from '../src/engine/ai/runtimeFallback.js';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects.js';
import { calculateNetPower } from '../src/engine/layers.js';
import type { AiEffectAst, AiEffectClause } from '../src/engine/ai/effectAst.js';
import type { Card, CardInstance, GameState } from '../src/engine/types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let counter = 0;

function makeCard(overrides: Partial<Card> = {}): Card {
  counter += 1;
  return {
    printId: `AI-REL-${counter}`,
    name: `ทดสอบ-${counter}`,
    type: 'Avatar',
    soi: 1,
    cost: 1,
    gem: 1,
    power: 3,
    symbol: 'ผี',
    color: 'แดง',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: '',
    ...overrides
  };
}

function makeInstance(card: Card, id: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId: id,
    card,
    ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

interface PlayerSeed {
  id: string;
  deck?: CardInstance[];
  hand?: CardInstance[];
  lifeDeck?: CardInstance[];
  avatarZone?: CardInstance[];
  constructZone?: CardInstance[];
  magicZone?: CardInstance[];
  hell?: CardInstance[];
  darkDimension?: CardInstance[];
}

function buildState(seeds: PlayerSeed[]): GameState {
  const players = Object.fromEntries(
    seeds.map((seed, seat) => [
      seed.id,
      {
        id: seed.id,
        name: seed.id,
        seat,
        deck: seed.deck ?? [],
        hand: seed.hand ?? [],
        lifeDeck: seed.lifeDeck ?? [],
        avatarZone: seed.avatarZone ?? [],
        constructZone: seed.constructZone ?? [],
        magicZone: seed.magicZone ?? [],
        hell: seed.hell ?? [],
        darkDimension: seed.darkDimension ?? [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set()
      }
    ])
  );
  return {
    id: 'ai-reliability-test',
    mode: 'DUEL',
    playerOrder: seeds.map(s => s.id),
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    players,
    landMagicZone: null,
    eventLog: []
  };
}

function makeClause(
  overrides: Partial<AiEffectClause> & { sourceText: string }
): AiEffectClause {
  return {
    conditions: [],
    effects: [],
    continuousEffects: [],
    unresolved: [],
    ...overrides
  } as AiEffectClause;
}

function makeAst(printId: string, clauses: AiEffectClause[]): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId,
    clauses,
    unsupportedReasons: []
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetRuntimeFallbackForTests();
});

// ---------------------------------------------------------------------------
// 1. Gemini OpenAPI Schema & Transport Safety
// ---------------------------------------------------------------------------

describe('Gemini schema & transport hardening', () => {
  it('never places `enum` on non-STRING fields anywhere in COMPILE_RESPONSE_SCHEMA', () => {
    const violations: string[] = [];

    function walk(node: unknown, path: string): void {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((item, idx) => walk(item, `${path}[${idx}]`));
        return;
      }
      const record = node as Record<string, unknown>;
      if ('enum' in record && record.type !== 'STRING') {
        violations.push(`${path} (type=${String(record.type)})`);
      }
      for (const [k, v] of Object.entries(record)) {
        walk(v, `${path}.${k}`);
      }
    }

    walk(COMPILE_RESPONSE_SCHEMA, 'COMPILE_RESPONSE_SCHEMA');
    expect(violations).toEqual([]);
  });

  it('extractGeminiText ignores Gemini 3+/4+ thought parts and strips markdown JSON fences', () => {
    const payload = {
      candidates: [
        {
          content: {
            parts: [
              { text: 'Let me think step by step about this Thai card...', thought: true },
              { text: '```json\n{"status":"COMPILE_CANDIDATE","printId":"X-1","clauses":[]}\n```' }
            ]
          }
        }
      ]
    };
    const extracted = extractGeminiText(payload);
    expect(extracted).toBe('{"status":"COMPILE_CANDIDATE","printId":"X-1","clauses":[]}');
    expect(() => JSON.parse(extracted!)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. Compiler Resilience: HTTP 400 fallback, 1-shot self-repair, sanitizer
// ---------------------------------------------------------------------------

describe('compileCardEffect resilience & sanitizer', () => {
  it('falls back to pure JSON mode when Gemini rejects responseSchema with HTTP 400', async () => {
    const mainEffect = 'จั่วการ์ด 2 ใบ';
    const validResponse = JSON.stringify({
      status: 'COMPILE_CANDIDATE',
      printId: 'BT99-001',
      clauses: [
        {
          sourceText: mainEffect,
          effects: [{ kind: 'draw_self', count: 2 }]
        }
      ]
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Schema too complex' } }), { status: 400 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: validResponse }] } }] }),
          { status: 200 }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await compileCardEffect({
      apiKey: 'test-key',
      model: 'gemini-3.5-flash-lite',
      printId: 'BT99-001',
      cardType: 'Magic',
      subtype: 'Normal',
      mainEffect,
      timeoutMs: 4000
    });

    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(firstBody.generationConfig.responseSchema).toBeDefined();
    expect(secondBody.generationConfig.responseSchema).toBeUndefined();
    expect(secondBody.generationConfig.responseMimeType).toBe('application/json');
  });

  it('performs 1-shot self-repair on INVALID_SCHEMA and succeeds on retry', async () => {
    const mainEffect = 'จั่วการ์ด 1 ใบ';
    const brokenFirst = JSON.stringify({
      status: 'COMPILE_CANDIDATE',
      printId: 'BT99-002',
      clauses: [{ sourceText: mainEffect, effects: [{ kind: 'draw_self' }] }] // missing count
    });
    const repairedSecond = JSON.stringify({
      status: 'COMPILE_CANDIDATE',
      printId: 'BT99-002',
      clauses: [{ sourceText: mainEffect, effects: [{ kind: 'draw_self', count: 1 }] }]
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: brokenFirst }] } }] }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: repairedSecond }] } }] }), { status: 200 })
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await compileCardEffect({
      apiKey: 'test-key',
      model: 'gemini-3.5-flash-lite',
      printId: 'BT99-002',
      cardType: 'Magic',
      mainEffect,
      timeoutMs: 4000
    });

    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never retries UNGROUNDED_CLAUSE (fails closed immediately on hallucinated text)', async () => {
    const mainEffect = 'จั่วการ์ด 1 ใบ';
    const hallucinated = JSON.stringify({
      status: 'COMPILE_CANDIDATE',
      printId: 'BT99-003',
      clauses: [{ sourceText: 'ทำลายการ์ดทั้งหมดบนสนามของฝ่ายตรงข้าม', effects: [{ kind: 'draw_self', count: 1 }] }]
    });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: hallucinated }] } }] }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await compileCardEffect({
      apiKey: 'test-key',
      model: 'gemini-3.5-flash-lite',
      printId: 'BT99-003',
      cardType: 'Magic',
      mainEffect,
      timeoutMs: 4000
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('UNGROUNDED_CLAUSE');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sanitizeCompilerOutput normalizes create_token.tokenName, curly quotes, search_deck_to_hand, and continuous layer', () => {
    const mainEffect = 'สร้าง Token "ทหาร" พลัง 2 และค้นหาการ์ด 1 ใบขึ้นมือ';
    const raw = {
      status: 'COMPILE_CANDIDATE',
      printId: 'BT99-004',
      clauses: [
        {
          sourceText: 'สร้าง Token “ทหาร” พลัง 2 และค้นหาการ์ด 1 ใบขึ้นมือ',
          effects: [
            { kind: 'create_token', tokenName: 'ทหาร', power: '2', count: '1' },
            { kind: 'search_deck_to_hand', count: '1', shuffle: true }
          ],
          continuousEffects: [
            { layer: 1, powerMod: '2', targetController: 'SOURCE_CONTROLLER' }
          ]
        }
      ]
    };

    const sanitized = sanitizeCompilerOutput(raw, mainEffect, 'BT99-004', 'Magic') as Record<string, unknown>;
    const clauses = sanitized.clauses as Array<Record<string, unknown>>;
    expect(clauses[0].sourceText).toBe(mainEffect);
    const effects = clauses[0].effects as Array<Record<string, unknown>>;
    expect(effects[0]).toMatchObject({ kind: 'create_token', name: 'ทหาร', power: 2, count: 1 });
    expect(effects[1]).toEqual({ kind: 'search_deck', count: 1 });
    const ce = (clauses[0].continuousEffects as Array<Record<string, unknown>>)[0];
    // Magic continuous aura cannot be layer 1 -> deterministically normalized to layer 2
    expect(ce.layer).toBe(2);
    expect(ce.powerMod).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 3. New AST Primitives, AoE Targets, New Costs, and Selector Filters
// ---------------------------------------------------------------------------

describe('AST engine adapter expanded coverage', () => {
  it('executes AoE destroy_avatar (all_opponent_avatars) without touching own Avatars', () => {
    const state = buildState([
      { id: 'p1', avatarZone: [makeInstance(makeCard({ name: 'เรา' }), 'p1-a1', 'p1')] },
      {
        id: 'p2',
        avatarZone: [
          makeInstance(makeCard({ name: 'ศัตรู 1' }), 'p2-a1', 'p2'),
          makeInstance(makeCard({ name: 'ศัตรู 2' }), 'p2-a2', 'p2')
        ]
      }
    ]);

    const res = executeAstOneShot(
      state,
      makeAst('BT-AOE-1', [
        makeClause({
          sourceText: 'ทำลาย Avatar ฝ่ายตรงข้ามทั้งหมดบนสนาม',
          effects: [{ kind: 'destroy_avatar', target: 'all_opponent_avatars' }]
        })
      ]),
      { actorId: 'p1' }
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.state.players.p1.avatarZone).toHaveLength(1);
      expect(res.state.players.p2.avatarZone).toHaveLength(0);
      expect(res.state.players.p2.hell).toHaveLength(2);
    }
  });

  it('executes AoE modify_power (all_own_avatars) on all friendly Avatars', () => {
    const state = buildState([
      {
        id: 'p1',
        avatarZone: [
          makeInstance(makeCard({ name: 'เรา 1', power: 2 }), 'p1-a1', 'p1'),
          makeInstance(makeCard({ name: 'เรา 2', power: 3 }), 'p1-a2', 'p1')
        ]
      },
      { id: 'p2', avatarZone: [makeInstance(makeCard({ name: 'ศัตรู', power: 4 }), 'p2-a1', 'p2')] }
    ]);

    const res = executeAstOneShot(
      state,
      makeAst('BT-AOE-2', [
        makeClause({
          sourceText: 'Avatar เราทั้งหมดบนสนาม POWER +2 จนจบเทิร์น',
          effects: [{ kind: 'modify_power', amount: 2, target: 'all_own_avatars', duration: 'END_OF_TURN' }]
        })
      ]),
      { actorId: 'p1' }
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(calculateNetPower(res.state.players.p1.avatarZone[0])).toBe(4);
      expect(calculateNetPower(res.state.players.p1.avatarZone[1])).toBe(5);
      expect(calculateNetPower(res.state.players.p2.avatarZone[0])).toBe(4);
    }
  });

  it('executes set_avatar_rest, discard_cards, summon_from_hand, and blank_avatar_abilities', () => {
    const summonCard = makeCard({ name: 'เรียกจากมือ', type: 'Avatar', power: 5 });
    const state = buildState([
      {
        id: 'p1',
        hand: [
          makeInstance(summonCard, 'p1-h-summon', 'p1'),
          makeInstance(makeCard({ name: 'ทิ้ง 1' }), 'p1-h-discard', 'p1')
        ]
      },
      {
        id: 'p2',
        avatarZone: [makeInstance(makeCard({ name: 'ศัตรู', mainEffect: 'ความสามารถเก่า' }), 'p2-a1', 'p2')]
      }
    ]);

    const res = executeAstOneShot(
      state,
      makeAst('BT-NEW-1', [
        makeClause({
          sourceText: 'Rest Avatar ศัตรูและปิดความสามารถ',
          selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
          effects: [
            { kind: 'set_avatar_rest', target: 'selected_avatar', rested: true },
            { kind: 'blank_avatar_abilities', target: 'selected_avatar', duration: 'END_OF_TURN' }
          ]
        }),
        makeClause({
          sourceText: 'อัญเชิญ Avatar จากมือแบบ Rest',
          selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนมือ'] },
          effects: [{ kind: 'summon_from_hand', rested: true }]
        }),
        makeClause({
          sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ',
          effects: [{ kind: 'discard_cards', player: 'self', count: 1 }]
        })
      ]),
      { actorId: 'p1', selectedTargetIds: ['p2-a1', 'p1-h-summon', 'p1-h-discard'] }
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.state.players.p2.avatarZone[0].isRested).toBe(true);
      expect(res.state.players.p2.avatarZone[0].abilitiesBlankedUntilTurnNumber).toBe(state.turnNumber);
      expect(res.state.players.p1.avatarZone.map(a => a.instanceId)).toContain('p1-h-summon');
      expect(res.state.players.p1.avatarZone[0].isRested).toBe(true);
      expect(res.state.players.p1.hand).toHaveLength(0);
      expect(res.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-h-discard');
    }
  });

  it('pays mill, banish, and flip_life costs through resolveEffectPlan', () => {
    const state = buildState([
      {
        id: 'p1',
        deck: [
          makeInstance(makeCard({ name: 'เด็ค 1' }), 'p1-d1', 'p1'),
          makeInstance(makeCard({ name: 'เด็ค 2' }), 'p1-d2', 'p1'),
          makeInstance(makeCard({ name: 'เด็ค 3' }), 'p1-d3', 'p1')
        ],
        hell: [makeInstance(makeCard({ name: 'นรก 1' }), 'p1-hell1', 'p1')],
        lifeDeck: [
          makeInstance(makeCard({ name: 'ไลฟ์ 1' }), 'p1-life1', 'p1', { isFaceUp: false }),
          makeInstance(makeCard({ name: 'ไลฟ์ 2' }), 'p1-life2', 'p1', { isFaceUp: true }),
          makeInstance(makeCard({ name: 'ไลฟ์ 3' }), 'p1-life3', 'p1', { isFaceUp: false })
        ]
      },
      { id: 'p2' }
    ]);

    const res = executeAstOneShot(
      state,
      makeAst('BT-COSTS', [
        makeClause({
          sourceText: 'โม่ 1 ใบ : จั่ว 1 ใบ',
          cost: { kind: 'mill', count: 1 },
          effects: [{ kind: 'draw_self', count: 1 }]
        }),
        makeClause({
          sourceText: 'Banish การ์ดในนรก 1 ใบ : จั่ว 1 ใบ',
          cost: { kind: 'banish', count: 1, selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['ในนรก'] } },
          effects: [{ kind: 'draw_self', count: 1 }]
        }),
        makeClause({
          sourceText: 'หงาย LIFE 1 ใบ : คว่ำ LIFE 1 ใบ',
          cost: { kind: 'flip_life', count: 1, face: 'up' },
          effects: [{ kind: 'flip_life', count: 1, face: 'down', player: 'self', allowWhileCritical: false }]
        })
      ]),
      { actorId: 'p1', costInstanceIds: ['p1-hell1'] }
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.state.players.p1.hand).toHaveLength(2);
      expect(res.state.players.p1.darkDimension.map(c => c.instanceId)).toContain('p1-hell1');
      expect(res.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-d1');
      // 1 flipped up as cost, 1 flipped down as effect -> net 1 face-up remains
      expect(res.state.players.p1.lifeDeck.filter(l => l.isFaceUp)).toHaveLength(1);
    }
  });

  it('filters candidates using selector.alternateNames and selector.power', () => {
    const state = buildState([
      {
        id: 'p1',
        avatarZone: [
          makeInstance(makeCard({ name: 'พลเอก ไก่', power: 5 }), 'a-big', 'p1'),
          makeInstance(makeCard({ name: 'ทหาร เป็ด', power: 2 }), 'a-small', 'p1'),
          makeInstance(makeCard({ name: 'ชาวบ้าน', power: 2 }), 'a-other', 'p1')
        ]
      },
      { id: 'p2' }
    ]);

    const matches = resolveSelectorCandidates(
      state,
      {
        controller: 'self',
        cardTypes: ['Avatar'],
        zones: ['บนสนาม'],
        name: { kind: 'quoted-word', value: 'พลเอก', matching: 'DELIMITED_WORD_SEQUENCE' },
        alternateNames: [{ kind: 'quoted-word', value: 'ทหาร', matching: 'DELIMITED_WORD_SEQUENCE' }],
        power: { comparison: 'at_most', value: 3 }
      },
      'p1'
    );

    expect(matches).toEqual(['a-small']);
  });
});

// ---------------------------------------------------------------------------
// 4. Attached Modification Magic AI Continuous Effects
// ---------------------------------------------------------------------------

describe('Attached Modification Magic AI continuous aura scoping', () => {
  it('registers continuous aura on attached Modification Magic and buffs ONLY its host Avatar', () => {
    const modCard = makeCard({
      printId: 'BT-MOD-AI',
      name: 'ดาบ AI',
      type: 'Magic',
      subtype: 'Modification',
      mainEffect: 'Avatar ที่สวมใส่ POWER +3'
    });
    const attachedMod = makeInstance(modCard, 'p1-mod-1', 'p1');
    const hostAvatar = makeInstance(makeCard({ name: 'ผู้สวมใส่', power: 4 }), 'p1-host', 'p1', {
      attachedInstances: [attachedMod]
    });
    const otherAvatar = makeInstance(makeCard({ name: 'เพื่อนร่วมทีม', power: 4 }), 'p1-other', 'p1');
    const state = buildState([
      { id: 'p1', avatarZone: [hostAvatar, otherAvatar] },
      { id: 'p2' }
    ]);

    const reg = registerAstContinuousEffects(
      state,
      makeAst('BT-MOD-AI', [
        makeClause({
          sourceText: 'Avatar ที่สวมใส่ POWER +3',
          continuousEffects: [{ layer: 2, powerMod: 3 }]
        })
      ]),
      { actorId: 'p1', sourceInstanceId: 'p1-mod-1', sourceCardType: 'Magic' }
    );

    expect(reg.ok).toBe(true);
    if (reg.ok) {
      const recomputed = recomputeContinuousEffects(reg.state);
      const nextHost = recomputed.players.p1.avatarZone.find(a => a.instanceId === 'p1-host')!;
      const nextOther = recomputed.players.p1.avatarZone.find(a => a.instanceId === 'p1-other')!;
      expect(calculateNetPower(nextHost)).toBe(7);
      expect(calculateNetPower(nextOther)).toBe(4);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Multi-clause NEEDS_INPUT resume without double-execution
// ---------------------------------------------------------------------------

describe('Multi-clause placement resume with startClauseIndex', () => {
  it('executes clause 0, pauses for clause 1 input, and resumes from clause 1 without re-running clause 0', async () => {
    const magicCard = makeCard({
      printId: 'UNVERIFIED-MULTI-1',
      name: 'เวทสองช่วง',
      type: 'Magic',
      subtype: 'Normal',
      mainEffect: 'จั่วการ์ด 1 ใบ จากนั้นทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ'
    });
    const magicInstance = makeInstance(magicCard, 'p1-magic-1', 'p1');
    const state = buildState([
      {
        id: 'p1',
        deck: [
          makeInstance(makeCard({ name: 'เด็ค A' }), 'p1-d1', 'p1'),
          makeInstance(makeCard({ name: 'เด็ค B' }), 'p1-d2', 'p1')
        ],
        magicZone: [magicInstance]
      },
      {
        id: 'p2',
        avatarZone: [makeInstance(makeCard({ name: 'เป้าหมาย' }), 'p2-target', 'p2')]
      }
    ]);

    const ast = makeAst('UNVERIFIED-MULTI-1', [
      makeClause({
        sourceText: 'จั่วการ์ด 1 ใบ',
        effects: [{ kind: 'draw_self', count: 1 }]
      }),
      makeClause({
        sourceText: 'ทำลาย Avatar ฝ่ายตรงข้าม 1 ใบ',
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]);

    // Step 1: initial placement runs clause 0 (draws 1 card) and pauses on clause 1
    const first = await attemptInteractivePlacementResolution(state, magicInstance, {
      actorId: 'p1',
      ast
    });
    expect(first.outcome).toBe('NEEDS_INPUT');
    if (first.outcome !== 'NEEDS_INPUT') return;
    expect(first.requirements.clauseIndex).toBe(1);
    expect(first.state.players.p1.hand).toHaveLength(1);
    expect(first.state.players.p2.avatarZone).toHaveLength(1);

    // Step 2: resume from startClauseIndex = 1 with player's chosen target
    const resumed = await attemptInteractivePlacementResolution(first.state, magicInstance, {
      actorId: 'p1',
      ast: first.ast,
      startClauseIndex: first.requirements.clauseIndex,
      selectedTargetIds: ['p2-target']
    });
    expect(resumed.outcome).toBe('EXECUTED');
    if (resumed.outcome !== 'EXECUTED') return;
    // Clause 0 MUST NOT have executed a second time (hand stays at 1, not 2!)
    expect(resumed.state.players.p1.hand).toHaveLength(1);
    expect(resumed.state.players.p2.avatarZone).toHaveLength(0);
    expect(resumed.state.players.p2.hell.map(c => c.instanceId)).toEqual(['p2-target']);
  });
});

// ---------------------------------------------------------------------------
// 6. Interactive Player Hand Discard Choice (No silent left-to-right auto-discard)
// ---------------------------------------------------------------------------

describe('Interactive player hand discard choice', () => {
  it('prompts the player to choose which hand card to discard when hand has > count cards and discards ONLY the chosen card', async () => {
    const magicCard = makeCard({
      printId: 'UNVERIFIED-DISC-1',
      name: 'เวทเลือกทิ้ง',
      type: 'Magic',
      subtype: 'Normal',
      mainEffect: 'ทิ้งการ์ดบนมือ 1 ใบ'
    });
    const magicInst = makeInstance(magicCard, 'p1-m-disc', 'p1');
    const state = buildState([
      {
        id: 'p1',
        hand: [
          makeInstance(makeCard({ name: 'เก็บไว้' }), 'p1-keep', 'p1'),
          makeInstance(makeCard({ name: 'ใบที่อยากทิ้ง' }), 'p1-drop', 'p1')
        ],
        magicZone: [magicInst]
      },
      { id: 'p2' }
    ]);

    const ast = makeAst('UNVERIFIED-DISC-1', [
      makeClause({
        sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ',
        effects: [{ kind: 'discard_cards', player: 'self', count: 1 }]
      })
    ]);

    const first = await attemptInteractivePlacementResolution(state, magicInst, { actorId: 'p1', ast });
    expect(first.outcome).toBe('NEEDS_INPUT');
    if (first.outcome !== 'NEEDS_INPUT') return;
    expect(first.requirements.targetPrompt?.requiredCount).toBe(1);
    expect(first.requirements.targetPrompt?.candidateIds).toEqual(['p1-keep', 'p1-drop']);

    const resolved = await attemptInteractivePlacementResolution(first.state, magicInst, {
      actorId: 'p1',
      ast,
      selectedTargetIds: ['p1-drop']
    });
    expect(resolved.outcome).toBe('EXECUTED');
    if (resolved.outcome !== 'EXECUTED') return;
    expect(resolved.state.players.p1.hand.map(c => c.instanceId)).toEqual(['p1-keep']);
    expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-drop']);
  });
});

// ---------------------------------------------------------------------------
// 7. Interactive Dice Rolling (roll_dice)
// ---------------------------------------------------------------------------

describe('Interactive dice roll (roll_dice) prompt & resolution', () => {
  it('pauses with dicePrompt before rolling, then executes even/odd branch based on player dice roll', async () => {
    const diceMagic = makeCard({
      printId: 'UNVERIFIED-DICE-1',
      name: 'ลูกเต๋าแห่งโชคชะตา',
      type: 'Magic',
      subtype: 'Normal',
      mainEffect: 'ทอยลูกเต๋า 1 ครั้ง ถ้าออกคู่ จั่วการ์ด 2 ใบ ถ้าออกคี่ โม่ 1 ใบ'
    });
    const inst = makeInstance(diceMagic, 'p1-dice-m', 'p1');
    const state = buildState([
      {
        id: 'p1',
        deck: [
          makeInstance(makeCard({ name: 'D1' }), 'p1-d1', 'p1'),
          makeInstance(makeCard({ name: 'D2' }), 'p1-d2', 'p1')
        ],
        magicZone: [inst]
      },
      { id: 'p2' }
    ]);

    const ast = makeAst('UNVERIFIED-DICE-1', [
      makeClause({
        sourceText: diceMagic.mainEffect,
        effects: [
          {
            kind: 'roll_dice',
            count: 1,
            mode: 'even_odd',
            onMatchEffects: [{ kind: 'draw_self', count: 2 }],
            onMissEffects: [{ kind: 'mill_self', count: 1 }]
          }
        ]
      })
    ]);

    // Step 1: Must pause and ask player to roll dice
    const promptOutcome = await attemptInteractivePlacementResolution(state, inst, { actorId: 'p1', ast });
    expect(promptOutcome.outcome).toBe('NEEDS_INPUT');
    if (promptOutcome.outcome !== 'NEEDS_INPUT') return;
    expect(promptOutcome.requirements.dicePrompt).toMatchObject({ count: 1, mode: 'even_odd' });

    // Step 2a: Even roll (4) -> draws 2 cards
    const evenRes = await attemptInteractivePlacementResolution(state, inst, {
      actorId: 'p1',
      ast,
      diceRollResults: [4]
    });
    expect(evenRes.outcome).toBe('EXECUTED');
    if (evenRes.outcome === 'EXECUTED') {
      expect(evenRes.state.players.p1.hand).toHaveLength(2);
      expect(evenRes.state.players.p1.hell).toHaveLength(0);
    }

    // Step 2b: Odd roll (3) -> mills 1 card
    const oddRes = await attemptInteractivePlacementResolution(state, inst, {
      actorId: 'p1',
      ast,
      diceRollResults: [3]
    });
    expect(oddRes.outcome).toBe('EXECUTED');
    if (oddRes.outcome === 'EXECUTED') {
      expect(oddRes.state.players.p1.hand).toHaveLength(0);
      expect(oddRes.state.players.p1.hell).toHaveLength(1);
    }
  });

  it('scales Avatar POWER by the exact player-rolled dice value in scale_power mode', () => {
    const diceAvatar = makeInstance(makeCard({ name: 'นักพนัน', power: 2 }), 'p1-gambler', 'p1');
    const state = buildState([{ id: 'p1', avatarZone: [diceAvatar] }, { id: 'p2' }]);

    const res = executeAstOneShot(
      state,
      makeAst('UNVERIFIED-DICE-2', [
        makeClause({
          sourceText: 'ทอยลูกเต๋า 1 ครั้ง เพิ่ม POWER ตามแต้มลูกเต๋าจนจบเทิร์น',
          effects: [{ kind: 'roll_dice', count: 1, mode: 'scale_power', target: 'source_avatar', duration: 'END_OF_TURN' }]
        })
      ]),
      { actorId: 'p1', sourceInstanceId: 'p1-gambler', diceRollResults: [5] }
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(calculateNetPower(res.state.players.p1.avatarZone[0])).toBe(7); // 2 + 5
    }
  });
});

