import { GameState, PlayerState, CardInstance, MagicSubtype } from './types';
import { executeCardAbility, expireModifiersAt, clearEndOfTurnModifiers } from './abilityEngine';
import { changeAvatarControl, moveCardBetweenZones } from './gameRules';
import { runGameTransaction } from './gameTransaction';
import { appendGameEvents } from './gameEvents';
import { recomputeContinuousEffects } from './continuousEffects';

export function isFirstPlayerFirstTurn(state: GameState, playerId: string): boolean {
  return state.turnNumber === 1 && state.playerOrder[0] === playerId && state.playerOrder[state.currentTurnPlayerIndex] === playerId;
}

function clearInstanceAiActivatedClauses(card: CardInstance): CardInstance {
  const clearedAttachments = card.attachedInstances.some(att => att.aiActivatedClausesThisTurn?.length)
    ? card.attachedInstances.map(clearInstanceAiActivatedClauses)
    : card.attachedInstances;
  if (!card.aiActivatedClausesThisTurn && clearedAttachments === card.attachedInstances) return card;
  return {
    ...card,
    aiActivatedClausesThisTurn: undefined,
    attachedInstances: clearedAttachments
  };
}

/** Phase 10: clears per-turn AI activated clause usage across every active field zone. */
export function clearAiActivatedClausesForTurn(state: GameState): GameState {
  let changed = false;
  const players = Object.fromEntries(
    Object.entries(state.players).map(([pid, player]) => {
      const avatarZone = player.avatarZone.map(clearInstanceAiActivatedClauses);
      const constructZone = player.constructZone.map(clearInstanceAiActivatedClauses);
      const magicZone = player.magicZone.map(clearInstanceAiActivatedClauses);
      const playerChanged =
        avatarZone.some((c, i) => c !== player.avatarZone[i]) ||
        constructZone.some((c, i) => c !== player.constructZone[i]) ||
        magicZone.some((c, i) => c !== player.magicZone[i]);
      if (!playerChanged) return [pid, player];
      changed = true;
      return [pid, { ...player, avatarZone, constructZone, magicZone }];
    })
  );
  const landMagicZone = state.landMagicZone ? clearInstanceAiActivatedClauses(state.landMagicZone) : state.landMagicZone;
  if (landMagicZone !== state.landMagicZone) changed = true;
  return changed ? { ...state, players, landMagicZone } : state;
}

export function nextPhaseAfterMain(state: GameState, playerId: string): 'BATTLE' | 'END' {
  return isFirstPlayerFirstTurn(state, playerId) ? 'END' : 'BATTLE';
}

/**
 * UI label for the MAIN-phase advance button. Derived from nextPhaseAfterMain()
 * so the button always describes the transition the engine will actually perform
 * (the first player's Turn 1 has no Battle Phase — Rule Book 3.2 p.22).
 */
export function mainPhaseAdvanceLabel(state: GameState, playerId: string): string {
  return nextPhaseAfterMain(state, playerId) === 'END' ? 'จบ Main → End Phase' : 'เข้า Battle Phase';
}

export function transitionGamePhase(state: GameState, playerId: string, nextPhase: GameState['currentPhase']): GameState {
  if (!state.players[playerId] || state.playerOrder[state.currentTurnPlayerIndex] !== playerId || state.currentPhase === nextPhase) return state;
  const nextTurnNumber = nextPhase === 'DRAW' && state.currentPhase === 'END' ? state.turnNumber + 1 : state.turnNumber;
  const transitioned = recomputeContinuousEffects({ ...state, currentPhase: nextPhase });
  return appendGameEvents(transitioned, [
    { type: 'PHASE_ENDED', phase: state.currentPhase, playerId, turnNumber: state.turnNumber, eventId: `${state.id}:phase-ended:${state.currentPhase}:${state.turnNumber}:${playerId}` },
    { type: 'PHASE_STARTED', phase: nextPhase, playerId, turnNumber: nextTurnNumber, eventId: `${state.id}:phase-started:${nextPhase}:${nextTurnNumber}:${playerId}` }
  ]);
}

export function executeDrawPhase(inputState: GameState): GameState {
  const currentTurnPlayerId = inputState.playerOrder[inputState.currentTurnPlayerIndex];
  if (!currentTurnPlayerId || !inputState.players[currentTurnPlayerId]) throw new Error('Player not found');
  // Rule Book 3.2 Game Setup step 3 (p.19): the opening-hand Mulligan resolves
  // for every player before the Turn 1 Draw Phase may run.
  if (inputState.pendingMulliganPlayerId) {
    throw new Error('Mulligan must be resolved before the Draw Phase (Rule Book 3.2 p.19)');
  }

  const transaction = runGameTransaction(inputState, draft => {
    const expiredState = clearAiActivatedClausesForTurn(expireModifiersAt(draft, 'DRAW_PHASE', currentTurnPlayerId));
    const state: GameState = {
      ...expiredState,
      players: Object.fromEntries(Object.entries(expiredState.players).map(([playerId, player]) => [playerId, {
        ...player,
        usedMagicTypesThisTurn: new Set<MagicSubtype>(),
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 }
      }]))
    };
    const player = state.players[currentTurnPlayerId];
    if (!player) return null;

    let drawCount = 1;
    if (state.turnNumber === 1 && state.currentTurnPlayerIndex === 0) drawCount = 2;
    else if (player.hand.length < 3) drawCount = 3 - player.hand.length;

    let nextState = state;
    const misplacedLifeIds = player.deck.filter(card => card.card.type === 'Life').map(card => card.instanceId);
    for (const instanceId of misplacedLifeIds) {
      const movement = moveCardBetweenZones(nextState, {
        instanceId, actorId: currentTurnPlayerId, destination: 'lifeDeck', destinationPlayerId: currentTurnPlayerId
      });
      if (!movement.ok) return null;
      nextState = movement.state;
    }

    const drawIds = nextState.players[currentTurnPlayerId].deck.slice(0, drawCount).map(card => card.instanceId);
    for (const instanceId of drawIds) {
      const movement = moveCardBetweenZones(nextState, {
        instanceId, actorId: currentTurnPlayerId, destination: 'hand', destinationPlayerId: currentTurnPlayerId
      });
      if (!movement.ok) return null;
      const movedPlayer = movement.state.players[currentTurnPlayerId];
      nextState = {
        ...movement.state,
        players: { ...movement.state.players, [currentTurnPlayerId]: {
          ...movedPlayer,
          hand: movedPlayer.hand.map(card => card.instanceId === instanceId ? { ...card, isFaceUp: true } : card)
        } }
      };
    }

    // "พี่หน่วง" (BT06-024): Avatars relocated into the Magic Zone are summoned to
    // their controller's Avatar Zone at the start of that player's next Main Phase.
    const dueDelayedSummons = (nextState.pendingDelayedSummons ?? []).filter(entry =>
      entry.playerId === currentTurnPlayerId && entry.registeredTurnNumber < nextState.turnNumber);
    let delayedState = nextState;
    for (const entry of dueDelayedSummons) {
      const card = delayedState.players[currentTurnPlayerId]?.magicZone.find(item => item.instanceId === entry.instanceId);
      if (!card || card.card.type !== 'Avatar') continue;
      const moved = moveCardBetweenZones(delayedState, {
        instanceId: entry.instanceId, actorId: currentTurnPlayerId, destination: 'avatarZone',
        destinationPlayerId: currentTurnPlayerId, effectMove: true
      });
      if (!moved.ok) continue;
      const movedPlayer = moved.state.players[currentTurnPlayerId];
      delayedState = {
        ...moved.state,
        players: { ...moved.state.players, [currentTurnPlayerId]: {
          ...movedPlayer,
          avatarZone: movedPlayer.avatarZone.map(item => item.instanceId === entry.instanceId
            ? { ...item, isFaceUp: true, isRested: false, layerModifiers: [] } : item),
          magicZone: movedPlayer.magicZone.filter(item => item.instanceId !== entry.instanceId)
        } },
        pendingDelayedSummons: (moved.state.pendingDelayedSummons ?? []).filter(item => item.instanceId !== entry.instanceId)
      };
    }
    nextState = delayedState;
    const updatedPlayer = nextState.players[currentTurnPlayerId];
    const deckOutEvents = player.deck.filter(card => card.card.type !== 'Life').length < drawCount ? [{
      timestamp: Date.now(),
      type: 'PLAYER_DECK_OUT',
      description: `${player.name} ran out of cards in deck and lost the game.`,
      actorId: player.id
    }] : [];
    nextState = {
      ...nextState,
      currentPhase: 'MAIN',
      players: { ...nextState.players, [currentTurnPlayerId]: {
        ...updatedPlayer,
        avatarZone: updatedPlayer.avatarZone.map(avatar =>
          // "น้ำซุปชาบู" (CC01-048 / KD03-018): a suppressed Avatar does not wake "ทุกกรณี".
          avatar.readySuppressTurn !== undefined && avatar.readySuppressTurn >= nextState.turnNumber
            ? avatar
            : { ...avatar, isRested: false }),
        pendingLifeEffects: []
      } },
      eventLog: [
        ...nextState.eventLog,
        ...deckOutEvents,
        {
          timestamp: Date.now(),
          type: 'DRAW_PHASE_COMPLETE',
          description: `${player.name} drew ${drawIds.length} card(s) and awakened avatars. Transitioned to Main Phase.`,
          actorId: player.id
        }
      ]
    };

    // Rule Book 3.2 p.21–22: Draw + Awaken happen simultaneously in Draw Phase, then
    // transition into Main Phase BEFORE resolving LIFE Card abilities flipped on the prior turn.
    nextState = appendGameEvents(nextState, [
      { type: 'PHASE_ENDED', phase: 'DRAW', playerId: currentTurnPlayerId, turnNumber: inputState.turnNumber, eventId: `${inputState.id}:phase-ended:DRAW:${inputState.turnNumber}:${currentTurnPlayerId}` },
      { type: 'PHASE_STARTED', phase: 'MAIN', playerId: currentTurnPlayerId, turnNumber: inputState.turnNumber, eventId: `${inputState.id}:phase-started:MAIN:${inputState.turnNumber}:${currentTurnPlayerId}` }
    ]);

    for (const lifeCardId of player.pendingLifeEffects ?? []) {
      const lifeCard = updatedPlayer.lifeDeck.find(card => card.instanceId === lifeCardId);
      if (!lifeCard?.isFaceUp) continue;
      const result = executeCardAbility(nextState, currentTurnPlayerId, lifeCard, 'LIFE_FLIP');
      nextState = result.state;
      if (result.logs.length > 0) nextState = {
        ...nextState,
        eventLog: [...nextState.eventLog, ...result.logs.map(description => ({
          timestamp: Date.now(), type: 'LIFE_FLIP', description, actorId: currentTurnPlayerId
        }))]
      };
    }
    return nextState;
  }, [], { allowPendingPlayerChoice: true });

  if (transaction.ok === false) throw new Error(`Draw Phase transaction failed: ${transaction.reason}`);
  return transaction.state;
}

/** Final End Phase transition shared by offline and multiplayer discard commands. */
export function finishEndPhaseTurn(state: GameState): GameState {
  const activePlayerId = state.playerOrder[state.currentTurnPlayerIndex];
  if (state.currentPhase !== 'END' || state.pendingEndPhaseDiscardPlayerId || !activePlayerId || state.playerOrder.length === 0 ||
    (state.players[activePlayerId]?.hand.length ?? 0) > 7) return state;
  const turnNumber = state.turnNumber + 1;
  const nextIndex = (state.currentTurnPlayerIndex + 1) % state.playerOrder.length;
  const nextPlayerId = state.playerOrder[nextIndex];
  let prepared = state;
  // Temporary control changes (e.g. "แอสการ์ดคือสถานที่ไม่ใช่ผู้คน") expire at the
  // End Phase of the turn they were made in: the Avatar returns to its previous
  // controller while it is still on a field zone under the temporary controller.
  for (const entry of state.temporaryControlChanges ?? []) {
    if (entry.turnNumber !== state.turnNumber) continue;
    const holderId = state.playerOrder.find(pid => state.players[pid]?.avatarZone.some(item => item.instanceId === entry.instanceId));
    const avatar = holderId ? state.players[holderId].avatarZone.find(item => item.instanceId === entry.instanceId) : undefined;
    if (!avatar || avatar.controllerId !== entry.temporaryControllerId) continue;
    const restored = changeAvatarControl(prepared, activePlayerId, entry.instanceId, entry.previousControllerId);
    if (restored.ok) {
      prepared = restored.state;
    } else {
      // Rule gap: the previous controller's Avatar Zone may have filled up during
      // the turn. The Avatar stays where it is and the failure is logged publicly.
      prepared = {
        ...prepared,
        eventLog: [...prepared.eventLog, {
          timestamp: Date.now(),
          type: 'CONTROL_RESTORE_FAILED',
          description: `ไม่สามารถคืนการควบคุม "${avatar.card.name}" ให้ ${state.players[entry.previousControllerId]?.name ?? entry.previousControllerId} ได้ (${restored.reason ?? 'unknown'})`,
          actorId: activePlayerId
        }]
      };
    }
  }
  prepared = {
    ...prepared,
    temporaryControlChanges: (prepared.temporaryControlChanges ?? []).filter(entry => entry.turnNumber !== state.turnNumber)
  };
  const dueDestructions = state.playerOrder.flatMap(id => state.players[id]?.avatarZone ?? [])
    .filter(avatar => avatar.destroyAtEndPhase?.playerId === activePlayerId &&
      avatar.destroyAtEndPhase.turnNumber === state.turnNumber);
  for (const avatar of dueDestructions) {
    const moved = moveCardBetweenZones(prepared, {
      instanceId: avatar.instanceId, actorId: activePlayerId, destination: 'hell',
      destinationPlayerId: avatar.originalOwnerId ?? avatar.ownerId, effectMove: true, cause: 'EFFECT'
    });
    if (!moved.ok) return state;
    prepared = moved.state;
    if (prepared.pendingExitPrevention) return prepared;
  }
  // "จอย มนุษย์ดาว R18" (BT06-016): Servants summoned from Magic Zone return
  // to their controller's Magic Zone during the End Phase of that turn.
  const dueMagicReturns = (prepared.pendingMagicZoneReturns ?? []).filter(entry =>
    entry.playerId === activePlayerId && entry.turnNumber === state.turnNumber);
  for (const entry of dueMagicReturns) {
    const onAvatarZone = prepared.players[entry.playerId]?.avatarZone.some(avatar => avatar.instanceId === entry.instanceId);
    if (!onAvatarZone) continue;
    const moved = moveCardBetweenZones(prepared, {
      instanceId: entry.instanceId,
      actorId: activePlayerId,
      destination: 'magicZone',
      destinationPlayerId: entry.playerId,
      effectMove: true
    });
    if (moved.ok) {
      prepared = moved.state;
    }
  }
  prepared = {
    ...prepared,
    pendingMagicZoneReturns: (prepared.pendingMagicZoneReturns ?? []).filter(entry =>
      !(entry.playerId === activePlayerId && entry.turnNumber === state.turnNumber))
  };
  const transaction = runGameTransaction(prepared, draft => {
    let nextState = clearEndOfTurnModifiers(draft);
    for (const playerId of state.playerOrder) {
      const player = nextState.players[playerId];
      if (!player) continue;
      nextState = { ...nextState, players: { ...nextState.players, [playerId]: {
        ...player, avatarZone: player.avatarZone.map(avatar => {
          const wakeModifier = avatar.controllerId === activePlayerId &&
            avatar.attachedInstances.some(attached => attached.card.type === 'Magic' && attached.card.subtype === 'Modification' &&
              attached.card.mainEffect.trim() === 'Avatar ที่สวมใส่การ์ดใบนี้จะกลับมาเป็นสภาพตื่น ตอน End Phase');
          // "น้ำซุปชาบู" (CC01-048 / KD03-018): the post-attack suppression blocks every wake,
          // including the End Phase wake modifier, until the suppression expires.
          const suppressed = avatar.readySuppressTurn !== undefined && avatar.readySuppressTurn >= state.turnNumber;
          const expiredSuppress = avatar.readySuppressTurn !== undefined && avatar.readySuppressTurn <= state.turnNumber;
          const nextBlanked = avatar.abilitiesBlankedUntilTurnNumber !== undefined && avatar.abilitiesBlankedUntilTurnNumber <= state.turnNumber
            ? undefined
            : avatar.abilitiesBlankedUntilTurnNumber;
          if (wakeModifier && !suppressed) {
            return {
              ...avatar,
              isRested: false,
              abilitiesBlankedUntilTurnNumber: nextBlanked,
              ...(expiredSuppress ? { readySuppressTurn: undefined } : {})
            };
          }
          return {
            ...avatar,
            abilitiesBlankedUntilTurnNumber: nextBlanked,
            ...(expiredSuppress ? { readySuppressTurn: undefined } : {})
          };
        })
      } } };
    }
    // Expire one-shot keyword grants whose printed duration ("จนจบเทิร์นถัดไป
    // ของฝ่ายตรงข้าม") ended with this turn, plus turn-scoped "โรงบาล" locks.
    nextState = {
      ...nextState,
      players: Object.fromEntries(Object.entries(nextState.players).map(([pid, player]) => {
        const remainingHospital = player.hospitalRestrictedCardNamesThisTurn
          ? Object.fromEntries(Object.entries(player.hospitalRestrictedCardNamesThisTurn).filter(([, turn]) => turn > state.turnNumber))
          : undefined;
        return [pid, {
          ...player,
          hospitalRestrictedCardNamesThisTurn: remainingHospital && Object.keys(remainingHospital).length > 0 ? remainingHospital : undefined,
          avatarZone: player.avatarZone.map(avatar => avatar.keywordGrants?.some(grant => grant.expiresAtTurnNumber !== undefined && grant.expiresAtTurnNumber <= state.turnNumber)
            ? { ...avatar, keywordGrants: avatar.keywordGrants.filter(grant => grant.expiresAtTurnNumber === undefined || grant.expiresAtTurnNumber > state.turnNumber) }
            : avatar)
        }];
      }))
    };
    // "ยานรายการ เถียงทันหน่วง" (BT07-072) continuous End Phase draw: while the
    // controller has "พี่หน่วง" on their Avatar Zone and an opponent Avatar in
    // their Magic Zone, they draw 1 card during their own End Phase.
    const talkShow = nextState.players[activePlayerId]?.constructZone.find(card => card.card.printId === 'BT07-072');
    const talkShowPlayer = nextState.players[activePlayerId];
    const talkShowConditionMet = !!talkShow && !!talkShowPlayer &&
      talkShowPlayer.avatarZone.some(avatar => avatar.card.name.includes('พี่หน่วง')) &&
      talkShowPlayer.magicZone.some(card => card.card.type === 'Avatar' && card.controllerId !== activePlayerId);
    if (talkShowConditionMet && talkShowPlayer.deck.some(card => card.card.type !== 'Life')) {
      const drawCard = talkShowPlayer.deck.find(card => card.card.type !== 'Life')!;
      const moved = moveCardBetweenZones(nextState, {
        instanceId: drawCard.instanceId, actorId: activePlayerId, destination: 'hand',
        destinationPlayerId: activePlayerId, effectMove: true
      });
      if (moved.ok) {
        const drawnPlayer = moved.state.players[activePlayerId];
        nextState = {
          ...moved.state,
          players: { ...moved.state.players, [activePlayerId]: {
            ...drawnPlayer,
            hand: drawnPlayer.hand.map(card => card.instanceId === drawCard.instanceId ? { ...card, isFaceUp: true } : card)
          } },
          eventLog: [...nextState.eventLog, {
            timestamp: Date.now(),
            type: 'CARD_DRAWN',
            description: '"ยานรายการ เถียงทันหน่วง": จั่วการ์ด 1 ใบในช่วง End Phase',
            actorId: activePlayerId
          }]
        };
      }
    }
    const clearedActivatedState = clearAiActivatedClausesForTurn(nextState);
    const nextPlayer = clearedActivatedState.players[nextPlayerId];
    // A round completes when the turn rotation returns to the player who opened
    // it (Ad-Mua: the round counter drives the Global Round 1 no-battle window).
    const roundStartId = state.roundStartPlayerId ?? state.playerOrder[0];
    const wrapsRound = nextPlayerId === roundStartId;
    return {
      ...clearedActivatedState,
      currentTurnPlayerIndex: nextIndex,
      currentPhase: 'DRAW',
      turnNumber,
      roundNumber: wrapsRound ? state.roundNumber + 1 : state.roundNumber,
      roundStartPlayerId: roundStartId,
      stateRevision: (prepared.stateRevision ?? 0) + 1,
      eventLog: [
        ...clearedActivatedState.eventLog,
        { timestamp: Date.now(), type: 'TURN_ENDED', description: `${state.players[activePlayerId]?.name ?? activePlayerId} ended the turn.`, actorId: activePlayerId },
        { timestamp: Date.now(), type: 'TURN_STARTED', description: `${nextPlayer?.name ?? nextPlayerId} started turn ${turnNumber}.`, actorId: nextPlayerId },
        ...(wrapsRound ? [{
          timestamp: Date.now(),
          type: 'ROUND_STARTED',
          description: `เริ่มรอบที่ ${state.roundNumber + 1}`,
          actorId: nextPlayerId
        }] : [])
      ]
    };
  }, [
    { type: 'PHASE_ENDED', phase: 'END', playerId: activePlayerId, turnNumber: state.turnNumber, eventId: `${state.id}:phase-ended:END:${state.turnNumber}:${activePlayerId}` },
    { type: 'TURN_ENDED', playerId: activePlayerId, turnNumber: state.turnNumber, eventId: `${state.id}:turn-ended:${state.turnNumber}:${activePlayerId}` },
    { type: 'TURN_STARTED', playerId: nextPlayerId, turnNumber, eventId: `${state.id}:turn-started:${turnNumber}:${nextPlayerId}` },
    { type: 'PHASE_STARTED', phase: 'DRAW', playerId: nextPlayerId, turnNumber, eventId: `${state.id}:phase-started:DRAW:${turnNumber}:${nextPlayerId}` }
  ]);
  return transaction.ok ? transaction.state : state;
}

/**
 * Ad-Mua rule 5: an eliminated player's cards leave the game immediately and the
 * turn order closes up. The last surviving player is reported as the winner.
 */
export function eliminatePlayer(
  state: GameState,
  playerId: string,
  reason = 'ถูกกำจัดออกจากเกม'
): { state: GameState; winnerId: string | null } {
  const eliminatedIndex = state.playerOrder.indexOf(playerId);
  if (eliminatedIndex === -1) return { state, winnerId: null };

  const playerOrder = state.playerOrder.filter(id => id !== playerId);
  const wasActive = eliminatedIndex === state.currentTurnPlayerIndex;

  let currentTurnPlayerIndex = state.currentTurnPlayerIndex;
  if (eliminatedIndex < currentTurnPlayerIndex) currentTurnPlayerIndex -= 1;
  if (playerOrder.length > 0) currentTurnPlayerIndex %= playerOrder.length;

  const eliminated = state.players[playerId];
  if (!eliminated) return { state, winnerId: null };

  const transaction = runGameTransaction(state, draft => {
    let nextState = draft;
    const zoneNames = ['deck', 'hand', 'lifeDeck', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'] as const;
    const cardIds = zoneNames.flatMap(zone => eliminated[zone].map(card => card.instanceId));
    if (draft.landMagicZone?.ownerId === playerId) cardIds.push(draft.landMagicZone.instanceId);
    for (const instanceId of cardIds) {
      const movement = moveCardBetweenZones(nextState, {
        instanceId, actorId: playerId, destination: 'removedFromGame', effectMove: true
      });
      if (!movement.ok) return null;
      nextState = movement.state;
    }

    const clearedPlayer: PlayerState = {
      ...nextState.players[playerId],
      deck: [], hand: [], lifeDeck: [], avatarZone: [], constructZone: [], magicZone: [], hell: [], darkDimension: []
    };
    return {
      ...nextState,
      playerOrder,
      currentTurnPlayerIndex,
      currentPhase: wasActive ? 'DRAW' : nextState.currentPhase,
      turnNumber: wasActive ? nextState.turnNumber + 1 : nextState.turnNumber,
      players: { ...nextState.players, [playerId]: clearedPlayer },
      eliminatedPlayerIds: [...(nextState.eliminatedPlayerIds ?? []), playerId],
      eliminations: [...(nextState.eliminations ?? []), {
        playerId,
        roundNumber: nextState.roundNumber,
        reason
      }],
      // When the round starter is eliminated, the next surviving player in turn
      // order opens the following rounds.
      roundStartPlayerId: nextState.roundStartPlayerId === playerId && playerOrder.length > 0
        ? playerOrder[eliminatedIndex % playerOrder.length]
        : nextState.roundStartPlayerId,
      eventLog: [...nextState.eventLog, {
        timestamp: Date.now(),
        type: 'PLAYER_ELIMINATED',
        description: `${eliminated.name} ${reason}`,
        actorId: playerId
      }]
    };
  });
  if (!transaction.ok) return { state, winnerId: null };
  return { state: transaction.state, winnerId: playerOrder.length === 1 ? playerOrder[0] : null };
}
