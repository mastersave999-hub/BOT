import { describe, expect, it } from 'vitest';
import {
  getEligibleReactionCards,
  isReactionWindowStructurallyValid,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine.js';
import { dispatchTriggersForEvent } from '../src/engine/triggerEngine.js';
import {
  approveManualOverride,
  autoApproveManualOverride,
  beginManualOverrideQueue,
  rejectManualOverride
} from '../src/engine/hybridMode.js';
import { isLegalGameStateSync } from '../src/engine/multiplayer.js';
import { runAiTurnStep, shouldAiAct } from '../src/engine/ai/aiDriver.js';
import { eliminatePlayer } from '../src/engine/turnEngine.js';
import type { Card, CardInstance, GameState, PlayerState, ReactionTrigger } from '../src/engine/types.js';

function makeCard(id: string, overrides: Partial<Card> = {}): Card {
  return {
    printId: id,
    name: `Card ${id}`,
    type: 'Avatar',
    power: 2,
    cost: 1,
    gem: 1,
    color: 'แดง',
    rarity: 'C',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    mainEffect: '',
    imageUrl: 'https://cdn.bottcg.com/cards/test.png',
    ...overrides
  };
}

function makeInstance(id: string, ownerId: string, card: Card = makeCard(id)): CardInstance {
  return {
    instanceId: id,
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

function makePlayer(id: string, name = id, hand: CardInstance[] = []): PlayerState {
  return {
    id,
    name,
    seat: 0,
    deck: [makeInstance(`${id}-d1`, id), makeInstance(`${id}-d2`, id)],
    hand,
    lifeDeck: [{ ...makeInstance(`${id}-l1`, id, makeCard(`${id}-l1`, { type: 'Life' })), isFaceUp: false }],
    avatarZone: [makeInstance(`${id}-a1`, id)],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  };
}

function makeAdMuaState(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'ad-mua-pr2',
    mode: 'AD_MUA',
    playerOrder: ['p1', 'p2', 'p3', 'p4'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 4,
    roundNumber: 1,
    roundStartPlayerId: 'p1',
    landMagicZone: null,
    players: {
      p1: makePlayer('p1', 'Player 1'),
      p2: makePlayer('p2', 'Player 2'),
      p3: makePlayer('p3', 'Player 3'),
      p4: makePlayer('p4', 'Player 4')
    },
    eventLog: [],
    ruleMode: 'HYBRID',
    ...overrides
  };
}

const drawReact = (id: string, ownerId: string): CardInstance =>
  makeInstance(id, ownerId, makeCard(id, {
    type: 'Magic',
    subtype: 'React',
    name: 'React จั่ว',
    mainEffect: 'จั่วการ์ด 1 ใบ'
  }));

const summonTrigger: ReactionTrigger = {
  type: 'AVATAR_SUMMONED',
  actorId: 'p1',
  targetInstanceId: 'p1-a1',
  targetCardName: 'Card p1-a1'
};

const attackTrigger: ReactionTrigger = {
  type: 'ATTACK_DECLARED',
  actorId: 'p1',
  targetInstanceId: 'p2-a1',
  targetCardName: 'Card p2-a1'
};

describe('PR2: 4-player Reaction Window rotates clockwise', () => {
  it('opens with the next surviving player after the actor and passes around the table', () => {
    let state = makeAdMuaState({
      players: {
        p1: makePlayer('p1'),
        p2: makePlayer('p2', 'Player 2', [drawReact('p2-react', 'p2')]),
        p3: makePlayer('p3', 'Player 3', [drawReact('p3-react', 'p3')]),
        p4: makePlayer('p4', 'Player 4', [drawReact('p4-react', 'p4')])
      }
    });
    const opened = openReactionWindow(state, summonTrigger);
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(opened.reactionWindow?.priorityOrder).toEqual(['p2', 'p3', 'p4', 'p1']);
    expect(isReactionWindowStructurallyValid(opened)).toBe(true);
    expect(getEligibleReactionCards(opened, 'p2')).toHaveLength(1);

    // p2 passes → p3 → p4 → p1 → window closes (full clockwise rotation).
    const afterP2 = passReactionPriority(opened, 'p2');
    expect(afterP2.ok).toBe(true);
    if (!afterP2.ok) return;
    expect(afterP2.state.reactionWindow?.priorityPlayerId).toBe('p3');

    const afterP3 = passReactionPriority(afterP2.state, 'p3');
    expect(afterP3.ok).toBe(true);
    if (!afterP3.ok) return;
    expect(afterP3.state.reactionWindow?.priorityPlayerId).toBe('p4');

    const afterP4 = passReactionPriority(afterP3.state, 'p4');
    expect(afterP4.ok).toBe(true);
    if (!afterP4.ok) return;
    expect(afterP4.state.reactionWindow?.priorityPlayerId).toBe('p1');

    const afterP1 = passReactionPriority(afterP4.state, 'p1');
    expect(afterP1.ok).toBe(true);
    if (!afterP1.ok) return;
    expect(afterP1.state.reactionWindow).toBeUndefined();
  });

  it('lets a middle seat respond with React Magic and resolves the chain after rotation', () => {
    let state = makeAdMuaState({
      currentPhase: 'BATTLE',
      players: {
        p1: makePlayer('p1'),
        p2: makePlayer('p2', 'Player 2'),
        p3: makePlayer('p3', 'Player 3', [drawReact('p3-react', 'p3')]),
        p4: makePlayer('p4', 'Player 4')
      }
    });
    const opened = openReactionWindow(state, attackTrigger);
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p2');

    // p2 has no answer and passes; the middle seat p3 responds.
    const afterP2 = passReactionPriority(opened, 'p2');
    expect(afterP2.ok).toBe(true);
    if (!afterP2.ok) return;
    expect(afterP2.state.reactionWindow?.priorityPlayerId).toBe('p3');

    const queued = queueReactionCard(afterP2.state, 'p3', 'p3-react');
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;
    // Priority restarts clockwise from the reacting player.
    expect(queued.state.reactionWindow?.priorityPlayerId).toBe('p4');
    expect(queued.state.reactionWindow?.priorityOrder).toEqual(['p4', 'p1', 'p2', 'p3']);
    expect(queued.state.reactionWindow?.chain).toHaveLength(1);

    const afterP4 = passReactionPriority(queued.state, 'p4');
    expect(afterP4.ok).toBe(true);
    if (!afterP4.ok) return;
    const afterP1 = passReactionPriority(afterP4.state, 'p1');
    expect(afterP1.ok).toBe(true);
    if (!afterP1.ok) return;
    const afterP2b = passReactionPriority(afterP1.state, 'p2');
    expect(afterP2b.ok).toBe(true);
    if (!afterP2b.ok) return;
    const afterP3 = passReactionPriority(afterP2b.state, 'p3');
    expect(afterP3.ok).toBe(true);
    if (!afterP3.ok) return;
    // The chain resolved: the React left p3's hand and its draw replaced it.
    expect(afterP3.state.reactionWindow).toBeUndefined();
    expect(afterP3.state.players.p3.hand).toHaveLength(1);
    expect(afterP3.state.players.p3.hell.some(card => card.instanceId === 'p3-react')).toBe(true);
  });

  it('skips eliminated seats when rotating priority', () => {
    let state = makeAdMuaState({
      players: {
        p1: makePlayer('p1'),
        p2: makePlayer('p2', 'Player 2'),
        p3: makePlayer('p3', 'Player 3', [drawReact('p3-react', 'p3')]),
        p4: makePlayer('p4', 'Player 4', [drawReact('p4-react', 'p4')])
      }
    });
    state = eliminatePlayer(state, 'p2').state;
    expect(state.playerOrder).toEqual(['p1', 'p3', 'p4']);

    const opened = openReactionWindow(state, summonTrigger);
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p3');
    expect(opened.reactionWindow?.priorityOrder).toEqual(['p3', 'p4', 'p1']);
    expect(isReactionWindowStructurallyValid(opened)).toBe(true);

    const afterP3 = passReactionPriority(opened, 'p3');
    expect(afterP3.ok).toBe(true);
    if (!afterP3.ok) return;
    expect(afterP3.state.reactionWindow?.priorityPlayerId).toBe('p4');
  });

  it('keeps the DUEL two-player priority order unchanged', () => {
    const state: GameState = {
      ...makeAdMuaState({ mode: 'DUEL', playerOrder: ['p1', 'p2'] }),
      players: { p1: makePlayer('p1'), p2: makePlayer('p2', 'Player 2', [drawReact('p2-react', 'p2')]) }
    };
    const opened = openReactionWindow(state, summonTrigger);
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(opened.reactionWindow?.priorityOrder).toEqual(['p2', 'p1']);
    expect(isReactionWindowStructurallyValid(opened)).toBe(true);
  });
});

describe('PR2: triggered abilities fire in 4-player Ad-Mua', () => {
  it('opens a trigger window with clockwise priority and resolves a non-actor controller trigger', () => {
    const watcher = makeInstance('p3-watch', 'p3', makeCard('p3-watch', { type: 'Construct' }));
    watcher.triggerAbilities = [{
      id: 'watch-draw',
      eventType: 'ATTACK_DECLARED',
      actorRelation: 'OPPONENT',
      effects: [{ kind: 'draw', playerId: 'p3', count: 1 }]
    }];
    const state = makeAdMuaState({
      players: {
        p1: makePlayer('p1'),
        p2: makePlayer('p2', 'Player 2'),
        p3: { ...makePlayer('p3', 'Player 3'), constructZone: [watcher] },
        p4: makePlayer('p4', 'Player 4')
      }
    });
    const dispatched = dispatchTriggersForEvent(state, {
      type: 'ATTACK_DECLARED',
      attackerId: 'p1-a1',
      targetId: 'p2-a1',
      playerId: 'p1',
      eventId: 'evt-attack-1'
    });
    // The window opens clockwise: p2 has priority, p3's trigger sits on the chain.
    expect(dispatched.reactionWindow?.turnOwnerId).toBe('p1');
    expect(dispatched.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(dispatched.reactionWindow?.priorityOrder).toEqual(['p2', 'p3', 'p4', 'p1']);
    expect(dispatched.reactionWindow?.chain).toHaveLength(1);
    expect(dispatched.reactionWindow?.chain?.[0].controllerId).toBe('p3');

    // Everyone passes → the queued trigger resolves and p3 draws.
    let current = dispatched;
    for (const playerId of ['p2', 'p3', 'p4', 'p1']) {
      const passed = passReactionPriority(current, playerId);
      expect(passed.ok).toBe(true);
      if (!passed.ok) return;
      current = passed.state;
    }
    expect(current.reactionWindow).toBeUndefined();
    expect(current.players.p3.hand).toHaveLength(1);
  });
});

describe('PR2: multi-approver Manual Override in Ad-Mua', () => {
  const adjustAction = (state: GameState) => ({
    kind: 'ADJUST_POWER' as const,
    instanceId: state.players.p1.avatarZone[0].instanceId,
    delta: 1
  });

  it('requires every surviving opponent to approve in a 4-player match', () => {
    const state = makeAdMuaState();
    const begun = beginManualOverrideQueue(state, 'p1', [adjustAction(state)], undefined, 'cmd-1');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    expect(begun.state.pendingManualOverride?.requiredApproverIds).toEqual(['p2', 'p3', 'p4']);

    // AI seats auto-approve as themselves, one seat per call.
    const afterP2 = autoApproveManualOverride(begun.state, 'p2');
    expect(afterP2.ok).toBe(true);
    if (!afterP2.ok) return;
    expect(afterP2.state.pendingManualOverride?.approvals).toEqual(['p2']);
    expect(afterP2.state.pendingManualOverride).toBeDefined();

    const afterP3 = autoApproveManualOverride(afterP2.state, 'p3');
    expect(afterP3.ok).toBe(true);
    if (!afterP3.ok) return;
    expect(afterP3.state.pendingManualOverride?.approvals).toEqual(['p2', 'p3']);

    // The last required approval applies the override.
    const afterP4 = approveManualOverride(afterP3.state, 'p4');
    expect(afterP4.ok).toBe(true);
    expect(afterP4.applied).toBe(true);
    if (!afterP4.ok) return;
    expect(afterP4.state.pendingManualOverride).toBeUndefined();
    expect(afterP4.state.players.p1.avatarZone[0].layerModifiers).toHaveLength(1);
  });

  it('applies immediately once every AI seat auto-approves in sequence', () => {
    const state = makeAdMuaState();
    const begun = beginManualOverrideQueue(state, 'p1', [adjustAction(state)], undefined, 'cmd-2');
    if (!begun.ok) throw new Error(begun.reason);
    let current = begun.state;
    while (current.pendingManualOverride) {
      const result = autoApproveManualOverride(current);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      current = result.state;
    }
    expect(current.players.p1.avatarZone[0].layerModifiers).toHaveLength(1);
  });

  it('cancels the override when any surviving opponent rejects', () => {
    const state = makeAdMuaState();
    const begun = beginManualOverrideQueue(state, 'p1', [adjustAction(state)], undefined, 'cmd-3');
    if (!begun.ok) throw new Error(begun.reason);
    const rejected = rejectManualOverride(begun.state, 'p3');
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.state.pendingManualOverride).toBeUndefined();
    expect(rejected.state.players.p1.avatarZone[0].layerModifiers).toHaveLength(0);
  });

  it('lists only surviving opponents after an elimination', () => {
    let state = makeAdMuaState();
    state = eliminatePlayer(state, 'p4').state;
    const begun = beginManualOverrideQueue(state, 'p1', [adjustAction(state)], undefined, 'cmd-4');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    expect(begun.state.pendingManualOverride?.requiredApproverIds).toEqual(['p2', 'p3']);
    const afterP2 = approveManualOverride(begun.state, 'p2');
    expect(afterP2.ok).toBe(true);
    if (!afterP2.ok) return;
    const afterP3 = approveManualOverride(afterP2.state, 'p3');
    expect(afterP3.ok).toBe(true);
    expect(afterP3.applied).toBe(true);
  });

  it('keeps the DUEL single-opponent approval flow unchanged', () => {
    const state: GameState = {
      ...makeAdMuaState({ mode: 'DUEL', playerOrder: ['p1', 'p2'] }),
      players: { p1: makePlayer('p1'), p2: makePlayer('p2', 'Player 2') }
    };
    const begun = beginManualOverrideQueue(state, 'p1', [adjustAction(state)], undefined, 'cmd-5');
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    expect(begun.state.pendingManualOverride?.requiredApproverIds).toBeUndefined();
    const applied = autoApproveManualOverride(begun.state);
    expect(applied.ok).toBe(true);
    expect(applied.applied).toBe(true);
  });

  it('schedules each AI seat that has not responded yet', () => {
    const state = makeAdMuaState();
    const begun = beginManualOverrideQueue(state, 'p1', [adjustAction(state)], undefined, 'cmd-6');
    if (!begun.ok) throw new Error(begun.reason);
    expect(shouldAiAct(begun.state, 'p2')).toBe(true);
    expect(shouldAiAct(begun.state, 'p3')).toBe(true);

    const first = runAiTurnStep(begun.state, 'p2');
    expect(first.kind).toBe('APPLIED');
    if (first.kind !== 'APPLIED') return;
    expect(first.state.pendingManualOverride?.approvals).toEqual(['p2']);
    // p2 already responded: the scheduler must move on to p3 instead of stalling.
    expect(shouldAiAct(first.state, 'p2')).toBe(false);
    expect(shouldAiAct(first.state, 'p3')).toBe(true);

    const second = runAiTurnStep(first.state, 'p3');
    expect(second.kind).toBe('APPLIED');
    if (second.kind !== 'APPLIED') return;
    const third = runAiTurnStep(second.state, 'p4');
    expect(third.kind).toBe('APPLIED');
    if (third.kind !== 'APPLIED') return;
    expect(third.state.pendingManualOverride).toBeUndefined();
    expect(third.state.players.p1.avatarZone[0].layerModifiers).toHaveLength(1);
  });
});

describe('PR2: elimination-safe PeerJS state sync', () => {
  const syncBase = () => makeAdMuaState({ stateRevision: 1 });

  it('accepts a valid post-elimination playerOrder from the active player', () => {
    const previous = syncBase();
    const incoming = eliminatePlayer(previous, 'p3').state;
    expect(incoming.playerOrder).toEqual(['p1', 'p2', 'p4']);
    expect(isLegalGameStateSync(previous, incoming, 'p1')).toBe(true);
  });

  it('accepts an elimination that closes the order around an earlier seat', () => {
    const previous = syncBase();
    const incoming = eliminatePlayer(previous, 'p2').state;
    expect(isLegalGameStateSync(previous, incoming, 'p1')).toBe(true);
  });

  it('rejects a tampered turn reordering', () => {
    const previous = syncBase();
    const incoming = eliminatePlayer(previous, 'p3').state;
    const tampered: GameState = { ...incoming, playerOrder: ['p1', 'p4', 'p2'] };
    expect(isLegalGameStateSync(previous, tampered, 'p1')).toBe(false);
  });

  it('rejects a forged player insertion', () => {
    const previous = syncBase();
    const incoming = eliminatePlayer(previous, 'p3').state;
    const tampered: GameState = { ...incoming, playerOrder: ['p1', 'p2', 'p4', 'p3'] };
    expect(isLegalGameStateSync(previous, tampered, 'p1')).toBe(false);
  });

  it('rejects the removal of a live player', () => {
    const previous = syncBase();
    const incoming = eliminatePlayer(previous, 'p3').state;
    // p2 is still alive but disappears from the incoming order.
    const tampered: GameState = { ...incoming, playerOrder: ['p1', 'p4'] };
    expect(isLegalGameStateSync(previous, tampered, 'p1')).toBe(false);
  });

  it('rejects an eliminated seat that still holds board cards', () => {
    const previous = syncBase();
    const incoming = eliminatePlayer(previous, 'p3').state;
    const tampered: GameState = {
      ...incoming,
      players: {
        ...incoming.players,
        p3: { ...incoming.players.p3, avatarZone: [makeInstance('p3-forged-avatar', 'p3')] }
      }
    };
    expect(isLegalGameStateSync(previous, tampered, 'p1')).toBe(false);
  });

  it('still rejects a shrunken playerOrder in DUEL', () => {
    const previous: GameState = {
      ...syncBase(),
      mode: 'DUEL',
      playerOrder: ['p1', 'p2'],
      players: { p1: makePlayer('p1'), p2: makePlayer('p2', 'Player 2') }
    };
    const incoming: GameState = { ...previous, playerOrder: ['p1'] };
    expect(isLegalGameStateSync(previous, incoming, 'p1')).toBe(false);
  });

  it('keeps accepting unchanged orders in DUEL', () => {
    const previous: GameState = {
      ...syncBase(),
      mode: 'DUEL',
      playerOrder: ['p1', 'p2'],
      players: { p1: makePlayer('p1'), p2: makePlayer('p2', 'Player 2') }
    };
    expect(isLegalGameStateSync(previous, previous, 'p1')).toBe(true);
  });

  it('rejects MAIN -> BATTLE transition during Ad-Mua Round 1 (including the last seat)', () => {
    const previous = makeAdMuaState({ currentPhase: 'MAIN', currentTurnPlayerIndex: 3, turnNumber: 4, roundNumber: 1 });
    const incoming: GameState = { ...previous, currentPhase: 'BATTLE' };
    expect(isLegalGameStateSync(previous, incoming, 'p4')).toBe(false);
  });

  it('accepts a force-opened ATTACK_DECLARED Reaction Window even when nobody holds a React Magic', () => {
    const base = makeAdMuaState({ currentPhase: 'BATTLE', currentTurnPlayerIndex: 1, turnNumber: 5, roundNumber: 2 });
    const opened = openReactionWindow(
      base,
      { type: 'ATTACK_DECLARED', actorId: 'p2', targetInstanceId: 'p2-a1', sourceInstanceId: 'p2-a1' },
      { type: 'START_ATTACK', actorId: 'p2', sourceCard: base.players.p2.avatarZone[0] },
      { forceOpen: true }
    );
    expect(opened.reactionWindow).toBeDefined();
    expect(isReactionWindowStructurallyValid(opened)).toBe(true);
  });
});
