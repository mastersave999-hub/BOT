import { describe, expect, it } from 'vitest';
import cardsClean from '../cards_clean.json';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { declareCombatAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { checkModificationEquip } from '../src/engine/equipLegality';
import { applySummonCostHooks } from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower, cardMatchesName } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { preventDestruction } from '../src/engine/prevention';
import { executeDrawPhase, finishEndPhaseTurn } from '../src/engine/turnEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

const catalog = cardsClean as Card[];

const DECK_MAIN: Array<{ printId: string; count: number }> = [
  { printId: 'BT01-038', count: 2 },
  { printId: 'BT01-039', count: 1 },
  { printId: 'BT01-040', count: 4 },
  { printId: 'BT01-041', count: 2 },
  { printId: 'BT02-045', count: 2 },
  { printId: 'BT03-049', count: 3 },
  { printId: 'BT04-046', count: 2 },
  { printId: 'BT04-056', count: 4 },
  { printId: 'BT05-042', count: 4 },
  { printId: 'BT06-037', count: 1 },
  { printId: 'BT06-043', count: 2 },
  { printId: 'BT06-044', count: 2 },
  { printId: 'BT06-049', count: 2 },
  { printId: 'BT06-056', count: 2 },
  { printId: 'BT08-039', count: 4 },
  { printId: 'BT08-040', count: 4 },
  { printId: 'CC01-019', count: 4 },
  { printId: 'ODY1-083', count: 1 },
  { printId: 'SD04-006', count: 2 },
  { printId: 'SD04-008', count: 2 }
];

const DECK_LIFE = ['BT01-052', 'BT05-071', 'BT05-073', 'BT05-074', 'SD04-024'];

function deckCard(printId: string): Card {
  const found = catalog.find(c => c.printId === printId);
  if (!found) throw new Error(`Card ${printId} not found`);
  return { ...found };
}

function inst(instanceId: string, ownerId: string, card: Card): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp: true,
    attachedInstances: [],
    layerModifiers: []
  };
}

function makePlayer(id: string): PlayerState {
  return {
    id,
    name: id.toUpperCase(),
    deck: [],
    hand: [],
    avatarZone: [],
    magicZone: [],
    constructZone: [],
    hell: [],
    darkDimension: [],
    lifeDeck: [],
    isCritical: false,
    usedMagicTypesThisTurn: new Set(),
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    hasDiscardedForCost: false,
    avatarSummonsThisTurn: 0
  };
}

function makeState(): GameState {
  return {
    id: 'general-v2-test',
    turnNumber: 2,
    currentPhase: 'MAIN',
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    players: {
      p1: makePlayer('p1'),
      p2: makePlayer('p2')
    },
    isFirstTurn: false,
    triggerUsage: [],
    gameEvents: [],
    eventLog: []
  };
}

describe('# พลเอกลงสนาม v.2 deck — 100% AUTO', () => {
  it('verifies all 25 unique cards (50 Main + 5 Life) are VERIFIED_WORKING', () => {
    expect(DECK_MAIN.reduce((sum, e) => sum + e.count, 0)).toBe(50);
    expect(DECK_LIFE).toHaveLength(5);
    const allIds = [...DECK_MAIN.map(e => e.printId), ...DECK_LIFE];
    for (const pid of allIds) {
      const card = deckCard(pid);
      const cls = classifyCard(card);
      expect(cls.status, `${pid} (${card.name}): ${cls.reason ?? ''}`).toBe('VERIFIED_WORKING');
    }
  });

  it('BT08-040 grants name "ทหาร" to Green {Symbol คน} allies and enables BT04-056 (+3 POWER) & BT06-056 equip', () => {
    const state = makeState();
    const drill = inst('p1-drill', 'p1', deckCard('BT08-040'));
    const greenHuman = inst('p1-green-human', 'p1', deckCard('BT06-043')); // พลเอกปั๊ดโธ่ (Green / คน)
    const rifle = inst('p1-rifle', 'p1', deckCard('BT04-056'));
    const coolBomb = deckCard('BT06-056');

    greenHuman.attachedInstances.push(rifle);
    state.players.p1.avatarZone.push(drill, greenHuman);

    const recomputed = recomputeContinuousEffects(state);
    const liveGreen = recomputed.players.p1.avatarZone.find(a => a.instanceId === 'p1-green-human')!;

    expect(cardMatchesName(liveGreen, 'ทหาร')).toBe(true);
    expect(checkModificationEquip(rifle.card, liveGreen.card, liveGreen).legal).toBe(true);
    expect(checkModificationEquip(coolBomb, liveGreen.card, liveGreen).legal).toBe(true);
    expect(calculateNetPower(liveGreen)).toBe((greenHuman.card.power ?? 0) + 3);
  });

  it('BT05-042 paid as Cost to summon a Green Avatar grants opponent Magic immunity until end of opponent next turn', () => {
    const state = makeState();
    const bioHero = inst('p1-bio', 'p1', deckCard('BT05-042'));
    const summonedGreen = inst('p1-green', 'p1', deckCard('BT06-043'));
    state.players.p1.avatarZone.push(summonedGreen);

    const hooked = applySummonCostHooks(state, 'p1', [bioHero], summonedGreen);
    const liveGreen = hooked.state.players.p1.avatarZone[0];
    expect(liveGreen.immuneToOpponentMagicUntilTurnNumber).toBe(3);

    // Opponent Magic destruction is prevented on turn 2 and turn 3
    expect(preventDestruction(hooked.state, 'p2', liveGreen.instanceId, 'EFFECT', { sourceCardType: 'Magic' }).prevented).toBe(true);
    // Own Magic destruction is NOT prevented
    expect(preventDestruction(hooked.state, 'p1', liveGreen.instanceId, 'EFFECT', { sourceCardType: 'Magic' }).prevented).toBe(false);
    // Opponent Avatar ability destruction is NOT prevented
    expect(preventDestruction(hooked.state, 'p2', liveGreen.instanceId, 'EFFECT', { sourceCardType: 'Avatar' }).prevented).toBe(false);
  });

  it('BT06-049 sends 3 distinct "พลเอก" to Hell, wipes opponent field & hand, and summons up to 3 distinct "ทหาร"/"รด." from Deck', () => {
    const state = makeState();
    const g1 = inst('p1-g1', 'p1', deckCard('BT06-043'));
    const g2 = inst('p1-g2', 'p1', deckCard('BT06-044'));
    const g3 = inst('p1-g3', 'p1', deckCard('SD04-006'));
    const planMagic = inst('p1-plan', 'p1', deckCard('BT06-049'));
    state.players.p1.avatarZone.push(g1, g2, g3);
    state.players.p1.magicZone.push(planMagic);
    state.players.p1.deck.push(
      inst('d-s1', 'p1', deckCard('BT08-039')), // ราชา รด.
      inst('d-s2', 'p1', deckCard('BT08-040')), // จ่าอเวจี ทหารครูฝึก
      inst('d-s3', 'p1', deckCard('CC01-019')), // หมวดเงียบ ทหารรับจ้าง
      inst('d-other', 'p1', deckCard('BT05-042'))
    );

    const oppAv = inst('p2-av', 'p2', deckCard('SD04-006'));
    const oppHand = inst('p2-h1', 'p2', deckCard('BT05-042'));
    state.players.p2.avatarZone.push(oppAv);
    state.players.p2.hand.push(oppHand);

    const res = executeCardAbility(state, 'p1', planMagic, 'MAGIC_CAST');
    expect(res.state.players.p1.hell.map(c => c.instanceId).sort()).toEqual(['p1-g1', 'p1-g2', 'p1-g3']);
    expect(res.state.players.p2.avatarZone).toHaveLength(0);
    expect(res.state.players.p2.hand).toHaveLength(0);
    expect(res.state.players.p2.hell.map(c => c.instanceId).sort()).toEqual(['p2-av', 'p2-h1']);
    expect(res.state.players.p1.avatarZone.map(c => c.instanceId).sort()).toEqual(['d-s1', 'd-s2', 'd-s3']);
  });

  it('BT06-056 grants +5 POWER on attack and destroys the equipped Avatar after combat', () => {
    const state = makeState();
    state.currentPhase = 'BATTLE';
    const attacker = inst('p1-att', 'p1', deckCard('BT08-040')); // POWER 2
    const mod = inst('p1-mod', 'p1', deckCard('BT06-056'));
    attacker.attachedInstances.push(mod);
    const defender = inst('p2-def', 'p2', { ...deckCard('SD04-006'), power: 5 });
    state.players.p1.avatarZone.push(attacker);
    state.players.p2.avatarZone.push(defender);

    const declared = declareCombatAttack(state, attacker.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: defender.instanceId });
    expect(declared).not.toBeNull();
    // Attacker POWER became 2 + 5 = 7 > defender POWER 5
    expect(declared!.battleContext?.snapshotPower).toBe((attacker.card.power ?? 0) + 5);

    const resolved = resolveDeclaredBattle(declared!);
    expect(resolved.ok).toBe(true);
    // Defender destroyed by 7 > 5, AND attacker destroyed afterward by BT06-056!
    expect(resolved.state.players.p2.hell.some(c => c.instanceId === defender.instanceId)).toBe(true);
    expect(resolved.state.players.p1.hell.some(c => c.instanceId === attacker.instanceId)).toBe(true);
  });

  it('BT08-039 scouts top 2, summons eligible Soldier/ROTC {Symbol คน} (not ราชา รด.), and gains +1 POWER', () => {
    const state = makeState();
    const king = inst('p1-king', 'p1', deckCard('BT08-039'));
    state.players.p1.avatarZone.push(king);
    state.players.p1.deck.push(
      inst('d1', 'p1', deckCard('BT08-039')), // another ราชา รด. -> ineligible
      inst('d2', 'p1', deckCard('CC01-019')), // หมวดเงียบ ทหารรับจ้าง ({Symbol คน}) -> eligible!
      inst('d3', 'p1', deckCard('BT05-042'))
    );
    const basePower = calculateNetPower(king);
    const recomputed = recomputeContinuousEffects(state);
    const legal = deriveLegalActivatedAbilities(recomputed, 'p1', king, 'avatarZone');
    expect(legal.some(a => a.canActivate)).toBe(true);

    const activated = activateRegisteredCardTextAbility(recomputed, king.instanceId, 0, { actorId: 'p1' });
    expect(activated.ok).toBe(true);
    expect(activated.state.players.p1.avatarZone.some(c => c.instanceId === 'd2')).toBe(true);
    const liveKing = activated.state.players.p1.avatarZone.find(c => c.instanceId === king.instanceId)!;
    expect(calculateNetPower(liveKing)).toBe(basePower + 1);
  });

  it('CC01-019 rests opponent Avatar and blocks its wake until CC01-019 leaves Avatar Zone', () => {
    const state = makeState();
    const lt = inst('p1-lt', 'p1', deckCard('CC01-019'));
    const opp = inst('p2-opp', 'p2', deckCard('SD04-006'));
    state.players.p1.avatarZone.push(lt);
    state.players.p2.avatarZone.push(opp);
    state.players.p2.deck.push(inst('p2-d1', 'p2', deckCard('BT05-042')), inst('p2-d2', 'p2', deckCard('BT05-042')));

    const recomputed = recomputeContinuousEffects(state);
    const legal = deriveLegalActivatedAbilities(recomputed, 'p1', lt, 'avatarZone');
    expect(legal[0]?.canActivate).toBe(true);

    const activated = activateRegisteredCardTextAbility(recomputed, lt.instanceId, 0, {
      actorId: 'p1',
      targetInstanceIds: [opp.instanceId]
    });
    expect(activated.ok).toBe(true);
    expect(activated.state.players.p2.avatarZone[0].isRested).toBe(true);
    expect(activated.state.players.p2.avatarZone[0].wakeLockedByInstanceIds).toContain(lt.instanceId);

    // Advance into P2's Draw -> Main Phase: opp MUST stay rested while lt is on Avatar Zone!
    const p2Draw: GameState = {
      ...activated.state,
      turnNumber: 3,
      currentTurnPlayerIndex: 1,
      currentPhase: 'DRAW'
    };
    const afterP2Draw = executeDrawPhase(p2Draw);
    expect(afterP2Draw.players.p2.avatarZone[0].isRested).toBe(true);

    // Once CC01-019 leaves Avatar Zone, opp wakes normally on next Draw Phase!
    const ltGone: GameState = {
      ...afterP2Draw,
      turnNumber: 5,
      currentTurnPlayerIndex: 1,
      currentPhase: 'DRAW',
      players: {
        ...afterP2Draw.players,
        p1: { ...afterP2Draw.players.p1, avatarZone: [], hell: [lt] }
      }
    };
    const afterWake = executeDrawPhase(ltGone);
    expect(afterWake.players.p2.avatarZone[0].isRested).toBe(false);
  });

  it('ODY1-083 limits each player to 1 Avatar attack per turn and leaves Land Zone after 4 turns', () => {
    const state = makeState();
    state.currentPhase = 'BATTLE';
    const land = { ...inst('land-sea', 'p1', deckCard('ODY1-083')), placedOnLandTurn: 2 };
    state.landMagicZone = land;
    const a1 = inst('p1-a1', 'p1', deckCard('SD04-006'));
    const a2 = inst('p1-a2', 'p1', deckCard('BT06-043'));
    const d1 = inst('p2-d1', 'p2', deckCard('SD04-006'));
    state.players.p1.avatarZone.push(a1, a2);
    state.players.p2.avatarZone.push(d1);

    const firstAttack = declareCombatAttack(state, a1.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: d1.instanceId });
    expect(firstAttack).not.toBeNull();

    // Clear battleContext and try a 2nd attack in the same turn -> BLOCKED by ODY1-083!
    const afterFirstBattle: GameState = { ...firstAttack!, battleContext: undefined };
    const secondAttack = declareCombatAttack(afterFirstBattle, a2.instanceId, { type: 'AVATAR', playerId: 'p2', instanceId: d1.instanceId });
    expect(secondAttack).toBeNull();

    // On turn 5 End Phase (5 - 2 + 1 = 4 turns on field), ODY1-083 moves to owner's Hell!
    const turn5End: GameState = { ...afterFirstBattle, turnNumber: 5, currentPhase: 'END' };
    const afterEnd = finishEndPhaseTurn(turn5End);
    expect(afterEnd.landMagicZone).toBeNull();
    expect(afterEnd.players.p1.hell.some(c => c.instanceId === land.instanceId)).toBe(true);
  });

  it('BT05-074 Life Card summons a Cost <= 4 Avatar from hand for free on next Main Phase', () => {
    const state = makeState();
    const lifeCard = inst('p1-life', 'p1', deckCard('BT05-074'));
    const cost4Avatar = inst('p1-hand-av', 'p1', deckCard('CC01-019')); // Cost 3 <= 4
    state.players.p1.lifeDeck.push(lifeCard);
    state.players.p1.hand.push(cost4Avatar);

    const res = executeCardAbility(state, 'p1', lifeCard, 'LIFE_FLIP');
    expect(res.state.players.p1.avatarZone.some(c => c.instanceId === cost4Avatar.instanceId)).toBe(true);
  });
});
