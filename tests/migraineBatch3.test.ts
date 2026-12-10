import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import {
  activateRegisteredCardTextAbility,
  parseCardText
} from '../src/engine/cardTextAdapter';
import { executeCardAbility } from '../src/engine/abilityEngine';
import { recomputeContinuousEffects } from '../src/engine/continuousEffects';
import { resolveDeclaredBattle, declareAttack } from '../src/engine/combatKeywords';
import { resolveDeckChoice, scoutCards, millCards } from '../src/engine/deckOperations';
import { resolveEffectPlan } from '../src/engine/effectResolver';
import { changeAvatarControl, moveCardBetweenZones } from '../src/engine/gameRules';
import { resolveHellChoice } from '../src/engine/hellChoice';
import { classifyCard } from '../src/engine/hybridMode';
import { calculateNetPower } from '../src/engine/layers';
import { deriveLegalActivatedAbilities } from '../src/engine/legalActions';
import { resolveModalChoice } from '../src/engine/modalChoice';
import {
  getEligibleReactionCards,
  hasLegalReactionAction,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard
} from '../src/engine/reactionEngine';
import { finishEndPhaseTurn } from '../src/engine/turnEngine';
import { applyHandAction, runAiTurnStep } from '../src/engine/ai/aiDriver';
import { EffectCache, InMemoryLruEffectCacheStore } from '../src/engine/ai/effectCache';
import { resolveCardUiExecutionStatus } from '../src/engine/ai/verifiedStaticAsts';
import { isModalChoiceCommandCurrent, redactLifeCardsForViewer } from '../src/engine/multiplayer';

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

function makeBlankPlayer(id: string, isAi = false): PlayerState {
  return {
    id,
    name: id,
    isAi,
    hand: [],
    deck: [],
    lifeDeck: [
      makeInstance('KD04-021', `${id}-life-1`, id, { isFaceUp: false }),
      makeInstance('KD03-022', `${id}-life-2`, id, { isFaceUp: false }),
      makeInstance('KD03-025', `${id}-life-3`, id, { isFaceUp: false }),
      makeInstance('BT11-075', `${id}-life-4`, id, { isFaceUp: false }),
      makeInstance('PRMO-098', `${id}-life-5`, id, { isFaceUp: false })
    ],
    hell: [],
    darkDimension: [],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    usedMagicTypesThisTurn: new Set(),
    summonCountThisTurn: 0
  };
}

function makeState(
  p1: Partial<PlayerState> = {},
  p2: Partial<PlayerState> = {},
  overrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'test-migraine-batch3',
    mode: 'DUEL',
    turnNumber: 3,
    currentTurnPlayerIndex: 0,
    playerOrder: ['p1', 'p2'],
    currentPhase: 'MAIN',
    players: {
      p1: { ...makeBlankPlayer('p1'), ...p1 },
      p2: { ...makeBlankPlayer('p2'), ...p2 }
    },
    eventLog: [],
    stateRevision: 1,
    processedCommandIds: [],
    triggerUsage: [],
    ...overrides
  };
}

describe('Migraine Batch 3 — CC01-045, KD04-001, KD04-012 (100% Tier 1 Certification)', () => {
  it('classifies CC01-045, KD04-001, and KD04-012 as PARSED_READY / VERIFIED_WORKING / ENGINE_VERIFIED (0ms)', () => {
    const emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(16));
    for (const printId of ['CC01-045', 'KD04-001', 'KD04-012']) {
      const card = getRealCard(printId);
      const parsed = parseCardText(card);
      expect(parsed.status, `${printId}: ${parsed.reason ?? ''}`).toBe('PARSED_READY');
      expect(classifyCard(card).status, printId).toBe('VERIFIED_WORKING');
      expect(resolveCardUiExecutionStatus(card, emptyCache).tier, printId).toBe('ENGINE_VERIFIED');
    }
  });

  describe('CC01-045 (กฎร้าน)', () => {
    it('enforces both-players-control-Avatar board condition in getEligibleReactionCards and Smart Auto-Pass', () => {
      const shopRule = makeInstance('CC01-045', 'shop-1', 'p1');
      const p1Av = makeInstance('KD04-003', 'p1-av', 'p1');
      const p2Av = makeInstance('SD01-008', 'p2-av', 'p2');

      // Only p1 has Avatar -> NOT playable, Smart Auto-Pass skips (hasLegalReactionAction === false)
      const onlyP1 = openReactionWindow(
        makeState({ hand: [shopRule], avatarZone: [p1Av] }, { avatarZone: [] }),
        { type: 'AVATAR_SUMMONED', actorId: 'p2', sourceInstanceId: 'x', sourceCardName: 'x' }
      );
      expect(getEligibleReactionCards(onlyP1, 'p1')).toHaveLength(0);
      expect(hasLegalReactionAction(onlyP1, 'p1', onlyP1.reactionWindow!)).toBe(false);

      // Only p2 has Avatar -> NOT playable
      const onlyP2 = openReactionWindow(
        makeState({ hand: [shopRule], avatarZone: [] }, { avatarZone: [p2Av] }),
        { type: 'AVATAR_SUMMONED', actorId: 'p2', sourceInstanceId: 'p2-av', sourceCardName: p2Av.card.name }
      );
      expect(getEligibleReactionCards(onlyP2, 'p1')).toHaveLength(0);
      expect(hasLegalReactionAction(onlyP2, 'p1', onlyP2.reactionWindow!)).toBe(false);

      // Both players control >=1 Avatar -> playable & pauses Smart Auto-Pass (hasLegalReactionAction === true)
      const both = openReactionWindow(
        makeState({ hand: [shopRule], avatarZone: [p1Av] }, { avatarZone: [p2Av] }),
        { type: 'AVATAR_SUMMONED', actorId: 'p2', sourceInstanceId: 'p2-av', sourceCardName: p2Av.card.name }
      );
      expect(getEligibleReactionCards(both, 'p1').map(c => c.instanceId)).toEqual(['shop-1']);
      expect(hasLegalReactionAction(both, 'p1', both.reactionWindow!)).toBe(true);
    });

    it('reveals bottom deck cards, compares Avatar Cost (non-Avatar/empty = 0), handles tie cleanly, and gives winner Option 1 / Option 2', () => {
      // 1) Tie (Magic vs Magic -> 0 vs 0): no modal, no mutation
      const tieState = makeState(
        {
          avatarZone: [makeInstance('KD04-003', 'p1-av', 'p1')],
          deck: [makeInstance('KD04-001', 'p1-top', 'p1'), makeInstance('KD04-013', 'p1-bot-magic', 'p1')]
        },
        {
          avatarZone: [makeInstance('SD01-008', 'p2-av', 'p2')],
          deck: [makeInstance('KD04-001', 'p2-top', 'p2'), makeInstance('B2SA-008', 'p2-bot-magic', 'p2')]
        }
      );
      const tieRes = resolveEffectPlan(tieState, {
        actorId: 'p1',
        effects: [{ kind: 'cc01_045_shop_rule', playerId: 'p1', sourceInstanceId: 'shop-1' }]
      });
      expect(tieRes.ok).toBe(true);
      expect(tieRes.state.pendingModalChoice).toBeUndefined();
      expect(tieRes.state.players.p1.avatarZone).toHaveLength(1);
      expect(tieRes.state.players.p2.avatarZone).toHaveLength(1);

      // 2) Caster wins (Cost 5 Avatar at bottom vs Magic = Cost 0) -> Option 1 sends opponent Avatar to Hell
      const casterWinState = makeState(
        {
          avatarZone: [makeInstance('KD04-003', 'p1-av', 'p1')],
          deck: [makeInstance('B2SA-008', 'p1-top', 'p1'), makeInstance('KD04-001', 'p1-bot-cost5', 'p1')]
        },
        {
          avatarZone: [makeInstance('SD01-008', 'p2-av', 'p2')],
          deck: [makeInstance('KD04-001', 'p2-top', 'p2'), makeInstance('KD04-013', 'p2-bot-magic', 'p2')]
        }
      );
      const winRes = resolveEffectPlan(casterWinState, {
        actorId: 'p1',
        effects: [{ kind: 'cc01_045_shop_rule', playerId: 'p1', sourceInstanceId: 'shop-1' }]
      });
      expect(winRes.ok).toBe(true);
      const modeModal = winRes.state.pendingModalChoice;
      expect(modeModal?.kind).toBe('CC01_045_SHOP_RULE_MODE');
      expect(modeModal?.authorizedViewerId).toBe('p1');
      // Zero-Leak: opponent cannot see non-bottom deck cards, private optionCardIds, or answer p1's modal
      const redactedForP2 = redactLifeCardsForViewer(winRes.state, 'p2');
      expect(redactedForP2.players.p1.deck[0].card.printId).not.toBe('B2SA-008');
      expect(redactedForP2.pendingModalChoice?.optionCardIds).toBeUndefined();
      expect(
        isModalChoiceCommandCurrent(
          winRes.state,
          {
            type: 'RESOLVE_MODAL_CHOICE',
            commandId: 'cmd-shop-p2',
            actorId: 'p2',
            playerId: 'p2',
            selectedOptionIndex: 1,
            expectedRevision: modeModal!.expectedRevision
          },
          'p2'
        )
      ).toBe(false);
      expect(
        isModalChoiceCommandCurrent(
          winRes.state,
          {
            type: 'RESOLVE_MODAL_CHOICE',
            commandId: 'cmd-shop-p1',
            actorId: 'p1',
            playerId: 'p1',
            selectedOptionIndex: 1,
            expectedRevision: modeModal!.expectedRevision
          },
          'p1'
        )
      ).toBe(true);

      const opt1 = resolveModalChoice(winRes.state, 'p1', 1, modeModal!.expectedRevision);
      expect(opt1.ok).toBe(true);
      expect(opt1.state.players.p2.avatarZone).toHaveLength(0);
      expect(opt1.state.players.p2.hell.map(c => c.instanceId)).toContain('p2-av');

      // 3) Opponent wins (p1 empty deck = 0 vs p2 bottom Cost 3 Avatar) -> p2 gets modal, chooses Option 2 to shuffle p1's Avatar back into p1's Deck
      const oppWinState = makeState(
        {
          avatarZone: [makeInstance('KD04-003', 'p1-av', 'p1')],
          deck: []
        },
        {
          avatarZone: [makeInstance('SD01-008', 'p2-av', 'p2')],
          deck: [makeInstance('KD04-003', 'p2-bot-cost3', 'p2')]
        }
      );
      const oppWinRes = resolveEffectPlan(oppWinState, {
        actorId: 'p1',
        effects: [{ kind: 'cc01_045_shop_rule', playerId: 'p1', sourceInstanceId: 'shop-1' }]
      });
      expect(oppWinRes.ok).toBe(true);
      expect(oppWinRes.state.pendingModalChoice?.authorizedViewerId).toBe('p2');
      // Caster (p1) is NOT authorized to answer when opponent won the cost compare!
      const badActor = resolveModalChoice(oppWinRes.state, 'p1', 1, oppWinRes.state.pendingModalChoice!.expectedRevision);
      expect(badActor.ok).toBe(false);

      // Opponent chooses Option 2 -> 2 Avatars on field -> opens CC01_045_SHOP_RULE_TARGET
      const oppOpt2 = resolveModalChoice(oppWinRes.state, 'p2', 2, oppWinRes.state.pendingModalChoice!.expectedRevision);
      expect(oppOpt2.ok).toBe(true);
      const targetModal = oppOpt2.state.pendingModalChoice;
      expect(targetModal?.kind).toBe('CC01_045_SHOP_RULE_TARGET');
      expect(targetModal?.authorizedViewerId).toBe('p2');
      const p1OptionIdx = Object.entries(targetModal!.optionCardIds!).find(([, id]) => id === 'p1-av')![0];
      const finalRes = resolveModalChoice(oppOpt2.state, 'p2', Number(p1OptionIdx), targetModal!.expectedRevision);
      expect(finalRes.ok).toBe(true);
      expect(finalRes.state.players.p1.avatarZone).toHaveLength(0);
      expect(finalRes.state.players.p1.deck.map(c => c.instanceId)).toContain('p1-av');
      expect(finalRes.state.gameEvents?.some(e => e.event.type === 'DECK_SHUFFLED' && e.event.playerId === 'p1')).toBe(true);
    });

    it('resolves cleanly via Reaction Window chain + AI driver without softlock', () => {
      const shopRule = makeInstance('CC01-045', 'shop-1', 'p1');
      const base = openReactionWindow(
        makeState(
          {
            hand: [shopRule],
            avatarZone: [makeInstance('KD04-003', 'p1-av', 'p1')],
            deck: [makeInstance('KD04-001', 'p1-bot-cost5', 'p1')]
          },
          {
            isAi: true,
            avatarZone: [makeInstance('SD01-008', 'p2-av', 'p2'), makeInstance('KD04-005', 'p2-av2', 'p2')],
            deck: [makeInstance('KD04-004', 'p2-bot-cost2', 'p2')]
          }
        ),
        { type: 'AVATAR_SUMMONED', actorId: 'p2', sourceInstanceId: 'p2-av', sourceCardName: 'Av' }
      );
      const played = queueReactionCard(base, 'p1', 'shop-1');
      expect(played.ok).toBe(true);
      let curr = played.state;
      let guard = 0;
      while (curr.reactionWindow && guard < 10) {
        const passRes = passReactionPriority(curr, curr.reactionWindow.priorityPlayerId);
        expect(passRes.ok).toBe(true);
        curr = passRes.state;
        guard++;
      }
      expect(curr.pendingModalChoice?.kind).toBe('CC01_045_SHOP_RULE_MODE');
      expect(curr.players.p1.hell.map(c => c.instanceId)).toContain('shop-1');

      // Let AI resolve when p2 wins instead
      const aiWinState = makeState(
        {
          avatarZone: [makeInstance('KD04-003', 'p1-av', 'p1')],
          deck: [makeInstance('KD04-013', 'p1-bot-magic', 'p1')]
        },
        {
          isAi: true,
          avatarZone: [makeInstance('SD01-008', 'p2-av', 'p2')],
          deck: [makeInstance('KD04-001', 'p2-bot-cost5', 'p2')]
        }
      );
      const aiModal = resolveEffectPlan(aiWinState, {
        actorId: 'p1',
        effects: [{ kind: 'cc01_045_shop_rule', playerId: 'p1' }]
      });
      expect(aiModal.ok).toBe(true);
      const aiStep = runAiTurnStep(aiModal.state, 'p2');
      expect(aiStep.kind).toBe('APPLIED');
      expect(aiStep.state.pendingModalChoice).toBeUndefined();
      expect(aiStep.state.players.p1.avatarZone).toHaveLength(0);
    });
  });

  describe('KD04-001 (ราชันย์หุ่นนักรบผู้กล้า : คริติคอล ไมเกรน)', () => {
    it('grants continuous control-change immunity via recomputeContinuousEffects', () => {
      const boss = makeInstance('KD04-001', 'boss-1', 'p1');
      const state = recomputeContinuousEffects(makeState({ avatarZone: [boss] }));
      expect(state.players.p1.avatarZone[0].controlChangeImmune).toBe(true);
      const stealAttempt = changeAvatarControl(state, 'boss-1', 'p2', 'p2');
      expect(stealAttempt.ok).toBe(false);
    });

    it('strictly enforces 3 DISTINCT-named "ไมเกรน" Avatars exile cost from Hell (rejects duplicates & <3 distinct)', () => {
      const boss = makeInstance('KD04-001', 'boss-1', 'p1');
      // Only 2 distinct names (2x KD04-003 + 1x KD04-004) -> MUST be blocked
      const dupHellState = makeState({
        avatarZone: [boss],
        hell: [
          makeInstance('KD04-003', 'm1', 'p1'),
          makeInstance('KD04-003', 'm2', 'p1'),
          makeInstance('KD04-004', 'm3', 'p1')
        ]
      });
      const dupAbilities = deriveLegalActivatedAbilities(dupHellState, 'p1', boss, 'avatarZone');
      expect(dupAbilities).toHaveLength(1);
      expect(dupAbilities[0].canActivate).toBe(false);
      const dupAttempt = activateRegisteredCardTextAbility(dupHellState, 'boss-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['m1', 'm2', 'm3']
      });
      expect(dupAttempt.ok).toBe(false);
      expect(dupAttempt.state.players.p1.hell).toHaveLength(3);
      expect(dupAttempt.state.players.p1.darkDimension).toHaveLength(0);

      // 3 distinct names (KD04-003, KD04-004, RM01-011) + 1 duplicate -> legal, costSpec.distinctNames === true, duplicate payload rejected, distinct payload succeeds!
      const okHellState = makeState({
        avatarZone: [boss],
        hell: [
          makeInstance('KD04-003', 'm1', 'p1'),
          makeInstance('KD04-003', 'm1-dup', 'p1'),
          makeInstance('KD04-004', 'm2', 'p1'),
          makeInstance('RM01-011', 'm3', 'p1')
        ]
      });
      const okAbilities = deriveLegalActivatedAbilities(okHellState, 'p1', boss, 'avatarZone');
      expect(okAbilities[0].canActivate).toBe(true);
      expect(okAbilities[0].costSpec?.distinctNames).toBe(true);
      expect(okAbilities[0].costSpec?.minCount).toBe(3);

      const badPayload = activateRegisteredCardTextAbility(okHellState, 'boss-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['m1', 'm1-dup', 'm2']
      });
      expect(badPayload.ok).toBe(false);

      const goodPayload = activateRegisteredCardTextAbility(okHellState, 'boss-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['m1', 'm2', 'm3']
      });
      expect(goodPayload.ok).toBe(true);
      expect(goodPayload.state.players.p1.darkDimension.map(c => c.instanceId).sort()).toEqual(['m1', 'm2', 'm3']);
      expect(goodPayload.state.players.p1.hell.map(c => c.instanceId)).toEqual(['m1-dup']);
      expect(goodPayload.state.pendingModalChoice?.kind).toBe('KD04_001_CRITICAL_MIGRAINE_MODAL');
    });

    it('Option 1 attaches 0–2 legal Hero Weapon mods from Hell (enforcing checkModificationEquip & continuous buffs)', () => {
      const boss = makeInstance('KD04-001', 'boss-1', 'p1');
      const state = makeState({
        avatarZone: [boss],
        hell: [
          makeInstance('KD04-003', 'm1', 'p1'),
          makeInstance('KD04-004', 'm2', 'p1'),
          makeInstance('RM01-011', 'm3', 'p1'),
          makeInstance('KD04-013', 'sword-1', 'p1'),
          makeInstance('KD04-014', 'shield-1', 'p1'),
          makeInstance('CC03-049', 'blaster-1', 'p1')
        ]
      });
      const act = activateRegisteredCardTextAbility(state, 'boss-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['m1', 'm2', 'm3']
      });
      expect(act.ok).toBe(true);
      const modal = act.state.pendingModalChoice!;
      const opt1 = resolveModalChoice(act.state, 'p1', 1, modal.expectedRevision);
      expect(opt1.ok).toBe(true);
      const hellChoice = opt1.state.pendingHellChoice!;
      expect(hellChoice.destination).toBe('attach_to_avatar');
      expect(hellChoice.minSelect).toBe(0);
      expect(hellChoice.maxSelect).toBe(2);

      // Cannot select 3 mods (maxSelect = 2)
      const tooMany = resolveHellChoice(opt1.state, 'p1', ['sword-1', 'shield-1', 'blaster-1'], hellChoice.expectedRevision);
      expect(tooMany.ok).toBe(false);

      // Selecting 2 legal mods attaches both and recomputes POWER (+3 from KD04-013 on หุ่นนักรบผู้กล้า, +0 from KD04-014 shield -> 5 + 3 = 8)
      const attached = resolveHellChoice(opt1.state, 'p1', ['sword-1', 'shield-1'], hellChoice.expectedRevision);
      expect(attached.ok).toBe(true);
      const liveBoss = attached.state.players.p1.avatarZone.find(av => av.instanceId === 'boss-1')!;
      expect(liveBoss.attachedInstances.map(c => c.instanceId).sort()).toEqual(['shield-1', 'sword-1']);
      expect(calculateNetPower(liveBoss)).toBe(5 + 3);

      // Option 1 with 0 Hero Weapon mods in Hell resolves cleanly with no softlock
      const emptyModState = makeState({
        avatarZone: [boss],
        hell: [
          makeInstance('KD04-003', 'm1', 'p1'),
          makeInstance('KD04-004', 'm2', 'p1'),
          makeInstance('RM01-011', 'm3', 'p1')
        ]
      });
      const act0 = activateRegisteredCardTextAbility(emptyModState, 'boss-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['m1', 'm2', 'm3']
      });
      const opt1Zero = resolveModalChoice(act0.state, 'p1', 1, act0.state.pendingModalChoice!.expectedRevision);
      expect(opt1Zero.ok).toBe(true);
      expect(opt1Zero.state.pendingHellChoice).toBeUndefined();
      expect(opt1Zero.state.pendingModalChoice).toBeUndefined();
    });

    it('Option 2 deals 1 LIFE damage on battle kill (including lethal win when all LIFE are face-up) and expires at End Phase / leaving field', () => {
      const boss = makeInstance('KD04-001', 'boss-1', 'p1');
      const oppAv = makeInstance('KD04-004', 'opp-av', 'p2'); // POWER 2
      const state = makeState(
        {
          avatarZone: [boss],
          hell: [
            makeInstance('KD04-003', 'm1', 'p1'),
            makeInstance('KD04-004', 'm2', 'p1'),
            makeInstance('RM01-011', 'm3', 'p1')
          ]
        },
        { avatarZone: [oppAv] }
      );
      const act = activateRegisteredCardTextAbility(state, 'boss-1', 0, {
        actorId: 'p1',
        costInstanceIds: ['m1', 'm2', 'm3']
      });
      const opt2 = resolveModalChoice(act.state, 'p1', 2, act.state.pendingModalChoice!.expectedRevision);
      expect(opt2.ok).toBe(true);
      expect(opt2.state.players.p1.avatarZone[0].grantedBattleKillLifeDamageUntilTurnNumber).toBe(3);

      // Move to BATTLE, attack oppAv, resolve battle -> opp takes 1 LIFE damage (1 LIFE card flipped face-up)
      const battleState: GameState = { ...opt2.state, currentPhase: 'BATTLE' };
      const declared = declareAttack(battleState, 'boss-1', { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-av' });
      expect(declared).not.toBeNull();
      // Clear reaction window so resolveDeclaredBattle runs
      const readyToResolve: GameState = { ...declared!, reactionWindow: undefined };
      const resolved = resolveDeclaredBattle(readyToResolve);
      expect(resolved.ok).toBe(true);
      expect(resolved.state.players.p2.hell.map(c => c.instanceId)).toContain('opp-av');
      expect(resolved.state.players.p2.lifeDeck.filter(c => c.isFaceUp)).toHaveLength(1);
      expect(resolved.state.gameEvents?.some(e => e.event.type === 'LIFE_REVEALED' && e.event.playerId === 'p2')).toBe(true);

      // Lethal test: when all 5 opponent LIFE cards are ALREADY face-up, battle kill wins the DUEL!
      const lethalBase: GameState = {
        ...opt2.state,
        currentPhase: 'BATTLE',
        players: {
          ...opt2.state.players,
          p2: {
            ...opt2.state.players.p2,
            lifeDeck: opt2.state.players.p2.lifeDeck.map(c => ({ ...c, isFaceUp: true })),
            isCritical: true
          }
        }
      };
      const lethalDecl = declareAttack(lethalBase, 'boss-1', { type: 'AVATAR', playerId: 'p2', instanceId: 'opp-av' });
      expect(lethalDecl).not.toBeNull();
      const lethalRes = resolveDeclaredBattle({ ...lethalDecl!, reactionWindow: undefined });
      expect(lethalRes.ok).toBe(true);
      expect(lethalRes.state.winnerId).toBe('p1');

      // Leaving field clears the granted field immediately
      const leftField = moveCardBetweenZones(opt2.state, {
        instanceId: 'boss-1',
        actorId: 'p1',
        destination: 'hell',
        destinationPlayerId: 'p1',
        effectMove: true
      });
      expect(leftField.ok).toBe(true);
      expect(leftField.state.players.p1.hell.find(c => c.instanceId === 'boss-1')?.grantedBattleKillLifeDamageUntilTurnNumber).toBeUndefined();

      // End Phase expires the granted field cleanly
      const endState: GameState = { ...opt2.state, currentPhase: 'END', players: { ...opt2.state.players, p1: { ...opt2.state.players.p1, deck: [makeInstance('B2SA-008', 'd1', 'p1')] }, p2: { ...opt2.state.players.p2, deck: [makeInstance('B2SA-008', 'd2', 'p2')] } } };
      const afterEnd = finishEndPhaseTurn(endState);
      expect(afterEnd.players.p1.avatarZone[0].grantedBattleKillLifeDamageUntilTurnNumber).toBeUndefined();
    });

    it('AI cleanly activates KD04-001 with 3 distinct names and resolves its modal without softlock', () => {
      const boss = makeInstance('KD04-001', 'boss-1', 'p1');
      const state = makeState({
        isAi: true,
        avatarZone: [boss],
        hell: [
          makeInstance('KD04-003', 'm1', 'p1'),
          makeInstance('KD04-003', 'm1-dup', 'p1'),
          makeInstance('KD04-004', 'm2', 'p1'),
          makeInstance('RM01-011', 'm3', 'p1'),
          makeInstance('KD04-013', 'sword-1', 'p1')
        ]
      });
      const step1 = runAiTurnStep(state, 'p1');
      expect(step1.kind).toBe('APPLIED');
      expect(step1.state.pendingModalChoice?.kind).toBe('KD04_001_CRITICAL_MIGRAINE_MODAL');
      const step2 = runAiTurnStep(step1.state, 'p1');
      expect(step2.kind).toBe('APPLIED');
      expect(step2.state.pendingHellChoice).toBeDefined();
      const step3 = runAiTurnStep(step2.state, 'p1');
      expect(step3.kind).toBe('APPLIED');
      expect(step3.state.pendingHellChoice).toBeUndefined();
      expect(step3.state.players.p1.avatarZone[0].attachedInstances.map(c => c.instanceId)).toContain('sword-1');
    });
  });

  describe('KD04-012 (สุดยอดท่าไม้ตายผู้กล้า THE END)', () => {
    it('Clause 1 grants simultaneous battle vs ALL opponent Avatars, combos with KD04-001 Option 2, and expires at End Phase', () => {
      const theEnd = makeInstance('KD04-012', 'end-1', 'p1');
      const boss = makeInstance('KD04-001', 'boss-1', 'p1', {
        attachedInstances: [makeInstance('KD04-013', 'sword-1', 'p1')], // POWER 5 + 3 = 8
        grantedBattleKillLifeDamageUntilTurnNumber: 3
      });
      const proto = makeInstance('KD04-004', 'proto-1', 'p1');
      const opp1 = makeInstance('KD04-004', 'opp-1', 'p2'); // POWER 2
      const opp2 = makeInstance('KD04-005', 'opp-2', 'p2'); // POWER 4
      const opp3 = makeInstance('KD04-003', 'opp-3', 'p2'); // POWER 3

      const base = recomputeContinuousEffects(makeState(
        { hand: [theEnd], avatarZone: [boss, proto], deck: [makeInstance('B2SA-008', 'd1', 'p1')] },
        { avatarZone: [opp1, opp2, opp3], deck: [makeInstance('B2SA-008', 'd2', 'p2')] }
      ));

      // 2 own "ไมเกรน" Avatars -> casting KD04-012 opens KD04_012_TARGET_MIGRAINE modal & holds Magic until chosen
      const cast = applyHandAction(base, 'p1', theEnd, 'CAST');
      expect(cast).not.toBeNull();
      let afterCast = cast!.state;
      let guard = 0;
      while (afterCast.reactionWindow && guard < 10) {
        const p = passReactionPriority(afterCast, afterCast.reactionWindow.priorityPlayerId);
        expect(p.ok).toBe(true);
        afterCast = p.state;
        guard++;
      }
      const modal = afterCast.pendingModalChoice!;
      expect(modal.kind).toBe('KD04_012_TARGET_MIGRAINE');
      const bossOptionIdx = Object.entries(modal.optionCardIds!).find(([, id]) => id === 'boss-1')![0];
      const granted = resolveModalChoice(afterCast, 'p1', Number(bossOptionIdx), modal.expectedRevision);
      expect(granted.ok).toBe(true);
      expect(granted.state.players.p1.hell.map(c => c.instanceId)).toContain('end-1');
      const grantedBoss = granted.state.players.p1.avatarZone.find(av => av.instanceId === 'boss-1')!;
      expect(grantedBoss.grantedBattleAllOpponentAvatarsUntilTurnNumber).toBe(3);

      // Attack opp-1 -> simultaneously battles ALL 3 opponent Avatars (opp-1, opp-2, opp-3) and destroys all 3 + deals 3 LIFE damage from KD04-001 Option 2!
      const decl = declareAttack({ ...granted.state, currentPhase: 'BATTLE' }, 'boss-1', {
        type: 'AVATAR',
        playerId: 'p2',
        instanceId: 'opp-1'
      });
      expect(decl).not.toBeNull();
      const resolved = resolveDeclaredBattle({ ...decl!, reactionWindow: undefined });
      expect(resolved.ok).toBe(true);
      expect(resolved.state.players.p2.avatarZone).toHaveLength(0);
      expect(resolved.state.players.p2.hell.map(c => c.instanceId).sort()).toEqual(['opp-1', 'opp-2', 'opp-3']);
      expect(resolved.state.players.p1.avatarZone.some(av => av.instanceId === 'boss-1')).toBe(true);
      expect(resolved.state.players.p2.lifeDeck.filter(c => c.isFaceUp)).toHaveLength(3);

      // End Phase expires grantedBattleAllOpponentAvatarsUntilTurnNumber
      const afterEnd = finishEndPhaseTurn({ ...granted.state, currentPhase: 'END' });
      expect(afterEnd.players.p1.avatarZone.find(av => av.instanceId === 'boss-1')?.grantedBattleAllOpponentAvatarsUntilTurnNumber).toBeUndefined();
    });

    it('Clause 2 exiles KD04-012 from Hell and attaches any number of DISTINCT-named Hero Weapon mods (rejects duplicates, handles 0 cleanly)', () => {
      const theEnd = makeInstance('KD04-012', 'end-hell', 'p1');
      const boss = makeInstance('KD04-001', 'boss-1', 'p1');
      const state = makeState({
        avatarZone: [boss],
        hell: [
          theEnd,
          makeInstance('KD04-013', 'sword-1', 'p1'),
          makeInstance('KD04-013', 'sword-2', 'p1'), // duplicate name
          makeInstance('KD04-014', 'shield-1', 'p1'),
          makeInstance('CC03-049', 'blaster-1', 'p1')
        ]
      });

      const hellAbilities = deriveLegalActivatedAbilities(state, 'p1', theEnd, 'hell');
      expect(hellAbilities).toHaveLength(1);
      expect(hellAbilities[0].canActivate).toBe(true);

      const act = activateRegisteredCardTextAbility(state, 'end-hell', 0, { actorId: 'p1' });
      expect(act.ok).toBe(true);
      expect(act.state.players.p1.darkDimension.map(c => c.instanceId)).toContain('end-hell');
      const hellChoice = act.state.pendingHellChoice!;
      expect(hellChoice.uniqueNamesOnly).toBe(true);
      expect(hellChoice.minSelect).toBe(0);
      expect(hellChoice.maxSelect).toBe(3); // 3 distinct names: sword, shield, blaster

      // Selecting duplicate-named mods (sword-1 + sword-2) MUST fail!
      const dupChoice = resolveHellChoice(act.state, 'p1', ['sword-1', 'sword-2'], hellChoice.expectedRevision);
      expect(dupChoice.ok).toBe(false);

      // Selecting 3 distinct-named Hero Weapon mods succeeds!
      const okChoice = resolveHellChoice(act.state, 'p1', ['sword-1', 'shield-1', 'blaster-1'], hellChoice.expectedRevision);
      expect(okChoice.ok).toBe(true);
      const equippedBoss = okChoice.state.players.p1.avatarZone.find(av => av.instanceId === 'boss-1')!;
      expect(equippedBoss.attachedInstances.map(c => c.instanceId).sort()).toEqual(['blaster-1', 'shield-1', 'sword-1']);
      expect(okChoice.state.players.p1.hell.map(c => c.instanceId)).toEqual(['sword-2']);

      // 0 Hero Weapon mods in Hell -> exiles KD04-012 cleanly without softlock
      const zeroModState = makeState({
        avatarZone: [boss],
        hell: [theEnd]
      });
      const actZero = activateRegisteredCardTextAbility(zeroModState, 'end-hell', 0, { actorId: 'p1' });
      expect(actZero.ok).toBe(true);
      expect(actZero.state.players.p1.darkDimension.map(c => c.instanceId)).toContain('end-hell');
      expect(actZero.state.pendingHellChoice).toBeUndefined();
    });

    it('Clause 3 returns KD04-012 to hand when scouted by KD04-003 (preserving remaining 4 scouted cards), scouted by RM01-011, or milled by RM01-011 — and does NOT trigger on non-Migraine scout/mill', () => {
      // 1) KD04-003 (หุ่นนักรบผู้กล้า : ไมเกรน) จุติ Scout 5: KD04-012 goes to hand, remaining 4 stay intact in pendingDeckChoice!
      const kd04003 = makeInstance('KD04-003', 'migraine-juti', 'p1');
      const theEnd = makeInstance('KD04-012', 'end-scout', 'p1');
      const scoutState = makeState({
        avatarZone: [kd04003],
        deck: [
          makeInstance('KD04-013', 'd1', 'p1'),
          theEnd,
          makeInstance('KD04-014', 'd3', 'p1'),
          makeInstance('B2SA-008', 'd4', 'p1'),
          makeInstance('SD01-017', 'd5', 'p1'),
          makeInstance('KD04-005', 'd6', 'p1')
        ]
      });
      const jutiRes = executeCardAbility(scoutState, 'p1', kd04003, 'SUMMON_JUTI');
      expect(jutiRes.state.players.p1.hand.map(c => c.instanceId)).toContain('end-scout');
      expect(jutiRes.state.pendingDeckChoice?.candidateInstanceIds).toEqual(['d1', 'd3', 'd4', 'd5']);
      // Resolving the remaining 4 scouted cards (pick d1 to hand, rest bottom/shuffle) works cleanly!
      const resolvedScout = resolveDeckChoice(
        jutiRes.state,
        'p1',
        ['d1'],
        jutiRes.state.pendingDeckChoice!.expectedRevision
      );
      expect(resolvedScout.ok).toBe(true);
      expect(resolvedScout.state.players.p1.hand.map(c => c.instanceId).sort()).toEqual(['d1', 'end-scout']);

      // 2) RM01-011 (หุ่นนักรบผู้กล้าปีศาจ : อีวิลไมเกรน) จุติ ธรณีสูบ 5: KD04-012 milled -> returns to owner's hand!
      const evilMigraine = makeInstance('RM01-011', 'evil-1', 'p1');
      const millState = makeState({
        avatarZone: [evilMigraine],
        deck: [
          makeInstance('B2SA-008', 'm1', 'p1'),
          makeInstance('KD04-012', 'end-mill', 'p1'),
          makeInstance('SD01-017', 'm3', 'p1'),
          makeInstance('KD04-005', 'm4', 'p1'),
          makeInstance('KD04-004', 'm5', 'p1'),
          makeInstance('KD04-003', 'm6', 'p1')
        ]
      });
      const evilJuti = resolveEffectPlan(millState, {
        actorId: 'p1',
        sourceInstanceId: 'evil-1',
        sourceCardType: 'Avatar',
        effects: [{ kind: 'rm01_011_juti', playerId: 'p1', sourceInstanceId: 'evil-1' }]
      });
      expect(evilJuti.ok).toBe(true);
      expect(evilJuti.state.players.p1.hand.map(c => c.instanceId)).toContain('end-mill');
      expect(evilJuti.state.players.p1.hell.map(c => c.instanceId)).not.toContain('end-mill');

      // 3) RM01-011 mod-equip opponent top-1 scout: opponent's KD04-012 returns to opponent's hand instead of Hell!
      const oppScoutState = makeState(
        { avatarZone: [evilMigraine] },
        { deck: [makeInstance('KD04-012', 'p2-end', 'p2'), makeInstance('B2SA-008', 'p2-next', 'p2')] }
      );
      const rmModScout = resolveEffectPlan(oppScoutState, {
        actorId: 'p1',
        sourceInstanceId: 'evil-1',
        sourceCardType: 'Avatar',
        effects: [{ kind: 'rm01_011_mod_scout_mill', playerId: 'p1', sourceInstanceId: 'evil-1' }]
      });
      expect(rmModScout.ok).toBe(true);
      expect(rmModScout.state.players.p2.hand.map(c => c.instanceId)).toContain('p2-end');
      expect(rmModScout.state.players.p2.hell.map(c => c.instanceId)).not.toContain('p2-end');

      // 4) Negative test: Non-Migraine scoutCards & millCards do NOT return KD04-012 to hand
      const nonMigraineScout = scoutCards(
        makeState({ deck: [makeInstance('KD04-012', 'end-non', 'p1'), makeInstance('B2SA-008', 'x2', 'p1')] }),
        'p1',
        2,
        { destination: 'hand', minSelect: 0, maxSelect: 1, scoutSourceIsMigraineAvatar: false }
      );
      expect(nonMigraineScout.ok).toBe(true);
      expect(nonMigraineScout.state.players.p1.hand).toHaveLength(0);
      expect(nonMigraineScout.state.pendingDeckChoice?.candidateInstanceIds).toContain('end-non');

      const nonMigraineMill = millCards(
        makeState({ deck: [makeInstance('KD04-012', 'end-non-mill', 'p1'), makeInstance('B2SA-008', 'x2', 'p1')] }),
        'p1',
        1,
        { sourceIsMigraineAvatar: false }
      );
      expect(nonMigraineMill.ok).toBe(true);
      expect(nonMigraineMill.state.players.p1.hand).toHaveLength(0);
      expect(nonMigraineMill.state.players.p1.hell.map(c => c.instanceId)).toContain('end-non-mill');
    });

    it('AI cleanly resolves KD04-012 Hell exile uniqueNamesOnly choice without selecting duplicates', () => {
      const theEnd = makeInstance('KD04-012', 'end-hell', 'p1');
      const boss = makeInstance('KD04-001', 'boss-1', 'p1');
      const state = makeState({
        isAi: true,
        avatarZone: [boss],
        hell: [
          theEnd,
          makeInstance('KD04-013', 'sword-1', 'p1'),
          makeInstance('KD04-013', 'sword-2', 'p1'),
          makeInstance('KD04-014', 'shield-1', 'p1')
        ]
      });
      const step1 = runAiTurnStep(state, 'p1');
      expect(step1.kind).toBe('APPLIED');
      expect(step1.state.pendingHellChoice?.uniqueNamesOnly).toBe(true);
      const step2 = runAiTurnStep(step1.state, 'p1');
      expect(step2.kind).toBe('APPLIED');
      expect(step2.state.pendingHellChoice).toBeUndefined();
      // Should attach 1 sword + 1 shield (2 distinct names, NOT both swords!)
      expect(step2.state.players.p1.avatarZone[0].attachedInstances).toHaveLength(2);
    });
  });
});
