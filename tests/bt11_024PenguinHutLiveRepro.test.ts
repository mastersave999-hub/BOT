import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import {
  applyAiAttackDeclaration,
  applyAiDeferredAction,
  runAiTurnStep,
  shouldAiAct
} from '../src/engine/ai/aiDriver';
import { activateRegisteredCardTextAbility } from '../src/engine/cardTextAdapter';
import { deriveLegalActivatedAbilities, deriveLegalHandActions } from '../src/engine/legalActions';
import {
  advanceSmartAutoPass,
  getEligibleReactionCards,
  hasLegalReactionAction,
  passReactionPriority
} from '../src/engine/reactionEngine';
import { hasUsedOncePerGame } from '../src/engine/gameRules';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

function getRealCard(printId: string): Card {
  const card = REAL_CARD_DB.find(item => item.printId === printId);
  if (!card) throw new Error(`Missing card in cards_clean.json: ${printId}`);
  return structuredClone(card);
}

function makeInstance(
  printId: string,
  instanceId: string,
  ownerId: string,
  overrides: Partial<CardInstance> = {}
): CardInstance {
  return {
    instanceId,
    card: getRealCard(printId),
    ownerId,
    controllerId: ownerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...overrides
  };
}

function makeFiveFaceUpLife(ownerId: string): CardInstance[] {
  return [
    makeInstance('KD04-021', `${ownerId}-life-1`, ownerId, { isFaceUp: true }),
    makeInstance('KD03-022', `${ownerId}-life-2`, ownerId, { isFaceUp: true }),
    makeInstance('KD03-025', `${ownerId}-life-3`, ownerId, { isFaceUp: true }),
    makeInstance('BT11-075', `${ownerId}-life-4`, ownerId, { isFaceUp: true }),
    makeInstance('PRMO-098', `${ownerId}-life-5`, ownerId, { isFaceUp: true })
  ];
}

function makePlayer(id: string, name: string, seat: number, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat,
    deck: [
      makeInstance('B2SA-008', `${id}-d1`, id),
      makeInstance('B2SA-008', `${id}-d2`, id),
      makeInstance('B2SA-008', `${id}-d3`, id)
    ],
    hand: [],
    lifeDeck: makeFiveFaceUpLife(id).map(c => ({ ...c, isFaceUp: false })),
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

function makeVsAiState(
  humanOverrides: Partial<PlayerState> = {},
  aiOverrides: Partial<PlayerState> = {},
  stateOverrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'repro-bt11-024-vs-ai',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    turnNumber: 6,
    roundNumber: 3,
    currentTurnPlayerIndex: 1, // AI's turn (p2)
    playerOrder: ['human', 'ai'],
    currentPhase: 'BATTLE',
    players: {
      human: makePlayer('human', 'ผู้เล่น', 0, {
        avatarZone: [], // Open board -> AI attacks LIFE directly
        lifeDeck: makeFiveFaceUpLife('human'), // 5 face-up LIFE (0 face-down)
        isCritical: true,
        ...humanOverrides
      }),
      ai: makePlayer('ai', 'AI Bot', 1, {
        avatarZone: [makeInstance('KD04-003', 'ai-att-1', 'ai', { isRested: false })],
        ...aiOverrides
      })
    },
    eventLog: [],
    stateRevision: 10,
    processedCommandIds: [],
    triggerUsage: [],
    holdPriorityPlayerIds: [], // Smart Auto-Pass ON (Hold Priority OFF)
    ...stateOverrides
  };
}

describe('BT11-024 (เพนกวิ้น ฮัท) Live VS-AI Repro — 5 Face-Up LIFE + Smart Auto-Pass ON', () => {
  it('pauses AI lethal LIFE attack with LIFE_ATTACK Reaction Window, exposes BT11-024 to Playmat hand/banner selectors, cancels lethal & ends AI turn, and enforces 1/game cap', () => {
    const penguin1 = makeInstance('BT11-024', 'peng-1', 'human');
    const penguin2 = makeInstance('BT11-024', 'peng-2', 'human');

    const initialState = makeVsAiState({
      hand: [penguin1, penguin2] // NO React Magic in hand — only BT11-024
    });

    // 1. Drive the REAL VS-AI battle step through aiDriver.ts (not a synthetic window)
    expect(shouldAiAct(initialState, 'ai')).toBe(true);
    const aiAttackStep = runAiTurnStep(initialState, 'ai');

    // Must NOT immediately kill the human or skip LIFE_ATTACK!
    expect(aiAttackStep.winnerId).toBeUndefined();
    expect(aiAttackStep.state.winnerId).toBeUndefined();
    expect(aiAttackStep.kind).toBe('APPLIED');

    // A real LIFE_ATTACK Reaction Window must be open with priority on Human Defender
    const rw = aiAttackStep.state.reactionWindow;
    expect(rw).toBeDefined();
    expect(rw?.trigger.type).toBe('LIFE_ATTACK');
    expect(rw?.trigger.actorId).toBe('ai');
    expect(rw?.priorityPlayerId).toBe('human');
    expect(rw?.pendingAction?.type).toBe('RESOLVE_LIFE_ATTACK');
    expect(aiAttackStep.state.battleContext?.targetType).toBe('LIFE');
    expect(aiAttackStep.state.battleContext?.targetPlayerId).toBe('human');

    // 2. Smart Auto-Pass runtime hook (Playmat.tsx useEffect) MUST detect legal response and NOT auto-pass
    expect(hasLegalReactionAction(aiAttackStep.state, 'human', rw!)).toBe(true);
    const smartCheck = advanceSmartAutoPass(aiAttackStep.state);
    expect(smartCheck.autoPassed).toBe(false);
    expect(smartCheck.state.reactionWindow?.id).toBe(rw?.id);
    expect(shouldAiAct(aiAttackStep.state, 'ai')).toBe(false);

    // 3. Exact UI-facing selectors used by Playmat.tsx (Hand glow + ReactionWindowBanner + Hand click + CardDetailModal)
    const me = aiAttackStep.state.players.human;
    const reactiveHandAbilities = me.hand.flatMap(handCard =>
      deriveLegalActivatedAbilities(aiAttackStep.state, 'human', handCard, 'hand')
        .filter(ab => ab.canActivate)
        .map(ab => ({ card: handCard, ability: ab }))
    );
    expect(reactiveHandAbilities.map(item => item.card.instanceId)).toContain('peng-1');
    expect(deriveLegalHandActions(aiAttackStep.state, 'human', penguin1).map(a => a.kind)).toContain('ACTIVATE_HAND');

    // 4. Dispatch exact UI activation path for BT11-024 (startActivateEngineAbility -> activateRegisteredCardTextAbility)
    const pengAbility = reactiveHandAbilities.find(item => item.card.instanceId === 'peng-1')!;
    const activated = activateRegisteredCardTextAbility(
      aiAttackStep.state,
      pengAbility.card.instanceId,
      pengAbility.ability.abilityIndex,
      { actorId: 'human' }
    );
    expect(activated.ok).toBe(true);
    expect(activated.state.winnerId).toBeUndefined();
    // Exiled peng-1 from hand -> darkDimension
    expect(activated.state.players.human.hand.map(c => c.instanceId)).toEqual(['peng-2']);
    expect(activated.state.players.human.darkDimension.map(c => c.instanceId)).toContain('peng-1');
    // Cancelled lethal attack & closed Reaction Window
    expect(activated.state.battleContext).toBeUndefined();
    expect(activated.state.reactionWindow).toBeUndefined();
    // Ended AI's turn cleanly -> Human's DRAW phase on turn 7
    expect(activated.state.currentTurnPlayerIndex).toBe(0);
    expect(activated.state.currentPhase).toBe('DRAW');
    expect(activated.state.turnNumber).toBe(7);
    expect(hasUsedOncePerGame(activated.state, 'human', 'BT11-024')).toBe(true);

    // 5. Subsequent AI lethal LIFE attack with 2nd BT11-024 copy in hand -> 1/game cap blocks it & Smart Auto-Pass skips to defeat
    const nextAiBattleState: GameState = {
      ...activated.state,
      turnNumber: 8,
      currentTurnPlayerIndex: 1,
      currentPhase: 'BATTLE',
      players: {
        ...activated.state.players,
        ai: {
          ...activated.state.players.ai,
          avatarZone: [makeInstance('KD04-003', 'ai-att-2', 'ai', { isRested: false })]
        }
      }
    };
    const secondAttack = runAiTurnStep(nextAiBattleState, 'ai');
    expect(secondAttack.state.reactionWindow).toBeUndefined();
    expect(secondAttack.kind).toBe('DONE');
    expect(secondAttack.winnerId).toBe('ai');
  });

  it('also pauses when Human holds BOTH an ATTACK_DECLARED React Magic and BT11-024, passes ATTACK_DECLARED, then receives LIFE_ATTACK for BT11-024', () => {
    const penguin = makeInstance('BT11-024', 'peng-1', 'human');
    const reactMagic = makeInstance('SD01-018', 'react-1', 'human'); // React Magic playable on ATTACK_DECLARED if eligible, or holdPriority
    const state = makeVsAiState(
      { hand: [penguin, reactMagic] },
      {},
      { holdPriorityPlayerIds: ['human'] } // Guarantees ATTACK_DECLARED pauses on human first
    );

    // Step 1: AI declares attack -> ATTACK_DECLARED opens with pendingAction START_ATTACK
    const step1 = applyAiAttackDeclaration(state, 'ai', 'ai-att-1');
    expect(step1.kind).toBe('APPLIED');
    expect(step1.state.reactionWindow?.trigger.type).toBe('ATTACK_DECLARED');
    expect(step1.state.reactionWindow?.priorityPlayerId).toBe('human');
    expect(step1.state.reactionWindow?.pendingAction?.type).toBe('START_ATTACK');

    // Step 2: Human turns Hold Priority OFF (Smart Auto-Pass ON) and passes ATTACK_DECLARED
    const withAutoPassOn: GameState = { ...step1.state, holdPriorityPlayerIds: [] };
    const passed = passReactionPriority(withAutoPassOn, 'human');
    expect(passed.ok).toBe(true);
    expect(passed.pendingAction?.type).toBe('START_ATTACK');
    expect(passed.pendingAction?.actorId).toBe('ai');

    // Step 3: Delegating AI-owned START_ATTACK to applyAiDeferredAction MUST open LIFE_ATTACK for BT11-024!
    const afterStart = applyAiDeferredAction(passed.state, passed.pendingAction!, 'ai');
    expect(afterStart.winnerId).toBeUndefined();
    expect(afterStart.state.reactionWindow?.trigger.type).toBe('LIFE_ATTACK');
    expect(afterStart.state.reactionWindow?.priorityPlayerId).toBe('human');
    expect(afterStart.state.reactionWindow?.pendingAction?.type).toBe('RESOLVE_LIFE_ATTACK');
    expect(hasLegalReactionAction(afterStart.state, 'human', afterStart.state.reactionWindow!)).toBe(true);

    // Step 4: If Human chooses NOT to use BT11-024 and clicks Pass on LIFE_ATTACK -> resolves lethal cleanly!
    const passLife = passReactionPriority(afterStart.state, 'human');
    expect(passLife.ok).toBe(true);
    expect(passLife.pendingAction?.type).toBe('RESOLVE_LIFE_ATTACK');
    const resolvedLethal = applyAiDeferredAction(passLife.state, passLife.pendingAction!, 'ai');
    expect(resolvedLethal.kind).toBe('DONE');
    expect(resolvedLethal.winnerId).toBe('ai');
  });

  it('works even if player.isCritical flag was stale false while all 5 LIFE cards are face-up (0 face-down)', () => {
    const penguin = makeInstance('BT11-024', 'peng-1', 'human');
    const state = makeVsAiState({
      hand: [penguin],
      lifeDeck: makeFiveFaceUpLife('human'),
      isCritical: false // Stale flag with 5/5 face-up (0 face-down)
    });

    const aiStep = runAiTurnStep(state, 'ai');
    expect(aiStep.winnerId).toBeUndefined();
    expect(aiStep.state.reactionWindow?.trigger.type).toBe('LIFE_ATTACK');
    expect(aiStep.state.reactionWindow?.priorityPlayerId).toBe('human');
    expect(getEligibleReactionCards(aiStep.state, 'human')).toHaveLength(0); // BT11-024 is Avatar, not Magic
    const handAbilities = deriveLegalActivatedAbilities(aiStep.state, 'human', penguin, 'hand');
    expect(handAbilities.some(a => a.canActivate)).toBe(true);
  });

  it('BLOCKS BT11-024 when 1 face-down LIFE remains (4 face-up / 1 face-down) and Smart Auto-Pass skips cleanly', () => {
    const penguin = makeInstance('BT11-024', 'peng-1', 'human');
    const fourFaceUpOneFaceDown = makeFiveFaceUpLife('human').map((c, idx) =>
      idx === 4 ? { ...c, isFaceUp: false } : c
    );

    const state = makeVsAiState({
      hand: [penguin],
      lifeDeck: fourFaceUpOneFaceDown,
      isCritical: false
    });

    // Smart Auto-Pass skips LIFE_ATTACK since 4/5 is NOT Critical, revealing the 5th LIFE card and entering Critical afterwards
    const aiStep = runAiTurnStep(state, 'ai');
    expect(aiStep.winnerId).toBeUndefined();
    expect(aiStep.state.reactionWindow).toBeUndefined();
    expect(aiStep.state.players.human.lifeDeck.every(c => c.isFaceUp)).toBe(true);
    expect(aiStep.state.players.human.isCritical).toBe(true);

    // Even if a player had a stale isCritical=true flag with 1 face-down LIFE remaining, BT11-024 MUST still be blocked
    const staleCriticalWithFaceDown = makeVsAiState(
      {
        hand: [penguin],
        lifeDeck: fourFaceUpOneFaceDown,
        isCritical: true
      },
      {},
      {
        battleContext: {
          attackerInstanceId: 'ai-att-1',
          targetType: 'LIFE',
          targetPlayerId: 'human',
          step: 3,
          snapshotPower: 3,
          unityHelpers: [],
          isDirectEggKick: false
        },
        reactionWindow: {
          id: 'repro-bt11-024:1:LIFE_ATTACK',
          trigger: { type: 'LIFE_ATTACK', actorId: 'ai', sourceInstanceId: 'ai-att-1', sourceCardName: 'Attacker' },
          rootTrigger: { type: 'LIFE_ATTACK', actorId: 'ai', sourceInstanceId: 'ai-att-1', sourceCardName: 'Attacker' },
          rootTimingPassedPlayerIds: [],
          turnOwnerId: 'ai',
          priorityPlayerId: 'human',
          passedPlayerIds: [],
          priorityOrder: ['human', 'ai'],
          chain: [],
          revision: 0
        }
      }
    );
    expect(hasLegalReactionAction(staleCriticalWithFaceDown, 'human', staleCriticalWithFaceDown.reactionWindow!)).toBe(false);
    expect(advanceSmartAutoPass(staleCriticalWithFaceDown).autoPassed).toBe(true);
    const blockedAbilities = deriveLegalActivatedAbilities(staleCriticalWithFaceDown, 'human', penguin, 'hand');
    expect(blockedAbilities[0]?.canActivate).toBe(false);
    const directRes = activateRegisteredCardTextAbility(staleCriticalWithFaceDown, 'peng-1', 0, { actorId: 'human' });
    expect(directRes.ok).toBe(false);
  });
});
