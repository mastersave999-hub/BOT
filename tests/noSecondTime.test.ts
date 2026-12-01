import { describe, expect, it } from 'vitest';
import cardsClean from '../cards_clean.json';
import {
  canCancelMagicCard,
  getReactionEligibility,
  isRuleTextProtected,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

const catalog = cardsClean as Card[];

function getCard(printId: string): Card {
  const found = catalog.find(c => c.printId === printId);
  if (!found) throw new Error(`Card ${printId} not found in cards_clean.json`);
  return { ...found };
}

function makeInstance(instanceId: string, ownerId: string, card: Card): CardInstance {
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
    activeModifiers: []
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
    id: 'no-second-time-test',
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
    gameEvents: []
  };
}

describe('อย่าให้มีครั้งที่ 2 (BT05-058 / KD02-017 / PRMO-100 / SL02-007 / RM01-045)', () => {
  it('cancels an opponent React Magic on the chain, moves it to Hell, and prevents its effect from resolving', () => {
    const state = makeState();
    const p1Avatar = makeInstance('p1-av', 'p1', getCard('SD01-006'));
    state.players.p1.avatarZone.push(p1Avatar);

    // P2 holds SD01-017 (อุบัติเหตุ!!! — React Magic: เมื่อมี Avatar อัญเชิญลงมาบนสนาม : ทำลาย Avatar ตัวนั้น)
    const p2React = makeInstance('p2-react', 'p2', getCard('SD01-017'));
    const p1NoSecond = makeInstance('p1-nst', 'p1', getCard('SL02-007'));
    state.players.p2.hand.push(p2React);
    state.players.p1.hand.push(p1NoSecond);

    // 1. AVATAR_SUMMONED window opens -> P2 gets priority and queues SD01-017 targeting p1Avatar
    const opened = openReactionWindow(
      state,
      { type: 'AVATAR_SUMMONED', actorId: 'p1', targetInstanceId: p1Avatar.instanceId, targetCardName: p1Avatar.card.name }
    );
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p2');

    const queuedP2 = queueReactionCard(opened, 'p2', p2React.instanceId, p1Avatar.instanceId);
    expect(queuedP2.ok).toBe(true);
    if (!queuedP2.ok) return;

    // 2. Priority rotates to P1; P1 chains อย่าให้มีครั้งที่ 2 (SL02-007)
    expect(queuedP2.state.reactionWindow?.priorityPlayerId).toBe('p1');
    const eligibility = getReactionEligibility(queuedP2.state, 'p1', p1NoSecond.card);
    expect(eligibility.eligible).toBe(true);

    const queuedP1 = queueReactionCard(queuedP2.state, 'p1', p1NoSecond.instanceId);
    expect(queuedP1.ok).toBe(true);
    if (!queuedP1.ok) return;

    // 3. Both players pass -> LIFO resolves อย่าให้มีครั้งที่ 2 first, cancelling SD01-017!
    const pass1 = passReactionPriority(queuedP1.state, 'p2');
    expect(pass1.ok).toBe(true);
    if (!pass1.ok) return;

    const pass2 = passReactionPriority(pass1.state, 'p1');
    expect(pass2.ok).toBe(true);
    if (!pass2.ok) return;

    // Both React cards should be in Hell, window closed, SD01-017 cancelled, p1Avatar SURVIVES!
    expect(pass2.state.reactionWindow).toBeUndefined();
    expect(pass2.state.players.p2.hell.some(c => c.instanceId === p2React.instanceId)).toBe(true);
    expect(pass2.state.players.p1.hell.some(c => c.instanceId === p1NoSecond.instanceId)).toBe(true);
    expect(
      pass2.state.gameEvents?.some(
        e => e.event.type === 'ACTION_CANCELLED' && e.event.targetInstanceId === p2React.instanceId
      )
    ).toBe(true);
    expect(pass2.state.players.p1.avatarZone.some(a => a.instanceId === p1Avatar.instanceId)).toBe(true);
  });

  it('is NOT eligible when opponent plays a Normal Magic (only triggers on opponent {react})', () => {
    const state = makeState();
    const normalMagic = makeInstance('p1-normal', 'p1', getCard('KD02-014'));
    const p2NoSecond = makeInstance('p2-nst', 'p2', getCard('BT05-058'));
    state.players.p1.magicZone.push(normalMagic);
    state.players.p2.hand.push(p2NoSecond);

    state.reactionWindow = {
      id: 'test:normal-magic',
      trigger: { type: 'MAGIC_PLAYED', actorId: 'p1', sourceCardName: normalMagic.card.name, sourceInstanceId: normalMagic.instanceId },
      turnOwnerId: 'p1',
      priorityPlayerId: 'p2',
      passedPlayerIds: [],
      priorityOrder: ['p2', 'p1'],
      chain: [],
      revision: 0,
      pendingAction: { type: 'RESOLVE_MAGIC', actorId: 'p1', sourceCard: normalMagic }
    };

    const eligibility = getReactionEligibility(state, 'p2', p2NoSecond.card);
    expect(eligibility.eligible).toBe(false);
    expect(canCancelMagicCard(p2NoSecond.card.mainEffect ?? '', normalMagic.card)).toBe(false);
  });

  it('can be used even after already spending React Magic this turn, but is limited to 1 copy per turn across all prints', () => {
    const state = makeState();
    const p1Avatar = makeInstance('p1-av', 'p1', getCard('SD01-006'));
    state.players.p1.avatarZone.push(p1Avatar);

    // P1 already spent their normal React Magic quota this turn
    state.players.p1.reactMagicBudget.ownTurnRemaining = 0;
    state.players.p1.usedMagicTypesThisTurn.add('React');

    const p2React = makeInstance('p2-react', 'p2', getCard('SD01-017'));
    const p1Copy1 = makeInstance('p1-nst-1', 'p1', getCard('BT05-058'));
    const p1Copy2 = makeInstance('p1-nst-2', 'p1', getCard('RM01-045'));
    state.players.p2.hand.push(p2React);
    state.players.p1.hand.push(p1Copy1, p1Copy2);

    const opened = openReactionWindow(
      state,
      { type: 'AVATAR_SUMMONED', actorId: 'p1', targetInstanceId: p1Avatar.instanceId, targetCardName: p1Avatar.card.name }
    );
    const queuedP2 = queueReactionCard(opened, 'p2', p2React.instanceId, p1Avatar.instanceId);
    expect(queuedP2.ok).toBe(true);
    if (!queuedP2.ok) return;

    // 1st copy (BT05-058) IS eligible even with 0 React budget left
    expect(getReactionEligibility(queuedP2.state, 'p1', p1Copy1.card).eligible).toBe(true);
    const queuedP1 = queueReactionCard(queuedP2.state, 'p1', p1Copy1.instanceId);
    expect(queuedP1.ok).toBe(true);
    if (!queuedP1.ok) return;

    // Simulate another opponent React Magic later in the same turn -> 2nd copy (RM01-045) MUST be blocked
    const p2React2 = makeInstance('p2-react-2', 'p2', getCard('SD01-017'));
    const laterState: GameState = {
      ...queuedP1.state,
      reactionWindow: {
        id: 'test:later-react',
        trigger: { type: 'MAGIC_PLAYED', actorId: 'p2', sourceCardName: p2React2.card.name, sourceInstanceId: p2React2.instanceId },
        turnOwnerId: 'p1',
        priorityPlayerId: 'p1',
        passedPlayerIds: [],
        priorityOrder: ['p1', 'p2'],
        chain: [{
          entryType: 'REACT_MAGIC',
          playerId: 'p2',
          sourceCard: p2React2,
          treatedAsReact: false,
          targetAvatarId: p1Avatar.instanceId,
          respondedTo: { type: 'AVATAR_SUMMONED', actorId: 'p1', targetInstanceId: p1Avatar.instanceId }
        }],
        revision: 1
      }
    };
    const secondEligibility = getReactionEligibility(laterState, 'p1', p1Copy2.card);
    expect(secondEligibility.eligible).toBe(false);
  });

  it('can be chained to cancel an opponent อย่าให้มีครั้งที่ 2 so the original React Magic resolves', () => {
    const state = makeState();
    const p1Avatar = makeInstance('p1-av', 'p1', getCard('SD01-006'));
    state.players.p1.avatarZone.push(p1Avatar);

    const p2React = makeInstance('p2-react', 'p2', getCard('SD01-017'));
    const p1NoSecond = makeInstance('p1-nst', 'p1', getCard('BT05-058'));
    const p2NoSecond = makeInstance('p2-nst', 'p2', getCard('KD02-017'));
    state.players.p2.hand.push(p2React, p2NoSecond);
    state.players.p1.hand.push(p1NoSecond);

    // อย่าให้มีครั้งที่ 2's # usage-limit text must NOT grant cancellation immunity
    expect(isRuleTextProtected(p1NoSecond.card)).toBe(false);
    expect(isRuleTextProtected(p2NoSecond.card)).toBe(false);

    // 1. P2 plays SD01-017 targeting p1Avatar
    const opened = openReactionWindow(
      state,
      { type: 'AVATAR_SUMMONED', actorId: 'p1', targetInstanceId: p1Avatar.instanceId, targetCardName: p1Avatar.card.name }
    );
    const step1 = queueReactionCard(opened, 'p2', p2React.instanceId, p1Avatar.instanceId);
    expect(step1.ok).toBe(true);
    if (!step1.ok) return;

    // 2. P1 chains BT05-058 (อย่าให้มีครั้งที่ 2)
    const step2 = queueReactionCard(step1.state, 'p1', p1NoSecond.instanceId);
    expect(step2.ok).toBe(true);
    if (!step2.ok) return;

    // 3. P2 chains KD02-017 (อย่าให้มีครั้งที่ 2) — allowed even though P2 already used SD01-017!
    expect(getReactionEligibility(step2.state, 'p2', p2NoSecond.card).eligible).toBe(true);
    const step3 = queueReactionCard(step2.state, 'p2', p2NoSecond.instanceId);
    expect(step3.ok).toBe(true);
    if (!step3.ok) return;

    // 4. Both pass -> P2's อย่าให้มีครั้งที่ 2 resolves and cancels P1's อย่าให้มีครั้งที่ 2
    const passA = passReactionPriority(step3.state, 'p1');
    expect(passA.ok).toBe(true);
    if (!passA.ok) return;
    const passB = passReactionPriority(passA.state, 'p2');
    expect(passB.ok).toBe(true);
    if (!passB.ok) return;

    // P1's อย่าให้มีครั้งที่ 2 was cancelled; P2's original SD01-017 remains on the chain!
    expect(
      passB.state.gameEvents?.some(
        e => e.event.type === 'ACTION_CANCELLED' && e.event.targetInstanceId === p1NoSecond.instanceId
      )
    ).toBe(true);
    expect(passB.state.reactionWindow?.chain).toHaveLength(1);
    expect(passB.state.reactionWindow?.trigger.sourceInstanceId).toBe(p2React.instanceId);

    // 5. Both pass again -> P2's original SD01-017 resolves and destroys p1Avatar!
    const passC = passReactionPriority(passB.state, 'p1');
    expect(passC.ok).toBe(true);
    if (!passC.ok) return;
    const passD = passReactionPriority(passC.state, 'p2');
    expect(passD.ok).toBe(true);
    if (!passD.ok) return;

    expect(passD.state.reactionWindow).toBeUndefined();
    expect(passD.state.players.p1.avatarZone.some(a => a.instanceId === p1Avatar.instanceId)).toBe(false);
    expect(passD.state.players.p1.hell.some(c => c.instanceId === p1Avatar.instanceId)).toBe(true);
  });

  it('still respects explicit # cancellation immunity rule text', () => {
    const protectedCard: Card = {
      ...getCard('SD01-017'),
      name: 'เวทย์กันยกเลิก',
      mainEffect: '#ไม่สามารถถูกยกเลิกได้ เลือก Avatar 1 ใบ POWER +2 จนจบเทิร์น'
    };
    expect(isRuleTextProtected(protectedCard)).toBe(true);
  });
});
