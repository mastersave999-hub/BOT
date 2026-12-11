import { describe, expect, it } from 'vitest';
import catalogRaw from '../cards_clean.json';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { validateGameState, getRemainingAvatarSlots } from '../src/engine/gameRules';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { deriveLegalActivatedAbilities, deriveLegalHandActions } from '../src/engine/legalActions';
import { openReactionWindow, passReactionPriority, queueReactionCard, normalizeCanonicalCard } from '../src/engine/reactionEngine';
import { activateRegisteredCardTextAbility, parseCardText, toCardTextEffectPlan } from '../src/engine/cardTextAdapter';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { calculateNetPower } from '../src/engine/layers';
import { isCardEligibleForGemPayment, validateGemPayment } from '../src/engine/gemPayment';
import { analyzeDeckBalance } from '../src/engine/deckAnalytics';
import { executeDrawPhase } from '../src/engine/turnEngine';

const CATALOG = catalogRaw as Card[];

function realCard(printId: string): Card {
  const found = CATALOG.find(c => c.printId === printId);
  if (!found) throw new Error(`Missing card ${printId} in cards_clean.json`);
  return normalizeCanonicalCard(found);
}

function inst(instanceId: string, ownerId: string, card: Card, extra: Partial<CardInstance> = {}): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isFaceUp: true,
    isRested: false,
    attachedInstances: [],
    layerModifiers: [],
    ...extra
  };
}

function makePlayer(id: string, name: string, seat: number): PlayerState {
  const filler = realCard('BT11-002');
  return {
    id,
    name,
    seat,
    deck: Array.from({ length: 12 }, (_, i) => inst(`${id}-deck-${i}`, id, filler, { isFaceUp: false })),
    hand: [],
    lifeDeck: Array.from({ length: 5 }, (_, i) => inst(`${id}-life-${i}`, id, realCard('SD01-023'), { isFaceUp: false })),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set()
  };
}

function makeState(): GameState {
  return {
    id: 'audit-fix-test',
    mode: 'DUEL',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 1,
    players: {
      p1: makePlayer('p1', 'Player 1', 0),
      p2: makePlayer('p2', 'Player 2', 1)
    },
    landMagicZone: null,
    stateRevision: 0,
    eventLog: [],
    ruleMode: 'AUTO_STRICT'
  };
}

function countAllCards(state: GameState): number {
  const countList = (list: CardInstance[]): number =>
    list.reduce((sum, item) => sum + 1 + countList(item.attachedInstances), 0);
  let total = state.landMagicZone ? 1 + countList(state.landMagicZone.attachedInstances) : 0;
  for (const pid of state.playerOrder) {
    const p = state.players[pid];
    total += countList(p.deck) + countList(p.hand) + countList(p.lifeDeck) +
      countList(p.avatarZone) + countList(p.constructZone) + countList(p.magicZone) +
      countList(p.hell) + countList(p.darkDimension);
  }
  return total;
}

describe('Rulebook 3.2 & Gameplay Workflow Audit Fixes', () => {
  it('1. CC02-011 pendingModalChoice passes validateGameState and enforces 4-Avatar Rulebook 3.2 cap', () => {
    const state = makeState();
    const pharaoh = inst('p1-cc02', 'p1', realCard('CC02-011'));
    const a1 = inst('p1-a1', 'p1', realCard('BT10-008'));
    const a2 = inst('p1-a2', 'p1', realCard('BT11-002'));
    const a3 = inst('p1-a3', 'p1', realCard('BT11-018'));
    const h1 = inst('p1-h1', 'p1', realCard('BT11-033')); // Cost 3
    const h2 = inst('p1-h2', 'p1', realCard('BT11-019')); // Cost 2
    state.players.p1.avatarZone.push(pharaoh, a1, a2); // 3 Avatars -> only 1 free slot left (Rulebook 3.2 max 4)
    state.players.p1.hell.push(h1, h2);
    const totalBefore = countAllCards(state);

    const res = executeCardAbility(state, 'p1', pharaoh, 'SUMMON_JUTI');
    expect(res.state.pendingModalChoice?.kind).toBe('CC02_011');
    expect(validateGameState(res.state)).toBeNull();

    // Resolving option 1 must respect the 4-Avatar limit (summon only 1 card, never a 5th Avatar)
    const chosen = resolveModalChoice(res.state, 'p1', 1, res.state.stateRevision ?? 0);
    expect(chosen.ok).toBe(true);
    if (!chosen.ok) return;
    expect(chosen.state.players.p1.avatarZone).toHaveLength(4);
    expect(validateGameState(chosen.state)).toBeNull();
    expect(countAllCards(chosen.state)).toBe(totalBefore);

    // At 4 Avatars already, getRemainingAvatarSlots is 0
    expect(getRemainingAvatarSlots(chosen.state.players.p1)).toBe(0);
    // Unused a3 sanity
    expect(a3.card.type).toBe('Avatar');
  });

  it('2a. BT11-003 any-turn negate opens Reaction Window even without React Magic in hand and passes deriveLegalActivatedAbilities', () => {
    let state = makeState();
    state.currentTurnPlayerIndex = 1; // Opponent's turn (p2)
    const att1 = inst('p1-att-1', 'p1', realCard('BT10-008'));
    const att2 = inst('p1-att-2', 'p1', realCard('BT11-019'));
    const leader = inst('p1-leader', 'p1', realCard('BT11-003'), { attachedInstances: [att1, att2] });
    state.players.p1.avatarZone.push(leader);
    state = recomputeContinuousEffects(state);

    const p2Magic = inst('p2-magic', 'p2', realCard('BT01-038'));
    state.players.p2.magicZone.push(p2Magic);

    // p1 has NO React Magic in hand, only BT11-003 on field -> window MUST still open!
    const rwState = openReactionWindow(
      state,
      { type: 'MAGIC_PLAYED', actorId: 'p2', sourceCardName: p2Magic.card.name, sourceInstanceId: p2Magic.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'p2', sourceCard: p2Magic }
    );
    expect(rwState.reactionWindow).toBeDefined();
    expect(rwState.reactionWindow?.priorityPlayerId).toBe('p1');

    const abilities = deriveLegalActivatedAbilities(rwState, 'p1', leader, 'avatarZone');
    expect(abilities).toHaveLength(1);
    expect(abilities[0].canActivate).toBe(true);
    expect(abilities[0].costSpec?.kind).toBe('exile_attached');
    expect(abilities[0].costSpec?.candidateIds).toEqual(['p1-att-1', 'p1-att-2']);

    const act = activateRegisteredCardTextAbility(rwState, 'p1-leader', 0, {
      actorId: 'p1',
      costInstanceIds: ['p1-att-1', 'p1-att-2']
    });
    expect(act.ok).toBe(true);
    expect(act.state.players.p1.darkDimension).toHaveLength(2);
    expect(act.state.reactionWindow?.pendingAction).toBeUndefined();
  });

  it('2b. BT11-024 เพนกวิ้น ฮัท opens LIFE_ATTACK Reaction Window while Critical and is legal from hand on opponent turn', () => {
    const state = makeState();
    state.currentPhase = 'BATTLE';
    state.currentTurnPlayerIndex = 0; // p1 attacking p2's LIFE
    const attacker = inst('p1-atk', 'p1', realCard('BT11-018'));
    const penguin = inst('p2-penguin', 'p2', realCard('BT11-024'));
    state.players.p1.avatarZone.push(attacker);
    state.players.p2.hand.push(penguin);
    state.players.p2.lifeDeck.forEach(c => { c.isFaceUp = true; });
    state.players.p2.isCritical = true;
    state.battleContext = {
      attackerInstanceId: attacker.instanceId,
      targetType: 'LIFE',
      targetPlayerId: 'p2',
      step: 3,
      snapshotPower: 4,
      unityHelpers: [],
      isDirectEggKick: false
    };

    const rwState = openReactionWindow(
      state,
      { type: 'LIFE_ATTACK', actorId: 'p1', sourceInstanceId: attacker.instanceId, sourceCardName: attacker.card.name, targetCardName: 'LIFE Card Zone' },
      { type: 'RESOLVE_LIFE_ATTACK', actorId: 'p1', sourceCard: attacker, targetPlayerId: 'p2' }
    );
    expect(rwState.reactionWindow).toBeDefined();
    expect(rwState.reactionWindow?.priorityPlayerId).toBe('p2');

    // Both deriveLegalHandActions and deriveLegalActivatedAbilities authorize BT11-024 for p2
    expect(deriveLegalHandActions(rwState, 'p2', penguin).some(a => a.kind === 'ACTIVATE_HAND')).toBe(true);
    const handAbilities = deriveLegalActivatedAbilities(rwState, 'p2', penguin, 'hand');
    expect(handAbilities[0].canActivate).toBe(true);

    const activated = activateRegisteredCardTextAbility(rwState, penguin.instanceId, 0, { actorId: 'p2' });
    expect(activated.ok).toBe(true);
    expect(activated.state.players.p2.darkDimension.some(c => c.instanceId === penguin.instanceId)).toBe(true);
    expect(activated.state.battleContext).toBeUndefined();
    expect(activated.state.reactionWindow).toBeUndefined();
    expect(activated.state.currentTurnPlayerIndex).toBe(1); // Opponent's turn ended immediately
  });

  it('2c. BT11-019 มีมมิ exposes legal Hell activation targetSpec pointing to own ไอ้นัท / เซอร์นัท', () => {
    const state = makeState();
    const nat = inst('p1-nat', 'p1', realCard('BT10-008'));
    const mimmi = inst('p1-mimmi', 'p1', realCard('BT11-019'));
    state.players.p1.avatarZone.push(nat);
    state.players.p1.hell.push(mimmi);

    const hellAbilities = deriveLegalActivatedAbilities(state, 'p1', mimmi, 'hell');
    expect(hellAbilities).toHaveLength(1);
    expect(hellAbilities[0].canActivate).toBe(true);
    expect(hellAbilities[0].targetSpec?.candidateIds).toEqual(['p1-nat']);
  });

  it('3. BT11-018 ชาช่า via executeCardAbility(ON_ATTACK) gains +1 per ไอ้นัท/เซอร์นัท (not flat +1)', () => {
    let state = makeState();
    const chacha = inst('p1-chacha', 'p1', realCard('BT11-018'));
    const nat1 = inst('p1-nat-1', 'p1', realCard('BT10-008'));
    const nat2 = inst('p1-nat-2', 'p1', realCard('BT11-002'));
    const sirNat = inst('p1-sir-nat', 'p1', realCard('BT08-010'));
    state.players.p1.avatarZone.push(chacha, nat1, nat2, sirNat);
    state = recomputeContinuousEffects(state);
    state.currentPhase = 'BATTLE';

    const res = executeCardAbility(state, 'p1', chacha, 'ON_ATTACK');
    const updatedChacha = res.state.players.p1.avatarZone.find(a => a.instanceId === 'p1-chacha')!;
    // Base 4 + 3 (nat1 + nat2 + sirNat) = 7
    expect(calculateNetPower(updatedChacha)).toBe(7);
  });

  it('4. BT01-040 หมอมาแล้วววว can save an Avatar from effect destruction (destroy_avatar) via AVATAR_WOULD_BE_DESTROYED', () => {
    const state = makeState();
    const target = inst('p2-target', 'p2', realCard('BT11-018'));
    const doctor = inst('p2-doctor', 'p2', realCard('BT01-040'));
    state.players.p2.avatarZone.push(target);
    state.players.p2.hand.push(doctor);

    const destroyedAttempt = resolveEffectPlan(state, {
      actorId: 'p1',
      sourceCardType: 'Magic',
      effects: [{ kind: 'destroy_avatar', targetId: target.instanceId }]
    });
    expect(destroyedAttempt.ok).toBe(true);
    // Pauses with AVATAR_WOULD_BE_DESTROYED because p2 holds BT01-040
    expect(destroyedAttempt.state.reactionWindow?.trigger.type).toBe('AVATAR_WOULD_BE_DESTROYED');
    expect(destroyedAttempt.state.players.p2.avatarZone).toHaveLength(1);

    // p2 plays BT01-040 to prevent destruction
    const queued = queueReactionCard(destroyedAttempt.state, 'p2', doctor.instanceId, target.instanceId);
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;

    let cur = queued.state;
    while (cur.reactionWindow) {
      const next = passReactionPriority(cur, cur.reactionWindow.priorityPlayerId);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      cur = next.state;
    }

    // Target Avatar survived effect destruction!
    expect(cur.players.p2.avatarZone.some(a => a.instanceId === target.instanceId)).toBe(true);
    expect(cur.players.p2.hell.some(c => c.instanceId === doctor.instanceId)).toBe(true);
  });

  it('5a. BT11-057 opens pendingHellChoice when >1 อัศวินตลิ่งชัน exist in Hell and applies ชาช่า/มีมมิ draw bonus after choice', () => {
    const state = makeState();
    const mimmiAttached = inst('p1-mimmi-att', 'p1', realCard('BT11-019'));
    const sirNat = inst('p1-sir-nat', 'p1', realCard('BT08-010'), { attachedInstances: [mimmiAttached] }); // Cost 4
    const h1 = inst('p1-hell-1', 'p1', realCard('BT11-033')); // Cost 3 อัศวินตลิ่งชัน
    const h2 = inst('p1-hell-2', 'p1', realCard('BT11-018')); // Cost 4 อัศวินตลิ่งชัน
    const shiningWorld = inst('p1-bt11-057', 'p1', realCard('BT11-057'));
    state.players.p1.avatarZone.push(sirNat);
    state.players.p1.hell.push(h1, h2);
    state.players.p1.magicZone.push(shiningWorld);
    const handBefore = state.players.p1.hand.length;
    const totalBefore = countAllCards(state);

    const plan = toCardTextEffectPlan(parseCardText(shiningWorld.card), 'p1', [{ targetInstanceIds: [sirNat.instanceId] }], state, shiningWorld.instanceId);
    expect(plan).not.toBeNull();
    const staged = resolveEffectPlan(state, plan!);
    expect(staged.ok).toBe(true);
    expect(staged.state.pendingHellChoice?.candidateInstanceIds).toEqual(['p1-hell-1', 'p1-hell-2']);
    expect(staged.state.pendingChoiceContinuation?.kind).toBe('BT11_057_POST_SUMMON');

    const resolved = resolveHellChoice(staged.state, 'p1', ['p1-hell-2'], staged.state.stateRevision ?? 0);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.state.players.p1.avatarZone.some(a => a.instanceId === 'p1-hell-2')).toBe(true);
    expect(resolved.state.players.p1.hand.length).toBe(handBefore + 1); // Bonus draw triggered!
    expect(resolved.state.players.p1.hell.some(c => c.instanceId === shiningWorld.instanceId)).toBe(true); // Magic cleaned up to Hell!
    expect(countAllCards(resolved.state)).toBe(totalBefore);
  });

  it('5b. BT11-064 exposes discard costSpec and opens pendingDeckChoice when >1 เซอร์นัท exist in Deck', () => {
    let state = makeState();
    const sword = inst('p1-sword', 'p1', realCard('BT11-064'));
    const nat = inst('p1-nat', 'p1', realCard('BT10-008'), { attachedInstances: [sword] });
    const discard1 = inst('p1-hand-1', 'p1', realCard('BT01-038'));
    const discard2 = inst('p1-hand-2', 'p1', realCard('BT01-039'));
    const deckSir1 = inst('p1-deck-sir-1', 'p1', realCard('BT08-010'));
    const deckSir2 = inst('p1-deck-sir-2', 'p1', realCard('BT11-003'));
    state.players.p1.avatarZone.push(nat);
    state.players.p1.hand.push(discard1, discard2);
    state.players.p1.deck.unshift(deckSir1, deckSir2);
    state = recomputeContinuousEffects(state);
    const totalBefore = countAllCards(state);

    const legal = deriveLegalActivatedAbilities(state, 'p1', nat, 'avatarZone');
    expect(legal).toHaveLength(1);
    expect(legal[0].canActivate).toBe(true);
    expect(legal[0].costSpec?.kind).toBe('discard_from_hand');
    expect(legal[0].costSpec?.candidateIds).toEqual(['p1-hand-1', 'p1-hand-2']);

    // Activate choosing discard2 (not hand[0]) without pre-picking deck target -> opens pendingDeckChoice!
    const act = activateRegisteredCardTextAbility(state, nat.instanceId, 0, {
      actorId: 'p1',
      costInstanceIds: ['p1-hand-2']
    });
    expect(act.ok).toBe(true);
    expect(act.state.players.p1.hell.some(c => c.instanceId === 'p1-hand-2')).toBe(true);
    expect(act.state.players.p1.hand.some(c => c.instanceId === 'p1-hand-1')).toBe(true);
    expect(act.state.pendingDeckChoice?.destination).toBe('avatarZone');
    expect(act.state.pendingDeckChoice?.summonWithJuti).toBe(true);
    expect(act.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['p1-deck-sir-1', 'p1-deck-sir-2']);

    const summoned = resolveDeckChoice(act.state, 'p1', ['p1-deck-sir-2'], act.state.stateRevision ?? 0);
    expect(summoned.ok).toBe(true);
    if (!summoned.ok) return;
    expect(summoned.state.players.p1.avatarZone.some(a => a.instanceId === 'p1-deck-sir-2')).toBe(true);
    expect(countAllCards(summoned.state)).toBe(totalBefore);
  });

  it('6. Draw Phase transitions to Main Phase before LIFE_FLIP events (Rulebook 3.2 pp.21-22)', () => {
    const state = makeState();
    state.currentPhase = 'DRAW';
    state.players.p1.lifeDeck[0].isFaceUp = true;
    state.players.p1.pendingLifeEffects = [state.players.p1.lifeDeck[0].instanceId];
    const after = executeDrawPhase(state);
    expect(after.currentPhase).toBe('MAIN');
    const types = (after.gameEvents ?? []).map(e => e.event.type);
    const mainStartedIdx = types.indexOf('PHASE_STARTED');
    expect(mainStartedIdx).toBeGreaterThan(-1);
    expect(after.players.p1.pendingLifeEffects).toEqual([]);
  });

  it('7. Deck Analytics excludes Magic cards from Cost 0 bucket and credits true GEM color', () => {
    const magicColorless = realCard('SD01-017'); // Magic, cost 0, gem 1, gemColor ไร้สี
    const avatarCost2 = realCard('BT11-019'); // Avatar, cost 2, gem 4, color ฟ้า
    const analytics = analyzeDeckBalance([magicColorless, magicColorless, avatarCost2], []);
    expect(analytics.costBuckets[0].count).toBe(0); // Magic NOT counted as Cost 0
    expect(analytics.costBuckets[2].count).toBe(1);
    expect(analytics.avgCost).toBe(2); // Average over cost-bearing cards only
    const colorlessRow = analytics.colorBreakdown.find(c => c.color === 'ไร้สี');
    // BT11-019 is a blue Avatar but prints white (colorless) GEMs -> all 3 are colorless providers.
    expect(colorlessRow?.gemProviders).toBe(3);
  });

  it('7b. Avatar GEM color is independent of card color: SD01-006 (red) has 4 colorless GEMs', () => {
    const sd01006 = realCard('SD01-006');
    expect(sd01006.color).toBe('แดง');
    expect(sd01006.gem).toBe(4);
    expect(sd01006.gemColor).toBe('ไร้สี');
    const blueTarget = inst('t-blue7b', 'p1', { ...realCard('BT11-019'), cost: 1, color: 'ฟ้า' });
    expect(isCardEligibleForGemPayment(inst('m-7b', 'p1', sd01006), blueTarget)).toBe(true);
  });

  it('8. Official printed GEM errata: BT10-066 is Purple GEM 2, BT12-073 is dual-color Red/Blue GEM 1', () => {
    const bt10066 = inst('m-10', 'p1', realCard('BT10-066'));
    const bt12073 = inst('m-12', 'p1', realCard('BT12-073'));
    const redTarget = inst('t-red', 'p1', { ...realCard('BT11-002'), cost: 1, color: 'แดง' });
    const blueTarget = inst('t-blue', 'p1', { ...realCard('BT11-019'), cost: 1, color: 'ฟ้า' });
    const purpleTarget = inst('t-purple', 'p1', { ...realCard('BT09-026'), cost: 2, color: 'ม่วง' });
    const greenTarget = inst('t-green', 'p1', { ...realCard('BT11-002'), cost: 1, color: 'เขียว' });

    expect(bt10066.card.gem).toBe(2);
    expect(bt10066.card.gemColor).toBe('ม่วง');
    expect(isCardEligibleForGemPayment(bt10066, purpleTarget)).toBe(true);
    expect(isCardEligibleForGemPayment(bt10066, redTarget)).toBe(false);

    expect(bt12073.card.gem).toBe(1);
    expect(bt12073.card.gemColors).toEqual(['แดง', 'ฟ้า']);
    expect(isCardEligibleForGemPayment(bt12073, redTarget)).toBe(true);
    expect(isCardEligibleForGemPayment(bt12073, blueTarget)).toBe(true);
    expect(isCardEligibleForGemPayment(bt12073, greenTarget)).toBe(false);
    expect(validateGemPayment([redTarget, bt12073], redTarget, [bt12073.instanceId], 1).valid).toBe(true);
    expect(validateGemPayment([blueTarget, bt12073], blueTarget, [bt12073.instanceId], 1).valid).toBe(true);
    expect(validateGemPayment([greenTarget, bt12073], greenTarget, [bt12073.instanceId], 1).valid).toBe(false);
  });
});
