import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types.js';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects.js';
import { changeAvatarControl, validateMagicPlay } from '../src/engine/gameRules.js';
import { canDeclareAttack, declareAttack, validateAttackTarget } from '../src/engine/combatKeywords.js';
import { deriveLegalActivatedAbilities, deriveLegalAvatarActions, deriveLegalHandActions } from '../src/engine/legalActions.js';
import { calculateNetPower } from '../src/engine/layers.js';
import { collectTriggers } from '../src/engine/triggerEngine.js';
import { resolveEffectPlan } from '../src/engine/effectResolver.js';
import { executeAstOneShot } from '../src/engine/ai/astEngineAdapter.js';
import type { AiEffectAst } from '../src/engine/ai/effectAst.js';
import { EFFECT_CACHE_PROMPT_VERSION } from '../src/engine/ai/effectCache.js';

function makeCard(overrides: Partial<Card> & { name: string }): Card {
  return {
    printId: overrides.printId ?? 'P1-TEST',
    name: overrides.name,
    type: overrides.type ?? 'Avatar',
    subtype: overrides.subtype ?? null,
    color: overrides.color ?? 'แดง',
    cost: overrides.cost ?? 1,
    gem: overrides.gem ?? 1,
    power: overrides.power ?? 3,
    symbol: overrides.symbol ?? 'เทพ',
    mainEffect: overrides.mainEffect ?? '',
    isOnlyOne: overrides.isOnlyOne ?? false,
    isBias: overrides.isBias ?? false,
    imageUrl: overrides.imageUrl ?? ''
  };
}

function makeInstance(card: Card, instanceId: string, ownerId: string, controllerId = ownerId): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: []
  };
}

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  const lifeCard = makeCard({ name: `Life-${id}`, type: 'Life', cost: 0, gem: 0, power: 0, symbol: null });
  return {
    id,
    name: id,
    seat: id === 'p1' ? 0 : 1,
    deck: [],
    hand: [],
    lifeDeck: [0, 1, 2, 3, 4].map(i => ({
      ...makeInstance(lifeCard, `${id}-life-${i}`, id),
      isFaceUp: false
    })),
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

function buildState(p1Overrides: Partial<PlayerState> = {}, p2Overrides: Partial<PlayerState> = {}): GameState {
  return {
    id: 'p1-test-game',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 2,
    players: {
      p1: makePlayer('p1', p1Overrides),
      p2: makePlayer('p2', p2Overrides)
    },
    landMagicZone: null,
    stateRevision: 1,
    eventLog: [],
    gameEvents: []
  };
}

describe('P1.1: Global Rule Overrides & Attack Restrictions', () => {
  it('blocks เสามงคล and control-changed โลกิ from declaring attacks in legalActions and combatKeywords', () => {
    const pillar = makeInstance(
      makeCard({
        printId: 'BT02-024',
        name: 'เสามงคล',
        power: 2,
        mainEffect: 'ต่อเนื่อง การ์ดใบนี้โจมตีไม่ได้'
      }),
      'p1-pillar',
      'p1'
    );
    const loki = makeInstance(
      makeCard({
        printId: 'BT03-023',
        name: 'โลกิ เทพแอสการ์ดแห่งการหลอกลวง',
        power: 3,
        mainEffect: 'อัตโนมัติ เมื่อการ์ดใบนี้เปลี่ยนการควบคุม : Avatar ตัวนี้ไม่สามารถสั่งโจมตีได้'
      }),
      'p2-loki',
      'p2'
    );

    const baseState = recomputeContinuousEffects({
      ...buildState({ avatarZone: [pillar] }, { avatarZone: [loki] }),
      currentPhase: 'BATTLE'
    });

    // เสามงคล cannot declare attack
    expect(deriveLegalAvatarActions(baseState, 'p1', baseState.players.p1.avatarZone[0])).toEqual([]);
    expect(canDeclareAttack(baseState, 'p1-pillar', { type: 'LIFE', playerId: 'p2' })).toBe(false);
    expect(declareAttack(baseState, 'p1-pillar', { type: 'LIFE', playerId: 'p2' })).toBeNull();

    // Control-changed โลกิ also locks attacking for the new controller
    const stolen = changeAvatarControl(baseState, 'p1', 'p2-loki', 'p1');
    expect(stolen.ok).toBe(true);
    expect(deriveLegalAvatarActions(stolen.state, 'p1', stolen.state.players.p1.avatarZone[1])).toEqual([]);
    expect(declareAttack(stolen.state, 'p2-loki', { type: 'LIFE', playerId: 'p2' })).toBeNull();
  });

  it('enforces attackTargetPolicy (mustTargetThisFirst taunt & cannotBeTargeted stealth)', () => {
    const attacker = makeInstance(makeCard({ name: 'ผู้บุก', power: 5 }), 'p1-atk', 'p1');
    const taunt = {
      ...makeInstance(makeCard({ name: 'ขุนพลจ๊กก๊ก', power: 4 }), 'p2-taunt', 'p2'),
      attackTargetPolicy: { mustTargetThisFirst: true }
    };
    const stealth = {
      ...makeInstance(makeCard({ name: 'นักปราชญ์ซ่อนกาย', power: 2 }), 'p2-stealth', 'p2'),
      attackTargetPolicy: { cannotBeTargeted: true }
    };
    const state: GameState = {
      ...buildState({ avatarZone: [attacker] }, { avatarZone: [taunt, stealth] }),
      currentPhase: 'BATTLE'
    };

    expect(validateAttackTarget(state, 'p1-atk', { type: 'AVATAR', playerId: 'p2', instanceId: 'p2-stealth' })).not.toBeNull();
    expect(validateAttackTarget(state, 'p1-atk', { type: 'AVATAR', playerId: 'p2', instanceId: 'p2-taunt' })).toBeNull();
  });

  it('allows casting {Symbol ฤษี} Normal Magic on opponent turn while ฤๅษี ภฤคุ is active', () => {
    const hermit = makeInstance(
      makeCard({
        printId: 'BT05-011',
        name: 'ฤๅษี ภฤคุ',
        symbol: 'ฤษี',
        mainEffect: 'ต่อเนื่อง ตราบเท่าที่อยู่บน Avatar Zone เราสามารถใช้ Normal Magic, Modification Magic และ Land Magic ที่เป็น {Symbol ฤษี} ในเทิร์นฝ่ายตรงข้ามได้'
      }),
      'p2-hermit',
      'p2'
    );
    const hermitSpell = makeInstance(
      makeCard({
        name: 'มนต์ฤาษี',
        type: 'Magic',
        subtype: 'Normal',
        cost: 0,
        gem: 0,
        symbol: 'ฤษี'
      }),
      'p2-spell',
      'p2'
    );
    const otherSpell = makeInstance(
      makeCard({
        name: 'มนต์ทั่วไป',
        type: 'Magic',
        subtype: 'Normal',
        cost: 0,
        gem: 0,
        symbol: 'เทพ'
      }),
      'p2-other',
      'p2'
    );

    // Turn player is p1 (index 0); p2 tries to cast Normal Magic on p1's Main Phase
    const state = recomputeContinuousEffects(
      buildState({}, { avatarZone: [hermit], hand: [hermitSpell, otherSpell] })
    );

    expect(validateMagicPlay(state, 'p2', 'Normal', false, hermitSpell)).toBeNull();
    expect(validateMagicPlay(state, 'p2', 'Normal', false, otherSpell)).not.toBeNull();
    expect(deriveLegalHandActions(state, 'p2', hermitSpell)).toEqual([{ kind: 'CAST', label: 'ร่ายเวทย์ (Cast)' }]);
    expect(deriveLegalHandActions(state, 'p2', otherSpell)).toEqual([]);
  });

  it('locks opponent Avatar mill & scout abilities when Overdose condition (>= 3 face-up life) is met', () => {
    const overdoseAvatar = makeInstance(
      makeCard({
        printId: 'BT08-032',
        name: 'ชาโค่ล Overdose',
        mainEffect: 'ต่อเนื่อง ถ้า LIFE Card ฝ่ายเรา หงายตั้งแต่ 3 ใบหรือมากกว่า Avatar นี้จะเข้าสู่สถานะ Overdose\nต่อเนื่อง ถ้าการ์ดใบนี้อยู่ในสถานะ Overdose : ความสามารถ ธรณีสูบ และ สอดแนม ของ Avatar ฝ่ายตรงข้ามจะไม่สามารถทำได้'
      }),
      'p2-overdose',
      'p2'
    );
    const oppMiller = makeInstance(
      makeCard({
        name: 'นักโม่',
        mainEffect: 'สั่งใช้ : ธรณีสูบ 2 ใบ'
      }),
      'p1-miller',
      'p1'
    );
    const deckCards = [0, 1, 2].map(i => makeInstance(makeCard({ name: `Deck-${i}` }), `p1-d-${i}`, 'p1'));

    const p2Base = makePlayer('p2', { avatarZone: [overdoseAvatar] });
    const p2Life3Up = p2Base.lifeDeck.map((c, idx) => ({ ...c, isFaceUp: idx < 3 }));

    const state = recomputeContinuousEffects(
      buildState(
        { avatarZone: [oppMiller], deck: deckCards },
        { avatarZone: [overdoseAvatar], lifeDeck: p2Life3Up }
      )
    );

    expect(state.players.p1.activeActionLocks?.blockAvatarMill).toBe(true);
    expect(state.players.p1.activeActionLocks?.blockAvatarScout).toBe(true);

    // Both legalActions & effectResolver block Avatar-sourced mill
    const abilities = deriveLegalActivatedAbilities(state, 'p1', state.players.p1.avatarZone[0], 'avatarZone');
    expect(abilities[0].canActivate).toBe(false);
    expect(abilities[0].blockedReason).toContain('Overdose');

    const res = resolveEffectPlan(state, {
      actorId: 'p1',
      sourceCardType: 'Avatar',
      sourceInstanceId: 'p1-miller',
      effects: [{ kind: 'mill', playerId: 'p1', count: 2 }]
    });
    expect(res.ok).toBe(false);
  });
});

describe('P1.2: General Avatar-as-Equip Ability Inheritance (ไอ้นัท / Tank Ranger)', () => {
  it('inherits activated ability from equipped ไอ้นัท and POWER buff from equipped Tank Ranger Avatar', () => {
    const sirNat = makeInstance(
      makeCard({
        printId: 'BT08-010',
        name: 'เซอร์นัท ดาบแห่งแสงอรุณ',
        power: 4,
        mainEffect: 'ถ้า Avatar ใบนี้สวมใส่ "ไอ้นัท" อยู่ จะได้รับ ความสามารถของการ์ด "ไอ้นัท" ที่สวมใส่อยู่ด้วย'
      }),
      'p1-sir-nat',
      'p1'
    );
    const aiNat = makeInstance(
      makeCard({
        name: 'ไอ้นัท คนข้ามเวลา',
        power: 2,
        mainEffect: 'เทิร์นละครั้ง สั่งใช้ : จั่วการ์ด 1 ใบ'
      }),
      'p1-ai-nat',
      'p1'
    );
    const tank = makeInstance(makeCard({ name: 'รถถังประจัญบาน', power: 4 }), 'p1-tank', 'p1');
    const ranger = makeInstance(
      makeCard({
        printId: 'SD04-003',
        name: 'จ่าแดงเดือด Tank Ranger',
        power: 2,
        mainEffect: 'Avatar รถถังที่สวมใบนี้ POWER +2'
      }),
      'p1-ranger',
      'p1'
    );
    const deckCard = makeInstance(makeCard({ name: 'จั่ว1' }), 'p1-d-1', 'p1');

    const state = recomputeContinuousEffects(
      buildState({
        avatarZone: [
          { ...sirNat, attachedInstances: [aiNat] },
          { ...tank, attachedInstances: [ranger] }
        ],
        deck: [deckCard]
      })
    );

    const liveNat = state.players.p1.avatarZone[0];
    const natAbilities = deriveLegalActivatedAbilities(state, 'p1', liveNat, 'avatarZone');
    expect(natAbilities.some(a => a.canActivate && a.sourceText.includes('จั่วการ์ด 1 ใบ'))).toBe(true);

    const liveTank = state.players.p1.avatarZone[1];
    expect(calculateNetPower(liveTank)).toBe(6);
  });
});

describe('P1.3: Missing Event Triggers (DECK_MILLED, ON_KILL_AVATAR, CONSTRUCT_DESTROYED)', () => {
  it('triggers milled Valhalla cards from Hell on DECK_MILLED event', () => {
    const valkyrie = makeInstance(
      makeCard({
        name: 'เทพธิดาวัลฮัลลา',
        power: 3,
        mainEffect: 'อัตโนมัติ เมื่อการ์ดใบนี้ถูก ธรณีสูบ : จั่วการ์ด 1 ใบ'
      }),
      'p1-valk',
      'p1'
    );
    const state = buildState({ hell: [valkyrie] });
    const matches = collectTriggers(
      {
        ...state,
        players: {
          ...state.players,
          p1: {
            ...state.players.p1,
            hell: [
              {
                ...valkyrie,
                triggerAbilities: [
                  {
                    id: 'valk-mill',
                    eventType: 'DECK_MILLED',
                    eventSubject: 'SOURCE',
                    effects: [{ kind: 'draw', playerId: 'p1', count: 1 }]
                  }
                ]
              }
            ]
          }
        }
      },
      { type: 'DECK_MILLED', playerId: 'p1', cardInstanceIds: ['p1-valk'], eventId: 'ev-mill-1' }
    );

    expect(matches).toHaveLength(1);
    expect(matches[0].source.instanceId).toBe('p1-valk');
  });

  it('triggers ON_KILL_AVATAR (BATTLE_ENDED with destroyedDefender) only when defender was destroyed', () => {
    const thor = {
      ...makeInstance(makeCard({ name: 'ธอร์', power: 6 }), 'p1-thor', 'p1'),
      triggerAbilities: [
        {
          id: 'thor-kill',
          eventType: 'BATTLE_ENDED' as const,
          eventSubject: 'SOURCE' as const,
          requiresDestroyedDefender: true,
          effects: [{ kind: 'flip_life' as const, playerId: 'p2', face: 'up' as const, count: 1 }]
        }
      ]
    };
    const state = buildState({ avatarZone: [thor] });

    const noKill = collectTriggers(state, {
      type: 'BATTLE_ENDED',
      attackerId: 'p1-thor',
      targetId: 'p2-def',
      playerId: 'p1',
      destroyedDefender: false,
      eventId: 'ev-battle-1'
    });
    expect(noKill).toHaveLength(0);

    const withKill = collectTriggers(state, {
      type: 'BATTLE_ENDED',
      attackerId: 'p1-thor',
      targetId: 'p2-def',
      playerId: 'p1',
      destroyedDefender: true,
      eventId: 'ev-battle-2'
    });
    expect(withKill).toHaveLength(1);
  });
});

describe('P1.4: Dynamic Scaling & Conditions (แบงค์, ทอร์ & โลกิ, นาค)', () => {
  it('evaluates uniqueNames in Hell (แบงค์), power_threshold >= 7 (นาค), and scalePerHellCards every 10 cards (ทอร์)', () => {
    expect(EFFECT_CACHE_PROMPT_VERSION).toBe('8');

    const naga = makeInstance(makeCard({ name: 'วิรูฬ นาคเกล็ดทอง', power: 7 }), 'p1-naga', 'p1');
    const hellCards = [
      ...Array.from({ length: 18 }, (_, i) =>
        makeInstance(makeCard({ name: 'แบงค์ A' }), `h-dup-${i}`, 'p1')
      ),
      makeInstance(makeCard({ name: 'แบงค์ B' }), 'h-b', 'p1'),
      makeInstance(makeCard({ name: 'แบงค์ C' }), 'h-c', 'p1')
    ];
    // Total hell cards = 20 (every 10 = 2 units), unique names in Hell = 3 (แบงค์ A, B, C)
    const state = buildState({ avatarZone: [naga], hell: hellCards });

    const ast: AiEffectAst = {
      printId: 'P1-AST-SCALE',
      status: 'COMPILE_CANDIDATE',
      clauses: [
        {
          sourceText: 'ถ้า POWER 7 ขึ้นไป และมีชื่อแตกต่างกัน 3 ใบในนรก : เพิ่ม POWER +2 ต่อการ์ดทุกๆ 10 ใบในนรก',
          conditions: [
            { kind: 'power_threshold', controller: 'self', target: 'self', comparison: 'at_least', value: 7 },
            { kind: 'hell_count', controller: 'self', minimum: 3, uniqueNames: true }
          ],
          effects: [
            {
              kind: 'modify_power',
              amount: 2,
              target: 'source_avatar',
              duration: 'END_OF_TURN',
              scalePerHellCards: { controller: 'self', everyN: 10 }
            }
          ],
          continuousEffects: [],
          unresolved: []
        }
      ],
      unsupportedReasons: []
    };

    const res = executeAstOneShot(state, ast, { actorId: 'p1', sourceInstanceId: 'p1-naga' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      // Base 7 + (2 * floor(20/10) = 4) = 11
      expect(calculateNetPower(res.state.players.p1.avatarZone[0])).toBe(11);
    }

    // Fails when requiring 4 unique names (only 3 unique names exist despite 20 cards in Hell)
    const astFailUnique: AiEffectAst = {
      ...ast,
      clauses: [
        {
          ...ast.clauses[0],
          conditions: [{ kind: 'hell_count', controller: 'self', minimum: 4, uniqueNames: true }]
        }
      ]
    };
    const resFail = executeAstOneShot(state, astFailUnique, { actorId: 'p1', sourceInstanceId: 'p1-naga' });
    expect(resFail.ok).toBe(false);
  });
});
