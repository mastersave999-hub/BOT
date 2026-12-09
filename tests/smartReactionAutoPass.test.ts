import { describe, expect, it } from 'vitest';
import cardsCatalog from '../cards_clean.json';
import type { Card, CardInstance, GameState, PlayerState, ReactionTrigger } from '../src/engine/types';
import {
  advanceSmartAutoPass,
  getEligibleCombatKeywordHelpersForReaction,
  getReactionEligibility,
  hasEligibleCombatKeywordForReaction,
  hasLegalReactionAction,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import { declareAttack } from '../src/engine/combatKeywords';
import { applyAiAttackDeclaration } from '../src/engine/ai/aiDriver';
import {
  decodeNetMessage,
  encodeNetMessage,
  isLegalGameStateSync,
  redactLifeCardsForViewer,
  restoreHiddenZonesFromCanonical
} from '../src/engine/multiplayer';

const catalog = cardsCatalog as Card[];

function getRealCard(printId: string): Card {
  const found = catalog.find(card => card.printId === printId);
  if (!found) throw new Error(`Missing card in cards_clean.json: ${printId}`);
  return { ...found };
}

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    printId: 'TEST-AUTO-001',
    name: 'Test Card',
    type: 'Avatar',
    subtype: null,
    soi: 1,
    cost: 0,
    gem: 0,
    gemColor: 'ไร้สี',
    power: 4,
    symbol: 'คน',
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

function makeInstance(card: Card, ownerId: string, instanceId: string, overrides: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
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

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id === 'p1' ? 'ผู้เล่น 1' : 'ผู้เล่น 2',
    seat: id === 'p1' ? 0 : 1,
    deck: [
      makeInstance(makeCard({ name: `${id}-deck-1` }), id, `${id}-deck-1`, { isFaceUp: false }),
      makeInstance(makeCard({ name: `${id}-deck-2` }), id, `${id}-deck-2`, { isFaceUp: false })
    ],
    hand: [],
    lifeDeck: [
      makeInstance(makeCard({ type: 'Life', name: `${id}-life-1` }), id, `${id}-life-1`, { isFaceUp: false })
    ],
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

function makeBattleState(
  p1Overrides: Partial<PlayerState> = {},
  p2Overrides: Partial<PlayerState> = {},
  stateOverrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'smart-auto-pass-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'BATTLE',
    turnNumber: 3,
    roundNumber: 2,
    players: {
      p1: makePlayer('p1', p1Overrides),
      p2: makePlayer('p2', p2Overrides)
    },
    landMagicZone: null,
    eventLog: [],
    ...stateOverrides
  };
}

describe('Smart Auto-Pass for Reaction Windows', () => {
  it('auto-skips the Reaction Window completely when neither player has playable Reacts, reactive abilities, or combat keywords', () => {
    const attacker = makeInstance(makeCard({ name: 'นักมวย', power: 5 }), 'p1', 'p1-atk');
    const defender = makeInstance(makeCard({ name: 'การ์ดธรรมดา', power: 3 }), 'p2', 'p2-def');
    const ordinaryHandCard = makeInstance(makeCard({ name: 'การ์ดมือเปล่า', type: 'Avatar' }), 'p2', 'p2-hand-1');

    const base = makeBattleState(
      { avatarZone: [attacker] },
      { avatarZone: [defender], hand: [ordinaryHandCard] }
    );
    const declared = declareAttack(base, attacker.instanceId)!;
    expect(declared).not.toBeNull();

    const trigger: ReactionTrigger = {
      type: 'ATTACK_DECLARED',
      actorId: 'p1',
      sourceInstanceId: attacker.instanceId,
      targetInstanceId: attacker.instanceId,
      targetCardName: attacker.card.name,
      sourceCardName: attacker.card.name
    };
    const afterOpen = openReactionWindow(declared, trigger, {
      type: 'START_ATTACK',
      actorId: 'p1',
      sourceCard: attacker
    });

    // 0 manual passes required — window never opens at all
    expect(afterOpen).toBe(declared);
    expect(afterOpen.reactionWindow).toBeUndefined();
  });

  it('auto-passes cleanly when a player holds a React Magic in hand but lacks GEM cost OR lacks valid targets', () => {
    // Case A: React Magic requires Cost 2 (Red), player has 0 other cards in hand to pay GEM
    const costlyReact = makeInstance(
      makeCard({
        printId: 'TEST-COST-REACT',
        name: 'รีแอคแพงเกินจ่าย',
        type: 'Magic',
        subtype: 'React',
        cost: 2,
        gem: 1,
        color: 'แดง',
        mainEffect: 'จั่วการ์ด 1 ใบ'
      }),
      'p2',
      'p2-costly-react'
    );
    const attacker = makeInstance(makeCard({ name: 'นักมวย', power: 5 }), 'p1', 'p1-atk');
    const costBase = makeBattleState(
      { avatarZone: [attacker] },
      { hand: [costlyReact] }
    );
    const costDeclared = declareAttack(costBase, attacker.instanceId)!;
    const costWindow = openReactionWindow(costDeclared, {
      type: 'ATTACK_DECLARED',
      actorId: 'p1',
      sourceInstanceId: attacker.instanceId,
      targetInstanceId: attacker.instanceId,
      targetCardName: attacker.card.name,
      sourceCardName: attacker.card.name
    });
    expect(costWindow).toBe(costDeclared);
    expect(costWindow.reactionWindow).toBeUndefined();

    // Case B: React Magic requires selecting an opponent Avatar, but opponent has 0 Avatars on field
    const targetReact = makeInstance(
      makeCard({
        printId: 'TEST-TARGET-REACT',
        name: 'รีแอคต้องมีเป้า',
        type: 'Magic',
        subtype: 'React',
        cost: 0,
        mainEffect: 'เลือก Avatar 1 ใบ บนสนามฝ่ายตรงข้าม : ทำลาย Avatar ตัวนั้น'
      }),
      'p2',
      'p2-target-react'
    );
    const noTargetState = makeBattleState(
      { avatarZone: [] },
      { hand: [targetReact] },
      { currentPhase: 'MAIN' }
    );
    const noTargetWindow = openReactionWindow(noTargetState, {
      type: 'BEFORE_PHASE_CHANGE',
      actorId: 'p1',
      nextPhase: 'BATTLE'
    });
    expect(noTargetWindow).toBe(noTargetState);
    expect(noTargetWindow.reactionWindow).toBeUndefined();

    // Verify getReactionEligibility directly reports ineligible when target is missing
    const probeState: GameState = {
      ...noTargetState,
      reactionWindow: {
        id: 'probe',
        trigger: { type: 'BEFORE_PHASE_CHANGE', actorId: 'p1', nextPhase: 'BATTLE' },
        turnOwnerId: 'p1',
        priorityPlayerId: 'p2',
        passedPlayerIds: []
      }
    };
    expect(getReactionEligibility(probeState, 'p2', targetReact.card).eligible).toBe(false);
  });

  it('keeps the Reaction Window open for a player holding a playable React Magic, then auto-passes the other empty-handed player when they pass', () => {
    const playableReact = makeInstance(
      makeCard({
        printId: 'TEST-PLAYABLE-REACT',
        name: 'จั่วตอบโต้',
        type: 'Magic',
        subtype: 'React',
        cost: 0,
        mainEffect: 'เมื่อฝ่ายตรงข้ามประกาศโจมตี : จั่วการ์ด 1 ใบ'
      }),
      'p2',
      'p2-playable-react'
    );
    const attacker = makeInstance(makeCard({ name: 'นักมวย', power: 5 }), 'p1', 'p1-atk');
    const base = makeBattleState(
      { avatarZone: [attacker] },
      { hand: [playableReact] }
    );
    const declared = declareAttack(base, attacker.instanceId)!;
    const opened = openReactionWindow(
      declared,
      {
        type: 'ATTACK_DECLARED',
        actorId: 'p1',
        sourceInstanceId: attacker.instanceId,
        targetInstanceId: attacker.instanceId,
        targetCardName: attacker.card.name,
        sourceCardName: attacker.card.name
      },
      { type: 'START_ATTACK', actorId: 'p1', sourceCard: attacker }
    );

    expect(opened.reactionWindow).toBeDefined();
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(hasLegalReactionAction(opened, 'p2', opened.reactionWindow!)).toBe(true);
    expect(hasLegalReactionAction(opened, 'p1', opened.reactionWindow!)).toBe(false);

    // When p2 passes, p1 has 0 legal actions -> Smart Auto-Pass immediately auto-passes p1 and returns START_ATTACK!
    const afterP2Pass = passReactionPriority(opened, 'p2');
    expect(afterP2Pass.ok).toBe(true);
    if (!afterP2Pass.ok) return;
    expect(afterP2Pass.state.reactionWindow).toBeUndefined();
    expect(afterP2Pass.pendingAction?.type).toBe('START_ATTACK');
  });

  it('NEVER auto-passes the attacker when they control a standing สามัคคี Avatar (BT10-032 พี่ซี๊ด แก๊งขยะ), and respects SD07-020 Unity block', () => {
    const attacker = makeInstance(makeCard({ name: 'ตัวตีหลัก', power: 5 }), 'p1', 'p1-atk');
    const pSeed = makeInstance(getRealCard('BT10-032'), 'p1', 'p1-pseed');
    const defender = makeInstance(makeCard({ name: 'ตัวรับ', power: 4 }), 'p2', 'p2-def');

    // Neither player has any React Magic in hand, only p1 has standing BT10-032 (สามัคคี)
    const base = makeBattleState(
      { avatarZone: [attacker, pSeed], hand: [] },
      { avatarZone: [defender], hand: [] }
    );
    const declared = declareAttack(base, attacker.instanceId)!;
    const trigger: ReactionTrigger = {
      type: 'ATTACK_DECLARED',
      actorId: 'p1',
      sourceInstanceId: attacker.instanceId,
      targetInstanceId: attacker.instanceId,
      targetCardName: attacker.card.name,
      sourceCardName: attacker.card.name
    };
    const opened = openReactionWindow(declared, trigger, {
      type: 'START_ATTACK',
      actorId: 'p1',
      sourceCard: attacker
    });

    // p2 (0 legal actions) was auto-passed, and window STAYS OPEN for p1 (attacker with standing พี่ซี๊ด)!
    expect(opened.reactionWindow).toBeDefined();
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p1');
    expect(opened.reactionWindow?.passedPlayerIds).toEqual(['p2']);
    expect(hasEligibleCombatKeywordForReaction(opened, 'p1', opened.reactionWindow!)).toBe(true);
    expect(getEligibleCombatKeywordHelpersForReaction(opened, 'p1', opened.reactionWindow!).map(h => h.avatar.instanceId)).toEqual(['p1-pseed']);

    // If พี่ซี๊ด is rested, attacker no longer has an eligible สามัคคี helper -> window auto-skips completely
    const restedSeedState = makeBattleState(
      { avatarZone: [attacker, { ...pSeed, isRested: true }], hand: [] },
      { avatarZone: [defender], hand: [] }
    );
    const restedDeclared = declareAttack(restedSeedState, attacker.instanceId)!;
    const restedWindow = openReactionWindow(restedDeclared, trigger);
    expect(restedWindow).toBe(restedDeclared);
    expect(restedWindow.reactionWindow).toBeUndefined();

    // If opponent controls SD07-020 (ด่านเฮาโลก๋วน — blocks opponent สามัคคี), window auto-skips cleanly
    const sd07020 = makeInstance(getRealCard('SD07-020'), 'p2', 'p2-hulao');
    const blockedState = makeBattleState(
      { avatarZone: [attacker, pSeed], hand: [] },
      { avatarZone: [defender], constructZone: [sd07020], hand: [] }
    );
    const blockedDeclared = declareAttack(blockedState, attacker.instanceId)!;
    const blockedWindow = openReactionWindow(blockedDeclared, trigger);
    expect(blockedWindow).toBe(blockedDeclared);
    expect(blockedWindow.reactionWindow).toBeUndefined();
  });

  it('pauses the Reaction Window when Hold Priority / Bluff Mode is enabled even with 0 legal actions', () => {
    const attacker = makeInstance(makeCard({ name: 'นักมวย', power: 5 }), 'p1', 'p1-atk');
    const defender = makeInstance(makeCard({ name: 'การ์ดธรรมดา', power: 3 }), 'p2', 'p2-def');

    const bluffState = makeBattleState(
      { avatarZone: [attacker], hand: [] },
      { avatarZone: [defender], hand: [] },
      { holdPriorityPlayerIds: ['p2'] }
    );
    const declared = declareAttack(bluffState, attacker.instanceId)!;
    const opened = openReactionWindow(
      declared,
      {
        type: 'ATTACK_DECLARED',
        actorId: 'p1',
        sourceInstanceId: attacker.instanceId,
        targetInstanceId: attacker.instanceId,
        targetCardName: attacker.card.name,
        sourceCardName: attacker.card.name
      },
      { type: 'START_ATTACK', actorId: 'p1', sourceCard: attacker }
    );

    // Pauses for p2 because p2 turned on Bluff / Hold Priority Mode
    expect(opened.reactionWindow).toBeDefined();
    expect(opened.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(hasLegalReactionAction(opened, 'p2', opened.reactionWindow!)).toBe(false);

    // Once p2 manually passes, p1 (no Hold Priority, 0 actions) is auto-passed and START_ATTACK returns
    const afterPass = passReactionPriority(opened, 'p2');
    expect(afterPass.ok).toBe(true);
    if (!afterPass.ok) return;
    expect(afterPass.state.reactionWindow).toBeUndefined();
    expect(afterPass.pendingAction?.type).toBe('START_ATTACK');
  });

  it('auto-resolves queued chains via advanceSmartAutoPass when neither player can chain further, and never stalls AI attacks', () => {
    const playableReact = makeInstance(
      makeCard({
        printId: 'TEST-PLAYABLE-REACT',
        name: 'จั่วตอบโต้',
        type: 'Magic',
        subtype: 'React',
        cost: 0,
        mainEffect: 'เมื่อฝ่ายตรงข้ามประกาศโจมตี : จั่วการ์ด 1 ใบ'
      }),
      'p2',
      'p2-playable-react'
    );
    const attacker = makeInstance(makeCard({ name: 'นักมวย', power: 5 }), 'p1', 'p1-atk');
    const base = makeBattleState(
      { avatarZone: [attacker], hand: [] },
      { hand: [playableReact] }
    );
    const declared = declareAttack(base, attacker.instanceId)!;
    const opened = openReactionWindow(
      declared,
      {
        type: 'ATTACK_DECLARED',
        actorId: 'p1',
        sourceInstanceId: attacker.instanceId,
        targetInstanceId: attacker.instanceId,
        targetCardName: attacker.card.name,
        sourceCardName: attacker.card.name
      },
      { type: 'START_ATTACK', actorId: 'p1', sourceCard: attacker }
    );
    const queued = queueReactionCard(opened, 'p2', playableReact.instanceId);
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;

    // Neither p1 nor p2 has any further response -> advanceSmartAutoPass resolves the chain and returns START_ATTACK
    const auto = advanceSmartAutoPass(queued.state);
    expect(auto.autoPassed).toBe(true);
    expect(auto.state.reactionWindow).toBeUndefined();
    expect(auto.pendingAction?.type).toBe('START_ATTACK');
    expect(auto.state.players.p2.hand).toHaveLength(1); // Drew 1 card from resolving the React Magic

    // AI attack declaration with 0 legal actions skips empty Reaction Window cleanly without stalling
    const aiState = makeBattleState(
      { avatarZone: [makeInstance(makeCard({ name: 'ฝ่ายเรา', power: 3 }), 'p1', 'p1-def')], hand: [] },
      { avatarZone: [makeInstance(makeCard({ name: 'บอทนักสู้', power: 5 }), 'p2', 'p2-atk')], hand: [] },
      { currentTurnPlayerIndex: 1 }
    );
    const aiStep = applyAiAttackDeclaration(aiState, 'p2', 'p2-atk', 'p1-def');
    expect(aiStep.kind).not.toBe('WAITING');
    expect(aiStep.state.reactionWindow).toBeUndefined();
  });

  it('preserves Zero-Leak bluff privacy in multiplayer redaction/restoration and validates SET_HOLD_PRIORITY messages', () => {
    const canonical = makeBattleState({}, {}, { holdPriorityPlayerIds: ['p1'] });
    const guestView = redactLifeCardsForViewer(canonical, 'p2');
    const hostView = redactLifeCardsForViewer(canonical, 'p1');

    // Guest MUST NOT see that Host enabled Bluff Mode
    expect(guestView.holdPriorityPlayerIds).toBeUndefined();
    // Host sees their own Bluff Mode flag
    expect(hostView.holdPriorityPlayerIds).toEqual(['p1']);

    // Restoring Guest's synced state on Host preserves Host's canonical holdPriorityPlayerIds
    const restored = restoreHiddenZonesFromCanonical(guestView, canonical, 'p2');
    expect(restored.holdPriorityPlayerIds).toEqual(['p1']);
    expect(isLegalGameStateSync(canonical, canonical, 'p1')).toBe(true);

    // SET_HOLD_PRIORITY message round-trips and rejects malformed payloads
    const encoded = encodeNetMessage({ type: 'SET_HOLD_PRIORITY', playerId: 'p2', enabled: true });
    expect(decodeNetMessage(encoded)).toEqual({ type: 'SET_HOLD_PRIORITY', playerId: 'p2', enabled: true });
    expect(decodeNetMessage(JSON.stringify({ type: 'SET_HOLD_PRIORITY', playerId: 'p2', enabled: 'yes' }))).toBeNull();
  });
});
