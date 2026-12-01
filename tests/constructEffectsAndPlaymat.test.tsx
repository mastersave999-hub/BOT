import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Playmat } from '../src/components/game/Playmat';
import { CardView } from '../src/components/game/CardView';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { calculateNetPower } from '../src/engine/layers';
import { avatarHasKeyword } from '../src/engine/abilityEngine';
import {
  canDeclareAttack,
  isUnityBlockedByConstruct,
  payCombatKeyword,
  validateAttackTarget
} from '../src/engine/combatKeywords';
import { moveCardBetweenZones, validateConstructZone } from '../src/engine/gameRules';
import { transitionGamePhase } from '../src/engine/turnEngine';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

vi.mock('../src/engine/soundEngine', () => ({
  getSoundPreferences: () => ({ muted: true, volume: 0 }),
  playSfx: vi.fn(),
  toggleSoundMuted: vi.fn(),
}));

const ALL_CARDS: Card[] = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'cards_clean.json'), 'utf8')
);

function findRealCard(printId: string): Card {
  const found = ALL_CARDS.find(c => c.printId === printId);
  if (!found) throw new Error(`Card ${printId} not found in cards_clean.json`);
  return found;
}

function makeInstance(card: Card, ownerId: string, instanceId: string, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeAvatar(
  instanceId: string,
  ownerId: string,
  opts: Partial<Card> = {}
): CardInstance {
  return makeInstance(
    {
      printId: opts.printId ?? instanceId,
      name: opts.name ?? instanceId,
      type: 'Avatar',
      subtype: null,
      cost: opts.cost ?? 2,
      gem: opts.gem ?? 1,
      power: opts.power ?? 3,
      symbol: opts.symbol ?? 'คน',
      color: opts.color ?? 'แดง',
      rarity: 'C',
      mainEffect: opts.mainEffect ?? '',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      imageUrl: opts.imageUrl ?? 'https://cdn.bottcg.com/cards/sample.png'
    },
    ownerId,
    instanceId
  );
}

function makeLife(instanceId: string, ownerId: string, isFaceUp = false): CardInstance {
  return makeInstance(
    {
      printId: instanceId,
      name: instanceId,
      type: 'Life',
      subtype: null,
      cost: 0,
      gem: 0,
      power: 0,
      color: 'ไร้สี',
      rarity: 'C',
      mainEffect: '',
      isOnlyOne: false,
      isBias: false,
      isCollab: false,
      imageUrl: ''
    },
    ownerId,
    instanceId,
    { isFaceUp }
  );
}

function makePlayer(id: string, seat: number, partial: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id === 'p1' ? 'ผู้เล่น 1' : 'คู่แข่ง',
    seat,
    deck: [],
    hand: [],
    lifeDeck: [makeLife(`${id}-life-1`, id), makeLife(`${id}-life-2`, id)],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...partial
  };
}

function makeState(p1Partial: Partial<PlayerState>, p2Partial: Partial<PlayerState>, overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'construct-effects-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 1,
    players: {
      p1: makePlayer('p1', 0, p1Partial),
      p2: makePlayer('p2', 1, p2Partial)
    },
    landMagicZone: null,
    eventLog: [],
    ...overrides
  };
}

describe('Construct continuous, protection, combat & destruction effects', () => {
  it('BT06-064 เวทีเพื่อชีวิต buffs own Avatars +1 ONLY during own Battle Phase', () => {
    const stage = makeInstance(findRealCard('BT06-064'), 'p1', 'c-stage');
    const ally = makeAvatar('p1-a1', 'p1', { power: 3 });
    const enemy = makeAvatar('p2-a1', 'p2', { power: 3 });
    const mainState = recomputeContinuousEffects(makeState({ constructZone: [stage], avatarZone: [ally] }, { avatarZone: [enemy] }));
    expect(calculateNetPower(mainState.players.p1.avatarZone[0])).toBe(3);

    const battleState = transitionGamePhase(mainState, 'p1', 'BATTLE');
    expect(calculateNetPower(battleState.players.p1.avatarZone[0])).toBe(4);
    expect(calculateNetPower(battleState.players.p2.avatarZone[0])).toBe(3);

    const endState = transitionGamePhase(battleState, 'p1', 'END');
    expect(calculateNetPower(endState.players.p1.avatarZone[0])).toBe(3);
  });

  it('BT08-067 สนามของนักวิ่งตัวจริง buffs ONLY Cost 0 Avatars', () => {
    const field = makeInstance(findRealCard('BT08-067'), 'p1', 'c-runner');
    const cost0 = makeAvatar('p1-c0', 'p1', { cost: 0, power: 1 });
    const cost2 = makeAvatar('p1-c2', 'p1', { cost: 2, power: 3 });
    const state = recomputeContinuousEffects(makeState({ constructZone: [field], avatarZone: [cost0, cost2] }, {}));
    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(2);
    expect(calculateNetPower(state.players.p1.avatarZone[1])).toBe(3);
  });

  it('BT06-067 กองไฟลูกเสือ grants สามัคคี continuously ONLY to Cost <= 2 Avatars', () => {
    const campfire = makeInstance(findRealCard('BT06-067'), 'p1', 'c-camp');
    const low = makeAvatar('p1-low', 'p1', { cost: 2, power: 2 });
    const high = makeAvatar('p1-high', 'p1', { cost: 4, power: 4 });
    const state = recomputeContinuousEffects(makeState({ constructZone: [campfire], avatarZone: [low, high] }, {}));
    expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'สามัคคี')).toBe(true);
    expect(avatarHasKeyword(state.players.p1.avatarZone[1], 'สามัคคี')).toBe(false);
  });

  it('BT10-074 ZeedZad Server grants ลูกฮึด ONLY to แก๊งขยะ Avatars', () => {
    const server = makeInstance(findRealCard('BT10-074'), 'p1', 'c-zeed');
    const gang = makeAvatar('p1-gang', 'p1', { name: 'หัวหน้า แก๊งขยะ', power: 2 });
    const other = makeAvatar('p1-other', 'p1', { name: 'นักรบทั่วไป', power: 2 });
    const state = recomputeContinuousEffects(makeState({ constructZone: [server], avatarZone: [gang, other] }, {}));
    expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'ลูกฮึด')).toBe(true);
    expect(avatarHasKeyword(state.players.p1.avatarZone[1], 'ลูกฮึด')).toBe(false);
  });

  it('SD06-018 ค่ายบางระจัน buffs +1 & grants โล่มนุษย์ + สามัคคี to matching Text Box Avatars, and sends own Avatars to Hell when destroyed', () => {
    const camp = makeInstance(findRealCard('SD06-018'), 'p1', 'c-bangrajan');
    const brAvatar = makeAvatar('p1-br', 'p1', { power: 3, mainEffect: 'ถ้ามี "ค่ายบางระจัน" บนสนาม POWER +1' });
    const normalAvatar = makeAvatar('p1-norm', 'p1', { power: 3, mainEffect: '' });
    const state = recomputeContinuousEffects(makeState({ constructZone: [camp], avatarZone: [brAvatar, normalAvatar] }, {}));

    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(4);
    expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'โล่มนุษย์')).toBe(true);
    expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'สามัคคี')).toBe(true);
    expect(calculateNetPower(state.players.p1.avatarZone[1])).toBe(3);

    const destroyed = moveCardBetweenZones(state, {
      instanceId: camp.instanceId,
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'COMBAT'
    });
    expect(destroyed.ok).toBe(true);
    expect(destroyed.state.players.p1.constructZone).toHaveLength(0);
    expect(destroyed.state.players.p1.avatarZone).toHaveLength(0);
    expect(destroyed.state.players.p1.hell.map(c => c.instanceId)).toEqual(
      expect.arrayContaining(['c-bangrajan', 'p1-br', 'p1-norm'])
    );
  });

  it('SD07-020 ด่านเฮาโลก๋วน buffs Purple ขุนพล +1 and blocks opponent from using สามัคคี', () => {
    const pass = makeInstance(findRealCard('SD07-020'), 'p2', 'c-hulao');
    const purpleGeneral = makeAvatar('p2-gen', 'p2', { name: 'ขุนพล ลิโป้', color: 'ม่วง', power: 4 });
    const redGeneral = makeAvatar('p2-red', 'p2', { name: 'ขุนพล กวนอู', color: 'แดง', power: 4 });
    const p1Attacker = makeAvatar('p1-att', 'p1', { power: 4 });
    const p1Helper = makeAvatar('p1-help', 'p1', { power: 2, mainEffect: 'สามัคคี' });
    const state = recomputeContinuousEffects(
      makeState(
        { avatarZone: [p1Attacker, p1Helper] },
        { constructZone: [pass], avatarZone: [purpleGeneral, redGeneral] },
        { currentPhase: 'BATTLE' }
      )
    );

    expect(calculateNetPower(state.players.p2.avatarZone[0])).toBe(5);
    expect(calculateNetPower(state.players.p2.avatarZone[1])).toBe(4);
    expect(isUnityBlockedByConstruct(state, 'p1')).toBe(true);
    expect(isUnityBlockedByConstruct(state, 'p2')).toBe(false);
    expect(payCombatKeyword(state, 'p1-att', 'p1-help', 'สามัคคี')).toBeNull();
  });

  it('BT06-068 ป้อมยาม blocks opponent from attacking LIFE while on Construct Zone', () => {
    const guardPost = makeInstance(findRealCard('BT06-068'), 'p2', 'c-guard');
    const attacker = makeAvatar('p1-att', 'p1', { power: 5 });
    const state = recomputeContinuousEffects(
      makeState({ avatarZone: [attacker] }, { constructZone: [guardPost] }, { currentPhase: 'BATTLE' })
    );

    expect(canDeclareAttack(state, 'p1-att', { type: 'LIFE', playerId: 'p2' })).toBe(false);
    expect(validateAttackTarget(state, 'p1-att', { type: 'LIFE', playerId: 'p2' })).toContain('ป้อมยาม');
    // Attacking the Construct itself is still legal
    expect(canDeclareAttack(state, 'p1-att', { type: 'CONSTRUCT', playerId: 'p2', instanceId: 'c-guard' })).toBe(true);
  });

  it('BT08-068 ยิมทมิฬ buffs บึงทมิฬ People +1 & สามัคคี, and cannot be attacked while วอเตอร์แมน is on field', () => {
    const gym = makeInstance(findRealCard('BT08-068'), 'p2', 'c-gym');
    const waterman = makeAvatar('p2-wm', 'p2', { name: 'วอเตอร์แมน บึงทมิฬ People', power: 3 });
    const attacker = makeAvatar('p1-att', 'p1', { power: 5 });
    const state = recomputeContinuousEffects(
      makeState({ avatarZone: [attacker] }, { constructZone: [gym], avatarZone: [waterman] }, { currentPhase: 'BATTLE' })
    );

    expect(calculateNetPower(state.players.p2.avatarZone[0])).toBe(4);
    expect(avatarHasKeyword(state.players.p2.avatarZone[0], 'สามัคคี')).toBe(true);
    expect(canDeclareAttack(state, 'p1-att', { type: 'CONSTRUCT', playerId: 'p2', instanceId: 'c-gym' })).toBe(false);
  });

  it('BT10-073 ดวงจันทร์วันเพ็ญ protects itself from effect destruction while ค่ายบางระจัน ally is present, but not from combat', () => {
    const moon = makeInstance(findRealCard('BT10-073'), 'p1', 'c-moon');
    const brAlly = makeAvatar('p1-br', 'p1', { power: 3, mainEffect: 'ค่ายบางระจัน' });
    const state = recomputeContinuousEffects(makeState({ constructZone: [moon], avatarZone: [brAlly] }, {}));

    expect(calculateNetPower(state.players.p1.avatarZone[0])).toBe(4);
    expect(avatarHasKeyword(state.players.p1.avatarZone[0], 'โล่มนุษย์')).toBe(true);

    // Effect destruction is prevented
    const effectTry = moveCardBetweenZones(state, {
      instanceId: 'c-moon',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(effectTry.state.players.p1.constructZone).toHaveLength(1);

    // Combat destruction still succeeds
    const combatTry = moveCardBetweenZones(state, {
      instanceId: 'c-moon',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'COMBAT'
    });
    expect(combatTry.state.players.p1.constructZone).toHaveLength(0);
  });

  it('BT11-073 รูปประจำบ้าน and BT12-075 โต๊ะกลมของเหล่าอัศวิน grant control-change immunity', () => {
    const portrait = makeInstance(findRealCard('BT11-073'), 'p1', 'c-portrait');
    const ally = makeAvatar('p1-a1', 'p1', { power: 3 });
    const state = recomputeContinuousEffects(makeState({ constructZone: [portrait], avatarZone: [ally] }, {}));
    expect(state.players.p1.avatarZone[0].controlChangeImmune).toBe(true);

    const table = makeInstance(findRealCard('BT12-075'), 'p1', 'c-table');
    const knights = [
      makeAvatar('k1', 'p1', { name: 'อัศวินโต๊ะกลม กาเวน', power: 2 }),
      makeAvatar('k2', 'p1', { name: 'อัศวินโต๊ะกลม แลนสล็อต', power: 2 }),
      makeAvatar('k3', 'p1', { name: 'อัศวินโต๊ะกลม เพอร์ซิวัล', power: 2 }),
      makeAvatar('k4', 'p1', { name: 'เมอลิน', power: 2 })
    ];
    const tableState = recomputeContinuousEffects(makeState({ constructZone: [table], avatarZone: knights }, {}));
    expect(calculateNetPower(tableState.players.p1.avatarZone[0])).toBe(3);
    expect(tableState.players.p1.avatarZone[0].controlChangeImmune).toBe(true);
  });

  it('BT08-066 เรือรบโบราณ permits up to 3 duplicate copies in Construct Zone', () => {
    const shipCard = findRealCard('BT08-066');
    const err = validateConstructZone({
      constructZone: [
        makeInstance(shipCard, 'p1', 'ship-1'),
        makeInstance(shipCard, 'p1', 'ship-2'),
        makeInstance(shipCard, 'p1', 'ship-3')
      ]
    });
    expect(err).toBeNull();
  });

  it('SD06-019 วัดคู่บ้านคู่เมือง adds +2 to scout_cards count when resolved from a Construct', () => {
    const temple = makeInstance(findRealCard('SD06-019'), 'p1', 'c-temple');
    const scoutSource = makeInstance(findRealCard('BT11-074'), 'p1', 'c-pansakul');
    const deck = Array.from({ length: 10 }, (_, i) => makeAvatar(`d-${i}`, 'p1'));
    const state = recomputeContinuousEffects(
      makeState({ constructZone: [temple, scoutSource], deck }, {})
    );
    const resolved = resolveEffectPlan(state, {
      actorId: 'p1',
      sourceInstanceId: scoutSource.instanceId,
      effects: [{ kind: 'scout_cards', playerId: 'p1', count: 5, destination: 'hand', selectionMin: 0, selectionMax: 1 }]
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.state.pendingDeckChoice?.candidateInstanceIds).toHaveLength(7);
  });
});

describe('Construct full-card Playmat rendering and inspection', () => {
  it('CardView renders full Construct artwork and POWER badge', () => {
    const construct = makeInstance(findRealCard('SD06-018'), 'p1', 'c-br');
    const html = renderToStaticMarkup(<CardView cardInstance={construct} size="sm" onClick={() => {}} />);
    expect(html).toContain('aria-label="ค่ายบางระจัน"');
    expect(html).toContain('aria-label="POWER 6"');
    expect(html).toContain('w-16 h-24');
    expect(html).toContain(construct.card.imageUrl);
  });

  it('Playmat renders both own and opponent Constructs as full CardView cards with ⚡ สั่งใช้ badge when ready', () => {
    const ownConstruct = makeInstance(findRealCard('BT07-072'), 'p1', 'c-talkshow');
    const oppConstruct = makeInstance(findRealCard('BT06-068'), 'p2', 'c-guard');
    const state = recomputeContinuousEffects(
      makeState(
        { constructZone: [ownConstruct], avatarZone: [makeAvatar('p1-a1', 'p1')] },
        { constructZone: [oppConstruct] },
        { currentPhase: 'MAIN' }
      )
    );
    const html = renderToStaticMarkup(
      <Playmat initialState={state} currentUserId="p1" onExitToMenu={() => {}} />
    );
    // Both own and opponent Constructs render as full CardView tiles (w-16 h-24) with POWER badges
    expect(html).toContain('aria-label="ยานรายการ เถียงทันหน่วง"');
    expect(html).toContain('aria-label="POWER 2"');
    expect(html).toContain('aria-label="ป้อมยาม"');
    expect(html).toContain('aria-label="POWER 3"');
    expect(html).toContain('สั่งใช้');
  });
});
