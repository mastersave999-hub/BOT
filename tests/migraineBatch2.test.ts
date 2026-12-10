import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import { activateRegisteredCardTextAbility, parseCardText } from '../src/engine/cardTextAdapter';
import { declareAttack, resolveDeclaredBattle } from '../src/engine/combatKeywords';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeckChoice } from '../src/engine/deckOperations';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import { isDeckChoiceCommandCurrent, isModalChoiceCommandCurrent, redactLifeCardsForViewer } from '../src/engine/multiplayer';
import { passReactionPriority } from '../src/engine/reactionEngine';
import { transitionGamePhase } from '../src/engine/turnEngine';
import { runAiTurnStep } from '../src/engine/ai/aiDriver';
import { EffectCache, InMemoryLruEffectCacheStore } from '../src/engine/ai/effectCache';
import { resolveCardUiExecutionStatus } from '../src/engine/ai/verifiedStaticAsts';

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
  ownerId = 'p1',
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

function makePlayer(id: string, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id === 'p1' ? 'Player 1' : 'Player 2',
    hand: [],
    deck: [],
    lifeDeck: Array.from({ length: 5 }, (_, idx) =>
      makeInstance('KD04-021', `${id}-life-${idx + 1}`, id, { isFaceUp: false })
    ),
    hell: [],
    darkDimension: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    usedMagicTypesThisTurn: new Set(),
    isCritical: false,
    ...overrides
  };
}

function makeState(
  p1: Partial<PlayerState> = {},
  p2: Partial<PlayerState> = {},
  overrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'test-migraine-batch2',
    mode: 'DUEL',
    turnNumber: 2,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: {
      p1: makePlayer('p1', p1),
      p2: makePlayer('p2', p2)
    },
    eventLog: [],
    stateRevision: 1,
    processedCommandIds: [],
    triggerUsage: [],
    ...overrides
  };
}

function countAllCardsInState(state: GameState): number {
  const countInstanceTree = (cards: CardInstance[]): number =>
    cards.reduce((sum, c) => sum + 1 + countInstanceTree(c.attachedInstances), 0);
  let total = state.landMagicZone ? 1 : 0;
  for (const p of Object.values(state.players)) {
    total +=
      countInstanceTree(p.hand) +
      countInstanceTree(p.deck) +
      countInstanceTree(p.hell) +
      countInstanceTree(p.darkDimension) +
      countInstanceTree(p.avatarZone) +
      countInstanceTree(p.constructZone) +
      countInstanceTree(p.magicZone) +
      countInstanceTree(p.lifeDeck);
  }
  return total;
}

describe('Migraine Batch 2 — Audit & Reprints (Tier 1, 0ms)', () => {
  it('certifies KD04-017 (+CC01-049), KD04-004 (+BT06-009, PRMO-074), and CC03-004 as ENGINE_VERIFIED', () => {
    const emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(16));
    for (const id of ['KD04-017', 'CC01-049', 'KD04-004', 'BT06-009', 'PRMO-074', 'CC03-004']) {
      const card = getRealCard(id);
      expect(classifyCard(card).status, id).toBe('VERIFIED_WORKING');
      expect(parseCardText(card).status, id).toBe('PARSED_READY');
      expect(resolveCardUiExecutionStatus(card, emptyCache).tier, id).toBe('ENGINE_VERIFIED');
    }
  });
});

describe('Migraine Batch 2 — KD04-017 & CC01-049 (Micro Plaza สะพานพลาสติก)', () => {
  it('discards 1 card from hand, searches 1 Modification Magic from Deck to hand, shuffles Deck, enforces OPT, and keeps Zero-Leak', () => {
    for (const printId of ['KD04-017', 'CC01-049']) {
      const land = makeInstance(printId, 'land-1', 'p1');
      const discardCard = makeInstance('B2SA-008', 'hand-discard', 'p1');
      const mod1 = makeInstance('KD04-013', 'deck-mod-1', 'p1');
      const mod2 = makeInstance('KD04-014', 'deck-mod-2', 'p1');
      const nonMod = makeInstance('KD04-003', 'deck-avatar-1', 'p1');
      const filler = makeInstance('B2SA-008', 'deck-normal-1', 'p1');
      const initial = makeState(
        { hand: [discardCard], deck: [nonMod, mod1, filler, mod2] },
        {},
        { landMagicZone: land }
      );
      const totalBefore = countAllCardsInState(initial);

      const abilities = deriveLegalActivatedAbilities(initial, 'p1', land, 'landMagicZone');
      expect(abilities).toHaveLength(1);
      expect(abilities[0].canActivate).toBe(true);
      expect(abilities[0].costSpec?.kind).toBe('discard_from_hand');
      expect(abilities[0].costSpec?.minCount).toBe(1);

      const activated = activateRegisteredCardTextAbility(initial, 'land-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['hand-discard']
      });
      expect(activated.ok).toBe(true);
      expect(activated.state.players.p1.hell.map(c => c.instanceId)).toEqual(['hand-discard']);
      expect(activated.state.pendingDeckChoice).toBeDefined();
      expect(activated.state.pendingDeckChoice?.kind).toBe('SEARCH');
      expect(activated.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['deck-mod-1', 'deck-mod-2']);
      expect(activated.state.pendingDeckChoice?.minSelect).toBe(0);
      expect(activated.state.pendingDeckChoice?.maxSelect).toBe(1);
      expect(activated.state.pendingDeckChoice?.unselectedDeckPosition).toBe('shuffle');

      // Zero-Leak check: opponent cannot see deck candidate IDs
      const redactedForOpp = redactLifeCardsForViewer(activated.state, 'p2');
      expect(redactedForOpp.pendingDeckChoice?.candidateInstanceIds).toEqual([]);
      expect(isDeckChoiceCommandCurrent(activated.state, {
        type: 'RESOLVE_DECK_CHOICE',
        playerId: 'p1',
        selectedInstanceIds: ['deck-mod-2'],
        expectedRevision: activated.state.pendingDeckChoice!.expectedRevision,
        commandId: `cmd-deck-p1-${printId}`
      }, 'p1')).toBe(true);
      expect(isDeckChoiceCommandCurrent(activated.state, {
        type: 'RESOLVE_DECK_CHOICE',
        playerId: 'p2',
        selectedInstanceIds: ['deck-mod-2'],
        expectedRevision: activated.state.pendingDeckChoice!.expectedRevision,
        commandId: `cmd-deck-p2-${printId}`
      }, 'p2')).toBe(false);

      // Illegal non-Modification card selection is rejected
      const badPick = resolveDeckChoice(activated.state, 'p1', ['deck-avatar-1'], activated.state.pendingDeckChoice!.expectedRevision);
      expect(badPick.ok).toBe(false);

      // Legal pick moves Modification Magic to hand & shuffles Deck
      const resolved = resolveDeckChoice(activated.state, 'p1', ['deck-mod-2'], activated.state.pendingDeckChoice!.expectedRevision);
      expect(resolved.ok).toBe(true);
      expect(resolved.state.pendingDeckChoice).toBeUndefined();
      expect(resolved.state.players.p1.hand.map(c => c.instanceId)).toEqual(['deck-mod-2']);
      expect(resolved.state.players.p1.deck).toHaveLength(3);
      expect(resolved.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
      expect(countAllCardsInState(resolved.state)).toBe(totalBefore);

      // OPT blocks second activation on same turn, even if P1 has another card in hand
      const withExtraHand = {
        ...resolved.state,
        players: {
          ...resolved.state.players,
          p1: { ...resolved.state.players.p1, hand: [...resolved.state.players.p1.hand, makeInstance('B2SA-008', 'hand-extra', 'p1')] }
        }
      };
      const secondTry = activateRegisteredCardTextAbility(withExtraHand, 'land-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['hand-extra']
      });
      expect(secondTry.ok).toBe(false);

      // Shared Land Magic: P2 can still use it on P2's own Main Phase
      const p2Turn: GameState = {
        ...resolved.state,
        turnNumber: 3,
        currentTurnPlayerIndex: 1,
        currentPhase: 'MAIN',
        players: {
          ...resolved.state.players,
          p2: {
            ...resolved.state.players.p2,
            hand: [makeInstance('B2SA-008', 'p2-hand-1', 'p2')],
            deck: [makeInstance('KD04-013', 'p2-deck-mod', 'p2')]
          }
        }
      };
      const p2Act = activateRegisteredCardTextAbility(p2Turn, 'land-1', 0, {
        actorId: 'p2',
        costInstanceIds: ['p2-hand-1']
      });
      expect(p2Act.ok).toBe(true);
      expect(p2Act.state.pendingDeckChoice?.authorizedViewerId).toBe('p2');
    }
  });

  it('supports fail-to-find (select 0), 0 Mods in Deck, empty Deck, and blocks non-Main-Phase / empty hand without softlocking', () => {
    const land = makeInstance('KD04-017', 'land-1', 'p1');
    // Fail-to-find (select [])
    const s1 = makeState(
      { hand: [makeInstance('B2SA-008', 'h1', 'p1')], deck: [makeInstance('KD04-013', 'm1', 'p1'), makeInstance('KD04-003', 'a1', 'p1')] },
      {},
      { landMagicZone: land }
    );
    const act1 = activateRegisteredCardTextAbility(s1, 'land-1', 0, { actorId: 'p1', costInstanceIds: ['h1'] });
    expect(act1.ok).toBe(true);
    const failFind = resolveDeckChoice(act1.state, 'p1', [], act1.state.pendingDeckChoice!.expectedRevision);
    expect(failFind.ok).toBe(true);
    expect(failFind.state.pendingDeckChoice).toBeUndefined();
    expect(failFind.state.players.p1.hand).toHaveLength(0);
    expect(failFind.state.players.p1.deck).toHaveLength(2);

    // 0 Modification Magic cards in Deck (non-empty) -> safe shuffle, no pendingDeckChoice
    const sNoMods = makeState(
      { hand: [makeInstance('B2SA-008', 'h2', 'p1')], deck: [makeInstance('KD04-003', 'a2', 'p1'), makeInstance('KD04-005', 'a3', 'p1')] },
      {},
      { landMagicZone: land }
    );
    const actNoMods = activateRegisteredCardTextAbility(sNoMods, 'land-1', 0, { actorId: 'p1', costInstanceIds: ['h2'] });
    expect(actNoMods.ok).toBe(true);
    expect(actNoMods.state.pendingDeckChoice).toBeUndefined();
    expect(actNoMods.state.players.p1.hell.map(c => c.instanceId)).toEqual(['h2']);
    expect(actNoMods.state.players.p1.deck).toHaveLength(2);

    // Empty Deck -> safe no-softlock
    const sEmptyDeck = makeState(
      { hand: [makeInstance('B2SA-008', 'h3', 'p1')], deck: [] },
      {},
      { landMagicZone: land }
    );
    const actEmpty = activateRegisteredCardTextAbility(sEmptyDeck, 'land-1', 0, { actorId: 'p1', costInstanceIds: ['h3'] });
    expect(actEmpty.ok).toBe(true);
    expect(actEmpty.state.pendingDeckChoice).toBeUndefined();

    // Blocked in BATTLE phase and with empty hand
    const battleState = makeState({ hand: [makeInstance('B2SA-008', 'h4', 'p1')] }, {}, { currentPhase: 'BATTLE', landMagicZone: land });
    expect(deriveLegalActivatedAbilities(battleState, 'p1', land, 'landMagicZone')[0].canActivate).toBe(false);
    expect(activateRegisteredCardTextAbility(battleState, 'land-1', 0, { actorId: 'p1', costInstanceIds: ['h4'] }).ok).toBe(false);

    const noHandState = makeState({ hand: [] }, {}, { landMagicZone: land });
    expect(deriveLegalActivatedAbilities(noHandState, 'p1', land, 'landMagicZone')[0].canActivate).toBe(false);
  });

  it('AI bot activates KD04-017 when holding spare cards and resolves search without stalling', () => {
    const land = makeInstance('KD04-017', 'land-1', 'p2');
    const state = makeState(
      {},
      {
        hand: [makeInstance('KD04-001', 'ai-h1', 'p2'), makeInstance('KD04-001', 'ai-h2', 'p2')],
        deck: [
          makeInstance('KD04-013', 'ai-mod', 'p2'),
          makeInstance('KD04-003', 'ai-av1', 'p2'),
          makeInstance('KD04-005', 'ai-av2', 'p2'),
          makeInstance('KD04-005', 'ai-av3', 'p2'),
          makeInstance('KD04-005', 'ai-av4', 'p2')
        ]
      },
      { currentTurnPlayerIndex: 1, currentPhase: 'MAIN', landMagicZone: land }
    );
    const step1 = runAiTurnStep(state, 'p2');
    expect(step1.kind).toBe('APPLIED');
    expect(step1.state.pendingDeckChoice?.kind).toBe('SEARCH');
    const step2 = runAiTurnStep(step1.state, 'p2');
    expect(step2.kind).toBe('APPLIED');
    expect(step2.state.pendingDeckChoice).toBeUndefined();
    expect(step2.state.players.p2.hand.some(c => c.instanceId === 'ai-mod')).toBe(true);
  });
});

describe('Migraine Batch 2 — KD04-004 (+ BT06-009 / PRMO-074) Evolution & Mod Transfer', () => {
  it('evolves KD04-004 into KD04-003 with จุติ, transfers Batch 1 mods preserving instanceIds/OPT without duplicate equip trigger, and works at 4/4 Avatars', () => {
    const ebolaSword = makeInstance('KD04-013', 'mod-ebola', 'p1'); // +3 on หุ่นนักรบผู้กล้า
    const bipolarShield = makeInstance('KD04-014', 'mod-bipolar', 'p1'); // +1 + OPT exit shield
    const cancerBlaster = makeInstance('CC03-049', 'mod-cancer', 'p1'); // +2 + on-equip Magic destroy (must NOT re-fire!)
    const proto = makeInstance('KD04-004', 'proto-1', 'p1', {
      attachedInstances: [ebolaSword, bipolarShield, cancerBlaster]
    });
    const fillerAvatars = [
      makeInstance('KD04-005', 'ally-1', 'p1'),
      makeInstance('KD04-005', 'ally-2', 'p1'),
      makeInstance('KD04-005', 'ally-3', 'p1')
    ];
    const migraineInDeck = makeInstance('KD04-003', 'deck-migraine', 'p1');
    const deckCards = [
      makeInstance('KD04-013', 'deck-weapon-1', 'p1'),
      makeInstance('B2SA-008', 'deck-f1', 'p1'),
      makeInstance('B2SA-008', 'deck-f2', 'p1'),
      migraineInDeck,
      makeInstance('B2SA-008', 'deck-f3', 'p1'),
      makeInstance('B2SA-008', 'deck-f4', 'p1')
    ];
    const oppAvatar = makeInstance('KD04-005', 'opp-av', 'p2'); // POWER 2
    const oppMagic = makeInstance('B2SA-008', 'opp-magic', 'p2'); // must NOT be targeted by duplicate CC03-049 trigger!

    const existingBipolarOptKey = '2:p1:mod-bipolar:kd04_014_bipolar_shield';
    const baseState = recomputeContinuousEffects(makeState(
      { avatarZone: [proto, ...fillerAvatars], deck: deckCards },
      { avatarZone: [oppAvatar], magicZone: [oppMagic] },
      { currentPhase: 'BATTLE', triggerUsage: [existingBipolarOptKey] }
    ));
    const totalBefore = countAllCardsInState(baseState);

    const declared = declareAttack(baseState, 'proto-1', { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-av' });
    expect(declared).not.toBeNull();
    const resolved = resolveDeclaredBattle(declared!);
    expect(resolved.ok).toBe(true);
    expect(resolved.state.reactionWindow).toBeUndefined();
    expect(resolved.state.pendingModalChoice?.kind).toBe('KD04_004_EVOLVE_MIGRAINE');

    // Zero-Leak: opponent cannot inspect optionCardIds (deck target ID)
    const oppView = redactLifeCardsForViewer(resolved.state, 'p2');
    expect(oppView.pendingModalChoice?.optionCardIds).toBeUndefined();
    expect(isModalChoiceCommandCurrent(resolved.state, {
      type: 'RESOLVE_MODAL_CHOICE',
      playerId: 'p1',
      selectedOptionIndex: 1,
      expectedRevision: resolved.state.pendingModalChoice!.expectedRevision,
      commandId: 'cmd-modal-p1'
    }, 'p1')).toBe(true);
    expect(isModalChoiceCommandCurrent(resolved.state, {
      type: 'RESOLVE_MODAL_CHOICE',
      playerId: 'p2',
      selectedOptionIndex: 1,
      expectedRevision: resolved.state.pendingModalChoice!.expectedRevision,
      commandId: 'cmd-modal-p2'
    }, 'p2')).toBe(false);

    // Choose Option 1: Evolve!
    const evolved = resolveModalChoice(resolved.state, 'p1', 1, resolved.state.pendingModalChoice!.expectedRevision);
    expect(evolved.ok).toBe(true);
    expect(evolved.state.pendingModalChoice).toBeUndefined();
    // KD04-004 moved cleanly to Hell without taking its mods with it
    expect(evolved.state.players.p1.hell.map(c => c.instanceId)).toEqual(['proto-1']);
    expect(evolved.state.players.p1.hell[0].attachedInstances).toEqual([]);
    // KD04-003 summoned onto Avatar Zone (still 4/4 Avatars)
    expect(evolved.state.players.p1.avatarZone).toHaveLength(4);
    const summonedMigraine = evolved.state.players.p1.avatarZone.find(av => av.instanceId === 'deck-migraine');
    expect(summonedMigraine).toBeDefined();
    // All 3 Batch 1 mods transferred preserving exact instanceIds
    expect(summonedMigraine!.attachedInstances.map(att => att.instanceId)).toEqual([
      'mod-ebola',
      'mod-bipolar',
      'mod-cancer'
    ]);
    // Net POWER recalculated: KD04-003 base 4 + Ebola (+3 on หุ่นนักรบผู้กล้า) + Bipolar (+0) + Cancer (+0) = 7
    expect(calculateNetPower(summonedMigraine!)).toBe(7);
    // Existing OPT key preserved on state.triggerUsage
    expect(evolved.state.triggerUsage).toContain(existingBipolarOptKey);
    // Opponent's Magic Zone card was NOT destroyed (no duplicate CC03-049 on-equip trigger!)
    expect(evolved.state.players.p2.magicZone.map(c => c.instanceId)).toEqual(['opp-magic']);
    // Deck was shuffled AND KD04-003 Juti (Scout 5) opened pendingDeckChoice!
    expect(evolved.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED')).toBe(true);
    expect(evolved.state.pendingDeckChoice?.kind).toBe('SCOUT');
    expect(evolved.state.pendingDeckChoice?.candidateInstanceIds).toHaveLength(5);
    expect(countAllCardsInState(evolved.state)).toBe(totalBefore);
  });

  it('supports Skip option, blocks mutual destruction, distinguishes KD04-004 defending kill vs BT06-009 attack-only, and AI evolves without stalling', () => {
    // 1) Skip option keeps KD04-004 on board
    const proto = makeInstance('KD04-004', 'proto-1', 'p1', {
      attachedInstances: [makeInstance('KD04-013', 'sword-1', 'p1')]
    });
    const skipBase = recomputeContinuousEffects(makeState(
      { avatarZone: [proto], deck: [makeInstance('KD04-003', 'm-1', 'p1')] },
      { avatarZone: [makeInstance('KD04-005', 'opp-1', 'p2')] },
      { currentPhase: 'BATTLE' }
    ));
    const skipDeclared = declareAttack(skipBase, 'proto-1', { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-1' });
    expect(skipDeclared).not.toBeNull();
    const skipBattle = resolveDeclaredBattle(skipDeclared!);
    expect(skipBattle.state.pendingModalChoice?.kind).toBe('KD04_004_EVOLVE_MIGRAINE');
    const skipped = resolveModalChoice(skipBattle.state, 'p1', 2, skipBattle.state.pendingModalChoice!.expectedRevision);
    expect(skipped.ok).toBe(true);
    expect(skipped.state.players.p1.avatarZone.map(av => av.instanceId)).toEqual(['proto-1']);
    expect(skipped.state.players.p1.avatarZone[0].attachedInstances.map(a => a.instanceId)).toEqual(['sword-1']);

    // 2) Mutual destruction (equal POWER 3 vs 3) -> does NOT trigger
    const mutualBase = recomputeContinuousEffects(makeState(
      { avatarZone: [makeInstance('KD04-004', 'proto-m', 'p1')], deck: [makeInstance('KD04-003', 'm-2', 'p1')] },
      { avatarZone: [makeInstance('KD04-004', 'opp-m', 'p2')] },
      { currentPhase: 'BATTLE' }
    ));
    const mutualDeclared = declareAttack(mutualBase, 'proto-m', { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-m' });
    expect(mutualDeclared).not.toBeNull();
    const mutualRes = resolveDeclaredBattle(mutualDeclared!);
    expect(mutualRes.state.pendingModalChoice).toBeUndefined();

    // 3) Defending battle kill: KD04-004 triggers, while BT06-009 ("โจมตีและทำลาย") does NOT trigger when defending
    const kdDefend = recomputeContinuousEffects(makeState(
      { avatarZone: [makeInstance('KD04-005', 'weak-atk', 'p1')] }, // POWER 2
      { avatarZone: [makeInstance('KD04-004', 'kd-def', 'p2')], deck: [makeInstance('KD04-003', 'p2-m', 'p2')] }, // POWER 3
      { currentPhase: 'BATTLE' }
    ));
    const kdDefDeclared = declareAttack(kdDefend, 'weak-atk', { type: 'AVATAR', playerId: 'p2', instanceId: 'kd-def' });
    expect(kdDefDeclared).not.toBeNull();
    const kdDefRes = resolveDeclaredBattle(kdDefDeclared!);
    expect(kdDefRes.state.pendingModalChoice?.kind).toBe('KD04_004_EVOLVE_MIGRAINE');

    const btDefend = recomputeContinuousEffects(makeState(
      { avatarZone: [makeInstance('KD04-005', 'weak-atk2', 'p1')] }, // POWER 2
      { avatarZone: [makeInstance('BT06-009', 'bt-def', 'p2')], deck: [makeInstance('KD04-003', 'p2-m2', 'p2')] }, // POWER 3
      { currentPhase: 'BATTLE' }
    ));
    const btDefDeclared = declareAttack(btDefend, 'weak-atk2', { type: 'AVATAR', playerId: 'p2', instanceId: 'bt-def' });
    expect(btDefDeclared).not.toBeNull();
    const btDefRes = resolveDeclaredBattle(btDefDeclared!);
    expect(btDefRes.state.pendingModalChoice).toBeUndefined();

    // 4) AI resolves KD04_004_EVOLVE_MIGRAINE cleanly (picks Option 1)
    const aiStep = runAiTurnStep(kdDefRes.state, 'p2');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.pendingModalChoice).toBeUndefined();
    expect(aiStep.state.players.p2.avatarZone.some(av => av.instanceId === 'p2-m')).toBe(true);
  });
});

describe('Migraine Batch 2 — CC03-004 (หุ่นนักรบผู้กล้า : โพสโดรมไมเกรน)', () => {
  it('pauses Smart Auto-Pass on opponent turn when another "ไมเกรน" is sent to Hell, summons from hand, and attaches 0 / 1 / 2+ Hero Weapon mods from Hell', () => {
    // Case A: 1 Hero Weapon mod in Hell -> auto-attaches on hand summon (via effect send_to_hell)
    const p2Migraine = makeInstance('KD04-003', 'p2-mig', 'p2');
    const postdrome = makeInstance('CC03-004', 'p2-post', 'p2');
    const swordInHell = makeInstance('KD04-013', 'p2-hell-sword', 'p2');
    const sEffect = makeState(
      {},
      { avatarZone: [p2Migraine], hand: [postdrome], hell: [swordInHell] },
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    const sent = resolveEffectPlan(sEffect, {
      actorId: 'p1',
      effects: [{ kind: 'send_to_hell', targetId: 'p2-mig' }]
    });
    expect(sent.ok).toBe(true);
    // Smart Auto-Pass paused specifically for p2 because p2 holds legal CC03-004!
    expect(sent.state.reactionWindow).toBeDefined();
    expect(sent.state.reactionWindow?.priorityPlayerId).toBe('p2');

    const handAbilities = deriveLegalActivatedAbilities(sent.state, 'p2', postdrome, 'hand');
    expect(handAbilities[0].canActivate).toBe(true);

    const summoned = activateRegisteredCardTextAbility(sent.state, 'p2-post', 0, { actorId: 'p2' });
    expect(summoned.ok).toBe(true);
    expect(summoned.state.pendingHellChoice).toBeUndefined();
    const livePost = summoned.state.players.p2.avatarZone.find(av => av.instanceId === 'p2-post');
    expect(livePost).toBeDefined();
    expect(livePost!.attachedInstances.map(att => att.instanceId)).toEqual(['p2-hell-sword']);
    // Base POWER 3 + Ebola Sword (+3 on หุ่นนักรบผู้กล้า) = 6!
    expect(calculateNetPower(livePost!)).toBe(6);

    // Case B: 2+ Hero Weapon mods in Hell -> opens pendingHellChoice (attach_to_avatar)
    const shieldInHell = makeInstance('KD04-014', 'p2-hell-shield', 'p2');
    const sTwoMods = makeState(
      {},
      {
        avatarZone: [makeInstance('KD04-004', 'p2-proto', 'p2')],
        hand: [makeInstance('CC03-004', 'p2-post-2', 'p2')],
        hell: [makeInstance('KD04-013', 'p2-sword-2', 'p2'), shieldInHell]
      },
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    const destroyed2 = resolveEffectPlan(sTwoMods, {
      actorId: 'p1',
      effects: [{ kind: 'destroy_avatar', targetId: 'p2-proto' }]
    });
    expect(destroyed2.state.reactionWindow?.priorityPlayerId).toBe('p2');
    const sum2 = activateRegisteredCardTextAbility(destroyed2.state, 'p2-post-2', 0, { actorId: 'p2' });
    expect(sum2.ok).toBe(true);
    expect(sum2.state.pendingHellChoice?.destination).toBe('attach_to_avatar');
    expect(sum2.state.pendingHellChoice?.candidateInstanceIds.sort()).toEqual(['p2-hell-shield', 'p2-sword-2']);
    // Zero-Leak on pendingHellChoice
    expect(redactLifeCardsForViewer(sum2.state, 'p1').pendingHellChoice?.candidateInstanceIds).toEqual([]);

    const picked = resolveHellChoice(sum2.state, 'p2', ['p2-hell-shield'], sum2.state.pendingHellChoice!.expectedRevision);
    expect(picked.ok).toBe(true);
    const livePost2 = picked.state.players.p2.avatarZone.find(av => av.instanceId === 'p2-post-2');
    expect(livePost2?.attachedInstances.map(att => att.instanceId)).toEqual(['p2-hell-shield']);

    // Case C: 0 Hero Weapon mods in Hell -> summons cleanly with zero softlock
    const sZeroMods = makeState(
      {},
      {
        avatarZone: [makeInstance('KD04-003', 'p2-mig-3', 'p2')],
        hand: [makeInstance('CC03-004', 'p2-post-3', 'p2')],
        hell: [makeInstance('B2SA-008', 'non-mod-hell', 'p2')]
      },
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    const destroyed3 = resolveEffectPlan(sZeroMods, {
      actorId: 'p1',
      effects: [{ kind: 'destroy_avatar', targetId: 'p2-mig-3' }]
    });
    const sum3 = activateRegisteredCardTextAbility(destroyed3.state, 'p2-post-3', 0, { actorId: 'p2' });
    expect(sum3.ok).toBe(true);
    expect(sum3.state.pendingHellChoice).toBeUndefined();
    expect(sum3.state.players.p2.avatarZone.map(av => av.instanceId)).toEqual(['p2-post-3']);
  });

  it('enforces negative rules: blocked on own turn, blocked if same-named Postdrome died, blocked for non-Migraine, blocked by max-1 copy rule', () => {
    // 1) Own turn: Smart Auto-Pass does NOT open for p1 when p1's own Migraine dies on p1's turn
    const ownTurnState = makeState(
      { avatarZone: [makeInstance('KD04-003', 'p1-mig', 'p1')], hand: [makeInstance('CC03-004', 'p1-post', 'p1')] },
      {},
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    const ownDestroy = resolveEffectPlan(ownTurnState, {
      actorId: 'p1',
      effects: [{ kind: 'destroy_avatar', targetId: 'p1-mig' }]
    });
    expect(ownDestroy.state.reactionWindow).toBeUndefined();

    // 2) Same-named Postdrome died on opponent's turn -> must NOT pause or allow hand summon
    const sameNameState = makeState(
      {},
      { avatarZone: [makeInstance('CC03-004', 'p2-post-field', 'p2')], hand: [makeInstance('CC03-004', 'p2-post-hand', 'p2')] },
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    const sameDestroy = resolveEffectPlan(sameNameState, {
      actorId: 'p1',
      effects: [{ kind: 'destroy_avatar', targetId: 'p2-post-field' }]
    });
    expect(sameDestroy.state.reactionWindow).toBeUndefined();

    // 3) Non-Migraine died on opponent's turn -> must NOT pause
    const nonMigState = makeState(
      {},
      { avatarZone: [makeInstance('KD04-005', 'p2-dai', 'p2')], hand: [makeInstance('CC03-004', 'p2-post-hand', 'p2')] },
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    const nonMigDestroy = resolveEffectPlan(nonMigState, {
      actorId: 'p1',
      effects: [{ kind: 'destroy_avatar', targetId: 'p2-dai' }]
    });
    expect(nonMigDestroy.state.reactionWindow).toBeUndefined();

    // 4) Max-1 control limit: already controlling 1 Postdrome -> cannot summon second copy
    const maxOneState = makeState(
      {},
      {
        avatarZone: [makeInstance('CC03-004', 'p2-post-field', 'p2'), makeInstance('KD04-003', 'p2-mig', 'p2')],
        hand: [makeInstance('CC03-004', 'p2-post-hand', 'p2')]
      },
      { currentTurnPlayerIndex: 0, currentPhase: 'MAIN' }
    );
    const maxOneDestroy = resolveEffectPlan(maxOneState, {
      actorId: 'p1',
      effects: [{ kind: 'destroy_avatar', targetId: 'p2-mig' }]
    });
    expect(maxOneDestroy.state.reactionWindow).toBeUndefined();
  });

  it('triggers Start-of-Battle-Phase evolution ONLY when POWER >= 6 with eligible Hell "ไมเกรน", transfers mods cleanly, stays in BATTLE phase with zero ghost windows', () => {
    // Case A: POWER < 6 (base 3) -> transitions straight to BATTLE with zero modal & zero reactionWindow
    const lowPower = recomputeContinuousEffects(makeState(
      {
        avatarZone: [makeInstance('CC03-004', 'post-low', 'p1')],
        hell: [makeInstance('KD04-003', 'hell-mig', 'p1')]
      },
      {},
      { currentPhase: 'MAIN' }
    ));
    const toBattleLow = transitionGamePhase(lowPower, 'p1', 'BATTLE');
    expect(toBattleLow.currentPhase).toBe('BATTLE');
    expect(toBattleLow.pendingModalChoice).toBeUndefined();
    expect(toBattleLow.reactionWindow).toBeUndefined();

    // Case B: POWER >= 6 (base 3 + KD04-013 +3 + KD04-014 +0 = 6)
    // Eligible in Hell: KD04-003 (base POWER 4 <= 6), RM01-011 (base POWER 4 <= 6)
    // Ineligible in Hell: Migraine with base POWER 7 > 6
    const ebola = makeInstance('KD04-013', 'att-ebola', 'p1');
    const bipolar = makeInstance('KD04-014', 'att-bipolar', 'p1');
    const postHigh = makeInstance('CC03-004', 'post-high', 'p1', {
      attachedInstances: [ebola, bipolar]
    });
    const evilMigraine = makeInstance('RM01-011', 'hell-evil', 'p1'); // base POWER 4
    const stdMigraine = makeInstance('KD04-003', 'hell-std', 'p1'); // base POWER 4
    const tooBigMigraine = makeInstance('KD04-003', 'hell-too-big', 'p1', {
      card: { ...getRealCard('KD04-003'), power: 7 }
    });
    const nonMigraine = makeInstance('KD04-005', 'hell-dai', 'p1');

    const highPower = recomputeContinuousEffects(makeState(
      {
        avatarZone: [postHigh],
        hell: [stdMigraine, evilMigraine, tooBigMigraine, nonMigraine]
      },
      {},
      { currentPhase: 'MAIN' }
    ));
    expect(calculateNetPower(highPower.players.p1.avatarZone[0])).toBe(6);
    const totalBefore = countAllCardsInState(highPower);

    const toBattleHigh = transitionGamePhase(highPower, 'p1', 'BATTLE');
    expect(toBattleHigh.currentPhase).toBe('BATTLE');
    expect(toBattleHigh.reactionWindow).toBeUndefined();
    expect(toBattleHigh.pendingModalChoice?.kind).toBe('CC03_004_BATTLE_EVOLVE');
    // Options: 2 eligible targets in deterministic Hell order (hell-std, hell-evil) + 1 Skip option; base POWER 7 > 6 excluded!
    expect(toBattleHigh.pendingModalChoice?.options).toHaveLength(3);
    expect(Object.values(toBattleHigh.pendingModalChoice!.optionCardIds!)).toEqual(['hell-std', 'hell-evil']);

    // Zero-Leak check
    expect(redactLifeCardsForViewer(toBattleHigh, 'p2').pendingModalChoice?.optionCardIds).toBeUndefined();

    // Evolve into Evil Migraine (Option 2)
    const evolved = resolveModalChoice(toBattleHigh, 'p1', 2, toBattleHigh.pendingModalChoice!.expectedRevision);
    expect(evolved.ok).toBe(true);
    expect(evolved.state.currentPhase).toBe('BATTLE');
    expect(evolved.state.pendingModalChoice).toBeUndefined();
    expect(evolved.state.reactionWindow).toBeUndefined();
    expect(evolved.state.players.p1.hell.some(c => c.instanceId === 'post-high')).toBe(true);
    const liveEvil = evolved.state.players.p1.avatarZone.find(av => av.instanceId === 'hell-evil');
    expect(liveEvil).toBeDefined();
    expect(liveEvil!.attachedInstances.map(a => a.instanceId)).toEqual(['att-ebola', 'att-bipolar']);
    // RM01-011 base POWER 4 + Ebola (+3 on "หุ่นนักรบผู้กล้า") + Bipolar (+0) = 7
    expect(calculateNetPower(liveEvil!)).toBe(7);
    expect(countAllCardsInState(evolved.state)).toBe(totalBefore);
  });

  it('chains KD04-004 evolution cleanly when opponent holds CC03-004 on battle kill, and AI plays both without stalling', () => {
    const p1Proto = makeInstance('KD04-004', 'p1-proto', 'p1', {
      attachedInstances: [makeInstance('KD04-013', 'p1-sword', 'p1')]
    });
    const p2Mig = makeInstance('KD04-003', 'p2-mig', 'p2');
    const p2Post = makeInstance('CC03-004', 'p2-post', 'p2');
    const p2HellMod = makeInstance('KD04-014', 'p2-shield', 'p2');

    const base = recomputeContinuousEffects(makeState(
      { avatarZone: [p1Proto], deck: [makeInstance('KD04-003', 'p1-deck-mig', 'p1')] },
      { avatarZone: [p2Mig], hand: [p2Post], hell: [p2HellMod] },
      { currentPhase: 'BATTLE' }
    ));

    const declaredChain = declareAttack(base, 'p1-proto', { type: 'AVATAR', playerId: 'p2', instanceId: 'p2-mig' });
    expect(declaredChain).not.toBeNull();
    const battle = resolveDeclaredBattle(declaredChain!);
    expect(battle.ok).toBe(true);
    // Reaction window opens for P2 (CC03-004) WITH P1's KD04-004 trigger queued on the chain!
    expect(battle.state.reactionWindow?.priorityPlayerId).toBe('p2');
    expect(battle.state.reactionWindow?.chain?.some(e => e.entryType === 'TRIGGER_ABILITY')).toBe(true);

    // AI (P2) reacts by summoning CC03-004 from hand & auto-attaching KD04-014 from Hell!
    const aiReact = runAiTurnStep(battle.state, 'p2');
    expect(aiReact.kind).toBe('APPLIED');
    expect(aiReact.state.players.p2.avatarZone.some(av => av.instanceId === 'p2-post')).toBe(true);
    expect(aiReact.state.players.p2.avatarZone.find(av => av.instanceId === 'p2-post')?.attachedInstances.map(a => a.instanceId)).toEqual(['p2-shield']);

    // Both players pass reaction window -> queued KD04-004 trigger resolves and opens KD04_004_EVOLVE_MIGRAINE modal!
    let curr = aiReact.state;
    let safety = 0;
    while (curr.reactionWindow && safety < 6) {
      const p = passReactionPriority(curr, curr.reactionWindow.priorityPlayerId);
      expect(p.ok).toBe(true);
      curr = p.state;
      safety += 1;
    }
    expect(curr.reactionWindow).toBeUndefined();
    expect(curr.pendingModalChoice?.kind).toBe('KD04_004_EVOLVE_MIGRAINE');
  });
});
