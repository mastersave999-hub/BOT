import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Card, CardInstance, GameState, PlayerState } from '../src/engine/types';
import type { GameEvent } from '../src/engine/gameEvents';
import { POST as resolveCardPost } from '../src/app/api/ai/resolve-card/route';
import { classifyCard } from '../src/engine/hybridMode';
import { validateDeck } from '../src/engine/deckValidator';
import { formatDeckToText, parseDeckText } from '../src/engine/deckTextCodec';
import { dispatchTriggersForEvent, resolveTriggeredEvent } from '../src/engine/triggerEngine';
import { checkSemanticCompleteness, normalizeCardText } from '../src/engine/ai/effectAst';
import { EffectCache, InMemoryLruEffectCacheStore } from '../src/engine/ai/effectCache';
import {
  clearRuntimeExecutionMode,
  compileCardAstForRuntime,
  isPrewarmTriggerCandidate,
  peekRuntimeCompileStatus,
  prewarmTriggerCandidates,
  attemptInteractivePlacementResolution,
  resetRuntimeFallbackForTests,
  setRuntimeExecutionMode
} from '../src/engine/ai/runtimeFallback';
import {
  VERIFIED_AI_CARD_REGISTRY,
  listAutoVerifiedPrintIds,
  resolveCertifiedExecutionMode
} from '../src/engine/ai/executionMode';
import {
  VERIFIED_STATIC_AST_REGISTRY,
  getVerifiedStaticAst,
  hasVerifiedStaticAst,
  listVerifiedStaticAstPrintIds,
  resolveCardUiExecutionStatus,
  toRawAiEffectAst
} from '../src/engine/ai/verifiedStaticAsts';
import {
  ClassificationBadge,
  ClassificationDot,
  getCardExecutionStatus
} from '../src/components/game/botTheme';

const REAL_CARD_DB = JSON.parse(
  readFileSync(new URL('../cards_clean.json', import.meta.url), 'utf8')
) as Card[];

const CARD_BY_PRINT_ID = new Map<string, Card>();
for (const card of REAL_CARD_DB) {
  if (!CARD_BY_PRINT_ID.has(card.printId)) {
    CARD_BY_PRINT_ID.set(card.printId, card);
  }
}

function realCard(printId: string): Card {
  const found = CARD_BY_PRINT_ID.get(printId);
  if (!found) throw new Error(`Real card not found in cards_clean.json: ${printId}`);
  return found;
}

function makeInstance(
  card: Card,
  instanceId: string,
  ownerId: string,
  overrides: Partial<CardInstance> = {}
): CardInstance {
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
    ...overrides
  };
}

function makeFillerAvatar(
  instanceId: string,
  ownerId: string,
  overrides: Partial<Card> = {},
  instanceOverrides: Partial<CardInstance> = {}
): CardInstance {
  const baseCard: Card = {
    ...realCard('BT01-007'),
    printId: `FILLER-${instanceId}`,
    name: `นักรบทดสอบ ${instanceId}`,
    mainEffect: '',
    symbol: 'คน',
    color: 'แดง',
    cost: 2,
    power: 3,
    type: 'Avatar',
    subtype: null,
    isOnlyOne: false,
    isBias: false,
    ...overrides
  };
  return makeInstance(baseCard, instanceId, ownerId, instanceOverrides);
}

function makeDeckBatch(ownerId: string, count = 12, prefix = 'deck'): CardInstance[] {
  return Array.from({ length: count }, (_, idx) =>
    makeFillerAvatar(`${ownerId}-${prefix}-${idx + 1}`, ownerId)
  );
}

function makePlayer(id: string, name: string, seat: number, overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    id,
    name,
    seat,
    deck: makeDeckBatch(id),
    hand: [],
    lifeDeck: [
      makeInstance(realCard('SD01-021'), `${id}-life-1`, id, { isFaceUp: false }),
      makeInstance(realCard('SD01-022'), `${id}-life-2`, id, { isFaceUp: false }),
      makeInstance(realCard('SD01-023'), `${id}-life-3`, id, { isFaceUp: false }),
      makeInstance(realCard('SD01-024'), `${id}-life-4`, id, { isFaceUp: false }),
      makeInstance(realCard('SD01-025'), `${id}-life-5`, id, { isFaceUp: false })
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

function makeState(
  p1: Partial<PlayerState> = {},
  p2: Partial<PlayerState> = {},
  stateOverrides: Partial<GameState> = {}
): GameState {
  return {
    id: 'phase13-1-test',
    mode: 'DUEL',
    ruleMode: 'HYBRID',
    playerOrder: ['p1', 'p2'],
    currentTurnPlayerIndex: 0,
    currentPhase: 'MAIN',
    turnNumber: 1,
    roundNumber: 1,
    players: {
      p1: makePlayer('p1', 'ผู้เล่น 1', 0, p1),
      p2: makePlayer('p2', 'ผู้เล่น 2', 1, p2)
    },
    landMagicZone: null,
    limbo: [],
    eventLog: [],
    gameEvents: [],
    activeContinuousEffects: [],
    delayedTriggers: [],
    stateRevision: 1,
    ...stateOverrides
  };
}

describe('Phase 13.1 — Static Verified AST Bundle (76 cards, 0ms / Zero-API) & Unlock การ์ดลำเอียง', () => {
  beforeEach(() => {
    resetRuntimeFallbackForTests();
  });

  // =========================================================================
  // 1. 1-to-1 Registry <-> Static Bundle Integrity
  // =========================================================================
  describe('1. Registry <-> Static Bundle 1-to-1 Integrity', () => {
    it('ensures VERIFIED_AI_CARD_REGISTRY and VERIFIED_STATIC_AST_REGISTRY match 1-to-1 with >= 76 cards', () => {
      const registryIds = listAutoVerifiedPrintIds().sort();
      const staticIds = listVerifiedStaticAstPrintIds().sort();

      expect(registryIds.length).toBeGreaterThanOrEqual(76);
      expect(staticIds.length).toBeGreaterThanOrEqual(76);
      expect(staticIds).toEqual(registryIds);

      for (const id of registryIds) {
        expect(hasVerifiedStaticAst(id)).toBe(true);
        expect(VERIFIED_STATIC_AST_REGISTRY[id]?.printId).toBe(id);
      }

      // Uncertified cards must never appear in the static bundle
      expect(hasVerifiedStaticAst('BT08-048')).toBe(false);
      expect(hasVerifiedStaticAst('PRE0-004')).toBe(false);
      expect(getVerifiedStaticAst(realCard('BT08-048'))).toBeNull();
      expect(getVerifiedStaticAst(realCard('PRE0-004'))).toBeNull();
    });
  });

  // =========================================================================
  // 2. Real-DB Fail-Closed Validation across All Certified Cards
  // =========================================================================
  describe('2. Real-DB Fail-Closed Validation (all certified cards)', () => {
    it('loads every certified card cleanly from cards_clean.json and validates Phase 11.1 + AUTO_VERIFIED', () => {
      const registryIds = listAutoVerifiedPrintIds();
      expect(registryIds.length).toBeGreaterThanOrEqual(76);

      for (const printId of registryIds) {
        const card = realCard(printId);
        const staticAst = getVerifiedStaticAst(card);
        expect(staticAst, `Expected valid static AST for ${printId}`).not.toBeNull();
        expect(staticAst!.status).toBe('COMPILE_CANDIDATE');
        expect(staticAst!.fullySupported).toBe(true);
        expect(staticAst!.schemaVersion).toBe('1');
        expect(staticAst!.ruleVersion).toBe('3.2');

        const rawAst = toRawAiEffectAst(staticAst!);
        const completeness = checkSemanticCompleteness(rawAst, normalizeCardText(card.mainEffect));
        expect(completeness.complete, `Phase 11.1 completeness failed for ${printId}: ${completeness.issues.join(',')}`).toBe(true);

        const cert = resolveCertifiedExecutionMode(card, staticAst!);
        expect(cert.mode, `Expected AUTO_VERIFIED for ${printId}, got ${cert.mode} (${cert.reason ?? ''})`).toBe('AUTO_VERIFIED');
      }

      // Multi-row reprint drift check: SD03-005 alternate rows with slightly different wording must fail closed
      const sd03005Variants = REAL_CARD_DB.filter(c => c.printId === 'SD03-005');
      expect(sd03005Variants.length).toBeGreaterThan(1);
      expect(getVerifiedStaticAst(sd03005Variants[0])).not.toBeNull();
      for (const driftedVariant of sd03005Variants.slice(1)) {
        if (normalizeCardText(driftedVariant.mainEffect) !== normalizeCardText(sd03005Variants[0].mainEffect)) {
          expect(getVerifiedStaticAst(driftedVariant)).toBeNull();
          expect(resolveCertifiedExecutionMode(driftedVariant).mode).toBe('NEEDS_REVIEW');
        }
      }
    });
  });

  // =========================================================================
  // 3. Mutation Fail-Closed Guard
  // =========================================================================
  describe('3. Mutation Fail-Closed Guard', () => {
    it('immediately revokes static AST, AUTO_VERIFIED, and AUTO badge when printed text mutates', () => {
      for (const printId of ['PRE0-003', 'BT04-044', 'SD03-018', 'BT08-057']) {
        const original = realCard(printId);
        expect(getVerifiedStaticAst(original)).not.toBeNull();
        expect(resolveCertifiedExecutionMode(original).mode).toBe('AUTO_VERIFIED');
        expect(resolveCardUiExecutionStatus(original).isAuto).toBe(true);

        const mutated: Card = {
          ...original,
          mainEffect: `${original.mainEffect} และจั่วการ์ด 1 ใบ`
        };

        expect(getVerifiedStaticAst(mutated)).toBeNull();
        expect(resolveCertifiedExecutionMode(mutated).mode).toBe('NEEDS_REVIEW');
        expect(resolveCardUiExecutionStatus(mutated)).toMatchObject({
          tier: 'MANUAL',
          isAuto: false,
          label: 'MANUAL',
          executionMode: 'MANUAL'
        });
      }
    });
  });

  // =========================================================================
  // 4. Zero-API Pre-warm & Runtime Execution
  // =========================================================================
  describe('4. Zero-API Pre-warm, Route Fast-Path & Synchronous Runtime Execution', () => {
    it('skips AI prewarm and executes certified cards with an EMPTY cache and ZERO AI API calls', async () => {
      const pre0003 = realCard('PRE0-003');
      const bt04044 = realCard('BT04-044');
      const bt01015 = realCard('BT01-015');
      const sd03018 = realCard('SD03-018');
      const bt08057 = realCard('BT08-057');

      let fetchCalls = 0;
      const spyFetchCompile = async () => {
        fetchCalls += 1;
        throw new Error('AI API MUST NOT be called for statically verified cards');
      };

      const emptyCache = new EffectCache(new InMemoryLruEffectCacheStore(32));

      // 4a. Prewarm skips all 5 certified cards cleanly with 0 API calls
      expect(isPrewarmTriggerCandidate(pre0003)).toBe(false);
      expect(isPrewarmTriggerCandidate(bt01015)).toBe(false);
      expect(isPrewarmTriggerCandidate(sd03018)).toBe(false);
      expect(isPrewarmTriggerCandidate(bt08057)).toBe(false);

      const prewarmSummary = await prewarmTriggerCandidates(
        [pre0003, bt04044, bt01015, sd03018, bt08057],
        { cache: emptyCache, fetchCompile: spyFetchCompile }
      );
      expect(fetchCalls).toBe(0);
      expect(prewarmSummary.compiled).toBe(0);
      expect(prewarmSummary.skippedVerified).toBe(5);
      expect(prewarmSummary.failed).toBe(0);

      // peekRuntimeCompileStatus & compileCardAstForRuntime serve static AST at 0ms
      expect(peekRuntimeCompileStatus(pre0003, emptyCache).isStaticVerified).toBe(true);
      const compiledPre0 = await compileCardAstForRuntime(pre0003, {
        cache: emptyCache,
        fetchCompile: spyFetchCompile
      });
      expect(compiledPre0.ok).toBe(true);
      if (compiledPre0.ok) expect(compiledPre0.source).toBe('STATIC');
      expect(fetchCalls).toBe(0);

      // 4b. PRE0-003 ผู้เล่นเหลี่ยม — Juti reveals opponent hand privately via STATIC AST
      const oppSecret = makeFillerAvatar('p2-sec-1', 'p2', { name: 'การ์ดลับ A' });
      const pre0Src = makeInstance(pre0003, 'p1-pre0-3', 'p1');
      const pre0Res = await attemptInteractivePlacementResolution(
        makeState({ avatarZone: [pre0Src] }, { hand: [oppSecret] }),
        pre0Src,
        {
          actorId: 'p1',
          includeJuti: true,
          triggerEvent: 'AVATAR_SUMMONED',
          cache: emptyCache,
          fetchCompile: spyFetchCompile
        }
      );
      expect(pre0Res.outcome).toBe('EXECUTED');
      if (pre0Res.outcome === 'EXECUTED') {
        expect(pre0Res.source).toBe('STATIC');
        expect(pre0Res.state.pendingHandReveal?.viewerId).toBe('p1');
        expect(pre0Res.state.pendingHandReveal?.cards.map(c => c.instanceId)).toEqual(['p2-sec-1']);
      }
      expect(fetchCalls).toBe(0);

      // 4c. BT04-044 บีมมมมมมมมมม — discard cost + destroy opponent Avatar via STATIC AST
      const beam = makeInstance(bt04044, 'p1-beam', 'p1');
      const discardFodder = makeFillerAvatar('p1-fodder', 'p1');
      const oppTarget = makeFillerAvatar('p2-target', 'p2');
      const beamRes = await attemptInteractivePlacementResolution(
        makeState({ hand: [beam, discardFodder] }, { avatarZone: [oppTarget] }),
        beam,
        {
          actorId: 'p1',
          costInstanceIds: ['p1-fodder'],
          selectedTargetIds: ['p2-target'],
          cache: emptyCache,
          fetchCompile: spyFetchCompile
        }
      );
      expect(beamRes.outcome).toBe('EXECUTED');
      if (beamRes.outcome === 'EXECUTED') {
        expect(beamRes.source).toBe('STATIC');
        expect(beamRes.state.players.p2.avatarZone).toHaveLength(0);
        expect(beamRes.state.players.p1.hell.map(c => c.instanceId)).toContain('p1-fodder');
        expect(beamRes.state.players.p2.hell.map(c => c.instanceId)).toContain('p2-target');
      }
      expect(fetchCalls).toBe(0);

      // 4d. BT01-015 — synchronous triggerEngine resolveTriggeredEvent executes DECK_MILLED with empty cache
      const milledTao = makeInstance(bt01015, 'p1-tao-milled', 'p1');
      const millEvent: GameEvent = {
        eventId: 'ev-p13-mill-tao',
        type: 'DECK_MILLED',
        playerId: 'p1',
        count: 1,
        cardInstanceIds: ['p1-tao-milled']
      };
      const afterTao = resolveTriggeredEvent(
        makeState({ hell: [milledTao] }),
        millEvent,
        undefined,
        undefined,
        { aiCache: emptyCache }
      );
      expect(afterTao.ok).toBe(true);
      expect(afterTao.state.players.p1.deck).toHaveLength(10);
      expect(afterTao.state.players.p2.deck).toHaveLength(10);

      // 4e. SD03-018 — synchronous triggerEngine dispatchTriggersForEvent queues Hell-equip with empty cache
      const spear = makeInstance(sd03018, 'p1-spear', 'p1');
      const hellAvatar = makeFillerAvatar('p1-hell-av', 'p1', { symbol: 'นรก' });
      const hellAvatar2 = makeFillerAvatar('p1-hell-av2', 'p1', { symbol: 'นรก' });
      const queued = dispatchTriggersForEvent(
        makeState({ avatarZone: [hellAvatar, hellAvatar2], hell: [spear] }),
        {
          eventId: 'ev-p13-mill-spear',
          type: 'DECK_MILLED',
          playerId: 'p1',
          count: 1,
          cardInstanceIds: ['p1-spear']
        },
        { aiCache: emptyCache }
      );
      expect(queued.pendingInteractiveTriggers).toHaveLength(1);

      // 4f. BT08-057 แหม่อ้ายก็~~~ — React cancel_attack via STATIC AST
      const cancelCard = makeInstance(bt08057, 'p1-cancel', 'p1');
      const attacker = makeFillerAvatar('p2-atk', 'p2');
      const defender = makeFillerAvatar('p1-def', 'p1');
      const cancelRes = await attemptInteractivePlacementResolution(
        makeState(
          { hand: [cancelCard], avatarZone: [defender] },
          { avatarZone: [attacker] },
          {
            currentPhase: 'BATTLE',
            currentTurnPlayerIndex: 1,
            battleContext: {
              attackerInstanceId: 'p2-atk',
              targetType: 'AVATAR',
              targetInstanceId: 'p1-def',
              step: 2,
              snapshotPower: 3
            },
            reactionWindow: {
              id: 'rw-p13-cancel',
              trigger: { type: 'ATTACK_DECLARED', actorId: 'p2', attackerId: 'p2-atk', targetInstanceId: 'p1-def' },
              turnOwnerId: 'p2',
              priorityPlayerId: 'p1',
              passedPlayerIds: [],
              priorityOrder: ['p1', 'p2'],
              chain: [],
              pendingAction: { type: 'RESOLVE_COMBAT', attackerId: 'p2-atk', targetId: 'p1-def', playerId: 'p2' },
              revision: 1
            }
          }
        ),
        cancelCard,
        {
          actorId: 'p1',
          triggerEvent: 'ATTACK_DECLARED',
          cache: emptyCache,
          fetchCompile: spyFetchCompile
        }
      );
      expect(cancelRes.outcome).toBe('EXECUTED');
      if (cancelRes.outcome === 'EXECUTED') {
        expect(cancelRes.source).toBe('STATIC');
        expect(cancelRes.state.battleContext).toBeUndefined();
        expect(cancelRes.state.reactionWindow?.pendingAction).toBeUndefined();
      }
      expect(fetchCalls).toBe(0);

      // 4g. Runtime execution-mode override still blocks execution if demoted to MANUAL
      setRuntimeExecutionMode('PRE0-003', 'MANUAL');
      const demoted = await compileCardAstForRuntime(pre0003, { cache: emptyCache, fetchCompile: spyFetchCompile });
      expect(demoted.ok).toBe(false);
      if (!demoted.ok) expect(demoted.code).toBe('AI_EXECUTION_MODE_BLOCKED');
      clearRuntimeExecutionMode('PRE0-003');
      expect(fetchCalls).toBe(0);
    });

    it('serves /api/ai/resolve-card for statically verified cards even when GEMINI_API_KEY is unset', async () => {
      const prevKey = process.env.GEMINI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      try {
        const res = await resolveCardPost(
          new Request('http://localhost/api/ai/resolve-card', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ printId: 'PRE0-003' })
          })
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.fallback).toBe(false);
        expect(body.compile.printId).toBe('PRE0-003');
        expect(body.compile.executionMode).toBe('AUTO_VERIFIED');
        expect(body.compile.model).toBe('static-verified');
      } finally {
        if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
      }
    });
  });

  // =========================================================================
  // 5. UI Badge / Execution Status Resolver
  // =========================================================================
  describe('5. UI Execution Status & Badge Resolution (PRE0-003 no longer MANUAL)', () => {
    it('resolves statically verified cards as AUTO (AUTO_VERIFIED), Tier 1 as AUTO (ENGINE_VERIFIED), and uncertified cards as MANUAL', () => {
      // Tier 2 Static AUTO_VERIFIED cards must NOT falsely claim Tier 1 VERIFIED_WORKING,
      // yet UI badges must show AUTO instead of MANUAL.
      for (const printId of ['PRE0-003', 'BT04-044', 'BT01-015', 'SD03-018', 'BT08-057']) {
        const card = realCard(printId);
        expect(classifyCard(card).status).not.toBe('VERIFIED_WORKING');

        const status = resolveCardUiExecutionStatus(card);
        expect(status.tier).toBe('AUTO_VERIFIED');
        expect(status.isAuto).toBe(true);
        expect(status.label).toBe('AUTO');
        expect(status.shortLabel).toBe('A');
        expect(status.executionMode).toBe('AUTO_VERIFIED');
        expect(getCardExecutionStatus(card)).toEqual(status);

        const badgeHtml = renderToStaticMarkup(React.createElement(ClassificationBadge, { card, size: 'md' }));
        expect(badgeHtml).toContain('>AUTO<');
        expect(badgeHtml).not.toContain('MANUAL');

        const dotHtml = renderToStaticMarkup(React.createElement(ClassificationDot, { card }));
        expect(dotHtml).toContain('>A<');
        expect(dotHtml).toContain('aria-label="AUTO"');
      }

      // Tier 1 Deterministic Engine card (SD01-001 พระอิศวร)
      const tier1Card = realCard('SD01-001');
      expect(classifyCard(tier1Card).status).toBe('VERIFIED_WORKING');
      expect(resolveCardUiExecutionStatus(tier1Card)).toMatchObject({
        tier: 'ENGINE_VERIFIED',
        isAuto: true,
        label: 'AUTO',
        shortLabel: 'A',
        executionMode: 'VERIFIED_WORKING'
      });

      // Uncertified cards must remain strictly MANUAL
      for (const uncertifiedId of ['PRE0-004', 'BT08-048']) {
        const card = realCard(uncertifiedId);
        expect(classifyCard(card).status).toBe('UNSUPPORTED');
        const status = resolveCardUiExecutionStatus(card);
        expect(status).toMatchObject({
          tier: 'MANUAL',
          isAuto: false,
          label: 'MANUAL',
          shortLabel: 'M',
          executionMode: 'MANUAL'
        });

        const badgeHtml = renderToStaticMarkup(React.createElement(ClassificationBadge, { card }));
        expect(badgeHtml).toContain('>MANUAL<');
      }
    });
  });

  // =========================================================================
  // 6. Deck Builder Unlock for "การ์ดลำเอียง" (isBias: true)
  // =========================================================================
  describe('6. Deck Builder & Validator Unlock for การ์ดลำเอียง', () => {
    function buildStandardBaseMainExcludingBias(slotsNeeded: number): Card[] {
      const onlyOneCard = REAL_CARD_DB.find(c => c.isOnlyOne && !c.isBias && c.type !== 'Life' && c.type !== 'Token');
      if (!onlyOneCard) throw new Error('Expected at least 1 Only #1 card in cards_clean.json');

      const result: Card[] = [onlyOneCard];
      const nameCounts = new Map<string, number>([[onlyOneCard.name, 1]]);
      for (const c of REAL_CARD_DB) {
        if (result.length >= slotsNeeded) break;
        if (c.isBias || c.isOnlyOne || c.type === 'Life' || c.type === 'Token') continue;
        const count = nameCounts.get(c.name) ?? 0;
        if (count >= 4) continue;
        result.push(c);
        nameCounts.set(c.name, count + 1);
      }
      return result;
    }

    it('loads real การ์ดลำเอียง entries from cards_clean.json, allows adding/validating/round-tripping while keeping 50+5 & copy limits strict', () => {
      const biasCards = REAL_CARD_DB.filter(c => c.isBias);
      expect(biasCards.map(c => c.printId).sort()).toEqual(['PRE0-001', 'PRE0-002', 'PRE0-003', 'PRE0-004']);

      const pre0001 = realCard('PRE0-001');
      const pre0002 = realCard('PRE0-002');
      const pre0003 = realCard('PRE0-003');
      const pre0004 = realCard('PRE0-004');
      const lifeDeck = [
        realCard('SD01-021'),
        realCard('SD01-022'),
        realCard('SD01-023'),
        realCard('SD01-024'),
        realCard('SD01-025')
      ];

      // Include 4x PRE0-003 + 2x PRE0-002 + 1x PRE0-001 + 1x PRE0-004 (= 8 bias cards) + 42 standard (= 50 total)
      const mainDeck: Card[] = [
        pre0003, pre0003, pre0003, pre0003,
        pre0002, pre0002,
        pre0001,
        pre0004,
        ...buildStandardBaseMainExcludingBias(42)
      ];
      expect(mainDeck).toHaveLength(50);

      // Default Deck Builder mode allows การ์ดลำเอียง cleanly with non-blocking Casual warnings
      const casualValidation = validateDeck(mainDeck, lifeDeck);
      expect(casualValidation.isValid).toBe(true);
      expect(casualValidation.errors).toEqual([]);
      expect(casualValidation.hasBiasCards).toBe(true);
      expect(casualValidation.warnings?.some(w => w.includes('ลำเอียง'))).toBe(true);

      // Optional tournament mode still rejects bias cards cleanly
      const strictValidation = validateDeck(mainDeck, lifeDeck, { strictTournament: true });
      expect(strictValidation.isValid).toBe(false);
      expect(strictValidation.errors.some(e => e.includes('ลำเอียง'))).toBe(true);

      // Standard rules stay strictly enforced:
      // - 5x PRE0-003 exceeds copy limit 4
      const fiveCopies = [...mainDeck.slice(0, 49), pre0003];
      const tooManyCopies = validateDeck(fiveCopies, lifeDeck);
      expect(tooManyCopies.isValid).toBe(false);
      expect(tooManyCopies.errors.some(e => e.includes('exceeds maximum allowed 4 copies'))).toBe(true);

      // - Wrong Main count (49)
      expect(validateDeck(mainDeck.slice(0, 49), lifeDeck).isValid).toBe(false);
      // - Wrong LIFE count (4)
      expect(validateDeck(mainDeck, lifeDeck.slice(0, 4)).isValid).toBe(false);
      // - Missing Only #1
      const noOnlyOne = mainDeck.map(c => (c.isOnlyOne ? realCard('SD01-002') : c));
      expect(validateDeck(noOnlyOne, lifeDeck).isValid).toBe(false);

      // Round-trip formatDeckToText -> parseDeckText preserves PRE0-003 and passes validation
      const exported = formatDeckToText(mainDeck, lifeDeck, 'ลำเอียง Bias Deck', REAL_CARD_DB);
      expect(exported).toContain('4x PRE0-003');
      const reimported = parseDeckText(exported, REAL_CARD_DB);
      expect(reimported.unknownCodes).toEqual([]);
      expect(reimported.counts).toEqual({ main: 50, life: 5 });
      expect(reimported.validation.isValid).toBe(true);
      expect(reimported.validation.hasBiasCards).toBe(true);
    });
  });
});
