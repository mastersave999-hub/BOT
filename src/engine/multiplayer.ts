import type { Card, CardInstance, GameState, ManualOverrideAction, ManualOverrideContext, RoomRuleMode } from './types';
import {
  applySummonCostHooks,
  beginEndPhaseDiscard,
  getColorlessGemInstanceIds,
  getEffectiveCost,
  insertAvatarAtSlot,
  moveCardBetweenZones,
  validateAvatarZone,
  validateGameState
} from './gameRules';
import { isNormalMagicTreatedAsReact, openReactionWindow } from './reactionEngine';
import { classifyCard, deckViolatesAutoStrict } from './hybridMode';
import { activateRegisteredCardTextAbility, parseCardText } from './cardTextAdapter';
import { validateGemPayment } from './gemPayment';
import {
  executeCardAbility,
  hasOnSummonAutoAbility,
  parseCardAbility,
  recomputeContinuousAuras
} from './abilityEngine';
import {
  eliminateDeckedOutPlayers,
  executeDrawPhase,
  finishEndPhaseTurn,
  isAdMuaFirstRoundAttackLocked,
  nextPhaseAfterMain,
  transitionGamePhase
} from './turnEngine';
import { dispatchTriggersForEvent } from './triggerEngine';

const HIDDEN_PRIVATE_CARD: Card = {
  printId: 'hidden-private-card',
  name: 'Hidden card',
  type: 'Token',
  soi: 1,
  cost: 0,
  gem: 0,
  power: 0,
  color: 'ไร้สี',
  rarity: 'C',
  mainEffect: '',
  isOnlyOne: false,
  isBias: false,
  isCollab: false,
  imageUrl: 'https://cdn.bottcg.com/cards/card-back.png'
};

const FACE_DOWN_LIFE_CARD: Card = {
  printId: 'hidden-life-card',
  name: 'Face-down LIFE',
  type: 'Life',
  soi: 1,
  cost: 0,
  gem: 0,
  power: 0,
  color: 'ไร้สี',
  rarity: 'C',
  mainEffect: '',
  isOnlyOne: false,
  isBias: false,
  isCollab: false,
  imageUrl: 'https://cdn.bottcg.com/cards/card-back.png'
};

/** Strip card identity from face-down LIFE cards before sending a state to a peer. */
export function redactLifeCardsInSetup(setup: PlayerSetup): PlayerSetup {
  return { ...setup, lifeDeck: setup.lifeDeck.map(() => FACE_DOWN_LIFE_CARD) };
}

export function restoreOwnLifeCardsFromSetup(
  state: GameState,
  setup: PlayerSetup,
  playerId: string
): GameState {
  const player = state.players[playerId];
  if (!player) return state;
  let changed = false;
  const lifeDeck = player.lifeDeck.map((card, index) => {
    const knownCard = setup.lifeDeck[index];
    if (!knownCard || card.card.printId !== 'hidden-life-card') return card;
    changed = true;
    return { ...card, card: knownCard };
  });
  if (!changed) return state;
  return { ...state, players: { ...state.players, [playerId]: { ...player, lifeDeck } } };
}

export function redactLifeCardsForViewer(state: GameState, viewerId: string): GameState {
  const inspectedCardIds = new Set([
    ...(state.pendingDeckChoice?.authorizedViewerId === viewerId ? state.pendingDeckChoice.candidateInstanceIds : []),
    ...(state.pendingHellChoice?.authorizedViewerId === viewerId ? state.pendingHellChoice.candidateInstanceIds : []),
  ]);
  const gameEvents = state.gameEvents?.map(({ sequence, event }) => {
    if (event.type === 'CARD_DRAWN' && event.playerId !== viewerId) {
      const { instanceId: _privateInstanceId, ...publicEvent } = event;
      return { sequence, event: publicEvent };
    }
    if (event.type === 'DECK_SCOUTED' && event.viewerId !== viewerId) {
      return { sequence, event: { ...event, cardInstanceIds: [] } };
    }
    if (event.type === 'DECK_SEARCHED' && event.destination !== 'hell' && event.actorId !== viewerId) {
      const { instanceId: _privateInstanceId, found: privateFound, ...publicEvent } = event;
      return { sequence, event: event.found === false ? { ...publicEvent, found: false } : publicEvent };
    }
    return { sequence, event };
  });
  return {
    ...state,
    players: Object.fromEntries(
      Object.entries(state.players).map(([playerId, player]) => [
        playerId,
        playerId === viewerId
          ? player
          : {
              ...player,
              hand: player.hand.map(card => ({ ...card, card: HIDDEN_PRIVATE_CARD, isFaceUp: false })),
              deck: player.deck.map((card, index) =>
                inspectedCardIds.has(card.instanceId) || (index === 0 && Boolean(player.topDeckFaceUp) && card.isFaceUp)
                  ? card
                  : { ...card, card: HIDDEN_PRIVATE_CARD, isFaceUp: false }),
              lifeDeck: player.lifeDeck.map(card =>
                card.isFaceUp ? card : { ...card, card: FACE_DOWN_LIFE_CARD }
              )
            }
      ])
    ),
    pendingDeckChoice: state.pendingDeckChoice && state.pendingDeckChoice.authorizedViewerId !== viewerId
      ? {
          ...state.pendingDeckChoice,
          candidateInstanceIds: [],
          selectableInstanceIds: undefined,
          topOrderAllowed: undefined,
          bottomOrderAllowed: undefined,
          minSelect: 0,
          maxSelect: 0
        }
      : state.pendingDeckChoice,
    pendingHellChoice: state.pendingHellChoice && state.pendingHellChoice.authorizedViewerId !== viewerId
      ? { ...state.pendingHellChoice, candidateInstanceIds: [], minSelect: 0, maxSelect: 0 }
      : state.pendingHellChoice,
    pendingModalChoice: state.pendingModalChoice
      ? state.pendingModalChoice.authorizedViewerId !== viewerId
        ? {
            ...state.pendingModalChoice,
            hellTargetId: undefined,
            deckTargetId: undefined,
            optionCardIds: undefined,
            optionZones: undefined,
            rpsCasterChoice: undefined,
            ...(state.pendingModalChoice.kind === 'CC03_044_HAND_SUMMON'
              ? {
                  options: state.pendingModalChoice.options.map(opt => ({
                    ...opt,
                    label: opt.index === state.pendingModalChoice!.options.length ? 'ไม่อัญเชิญ' : 'ตัวเลือกจากบนมือ (ซ่อน)'
                  }))
                }
              : state.pendingModalChoice.kind === 'CC01_050_DISCARD_HAND' ||
                  state.pendingModalChoice.kind === 'BT07_027_DISCARD_TO_5' ||
                  state.pendingModalChoice.kind === 'CC03_042_SELECT_AVATAR_1' ||
                  state.pendingModalChoice.kind === 'CC03_042_SELECT_AVATAR_2' ||
                  state.pendingModalChoice.kind === 'CC03_003_ONLY_DISCARD' ||
                  state.pendingModalChoice.kind === 'PRMO_059_DISCARD_HAND'
                ? {
                    options: state.pendingModalChoice.options.map(opt => ({
                      ...opt,
                      label: 'การ์ดบนมือ (ซ่อน)'
                    }))
                  }
              : state.pendingModalChoice.kind === 'CC03_001_SUMMON_NARAI' ||
                  state.pendingModalChoice.kind === 'CC01_007_EVOLVE_HERO'
                ? {
                    options: state.pendingModalChoice.options.map(opt => ({
                      ...opt,
                      label: opt.index === 0 ? 'ไม่เลือก' : 'ตัวเลือกจากมือ/Deck (ซ่อน)'
                    }))
                  }
              : state.pendingModalChoice.kind === 'OPPONENT_HAND_REVEAL_TO_DECK_TOP'
                ? {
                    options: state.pendingModalChoice.options.map(opt => ({
                      ...opt,
                      label: 'การ์ดบนมือฝ่ายตรงข้าม (รอเลือกแสดง)'
                    }))
                  }
                : {})
          }
        : state.pendingModalChoice.kind === 'BT02_043_RPS_OPPONENT'
          ? {
              ...state.pendingModalChoice,
              rpsCasterChoice: undefined
            }
          : state.pendingModalChoice
      : state.pendingModalChoice,
    pendingDestructionReplacement: state.pendingDestructionReplacement &&
      state.pendingDestructionReplacement.decisionPlayerId !== viewerId
      ? {
          ...state.pendingDestructionReplacement,
          candidates: []
        }
      : state.pendingDestructionReplacement,
    pendingTopDeckGuess: state.pendingTopDeckGuess && state.pendingTopDeckGuess.casterPlayerId !== viewerId
      ? { ...state.pendingTopDeckGuess, onMatchEffects: [], onMissEffects: [] }
      : state.pendingTopDeckGuess,
    pendingHandReveal: state.pendingHandReveal && state.pendingHandReveal.viewerId !== viewerId
      ? undefined
      : state.pendingHandReveal,
    pendingChoiceContinuation: state.pendingChoiceContinuation && state.pendingChoiceContinuation.actorId !== viewerId
      ? undefined
      : state.pendingChoiceContinuation,
    // Zero-leak bluff privacy: each viewer only sees whether THEY enabled Hold Priority.
    holdPriorityPlayerIds: state.holdPriorityPlayerIds?.includes(viewerId) ? [viewerId] : undefined,
    ...(gameEvents ? { gameEvents } : {})
  };
}

export function restoreHiddenZonesFromCanonical(
  incoming: GameState,
  canonical: GameState,
  senderPlayerId: string
): GameState {
  const players = { ...incoming.players };
  for (const [playerId, incomingPlayer] of Object.entries(incoming.players)) {
    if (playerId === senderPlayerId) continue;
    const knownPlayer = canonical.players[playerId];
    if (!knownPlayer) continue;
    const knownInstances = new Map<string, (typeof knownPlayer.hand)[number]>();
    const collect = (cards: typeof knownPlayer.hand) => cards.forEach(card => knownInstances.set(card.instanceId, card));
    collect(knownPlayer.hand);
    collect(knownPlayer.deck);
    collect(knownPlayer.lifeDeck);
    collect(knownPlayer.avatarZone);
    collect(knownPlayer.constructZone);
    collect(knownPlayer.magicZone);
    collect(knownPlayer.hell);
    collect(knownPlayer.darkDimension);
    const senderPlayer = canonical.players[senderPlayerId];
    const senderInstances = new Map<string, (typeof knownPlayer.hand)[number]>();
    if (senderPlayer) {
      const collectSender = (cards: typeof senderPlayer.hand) => cards.forEach(card => senderInstances.set(card.instanceId, card));
      collectSender(senderPlayer.hand);
      collectSender(senderPlayer.deck);
      collectSender(senderPlayer.avatarZone);
      collectSender(senderPlayer.constructZone);
      collectSender(senderPlayer.magicZone);
      collectSender(senderPlayer.hell);
      collectSender(senderPlayer.darkDimension);
    }
    const restoreZone = (cards: typeof incomingPlayer.hand, forceFaceUp = false) => cards.map(card => {
      const known = knownInstances.get(card.instanceId);
      if (known) {
        return { ...known, isFaceUp: forceFaceUp ? true : card.isFaceUp };
      }
      const transferredFromSender = senderInstances.get(card.instanceId);
      if (transferredFromSender) {
        return {
          ...transferredFromSender,
          controllerId: playerId,
          isFaceUp: forceFaceUp ? true : card.isFaceUp
        };
      }
      return { ...card, card: HIDDEN_PRIVATE_CARD };
    });
    players[playerId] = {
      ...incomingPlayer,
      // A hand is always face-up for its owner. The incoming flag comes from the
      // sender's redacted view (face-down), so it must never clobber our own hand.
      hand: restoreZone(incomingPlayer.hand, true),
      deck: restoreZone(incomingPlayer.deck),
      lifeDeck: incomingPlayer.lifeDeck.map(card => {
        const known = knownPlayer.lifeDeck.find(item => item.instanceId === card.instanceId);
        return known ? { ...known, isFaceUp: card.isFaceUp } : { ...card, card: FACE_DOWN_LIFE_CARD };
      })
    };
  }
  let pendingHandReveal = incoming.pendingHandReveal;
  if (pendingHandReveal && pendingHandReveal.targetPlayerId !== senderPlayerId) {
    const canonicalTarget = canonical.players[pendingHandReveal.targetPlayerId];
    if (canonicalTarget && pendingHandReveal.cards.some(card => card.card.printId === 'hidden-private-card')) {
      const knownTargetCards = new Map<string, (typeof canonicalTarget.hand)[number]>();
      const collectTarget = (cards: typeof canonicalTarget.hand) => cards.forEach(card => knownTargetCards.set(card.instanceId, card));
      collectTarget(canonicalTarget.deck);
      collectTarget(canonicalTarget.hand);
      collectTarget(canonicalTarget.avatarZone);
      collectTarget(canonicalTarget.constructZone);
      collectTarget(canonicalTarget.magicZone);
      collectTarget(canonicalTarget.hell);
      collectTarget(canonicalTarget.darkDimension);
      collectTarget(canonicalTarget.lifeDeck);
      pendingHandReveal = {
        ...pendingHandReveal,
        cards: pendingHandReveal.cards.map(card => {
          if (card.card.printId !== 'hidden-private-card') return card;
          const known = knownTargetCards.get(card.instanceId);
          return known ? { ...known, isFaceUp: true } : card;
        })
      };
    }
  }
  return {
    ...incoming,
    players,
    holdPriorityPlayerIds: canonical.holdPriorityPlayerIds,
    ...(pendingHandReveal !== incoming.pendingHandReveal ? { pendingHandReveal } : {})
  };
}

export function isGameStateValidForSync(state: GameState): boolean {
  if (validateGameState(state) !== null) return false;
  return everyAiContinuousRegistrationWellFormed(state);
}

/** Phase 9.3 registration bridge caps, mirrored here so forged syncs fail closed. */
const MAX_AI_CONTINUOUS_EFFECTS = 4;

const AI_CONTINUOUS_STRING_FIELDS: readonly string[] = [
  'symbolMod', 'targetSymbol', 'grantKeyword', 'symbolAdd', 'targetNameIncludes', 'requiresAllyNamed', 'replaceDestructionForAllyNamed'
];

/**
 * Phase 9.5 host hardening: `aiCompiledContinuousEffects` may only enter a
 * synced state through the deterministic registration bridge, whose invariants
 * are mirrored here structurally — bounded count, layer 1/2 with the
 * self-targeting rule, bounded integers, and typed optional fields. A guest
 * cannot smuggle arbitrary aura payloads (e.g. +9999 POWER) through PeerJS.
 */
export function areAiContinuousEffectsWellFormed(effects: unknown): boolean {
  if (!Array.isArray(effects) || effects.length > MAX_AI_CONTINUOUS_EFFECTS) return false;
  return effects.every(effect => {
    if (!effect || typeof effect !== 'object' || Array.isArray(effect)) return false;
    const candidate = effect as Record<string, unknown>;
    if ((candidate.layer !== 1 && candidate.layer !== 2) ||
      !Number.isSafeInteger(candidate.powerMod) || Math.abs(candidate.powerMod as number) > 999) return false;
    const directLayer1 = candidate.targetSelf === true || candidate.onlyAttachedHost === true;
    if (directLayer1 && candidate.layer !== 1) return false;
    if (!directLayer1 && candidate.layer !== 2) return false;
    if (candidate.targetSelf !== undefined && typeof candidate.targetSelf !== 'boolean') return false;
    if (candidate.cannotBeAttackTarget !== undefined && typeof candidate.cannotBeAttackTarget !== 'boolean') return false;
    if (candidate.revealOpponentTopDeck !== undefined && typeof candidate.revealOpponentTopDeck !== 'boolean') return false;
    for (const field of AI_CONTINUOUS_STRING_FIELDS) {
      if (candidate[field] !== undefined && (typeof candidate[field] !== 'string' || (candidate[field] as string).length > 120)) return false;
    }
    if (candidate.targetCardType !== undefined && !['Avatar', 'Construct', 'Life'].includes(candidate.targetCardType as string)) return false;
    if (candidate.targetController !== undefined && !['SOURCE_CONTROLLER', 'OPPONENT', 'ANY'].includes(candidate.targetController as string)) return false;
    if (candidate.targetSymbols !== undefined && (!Array.isArray(candidate.targetSymbols) || candidate.targetSymbols.length > 8 ||
      candidate.targetSymbols.some(symbol => typeof symbol !== 'string' || symbol.length > 60))) return false;
    if (candidate.perFaceUpLifePower !== undefined &&
      (!Number.isSafeInteger(candidate.perFaceUpLifePower) || Math.abs(candidate.perFaceUpLifePower as number) > 99)) return false;
    if (candidate.perSymbolCountPower !== undefined) {
      const perSymbol = candidate.perSymbolCountPower as Record<string, unknown>;
      if (!perSymbol || typeof perSymbol !== 'object' || Array.isArray(perSymbol) ||
        typeof perSymbol.symbol !== 'string' || perSymbol.symbol.length > 60 ||
        !Number.isSafeInteger(perSymbol.amount) || Math.abs(perSymbol.amount as number) > 99) return false;
    }
    return true;
  });
}

const MAX_AI_ACTIVATED_CLAUSES = 12;

/** Phase 10: per-turn AI activated clause indices must be unique integers in 0..11. */
export function areAiActivatedClausesWellFormed(clauses: unknown): boolean {
  if (!Array.isArray(clauses) || clauses.length > MAX_AI_ACTIVATED_CLAUSES) return false;
  const seen = new Set<number>();
  for (const idx of clauses) {
    if (!Number.isSafeInteger(idx) || (idx as number) < 0 || (idx as number) >= MAX_AI_ACTIVATED_CLAUSES || seen.has(idx as number)) {
      return false;
    }
    seen.add(idx as number);
  }
  return true;
}

function instanceAiRegistrationsWellFormed(card: CardInstance): boolean {
  return areAiContinuousEffectsWellFormed(card.aiCompiledContinuousEffects ?? []) &&
    areAiActivatedClausesWellFormed(card.aiActivatedClausesThisTurn ?? []) &&
    card.attachedInstances.every(instanceAiRegistrationsWellFormed);
}

function everyAiContinuousRegistrationWellFormed(state: GameState): boolean {
  return Object.values(state.players).every(player =>
    [...player.avatarZone, ...player.constructZone, ...player.magicZone, ...player.hell,
      ...player.darkDimension, ...player.hand, ...player.deck, ...player.lifeDeck]
      .every(instanceAiRegistrationsWellFormed)) &&
    (!state.landMagicZone || instanceAiRegistrationsWellFormed(state.landMagicZone));
}

function collectPlayerCardInstances(player: GameState['players'][string]): CardInstance[] {
  const result: CardInstance[] = [];
  const pending = [
    ...player.deck, ...player.hand, ...player.lifeDeck, ...player.avatarZone,
    ...player.constructZone, ...player.magicZone, ...player.hell, ...player.darkDimension
  ];
  while (pending.length > 0) {
    const card = pending.pop()!;
    result.push(card);
    pending.push(...card.attachedInstances);
  }
  return result;
}

/**
 * Ad-Mua eliminations shrink playerOrder. A post-elimination order is legal only when
 * it is a strict order-preserving subsequence of the previous order and every removed
 * seat is recorded as eliminated with empty board zones — forged insertions, turn
 * reordering, and removals of live players stay rejected.
 */
function isEliminationSafePlayerOrder(previous: GameState, incoming: GameState): boolean {
  if (JSON.stringify(incoming.playerOrder) === JSON.stringify(previous.playerOrder)) return true;
  if (incoming.mode !== 'AD_MUA') return false;
  const removedIds = previous.playerOrder.filter(id => !incoming.playerOrder.includes(id));
  if (removedIds.length === 0) return false;
  const eliminatedIds = new Set([...(previous.eliminatedPlayerIds ?? []), ...(incoming.eliminatedPlayerIds ?? [])]);
  let cursor = 0;
  if (!incoming.playerOrder.every(id => {
    const index = previous.playerOrder.indexOf(id, cursor);
    if (index === -1) return false;
    cursor = index + 1;
    return true;
  })) return false;
  return removedIds.every(id => {
    if (!eliminatedIds.has(id)) return false;
    const player = incoming.players[id];
    if (!player) return false;
    return (['deck', 'hand', 'lifeDeck', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'] as const)
      .every(zone => player[zone].length === 0);
  });
}

function sameInstanceOrder(a: readonly CardInstance[], b: readonly CardInstance[]): boolean {
  return a.length === b.length && a.every((card, index) => card.instanceId === b[index]?.instanceId);
}

function sameLifeDeckState(a: readonly CardInstance[], b: readonly CardInstance[]): boolean {
  return a.length === b.length && a.every((card, index) =>
    card.instanceId === b[index]?.instanceId && card.isFaceUp === b[index]?.isFaceUp
  );
}

function isLegalMulliganSync(previous: GameState, incoming: GameState, senderPlayerId: string): boolean {
  if (!previous.pendingMulliganPlayerId || previous.pendingMulliganPlayerId !== senderPlayerId) return false;
  if (
    previous.pendingEndPhaseDiscardPlayerId || previous.pendingDeckChoice || previous.pendingHellChoice || previous.pendingModalChoice ||
    previous.pendingDeckSearchVerification || previous.pendingExitPrevention || previous.pendingDestructionReplacement || previous.reactionWindow ||
    incoming.pendingEndPhaseDiscardPlayerId || incoming.pendingDeckChoice || incoming.pendingHellChoice || incoming.pendingModalChoice ||
    incoming.pendingDeckSearchVerification || incoming.pendingExitPrevention || incoming.pendingDestructionReplacement || incoming.reactionWindow ||
    incoming.pendingManualOverride
  ) {
    return false;
  }
  if (
    incoming.turnNumber !== previous.turnNumber ||
    incoming.currentTurnPlayerIndex !== previous.currentTurnPlayerIndex ||
    incoming.currentPhase !== previous.currentPhase ||
    incoming.roundNumber !== previous.roundNumber ||
    incoming.landMagicZone?.instanceId !== previous.landMagicZone?.instanceId
  ) {
    return false;
  }

  const prevCompleted = previous.mulliganCompletedPlayerIds ?? [];
  if (prevCompleted.includes(senderPlayerId)) return false;
  const expectedCompleted = [...prevCompleted, senderPlayerId];
  const incomingCompleted = incoming.mulliganCompletedPlayerIds ?? [];
  if (
    incomingCompleted.length !== expectedCompleted.length ||
    !expectedCompleted.every((id, index) => incomingCompleted[index] === id)
  ) {
    return false;
  }
  const expectedNextPending = previous.playerOrder.find(id => !expectedCompleted.includes(id));
  if (incoming.pendingMulliganPlayerId !== expectedNextPending) return false;

  for (const [playerId, prevPlayer] of Object.entries(previous.players)) {
    const nextPlayer = incoming.players[playerId];
    if (!nextPlayer) return false;
    if (
      !sameInstanceOrder(prevPlayer.avatarZone, nextPlayer.avatarZone) ||
      !sameInstanceOrder(prevPlayer.constructZone, nextPlayer.constructZone) ||
      !sameInstanceOrder(prevPlayer.magicZone, nextPlayer.magicZone) ||
      !sameInstanceOrder(prevPlayer.hell, nextPlayer.hell) ||
      !sameInstanceOrder(prevPlayer.darkDimension, nextPlayer.darkDimension) ||
      !sameLifeDeckState(prevPlayer.lifeDeck, nextPlayer.lifeDeck) ||
      prevPlayer.isCritical !== nextPlayer.isCritical ||
      prevPlayer.usedMagicTypesThisTurn.size !== nextPlayer.usedMagicTypesThisTurn.size
    ) {
      return false;
    }

    if (playerId !== senderPlayerId) {
      if (!sameInstanceOrder(prevPlayer.hand, nextPlayer.hand) || !sameInstanceOrder(prevPlayer.deck, nextPlayer.deck)) {
        return false;
      }
      continue;
    }

    if (nextPlayer.hand.length !== prevPlayer.hand.length || nextPlayer.deck.length !== prevPlayer.deck.length) {
      return false;
    }
    const prevPool = [...prevPlayer.hand, ...prevPlayer.deck].map(card => card.instanceId).sort();
    const nextPool = [...nextPlayer.hand, ...nextPlayer.deck].map(card => card.instanceId).sort();
    if (prevPool.length !== nextPool.length || !prevPool.every((id, index) => id === nextPool[index])) {
      return false;
    }
  }

  return true;
}

export function isLegalGameStateSync(previous: GameState, incoming: GameState, senderPlayerId: string): boolean {
  if (previous.winnerId) return false;
  if (incoming.winnerId !== undefined && !incoming.players[incoming.winnerId]) return false;
  if (incoming.holdPriorityPlayerIds !== undefined && (
    !Array.isArray(incoming.holdPriorityPlayerIds) ||
    incoming.holdPriorityPlayerIds.some(id => typeof id !== 'string' || !incoming.players[id])
  )) return false;
  if (!isGameStateValidForSync(incoming) || incoming.id !== previous.id || incoming.mode !== previous.mode || incoming.ruleMode !== previous.ruleMode ||
    !isEliminationSafePlayerOrder(previous, incoming) ||
    Object.keys(incoming.players).sort().join('|') !== Object.keys(previous.players).sort().join('|') ||
    Object.entries(previous.players).some(([id, player]) => incoming.players[id]?.seat !== player.seat)) return false;
  // Phase 9.5: AI-compiled continuous registrations anchor auras to ACTIVE field
  // zones only. A registration on a card in a private zone (hand/deck/LIFE/Hell/
  // dark dimension) has no legal source and must fail closed.
  for (const player of Object.values(incoming.players)) {
    for (const zone of ['deck', 'hand', 'lifeDeck', 'hell', 'darkDimension'] as const) {
      if (player[zone].some(card =>
        card.aiCompiledContinuousEffects?.length ||
        card.aiActivatedClausesThisTurn?.length ||
        card.attachedInstances.some(attached =>
          attached.aiCompiledContinuousEffects?.length || attached.aiActivatedClausesThisTurn?.length))) return false;
    }
  }
  if (previous.pendingMulliganPlayerId) {
    return isLegalMulliganSync(previous, incoming, senderPlayerId);
  }
  if (incoming.pendingMulliganPlayerId ||
    (incoming.mulliganCompletedPlayerIds?.length ?? 0) !== (previous.mulliganCompletedPlayerIds?.length ?? 0)) {
    return false;
  }
  const activePlayerId = previous.playerOrder[previous.currentTurnPlayerIndex];
  if (!activePlayerId || senderPlayerId !== activePlayerId || previous.pendingEndPhaseDiscardPlayerId || previous.pendingDeckChoice || previous.pendingHellChoice || previous.pendingModalChoice || previous.pendingTopDeckGuess || previous.pendingDeckSearchVerification || previous.pendingExitPrevention || previous.pendingDestructionReplacement) return false;
  const outgoingPlayer = previous.players[activePlayerId];
  const incomingOutgoingPlayer = incoming.players[activePlayerId];
  const completedDrawPhase = previous.currentPhase === 'DRAW' && incoming.currentPhase === 'MAIN' &&
    incoming.currentTurnPlayerIndex === previous.currentTurnPlayerIndex && incoming.turnNumber === previous.turnNumber;
  if (completedDrawPhase) {
    if (Object.values(incoming.players).some(player => player.usedMagicTypesThisTurn.size !== 0)) return false;
  } else {
    for (const [playerId, player] of Object.entries(previous.players)) {
      const nextUsedTypes = incoming.players[playerId].usedMagicTypesThisTurn;
      if ([...player.usedMagicTypesThisTurn].some(type => !nextUsedTypes.has(type))) return false;
      if (playerId !== activePlayerId && [...nextUsedTypes].some(type => !player.usedMagicTypesThisTurn.has(type))) return false;
    }
  }
  const hasAttached = (card: CardInstance, instanceId: string): boolean =>
    card.attachedInstances.some(attached => attached.instanceId === instanceId || hasAttached(attached, instanceId));
  const attachedToField = (instanceId: string) => incomingOutgoingPlayer.avatarZone.some(avatar => hasAttached(avatar, instanceId));
  const activeInstances = collectPlayerCardInstances(incomingOutgoingPlayer);
  const playedMagicCards: CardInstance[] = [];
  for (const card of outgoingPlayer.hand) {
    if (incomingOutgoingPlayer.hand.some(item => item.instanceId === card.instanceId) || card.card.type !== 'Magic') continue;
    const enteredMagicZone = incomingOutgoingPlayer.magicZone.some(item => item.instanceId === card.instanceId);
    const enteredLandZone = incoming.landMagicZone?.instanceId === card.instanceId;
    const becameAttached = attachedToField(card.instanceId);
    if (!enteredMagicZone && !enteredLandZone && !becameAttached) continue;
    playedMagicCards.push(card);
    const printedType = card.card.subtype ?? 'Normal';
    const treatedAsReact = printedType === 'Normal' && previous.currentPhase === 'BATTLE' && isNormalMagicTreatedAsReact(card.card);
    const effectiveType = treatedAsReact ? 'React' : printedType;
    if (previous.players[activePlayerId].usedMagicTypesThisTurn.has(effectiveType) ||
      !incomingOutgoingPlayer.usedMagicTypesThisTurn.has(effectiveType)) return false;
    const stagedForResolveMagic =
      enteredMagicZone &&
      incoming.reactionWindow?.pendingAction?.type === 'RESOLVE_MAGIC' &&
      incoming.reactionWindow.pendingAction.sourceCard.instanceId === card.instanceId;
    if (printedType === 'Land' && !enteredLandZone && !stagedForResolveMagic) return false;
    if (printedType === 'Modification' && !becameAttached && !stagedForResolveMagic) return false;
    if (printedType !== 'Land' && printedType !== 'Modification' && !enteredMagicZone && !becameAttached) return false;
    if (enteredLandZone && card.card.subtype !== 'Land') return false;
    if (!enteredLandZone && !activeInstances.some(item => item.instanceId === card.instanceId)) return false;
  }
  // Hidden-information guard: a guest may only introduce a private Deck/Hell choice it authored,
  // and a choice over another player's zone must be backed by a Magic card played in this same sync.
  const deckChoicePending = incoming.pendingDeckChoice;
  const hellChoicePending = incoming.pendingHellChoice;
  const modalChoicePending = incoming.pendingModalChoice;
  const topGuessPending = incoming.pendingTopDeckGuess;
  if (deckChoicePending && (deckChoicePending.actorId !== senderPlayerId || deckChoicePending.authorizedViewerId !== senderPlayerId)) return false;
  if (hellChoicePending && (hellChoicePending.actorId !== senderPlayerId || hellChoicePending.authorizedViewerId !== senderPlayerId)) return false;
  const isOpponentHandRevealModal =
    modalChoicePending?.kind === 'OPPONENT_HAND_REVEAL_TO_DECK_TOP' &&
    modalChoicePending.actorId === senderPlayerId &&
    modalChoicePending.playerId !== senderPlayerId &&
    modalChoicePending.authorizedViewerId === modalChoicePending.playerId;
  if (
    modalChoicePending &&
    (
      (!isOpponentHandRevealModal &&
        (modalChoicePending.actorId !== senderPlayerId ||
          modalChoicePending.authorizedViewerId !== senderPlayerId ||
          modalChoicePending.playerId !== senderPlayerId)) ||
      !modalChoicePending.options.some(opt => opt.legal)
    )
  ) return false;
  if (topGuessPending && (topGuessPending.actorId !== senderPlayerId || topGuessPending.casterPlayerId !== senderPlayerId || !Number.isSafeInteger(topGuessPending.expectedRevision) || !Array.isArray(topGuessPending.allowedGuesses) || topGuessPending.allowedGuesses.length === 0)) return false;
  if (incoming.pendingHandReveal &&
    incoming.pendingHandReveal.id !== previous.pendingHandReveal?.id &&
    incoming.pendingHandReveal.viewerId !== senderPlayerId) return false;
  const needsPlayedSource = (deckChoicePending && deckChoicePending.deckOwnerId !== senderPlayerId) ||
    (hellChoicePending && hellChoicePending.playerId !== senderPlayerId);
  if (needsPlayedSource) {
    const hasMagicSource = playedMagicCards.some(card => parseCardText(card.card).clauses.some(clause => clause.effects.some(effect =>
      deckChoicePending
        ? effect.kind === 'search_deck_to_hand' || effect.kind === 'scout_cards'
        : effect.kind === 'recover_from_hell' || effect.kind === 'summon_from_hell'
    )));
    const hasFieldHellSource = !!hellChoicePending &&
      [
        ...incomingOutgoingPlayer.constructZone,
        ...incomingOutgoingPlayer.avatarZone,
        ...incomingOutgoingPlayer.magicZone,
        ...(incoming.landMagicZone && incoming.landMagicZone.controllerId === senderPlayerId ? [incoming.landMagicZone] : [])
      ]
        .some(card => parseCardText(card.card).clauses.some(clause =>
          clause.timing.mode === 'ACTIVATED' &&
          clause.effects.some(effect => effect.kind === 'recover_from_hell' && effect.fromOpponentHell)));
    if (!hasMagicSource && !hasFieldHellSource) return false;
  }
  if (incoming.pendingEndPhaseDiscardPlayerId) {
    // Guest views redact hidden zones (LIFE, and opponents' deck/hand), so the guest's state is never
    // byte-equal to the Host's canonical state there. Compare only counts for those hidden zones;
    // otherwise the Host rejects every guest discard-selection SYNC and the prompt stalls.
    const withoutDiscardMetadata = (state: GameState) => Object.fromEntries(Object.entries(state).filter(([key]) =>
      !['pendingEndPhaseDiscardPlayerId', 'pendingEndPhaseDiscardRevision', 'stateRevision', 'holdPriorityPlayerIds'].includes(key)
    ).map(([key, value]) => key === 'players'
      ? [key, Object.fromEntries(Object.entries(state.players).map(([id, player]) =>
          [id, id === senderPlayerId
            ? { ...player, lifeDeck: player.lifeDeck.length }
            : { ...player, deck: player.deck.length, hand: player.hand.length, lifeDeck: player.lifeDeck.length }]))]
      : [key, value]));
    const expectedRevision = (previous.stateRevision ?? 0) + 1;
    if (incoming.pendingEndPhaseDiscardPlayerId !== activePlayerId || previous.currentPhase !== 'END' || incoming.currentPhase !== 'END' ||
      incoming.stateRevision !== expectedRevision || incoming.pendingEndPhaseDiscardRevision !== expectedRevision ||
      JSON.stringify(withoutDiscardMetadata(previous)) !== JSON.stringify(withoutDiscardMetadata(incoming))) return false;
  }
  const endedTurn = incoming.currentTurnPlayerIndex !== previous.currentTurnPlayerIndex || incoming.turnNumber !== previous.turnNumber;
  if (previous.currentPhase === 'END' && endedTurn && outgoingPlayer.hand.length > 7) {
    const removedCards = outgoingPlayer.hand.filter(card => !incomingOutgoingPlayer?.hand.some(next => next.instanceId === card.instanceId));
    const removedIds = removedCards.map(card => card.instanceId);
    const cardsInHell = Object.values(incoming.players).flatMap(player => player.hell);
    if (incomingOutgoingPlayer?.hand.length !== 7 || removedIds.length !== outgoingPlayer.hand.length - 7 || removedCards.some(card =>
      !cardsInHell.some(moved =>
        moved.instanceId === card.instanceId &&
        moved.ownerId === card.ownerId &&
        moved.controllerId === (card.originalOwnerId ?? card.ownerId)
      )
    )) return false;
  }
  const firstPlayerFirstTurn = previous.turnNumber === 1 && activePlayerId === previous.playerOrder[0];
  const adMuaRoundOneLock = previous.mode === 'AD_MUA' && previous.turnNumber <= Object.keys(previous.players).length;
  if (previous.currentPhase === 'MAIN' && (firstPlayerFirstTurn || adMuaRoundOneLock) && incoming.currentPhase === 'BATTLE') return false;
  return true;
}

/**
 * Human-readable diagnostic for why the Host rejected a Guest SYNC packet so
 * the Host always replies with an explicit ACTION_REJECTED reason instead of a
 * silent rollback. Returns null when the transition is legal.
 */
export function diagnoseGameStateSyncRejection(
  previous: GameState,
  incoming: GameState,
  senderPlayerId: string
): string | null {
  if (previous.reactionWindow) {
    return 'มี Reaction Window เปิดค้างอยู่ — กรุณาตัดสินใจใน Reaction Window ก่อน';
  }
  const structuralError = validateGameState(incoming);
  if (structuralError !== null) {
    return `สถานะกระดานไม่ถูกต้องตามกฎ (${structuralError})`;
  }
  if (!everyAiContinuousRegistrationWellFormed(incoming)) {
    return 'ข้อมูลความสามารถต่อเนื่องจากการซิงค์ไม่ถูกต้อง';
  }
  if (previous.winnerId) {
    return 'เกมนี้จบลงแล้ว';
  }
  for (const player of Object.values(incoming.players)) {
    for (const zone of ['deck', 'hand', 'lifeDeck', 'hell', 'darkDimension'] as const) {
      if (player[zone].some(card =>
        card.aiCompiledContinuousEffects?.length ||
        card.aiActivatedClausesThisTurn?.length ||
        card.attachedInstances.some(attached =>
          attached.aiCompiledContinuousEffects?.length || attached.aiActivatedClausesThisTurn?.length))) {
        return `พบสถานะเอฟเฟกต์สนามค้างอยู่ในโซน ${zone}`;
      }
    }
  }
  if (previous.pendingMulliganPlayerId && previous.pendingMulliganPlayerId !== senderPlayerId) {
    return 'กำลังรอผู้เล่นคนอื่นเปลี่ยนมือเทิร์นแรก (Mulligan)';
  }
  const activePlayerId = previous.playerOrder[previous.currentTurnPlayerIndex];
  if (!previous.pendingMulliganPlayerId && senderPlayerId !== activePlayerId) {
    return 'ยังไม่ถึงเทิร์นของคุณ';
  }
  if (
    previous.pendingEndPhaseDiscardPlayerId ||
    previous.pendingDeckChoice ||
    previous.pendingHellChoice ||
    previous.pendingModalChoice ||
    previous.pendingTopDeckGuess ||
    previous.pendingDeckSearchVerification ||
    previous.pendingExitPrevention ||
    previous.pendingDestructionReplacement
  ) {
    return 'มีหน้าต่างเลือกเอฟเฟกต์ที่ยังรอการยืนยันอยู่';
  }
  if (!isLegalGameStateSync(previous, incoming, senderPlayerId)) {
    return 'การกระทำนี้ไม่สอดคล้องกับสถานะล่าสุดของโฮสต์ — ซิงค์สถานะล่าสุดกลับให้แล้ว';
  }
  return null;
}

export type GuestPlayerAction =
  | {
      kind: 'DRAW_PHASE';
      actionId: string;
      playerId: string;
    }
  | {
      kind: 'SUMMON_AVATAR';
      actionId: string;
      playerId: string;
      cardInstanceId: string;
      discardInstanceIds: string[];
      slotIndex: number;
      paidCost: boolean;
    }
  | {
      kind: 'PLAY_CONSTRUCT';
      actionId: string;
      playerId: string;
      cardInstanceId: string;
      discardInstanceIds: string[];
      paidCost: boolean;
    }
  | {
      kind: 'ADVANCE_PHASE';
      actionId: string;
      playerId: string;
    }
  | {
      kind: 'ACTIVATE_ABILITY';
      actionId: string;
      playerId: string;
      cardInstanceId: string;
      abilityIndex: number;
      costInstanceIds?: string[];
      targetInstanceIds?: string[];
    };

export interface AuthoritativeGuestActionSuccess {
  ok: true;
  state: GameState;
  winnerId?: string;
  logs: string[];
  duplicate?: boolean;
  /** True when SUMMON_AVATAR succeeded and the summoned card has a targeted on-summon ability awaiting Guest target selection. */
  awaitingTargetSelectionCardId?: string;
}

export interface AuthoritativeGuestActionFailure {
  ok: false;
  reason: string;
}

export type AuthoritativeGuestActionResult =
  | AuthoritativeGuestActionSuccess
  | AuthoritativeGuestActionFailure;

function appendActionLogs(state: GameState, descriptions: string[], type: string, actorId: string): GameState {
  if (descriptions.length === 0) return state;
  return {
    ...state,
    eventLog: [
      ...state.eventLog,
      ...descriptions.map(description => ({
        timestamp: Date.now(),
        type,
        description,
        actorId
      }))
    ]
  };
}

function recordProcessedActionId(state: GameState, actionId: string): GameState {
  const existing = state.processedCommandIds ?? [];
  if (existing.includes(actionId)) return state;
  return {
    ...state,
    processedCommandIds: [...existing, actionId].slice(-128)
  };
}

function stripPrivateZoneTransientFlags(card: CardInstance): CardInstance {
  return {
    ...card,
    isRested: false,
    layerModifiers: [],
    aiCompiledContinuousEffects: undefined,
    aiActivatedClausesThisTurn: undefined
  };
}

/**
 * Host-authoritative executor for core Guest actions (DRAW_PHASE, SUMMON_AVATAR,
 * PLAY_CONSTRUCT, ADVANCE_PHASE). Validates turn ownership, phase, zone capacity,
 * and GEM costs against the Host's canonical state before committing so Guest
 * moves never silently roll back.
 */
export function executeAuthoritativeGuestAction(
  state: GameState,
  action: GuestPlayerAction,
  authenticatedPlayerId: string
): AuthoritativeGuestActionResult {
  if (!authenticatedPlayerId || action.playerId !== authenticatedPlayerId) {
    return { ok: false, reason: 'ไม่สามารถยืนยันตัวตนผู้เล่นของการกระทำนี้ได้' };
  }
  if (!action.actionId || action.actionId.length > 128) {
    return { ok: false, reason: 'รหัสคำสั่งไม่ถูกต้อง' };
  }
  if ((state.processedCommandIds ?? []).includes(action.actionId)) {
    return { ok: true, state, duplicate: true, logs: [] };
  }
  if (state.winnerId) {
    return { ok: false, reason: 'เกมนี้จบลงแล้ว' };
  }
  if (state.pendingMulliganPlayerId) {
    return { ok: false, reason: 'ต้องเปลี่ยนมือเทิร์นแรก (Mulligan) ให้เสร็จก่อน' };
  }
  if (state.reactionWindow) {
    return { ok: false, reason: 'มี Reaction Window เปิดอยู่ กรุณารอหรือตัดสินใจก่อน' };
  }
  if (
    state.pendingEndPhaseDiscardPlayerId ||
    state.pendingDeckChoice ||
    state.pendingHellChoice ||
    state.pendingModalChoice ||
    state.pendingTopDeckGuess ||
    state.pendingDeckSearchVerification ||
    state.pendingExitPrevention ||
    state.pendingDestructionReplacement ||
    state.pendingManualOverride
  ) {
    return { ok: false, reason: 'มีหน้าต่างเลือกเอฟเฟกต์ที่ยังรอการยืนยันอยู่' };
  }
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  if (activePlayerId !== authenticatedPlayerId) {
    return { ok: false, reason: 'ยังไม่ถึงเทิร์นของคุณ' };
  }
  const actor = state.players[authenticatedPlayerId];
  if (!actor) {
    return { ok: false, reason: 'ไม่พบข้อมูลผู้เล่นบนกระดาน' };
  }

  if (action.kind === 'DRAW_PHASE') {
    if (state.currentPhase !== 'DRAW') {
      return { ok: false, reason: 'จั่วการ์ดได้เฉพาะใน Draw Phase เท่านั้น' };
    }
    let nextState = recomputeContinuousAuras(executeDrawPhase(state));
    const deckOut = eliminateDeckedOutPlayers(nextState, 'การ์ดในเด็คหมดและถูกกำจัดออกจากเกม');
    nextState = recordProcessedActionId(deckOut.state, action.actionId);
    const logs = deckOut.eliminatedIds.includes(authenticatedPlayerId)
      ? ['การ์ดในเด็คหมดแล้ว — ถูกกำจัดออกจากเกม']
      : ['จั่วการ์ดและตื่น Avatar ทั้งหมดแล้ว — เข้าสู่ Main Phase'];
    return {
      ok: true,
      state: nextState,
      ...(deckOut.winnerId ? { winnerId: deckOut.winnerId } : {}),
      logs
    };
  }

  if (action.kind === 'SUMMON_AVATAR') {
    if (state.currentPhase !== 'MAIN') {
      return { ok: false, reason: 'อัญเชิญ Avatar ได้เฉพาะใน Main Phase เท่านั้น' };
    }
    const handCard = actor.hand.find(c => c.instanceId === action.cardInstanceId);
    if (!handCard || handCard.card.type !== 'Avatar') {
      return { ok: false, reason: 'ไม่พบการ์ด Avatar ที่เลือกอยู่บนมือของคุณ' };
    }
    if ((state.ruleMode ?? 'HYBRID') === 'AUTO_STRICT' && classifyCard(handCard.card).status !== 'VERIFIED_WORKING') {
      return { ok: false, reason: 'โหมด Auto-Strict: การ์ดนี้ยังไม่รองรับการเล่นอัตโนมัติ' };
    }
    if (validateAvatarZone({ avatarZone: [...actor.avatarZone, handCard] })) {
      return { ok: false, reason: 'Avatar Zone เต็มหรือมีชนิดการ์ดไม่ถูกต้องตามกฎ' };
    }
    const requiredCost = getEffectiveCost(state, authenticatedPlayerId, handCard);
    const requiresGemPayment = requiredCost > 0;
    const gemValidation = requiresGemPayment && action.paidCost
      ? validateGemPayment(actor.hand, handCard, action.discardInstanceIds, requiredCost, {
          colorlessGemInstanceIds: getColorlessGemInstanceIds(state, authenticatedPlayerId, actor.hand)
        })
      : null;
    if (
      (requiresGemPayment && (!action.paidCost || !gemValidation?.valid)) ||
      (!requiresGemPayment && action.discardInstanceIds.length > 0)
    ) {
      return { ok: false, reason: 'GEM ที่เลือกจ่าย Cost ไม่ถูกต้องหรือไม่เพียงพอ' };
    }
    const effectiveDiscardIds = gemValidation?.effectiveSelectedIds ?? action.discardInstanceIds;
    const placed = insertAvatarAtSlot(actor, handCard, action.slotIndex);
    if (!placed.ok) {
      return { ok: false, reason: placed.reason ?? 'ตำแหน่งช่อง Avatar ที่เลือกไม่ถูกต้อง' };
    }
    const discardedCards = actor.hand
      .filter(c => effectiveDiscardIds.includes(c.instanceId))
      .map(stripPrivateZoneTransientFlags);
    const remainingHand = actor.hand.filter(
      c => c.instanceId !== handCard.instanceId && !effectiveDiscardIds.includes(c.instanceId)
    );
    const summoned: CardInstance = { ...handCard, isFaceUp: true, isRested: false };
    const updatedActor = {
      ...actor,
      hand: remainingHand,
      hell: [...actor.hell, ...discardedCards],
      avatarZone: placed.avatarZone.map(card => (card.instanceId === handCard.instanceId ? summoned : card)),
      summonedAvatarNamesThisTurn: [...(actor.summonedAvatarNamesThisTurn ?? []), handCard.card.name]
    };
    let nextState: GameState = {
      ...state,
      players: { ...state.players, [authenticatedPlayerId]: updatedActor }
    };
    nextState = recomputeContinuousAuras(nextState);
    const summonHook = applySummonCostHooks(nextState, authenticatedPlayerId, discardedCards, summoned);
    nextState = summonHook.state;
    const summonLogs = [
      `${actor.name} อัญเชิญ Avatar "${handCard.card.name}" ลงช่องที่ ${action.slotIndex}${discardedCards.length > 0 ? ` (จ่าย Cost ${discardedCards.length} ใบ)` : ''}`,
      ...summonHook.logs
    ];
    nextState = appendActionLogs(nextState, summonLogs, 'CARD_SUMMONED', authenticatedPlayerId);

    const parsed = parseCardAbility(summoned.card);
    const hasSummonTrigger = (action.paidCost && parsed.hasJuti) || hasOnSummonAutoAbility(summoned.card);
    if (nextState.pendingDeckChoice && hasSummonTrigger && !parsed.needsTargetAvatar) {
      const existingCont = nextState.pendingChoiceContinuation;
      nextState = {
        ...nextState,
        pendingChoiceContinuation: existingCont?.kind === 'POST_SUMMON_COST_FOLLOWUP'
          ? {
              ...existingCont,
              deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost: action.paidCost }
            }
          : {
              kind: 'POST_SUMMON_COST_FOLLOWUP',
              actorId: authenticatedPlayerId,
              playerId: authenticatedPlayerId,
              deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost: action.paidCost }
            }
      };
      nextState = recordProcessedActionId(nextState, action.actionId);
      return { ok: true, state: nextState, logs: summonLogs };
    }

    // Host evaluates Smart Auto-Pass canonically (has full knowledge of all hands & holdPriorityPlayerIds).
    const withWindow = openReactionWindow(
      nextState,
      {
        type: 'AVATAR_SUMMONED',
        actorId: authenticatedPlayerId,
        targetInstanceId: summoned.instanceId,
        targetCardName: summoned.card.name,
        sourceCardName: summoned.card.name
      },
      hasSummonTrigger
        ? { type: 'SUMMON_JUTI', actorId: authenticatedPlayerId, sourceCard: summoned, paidCost: action.paidCost }
        : undefined
    );
    if (withWindow !== nextState) {
      nextState = recordProcessedActionId(withWindow, action.actionId);
      return { ok: true, state: nextState, logs: summonLogs };
    }

    if (hasSummonTrigger) {
      if (parsed.needsTargetAvatar) {
        nextState = recordProcessedActionId(nextState, action.actionId);
        return {
          ok: true,
          state: nextState,
          logs: summonLogs,
          awaitingTargetSelectionCardId: summoned.instanceId
        };
      }
      const res = executeCardAbility(nextState, authenticatedPlayerId, summoned, 'SUMMON_JUTI');
      nextState = appendActionLogs(res.state, res.logs, 'ABILITY', authenticatedPlayerId);
      summonLogs.push(...res.logs);
    }

    const deckOut = eliminateDeckedOutPlayers(nextState, 'การ์ดในเด็คหมดและถูกกำจัดออกจากเกม');
    nextState = recordProcessedActionId(deckOut.state, action.actionId);
    return {
      ok: true,
      state: nextState,
      ...(deckOut.winnerId ? { winnerId: deckOut.winnerId } : {}),
      logs: summonLogs
    };
  }

  if (action.kind === 'PLAY_CONSTRUCT') {
    if (state.currentPhase !== 'MAIN') {
      return { ok: false, reason: 'วาง Construct ได้เฉพาะใน Main Phase เท่านั้น' };
    }
    const handCard = actor.hand.find(c => c.instanceId === action.cardInstanceId);
    if (!handCard || handCard.card.type !== 'Construct') {
      return { ok: false, reason: 'ไม่พบการ์ด Construct ที่เลือกอยู่บนมือของคุณ' };
    }
    if ((state.ruleMode ?? 'HYBRID') === 'AUTO_STRICT' && classifyCard(handCard.card).status !== 'VERIFIED_WORKING') {
      return { ok: false, reason: 'โหมด Auto-Strict: การ์ดนี้ยังไม่รองรับการเล่นอัตโนมัติ' };
    }
    if (actor.constructZone.length >= 3) {
      return { ok: false, reason: 'Construct Zone เต็มแล้ว (สูงสุด 3 ใบ)' };
    }
    if (actor.constructZone.some(card => card.card.name === handCard.card.name)) {
      return { ok: false, reason: 'ห้ามมี Construct ชื่อซ้ำกันใน Zone ของผู้เล่นคนเดียวกัน' };
    }
    const requiredCost = getEffectiveCost(state, authenticatedPlayerId, handCard);
    const requiresGemPayment = requiredCost > 0;
    const gemValidation = requiresGemPayment && action.paidCost
      ? validateGemPayment(actor.hand, handCard, action.discardInstanceIds, requiredCost, {
          colorlessGemInstanceIds: getColorlessGemInstanceIds(state, authenticatedPlayerId, actor.hand)
        })
      : null;
    if (
      (requiresGemPayment && (!action.paidCost || !gemValidation?.valid)) ||
      (!requiresGemPayment && action.discardInstanceIds.length > 0)
    ) {
      return { ok: false, reason: 'GEM ที่เลือกจ่าย Cost ไม่ถูกต้องหรือไม่เพียงพอ' };
    }
    const effectiveDiscardIds = gemValidation?.effectiveSelectedIds ?? action.discardInstanceIds;
    const discardedCards = actor.hand
      .filter(c => effectiveDiscardIds.includes(c.instanceId))
      .map(stripPrivateZoneTransientFlags);
    const remainingHand = actor.hand.filter(
      c => c.instanceId !== handCard.instanceId && !effectiveDiscardIds.includes(c.instanceId)
    );
    const movement = moveCardBetweenZones(state, {
      instanceId: handCard.instanceId,
      actorId: authenticatedPlayerId,
      destination: 'constructZone',
      destinationPlayerId: authenticatedPlayerId
    });
    if (!movement.ok) {
      return { ok: false, reason: movement.reason ?? 'วาง Construct ไม่สำเร็จ' };
    }
    const movedPlayer = movement.state.players[authenticatedPlayerId];
    let nextState: GameState = {
      ...movement.state,
      players: {
        ...movement.state.players,
        [authenticatedPlayerId]: {
          ...movedPlayer,
          hand: remainingHand,
          hell: [...actor.hell, ...discardedCards]
        }
      }
    };
    nextState = recomputeContinuousAuras(nextState);
    const enteredEvent = [...(nextState.gameEvents ?? [])].reverse().find(
      entry => entry.event.type === 'CONSTRUCT_ENTERED' && entry.event.instanceId === handCard.instanceId
    )?.event;
    if (enteredEvent) {
      nextState = dispatchTriggersForEvent(nextState, enteredEvent);
    }
    const logs = [`${actor.name} วาง Construct "${handCard.card.name}" ลงใน Construct Zone`];
    nextState = appendActionLogs(nextState, logs, 'CONSTRUCT', authenticatedPlayerId);
    nextState = recordProcessedActionId(nextState, action.actionId);
    return { ok: true, state: nextState, logs };
  }

  if (action.kind === 'ADVANCE_PHASE') {
    if (state.currentPhase === 'DRAW') {
      return { ok: false, reason: 'ต้องจั่วการ์ดใน Draw Phase ก่อนเปลี่ยน Phase' };
    }
    if (state.currentPhase === 'BATTLE' && state.battleContext?.targetType === 'PENDING') {
      return { ok: false, reason: 'การโจมตีที่ประกาศแล้วต้องเลือกเป้าหมายให้เสร็จก่อนจบ Battle Phase' };
    }
    const nextPhase = state.currentPhase === 'MAIN'
      ? nextPhaseAfterMain(state, authenticatedPlayerId)
      : state.currentPhase === 'BATTLE'
        ? 'END'
        : 'DRAW';
    const withWindow = openReactionWindow(
      state,
      { type: 'BEFORE_PHASE_CHANGE', actorId: authenticatedPlayerId, nextPhase },
      { type: 'ADVANCE_PHASE', actorId: authenticatedPlayerId, nextPhase }
    );
    if (withWindow !== state) {
      return {
        ok: true,
        state: recordProcessedActionId(withWindow, action.actionId),
        logs: ['ก่อนเปลี่ยน Phase — เปิด Reaction Window ตามลำดับสิทธิ์']
      };
    }
    if (state.currentPhase === 'MAIN') {
      const skipsBattle = nextPhase === 'END';
      const skipLog = isAdMuaFirstRoundAttackLocked(state)
        ? `${actor.name} ข้าม Battle Phase ในรอบที่ 1 (โหมดอัดมั่ว)`
        : `${actor.name} ข้าม Battle Phase ในเทิร์นแรก`;
      const logLine = skipsBattle ? skipLog : `${actor.name} เข้าสู่ Battle Phase`;
      const nextState = recordProcessedActionId(
        appendActionLogs(transitionGamePhase(state, authenticatedPlayerId, nextPhase), [logLine], 'PHASE_CHANGE', authenticatedPlayerId),
        action.actionId
      );
      return { ok: true, state: nextState, logs: [logLine] };
    }
    if (state.currentPhase === 'BATTLE') {
      const logLine = `${actor.name} เข้าสู่ End Phase`;
      const nextState = recordProcessedActionId(
        appendActionLogs(transitionGamePhase(state, authenticatedPlayerId, 'END'), [logLine], 'PHASE_CHANGE', authenticatedPlayerId),
        action.actionId
      );
      return { ok: true, state: nextState, logs: [logLine] };
    }
    if (actor.hand.length > 7) {
      const discardState = beginEndPhaseDiscard(state, authenticatedPlayerId);
      if (!discardState.ok) {
        return { ok: false, reason: discardState.reason ?? 'เริ่มการเลือกการ์ดทิ้งไม่สำเร็จ' };
      }
      return {
        ok: true,
        state: recordProcessedActionId(discardState.state, action.actionId),
        logs: [`เลือกการ์ด ${actor.hand.length - 7} ใบเพื่อทิ้งก่อนจบเทิร์น`]
      };
    }
    const handedOff = finishEndPhaseTurn(state);
    const nextPlayerId = handedOff.playerOrder[handedOff.currentTurnPlayerIndex];
    const nextPlayerName = handedOff.players[nextPlayerId]?.name ?? nextPlayerId;
    const logLine = `จบเทิร์นของ ${actor.name} — เริ่มเทิร์นของ ${nextPlayerName}`;
    const nextState = recordProcessedActionId(
      appendActionLogs(handedOff, [logLine], 'TURN_CHANGE', authenticatedPlayerId),
      action.actionId
    );
    return { ok: true, state: nextState, logs: [logLine] };
  }

  if (action.kind === 'ACTIVATE_ABILITY') {
    const ownPools = [
      ...actor.avatarZone,
      ...actor.constructZone,
      ...actor.magicZone,
      ...actor.hand,
      ...actor.hell,
      ...actor.darkDimension,
      ...(state.landMagicZone && state.landMagicZone.controllerId === authenticatedPlayerId ? [state.landMagicZone] : [])
    ];
    const sourceCard = ownPools.find(c => c.instanceId === action.cardInstanceId);
    if (!sourceCard) {
      return { ok: false, reason: 'ไม่พบการ์ดที่ต้องการสั่งใช้ความสามารถ' };
    }
    if ((state.ruleMode ?? 'HYBRID') === 'AUTO_STRICT' && classifyCard(sourceCard.card).status !== 'VERIFIED_WORKING') {
      return { ok: false, reason: 'โหมด Auto-Strict: การ์ดนี้ยังไม่รองรับการเล่นอัตโนมัติ' };
    }
    const cardLabel = sourceCard.nameOverride ?? sourceCard.card.name;
    const bindings = {
      ...(action.costInstanceIds?.length ? { costInstanceIds: action.costInstanceIds } : {}),
      ...(action.targetInstanceIds?.length ? { targetInstanceIds: action.targetInstanceIds } : {})
    };
    const withWindow = openReactionWindow(
      state,
      {
        type: 'ABILITY_USED',
        actorId: authenticatedPlayerId,
        sourceCardName: cardLabel,
        sourceInstanceId: sourceCard.instanceId
      },
      {
        type: 'RESOLVE_ABILITY',
        actorId: authenticatedPlayerId,
        sourceCard,
        abilityTrigger: 'CARD_TEXT_ACTIVATE',
        abilityIndex: action.abilityIndex,
        ...bindings
      }
    );
    if (withWindow !== state) {
      return {
        ok: true,
        state: recordProcessedActionId(withWindow, action.actionId),
        logs: [`สั่งใช้ความสามารถ "${cardLabel}" — เปิด Reaction Window`]
      };
    }
    const res = activateRegisteredCardTextAbility(state, sourceCard.instanceId, action.abilityIndex, {
      actorId: authenticatedPlayerId,
      ...bindings
    });
    if (!res.ok) {
      return { ok: false, reason: res.reason ?? 'ไม่สามารถสั่งใช้ความสามารถได้' };
    }
    const logs = [`⚡ ${actor.name} สั่งใช้ความสามารถของ "${cardLabel}"`];
    let nextState = appendActionLogs(recomputeContinuousAuras(res.state), logs, 'ABILITY', authenticatedPlayerId);
    const deckOut = eliminateDeckedOutPlayers(nextState, 'การ์ดในเด็คหมดและถูกกำจัดออกจากเกม');
    nextState = recordProcessedActionId(deckOut.state, action.actionId);
    return {
      ok: true,
      state: nextState,
      ...(deckOut.winnerId ? { winnerId: deckOut.winnerId } : {}),
      logs
    };
  }

  return { ok: false, reason: 'ไม่รองรับคำสั่งผู้เล่นประเภทนี้' };
}

export const GUEST_ACTION_TIMEOUT_MS = 3000;

export interface GuestSyncTracker {
  lastConfirmedVersion: number;
  pendingActionId: string | null;
  pendingActionSentAt: number | null;
}

export function createGuestSyncTracker(initialVersion = 0): GuestSyncTracker {
  return {
    lastConfirmedVersion: initialVersion,
    pendingActionId: null,
    pendingActionSentAt: null
  };
}

export function beginGuestPendingAction(
  tracker: GuestSyncTracker,
  actionId: string,
  now: number
): GuestSyncTracker {
  return {
    ...tracker,
    pendingActionId: actionId,
    pendingActionSentAt: now
  };
}

export function isGuestActionTimedOut(
  tracker: GuestSyncTracker,
  now: number,
  timeoutMs = GUEST_ACTION_TIMEOUT_MS
): boolean {
  return (
    tracker.pendingActionId !== null &&
    tracker.pendingActionSentAt !== null &&
    now - tracker.pendingActionSentAt >= timeoutMs
  );
}

export interface GuestSyncEvaluation {
  apply: boolean;
  reason: 'APPLIED' | 'STALE_VERSION' | 'PROTECTED_IN_FLIGHT_ACTION';
  clearedPending: boolean;
  tracker: GuestSyncTracker;
}

/**
 * Pure anti-rollback gate for Guest-side incoming SYNC / STATE_SYNC frames.
 * - Rejects any frame whose monotonic `stateVersion` is strictly lower than `lastConfirmedVersion`.
 * - Protects an in-flight `pendingActionId` (< 3s) from being rolled back by unrelated/older
 *   periodic syncs that have not yet acknowledged `lastAppliedActionId`.
 * - Always clears `pendingActionId` when the matching `lastAppliedActionId` or an explicit
 *   up-to-date `forceResync` arrives.
 */
export function evaluateIncomingGuestSync(
  tracker: GuestSyncTracker,
  incoming: { stateVersion?: number; lastAppliedActionId?: string; forceResync?: boolean },
  now: number,
  timeoutMs = GUEST_ACTION_TIMEOUT_MS
): GuestSyncEvaluation {
  const version = incoming.stateVersion;
  if (version !== undefined && version < tracker.lastConfirmedVersion) {
    return {
      apply: false,
      reason: 'STALE_VERSION',
      clearedPending: false,
      tracker
    };
  }

  const nextConfirmedVersion = version !== undefined
    ? Math.max(tracker.lastConfirmedVersion, version)
    : tracker.lastConfirmedVersion;

  if (tracker.pendingActionId !== null) {
    const confirmsPending = incoming.lastAppliedActionId === tracker.pendingActionId;
    const timedOut = isGuestActionTimedOut(tracker, now, timeoutMs);
    if (confirmsPending || incoming.forceResync || timedOut) {
      return {
        apply: true,
        reason: 'APPLIED',
        clearedPending: true,
        tracker: {
          lastConfirmedVersion: nextConfirmedVersion,
          pendingActionId: null,
          pendingActionSentAt: null
        }
      };
    }
    return {
      apply: false,
      reason: 'PROTECTED_IN_FLIGHT_ACTION',
      clearedPending: false,
      tracker
    };
  }

  return {
    apply: true,
    reason: 'APPLIED',
    clearedPending: false,
    tracker: {
      ...tracker,
      lastConfirmedVersion: nextConfirmedVersion
    }
  };
}

export function evaluateGuestActionRejected(
  tracker: GuestSyncTracker,
  rejection: { actionId: string; reason: string; stateVersion?: number }
): { apply: boolean; tracker: GuestSyncTracker } {
  if (rejection.stateVersion !== undefined && rejection.stateVersion < tracker.lastConfirmedVersion) {
    return { apply: false, tracker };
  }
  const nextVersion = rejection.stateVersion !== undefined
    ? Math.max(tracker.lastConfirmedVersion, rejection.stateVersion)
    : tracker.lastConfirmedVersion;
  return {
    apply: true,
    tracker: {
      lastConfirmedVersion: nextVersion,
      pendingActionId: tracker.pendingActionId === rejection.actionId ? null : tracker.pendingActionId,
      pendingActionSentAt: tracker.pendingActionId === rejection.actionId ? null : tracker.pendingActionSentAt
    }
  };
}

export type RoomMode = 'DUEL' | 'AD_MUA';

export interface PlayerSetup {
  name: string;
  mainDeck: Card[];
  lifeDeck: Card[];
}

export interface ReactionCommand {
  kind: 'PASS' | 'PLAY' | 'ACTIVATE_ABILITY' | 'PAY_COMBAT_KEYWORD';
  playerId: string;
  windowId: string;
  expectedRevision?: number;
  commandId?: string;
  cardInstanceId?: string;
  targetInstanceId?: string;
  /** BT12-065: Modification Magic detached from "ฮิมไลน์" to the bottom of Deck as reaction cost. */
  costAttachmentId?: string;
  /** BT10-063: Own "มะม่วง" {ต้นไม้} Avatar destroyed on Avatar Zone as reaction cost. */
  costAvatarId?: string;
  /** Reactive hand/field activated ability fields (e.g. BT09-032, RM01-021, BT11-024). */
  abilityIndex?: number;
  costInstanceIds?: string[];
  targetInstanceIds?: string[];
  /** Combat keyword helper paid during ATTACK_DECLARED reaction priority (สามัคคี / แทงหลัง). */
  combatKeyword?: 'สามัคคี' | 'แทงหลัง';
}

export interface EndPhaseDiscardCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedInstanceIds: string[];
}

export interface ExitPreventionCommand {
  kind: 'USE_EXIT_PREVENTION' | 'DECLINE_EXIT_PREVENTION';
  playerId: string;
  commandId: string;
  expectedRevision: number;
  sourceCardId?: string;
}

export interface DestructionReplacementCommand {
  kind: 'USE_DESTRUCTION_REPLACEMENT' | 'DECLINE_DESTRUCTION_REPLACEMENT';
  playerId: string;
  commandId: string;
  expectedRevision: number;
  substituteInstanceId?: string;
  /** Optional wake choice for BT12-014 EQUIP_FROM_HELL_REPLACEMENT. */
  wakeTarget?: boolean;
}

export interface DeckChoiceCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedInstanceIds: string[];
  topOrderIds?: string[];
  bottomOrderIds?: string[];
}

export interface HellChoiceCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedInstanceIds: string[];
}

export interface ModalChoiceCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  selectedOptionIndex: number;
}

export interface TopDeckGuessCommand {
  playerId: string;
  commandId: string;
  expectedRevision: number;
  declaredGuess: import('./types').TopDeckGuessType;
}

export interface ManualOverrideCommand {
  kind: 'SUBMIT_MANUAL_OVERRIDE' | 'APPROVE_MANUAL_OVERRIDE' | 'REJECT_MANUAL_OVERRIDE';
  playerId: string;
  commandId: string;
  expectedRevision: number;
  action?: ManualOverrideAction;
  /** Phase 8: multi-step queue for one card's effect; applied all-or-nothing after approval. */
  actions?: ManualOverrideAction[];
  context?: ManualOverrideContext;
}

export function isExitPreventionCommandCurrent(
  state: GameState,
  command: ExitPreventionCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingExitPrevention;
  return !!pending && command.playerId === authenticatedPlayerId && command.playerId === pending.preventionPlayerId &&
    command.commandId.length > 0 && command.commandId.length <= 128 && Number.isSafeInteger(command.expectedRevision) &&
    command.expectedRevision === state.stateRevision && command.expectedRevision === pending.expectedRevision &&
    !(state.processedCommandIds ?? []).includes(command.commandId) &&
    (command.kind === 'DECLINE_EXIT_PREVENTION'
      ? !pending.usedActivatedPrevention && command.sourceCardId === undefined
      : command.kind === 'USE_EXIT_PREVENTION' && !pending.usedActivatedPrevention && typeof command.sourceCardId === 'string' && command.sourceCardId.length > 0);
}

export function isDestructionReplacementCommandCurrent(
  state: GameState,
  command: DestructionReplacementCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingDestructionReplacement;
  return !!pending && command.playerId === authenticatedPlayerId && command.playerId === pending.decisionPlayerId &&
    command.commandId.length > 0 && command.commandId.length <= 128 && Number.isSafeInteger(command.expectedRevision) &&
    command.expectedRevision === state.stateRevision && command.expectedRevision === pending.expectedRevision &&
    !(state.processedCommandIds ?? []).includes(command.commandId) &&
    (command.wakeTarget === undefined || typeof command.wakeTarget === 'boolean') &&
    (command.kind === 'DECLINE_DESTRUCTION_REPLACEMENT'
      ? command.substituteInstanceId === undefined
      : command.kind === 'USE_DESTRUCTION_REPLACEMENT' &&
        typeof command.substituteInstanceId === 'string' &&
        pending.candidates.some(c => c.substituteInstanceId === command.substituteInstanceId));
}

export function isEndPhaseDiscardCommandCurrent(
  state: GameState,
  command: EndPhaseDiscardCommand,
  authenticatedPlayerId: string
): boolean {
  const player = state.players[authenticatedPlayerId];
  return !!player && command.playerId === authenticatedPlayerId && command.commandId.length > 0 && command.commandId.length <= 128 &&
    Number.isSafeInteger(command.expectedRevision) && command.expectedRevision === state.stateRevision &&
    state.pendingEndPhaseDiscardRevision === command.expectedRevision &&
    state.pendingEndPhaseDiscardPlayerId === authenticatedPlayerId && state.currentPhase === 'END' &&
    state.playerOrder[state.currentTurnPlayerIndex] === authenticatedPlayerId &&
    !(state.processedCommandIds ?? []).includes(command.commandId) &&
    Array.isArray(command.selectedInstanceIds) && new Set(command.selectedInstanceIds).size === command.selectedInstanceIds.length &&
    command.selectedInstanceIds.every(id => typeof id === 'string' && player.hand.some(card => card.instanceId === id));
}

export function isReactionCommandCurrent(
  state: GameState,
  command: ReactionCommand,
  authenticatedPlayerId: string
): boolean {
  const window = state.reactionWindow;
  return !!window &&
    Number.isInteger(window.revision) &&
    command.playerId === authenticatedPlayerId &&
    command.windowId === window.id &&
    command.expectedRevision === window.revision &&
    window.priorityPlayerId === authenticatedPlayerId &&
    // Phase 9.5 anti-replay: a repeated commandId must never re-queue a card.
    (command.commandId === undefined || !(state.processedCommandIds ?? []).includes(command.commandId));
}

function validCommandMetadata(command: { playerId: string; commandId: string; expectedRevision: number }, authenticatedPlayerId: string, state: GameState): boolean {
  return command.playerId === authenticatedPlayerId &&
    typeof command.commandId === 'string' && command.commandId.length > 0 && command.commandId.length <= 128 &&
    Number.isSafeInteger(command.expectedRevision) && command.expectedRevision === state.stateRevision &&
    !(state.processedCommandIds ?? []).includes(command.commandId);
}

function validSelection(selectedInstanceIds: unknown, candidates: string[], minSelect: number, maxSelect: number): boolean {
  return Array.isArray(selectedInstanceIds) &&
    (selectedInstanceIds as unknown[]).every(id => typeof id === 'string' && candidates.includes(id)) &&
    selectedInstanceIds.length >= minSelect && selectedInstanceIds.length <= maxSelect &&
    new Set(selectedInstanceIds).size === selectedInstanceIds.length;
}

/** Authenticates a Deck choice (Scout / Deck search) command against the pending choice revision. */
export function isDeckChoiceCommandCurrent(
  state: GameState,
  command: DeckChoiceCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingDeckChoice;
  if (!pending ||
    !validCommandMetadata(command, authenticatedPlayerId, state) ||
    command.expectedRevision !== pending.expectedRevision ||
    command.playerId !== pending.authorizedViewerId) return false;
  const selectablePool = pending.selectableInstanceIds ?? pending.candidateInstanceIds;
  if (!validSelection(command.selectedInstanceIds, selectablePool, pending.minSelect, pending.maxSelect)) return false;
  if (command.topOrderIds !== undefined && (pending.topOrderAllowed !== true ||
    !Array.isArray(command.topOrderIds) || command.topOrderIds.length !== command.selectedInstanceIds.length ||
    new Set(command.topOrderIds).size !== command.topOrderIds.length ||
    command.topOrderIds.some(id => !command.selectedInstanceIds.includes(id)))) return false;
  if (command.bottomOrderIds !== undefined) {
    const unselected = pending.candidateInstanceIds.filter(id => !command.selectedInstanceIds.includes(id));
    if (pending.bottomOrderAllowed !== true ||
      !Array.isArray(command.bottomOrderIds) || command.bottomOrderIds.length !== unselected.length ||
      new Set(command.bottomOrderIds).size !== unselected.length ||
      command.bottomOrderIds.some(id => !unselected.includes(id))) return false;
  }
  return true;
}

/** Authenticates a Hell recovery / summon choice command against the pending choice revision. */
export function isHellChoiceCommandCurrent(
  state: GameState,
  command: HellChoiceCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingHellChoice;
  return !!pending &&
    validCommandMetadata(command, authenticatedPlayerId, state) &&
    command.expectedRevision === pending.expectedRevision &&
    command.playerId === pending.authorizedViewerId &&
    validSelection(command.selectedInstanceIds, pending.candidateInstanceIds, pending.minSelect, pending.maxSelect);
}

/** Authenticates a Modal choice ("เลือกปฏิบัติ") command against the pending choice revision. */
export function isModalChoiceCommandCurrent(
  state: GameState,
  command: ModalChoiceCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingModalChoice;
  return !!pending &&
    validCommandMetadata(command, authenticatedPlayerId, state) &&
    command.expectedRevision === pending.expectedRevision &&
    command.playerId === pending.authorizedViewerId &&
    Number.isSafeInteger(command.selectedOptionIndex) &&
    pending.options.some(opt => opt.index === command.selectedOptionIndex && opt.legal);
}

/** Authenticates a zero-leak Top-Deck Guess command against the pending choice revision. */
export function isTopDeckGuessCommandCurrent(
  state: GameState,
  command: TopDeckGuessCommand,
  authenticatedPlayerId: string
): boolean {
  const pending = state.pendingTopDeckGuess;
  return !!pending &&
    !state.winnerId &&
    validCommandMetadata(command, authenticatedPlayerId, state) &&
    command.expectedRevision === pending.expectedRevision &&
    command.playerId === pending.casterPlayerId &&
    pending.allowedGuesses.includes(command.declaredGuess);
}

/** Authenticates a Hybrid manual override submit/approve/reject command. */
export function isManualOverrideCommandCurrent(
  state: GameState,
  command: ManualOverrideCommand,
  authenticatedPlayerId: string
): boolean {
  if (command.playerId !== authenticatedPlayerId ||
    typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
    !Number.isSafeInteger(command.expectedRevision) ||
    (state.processedCommandIds ?? []).includes(command.commandId)) return false;
  if (command.kind === 'SUBMIT_MANUAL_OVERRIDE') {
    const payloadValid = (!!command.action && typeof command.action === 'object') ||
      (Array.isArray(command.actions) && command.actions.length >= 1 && command.actions.length <= 8 &&
        command.actions.every(step => !!step && typeof step === 'object'));
    return !state.pendingManualOverride && !state.pendingDeckChoice && !state.pendingHellChoice && !state.pendingModalChoice && !state.pendingTopDeckGuess &&
      !state.pendingDeckSearchVerification && !state.pendingEndPhaseDiscardPlayerId && !state.pendingExitPrevention && !state.pendingDestructionReplacement &&
      !state.reactionWindow &&
      command.expectedRevision === state.stateRevision &&
      state.playerOrder[state.currentTurnPlayerIndex] === command.playerId &&
      payloadValid;
  }
  const pending = state.pendingManualOverride;
  return (command.kind === 'APPROVE_MANUAL_OVERRIDE' || command.kind === 'REJECT_MANUAL_OVERRIDE') &&
    !!pending &&
    command.expectedRevision === state.stateRevision && command.expectedRevision === pending.expectedRevision &&
    command.playerId !== pending.actorId &&
    !pending.approvals.includes(command.playerId) && !pending.rejections.includes(command.playerId) &&
    command.action === undefined && command.actions === undefined;
}

export interface PlayerRegistryEntry {
  playerId: string;
  seat: number;
  name: string;
  reconnectToken: string;
}

export interface ConnectionStatusInfo {
  state: 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED';
  reason?: string;
  /** Unix timestamp (ms) when the 45s reconnect window expires. */
  deadlineAt?: number;
  /** Players currently within the 45s reconnect grace window. */
  reconnectingPlayerIds?: string[];
}

export type NetMessage =
  | { type: 'HELLO'; setup: PlayerSetup }
  | { type: 'ROOM'; mode: RoomMode; capacity: number; names: string[]; ruleMode?: RoomRuleMode }
  | { type: 'REJECT'; reason: string }
  | { type: 'START'; state: GameState; myPlayerId: string; reconnectToken?: string }
  | { type: 'RECONNECT'; matchId: string; playerId: string; reconnectToken: string }
  | { type: 'RECONNECT_ACK'; state: GameState; winner: string | null; myPlayerId: string; stateVersion?: number; lastAppliedActionId?: string }
  | { type: 'PEER_STATUS'; playerId: string; status: 'DISCONNECTED' | 'RECONNECTED'; deadlineAt?: number }
  | { type: 'SYNC'; state: GameState; winner: string | null; forceResync?: boolean; stateVersion?: number; actionId?: string; lastAppliedActionId?: string }
  | { type: 'PLAYER_ACTION'; action: GuestPlayerAction }
  | { type: 'ACTION_REJECTED'; actionId: string; reason: string; stateVersion?: number; state?: GameState; winner?: string | null }
  | { type: 'REQUEST_RESYNC'; playerId: string; reason?: string }
  | { type: 'EMOTE'; senderId: string; senderName: string; emoteId: string; text: string; sentAt: number }
  | { type: 'REMATCH_REQUEST'; playerId: string; playerName: string }
  | { type: 'REMATCH_START'; state: GameState }
  | { type: 'REACTION_COMMAND'; command: ReactionCommand }
  | { type: 'END_PHASE_DISCARD'; command: EndPhaseDiscardCommand }
  | { type: 'EXIT_PREVENTION_COMMAND'; command: ExitPreventionCommand }
  | { type: 'DESTRUCTION_REPLACEMENT_COMMAND'; command: DestructionReplacementCommand }
  | { type: 'DECK_CHOICE_COMMAND'; command: DeckChoiceCommand }
  | { type: 'HELL_CHOICE_COMMAND'; command: HellChoiceCommand }
  | { type: 'MODAL_CHOICE_COMMAND'; command: ModalChoiceCommand }
  | { type: 'TOP_DECK_GUESS_COMMAND'; command: TopDeckGuessCommand }
  | { type: 'MANUAL_OVERRIDE_COMMAND'; command: ManualOverrideCommand }
  | { type: 'SET_HOLD_PRIORITY'; playerId: string; enabled: boolean }
  | { type: 'PING' }
  | { type: 'LEAVE' };

export interface RoomLinkSendOptions {
  excludePlayerId?: string;
  onlyPlayerId?: string;
}

export interface RoomLink {
  send: (msg: NetMessage, options?: RoomLinkSendOptions) => void;
  /** Messages received before the first subscriber attaches are buffered and replayed. */
  onMessage: (cb: (msg: NetMessage, senderPlayerId?: string) => void) => () => void;
  /** Fires once nobody is connected any more (after 45s reconnect timeout or intentional LEAVE). */
  onClose: (cb: () => void) => () => void;
  /** Host only: fires with the player id whenever one guest permanently drops out. */
  onPeerLeft?: (cb: (playerId: string) => void) => () => void;
  /** Fires whenever connection/reconnection state or countdown changes. */
  onConnectionStatus?: (cb: (status: ConnectionStatusInfo) => void) => () => void;
  /** Host only: keeps the transport synced with the latest authoritative state for reconnecting guests. */
  updateAuthoritativeState?: (state: GameState, winner: string | null) => void;
  close: () => void;
}

export interface MatchSession {
  link: RoomLink;
  role: 'host' | 'guest';
  myPlayerId: string;
  myPlayerName?: string;
  code: string;
  reconnectToken?: string;
  playerRegistry?: Record<string, PlayerRegistryEntry>;
  initialState: GameState;
  /** True when restored from a browser reload rather than a fresh lobby start. */
  reconnected?: boolean;
}

export interface RoomHandlers {
  onStatus: (status: string) => void;
  onError: (message: string) => void;
  onReady: (session: MatchSession) => void;
  /** Called with the names of everybody in the room (host first) whenever it changes. */
  onPlayers?: (names: string[], capacity: number) => void;
  /** Host only: called once the room code is registered with the signalling server. */
  onCode?: (code: string) => void;
}

export interface HostController {
  cancel: () => void;
  /** Starts the match with whoever has joined so far. No-op when too few players joined. */
  start: () => void;
}

export interface RoomController {
  cancel: () => void;
}

export const ROOM_LIMITS: Record<RoomMode, { min: number; max: number }> = {
  DUEL: { min: 2, max: 2 },
  AD_MUA: { min: 3, max: 4 }
};

const PEER_PREFIX = 'bot-tcg-talingchan-';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CONNECT_TIMEOUT_MS = 20000;
export const HEARTBEAT_INTERVAL_MS = 5000;
// Generous so that browsers throttling timers in background tabs are not mistaken for a disconnect.
export const HEARTBEAT_TIMEOUT_MS = 45000;
export const RECONNECT_RETRY_INTERVAL_MS = 2500;
export const UNAVAILABLE_ID_BACKOFF_MS: readonly number[] = [1000, 1500, 2000, 2500, 3000];
const INCOMING_RECONNECT_HANDSHAKE_TIMEOUT_MS = 10000;

export const HOST_PLAYER_ID = 'player-1';
export const playerIdForSeat = (seat: number) => `player-${seat + 1}`;

export function generateReconnectToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// JSON cannot represent Set, but PlayerState.usedMagicTypesThisTurn is one.
export function encodeNetMessage(msg: NetMessage): string {
  return JSON.stringify(msg, (_key, value) =>
    value instanceof Set ? { __set: Array.from(value) } : value
  );
}

/**
 * Phase 9.5: keys that must never appear on a manual override action. They
 * belong to AI AST payloads, which clients may not send over PeerJS.
 */
const FORBIDDEN_ACTION_PAYLOAD_KEYS: readonly string[] = [
  'ast', 'effectAst', 'aiCompiledContinuousEffects', 'clauses', 'effects', 'continuousEffects', 'unsupportedReasons'
];

export function decodeNetMessage(raw: unknown): NetMessage | null {
  if (typeof raw !== 'string') return null;
  try {
    const decoded: unknown = JSON.parse(raw, (_key, value) =>
      value && typeof value === 'object' && Array.isArray(value.__set) ? new Set(value.__set) : value
    );
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const message = decoded as Record<string, unknown>;
    if (typeof message.type !== 'string') return null;
    if (message.type === 'SET_HOLD_PRIORITY') {
      if (typeof message.playerId !== 'string' || typeof message.enabled !== 'boolean') return null;
      return decoded as NetMessage;
    }
    if (message.type === 'REACTION_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (
        (command.kind !== 'PASS' && command.kind !== 'PLAY' && command.kind !== 'ACTIVATE_ABILITY' && command.kind !== 'PAY_COMBAT_KEYWORD') ||
        typeof command.playerId !== 'string' ||
        typeof command.windowId !== 'string' ||
        !Number.isSafeInteger(command.expectedRevision) ||
        (command.expectedRevision as number) < 0 ||
        (command.commandId !== undefined && typeof command.commandId !== 'string') ||
        (command.cardInstanceId !== undefined && typeof command.cardInstanceId !== 'string') ||
        (command.targetInstanceId !== undefined && typeof command.targetInstanceId !== 'string') ||
        (command.costAttachmentId !== undefined && typeof command.costAttachmentId !== 'string') ||
        (command.costAvatarId !== undefined && typeof command.costAvatarId !== 'string') ||
        (command.abilityIndex !== undefined && (!Number.isSafeInteger(command.abilityIndex) || (command.abilityIndex as number) < 0)) ||
        (command.costInstanceIds !== undefined && (!Array.isArray(command.costInstanceIds) || !command.costInstanceIds.every(id => typeof id === 'string'))) ||
        (command.targetInstanceIds !== undefined && (!Array.isArray(command.targetInstanceIds) || !command.targetInstanceIds.every(id => typeof id === 'string'))) ||
        (command.combatKeyword !== undefined && command.combatKeyword !== 'สามัคคี' && command.combatKeyword !== 'แทงหลัง') ||
        ((command.kind === 'PLAY' || command.kind === 'ACTIVATE_ABILITY' || command.kind === 'PAY_COMBAT_KEYWORD') && typeof command.cardInstanceId !== 'string') ||
        (command.kind === 'PAY_COMBAT_KEYWORD' && command.combatKeyword !== 'สามัคคี' && command.combatKeyword !== 'แทงหลัง')
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'END_PHASE_DISCARD') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 || !Array.isArray(command.selectedInstanceIds) ||
        !command.selectedInstanceIds.every(id => typeof id === 'string') || new Set(command.selectedInstanceIds).size !== command.selectedInstanceIds.length) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'EXIT_PREVENTION_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if ((command.kind !== 'USE_EXIT_PREVENTION' && command.kind !== 'DECLINE_EXIT_PREVENTION') ||
        typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        (command.sourceCardId !== undefined && typeof command.sourceCardId !== 'string') ||
        (command.kind === 'USE_EXIT_PREVENTION' && (typeof command.sourceCardId !== 'string' || command.sourceCardId.length === 0)) ||
        (command.kind === 'DECLINE_EXIT_PREVENTION' && command.sourceCardId !== undefined)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'DESTRUCTION_REPLACEMENT_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if ((command.kind !== 'USE_DESTRUCTION_REPLACEMENT' && command.kind !== 'DECLINE_DESTRUCTION_REPLACEMENT') ||
        typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        (command.substituteInstanceId !== undefined && typeof command.substituteInstanceId !== 'string') ||
        (command.wakeTarget !== undefined && typeof command.wakeTarget !== 'boolean') ||
        (command.kind === 'USE_DESTRUCTION_REPLACEMENT' && (typeof command.substituteInstanceId !== 'string' || command.substituteInstanceId.length === 0)) ||
        (command.kind === 'DECLINE_DESTRUCTION_REPLACEMENT' && command.substituteInstanceId !== undefined)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'DECK_CHOICE_COMMAND' || message.type === 'HELL_CHOICE_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        !Array.isArray(command.selectedInstanceIds) || !command.selectedInstanceIds.every(id => typeof id === 'string') ||
        new Set(command.selectedInstanceIds).size !== command.selectedInstanceIds.length ||
        (command.topOrderIds !== undefined && (!Array.isArray(command.topOrderIds) || !command.topOrderIds.every(id => typeof id === 'string'))) ||
        (command.bottomOrderIds !== undefined && (!Array.isArray(command.bottomOrderIds) || !command.bottomOrderIds.every(id => typeof id === 'string')))) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'MODAL_CHOICE_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        !Number.isSafeInteger(command.selectedOptionIndex) || (command.selectedOptionIndex as number) < 0) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'TOP_DECK_GUESS_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if (typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        !['Avatar', 'Magic', 'Construct'].includes(command.declaredGuess as string)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'MANUAL_OVERRIDE_COMMAND') {
      if (!message.command || typeof message.command !== 'object' || Array.isArray(message.command)) return null;
      const command = message.command as Record<string, unknown>;
      if ((command.kind !== 'SUBMIT_MANUAL_OVERRIDE' && command.kind !== 'APPROVE_MANUAL_OVERRIDE' && command.kind !== 'REJECT_MANUAL_OVERRIDE') ||
        typeof command.playerId !== 'string' || typeof command.commandId !== 'string' || command.commandId.length === 0 || command.commandId.length > 128 ||
        !Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0 ||
        (command.action !== undefined && (typeof command.action !== 'object' || command.action === null || Array.isArray(command.action))) ||
        (command.actions !== undefined && (!Array.isArray(command.actions) || command.actions.some(step =>
          typeof step !== 'object' || step === null || Array.isArray(step) || typeof (step as { kind?: unknown }).kind !== 'string'))) ||
        (command.context !== undefined && (typeof command.context !== 'object' || command.context === null || Array.isArray(command.context))) ||
        (command.kind !== 'SUBMIT_MANUAL_OVERRIDE' && (command.action !== undefined || command.actions !== undefined))) return null;
      // Phase 9.5: zero client-trusted ASTs. Manual override commands carry
      // player INTENT only — any smuggled AI AST / effect payload key is
      // rejected at the transport boundary before the engine ever sees it.
      const smugglesAstPayload = (action: unknown): boolean => FORBIDDEN_ACTION_PAYLOAD_KEYS.some(key =>
        key in (action as Record<string, unknown>));
      if (command.action !== undefined && smugglesAstPayload(command.action)) return null;
      if (command.actions !== undefined && (command.actions as unknown[]).some(smugglesAstPayload)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'EMOTE') {
      if (
        typeof message.senderId !== 'string' || message.senderId.length === 0 || message.senderId.length > 80 ||
        typeof message.senderName !== 'string' || message.senderName.length > 120 ||
        typeof message.emoteId !== 'string' || message.emoteId.length > 40 ||
        typeof message.text !== 'string' || message.text.length === 0 || message.text.length > 120 ||
        typeof message.sentAt !== 'number' || !Number.isFinite(message.sentAt)
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'REMATCH_REQUEST') {
      if (
        typeof message.playerId !== 'string' || message.playerId.length === 0 || message.playerId.length > 80 ||
        typeof message.playerName !== 'string' || message.playerName.length > 120
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'REMATCH_START') {
      if (!message.state || typeof message.state !== 'object' || Array.isArray(message.state)) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'RECONNECT') {
      if (
        typeof message.matchId !== 'string' || message.matchId.length === 0 || message.matchId.length > 128 ||
        typeof message.playerId !== 'string' || message.playerId.length === 0 || message.playerId.length > 80 ||
        typeof message.reconnectToken !== 'string' || message.reconnectToken.length === 0 || message.reconnectToken.length > 128
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'RECONNECT_ACK') {
      if (
        !message.state || typeof message.state !== 'object' || Array.isArray(message.state) ||
        (message.winner !== null && typeof message.winner !== 'string') ||
        typeof message.myPlayerId !== 'string' || message.myPlayerId.length === 0 || message.myPlayerId.length > 80 ||
        (message.stateVersion !== undefined && (!Number.isSafeInteger(message.stateVersion) || (message.stateVersion as number) < 0)) ||
        (message.lastAppliedActionId !== undefined && (typeof message.lastAppliedActionId !== 'string' || message.lastAppliedActionId.length > 128))
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'SYNC') {
      if (
        !message.state || typeof message.state !== 'object' || Array.isArray(message.state) ||
        (message.winner !== null && typeof message.winner !== 'string') ||
        (message.forceResync !== undefined && typeof message.forceResync !== 'boolean') ||
        (message.stateVersion !== undefined && (!Number.isSafeInteger(message.stateVersion) || (message.stateVersion as number) < 0)) ||
        (message.actionId !== undefined && (typeof message.actionId !== 'string' || message.actionId.length === 0 || message.actionId.length > 128)) ||
        (message.lastAppliedActionId !== undefined && (typeof message.lastAppliedActionId !== 'string' || message.lastAppliedActionId.length === 0 || message.lastAppliedActionId.length > 128))
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'PLAYER_ACTION') {
      if (!message.action || typeof message.action !== 'object' || Array.isArray(message.action)) return null;
      const action = message.action as Record<string, unknown>;
      if (FORBIDDEN_ACTION_PAYLOAD_KEYS.some(key => key in action)) return null;
      if (
        typeof action.actionId !== 'string' || action.actionId.length === 0 || action.actionId.length > 128 ||
        typeof action.playerId !== 'string' || action.playerId.length === 0 || action.playerId.length > 80
      ) return null;
      if (action.kind === 'DRAW_PHASE' || action.kind === 'ADVANCE_PHASE') {
        return decoded as NetMessage;
      }
      if (action.kind === 'SUMMON_AVATAR') {
        if (
          typeof action.cardInstanceId !== 'string' || action.cardInstanceId.length === 0 || action.cardInstanceId.length > 128 ||
          !Array.isArray(action.discardInstanceIds) ||
          !action.discardInstanceIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128) ||
          new Set(action.discardInstanceIds).size !== action.discardInstanceIds.length ||
          !Number.isSafeInteger(action.slotIndex) || (action.slotIndex as number) < 1 || (action.slotIndex as number) > 6 ||
          typeof action.paidCost !== 'boolean'
        ) return null;
        return decoded as NetMessage;
      }
      if (action.kind === 'PLAY_CONSTRUCT') {
        if (
          typeof action.cardInstanceId !== 'string' || action.cardInstanceId.length === 0 || action.cardInstanceId.length > 128 ||
          !Array.isArray(action.discardInstanceIds) ||
          !action.discardInstanceIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128) ||
          new Set(action.discardInstanceIds).size !== action.discardInstanceIds.length ||
          typeof action.paidCost !== 'boolean'
        ) return null;
        return decoded as NetMessage;
      }
      if (action.kind === 'ACTIVATE_ABILITY') {
        if (
          typeof action.cardInstanceId !== 'string' || action.cardInstanceId.length === 0 || action.cardInstanceId.length > 128 ||
          !Number.isSafeInteger(action.abilityIndex) || (action.abilityIndex as number) < 0 || (action.abilityIndex as number) > 20 ||
          (action.costInstanceIds !== undefined && (
            !Array.isArray(action.costInstanceIds) ||
            !action.costInstanceIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128) ||
            new Set(action.costInstanceIds).size !== action.costInstanceIds.length
          )) ||
          (action.targetInstanceIds !== undefined && (
            !Array.isArray(action.targetInstanceIds) ||
            !action.targetInstanceIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128) ||
            new Set(action.targetInstanceIds).size !== action.targetInstanceIds.length
          ))
        ) return null;
        return decoded as NetMessage;
      }
      return null;
    }
    if (message.type === 'ACTION_REJECTED') {
      if (
        typeof message.actionId !== 'string' || message.actionId.length === 0 || message.actionId.length > 128 ||
        typeof message.reason !== 'string' || message.reason.length === 0 || message.reason.length > 500 ||
        (message.stateVersion !== undefined && (!Number.isSafeInteger(message.stateVersion) || (message.stateVersion as number) < 0)) ||
        (message.state !== undefined && (!message.state || typeof message.state !== 'object' || Array.isArray(message.state))) ||
        (message.winner !== undefined && message.winner !== null && typeof message.winner !== 'string')
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'REQUEST_RESYNC') {
      if (
        typeof message.playerId !== 'string' || message.playerId.length === 0 || message.playerId.length > 80 ||
        (message.reason !== undefined && (typeof message.reason !== 'string' || message.reason.length > 200))
      ) return null;
      return decoded as NetMessage;
    }
    if (message.type === 'PEER_STATUS') {
      if (
        typeof message.playerId !== 'string' || message.playerId.length === 0 || message.playerId.length > 80 ||
        (message.status !== 'DISCONNECTED' && message.status !== 'RECONNECTED') ||
        (message.deadlineAt !== undefined && (typeof message.deadlineAt !== 'number' || !Number.isFinite(message.deadlineAt)))
      ) return null;
      return decoded as NetMessage;
    }
    const knownTypes = ['HELLO', 'ROOM', 'REJECT', 'START', 'PING', 'LEAVE'];
    if (!knownTypes.includes(message.type)) return null;
    return decoded as NetMessage;
  } catch {
    return null;
  }
}

export function generateRoomCode(): string {
  let suffix = '';
  for (let i = 0; i < 5; i++) {
    suffix += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return `BOT-${suffix}`;
}

export function normalizeRoomCode(code: string): string {
  return code.trim().toUpperCase();
}

export function parseRoomCodeFromSearch(search: string): string {
  try {
    const params = new URLSearchParams(search);
    const raw = params.get('room');
    if (!raw) return '';
    const normalized = normalizeRoomCode(raw);
    return /^BOT-[A-Z0-9]{4,8}$/.test(normalized) ? normalized : '';
  } catch {
    return '';
  }
}

export function buildRoomInviteUrl(code: string, origin?: string): string {
  const normalized = normalizeRoomCode(code);
  const baseOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  return `${baseOrigin}/?room=${encodeURIComponent(normalized)}`;
}

export function peerIdForRoomCode(code: string): string {
  return `${PEER_PREFIX}${normalizeRoomCode(code).toLowerCase()}`;
}

export interface DataConnectionLike {
  open: boolean;
  send: (data: unknown) => void;
  close: () => void;
  on: (event: string, cb: (...args: any[]) => void) => void;
}

export interface PeerLike {
  destroyed?: boolean;
  disconnected?: boolean;
  on: (event: string, cb: (...args: any[]) => void) => void;
  connect: (peerId: string, options?: { reliable?: boolean }) => DataConnectionLike;
  destroy: () => void;
  reconnect?: () => void;
}

export type PeerFactory = (id?: string) => Promise<PeerLike> | PeerLike;

async function createDefaultPeer(id?: string): Promise<PeerLike> {
  const { Peer } = await import('peerjs');
  return (id ? new Peer(id) : new Peer()) as unknown as PeerLike;
}

export interface TransportTimingOptions {
  peerFactory?: PeerFactory;
  heartbeatIntervalMs?: number;
  disconnectTimeoutMs?: number;
  reconnectRetryIntervalMs?: number;
  unavailableIdBackoffMs?: readonly number[];
}

/**
 * 'pass'     - not a handshake message, deliver it to subscribers.
 * 'consumed' - handshake message handled, keep the handshake handler installed.
 * 'done'     - handshake message handled, remove the handshake handler.
 */
type HandshakeResult = 'pass' | 'consumed' | 'done';

type CloseReason = 'LEAVE' | 'DROP';

interface RawLink {
  send: (msg: NetMessage) => void;
  onMessage: (cb: (msg: NetMessage) => void) => () => void;
  onClose: (cb: (reason: CloseReason) => void) => () => void;
  /** Sends LEAVE and closes cleanly without notifying local drop listeners. */
  close: () => void;
  /** Tears down a superseded socket silently (no LEAVE sent, no close callback fired). */
  detachSilently: () => void;
  isOpen: () => boolean;
}

function createRawLink(
  conn: DataConnectionLike,
  options?: {
    handshake?: (msg: NetMessage) => HandshakeResult;
    transformOutgoing?: (msg: NetMessage) => NetMessage;
    heartbeatIntervalMs?: number;
    disconnectTimeoutMs?: number;
  }
): RawLink {
  const messageListeners = new Set<(msg: NetMessage) => void>();
  const closeListeners = new Set<(reason: CloseReason) => void>();
  const buffer: NetMessage[] = [];
  let handshake = options?.handshake;
  const transformOutgoing = options?.transformOutgoing;
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const disconnectTimeoutMs = options?.disconnectTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  let closed = false;
  let closedReason: CloseReason | null = null;
  let silent = false;
  let lastSeen = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const dispatch = (msg: NetMessage) => {
    if (messageListeners.size === 0) {
      buffer.push(msg);
      return;
    }
    messageListeners.forEach(cb => cb(msg));
  };

  const notifyClosed = (reason: CloseReason) => {
    if (closed || silent) return;
    closed = true;
    closedReason = reason;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    closeListeners.forEach(cb => cb(reason));
  };

  const startHeartbeat = () => {
    if (heartbeat || closed) return;
    lastSeen = Date.now();
    heartbeat = setInterval(() => {
      if (closed) return;
      if (Date.now() - lastSeen > disconnectTimeoutMs) {
        notifyClosed('DROP');
        return;
      }
      if (conn.open) {
        try {
          conn.send(encodeNetMessage({ type: 'PING' }));
        } catch {}
      }
    }, heartbeatIntervalMs);
  };

  conn.on('data', (raw: unknown) => {
    if (closed || silent) return;
    lastSeen = Date.now();
    const msg = decodeNetMessage(raw);
    if (!msg || msg.type === 'PING') return;
    if (msg.type === 'LEAVE') {
      notifyClosed('LEAVE');
      return;
    }
    if (handshake) {
      const result = handshake(msg);
      if (result !== 'pass') {
        startHeartbeat();
        if (result === 'done') handshake = undefined;
        return;
      }
    }
    dispatch(msg);
  });

  conn.on('close', () => notifyClosed('DROP'));
  conn.on('error', () => notifyClosed('DROP'));

  if (!handshake) startHeartbeat();

  return {
    send: msg => {
      if (closed || !conn.open) return;
      try {
        conn.send(encodeNetMessage(transformOutgoing ? transformOutgoing(msg) : msg));
      } catch {}
    },
    onMessage: cb => {
      messageListeners.add(cb);
      if (buffer.length > 0) {
        const pending = buffer.splice(0, buffer.length);
        pending.forEach(message => cb(message));
      }
      return () => messageListeners.delete(cb);
    },
    onClose: cb => {
      closeListeners.add(cb);
      if (closed && closedReason) cb(closedReason);
      return () => closeListeners.delete(cb);
    },
    close: () => {
      silent = true;
      if (!closed && conn.open) {
        try {
          conn.send(encodeNetMessage({ type: 'LEAVE' }));
        } catch {}
      }
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      try {
        conn.close();
      } catch {}
    },
    detachSilently: () => {
      silent = true;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      messageListeners.clear();
      closeListeners.clear();
      try {
        conn.close();
      } catch {}
    },
    isOpen: () => !closed && conn.open,
  };
}

interface GuestEntry {
  playerId: string;
  conn: DataConnectionLike;
  link: RawLink;
  setup: PlayerSetup | null;
}

interface HostGuestSlot {
  playerId: string;
  link: RawLink | null;
  status: 'CONNECTED' | 'RECONNECTING' | 'LEFT';
  graceTimer: ReturnType<typeof setTimeout> | null;
  deadlineAt: number | null;
}

interface HostMatchTransport {
  link: RoomLink;
  handleIncomingConnection: (conn: DataConnectionLike) => void;
  attachPeer: (peer: PeerLike) => void;
  setReclaimingStatus: (reclaiming: boolean, reason?: string, deadlineAt?: number) => void;
  failPermanent: (reason: string) => void;
}

function sendRejectAndClose(conn: DataConnectionLike, reason: string): void {
  const sendNow = () => {
    try {
      conn.send(encodeNetMessage({ type: 'REJECT', reason }));
    } catch {}
    setTimeout(() => {
      try {
        conn.close();
      } catch {}
    }, 300);
  };
  if (conn.open) {
    sendNow();
  } else {
    conn.on('open', sendNow);
  }
}

/**
 * Authoritative Host star-topology link with:
 * - 45s per-guest reconnect grace timers (instead of instant elimination on drop)
 * - Immediate elimination / close on intentional LEAVE
 * - Token-authenticated guest rebinding + immediate sanitized RECONNECT_ACK snapshot
 */
function createHostMatchTransport(params: {
  initialState: GameState;
  initialWinner?: string | null;
  playerRegistry: Record<string, PlayerRegistryEntry>;
  initialGuests: Array<{ playerId: string; link: RawLink | null }>;
  peer?: PeerLike | null;
  timing?: TransportTimingOptions;
  initialReclaiming?: { reason: string; deadlineAt: number };
  onCloseCleanup?: () => void;
}): HostMatchTransport {
  const heartbeatIntervalMs = params.timing?.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const disconnectTimeoutMs = params.timing?.disconnectTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;

  const messageListeners = new Set<(msg: NetMessage, senderPlayerId?: string) => void>();
  const closeListeners = new Set<() => void>();
  const peerLeftListeners = new Set<(playerId: string) => void>();
  const statusListeners = new Set<(status: ConnectionStatusInfo) => void>();
  const buffer: Array<{ message: NetMessage; senderPlayerId: string }> = [];

  let latestState: GameState = params.initialState;
  let latestWinner: string | null = params.initialWinner ?? null;
  let latestStateVersion = 0;
  let activePeer: PeerLike | null = params.peer ?? null;
  let allClosed = false;
  let closedByHost = false;
  let reclaimingState: { active: boolean; reason?: string; deadlineAt?: number } = params.initialReclaiming
    ? { active: true, reason: params.initialReclaiming.reason, deadlineAt: params.initialReclaiming.deadlineAt }
    : { active: false };

  const slots = new Map<string, HostGuestSlot>();

  const computeStatus = (): ConnectionStatusInfo => {
    if (allClosed) {
      return { state: 'DISCONNECTED', reason: 'ผู้เล่นทั้งหมดออกจากห้องแล้ว' };
    }
    const reconnecting = [...slots.values()].filter(s => s.status === 'RECONNECTING');
    const connected = [...slots.values()].filter(s => s.status === 'CONNECTED');
    const earliestDeadline = reconnecting.reduce<number | undefined>(
      (min, slot) => (slot.deadlineAt !== null ? (min === undefined ? slot.deadlineAt : Math.min(min, slot.deadlineAt)) : min),
      reclaimingState.active ? reclaimingState.deadlineAt : undefined
    );
    const reconnectingIds = reconnecting.map(s => s.playerId);

    if (reclaimingState.active) {
      return {
        state: 'RECONNECTING',
        reason: reclaimingState.reason ?? 'กำลังกู้คืนห้องเดิมบนเซิร์ฟเวอร์...',
        deadlineAt: earliestDeadline,
        reconnectingPlayerIds: reconnectingIds,
      };
    }
    if (connected.length === 0 && reconnecting.length > 0) {
      return {
        state: 'RECONNECTING',
        reason: 'คู่แข่งหลุดการเชื่อมต่อ — กำลังรอเชื่อมต่อใหม่...',
        deadlineAt: earliestDeadline,
        reconnectingPlayerIds: reconnectingIds,
      };
    }
    if (reconnecting.length > 0) {
      return {
        state: 'CONNECTED',
        reason: 'ผู้เล่นบางคนหลุดการเชื่อมต่อชั่วคราว — กำลังรอเชื่อมต่อใหม่...',
        deadlineAt: earliestDeadline,
        reconnectingPlayerIds: reconnectingIds,
      };
    }
    return { state: 'CONNECTED', reconnectingPlayerIds: [] };
  };

  let lastStatus: ConnectionStatusInfo = { state: 'CONNECTED', reconnectingPlayerIds: [] };

  const emitStatus = () => {
    lastStatus = computeStatus();
    statusListeners.forEach(cb => cb(lastStatus));
  };

  const broadcastToConnected = (msg: NetMessage, options?: RoomLinkSendOptions | string) => {
    const excludePlayerId = typeof options === 'string' ? options : options?.excludePlayerId;
    const onlyPlayerId = typeof options === 'string' ? undefined : options?.onlyPlayerId;
    slots.forEach(slot => {
      if (slot.status !== 'CONNECTED' || !slot.link) return;
      if (excludePlayerId && slot.playerId === excludePlayerId) return;
      if (onlyPlayerId && slot.playerId !== onlyPlayerId) return;
      let viewerMessage: NetMessage = msg;
      if (msg.type === 'SYNC' || msg.type === 'REMATCH_START') {
        viewerMessage = { ...msg, state: redactLifeCardsForViewer(msg.state, slot.playerId) };
      } else if (msg.type === 'ACTION_REJECTED' && msg.state) {
        viewerMessage = { ...msg, state: redactLifeCardsForViewer(msg.state, slot.playerId) };
      }
      slot.link.send(viewerMessage);
    });
  };

  const finalizeGuestLeft = (slot: HostGuestSlot) => {
    if (slot.status === 'LEFT' || closedByHost) return;
    if (slot.graceTimer) {
      clearTimeout(slot.graceTimer);
      slot.graceTimer = null;
    }
    slot.deadlineAt = null;
    slot.status = 'LEFT';
    slot.link?.detachSilently();
    slot.link = null;
    peerLeftListeners.forEach(cb => cb(slot.playerId));

    const remainingActive = [...slots.values()].some(s => s.status === 'CONNECTED' || s.status === 'RECONNECTING');
    if (!remainingActive && !allClosed) {
      allClosed = true;
      emitStatus();
      closeListeners.forEach(cb => cb());
    } else {
      emitStatus();
    }
  };

  const startGraceTimer = (slot: HostGuestSlot, customDeadlineAt?: number) => {
    if (slot.status === 'LEFT' || closedByHost) return;
    if (slot.graceTimer) {
      clearTimeout(slot.graceTimer);
      slot.graceTimer = null;
    }
    const deadlineAt = customDeadlineAt ?? (Date.now() + disconnectTimeoutMs);
    const remainingMs = Math.max(0, deadlineAt - Date.now());
    slot.status = 'RECONNECTING';
    slot.deadlineAt = deadlineAt;
    slot.graceTimer = setTimeout(() => {
      slot.graceTimer = null;
      finalizeGuestLeft(slot);
    }, remainingMs);

    broadcastToConnected(
      { type: 'PEER_STATUS', playerId: slot.playerId, status: 'DISCONNECTED', deadlineAt },
      slot.playerId
    );
    emitStatus();
  };

  const wireSlotLink = (slot: HostGuestSlot, rawLink: RawLink) => {
    slot.link = rawLink;
    slot.status = 'CONNECTED';
    if (slot.graceTimer) {
      clearTimeout(slot.graceTimer);
      slot.graceTimer = null;
    }
    slot.deadlineAt = null;

    rawLink.onMessage(msg => {
      if (slot.link !== rawLink || closedByHost) return;
      if (messageListeners.size === 0) {
        buffer.push({ message: msg, senderPlayerId: slot.playerId });
        return;
      }
      messageListeners.forEach(cb => cb(msg, slot.playerId));
    });

    rawLink.onClose(reason => {
      if (slot.link !== rawLink || closedByHost) return;
      slot.link = null;
      if (reason === 'LEAVE') {
        finalizeGuestLeft(slot);
      } else {
        startGraceTimer(slot);
      }
    });
  };

  params.initialGuests.forEach(({ playerId, link }) => {
    const slot: HostGuestSlot = {
      playerId,
      link: null,
      status: link ? 'CONNECTED' : 'RECONNECTING',
      graceTimer: null,
      deadlineAt: null,
    };
    slots.set(playerId, slot);
    if (link) {
      wireSlotLink(slot, link);
    } else {
      startGraceTimer(slot, params.initialReclaiming?.deadlineAt);
    }
  });

  lastStatus = computeStatus();

  const handleIncomingConnection = (conn: DataConnectionLike) => {
    if (closedByHost || allClosed) {
      sendRejectAndClose(conn, 'ห้องนี้ปิดไปแล้ว');
      return;
    }

    let settled = false;
    const handshakeTimeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        conn.close();
      } catch {}
    }, INCOMING_RECONNECT_HANDSHAKE_TIMEOUT_MS);

    const candidateLink = createRawLink(conn, {
      heartbeatIntervalMs,
      disconnectTimeoutMs,
      handshake: msg => {
        if (settled) return 'consumed';
        if (msg.type === 'HELLO') {
          settled = true;
          clearTimeout(handshakeTimeout);
          sendRejectAndClose(conn, 'เกมในห้องนี้เริ่มไปแล้ว');
          candidateLink.detachSilently();
          return 'consumed';
        }
        if (msg.type !== 'RECONNECT') {
          return 'consumed';
        }

        settled = true;
        clearTimeout(handshakeTimeout);
        const entry = params.playerRegistry[msg.playerId];
        const slot = slots.get(msg.playerId);

        if (
          !entry ||
          !slot ||
          msg.playerId === HOST_PLAYER_ID ||
          entry.reconnectToken !== msg.reconnectToken ||
          slot.status === 'LEFT'
        ) {
          sendRejectAndClose(conn, 'ไม่สามารถยืนยันตัวตนเพื่อกลับเข้าห้องได้');
          candidateLink.detachSilently();
          return 'consumed';
        }

        // Valid returning guest: detach stale socket silently, cancel 45s timer,
        // rebind new connection, and push the latest sanitized Full-State Snapshot.
        slot.link?.detachSilently();
        wireSlotLink(slot, candidateLink);

        const ack: NetMessage = {
          type: 'RECONNECT_ACK',
          state: redactLifeCardsForViewer(latestState, slot.playerId),
          winner: latestWinner,
          myPlayerId: slot.playerId,
          stateVersion: latestStateVersion,
        };
        candidateLink.send(ack);

        broadcastToConnected(
          { type: 'PEER_STATUS', playerId: slot.playerId, status: 'RECONNECTED' },
          slot.playerId
        );
        emitStatus();
        return 'done';
      },
    });
  };

  const attachPeer = (peer: PeerLike) => {
    activePeer = peer;
    peer.on('connection', handleIncomingConnection);
    peer.on('disconnected', () => {
      if (!closedByHost && !allClosed && !peer.destroyed) {
        try {
          peer.reconnect?.();
        } catch {}
      }
    });
  };

  const link: RoomLink = {
    send: (msg, options) => {
      let outbound: NetMessage = msg;
      if (msg.type === 'SYNC') {
        if (msg.stateVersion !== undefined) {
          latestStateVersion = Math.max(latestStateVersion, msg.stateVersion);
        } else if (msg.state !== latestState || !msg.forceResync) {
          latestStateVersion += 1;
        }
        latestState = msg.state;
        latestWinner = msg.winner;
        outbound = { ...msg, stateVersion: msg.stateVersion ?? latestStateVersion };
      } else if (msg.type === 'REMATCH_START') {
        latestStateVersion += 1;
        latestState = msg.state;
        latestWinner = null;
      } else if (msg.type === 'ACTION_REJECTED') {
        outbound = { ...msg, stateVersion: msg.stateVersion ?? latestStateVersion };
      }
      broadcastToConnected(outbound, options);
    },
    onMessage: cb => {
      messageListeners.add(cb);
      if (buffer.length > 0) {
        const pending = buffer.splice(0, buffer.length);
        pending.forEach(({ message, senderPlayerId }) => cb(message, senderPlayerId));
      }
      return () => messageListeners.delete(cb);
    },
    onClose: cb => {
      closeListeners.add(cb);
      if (allClosed) cb();
      return () => closeListeners.delete(cb);
    },
    onPeerLeft: cb => {
      peerLeftListeners.add(cb);
      return () => peerLeftListeners.delete(cb);
    },
    onConnectionStatus: cb => {
      statusListeners.add(cb);
      cb(lastStatus);
      return () => statusListeners.delete(cb);
    },
    updateAuthoritativeState: (state, winner) => {
      if (state !== latestState) {
        latestStateVersion += 1;
      }
      latestState = state;
      latestWinner = winner;
    },
    close: () => {
      closedByHost = true;
      allClosed = true;
      params.onCloseCleanup?.();
      slots.forEach(slot => {
        if (slot.graceTimer) {
          clearTimeout(slot.graceTimer);
          slot.graceTimer = null;
        }
        slot.link?.close();
        slot.link = null;
      });
      try {
        activePeer?.destroy();
      } catch {}
      activePeer = null;
    },
  };

  return {
    link,
    handleIncomingConnection,
    attachPeer,
    setReclaimingStatus: (reclaiming, reason, deadlineAt) => {
      reclaimingState = reclaiming ? { active: true, reason, deadlineAt } : { active: false };
      emitStatus();
    },
    failPermanent: reason => {
      if (allClosed || closedByHost) return;
      allClosed = true;
      slots.forEach(slot => {
        if (slot.graceTimer) {
          clearTimeout(slot.graceTimer);
          slot.graceTimer = null;
        }
        slot.link?.detachSilently();
        slot.link = null;
      });
      lastStatus = { state: 'DISCONNECTED', reason };
      statusListeners.forEach(cb => cb(lastStatus));
      closeListeners.forEach(cb => cb());
    },
  };
}

function restoreOwnLifeFromMap(
  state: GameState,
  ownLifeCards: Record<string, Card>,
  myPlayerId: string
): GameState {
  const player = state.players[myPlayerId];
  if (!player) return state;
  let changed = false;
  const lifeDeck = player.lifeDeck.map(slot => {
    if (slot.card.printId !== 'hidden-life-card') return slot;
    const known = ownLifeCards[slot.instanceId];
    if (!known) return slot;
    changed = true;
    return { ...slot, card: known };
  });
  if (!changed) return state;
  return {
    ...state,
    players: {
      ...state.players,
      [myPlayerId]: { ...player, lifeDeck },
    },
  };
}

function harvestOwnLifeCards(
  state: GameState,
  myPlayerId: string,
  target: Record<string, Card>
): void {
  const player = state.players[myPlayerId];
  if (!player) return;
  for (const life of player.lifeDeck) {
    if (life.card.printId !== 'hidden-life-card') {
      target[life.instanceId] = life.card;
    }
  }
}

/**
 * Resilient Guest RoomLink:
 * - On unexpected Host disconnect (no LEAVE), does NOT kick Guest to lobby;
 *   enters RECONNECTING with a 45s countdown and actively polls Host's roomId
 *   every 2-3s until Host recovers and sends RECONNECT_ACK.
 * - On intentional Host LEAVE or 45s expiry, fires onClose().
 */
function createResilientGuestLink(params: {
  roomCode: string;
  matchId: string;
  myPlayerId: string;
  reconnectToken: string;
  ownLifeCards?: Record<string, Card>;
  initialLink?: RawLink | null;
  initialPeer?: PeerLike | null;
  initialReconnectReason?: string;
  timing?: TransportTimingOptions;
}): RoomLink {
  const peerFactory = params.timing?.peerFactory ?? createDefaultPeer;
  const heartbeatIntervalMs = params.timing?.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const disconnectTimeoutMs = params.timing?.disconnectTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  const reconnectRetryIntervalMs = params.timing?.reconnectRetryIntervalMs ?? RECONNECT_RETRY_INTERVAL_MS;

  const messageListeners = new Set<(msg: NetMessage, senderPlayerId?: string) => void>();
  const closeListeners = new Set<() => void>();
  const statusListeners = new Set<(status: ConnectionStatusInfo) => void>();
  const buffer: NetMessage[] = [];

  const ownLifeCards: Record<string, Card> = { ...(params.ownLifeCards ?? {}) };
  let currentMatchId = params.matchId;
  let activeLink: RawLink | null = null;
  let activePeer: PeerLike | null = params.initialPeer ?? null;
  let closedByUser = false;
  let permanentlyClosed = false;
  let reconnecting = false;
  let reconnectDeadlineAt: number | null = null;
  let masterTimeout: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingAttemptPeer: PeerLike | null = null;
  let pendingAttemptLink: RawLink | null = null;
  let currentStatus: ConnectionStatusInfo = { state: 'CONNECTED' };

  const emitStatus = (next: ConnectionStatusInfo) => {
    currentStatus = next;
    statusListeners.forEach(cb => cb(next));
  };

  const dispatchMessage = (msg: NetMessage) => {
    if (msg.type === 'SYNC' || msg.type === 'REMATCH_START') {
      currentMatchId = msg.state.id;
      harvestOwnLifeCards(msg.state, params.myPlayerId, ownLifeCards);
    }
    if (messageListeners.size === 0) {
      buffer.push(msg);
      return;
    }
    messageListeners.forEach(cb => cb(msg));
  };

  const clearReconnectTimers = () => {
    if (masterTimeout) {
      clearTimeout(masterTimeout);
      masterTimeout = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (attemptTimer) {
      clearTimeout(attemptTimer);
      attemptTimer = null;
    }
  };

  const cleanupPendingAttempt = () => {
    if (attemptTimer) {
      clearTimeout(attemptTimer);
      attemptTimer = null;
    }
    pendingAttemptLink?.detachSilently();
    pendingAttemptLink = null;
    if (pendingAttemptPeer && pendingAttemptPeer !== activePeer) {
      try {
        pendingAttemptPeer.destroy();
      } catch {}
    }
    pendingAttemptPeer = null;
  };

  const failPermanently = (reason: string) => {
    if (permanentlyClosed || closedByUser) return;
    permanentlyClosed = true;
    reconnecting = false;
    clearReconnectTimers();
    cleanupPendingAttempt();
    activeLink?.detachSilently();
    activeLink = null;
    emitStatus({ state: 'DISCONNECTED', reason });
    closeListeners.forEach(cb => cb());
  };

  const wireActiveLink = (rawLink: RawLink) => {
    activeLink = rawLink;
    rawLink.onMessage(msg => {
      if (activeLink !== rawLink || closedByUser || permanentlyClosed) return;
      if (msg.type === 'PEER_STATUS') {
        if (msg.status === 'DISCONNECTED') {
          emitStatus({
            state: 'CONNECTED',
            reason: 'ผู้เล่นอื่นหลุดการเชื่อมต่อชั่วคราว — กำลังรอเชื่อมต่อใหม่...',
            deadlineAt: msg.deadlineAt,
            reconnectingPlayerIds: [msg.playerId],
          });
        } else {
          emitStatus({ state: 'CONNECTED', reconnectingPlayerIds: [] });
        }
        return;
      }
      dispatchMessage(msg);
    });

    rawLink.onClose(reason => {
      if (activeLink !== rawLink || closedByUser || permanentlyClosed) return;
      activeLink = null;
      if (reason === 'LEAVE') {
        failPermanently('โฮสต์ออกจากห้องแล้ว');
      } else {
        startReconnectLoop('โฮสต์หลุดการเชื่อมต่อ — กำลังเชื่อมต่อใหม่...', false);
      }
    });
  };

  const scheduleNextAttempt = (delayMs: number) => {
    if (closedByUser || permanentlyClosed || !reconnecting) return;
    if (reconnectDeadlineAt !== null && Date.now() >= reconnectDeadlineAt) {
      failPermanently('หมดเวลาเชื่อมต่อกลับเข้าห้อง');
      return;
    }
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attemptReconnect();
    }, delayMs);
  };

  const attemptReconnect = async () => {
    if (closedByUser || permanentlyClosed || !reconnecting) return;
    if (reconnectDeadlineAt !== null && Date.now() >= reconnectDeadlineAt) {
      failPermanently('หมดเวลาเชื่อมต่อกลับเข้าห้อง');
      return;
    }

    cleanupPendingAttempt();
    let attemptSettled = false;

    const failThisAttempt = (fatalReason?: string) => {
      if (attemptSettled || closedByUser || permanentlyClosed || !reconnecting) return;
      attemptSettled = true;
      cleanupPendingAttempt();
      if (fatalReason) {
        failPermanently(fatalReason);
        return;
      }
      scheduleNextAttempt(reconnectRetryIntervalMs);
    };

    try {
      const attemptPeer = await peerFactory();
      if (attemptSettled || closedByUser || permanentlyClosed || !reconnecting) {
        try {
          attemptPeer.destroy();
        } catch {}
        return;
      }
      pendingAttemptPeer = attemptPeer;

      attemptTimer = setTimeout(() => {
        failThisAttempt();
      }, Math.max(1500, reconnectRetryIntervalMs));

      attemptPeer.on('error', () => {
        // peer-unavailable / network while Host is still reclaiming its ID -> retry after backoff.
        failThisAttempt();
      });

      attemptPeer.on('open', () => {
        if (attemptSettled || closedByUser || permanentlyClosed || !reconnecting) return;
        const conn = attemptPeer.connect(peerIdForRoomCode(params.roomCode), { reliable: true });

        const candidate = createRawLink(conn, {
          heartbeatIntervalMs,
          disconnectTimeoutMs,
          handshake: msg => {
            if (attemptSettled) return 'consumed';
            if (msg.type === 'REJECT') {
              failThisAttempt(msg.reason);
              return 'consumed';
            }
            if (msg.type === 'RECONNECT_ACK') {
              attemptSettled = true;
              reconnecting = false;
              clearReconnectTimers();
              pendingAttemptLink = null;
              const oldPeer = activePeer;
              activePeer = attemptPeer;
              pendingAttemptPeer = null;
              if (oldPeer && oldPeer !== activePeer) {
                try {
                  oldPeer.destroy();
                } catch {}
              }

              wireActiveLink(candidate);
              emitStatus({ state: 'CONNECTED', reconnectingPlayerIds: [] });

              const restoredState = restoreOwnLifeFromMap(msg.state, ownLifeCards, params.myPlayerId);
              dispatchMessage({
                type: 'SYNC',
                state: restoredState,
                winner: msg.winner,
                forceResync: true,
                ...(msg.stateVersion !== undefined ? { stateVersion: msg.stateVersion } : {}),
                ...(msg.lastAppliedActionId ? { lastAppliedActionId: msg.lastAppliedActionId } : {}),
              });
              return 'done';
            }
            return 'consumed';
          },
        });
        pendingAttemptLink = candidate;

        candidate.onClose(() => {
          failThisAttempt();
        });

        const sendReconnect = () => {
          if (attemptSettled || closedByUser || permanentlyClosed || !reconnecting) return;
          try {
            conn.send(encodeNetMessage({
              type: 'RECONNECT',
              matchId: currentMatchId,
              playerId: params.myPlayerId,
              reconnectToken: params.reconnectToken,
            }));
          } catch {
            failThisAttempt();
          }
        };

        if (conn.open) {
          sendReconnect();
        } else {
          conn.on('open', sendReconnect);
        }
      });
    } catch {
      failThisAttempt();
    }
  };

  const startReconnectLoop = (reason: string, immediate: boolean) => {
    if (reconnecting || closedByUser || permanentlyClosed) return;
    reconnecting = true;
    reconnectDeadlineAt = Date.now() + disconnectTimeoutMs;
    emitStatus({ state: 'RECONNECTING', reason, deadlineAt: reconnectDeadlineAt });

    if (masterTimeout) clearTimeout(masterTimeout);
    masterTimeout = setTimeout(() => {
      masterTimeout = null;
      if (reconnecting) {
        failPermanently('หมดเวลาเชื่อมต่อกลับเข้าห้อง');
      }
    }, disconnectTimeoutMs);

    if (immediate) {
      void attemptReconnect();
    } else {
      // Short initial delay before first poll when Host drops, then retry every 2-3s.
      scheduleNextAttempt(Math.min(1000, reconnectRetryIntervalMs));
    }
  };

  if (params.initialLink) {
    wireActiveLink(params.initialLink);
  } else {
    startReconnectLoop(params.initialReconnectReason ?? 'กำลังเชื่อมต่อกลับเข้าห้อง...', true);
  }

  return {
    send: msg => {
      if (closedByUser || permanentlyClosed) return;
      if (msg.type === 'SYNC') {
        currentMatchId = msg.state.id;
        harvestOwnLifeCards(msg.state, params.myPlayerId, ownLifeCards);
      }
      activeLink?.send(msg);
    },
    onMessage: cb => {
      messageListeners.add(cb);
      if (buffer.length > 0) {
        const pending = buffer.splice(0, buffer.length);
        pending.forEach(message => cb(message));
      }
      return () => messageListeners.delete(cb);
    },
    onClose: cb => {
      closeListeners.add(cb);
      if (permanentlyClosed) cb();
      return () => closeListeners.delete(cb);
    },
    onConnectionStatus: cb => {
      statusListeners.add(cb);
      cb(currentStatus);
      return () => statusListeners.delete(cb);
    },
    close: () => {
      closedByUser = true;
      reconnecting = false;
      clearReconnectTimers();
      cleanupPendingAttempt();
      activeLink?.close();
      activeLink = null;
      try {
        activePeer?.destroy();
      } catch {}
      activePeer = null;
    },
  };
}

export interface HostRoomOptions extends TransportTimingOptions {
  /** Phase 5 room rule mode; defaults to HYBRID so all 1,833 cards stay playable. */
  ruleMode?: RoomRuleMode;
  /** Optional deterministic room code override (mainly for testing). */
  roomCode?: string;
}

export function hostRoom(
  mode: RoomMode,
  local: PlayerSetup,
  buildState: (setups: PlayerSetup[]) => GameState,
  handlers: RoomHandlers,
  options: HostRoomOptions = {}
): HostController {
  const { min, max } = ROOM_LIMITS[mode];
  const ruleMode: RoomRuleMode = options.ruleMode ?? 'HYBRID';
  const peerFactory = options.peerFactory ?? createDefaultPeer;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const disconnectTimeoutMs = options.disconnectTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  let cancelled = false;
  let started = false;
  let peer: PeerLike | null = null;
  let roomCode = '';
  let activeTransport: HostMatchTransport | null = null;
  const guests: GuestEntry[] = [];

  const joinedGuests = () => guests.filter(g => g.setup);
  const names = () => [local.name, ...joinedGuests().map(g => g.setup!.name)];

  const publishRoster = () => {
    const roster = names();
    handlers.onPlayers?.(roster, max);
    joinedGuests().forEach(g => g.link.send({ type: 'ROOM', mode, capacity: max, names: roster, ruleMode }));
    if (roster.length < min) {
      handlers.onStatus(`รอเพื่อนเข้าห้อง... (${roster.length}/${max})`);
    } else {
      handlers.onStatus(
        mode === 'DUEL' ? 'เพื่อนเข้าห้องแล้ว' : `ผู้เล่นครบขั้นต่ำแล้ว (${roster.length}/${max}) กดเริ่มเกมได้เลย`
      );
    }
  };

  const startMatch = () => {
    const ready = joinedGuests();
    if (started || cancelled || ready.length + 1 < min) return;
    started = true;

    const setups = [local, ...ready.map(g => g.setup!)];
    const initialState: GameState = { ...buildState(setups), ruleMode };
    const hostToken = generateReconnectToken();
    const playerRegistry: Record<string, PlayerRegistryEntry> = {
      [HOST_PLAYER_ID]: {
        playerId: HOST_PLAYER_ID,
        seat: 0,
        name: local.name,
        reconnectToken: hostToken,
      },
    };

    ready.forEach((guest, index) => {
      const pid = playerIdForSeat(index + 1);
      guest.playerId = pid;
      playerRegistry[pid] = {
        playerId: pid,
        seat: index + 1,
        name: guest.setup!.name,
        reconnectToken: generateReconnectToken(),
      };
    });

    ready.forEach(guest => {
      guest.link.send({
        type: 'START',
        state: redactLifeCardsForViewer(initialState, guest.playerId),
        myPlayerId: guest.playerId,
        reconnectToken: playerRegistry[guest.playerId].reconnectToken,
      });
    });

    // Anybody who connected but never said hello is not part of the match.
    guests.filter(g => !g.setup).forEach(g => g.link.close());

    activeTransport = createHostMatchTransport({
      initialState,
      playerRegistry,
      initialGuests: ready.map(g => ({ playerId: g.playerId, link: g.link })),
      peer,
      timing: options,
    });

    handlers.onReady({
      link: activeTransport.link,
      role: 'host',
      myPlayerId: HOST_PLAYER_ID,
      myPlayerName: local.name,
      code: roomCode,
      reconnectToken: hostToken,
      playerRegistry,
      initialState,
    });
  };

  const begin = async (attempt: number) => {
    if (cancelled) return;
    const code = options.roomCode ? normalizeRoomCode(options.roomCode) : generateRoomCode();
    const nextPeer = await peerFactory(peerIdForRoomCode(code));
    if (cancelled) {
      try {
        nextPeer.destroy();
      } catch {}
      return;
    }
    peer = nextPeer;

    peer.on('open', () => {
      if (cancelled) return;
      roomCode = code;
      handlers.onCode?.(code);
      publishRoster();
    });

    peer.on('connection', (conn: DataConnectionLike) => {
      if (started) {
        if (activeTransport) {
          activeTransport.handleIncomingConnection(conn);
        } else {
          sendRejectAndClose(conn, 'เกมในห้องนี้เริ่มไปแล้ว');
        }
        return;
      }
      if (guests.length >= max - 1) return sendRejectAndClose(conn, 'ห้องเต็มแล้ว');

      const entry: GuestEntry = {
        playerId: playerIdForSeat(guests.length + 1),
        conn,
        setup: null,
        link: createRawLink(conn, {
          heartbeatIntervalMs,
          disconnectTimeoutMs,
          handshake: msg => {
            if (msg.type !== 'HELLO' || started) return 'pass';
            if (ruleMode === 'AUTO_STRICT') {
              const offender = deckViolatesAutoStrict(msg.setup.mainDeck);
              if (offender) {
                sendRejectAndClose(
                  conn,
                  `โหมด Auto-Strict รองรับเฉพาะการ์ดที่ระบบเล่นได้อัตโนมัติ — เด็คของคุณมี "${offender.name}" ที่ยังไม่รองรับ`
                );
                return 'consumed';
              }
            }
            entry.setup = msg.setup;
            publishRoster();
            if (mode === 'DUEL') startMatch();
            return 'consumed';
          },
        }),
      };
      guests.push(entry);
      handlers.onStatus('เพื่อนกำลังเชื่อมต่อ...');

      entry.link.onClose(() => {
        if (started) return;
        const index = guests.indexOf(entry);
        if (index !== -1) guests.splice(index, 1);
        if (!cancelled) publishRoster();
      });
    });

    peer.on('disconnected', () => {
      if (started && !cancelled && peer && !peer.destroyed) {
        try {
          peer.reconnect?.();
        } catch {}
      }
    });

    peer.on('error', (err: { type?: string; message?: string }) => {
      if (cancelled || started) return;
      if (err.type === 'unavailable-id' && attempt < 5 && !options.roomCode) {
        peer?.destroy();
        void begin(attempt + 1);
        return;
      }
      handlers.onError(
        err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error'
          ? 'เชื่อมต่อเซิร์ฟเวอร์จับคู่ไม่ได้ ลองใหม่อีกครั้ง'
          : `สร้างห้องไม่สำเร็จ (${err.type ?? 'unknown'})`
      );
    });
  };

  begin(0).catch(() => handlers.onError('โหลดระบบเชื่อมต่อไม่สำเร็จ'));

  return {
    start: startMatch,
    cancel: () => {
      cancelled = true;
      if (!started) {
        guests.forEach(g => g.link.close());
        try {
          peer?.destroy();
        } catch {}
      }
    },
  };
}

export interface JoinRoomOptions extends TransportTimingOptions {}

export function joinRoom(
  rawCode: string,
  local: PlayerSetup,
  handlers: RoomHandlers,
  options: JoinRoomOptions = {}
): RoomController {
  const code = normalizeRoomCode(rawCode);
  const peerFactory = options.peerFactory ?? createDefaultPeer;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const disconnectTimeoutMs = options.disconnectTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  let cancelled = false;
  let peer: PeerLike | null = null;
  let rawLink: RawLink | null = null;
  let matched = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;

  const fail = (message: string) => {
    if (cancelled || matched) return;
    if (timeout) clearTimeout(timeout);
    handlers.onError(message);
    rawLink?.close();
    try {
      peer?.destroy();
    } catch {}
  };

  (async () => {
    if (cancelled) return;
    handlers.onStatus('กำลังค้นหาห้อง...');
    peer = await peerFactory();
    if (cancelled) {
      try {
        peer.destroy();
      } catch {}
      return;
    }

    timeout = setTimeout(() => fail('เชื่อมต่อห้องไม่สำเร็จ (หมดเวลา) ตรวจสอบรหัสห้องแล้วลองใหม่'), CONNECT_TIMEOUT_MS);

    peer.on('error', (err: { type?: string }) => {
      if (matched) return;
      if (err.type === 'peer-unavailable') {
        fail(`ไม่พบห้อง ${code} — ตรวจสอบรหัส หรือให้โฮสต์สร้างห้องก่อน`);
      } else {
        fail(`เชื่อมต่อไม่สำเร็จ (${err.type ?? 'unknown'})`);
      }
    });

    peer.on('open', () => {
      if (cancelled || !peer) return;
      const conn: DataConnectionLike = peer.connect(peerIdForRoomCode(code), { reliable: true });

      rawLink = createRawLink(conn, {
        heartbeatIntervalMs,
        disconnectTimeoutMs,
        handshake: msg => {
          if (msg.type === 'REJECT') {
            fail(msg.reason);
            return 'consumed';
          }
          if (msg.type === 'ROOM') {
            // Connected: from here the host decides when the match begins, so stop the connect timeout.
            if (timeout) clearTimeout(timeout);
            handlers.onPlayers?.(msg.names, msg.capacity);
            handlers.onStatus(
              msg.mode === 'DUEL'
                ? 'เข้าห้องแล้ว กำลังเริ่มเกม...'
                : `เข้าห้องแล้ว รอโฮสต์กดเริ่มเกม (${msg.names.length}/${msg.capacity})`
            );
            return 'consumed';
          }
          if (msg.type === 'START') {
            matched = true;
            if (timeout) clearTimeout(timeout);
            const restoredInitialState = restoreOwnLifeCardsFromSetup(msg.state, local, msg.myPlayerId);
            const ownLifeCards: Record<string, Card> = {};
            harvestOwnLifeCards(restoredInitialState, msg.myPlayerId, ownLifeCards);
            const token = msg.reconnectToken ?? generateReconnectToken();
            const resilientLink = createResilientGuestLink({
              roomCode: code,
              matchId: restoredInitialState.id,
              myPlayerId: msg.myPlayerId,
              reconnectToken: token,
              ownLifeCards,
              initialLink: rawLink!,
              initialPeer: peer,
              timing: options,
            });
            handlers.onReady({
              link: resilientLink,
              role: 'guest',
              myPlayerId: msg.myPlayerId,
              myPlayerName: local.name,
              code,
              reconnectToken: token,
              initialState: restoredInitialState,
            });
            return 'done';
          }
          return 'pass';
        },
      });

      rawLink.onClose(() => {
        if (!matched) fail('การเชื่อมต่อกับห้องถูกตัด');
      });

      const sendHello = () => {
        if (cancelled || matched) return;
        handlers.onStatus('พบห้องแล้ว กำลังเข้าร่วม...');
        conn.send(encodeNetMessage({ type: 'HELLO', setup: redactLifeCardsInSetup(local) }));
      };

      if (conn.open) {
        sendHello();
      } else {
        conn.on('open', sendHello);
      }
    });
  })().catch(() => fail('โหลดระบบเชื่อมต่อไม่สำเร็จ'));

  return {
    cancel: () => {
      cancelled = true;
      if (timeout) clearTimeout(timeout);
      if (!matched) {
        rawLink?.close();
        try {
          peer?.destroy();
        } catch {}
      }
    },
  };
}

export interface ReconnectGuestParams {
  roomId: string;
  matchId: string;
  playerId: string;
  playerName: string;
  reconnectToken: string;
  ownLifeCards?: Record<string, Card>;
  lastKnownState: GameState;
}

/**
 * Guest Reload Recovery: immediately returns a live MatchSession whose RoomLink
 * starts in RECONNECTING mode and polls the Host's roomId until RECONNECT_ACK
 * restores the latest sanitized snapshot.
 */
export function reconnectGuestRoom(
  params: ReconnectGuestParams,
  options: TransportTimingOptions = {}
): MatchSession {
  const code = normalizeRoomCode(params.roomId);
  const resilientLink = createResilientGuestLink({
    roomCode: code,
    matchId: params.matchId,
    myPlayerId: params.playerId,
    reconnectToken: params.reconnectToken,
    ownLifeCards: params.ownLifeCards,
    initialLink: null,
    initialPeer: null,
    initialReconnectReason: `กำลังเชื่อมต่อกลับเข้าห้อง ${code}...`,
    timing: options,
  });

  return {
    link: resilientLink,
    role: 'guest',
    myPlayerId: params.playerId,
    myPlayerName: params.playerName,
    code,
    reconnectToken: params.reconnectToken,
    initialState: params.lastKnownState,
    reconnected: true,
  };
}

export interface ResumeHostParams {
  roomId: string;
  state: GameState;
  winnerName: string | null;
  playerRegistry: Record<string, PlayerRegistryEntry>;
}

/**
 * Host Reload Recovery: restores authoritative state, reclaims the EXACT same
 * PeerJS roomId with exponential/stepped backoff specifically handling
 * `unavailable-id` race conditions, and waits up to 45s for guests to rejoin.
 */
export function resumeHostRoom(
  params: ResumeHostParams,
  options: TransportTimingOptions = {}
): MatchSession {
  const code = normalizeRoomCode(params.roomId);
  const peerFactory = options.peerFactory ?? createDefaultPeer;
  const disconnectTimeoutMs = options.disconnectTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
  const backoffSchedule = options.unavailableIdBackoffMs ?? UNAVAILABLE_ID_BACKOFF_MS;
  const deadlineAt = Date.now() + disconnectTimeoutMs;

  let cancelled = false;
  let opened = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAttemptPeer: PeerLike | null = null;

  const registeredGuestIds = Object.values(params.playerRegistry)
    .filter(entry => entry.playerId !== HOST_PLAYER_ID)
    .sort((a, b) => a.seat - b.seat)
    .map(entry => entry.playerId);

  const transport = createHostMatchTransport({
    initialState: params.state,
    initialWinner: params.winnerName,
    playerRegistry: params.playerRegistry,
    initialGuests: registeredGuestIds.map(playerId => ({ playerId, link: null })),
    timing: options,
    initialReclaiming: {
      reason: `กำลังกู้คืนห้อง ${code} บนเซิร์ฟเวอร์...`,
      deadlineAt,
    },
    onCloseCleanup: () => {
      cancelled = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      try {
        activeAttemptPeer?.destroy();
      } catch {}
      activeAttemptPeer = null;
    },
  });

  const reclaimPeerId = async (attempt: number) => {
    if (cancelled || opened) return;
    if (Date.now() >= deadlineAt) {
      transport.failPermanent(`ไม่สามารถกู้คืนห้อง ${code} ได้ภายในเวลาที่กำหนด`);
      return;
    }

    let attemptFailed = false;
    const scheduleRetry = (delayMs: number, statusReason: string) => {
      if (attemptFailed || cancelled || opened) return;
      attemptFailed = true;
      try {
        activeAttemptPeer?.destroy();
      } catch {}
      activeAttemptPeer = null;
      if (Date.now() + delayMs >= deadlineAt) {
        transport.failPermanent(`ไม่สามารถกู้คืนห้อง ${code} ได้ภายในเวลาที่กำหนด`);
        return;
      }
      transport.setReclaimingStatus(true, statusReason, deadlineAt);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void reclaimPeerId(attempt + 1);
      }, delayMs);
    };

    try {
      const candidatePeer = await peerFactory(peerIdForRoomCode(code));
      if (cancelled || opened) {
        try {
          candidatePeer.destroy();
        } catch {}
        return;
      }
      activeAttemptPeer = candidatePeer;

      candidatePeer.on('open', () => {
        if (cancelled || attemptFailed || opened) return;
        opened = true;
        transport.attachPeer(candidatePeer);
        transport.setReclaimingStatus(false);
      });

      candidatePeer.on('error', (err: { type?: string }) => {
        if (cancelled || opened) return;
        const delayMs = backoffSchedule[Math.min(attempt, backoffSchedule.length - 1)] ?? 2000;
        if (err.type === 'unavailable-id') {
          scheduleRetry(delayMs, `เซิร์ฟเวอร์กำลังปล่อยรหัสห้อง ${code} — กำลังลองใหม่...`);
          return;
        }
        if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
          scheduleRetry(delayMs, `กำลังเชื่อมต่อเซิร์ฟเวอร์เพื่อกู้คืนห้อง ${code}...`);
          return;
        }
        transport.failPermanent(`กู้คืนห้องไม่สำเร็จ (${err.type ?? 'unknown'})`);
      });
    } catch {
      const delayMs = backoffSchedule[Math.min(attempt, backoffSchedule.length - 1)] ?? 2000;
      scheduleRetry(delayMs, `กำลังลองกู้คืนห้อง ${code} อีกครั้ง...`);
    }
  };

  void reclaimPeerId(0);

  const hostEntry = params.playerRegistry[HOST_PLAYER_ID];
  return {
    link: transport.link,
    role: 'host',
    myPlayerId: HOST_PLAYER_ID,
    myPlayerName: hostEntry?.name ?? params.state.players[HOST_PLAYER_ID]?.name ?? 'โฮสต์',
    code,
    reconnectToken: hostEntry?.reconnectToken,
    playerRegistry: params.playerRegistry,
    initialState: params.state,
    reconnected: true,
  };
}

