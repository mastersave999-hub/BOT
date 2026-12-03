import { describe, expect, it } from 'vitest';
import cardsCatalog from '../cards_clean.json';
import {
  avatarHasKeyword,
  executeCardAbility,
  getRuntimeExecutionBlockers,
  recomputeContinuousAuras
} from '../src/engine/abilityEngine';
import { parseCardText } from '../src/engine/cardTextAdapter';
import {
  canUseMagicTypeThisTurn,
  moveCardBetweenZones,
  payGemAndPlayFromHand,
  recordMagicTypeUsage,
  validateAvatarSummonRules,
  validateGameState,
  validateMagicPlay
} from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { redactLifeCardsForViewer } from '../src/engine/multiplayer';
import {
  finalizeResolvedMagic,
  getReactionEligibility,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import { executeDrawPhase } from '../src/engine/turnEngine';
import type { Card, CardInstance, GameState, MagicSubtype, PlayerState } from '../src/engine/types';

const CATALOG = cardsCatalog as Card[];

function getCard(printId: string, rarity?: string): Card {
  const found = CATALOG.find(c => c.printId === printId && (!rarity || c.rarity === rarity));
  if (!found) throw new Error(`Card not found in catalog: ${printId}${rarity ? ` (${rarity})` : ''}`);
  return found;
}

function makeInstance(card: Card, instanceId: string, ownerId: string, overrides: Partial<CardInstance> = {}): CardInstance {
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

function countAllCards(state: GameState): number {
  let total = state.landMagicZone ? 1 : 0;
  for (const player of Object.values(state.players)) {
    for (const zone of [
      player.deck,
      player.hand,
      player.lifeDeck,
      player.avatarZone,
      player.constructZone,
      player.magicZone,
      player.hell,
      player.darkDimension
    ]) {
      for (const card of zone) {
        total += 1 + card.attachedInstances.length;
      }
    }
  }
  return total;
}

function makeDummyAvatar(id: string, name: string, cost = 2, gem = 2, power = 4): Card {
  return {
    printId: id,
    name,
    type: 'Avatar',
    subtype: null,
    soi: 1,
    cost,
    gem,
    gemColor: null,
    power,
    symbol: 'คน',
    color: 'ไร้สี',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: 'https://example.com/dummy.png'
  };
}

function makeDummyLife(id: string): Card {
  return {
    printId: id,
    name: `Life ${id}`,
    type: 'Life',
    subtype: null,
    soi: 1,
    cost: 0,
    gem: 0,
    gemColor: null,
    power: 0,
    symbol: null,
    color: 'ไร้สี',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: 'https://example.com/life.png'
  };
}

function makePlayer(id: string, seat: number, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id.toUpperCase(),
    seat,
    deck: [],
    hand: [],
    lifeDeck: Array.from({ length: 5 }, (_, i) => makeInstance(makeDummyLife(`LIFE-${id}-${i}`), `${id}-life-${i}`, id, { isFaceUp: false })),
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set<MagicSubtype>(),
    ...overrides
  };
}

function makeState(p1Overrides: Partial<PlayerState> = {}, p2Overrides: Partial<PlayerState> = {}, stateOverrides: Partial<GameState> = {}): GameState {
  return {
    id: 'test-super-air-cc03',
    mode: 'DUEL',
    turnNumber: 2,
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    playerOrder: ['p1', 'p2'],
    players: {
      p1: makePlayer('p1', 0, p1Overrides),
      p2: makePlayer('p2', 1, p2Overrides)
    },
    landMagicZone: null,
    eventLog: [],
    stateRevision: 0,
    ...stateOverrides
  };
}

describe('CC03 + Super Air full card automation', () => {
  it('classifies all 5 CC03 deck cards and all เครื่องบิน Super Air printings as VERIFIED_WORKING with zero runtime blockers', () => {
    const targets: Array<[string, string?]> = [
      ['CC03-019', 'SR'],
      ['CC03-020', 'SR'],
      ['CC03-044', 'SR'],
      ['CC03-051', 'PR'],
      ['CC03-051', 'SR'],
      ['CC03-058', 'SR'],
      ['BT05-054'],
      ['RM01-042'],
      ['CC03-054']
    ];

    for (const [printId, rarity] of targets) {
      const card = getCard(printId, rarity);
      const parsed = parseCardText(card);
      const blockers = getRuntimeExecutionBlockers(card);
      const classification = classifyCard(card);
      expect(parsed.status, `${printId} parseCardText: ${parsed.reason ?? ''}`).toBe('PARSED_READY');
      expect(blockers, `${printId} runtime blockers`).toEqual([]);
      expect(classification.status, `${printId} classification: ${classification.reason}`).toBe('VERIFIED_WORKING');
    }
  });

  it('เครื่องบิน Super Air: enforces pre-cast summon check, transforms to Avatar (หุ่นยนต์/Cost 5/GEM 0/PWR 5), locks non-Super Air summons for turn, preserves One Zone Per Card, and reverts to Magic on exit', () => {
    const planeCard = getCard('CC03-054');
    const plane = makeInstance(planeCard, 'plane-1', 'p1');
    const mammoth = makeInstance(getCard('CC03-019', 'SR'), 'mammoth-hand', 'p1');
    const otherAvatar = makeInstance(makeDummyAvatar('DUM-1', 'นักรบทั่วไป', 1, 1, 3), 'other-hand', 'p1');
    const deckFiller = makeInstance(makeDummyAvatar('DUM-D', 'เด็คสำรอง'), 'p1-deck-1', 'p1', { isFaceUp: false });

    // Negative: blocked if a non-Super Air Avatar was already summoned this turn
    const blockedState = makeState({
      hand: [plane],
      summonedAvatarNamesThisTurn: ['นักรบทั่วไป']
    });
    expect(validateMagicPlay(blockedState, 'p1', 'Normal', false, plane)).toContain('เครื่องบิน Super Air');

    // Positive: cast when no Avatar (or only Super Air) was summoned this turn
    let state = makeState({
      hand: [mammoth, otherAvatar],
      magicZone: [plane],
      deck: [deckFiller]
    });
    const initialCount = countAllCards(state);
    expect(validateMagicPlay(state, 'p1', 'Normal', false, plane)).toBeNull();

    const cast = executeCardAbility(state, 'p1', plane, 'MAGIC_CAST');
    // Calling finalizeResolvedMagic afterward MUST NOT duplicate the plane into Hell!
    state = finalizeResolvedMagic(cast.state, 'p1', plane);
    expect(validateGameState(state)).toBeNull();
    expect(countAllCards(state)).toBe(initialCount);

    expect(state.players.p1.magicZone).toHaveLength(0);
    expect(state.players.p1.hell).toHaveLength(0);
    expect(state.players.p1.avatarZone).toHaveLength(1);

    const fieldPlane = state.players.p1.avatarZone[0];
    expect(fieldPlane.instanceId).toBe('plane-1');
    expect(fieldPlane.card.type).toBe('Avatar');
    expect(fieldPlane.card.symbol).toBe('หุ่นยนต์');
    expect(fieldPlane.card.cost).toBe(5);
    expect(fieldPlane.card.gem).toBe(0);
    expect(fieldPlane.card.power).toBe(5);
    expect(calculateNetPower(fieldPlane)).toBe(5);
    expect(fieldPlane.originalCardBeforeTransform?.type).toBe('Magic');

    // Post-cast lock: non-Super Air Avatar blocked, Super Air Avatar allowed
    expect(validateAvatarSummonRules(state, 'p1', otherAvatar, { fromZone: 'hand' })).toContain('Super Air');
    expect(validateAvatarSummonRules(state, 'p1', mammoth, { fromZone: 'hand' })).toBeNull();

    // Leaving field (destroyed to Hell) restores original Magic card
    const destroyed = moveCardBetweenZones(state, {
      instanceId: 'plane-1',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(destroyed.ok).toBe(true);
    state = destroyed.state;
    expect(validateGameState(state)).toBeNull();
    expect(countAllCards(state)).toBe(initialCount);
    expect(state.players.p1.avatarZone).toHaveLength(0);
    expect(state.players.p1.hell).toHaveLength(1);
    expect(state.players.p1.hell[0].card.type).toBe('Magic');
    expect(state.players.p1.hell[0].card.subtype).toBe('Normal');
    expect(state.players.p1.hell[0].originalCardBeforeTransform).toBeUndefined();

    // Next turn Draw Phase clears summon lock and summonedAvatarNamesThisTurn
    const nextTurnState = executeDrawPhase({ ...state, turnNumber: 3, currentPhase: 'DRAW' });
    expect(nextTurnState.players.p1.superAirOnlySummonUntilTurn).toBeUndefined();
    expect(nextTurnState.players.p1.summonedAvatarNamesThisTurn).toEqual([]);
    expect(validateAvatarSummonRules(nextTurnState, 'p1', otherAvatar, { fromZone: 'hand' })).toBeNull();
  });

  it('CC03-019 คุณแมมมอธ: จุติ banishes Plane from Hell to search Plane from Deck + shuffles; คำสั่งเสีย opens optional modal to return Plane from Dark Dimension to bottom of Deck', () => {
    const mammothCard = getCard('CC03-019', 'SR');
    const planeCard = getCard('BT05-054');
    const mammoth = makeInstance(mammothCard, 'mammoth-1', 'p1');
    const hellPlane = makeInstance(planeCard, 'plane-hell', 'p1');
    const deckPlane = makeInstance(planeCard, 'plane-deck', 'p1', { isFaceUp: false });
    const filler1 = makeInstance(makeDummyAvatar('F1', 'Filler 1'), 'f1', 'p1', { isFaceUp: false });
    const filler2 = makeInstance(makeDummyAvatar('F2', 'Filler 2'), 'f2', 'p1', { isFaceUp: false });

    let state = makeState({
      avatarZone: [mammoth],
      hell: [hellPlane],
      deck: [filler1, deckPlane, filler2]
    });
    const initialCount = countAllCards(state);

    // 1) จุติ resolves automatically
    const jutiRes = executeCardAbility(state, 'p1', mammoth, 'SUMMON_JUTI');
    state = jutiRes.state;
    expect(validateGameState(state)).toBeNull();
    expect(countAllCards(state)).toBe(initialCount);
    expect(state.players.p1.hell).toHaveLength(0);
    expect(state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['plane-hell']);
    expect(state.players.p1.hand.map(c => c.instanceId)).toEqual(['plane-deck']);
    expect(state.players.p1.hand[0].isFaceUp).toBe(true);
    expect(state.players.p1.deck).toHaveLength(2);
    expect(state.gameEvents?.some(e => e.event.type === 'DECK_SEARCHED' && e.event.found)).toBe(true);
    expect(state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);

    // 2) Destroy Mammoth -> คำสั่งเสีย triggers via AVATAR_DESTROYED and opens optional modal
    const destroyed = moveCardBetweenZones(state, {
      instanceId: 'mammoth-1',
      actorId: 'p2',
      destination: 'hell',
      destinationPlayerId: 'p1',
      effectMove: true,
      cause: 'EFFECT'
    });
    expect(destroyed.ok).toBe(true);
    state = destroyed.state;
    // Resolve the queued trigger chain in reactionWindow (both players pass)
    if (state.reactionWindow) {
      let guard = 0;
      while (state.reactionWindow && guard < 6) {
        const passed = passReactionPriority(state, state.reactionWindow.priorityPlayerId);
        expect(passed.ok).toBe(true);
        state = passed.state;
        guard += 1;
      }
    }
    expect(state.pendingModalChoice?.kind).toBe('CC03_019_LAST_WORDS');
    expect(state.pendingModalChoice?.authorizedViewerId).toBe('p1');

    // Negative: wrong viewer cannot resolve modal
    const badViewer = resolveModalChoice(state, 'p2', 1, state.pendingModalChoice!.expectedRevision);
    expect(badViewer.ok).toBe(false);

    // Branch A: Decline (Option 2) keeps Plane in Dark Dimension
    const declined = resolveModalChoice(state, 'p1', 2, state.pendingModalChoice!.expectedRevision, 'cmd-decline');
    expect(declined.ok).toBe(true);
    expect(declined.state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['plane-hell']);

    // Branch B: Accept (Option 1) returns Plane from Dark Dimension to bottom of Deck
    const accepted = resolveModalChoice(state, 'p1', 1, state.pendingModalChoice!.expectedRevision, 'cmd-accept');
    expect(accepted.ok).toBe(true);
    expect(validateGameState(accepted.state)).toBeNull();
    expect(countAllCards(accepted.state)).toBe(initialCount);
    expect(accepted.state.players.p1.darkDimension).toHaveLength(0);
    expect(accepted.state.players.p1.deck.at(-1)?.instanceId).toBe('plane-hell');
    expect(accepted.state.players.p1.deck.at(-1)?.isFaceUp).toBe(false);
  });

  it('CC03-020 คุณโทนี่: has สามัคคี, จุติ recovers Plane from Dark Dimension to Hand, and continuous aura grants +1 extra Normal Magic เครื่องบิน Super Air in any cast order', () => {
    const tonyCard = getCard('CC03-020', 'SR');
    const planeCard = getCard('CC03-054');
    const normalMagicCard = getCard('CC03-051', 'PR');

    const tony = makeInstance(tonyCard, 'tony-1', 'p1');
    const darkPlane = makeInstance(planeCard, 'plane-dark', 'p1');
    const handPlane1 = makeInstance(planeCard, 'plane-h1', 'p1');
    const handPlane2 = makeInstance(planeCard, 'plane-h2', 'p1');
    const otherNormal = makeInstance(normalMagicCard, 'norm-1', 'p1');

    expect(avatarHasKeyword(tony, 'สามัคคี')).toBe(true);

    let state = recomputeContinuousAuras(
      makeState({
        avatarZone: [tony],
        hand: [handPlane1, handPlane2, otherNormal],
        darkDimension: [darkPlane]
      })
    );
    const initialCount = countAllCards(state);

    // 1) จุติ recovers Magic "เครื่องบิน Super Air" from Dark Dimension to Hand
    const juti = executeCardAbility(state, 'p1', tony, 'SUMMON_JUTI');
    state = juti.state;
    expect(validateGameState(state)).toBeNull();
    expect(countAllCards(state)).toBe(initialCount);
    expect(state.players.p1.darkDimension).toHaveLength(0);
    expect(state.players.p1.hand.some(c => c.instanceId === 'plane-dark')).toBe(true);

    // 2) Continuous extra Normal Magic quota verified
    expect(state.players.p1.magicRuleOverrides?.extraNormalMagicCardQuota?.['เครื่องบิน Super Air']).toBe(1);

    // Order A: Cast ordinary Normal Magic FIRST, then cast "เครื่องบิน Super Air" via Tony bonus, then 2nd Plane is blocked
    let pA = state.players.p1;
    expect(canUseMagicTypeThisTurn(pA, 'Normal', otherNormal)).toBe(true);
    pA = { ...pA, ...recordMagicTypeUsage(pA, 'Normal', otherNormal) };
    expect(canUseMagicTypeThisTurn(pA, 'Normal', otherNormal)).toBe(false);
    expect(canUseMagicTypeThisTurn(pA, 'Normal', handPlane1)).toBe(true);
    pA = { ...pA, ...recordMagicTypeUsage(pA, 'Normal', handPlane1) };
    expect(canUseMagicTypeThisTurn(pA, 'Normal', handPlane2)).toBe(false);

    // Order B: Cast "เครื่องบิน Super Air" FIRST (uses Tony bonus), then cast ordinary Normal Magic, then 3rd Normal Magic is blocked
    let pB = state.players.p1;
    pB = { ...pB, ...recordMagicTypeUsage(pB, 'Normal', handPlane1) };
    expect(canUseMagicTypeThisTurn(pB, 'Normal', otherNormal)).toBe(true);
    expect(canUseMagicTypeThisTurn(pB, 'Normal', handPlane2)).toBe(true);
    pB = { ...pB, ...recordMagicTypeUsage(pB, 'Normal', otherNormal) };
    expect(canUseMagicTypeThisTurn(pB, 'Normal', handPlane2)).toBe(false);

    // Order C: Blanked Tony loses extra quota
    const blankedState = recomputeContinuousAuras({
      ...state,
      players: {
        ...state.players,
        p1: {
          ...state.players.p1,
          avatarZone: [{ ...tony, abilitiesBlankedUntilTurnNumber: state.turnNumber }]
        }
      }
    });
    expect(blankedState.players.p1.magicRuleOverrides?.extraNormalMagicCardQuota).toBeUndefined();
  });

  it('CC03-044 กรุงเทพ - ดวงจันทร์: checks board preconditions, destroys own Plane (reverts to Magic), puts opp Avatar on top of Deck, opens redacted modal to summon Super Air Avatar without triggering จุติ', () => {
    const bkkMoonCard = getCard('CC03-044', 'SR');
    const planeCard = getCard('CC03-054');
    const tonyCard = getCard('CC03-020', 'SR');

    const bkkMoon = makeInstance(bkkMoonCard, 'bkk-1', 'p1');
    const plane = makeInstance(planeCard, 'plane-field', 'p1');
    const tonyHand = makeInstance(tonyCard, 'tony-hand', 'p1');
    const darkPlane = makeInstance(planeCard, 'plane-dark', 'p1');
    const oppAvatar = makeInstance(makeDummyAvatar('OPP-1', 'บอสฝั่งตรงข้าม', 4, 2, 7), 'opp-av-1', 'p2');
    const oppDeckCard = makeInstance(makeDummyAvatar('OPP-D', 'การ์ดในเด็ค'), 'opp-d-1', 'p2', { isFaceUp: false });

    // Negative precondition: without Plane on own Avatar Zone, CC03-044 is NOT eligible in Reaction Window
    const noPlaneState = makeState(
      { hand: [bkkMoon, tonyHand] },
      { avatarZone: [oppAvatar], deck: [oppDeckCard] },
      { currentTurnPlayerIndex: 1, currentPhase: 'BATTLE' }
    );
    const noPlaneWindow = openReactionWindow(
      noPlaneState,
      { type: 'ATTACK_DECLARED', actorId: 'p2', sourceInstanceId: 'opp-av-1', sourceCardName: oppAvatar.card.name }
    );
    expect(noPlaneWindow.reactionWindow).toBeUndefined();

    // Positive: Cast Plane first so it's transformed on Avatar Zone, then respond with CC03-044 in Reaction Window
    let state = makeState(
      { hand: [bkkMoon, tonyHand], magicZone: [plane], darkDimension: [darkPlane] },
      { avatarZone: [oppAvatar], deck: [oppDeckCard] }
    );
    state = finalizeResolvedMagic(executeCardAbility(state, 'p1', plane, 'MAGIC_CAST').state, 'p1', plane);
    state = { ...state, currentTurnPlayerIndex: 1, currentPhase: 'BATTLE' };
    const initialCount = countAllCards(state);

    state = openReactionWindow(
      state,
      { type: 'ATTACK_DECLARED', actorId: 'p2', sourceInstanceId: 'opp-av-1', sourceCardName: oppAvatar.card.name }
    );
    expect(state.reactionWindow?.priorityPlayerId).toBe('p1');
    expect(getReactionEligibility(state, 'p1', bkkMoonCard).eligible).toBe(true);

    // Queue CC03-044 targeting opponent Avatar
    const queued = queueReactionCard(state, 'p1', 'bkk-1', 'opp-av-1');
    expect(queued.ok).toBe(true);
    state = queued.state;

    // Both players pass to resolve chain
    let guard = 0;
    while (state.reactionWindow && guard < 6) {
      const passed = passReactionPriority(state, state.reactionWindow.priorityPlayerId);
      expect(passed.ok).toBe(true);
      state = passed.state;
      guard += 1;
    }

    expect(validateGameState(state)).toBeNull();
    expect(countAllCards(state)).toBe(initialCount);

    // 1) Own Plane was destroyed and reverted to Magic in p1 Hell
    expect(state.players.p1.avatarZone).toHaveLength(0);
    const hellPlane = state.players.p1.hell.find(c => c.instanceId === 'plane-field');
    expect(hellPlane?.card.type).toBe('Magic');
    expect(hellPlane?.card.subtype).toBe('Normal');

    // 2) Opponent Avatar was placed on TOP of opponent's Deck (face-down)
    expect(state.players.p2.avatarZone).toHaveLength(0);
    expect(state.players.p2.deck[0].instanceId).toBe('opp-av-1');
    expect(state.players.p2.deck[0].isFaceUp).toBe(false);

    // 3) CC03-044 itself went cleanly to Hell
    expect(state.players.p1.hell.some(c => c.instanceId === 'bkk-1')).toBe(true);

    // 4) Optional hand summon modal opened & properly redacted for opponent
    expect(state.pendingModalChoice?.kind).toBe('CC03_044_HAND_SUMMON');
    const redactedForOpp = redactLifeCardsForViewer(state, 'p2');
    expect(redactedForOpp.pendingModalChoice?.optionCardIds).toBeUndefined();
    expect(redactedForOpp.pendingModalChoice?.options[0].label).not.toContain('โทนี่');

    // 5) Choose Option 1 (summon Tony from hand) -> enters Avatar Zone WITHOUT triggering จุติ (darkPlane stays in darkDimension)
    const summoned = resolveModalChoice(state, 'p1', 1, state.pendingModalChoice!.expectedRevision, 'cmd-summon-tony');
    expect(summoned.ok).toBe(true);
    state = summoned.state;
    expect(validateGameState(state)).toBeNull();
    expect(countAllCards(state)).toBe(initialCount);
    expect(state.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['tony-hand']);
    expect(state.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['plane-dark']);
    // Tony's continuous extra Normal Magic quota activates immediately!
    expect(state.players.p1.magicRuleOverrides?.extraNormalMagicCardQuota?.['เครื่องบิน Super Air']).toBe(1);
  });

  it('CC03-051 เลือกมันสำหรับพวก จน !!! (PR): opens KD01_015 modal choice and resolves Option 1 (Hell), Option 2 (Deck + shuffle), and Critical (both 1 & 2)', () => {
    const choiceCard = getCard('CC03-051', 'PR');
    const magic = makeInstance(choiceCard, 'cc03-051-1', 'p1');
    const hellAvatar = makeInstance(getCard('CC03-019', 'SR'), 'hell-av', 'p1');
    const deckAvatar = makeInstance(getCard('CC03-020', 'SR'), 'deck-av', 'p1', { isFaceUp: false });

    // Non-critical: opens modal choice
    let state = makeState({
      magicZone: [magic],
      hell: [hellAvatar],
      deck: [deckAvatar]
    });
    const initialCount = countAllCards(state);
    const cast = executeCardAbility(state, 'p1', magic, 'MAGIC_CAST');
    state = cast.state;
    expect(state.pendingModalChoice?.kind).toBe('KD01_015');

    // Option 1: recover from Hell
    const opt1 = resolveModalChoice(state, 'p1', 1, state.pendingModalChoice!.expectedRevision, 'opt1');
    expect(opt1.ok).toBe(true);
    expect(opt1.state.players.p1.hand.map(c => c.instanceId)).toEqual(['hell-av']);
    expect(countAllCards(opt1.state)).toBe(initialCount);

    // Option 2: search from Deck
    const opt2 = resolveModalChoice(state, 'p1', 2, state.pendingModalChoice!.expectedRevision, 'opt2');
    expect(opt2.ok).toBe(true);
    expect(opt2.state.players.p1.hand.map(c => c.instanceId)).toEqual(['deck-av']);
    expect(countAllCards(opt2.state)).toBe(initialCount);

    // Critical (4+ face-up LIFE and more than opponent): automatically executes BOTH 1 and 2
    const critState = makeState(
      {
        magicZone: [magic],
        hell: [hellAvatar],
        deck: [deckAvatar],
        isCritical: true,
        lifeDeck: Array.from({ length: 5 }, (_, i) =>
          makeInstance(makeDummyLife(`L1-${i}`), `l1-${i}`, 'p1', { isFaceUp: i < 4 })
        )
      },
      {
        lifeDeck: Array.from({ length: 5 }, (_, i) =>
          makeInstance(makeDummyLife(`L2-${i}`), `l2-${i}`, 'p2', { isFaceUp: i < 2 })
        )
      }
    );
    const critRes = executeCardAbility(critState, 'p1', magic, 'MAGIC_CAST');
    expect(critRes.state.pendingModalChoice).toBeUndefined();
    expect(critRes.state.players.p1.hand.map(c => c.instanceId).sort()).toEqual(['deck-av', 'hell-av']);
  });

  it('CC03-058 อย่าให้มีครั้งที่ 2 (SR): bypasses used React quota once per turn and cancels opponent React Magic', () => {
    const noSecondCard = getCard('CC03-058', 'SR');
    const bkkMoonCard = getCard('CC03-044', 'SR');
    const noSecond = makeInstance(noSecondCard, 'cc03-058-1', 'p2');
    const oppReact = makeInstance(bkkMoonCard, 'opp-react', 'p1');

    let state = makeState(
      { hand: [], magicZone: [oppReact] },
      { hand: [noSecond], usedMagicTypesThisTurn: new Set<MagicSubtype>(['React']) },
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    state = openReactionWindow(
      state,
      { type: 'MAGIC_PLAYED', actorId: 'p1', sourceInstanceId: 'opp-react', sourceCardName: oppReact.card.name },
      { type: 'RESOLVE_MAGIC', actorId: 'p1', sourceCard: oppReact }
    );
    expect(state.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(getReactionEligibility(state, 'p2', noSecondCard).eligible).toBe(true);

    const queued = queueReactionCard(state, 'p2', 'cc03-058-1');
    expect(queued.ok).toBe(true);
    state = queued.state;
    let guard = 0;
    while (state.reactionWindow && guard < 6) {
      const passed = passReactionPriority(state, state.reactionWindow.priorityPlayerId);
      expect(passed.ok).toBe(true);
      state = passed.state;
      guard += 1;
    }
    expect(validateGameState(state)).toBeNull();
    expect(state.players.p1.hell.some(c => c.instanceId === 'opp-react')).toBe(true);
    expect(state.players.p2.hell.some(c => c.instanceId === 'cc03-058-1')).toBe(true);
    expect(state.gameEvents?.some(e => e.event.type === 'ACTION_CANCELLED' && e.event.targetInstanceId === 'opp-react')).toBe(true);
  });

  it('payGemAndPlayFromHand triggers CC03-019 Mammoth จุติ via paidCost=true and preserves zone invariants', () => {
    const mammothCard = getCard('CC03-019', 'SR');
    const planeCard = getCard('CC03-054');
    const gemCard = makeInstance(makeDummyAvatar('GEM-1', 'จ่ายคอสต์', 1, 4, 2), 'gem-1', 'p1');
    const mammoth = makeInstance(mammothCard, 'mammoth-hand', 'p1');
    const hellPlane = makeInstance(planeCard, 'plane-hell', 'p1');
    const deckPlane = makeInstance(planeCard, 'plane-deck', 'p1', { isFaceUp: false });

    const state = makeState({
      hand: [mammoth, gemCard],
      hell: [hellPlane],
      deck: [deckPlane]
    });
    const initialCount = countAllCards(state);

    const paid = payGemAndPlayFromHand(state, 'p1', 'mammoth-hand', ['gem-1']);
    expect(paid.ok).toBe(true);
    let next = paid.state;
    let guard = 0;
    while (next.reactionWindow && guard < 6) {
      const passed = passReactionPriority(next, next.reactionWindow.priorityPlayerId);
      expect(passed.ok).toBe(true);
      next = passed.state;
      guard += 1;
    }
    expect(validateGameState(next)).toBeNull();
    expect(countAllCards(next)).toBe(initialCount);
    expect(next.players.p1.avatarZone.map(c => c.instanceId)).toEqual(['mammoth-hand']);
    expect(next.players.p1.darkDimension.map(c => c.instanceId)).toEqual(['plane-hell']);
    expect(next.players.p1.hand.map(c => c.instanceId)).toEqual(['plane-deck']);
  });
});
