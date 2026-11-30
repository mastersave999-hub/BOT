import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Playmat } from '../src/components/game/Playmat';
import { getRuntimeExecutionBlockers } from '../src/engine/abilityEngine';
import { chooseAiReaction, runAiTurnStep } from '../src/engine/ai/aiDriver';
import { parseCardText } from '../src/engine/cardTextAdapter';
import { validateMagicPlay } from '../src/engine/gameRules';
import { classifyCard } from '../src/engine/hybridMode';
import { deriveLegalHandActions } from '../src/engine/legalActions';
import {
  canCancelMagicCard,
  effectiveMagicSubtype,
  getEligibleReactionCards,
  getReactionEligibility,
  isReactionEffectExecutable,
  normalizeCanonicalCard,
  openReactionWindow,
  passReactionPriority,
  queueReactionCard,
} from '../src/engine/reactionEngine';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';

vi.mock('../src/engine/soundEngine', () => ({
  getSoundPreferences: () => ({ muted: true, volume: 0 }),
  playSfx: vi.fn(),
  toggleSoundMuted: vi.fn(),
}));

const catalogClean = JSON.parse(fs.readFileSync('cards_clean.json', 'utf8')) as Card[];
const catalogRaw = JSON.parse(fs.readFileSync('cards_raw.json', 'utf8')) as Card[];

function findCardByPrintId(printId: string, rarity?: string): Card {
  const found = catalogClean.find(
    card => card.printId === printId && (!rarity || card.rarity === rarity)
  );
  if (!found) throw new Error(`Missing catalog card ${printId}`);
  return found;
}

function makeCard(overrides: Partial<Card> = {}): Card {
  return {
    printId: 'TEST-001',
    name: 'Test Card',
    type: 'Magic',
    subtype: 'Normal',
    cost: 0,
    gem: 0,
    power: 0,
    color: 'ไร้สี',
    rarity: 'C',
    mainEffect: '',
    isOnlyOne: false,
    isBias: false,
    isCollab: false,
    imageUrl: '/images/card-back.png',
    ...overrides,
  };
}

function makeInstance(card: Card, ownerId: string, instanceId: string, isFaceUp = true): CardInstance {
  return {
    instanceId,
    card,
    ownerId,
    originalOwnerId: ownerId,
    controllerId: ownerId,
    isRested: false,
    isFaceUp,
    attachedInstances: [],
    layerModifiers: [],
  };
}

function makePlayer(id: string, seat: number, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name: id,
    seat,
    deck: [
      makeInstance(makeCard({ type: 'Avatar', subtype: null, name: `${id}-d1` }), id, `${id}-d1`, false),
      makeInstance(makeCard({ type: 'Avatar', subtype: null, name: `${id}-d2` }), id, `${id}-d2`, false),
      makeInstance(makeCard({ type: 'Avatar', subtype: null, name: `${id}-d3` }), id, `${id}-d3`, false),
    ],
    hand: [],
    lifeDeck: [makeInstance(makeCard({ type: 'Life', subtype: null, name: `${id}-l1` }), id, `${id}-l1`, false)],
    avatarZone: [],
    constructZone: [],
    magicZone: [],
    hell: [],
    darkDimension: [],
    isCritical: false,
    reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
    usedMagicTypesThisTurn: new Set(),
    ...overrides,
  };
}

function makeDuelState(p1Overrides: Partial<PlayerState> = {}, p2Overrides: Partial<PlayerState> = {}): GameState {
  return {
    id: 'future-man-test',
    mode: 'DUEL',
    playerOrder: ['player-1', 'player-2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 2,
    roundNumber: 1,
    landMagicZone: null,
    players: {
      'player-1': makePlayer('player-1', 0, p1Overrides),
      'player-2': makePlayer('player-2', 1, p2Overrides),
    },
    eventLog: [],
  };
}

describe('ชายจากอนาคต (Future Man) React Magic fix', () => {
  it('fixes all 10 catalog printings (clean & raw) to subtype React and full VERIFIED_WORKING support', () => {
    const cleanPrintings = catalogClean.filter(card => card.name === 'ชายจากอนาคต');
    const rawPrintings = catalogRaw.filter(card => card.name === 'ชายจากอนาคต');
    expect(cleanPrintings).toHaveLength(10);
    expect(rawPrintings).toHaveLength(10);

    for (const card of [...cleanPrintings, ...rawPrintings]) {
      expect(card.subtype).toBe('React');
      expect(effectiveMagicSubtype(card)).toBe('React');
      expect(parseCardText(card).status).toBe('PARSED_READY');
      expect(getRuntimeExecutionBlockers(card)).toEqual([]);
      expect(classifyCard(card).status).toBe('VERIFIED_WORKING');
      expect(isReactionEffectExecutable(card)).toBe(true);
    }

    for (const fixedId of ['SD05-020', 'CC02-061', 'APFD-002', 'ODY1-069']) {
      expect(findCardByPrintId(fixedId).subtype).toBe('React');
    }
  });

  it('normalizes legacy saved deck copies with stale subtype Normal and treats them as React', () => {
    const staleSavedCard: Card = {
      ...findCardByPrintId('SD05-020'),
      subtype: 'Normal',
    };
    expect(effectiveMagicSubtype(staleSavedCard)).toBe('React');
    expect(normalizeCanonicalCard(staleSavedCard).subtype).toBe('React');

    const pendingMagic = makeInstance(
      makeCard({ printId: 'M-DRAW', name: 'เวทย์จั่ว', subtype: 'Normal', mainEffect: 'จั่วการ์ด 1 ใบ' }),
      'player-1',
      'p1-magic'
    );
    const staleReact = makeInstance(staleSavedCard, 'player-2', 'p2-future-stale');
    const state = makeDuelState(
      { magicZone: [pendingMagic], usedMagicTypesThisTurn: new Set(['Normal']) },
      { hand: [staleReact] }
    );

    // Cannot be cast as a Normal Magic in Main Phase
    const p1MainState = makeDuelState({ hand: [makeInstance(staleSavedCard, 'player-1', 'p1-future-stale')] });
    expect(deriveLegalHandActions(p1MainState, 'player-1', p1MainState.players['player-1'].hand[0])).toEqual([]);
    expect(validateMagicPlay(p1MainState, 'player-1', effectiveMagicSubtype(staleSavedCard))).toMatch(/response window/);

    const opened = openReactionWindow(
      state,
      { type: 'MAGIC_PLAYED', actorId: 'player-1', sourceCardName: pendingMagic.card.name, sourceInstanceId: pendingMagic.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: pendingMagic }
    );
    expect(opened.reactionWindow?.priorityPlayerId).toBe('player-2');
    expect(getReactionEligibility(opened, 'player-2', staleSavedCard).eligible).toBe(true);
  });

  it('ODY1-069 and SD05-020 cancel Normal Magic on Reaction Chain before its effect executes', () => {
    for (const printId of ['ODY1-069', 'SD05-020', 'CC02-061', 'APFD-002']) {
      const futureCard = findCardByPrintId(printId);
      const pendingMagic = makeInstance(
        makeCard({ printId: 'M-DRAW2', name: 'จั่ว 2 ใบ', subtype: 'Normal', mainEffect: 'จั่วการ์ด 2 ใบ' }),
        'player-1',
        'p1-draw-magic'
      );
      const futureInstance = makeInstance(futureCard, 'player-2', `p2-future-${printId}`);
      const state = makeDuelState(
        { magicZone: [pendingMagic], usedMagicTypesThisTurn: new Set(['Normal']) },
        { hand: [futureInstance] }
      );
      const p1InitialDeck = state.players['player-1'].deck.length;

      const opened = openReactionWindow(
        state,
        { type: 'MAGIC_PLAYED', actorId: 'player-1', sourceCardName: pendingMagic.card.name, sourceInstanceId: pendingMagic.instanceId },
        { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: pendingMagic }
      );
      expect(opened.reactionWindow).toBeDefined();

      const queued = queueReactionCard(opened, 'player-2', futureInstance.instanceId);
      expect(queued.ok).toBe(true);
      if (!queued.ok) continue;

      const passP1 = passReactionPriority(queued.state, 'player-1');
      expect(passP1.ok).toBe(true);
      if (!passP1.ok) continue;

      const resolved = passReactionPriority(passP1.state, 'player-2');
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) continue;

      expect(resolved.pendingAction).toBeUndefined();
      expect(resolved.state.reactionWindow).toBeUndefined();
      expect(resolved.state.players['player-1'].deck).toHaveLength(p1InitialDeck);
      expect(resolved.state.players['player-1'].hand).toHaveLength(0);
      expect(resolved.state.players['player-1'].magicZone).toHaveLength(0);
      expect(resolved.state.players['player-1'].hell.some(c => c.instanceId === pendingMagic.instanceId)).toBe(true);
      expect(resolved.state.players['player-1'].usedMagicTypesThisTurn.has('Normal')).toBe(true);
      expect(resolved.state.players['player-2'].magicZone).toHaveLength(0);
      expect(resolved.state.players['player-2'].hell.some(c => c.instanceId === futureInstance.instanceId)).toBe(true);
      expect(
        resolved.state.gameEvents?.some(
          e => e.event.type === 'ACTION_CANCELLED' && e.event.targetInstanceId === pendingMagic.instanceId
        )
      ).toBe(true);
    }
  });

  it('chains ชายจากอนาคต to counter an opponent React Magic and lets the original summon/magic proceed', () => {
    const accident = makeInstance(findCardByPrintId('SD01-017'), 'player-2', 'p2-accident');
    const futureMan = makeInstance(findCardByPrintId('ODY1-069'), 'player-1', 'p1-future');
    const summonedAvatar = makeInstance(
      makeCard({ type: 'Avatar', subtype: null, name: 'นักรบ', power: 4 }),
      'player-1',
      'p1-summoned'
    );
    const state = makeDuelState(
      { hand: [futureMan], avatarZone: [summonedAvatar] },
      { hand: [accident] }
    );

    const opened = openReactionWindow(
      state,
      { type: 'AVATAR_SUMMONED', actorId: 'player-1', targetInstanceId: summonedAvatar.instanceId, targetCardName: summonedAvatar.card.name },
      { type: 'SUMMON_JUTI', actorId: 'player-1', sourceCard: summonedAvatar, paidCost: true }
    );
    const queuedAccident = queueReactionCard(opened, 'player-2', accident.instanceId, summonedAvatar.instanceId);
    expect(queuedAccident.ok).toBe(true);
    if (!queuedAccident.ok) return;

    expect(queuedAccident.state.reactionWindow?.priorityPlayerId).toBe('player-1');
    expect(getReactionEligibility(queuedAccident.state, 'player-1', futureMan.card).eligible).toBe(true);

    const queuedFuture = queueReactionCard(queuedAccident.state, 'player-1', futureMan.instanceId);
    expect(queuedFuture.ok).toBe(true);
    if (!queuedFuture.ok) return;

    const passP2 = passReactionPriority(queuedFuture.state, 'player-2');
    expect(passP2.ok).toBe(true);
    if (!passP2.ok) return;

    const resolved = passReactionPriority(passP2.state, 'player-1');
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    expect(resolved.state.players['player-1'].avatarZone.some(a => a.instanceId === summonedAvatar.instanceId)).toBe(true);
    expect(resolved.state.players['player-2'].hell.some(c => c.instanceId === accident.instanceId)).toBe(true);
    expect(resolved.state.players['player-1'].hell.some(c => c.instanceId === futureMan.instanceId)).toBe(true);
    expect(resolved.pendingAction?.type).toBe('SUMMON_JUTI');
  });

  it('cancels Land Magic and Modification Magic before placement/equip while leaving # protected Magic uncancelled', () => {
    const landCard = makeInstance(
      makeCard({ printId: 'LAND-1', name: 'ดินแดนทดสอบ', subtype: 'Land', mainEffect: 'Avatar ทุกใบ POWER +1' }),
      'player-1',
      'p1-land'
    );
    const futureMan = makeInstance(findCardByPrintId('BT01-041', 'UR'), 'player-2', 'p2-future');
    const landState = makeDuelState({ magicZone: [landCard] }, { hand: [futureMan] });
    const landWindow = openReactionWindow(
      landState,
      { type: 'MAGIC_PLAYED', actorId: 'player-1', sourceCardName: landCard.card.name, sourceInstanceId: landCard.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: landCard }
    );
    const queuedLandCounter = queueReactionCard(landWindow, 'player-2', futureMan.instanceId);
    expect(queuedLandCounter.ok).toBe(true);
    if (!queuedLandCounter.ok) return;
    const p1PassLand = passReactionPriority(queuedLandCounter.state, 'player-1');
    expect(p1PassLand.ok).toBe(true);
    if (!p1PassLand.ok) return;
    const resolvedLand = passReactionPriority(p1PassLand.state, 'player-2');
    expect(resolvedLand.ok).toBe(true);
    if (!resolvedLand.ok) return;
    expect(resolvedLand.pendingAction).toBeUndefined();
    expect(resolvedLand.state.landMagicZone).toBeNull();
    expect(resolvedLand.state.players['player-1'].hell.some(c => c.instanceId === landCard.instanceId)).toBe(true);

    // Modification Magic
    const modCard = makeInstance(
      makeCard({ printId: 'MOD-1', name: 'ดาบเวทย์', subtype: 'Modification', mainEffect: 'Avatar ที่สวมใส่ POWER +2' }),
      'player-1',
      'p1-mod'
    );
    const targetAvatar = makeInstance(makeCard({ type: 'Avatar', subtype: null, name: 'ฮีโร่', power: 3 }), 'player-1', 'p1-hero');
    const modState = makeDuelState({ avatarZone: [targetAvatar], magicZone: [modCard] }, { hand: [futureMan] });
    const modWindow = openReactionWindow(
      modState,
      { type: 'MAGIC_PLAYED', actorId: 'player-1', targetInstanceId: targetAvatar.instanceId, sourceCardName: modCard.card.name, sourceInstanceId: modCard.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: modCard, targetAvatarId: targetAvatar.instanceId }
    );
    const queuedModCounter = queueReactionCard(modWindow, 'player-2', futureMan.instanceId);
    expect(queuedModCounter.ok).toBe(true);
    if (!queuedModCounter.ok) return;
    const p1PassMod = passReactionPriority(queuedModCounter.state, 'player-1');
    expect(p1PassMod.ok).toBe(true);
    if (!p1PassMod.ok) return;
    const resolvedMod = passReactionPriority(p1PassMod.state, 'player-2');
    expect(resolvedMod.ok).toBe(true);
    if (!resolvedMod.ok) return;
    expect(resolvedMod.pendingAction).toBeUndefined();
    expect(resolvedMod.state.players['player-1'].avatarZone[0].attachedInstances).toHaveLength(0);
    expect(resolvedMod.state.players['player-1'].hell.some(c => c.instanceId === modCard.instanceId)).toBe(true);

    // # protected rule text cannot be cancelled
    const protectedMagic = makeInstance(
      makeCard({ printId: 'PROT-1', name: 'เวทย์กันยกเลิก', subtype: 'Normal', mainEffect: '#ไม่สามารถถูกยกเลิกได้ จั่วการ์ด 1 ใบ', ruleTextProtected: true }),
      'player-1',
      'p1-prot'
    );
    const protState = makeDuelState({ magicZone: [protectedMagic] }, { hand: [futureMan] });
    const protWindow = openReactionWindow(
      protState,
      { type: 'MAGIC_PLAYED', actorId: 'player-1', sourceCardName: protectedMagic.card.name, sourceInstanceId: protectedMagic.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: protectedMagic }
    );
    const queuedProt = queueReactionCard(protWindow, 'player-2', futureMan.instanceId);
    expect(queuedProt.ok).toBe(true);
    if (!queuedProt.ok) return;
    const p1PassProt = passReactionPriority(queuedProt.state, 'player-1');
    expect(p1PassProt.ok).toBe(true);
    if (!p1PassProt.ok) return;
    const resolvedProt = passReactionPriority(p1PassProt.state, 'player-2');
    expect(resolvedProt.ok).toBe(true);
    if (!resolvedProt.ok) return;
    expect(resolvedProt.pendingAction?.type).toBe('RESOLVE_MAGIC');
    expect(resolvedProt.state.players['player-1'].magicZone.some(c => c.instanceId === protectedMagic.instanceId)).toBe(true);
  });

  it('AI driver proactively plays ชายจากอนาคต to cancel opponent Magic but ignores # protected Magic', () => {
    expect(canCancelMagicCard(findCardByPrintId('ODY1-069').mainEffect, makeCard({ subtype: 'Normal' }))).toBe(true);

    const enemyMagic = makeInstance(
      makeCard({ printId: 'M-1', name: 'พลังโจมตี', subtype: 'Normal', mainEffect: 'จั่วการ์ด 1 ใบ' }),
      'player-1',
      'p1-m1'
    );
    const aiFuture = makeInstance(findCardByPrintId('ODY1-069'), 'player-2', 'ai-future');
    const state = makeDuelState({ magicZone: [enemyMagic] }, { hand: [aiFuture] });
    const opened = openReactionWindow(
      state,
      { type: 'MAGIC_PLAYED', actorId: 'player-1', sourceCardName: enemyMagic.card.name, sourceInstanceId: enemyMagic.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: enemyMagic }
    );

    const decision = chooseAiReaction(opened, 'player-2');
    expect(decision?.play.instanceId).toBe('ai-future');

    const aiStep = runAiTurnStep(opened, 'player-2');
    expect(aiStep.kind).toBe('APPLIED');
    expect(aiStep.state.reactionWindow?.chain?.some(entry => entry.entryType === 'REACT_MAGIC' && entry.sourceCard.instanceId === 'ai-future')).toBe(true);

    // # protected magic: AI should NOT waste ชายจากอนาคต
    const protectedMagic = makeInstance(
      makeCard({ printId: 'M-PROT', name: 'เวทย์ #', subtype: 'Normal', mainEffect: '#ห้ามยกเลิก จั่วการ์ด 1 ใบ', ruleTextProtected: true }),
      'player-1',
      'p1-mprot'
    );
    const protOpened = openReactionWindow(
      makeDuelState({ magicZone: [protectedMagic] }, { hand: [aiFuture] }),
      { type: 'MAGIC_PLAYED', actorId: 'player-1', sourceCardName: protectedMagic.card.name, sourceInstanceId: protectedMagic.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: protectedMagic }
    );
    expect(chooseAiReaction(protOpened, 'player-2')).toBeNull();
  });

  it('Playmat UI highlights ชายจากอนาคต in hand as playable reaction when priority belongs to player', () => {
    const enemyMagic = makeInstance(
      makeCard({ printId: 'M-UI', name: 'เวทย์ทดสอบ', subtype: 'Normal', mainEffect: 'จั่วการ์ด 1 ใบ' }),
      'player-1',
      'p1-ui-magic'
    );
    const futureMan = makeInstance(findCardByPrintId('SD05-020'), 'player-2', 'p2-ui-future');
    const state = makeDuelState({ magicZone: [enemyMagic] }, { hand: [futureMan] });
    const opened = openReactionWindow(
      state,
      { type: 'MAGIC_PLAYED', actorId: 'player-1', sourceCardName: enemyMagic.card.name, sourceInstanceId: enemyMagic.instanceId },
      { type: 'RESOLVE_MAGIC', actorId: 'player-1', sourceCard: enemyMagic }
    );

    expect(getEligibleReactionCards(opened, 'player-2').map(c => c.instanceId)).toEqual(['p2-ui-future']);
    const html = renderToStaticMarkup(
      <Playmat initialState={opened} currentUserId="player-2" isHost={true} onExitToMenu={() => {}} />
    );
    expect(html).toContain('Reaction Window · MAGIC_PLAYED');
    expect(html).toContain('1 ใบที่ใช้ได้');
    expect(html).toContain('ตอบโต้');
    expect(html).toContain('ผ่านสิทธิ์ตอบโต้');
  });
});
