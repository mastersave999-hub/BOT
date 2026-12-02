import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types.js';
import { moveCardBetweenZones } from '../src/engine/gameRules.js';
import { resolveDestructionReplacement } from '../src/engine/replacement.js';
import { resolveEffectPlan } from '../src/engine/effectResolver.js';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects.js';
import { calculateEffectiveSymbol, calculateNetPower, getEffectiveNames } from '../src/engine/layers.js';
import { abortCombatIfParticipantsMissing } from '../src/engine/combatEngine.js';
import { executeAstOneShot } from '../src/engine/ai/astEngineAdapter.js';
import type { AiEffectAst } from '../src/engine/ai/effectAst.js';
import { shouldAiAct, runAiTurnStep } from '../src/engine/ai/aiDriver.js';
import {
  decodeNetMessage,
  encodeNetMessage,
  isDestructionReplacementCommandCurrent,
  type DestructionReplacementCommand
} from '../src/engine/multiplayer.js';
import { buildCacheKey, currentCacheVersionContext, EFFECT_CACHE_PROMPT_VERSION } from '../src/engine/ai/effectCache.js';

function makeCard(overrides: Partial<Card> & { name: string }): Card {
  return {
    printId: overrides.printId ?? 'P0-TEST',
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
    usedMagicTypesThisTurn: new Set(),
    ...overrides
  };
}

function buildState(p1Overrides: Partial<PlayerState> = {}, p2Overrides: Partial<PlayerState> = {}): GameState {
  return {
    id: 'p0-test-game',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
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

describe('P0.1: Destruction Replacement (ตายแทน) & Mandatory Redirect', () => {
  it('opens pendingDestructionReplacement for Idol + Ota and lets Ota die instead', () => {
    const idol = makeInstance(makeCard({ name: 'ไอดอลสาว', power: 4 }), 'p1-idol', 'p1');
    const ota = makeInstance(
      makeCard({
        name: 'โอตะผู้ภักดี',
        power: 1,
        mainEffect: 'เมื่อ Avatar "ไอดอล" ฝ่ายเรา จะถูกทำลาย สามารถนำการ์ดใบนี้ลงนรกแทนได้'
      }),
      'p1-ota',
      'p1'
    );
    const state = buildState({ avatarZone: [idol, ota] });

    const attempt = moveCardBetweenZones(state, {
      instanceId: 'p1-idol',
      actorId: 'p2',
      destination: 'hell',
      effectMove: true,
      cause: 'EFFECT'
    });

    expect(attempt.ok).toBe(true);
    expect(attempt.state.pendingDestructionReplacement).toBeDefined();
    expect(attempt.state.pendingDestructionReplacement?.candidates).toHaveLength(1);
    expect(attempt.state.pendingDestructionReplacement?.candidates[0].substituteInstanceId).toBe('p1-ota');

    const resolved = resolveDestructionReplacement(
      attempt.state,
      'p1',
      { choice: 'SUBSTITUTE', substituteInstanceId: 'p1-ota' },
      attempt.state.pendingDestructionReplacement!.expectedRevision
    );

    expect(resolved.ok).toBe(true);
    expect(resolved.state.pendingDestructionReplacement).toBeUndefined();
    expect(resolved.state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['p1-idol']);
    expect(resolved.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-ota']);
    expect(resolved.state.gameEvents?.some(e => e.event.type === 'AVATAR_DESTROYED' && e.event.instanceId === 'p1-ota')).toBe(true);
  });

  it('supports attached Modification substitute (Excalibur / Tank Ranger) and decline path', () => {
    const excalibur = makeInstance(
      makeCard({
        name: 'Excalibur',
        type: 'Magic',
        subtype: 'Modification',
        mainEffect: 'เมื่อ Avatar ที่สวมใส่การ์ดใบนี้จะถูกทำลาย ส่งการ์ดใบนี้ลงนรกแทนการถูกทำลาย'
      }),
      'p1-excalibur',
      'p1'
    );
    const knight = {
      ...makeInstance(makeCard({ name: 'อาเธอร์', power: 5 }), 'p1-knight', 'p1'),
      attachedInstances: [excalibur]
    };
    const state = buildState({ avatarZone: [knight] });

    const attempt = moveCardBetweenZones(state, {
      instanceId: 'p1-knight',
      actorId: 'p2',
      destination: 'hell',
      effectMove: true,
      cause: 'COMBAT'
    });
    expect(attempt.state.pendingDestructionReplacement?.candidates[0].sourceZone).toBe('attached');

    // Accepting substitute moves Excalibur to Hell and saves Knight
    const substituted = resolveDestructionReplacement(
      attempt.state,
      'p1',
      { choice: 'SUBSTITUTE', substituteInstanceId: 'p1-excalibur' },
      attempt.state.pendingDestructionReplacement!.expectedRevision
    );
    expect(substituted.ok).toBe(true);
    expect(substituted.state.players.p1.avatarZone[0].attachedInstances).toHaveLength(0);
    expect(substituted.state.players.p1.hell.map(c => c.instanceId)).toEqual(['p1-excalibur']);

    // Declining sends Knight to Hell normally
    const declined = resolveDestructionReplacement(
      attempt.state,
      'p1',
      { choice: 'DECLINE' },
      attempt.state.pendingDestructionReplacement!.expectedRevision
    );
    expect(declined.ok).toBe(true);
    expect(declined.state.players.p1.avatarZone).toHaveLength(0);
    expect(declined.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-knight');
  });

  it('redirects destroyed Mango Avatar straight to Magic Zone instead of Hell', () => {
    const mango = makeInstance(
      makeCard({
        name: 'มะม่วงน้ำดอกไม้',
        power: 2,
        mainEffect: 'เมื่อ Avatar ใบนี้ถูกทำลาย นำการ์ดใบนี้ไปไว้ที่ Magic Zone ฝ่ายเราแทน'
      }),
      'p1-mango',
      'p1'
    );
    const state = buildState({ avatarZone: [mango] });

    const moved = moveCardBetweenZones(state, {
      instanceId: 'p1-mango',
      actorId: 'p2',
      destination: 'hell',
      effectMove: true,
      cause: 'EFFECT'
    });

    expect(moved.ok).toBe(true);
    expect(moved.state.pendingDestructionReplacement).toBeUndefined();
    expect(moved.state.players.p1.hell).toHaveLength(0);
    expect(moved.state.players.p1.magicZone.map(c => c.instanceId)).toEqual(['p1-mango']);
  });
});

describe('P0.2: Life Flip Critical Sync & Face-Up Life Scaling', () => {
  it('sets isCritical when flipping the 5th life card face-up and updates both-sides เปรต aura', () => {
    const pret = makeInstance(
      makeCard({
        name: 'บุญลือ วีรบุรุษเปรต',
        power: 2,
        mainEffect: 'ต่อเนื่อง การ์ดใบนี้ POWER จะเพิ่มตามจำนวน LIFE Card ของทั้ง 2 ฝ่าย ที่ถูกหงายอยู่ ใบละ 1'
      }),
      'p1-pret',
      'p1'
    );
    const initial = recomputeContinuousEffects(buildState({ avatarZone: [pret] }));
    expect(calculateNetPower(initial.players.p1.avatarZone[0])).toBe(2);

    const flippedRes = resolveEffectPlan(initial, {
      actorId: 'p1',
      effects: [
        { kind: 'flip_life', playerId: 'p1', face: 'up', count: 5 },
        { kind: 'flip_life', playerId: 'p2', face: 'up', count: 2 }
      ]
    });
    expect(flippedRes.ok).toBe(true);
    const flipped = flippedRes.state;

    expect(flipped.players.p1.isCritical).toBe(true);
    expect(flipped.players.p2.isCritical).toBe(false);
    expect(flipped.gameEvents?.filter(e => e.event.type === 'LIFE_REVEALED')).toHaveLength(7);
    // 2 base + 7 face-up life across both players = 9
    expect(calculateNetPower(flipped.players.p1.avatarZone[0])).toBe(9);
  });
});

describe('P0.3: Magic Zone Ownership Safety & Battle Fizzle', () => {
  it('relocates opponent Avatar with attachments via moveCardBetweenZones and returns it to original owner on destroy', () => {
    const sword = makeInstance(makeCard({ name: 'ดาบ', type: 'Magic', subtype: 'Modification' }), 'p2-sword', 'p2');
    const victim = {
      ...makeInstance(makeCard({ name: 'เหยื่อพี่หน่วง', power: 4 }), 'p2-victim', 'p2'),
      attachedInstances: [sword]
    };
    const state = buildState({}, { avatarZone: [victim] });

    const stolenRes = resolveEffectPlan(state, {
      actorId: 'p1',
      effects: [{ kind: 'relocate_avatar_to_magic_zone', targetId: 'p2-victim', controllerId: 'p1' }]
    });
    expect(stolenRes.ok).toBe(true);
    const stolen = stolenRes.state;

    expect(stolen.players.p1.magicZone.map(c => c.instanceId)).toEqual(['p2-victim']);
    expect(stolen.players.p1.magicZone[0].controllerId).toBe('p1');
    expect(stolen.players.p1.magicZone[0].originalOwnerId).toBe('p2');
    expect(stolen.players.p2.hell.map(c => c.instanceId)).toEqual(['p2-sword']);

    // When destroyed from p1's Magic Zone, it goes back to p2's Hell (originalOwnerId)
    const destroyed = moveCardBetweenZones(stolen, {
      instanceId: 'p2-victim',
      actorId: 'p1',
      destination: 'hell',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(destroyed.ok).toBe(true);
    expect(destroyed.state.players.p1.magicZone).toHaveLength(0);
    expect(destroyed.state.players.p2.hell.map(c => c.instanceId)).toEqual(['p2-sword', 'p2-victim']);
  });

  it('fizzles battle cleanly if defender dodges into Magic Zone', () => {
    const attacker = makeInstance(makeCard({ name: 'ผู้โจมตี', power: 5 }), 'p1-atk', 'p1');
    const pillar = makeInstance(makeCard({ name: 'เสามงคล', power: 2 }), 'p2-pillar', 'p2');
    const state: GameState = {
      ...buildState({ avatarZone: [attacker] }, { avatarZone: [pillar] }),
      currentPhase: 'BATTLE',
      battleContext: {
        attackerInstanceId: 'p1-atk',
        targetType: 'AVATAR',
        targetPlayerId: 'p2',
        targetInstanceId: 'p2-pillar',
        step: 3,
        snapshotPower: 5,
        unityHelpers: [],
        isDirectEggKick: false
      }
    };

    const dodgedRes = resolveEffectPlan(state, {
      actorId: 'p2',
      effects: [{ kind: 'relocate_avatar_to_magic_zone', targetId: 'p2-pillar', controllerId: 'p2' }]
    });
    expect(dodgedRes.ok).toBe(true);
    const checked = abortCombatIfParticipantsMissing(dodgedRes.state);
    expect(checked.battleContext).toBeUndefined();
    expect(checked.players.p2.magicZone.map(c => c.instanceId)).toEqual(['p2-pillar']);
  });
});

describe('P0.4: Card Identity Mutation (change_name & nullify symbol)', () => {
  it('changes Avatar name to ขี้ and nullifies its Symbol via AI AST', () => {
    const target = makeInstance(makeCard({ name: 'เทพเจ้ามังกร', symbol: 'เทพ', power: 6 }), 'p2-boss', 'p2');
    const state = buildState({}, { avatarZone: [target] });

    const ast: AiEffectAst = {
      printId: 'POOP-KING',
      status: 'COMPILE_CANDIDATE',
      clauses: [
        {
          sourceText: 'เปลี่ยนชื่อ Avatar ฝ่ายตรงข้าม 1 ใบเป็น "ขี้" และลบ Symbol ของการ์ดใบนั้นจนจบเทิร์น',
          conditions: [],
          selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
          effects: [
            { kind: 'change_name', newName: 'ขี้', target: 'selected_avatar', duration: 'END_OF_TURN' },
            { kind: 'change_symbol', symbol: '', nullify: true, target: 'selected_avatar', duration: 'END_OF_TURN' }
          ],
          continuousEffects: [],
          unresolved: []
        }
      ],
      unsupportedReasons: []
    };

    const res = executeAstOneShot(state, ast, { actorId: 'p1', selectedTargetIds: ['p2-boss'] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const mutated = res.state.players.p2.avatarZone[0];
      expect(getEffectiveNames(mutated)).toEqual(['ขี้']);
      expect(calculateEffectiveSymbol(mutated)).toBeNull();
    }
  });
});

describe('P0 Safeguards: AI Bot, Multiplayer Command & Prompt v7 Cache Invalidation', () => {
  it('AI Bot resolves pendingDestructionReplacement autonomously without soft-locking', () => {
    const idol = makeInstance(makeCard({ name: 'ไอดอลสาว', power: 5 }), 'p2-idol', 'p2');
    const ota = makeInstance(
      makeCard({
        name: 'โอตะผู้ภักดี',
        power: 1,
        mainEffect: 'เมื่อ Avatar "ไอดอล" ฝ่ายเรา จะถูกทำลาย สามารถนำการ์ดใบนี้ลงนรกแทนได้'
      }),
      'p2-ota',
      'p2'
    );
    const state = buildState({}, { avatarZone: [idol, ota] });
    const pending = moveCardBetweenZones(state, {
      instanceId: 'p2-idol',
      actorId: 'p1',
      destination: 'hell',
      effectMove: true,
      cause: 'EFFECT'
    }).state;

    expect(shouldAiAct(pending, 'p2')).toBe(true);
    expect(shouldAiAct(pending, 'p1')).toBe(false);

    const outcome = runAiTurnStep(pending, 'p2');
    expect(outcome.kind).toBe('APPLIED');
    expect(outcome.state.pendingDestructionReplacement).toBeUndefined();
    expect(outcome.state.players.p2.avatarZone.map(c => c.instanceId)).toEqual(['p2-idol']);
    expect(outcome.state.players.p2.hell.map(c => c.instanceId)).toEqual(['p2-ota']);
  });

  it('validates and decodes DESTRUCTION_REPLACEMENT_COMMAND for host-authoritative Multiplayer', () => {
    const idol = makeInstance(makeCard({ name: 'ไอดอลสาว', power: 4 }), 'p2-idol', 'p2');
    const ota = makeInstance(
      makeCard({
        name: 'โอตะผู้ภักดี',
        power: 1,
        mainEffect: 'เมื่อ Avatar "ไอดอล" ฝ่ายเรา จะถูกทำลาย สามารถนำการ์ดใบนี้ลงนรกแทนได้'
      }),
      'p2-ota',
      'p2'
    );
    const pendingState = moveCardBetweenZones(buildState({}, { avatarZone: [idol, ota] }), {
      instanceId: 'p2-idol',
      actorId: 'p1',
      destination: 'hell',
      effectMove: true,
      cause: 'EFFECT'
    }).state;

    const cmd: DestructionReplacementCommand = {
      kind: 'USE_DESTRUCTION_REPLACEMENT',
      playerId: 'p2',
      commandId: 'cmd-replace-1',
      expectedRevision: pendingState.pendingDestructionReplacement!.expectedRevision,
      substituteInstanceId: 'p2-ota'
    };

    const decoded = decodeNetMessage(encodeNetMessage({ type: 'DESTRUCTION_REPLACEMENT_COMMAND', command: cmd }));
    expect(decoded).not.toBeNull();
    expect(isDestructionReplacementCommandCurrent(pendingState, cmd, 'p2')).toBe(true);
    // Rejects wrong player or unknown substitute
    expect(isDestructionReplacementCommandCurrent(pendingState, cmd, 'p1')).toBe(false);
    expect(
      isDestructionReplacementCommandCurrent(pendingState, { ...cmd, substituteInstanceId: 'non-existent' }, 'p2')
    ).toBe(false);
  });

  it('invalidates v6 cached card compilations under Prompt v7+ cache keys', () => {
    expect(Number(EFFECT_CACHE_PROMPT_VERSION)).toBeGreaterThanOrEqual(7);
    const currentKey = buildCacheKey({
      printId: 'POOP-KING',
      mainEffect: 'เปลี่ยนชื่อ Avatar ฝ่ายตรงข้าม 1 ใบเป็น "ขี้"',
      context: currentCacheVersionContext('gemini-3.8-flash')
    });
    const v6Key = buildCacheKey({
      printId: 'POOP-KING',
      mainEffect: 'เปลี่ยนชื่อ Avatar ฝ่ายตรงข้าม 1 ใบเป็น "ขี้"',
      context: { ...currentCacheVersionContext('gemini-3.8-flash'), promptVersion: '6' }
    });
    expect(currentKey).toContain(`:prompt${EFFECT_CACHE_PROMPT_VERSION}:`);
    expect(currentKey).not.toBe(v6Key);
  });
});
