import { GameState, PlayerState, CardInstance, MagicSubtype, PendingInteractiveTrigger } from './types';
import { executeCardAbility, expireModifiersAt, clearEndOfTurnModifiers } from './abilityEngine';
import { changeAvatarControl, isDeckToHandLockedByEffect, moveCardBetweenZones } from './gameRules';
import { runGameTransaction } from './gameTransaction';
import { appendGameEvents } from './gameEvents';
import { isCardAbilitiesBlanked, recomputeContinuousEffects } from './continuousEffects';
import { getVerifiedStaticAst } from './ai/verifiedStaticAsts';
import { analyzeAstClauseRequirements, executeAstClause } from './ai/astEngineAdapter';
import { resolveEffectPlan } from './effectResolver';
import { parseCardText } from './cardTextAdapter';
import { findEligiblePostdromeBattleTargets } from './evolveTransfer';
import { calculateNetPower } from './layers';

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

/**
 * Ad-Mua Rule 1 (Global Round 1 no-attack): no player may enter Battle Phase or
 * declare an attack until every original seat has completed its first turn
 * (turns 1..seatCount; attacks unlock starting Round 2 / turn seatCount + 1).
 * Uses the original seat count in `state.players` so a Round-1 elimination
 * cannot release the lock early.
 */
export function isAdMuaFirstRoundAttackLocked(state: GameState): boolean {
  return state.mode === 'AD_MUA' && state.turnNumber <= Object.keys(state.players).length;
}

export function nextPhaseAfterMain(state: GameState, playerId: string): 'BATTLE' | 'END' {
  return isFirstPlayerFirstTurn(state, playerId) || isAdMuaFirstRoundAttackLocked(state) ? 'END' : 'BATTLE';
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
  const battleCleanedState = !state.battleContext && (state.currentPhase === 'BATTLE' || nextPhase !== 'BATTLE')
    ? expireModifiersAt(state, 'END_OF_BATTLE')
    : state;
  const cleanedState = state.currentPhase === 'BATTLE' && nextPhase !== 'BATTLE'
    ? expireModifiersAt(battleCleanedState, 'END_OF_BATTLE_PHASE')
    : battleCleanedState;
  const transitioned = recomputeContinuousEffects({ ...cleanedState, currentPhase: nextPhase });
  let nextState = appendGameEvents(transitioned, [
    { type: 'PHASE_ENDED', phase: state.currentPhase, playerId, turnNumber: state.turnNumber, eventId: `${state.id}:phase-ended:${state.currentPhase}:${state.turnNumber}:${playerId}` },
    { type: 'PHASE_STARTED', phase: nextPhase, playerId, turnNumber: nextTurnNumber, eventId: `${state.id}:phase-started:${nextPhase}:${nextTurnNumber}:${playerId}` }
  ]);
  // CC03-004 ("หุ่นนักรบผู้กล้า : โพสโดรมไมเกรน"): Start of Battle Phase trigger (POWER >= 6 + eligible "ไมเกรน" in Hell).
  if (
    nextPhase === 'BATTLE' &&
    !nextState.pendingModalChoice &&
    !nextState.pendingDeckChoice &&
    !nextState.pendingHellChoice &&
    !nextState.reactionWindow
  ) {
    const orderedIds = [playerId, ...nextState.playerOrder.filter(id => id !== playerId)];
    for (const pid of orderedIds) {
      if ((nextState.eliminatedPlayerIds ?? []).includes(pid)) continue;
      const p = nextState.players[pid];
      if (!p) continue;
      const postdrome = p.avatarZone.find(av => {
        if (isCardAbilitiesBlanked(av, nextState.turnNumber)) return false;
        const usageKey = `${nextState.turnNumber}:${pid}:${av.instanceId}:cc03_004_battle_start_evolve`;
        if (nextState.triggerUsage?.includes(usageKey)) return false;
        const parsed = parseCardText(av.card);
        const hasBattleEvolve = parsed.clauses.some(clause =>
          clause.effects.some(eff => eff.kind === 'cc03_004_battle_start_evolve')
        );
        if (!hasBattleEvolve) return false;
        return findEligiblePostdromeBattleTargets(nextState, pid, av).candidates.length > 0;
      });
      if (!postdrome) continue;
      const usageKey = `${nextState.turnNumber}:${pid}:${postdrome.instanceId}:cc03_004_battle_start_evolve`;
      const prompted = resolveEffectPlan(nextState, {
        actorId: pid,
        sourceInstanceId: postdrome.instanceId,
        effects: [{
          kind: 'cc03_004_battle_start_evolve',
          playerId: pid,
          sourceInstanceId: postdrome.instanceId
        }]
      });
      if (prompted.ok) {
        nextState = {
          ...prompted.state,
          triggerUsage: [...(prompted.state.triggerUsage ?? []), usageKey]
        };
      }
      break;
    }
  }
  // BT06-001 ("วิรูฬ นาคเกล็ดทอง") & BT06-002 ("ฉัพพยา นาคเกล็ดรุ้ง"):
  // Start of Battle Phase auto-trigger: if POWER >= 7 at the start of Battle Phase,
  // grant LIFE-effect suppression (BT06-001) or double LIFE damage (BT06-002) until End of Turn.
  if (nextPhase === 'BATTLE') {
    const activePlayer = nextState.players[playerId];
    if (activePlayer) {
      const nagaBattleLogs: GameState['eventLog'] = [];
      let nagaChanged = false;
      const updatedAvatars = activePlayer.avatarZone.map(av => {
        if (isCardAbilitiesBlanked(av, nextState.turnNumber)) return av;
        if (calculateNetPower(av) < 7) return av;
        const text = av.card.mainEffect ?? '';
        const isBt06001 =
          av.card.printId === 'BT06-001' ||
          av.card.printId.startsWith('BT06-001-') ||
          /LIFE Card\s*ที่ถูกหงายจากการโจมตีของ\s*Avatar\s*ใบนี้\s*ความสามารถจะไม่ทำงาน/.test(text);
        const isBt06002 =
          av.card.printId === 'BT06-002' ||
          av.card.printId.startsWith('BT06-002-') ||
          /เมื่อ\s*Avatar\s*ใบนี้\s*โจมตี\s*LIFE Card\s*สำเร็จ\s*จะทำความเสียหายต่อ\s*LIFE Card\s*2\s*ใบ/.test(text);
        if (!isBt06001 && !isBt06002) return av;
        nagaChanged = true;
        if (isBt06001) {
          nagaBattleLogs.push({
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${av.card.name}: POWER ≥ 7 ในช่วงเริ่ม Battle Phase — LIFE Card ที่ถูกหงายจากการโจมตีของใบนี้ความสามารถจะไม่ทำงานจนจบเทิร์น`,
            actorId: playerId
          });
        }
        if (isBt06002) {
          nagaBattleLogs.push({
            timestamp: Date.now(),
            type: 'EFFECT_RESOLVED',
            description: `${av.card.name}: POWER ≥ 7 ในช่วงเริ่ม Battle Phase — เมื่อโจมตี LIFE Card สำเร็จจะทำความเสียหายต่อ LIFE Card 2 ใบจนจบเทิร์น`,
            actorId: playerId
          });
        }
        return {
          ...av,
          ...(isBt06001 ? { suppressLifeEffectOnAttackUntilTurnNumber: nextState.turnNumber } : {}),
          ...(isBt06002 ? { doubleLifeDamageUntilTurnNumber: nextState.turnNumber } : {})
        };
      });
      if (nagaChanged) {
        nextState = {
          ...nextState,
          players: {
            ...nextState.players,
            [playerId]: {
              ...activePlayer,
              avatarZone: updatedAvatars
            }
          },
          eventLog: [...nextState.eventLog, ...nagaBattleLogs]
        };
      }
    }
  }
  return nextState;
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
    const cleanedDraft = draft.battleContext
      ? draft
      : expireModifiersAt(expireModifiersAt(draft, 'END_OF_BATTLE'), 'END_OF_BATTLE_PHASE');
    const expiredState = clearAiActivatedClausesForTurn(expireModifiersAt(cleanedDraft, 'DRAW_PHASE', currentTurnPlayerId));
    const state: GameState = {
      ...expiredState,
      players: Object.fromEntries(Object.entries(expiredState.players).map(([playerId, player]) => [playerId, {
        ...player,
        usedMagicTypesThisTurn: new Set<MagicSubtype>(),
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        summonedAvatarNamesThisTurn: [],
        superAirOnlySummonUntilTurn: undefined,
        extraNormalMagicUsesThisTurn: undefined,
        handCostModifiersThisTurn: [],
        reactMagicLockedTurn: undefined,
        battleDestroyedOpponentAvatarSymbolsThisTurn: undefined,
        mainPhaseActionTakenOnTurn: undefined,
        arthurLockedAvatarNamesUntilTurn: undefined
      }]))
    };
    const player = state.players[currentTurnPlayerId];
    if (!player) return null;

    let drawCount = 1;
    if (state.turnNumber === 1 && state.currentTurnPlayerIndex === 0) drawCount = 2;
    else if (player.hand.length < 3) drawCount = 3 - player.hand.length;

    let nextState = state;
    if (player.skipNextDrawPhase) {
      drawCount = 0;
      nextState = {
        ...nextState,
        players: {
          ...nextState.players,
          [currentTurnPlayerId]: {
            ...nextState.players[currentTurnPlayerId],
            skipNextDrawPhase: false
          }
        },
        eventLog: [
          ...nextState.eventLog,
          {
            timestamp: Date.now(),
            type: 'DRAW',
            description: `${player.name}: ไม่ได้จั่วการ์ดใน Draw Phase นี้ (ผลจาก "1 - 2 - 2")`,
            actorId: currentTurnPlayerId
          }
        ]
      };
    }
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
        avatarZone: updatedPlayer.avatarZone.map(avatar => {
          // "น้ำซุปชาบู" (CC01-048 / KD03-018): a suppressed Avatar does not wake "ทุกกรณี".
          const suppressed = avatar.readySuppressTurn !== undefined && avatar.readySuppressTurn >= nextState.turnNumber;
          // "หมวดเงียบ ทหารรับจ้าง" (CC01-019): locked Avatar cannot wake while any locker remains on Avatar Zone.
          const activeLocks = (avatar.wakeLockedByInstanceIds ?? []).filter(lockId =>
            nextState.playerOrder.some(pid => nextState.players[pid]?.avatarZone.some(a => a.instanceId === lockId))
          );
          if (suppressed || activeLocks.length > 0) {
            return activeLocks.length === (avatar.wakeLockedByInstanceIds?.length ?? 0)
              ? avatar
              : { ...avatar, wakeLockedByInstanceIds: activeLocks.length ? activeLocks : undefined };
          }
          return {
            ...avatar,
            isRested: false,
            ...(avatar.wakeLockedByInstanceIds ? { wakeLockedByInstanceIds: undefined } : {})
          };
        }),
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
    // transition into Main Phase where LIFE Card abilities flipped by prior-turn attacks
    // resolve at Main Phase start BEFORE open React Magic / start-of-Main-Phase trigger windows.
    // BT07-027 ("พี่วัฒน์ BGN") Option 3: temporary control expires at the end of the stolen Avatar owner's next Draw Phase.
    const dueDrawPhaseRestores = (nextState.temporaryControlChanges ?? []).filter(entry =>
      entry.expiresAtOwnerNextDrawPhaseEnd === true &&
      (entry.ownerId ?? entry.previousControllerId) === currentTurnPlayerId &&
      entry.turnNumber < nextState.turnNumber
    );
    if (dueDrawPhaseRestores.length > 0) {
      const processedIds = new Set<string>();
      for (const entry of dueDrawPhaseRestores) {
        processedIds.add(`${entry.instanceId}:${entry.turnNumber}`);
        const holderId = nextState.playerOrder.find(pid =>
          nextState.players[pid]?.avatarZone.some(item => item.instanceId === entry.instanceId)
        );
        const avatar = holderId ? nextState.players[holderId]?.avatarZone.find(item => item.instanceId === entry.instanceId) : undefined;
        if (!avatar || avatar.controllerId !== entry.temporaryControllerId) continue;
        const restored = changeAvatarControl(nextState, currentTurnPlayerId, entry.instanceId, entry.previousControllerId);
        if (restored.ok) {
          nextState = restored.state;
        } else {
          nextState = {
            ...nextState,
            eventLog: [...nextState.eventLog, {
              timestamp: Date.now(),
              type: 'CONTROL_RESTORE_FAILED',
              description: `ไม่สามารถคืนการควบคุม "${avatar.card.name}" ให้ ${nextState.players[entry.previousControllerId]?.name ?? entry.previousControllerId} ได้ (${restored.reason ?? 'unknown'})`,
              actorId: currentTurnPlayerId
            }]
          };
        }
      }
      nextState = {
        ...nextState,
        temporaryControlChanges: (nextState.temporaryControlChanges ?? []).filter(entry =>
          !(entry.expiresAtOwnerNextDrawPhaseEnd === true && processedIds.has(`${entry.instanceId}:${entry.turnNumber}`))
        )
      };
    }

    nextState = appendGameEvents(nextState, [
      { type: 'PHASE_ENDED', phase: 'DRAW', playerId: currentTurnPlayerId, turnNumber: inputState.turnNumber, eventId: `${inputState.id}:phase-ended:DRAW:${inputState.turnNumber}:${currentTurnPlayerId}` }
    ]);

    for (const lifeCardId of player.pendingLifeEffects ?? []) {
      const lifeCard = nextState.players[currentTurnPlayerId]?.lifeDeck.find(card => card.instanceId === lifeCardId);
      if (!lifeCard?.isFaceUp) continue;
      const beforeState = nextState;
      const result = executeCardAbility(nextState, currentTurnPlayerId, lifeCard, 'LIFE_FLIP');
      const staticAst = getVerifiedStaticAst(lifeCard.card);
      if (result.state !== beforeState || (!staticAst && result.logs.length > 0)) {
        nextState = result.state;
        if (result.logs.length > 0) nextState = {
          ...nextState,
          eventLog: [...nextState.eventLog, ...result.logs.map(description => ({
            timestamp: Date.now(), type: 'LIFE_FLIP', description, actorId: currentTurnPlayerId
          }))]
        };
        continue;
      }

      if (!staticAst) continue;
      for (let clauseIndex = 0; clauseIndex < staticAst.clauses.length; clauseIndex++) {
        const clause = staticAst.clauses[clauseIndex];
        if (!clause || clause.effects.length === 0) continue;
        const adapterCtx = {
          actorId: currentTurnPlayerId,
          sourceInstanceId: lifeCard.instanceId,
          sourceCardType: 'Life' as const
        };
        const req = analyzeAstClauseRequirements(nextState, staticAst, clauseIndex, adapterCtx);
        if (req.status === 'READY') {
          const astRes = executeAstClause(nextState, staticAst, clauseIndex, adapterCtx);
          if (astRes.ok) {
            nextState = astRes.state;
            const logs = astRes.logs.length > 0 ? astRes.logs : [`${lifeCard.card.name}: ผลของการ์ดทำงานแล้ว`];
            nextState = {
              ...nextState,
              eventLog: [...nextState.eventLog, ...logs.map(description => ({
                timestamp: Date.now(), type: 'LIFE_FLIP', description, actorId: currentTurnPlayerId
              }))]
            };
          }
        } else if (req.status === 'NEEDS_INPUT') {
          const triggerId = `${inputState.id}:life-flip:${inputState.turnNumber}:${currentTurnPlayerId}:${lifeCard.instanceId}:clause${clauseIndex}`;
          const existing = nextState.pendingInteractiveTriggers ?? [];
          if (!existing.some(item => item.id === triggerId)) {
            const pendingTrigger: PendingInteractiveTrigger = {
              id: triggerId,
              eventId: `${inputState.id}:life-flip:${inputState.turnNumber}:${currentTurnPlayerId}:${lifeCard.instanceId}`,
              sourceInstanceId: lifeCard.instanceId,
              card: lifeCard.card,
              controllerId: currentTurnPlayerId,
              eventType: 'PHASE_STARTED',
              clauseIndex,
              ast: staticAst,
              promptKind: req.modalPrompt ? 'MODAL' : req.dicePrompt ? 'DICE' : req.costPrompt ? 'COST' : 'TARGET',
              turnNumber: inputState.turnNumber
            };
            nextState = {
              ...nextState,
              pendingInteractiveTriggers: [...existing, pendingTrigger],
              eventLog: [...nextState.eventLog, {
                timestamp: Date.now(),
                type: 'LIFE_FLIP',
                description: `${lifeCard.card.name}: รอผู้เล่นเลือกเป้าหมายความสามารถ LIFE Card`,
                actorId: currentTurnPlayerId
              }]
            };
          }
        }
      }
    }

    nextState = recomputeContinuousEffects(nextState);
    nextState = appendGameEvents(nextState, [
      { type: 'PHASE_STARTED', phase: 'MAIN', playerId: currentTurnPlayerId, turnNumber: inputState.turnNumber, eventId: `${inputState.id}:phase-started:MAIN:${inputState.turnNumber}:${currentTurnPlayerId}` }
    ]);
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
    if (entry.expiresAtOwnerNextDrawPhaseEnd) continue;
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
    temporaryControlChanges: (prepared.temporaryControlChanges ?? []).filter(entry =>
      entry.expiresAtOwnerNextDrawPhaseEnd === true || entry.turnNumber !== state.turnNumber
    )
  };
  const dueDestructions = state.playerOrder.flatMap(id => state.players[id]?.avatarZone ?? [])
    .filter(avatar => avatar.destroyAtEndPhase?.playerId === activePlayerId &&
      avatar.destroyAtEndPhase.turnNumber <= state.turnNumber);
  for (const avatar of dueDestructions) {
    const moved = moveCardBetweenZones(prepared, {
      instanceId: avatar.instanceId, actorId: activePlayerId, destination: 'hell',
      destinationPlayerId: avatar.originalOwnerId ?? avatar.ownerId, effectMove: true, cause: 'EFFECT'
    });
    if (!moved.ok) return state;
    prepared = moved.state;
    if (prepared.pendingExitPrevention) return prepared;
  }
  const dueDelayedIds = new Set<string>();
  let delayedChanged = false;
  const dueDelayed = (prepared.pendingDelayedEndPhaseActions ?? []).filter(entry =>
    (entry.triggerPlayerId === 'ANY' || entry.triggerPlayerId === activePlayerId) &&
    entry.dueTurnNumber <= state.turnNumber
  );
  for (const entry of dueDelayed) {
    dueDelayedIds.add(entry.id);
    let foundCard: CardInstance | undefined;
    for (const pid of prepared.playerOrder) {
      const p = prepared.players[pid];
      if (!p) continue;
      if (entry.expectedZone === 'avatarZone') {
        foundCard = p.avatarZone.find(c => c.instanceId === entry.instanceId);
      } else if (entry.expectedZone === 'constructZone') {
        foundCard = p.constructZone.find(c => c.instanceId === entry.instanceId);
      } else if (entry.expectedZone === 'magicZone') {
        foundCard = p.magicZone.find(c => c.instanceId === entry.instanceId);
      } else {
        foundCard = p.avatarZone.find(c => c.instanceId === entry.instanceId)
          ?? p.constructZone.find(c => c.instanceId === entry.instanceId)
          ?? p.magicZone.find(c => c.instanceId === entry.instanceId);
      }
      if (foundCard) break;
    }
    if (!foundCard) continue;
    const ownerDestId = foundCard.originalOwnerId ?? foundCard.ownerId;
    const moved = entry.action === 'DESTROY_AVATAR'
      ? moveCardBetweenZones(prepared, {
          instanceId: foundCard.instanceId,
          actorId: entry.actorId,
          destination: 'hell',
          destinationPlayerId: ownerDestId,
          effectMove: true,
          cause: 'EFFECT'
        })
      : entry.action === 'BOUNCE_TO_HAND'
        ? moveCardBetweenZones(prepared, {
            instanceId: foundCard.instanceId,
            actorId: entry.actorId,
            destination: 'hand',
            destinationPlayerId: ownerDestId,
            effectMove: true
          })
        : entry.action === 'BANISH'
          ? moveCardBetweenZones(prepared, {
              instanceId: foundCard.instanceId,
              actorId: entry.actorId,
              destination: 'darkDimension',
              destinationPlayerId: ownerDestId,
              effectMove: true,
              cause: 'EFFECT'
            })
          : moveCardBetweenZones(prepared, {
              instanceId: foundCard.instanceId,
              actorId: entry.actorId,
              destination: 'deck',
              destinationPlayerId: ownerDestId,
              effectMove: true
            });
    if (moved.ok) {
      prepared = moved.state;
      if (entry.action === 'RETURN_TO_DECK_SHUFFLE') {
        const destPlayer = prepared.players[ownerDestId];
        if (destPlayer && destPlayer.deck.length > 1) {
          const deckCopy = [...destPlayer.deck];
          // Deterministic Fisher-Yates shuffle based on turn, id, and eventLog length.
          let seed = `${prepared.id}:${prepared.turnNumber}:${prepared.eventLog.length}:${entry.id}`.split('')
            .reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 2166136261);
          for (let i = deckCopy.length - 1; i > 0; i -= 1) {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            const j = seed % (i + 1);
            [deckCopy[i], deckCopy[j]] = [deckCopy[j], deckCopy[i]];
          }
          prepared = {
            ...prepared,
            players: {
              ...prepared.players,
              [ownerDestId]: { ...destPlayer, deck: deckCopy }
            }
          };
        }
      }
      delayedChanged = true;
      if (prepared.pendingExitPrevention) {
        prepared = {
          ...prepared,
          pendingDelayedEndPhaseActions: (prepared.pendingDelayedEndPhaseActions ?? []).filter(item => !dueDelayedIds.has(item.id))
        };
        return recomputeContinuousEffects(prepared);
      }
    }
  }
  if (dueDelayedIds.size > 0) {
    prepared = {
      ...prepared,
      pendingDelayedEndPhaseActions: (prepared.pendingDelayedEndPhaseActions ?? []).filter(item => !dueDelayedIds.has(item.id))
    };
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
      delayedChanged = true;
    }
  }
  prepared = {
    ...prepared,
    pendingMagicZoneReturns: (prepared.pendingMagicZoneReturns ?? []).filter(entry =>
      !(entry.playerId === activePlayerId && entry.turnNumber === state.turnNumber))
  };
  if (delayedChanged || dueDestructions.length > 0) {
    prepared = recomputeContinuousEffects(prepared);
  }
  const transaction = runGameTransaction(prepared, draft => {
    const battleCleaned = draft.battleContext
      ? draft
      : expireModifiersAt(expireModifiersAt(draft, 'END_OF_BATTLE'), 'END_OF_BATTLE_PHASE');
    let nextState = clearEndOfTurnModifiers(battleCleaned);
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
          const nextMagicImmune = avatar.immuneToOpponentMagicUntilTurnNumber !== undefined && avatar.immuneToOpponentMagicUntilTurnNumber <= state.turnNumber
            ? undefined
            : avatar.immuneToOpponentMagicUntilTurnNumber;
          const wakeLocked = (avatar.wakeLockedByInstanceIds ?? []).some(lockId =>
            nextState.playerOrder.some(pid => nextState.players[pid]?.avatarZone.some(a => a.instanceId === lockId))
          );
          if (wakeModifier && !suppressed && !wakeLocked) {
            return {
              ...avatar,
              isRested: false,
              abilitiesBlankedUntilTurnNumber: nextBlanked,
              immuneToOpponentMagicUntilTurnNumber: nextMagicImmune,
              ...(expiredSuppress ? { readySuppressTurn: undefined } : {})
            };
          }
          return {
            ...avatar,
            abilitiesBlankedUntilTurnNumber: nextBlanked,
            immuneToOpponentMagicUntilTurnNumber: nextMagicImmune,
            ...(expiredSuppress ? { readySuppressTurn: undefined } : {})
          };
        })
      } } };
    }
    // "มวยทะเลลลลลล" (ODY1-083): stays on Land Magic Zone for 4 turns, then moves to owner's Hell.
    if (
      nextState.landMagicZone &&
      (nextState.landMagicZone.card.printId === 'ODY1-083' || /จะอยู่บนสนามได้แค่\s*4\s*เทิร์น/.test(nextState.landMagicZone.card.mainEffect ?? ''))
    ) {
      const land = nextState.landMagicZone;
      const placedTurn = land.placedOnLandTurn ?? state.turnNumber;
      if (state.turnNumber - placedTurn + 1 >= 4) {
        const ownerId = land.originalOwnerId ?? land.ownerId;
        const owner = nextState.players[ownerId];
        if (owner) {
          nextState = {
            ...nextState,
            landMagicZone: null,
            players: {
              ...nextState.players,
              [ownerId]: {
                ...owner,
                hell: [
                  ...owner.hell,
                  {
                    ...land,
                    placedOnLandTurn: undefined,
                    aiCompiledContinuousEffects: undefined,
                    aiActivatedClausesThisTurn: undefined
                  }
                ]
              }
            }
          };
        }
      } else if (land.placedOnLandTurn === undefined) {
        nextState = {
          ...nextState,
          landMagicZone: { ...land, placedOnLandTurn: placedTurn }
        };
      }
    }
    // Expire one-shot keyword grants whose printed duration ("จนจบเทิร์นถัดไป
    // ของฝ่ายตรงข้าม") ended with this turn, plus turn-scoped "โรงบาล" locks.
    nextState = {
      ...nextState,
      players: Object.fromEntries(Object.entries(nextState.players).map(([pid, player]) => {
        const remainingHospital = player.hospitalRestrictedCardNamesThisTurn
          ? Object.fromEntries(Object.entries(player.hospitalRestrictedCardNamesThisTurn).filter(([, turn]) => turn > state.turnNumber))
          : undefined;
        const remainingArthurLocks = player.arthurLockedAvatarNamesUntilTurn
          ? Object.fromEntries(Object.entries(player.arthurLockedAvatarNamesUntilTurn).filter(([, turn]) => turn > state.turnNumber))
          : undefined;
        const nextDeckToHandLock =
          pid === activePlayerId && (player.noDeckToHandLockOwnTurnsRemaining ?? 0) > 0
            ? (player.noDeckToHandLockOwnTurnsRemaining! - 1 > 0 ? player.noDeckToHandLockOwnTurnsRemaining! - 1 : undefined)
            : player.noDeckToHandLockOwnTurnsRemaining;
        return [pid, {
          ...player,
          hospitalRestrictedCardNamesThisTurn: remainingHospital && Object.keys(remainingHospital).length > 0 ? remainingHospital : undefined,
          arthurLockedAvatarNamesUntilTurn: remainingArthurLocks && Object.keys(remainingArthurLocks).length > 0 ? remainingArthurLocks : undefined,
          noDeckToHandLockOwnTurnsRemaining: nextDeckToHandLock,
          avatarZone: player.avatarZone.map(avatar => {
            const expireKeywords = avatar.keywordGrants?.some(grant => grant.expiresAtTurnNumber !== undefined && grant.expiresAtTurnNumber <= state.turnNumber);
            const expireBattleLife = avatar.grantedBattleKillLifeDamageUntilTurnNumber !== undefined && avatar.grantedBattleKillLifeDamageUntilTurnNumber <= state.turnNumber;
            const expireBattleAll = avatar.grantedBattleAllOpponentAvatarsUntilTurnNumber !== undefined && avatar.grantedBattleAllOpponentAvatarsUntilTurnNumber <= state.turnNumber;
            const expireSuppressLife = avatar.suppressLifeEffectOnAttackUntilTurnNumber !== undefined && avatar.suppressLifeEffectOnAttackUntilTurnNumber <= state.turnNumber;
            const expireDoubleLife = avatar.doubleLifeDamageUntilTurnNumber !== undefined && avatar.doubleLifeDamageUntilTurnNumber <= state.turnNumber;
            if (!expireKeywords && !expireBattleLife && !expireBattleAll && !expireSuppressLife && !expireDoubleLife) return avatar;
            return {
              ...avatar,
              ...(expireKeywords
                ? { keywordGrants: avatar.keywordGrants?.filter(grant => grant.expiresAtTurnNumber === undefined || grant.expiresAtTurnNumber > state.turnNumber) }
                : {}),
              ...(expireBattleLife ? { grantedBattleKillLifeDamageUntilTurnNumber: undefined } : {}),
              ...(expireBattleAll ? { grantedBattleAllOpponentAvatarsUntilTurnNumber: undefined } : {}),
              ...(expireSuppressLife ? { suppressLifeEffectOnAttackUntilTurnNumber: undefined } : {}),
              ...(expireDoubleLife ? { doubleLifeDamageUntilTurnNumber: undefined } : {})
            };
          })
        }];
      }))
    };
    // "ยานรายการ เถียงทันหน่วง" (BT07-072) continuous End Phase draw: while the
    // controller has "พี่หน่วง" on their Avatar Zone and an opponent Avatar in
    // their Magic Zone, they draw 1 card during their own End Phase.
    const talkShow = nextState.players[activePlayerId]?.constructZone.find(card => card.card.printId === 'BT07-072');
    const talkShowPlayer = nextState.players[activePlayerId];
    const talkShowConditionMet = !!talkShow && !!talkShowPlayer &&
      !isDeckToHandLockedByEffect(nextState, activePlayerId, 'Construct') &&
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
    // BT10-041 นักรบทองแห่งภาคีมะม่วง: during our End Phase, if our Magic Zone has "ต้นมะม่วง",
    // wake this Avatar (if not ready-suppressed) and grant POWER +2 until our next Draw Phase (idempotent).
    const bt10041Player = nextState.players[activePlayerId];
    if (bt10041Player) {
      const hasMangoTree = bt10041Player.magicZone.some(
        c => c.card.type === 'Avatar' && (c.nameOverride ?? c.card.name).trim() === 'ต้นมะม่วง'
      );
      if (hasMangoTree) {
        let bt10041Triggered = false;
        const updatedAvatars = bt10041Player.avatarZone.map(av => {
          const isBt10041 =
            av.card.printId === 'BT10-041' ||
            /ในช่วง\s*End Phase\s*ถ้าบน\s*Magic Zone\s*เรามี\s*ต้นมะม่วง\s*:\s*เปลี่ยน\s*Avatar\s*ใบนี้เป็นสภาพตื่น\s*และ\/หรือ\s*POWER\s*\+2\s*จนถึง\s*Draw Phase\s*ต่อไปของเรา/.test(
              av.card.mainEffect ?? ''
            );
          if (!isBt10041 || (av.abilitiesBlankedUntilTurnNumber !== undefined && av.abilitiesBlankedUntilTurnNumber >= state.turnNumber)) {
            return av;
          }
          bt10041Triggered = true;
          const canWake = av.readySuppressTurn === undefined || av.readySuppressTurn < state.turnNumber;
          const buffSourceId = `bt10-041-end-buff:${av.instanceId}`;
          const keptModifiers = av.layerModifiers.filter(m => m.sourceCardId !== buffSourceId);
          return {
            ...av,
            isRested: canWake ? false : av.isRested,
            layerModifiers: [
              ...keptModifiers,
              { layer: 1 as const, powerMod: 2, sourceCardId: buffSourceId, expiresAt: 'DRAW_PHASE' as const }
            ]
          };
        });
        if (bt10041Triggered) {
          nextState = recomputeContinuousEffects({
            ...nextState,
            players: {
              ...nextState.players,
              [activePlayerId]: {
                ...bt10041Player,
                avatarZone: updatedAvatars
              }
            }
          });
        }
      }
    }
    // CC03-008 ("เอาไมส์ ฮีโร่แห่งความหวั่นไหว"): during our End Phase, permanent Layer 1 POWER -1.
    const cc03008Player = nextState.players[activePlayerId];
    if (cc03008Player) {
      const cc03008Logs: GameState['eventLog'] = [];
      let cc03008Triggered = false;
      const updatedAvatars = cc03008Player.avatarZone.map(av => {
        const isCc03008 =
          av.card.printId === 'CC03-008' ||
          /อัตโนมัติ\s*ในช่วง\s*End\s*Phase\s*เรา\s*:\s*POWER\s*ของ\s*Avatar\s*นี้\s*-1/i.test(av.card.mainEffect ?? '');
        if (!isCc03008 || isCardAbilitiesBlanked(av, state.turnNumber)) return av;
        const modSourceId = `cc03-008-end:${av.instanceId}:t${state.turnNumber}`;
        if (av.layerModifiers.some(m => m.sourceCardId === modSourceId)) return av;
        cc03008Triggered = true;
        cc03008Logs.push({
          timestamp: Date.now(),
          type: 'EFFECT_RESOLVED',
          description: `${av.card.name}: อัตโนมัติในช่วง End Phase เรา — POWER -1`,
          actorId: activePlayerId
        });
        return {
          ...av,
          layerModifiers: [
            ...av.layerModifiers,
            { layer: 1 as const, powerMod: -1, sourceCardId: modSourceId }
          ]
        };
      });
      if (cc03008Triggered) {
        nextState = recomputeContinuousEffects({
          ...nextState,
          players: {
            ...nextState.players,
            [activePlayerId]: {
              ...cc03008Player,
              avatarZone: updatedAvatars
            }
          },
          eventLog: [...nextState.eventLog, ...cc03008Logs]
        });
      }
    }
    const clearedActivatedState = clearAiActivatedClausesForTurn(nextState);
    const clearedBattleKillPlayers = Object.fromEntries(
      Object.entries(clearedActivatedState.players).map(([pid, p]) => [
        pid,
        p.battleDestroyedOpponentAvatarSymbolsThisTurn
          ? { ...p, battleDestroyedOpponentAvatarSymbolsThisTurn: undefined }
          : p
      ])
    );
    const nextPlayer = clearedBattleKillPlayers[nextPlayerId];
    // A round completes when the turn rotation returns to the player who opened
    // it (Ad-Mua: the round counter drives the Global Round 1 no-battle window).
    const roundStartId = state.roundStartPlayerId ?? state.playerOrder[0];
    const wrapsRound = nextPlayerId === roundStartId;
    return {
      ...clearedActivatedState,
      players: clearedBattleKillPlayers,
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
 * Ad-Mua Rule 2/3/4: an eliminated player's cards leave the game immediately
 * (while any surviving opponent's captured cards return to their original owner's
 * Hell), pending gates referencing the eliminated seat are cleaned up, continuous
 * auras recompute, and turn order closes up. The last surviving player is reported
 * as the winner.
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

  const zoneNames = ['deck', 'hand', 'lifeDeck', 'avatarZone', 'constructZone', 'magicZone', 'hell', 'darkDimension'] as const;

  const transaction = runGameTransaction(state, draft => {
    let nextState = draft;
    const survivingSet = new Set(playerOrder);

    // 1. Return any surviving opponent's cards sitting in the eliminated player's
    // zones (e.g., captured Avatars) to their original owner's Hell; remove all
    // cards owned by the eliminated player from their own zones.
    const ownZoneCards = zoneNames.flatMap(zone => (nextState.players[playerId]?.[zone] ?? []).map(card => card));
    for (const card of ownZoneCards) {
      const originalOwnerId = card.originalOwnerId ?? card.ownerId;
      const returnToSurvivorHell = originalOwnerId !== playerId && survivingSet.has(originalOwnerId);
      const movement = moveCardBetweenZones(nextState, {
        instanceId: card.instanceId,
        actorId: playerId,
        destination: returnToSurvivorHell ? 'hell' : 'removedFromGame',
        ...(returnToSurvivorHell ? { destinationPlayerId: originalOwnerId } : {}),
        effectMove: true,
        skipExitPrevention: true
      });
      if (!movement.ok) return null;
      nextState = movement.state;
    }

    // 2. Remove any cards originally owned by the eliminated player currently
    // controlled/held in another player's zones (e.g., captured by an opponent).
    const foreignOwnedIds: string[] = [];
    for (const otherId of Object.keys(nextState.players)) {
      if (otherId === playerId) continue;
      const otherPlayer = nextState.players[otherId];
      if (!otherPlayer) continue;
      for (const zone of zoneNames) {
        for (const card of otherPlayer[zone]) {
          if ((card.originalOwnerId ?? card.ownerId) === playerId) {
            foreignOwnedIds.push(card.instanceId);
          }
        }
      }
    }
    for (const instanceId of foreignOwnedIds) {
      const movement = moveCardBetweenZones(nextState, {
        instanceId,
        actorId: playerId,
        destination: 'removedFromGame',
        effectMove: true,
        skipExitPrevention: true
      });
      if (!movement.ok) return null;
      nextState = movement.state;
    }

    // 3. Handle shared Land Magic Zone owned or controlled by the eliminated player.
    if (nextState.landMagicZone) {
      const landOwnerId = nextState.landMagicZone.originalOwnerId ?? nextState.landMagicZone.ownerId;
      if (landOwnerId === playerId) {
        const movement = moveCardBetweenZones(nextState, {
          instanceId: nextState.landMagicZone.instanceId,
          actorId: playerId,
          destination: 'removedFromGame',
          effectMove: true,
          skipExitPrevention: true
        });
        if (!movement.ok) return null;
        nextState = movement.state;
      } else if (nextState.landMagicZone.controllerId === playerId && survivingSet.has(landOwnerId)) {
        const movement = moveCardBetweenZones(nextState, {
          instanceId: nextState.landMagicZone.instanceId,
          actorId: playerId,
          destination: 'hell',
          destinationPlayerId: landOwnerId,
          effectMove: true,
          skipExitPrevention: true
        });
        if (!movement.ok) return null;
        nextState = movement.state;
      }
    }

    // 4. Strip any attachments originally owned by the eliminated player from
    // surviving players' field cards.
    const stripOwnedAttachments = (card: CardInstance): CardInstance => ({
      ...card,
      attachedInstances: card.attachedInstances
        .filter(att => (att.originalOwnerId ?? att.ownerId) !== playerId)
        .map(stripOwnedAttachments)
    });
    const cleanedPlayers: Record<string, PlayerState> = Object.fromEntries(
      Object.entries(nextState.players).map(([pid, player]) => {
        if (pid === playerId) {
          return [pid, {
            ...player,
            deck: [], hand: [], lifeDeck: [], avatarZone: [], constructZone: [], magicZone: [], hell: [], darkDimension: [],
            pendingLifeEffects: []
          }];
        }
        return [pid, {
          ...player,
          avatarZone: player.avatarZone.map(stripOwnedAttachments),
          constructZone: player.constructZone.map(stripOwnedAttachments),
          magicZone: player.magicZone.map(stripOwnedAttachments)
        }];
      })
    );

    // 5. Clean up pending states that reference the eliminated player so the
    // remaining seats never deadlock.
    const battleContext =
      nextState.battleContext &&
      (wasActive || nextState.battleContext.targetPlayerId === playerId || playerOrder.length <= 1)
        ? undefined
        : nextState.battleContext;

    const reactionWindow = (() => {
      const rw = nextState.reactionWindow;
      if (!rw) return undefined;
      if (playerOrder.length <= 1 || wasActive || rw.turnOwnerId === playerId) return undefined;
      if (rw.pendingReaction?.playerId === playerId) return undefined;
      const nextPriorityOrder = (rw.priorityOrder ?? nextState.playerOrder).filter(id => id !== playerId && survivingSet.has(id));
      const nextPassed = rw.passedPlayerIds.filter(id => id !== playerId && survivingSet.has(id));
      const nextRootPassed = rw.rootTimingPassedPlayerIds?.filter(id => id !== playerId && survivingSet.has(id));
      const nextPriorityPlayer = rw.priorityPlayerId === playerId
        ? nextPriorityOrder.find(id => !nextPassed.includes(id))
        : rw.priorityPlayerId;
      if (!nextPriorityPlayer || nextPriorityOrder.length === 0) return undefined;
      return {
        ...rw,
        priorityOrder: nextPriorityOrder,
        priorityPlayerId: nextPriorityPlayer,
        passedPlayerIds: nextPassed,
        ...(nextRootPassed ? { rootTimingPassedPlayerIds: nextRootPassed } : {}),
        revision: (rw.revision ?? 0) + 1
      };
    })();

    const pendingMulliganPlayerId = nextState.pendingMulliganPlayerId === playerId
      ? playerOrder.find(id => !(nextState.mulliganCompletedPlayerIds ?? []).includes(id))
      : nextState.pendingMulliganPlayerId;

    const pendingEndPhaseDiscardPlayerId = nextState.pendingEndPhaseDiscardPlayerId === playerId
      ? undefined
      : nextState.pendingEndPhaseDiscardPlayerId;
    const pendingEndPhaseDiscardRevision = pendingEndPhaseDiscardPlayerId
      ? nextState.pendingEndPhaseDiscardRevision
      : undefined;

    const pendingDeckChoice = nextState.pendingDeckChoice &&
      (nextState.pendingDeckChoice.actorId === playerId ||
        nextState.pendingDeckChoice.deckOwnerId === playerId ||
        nextState.pendingDeckChoice.authorizedViewerId === playerId)
      ? undefined
      : nextState.pendingDeckChoice;

    const pendingHellChoice = nextState.pendingHellChoice &&
      (nextState.pendingHellChoice.actorId === playerId ||
        nextState.pendingHellChoice.playerId === playerId ||
        nextState.pendingHellChoice.authorizedViewerId === playerId)
      ? undefined
      : nextState.pendingHellChoice;

    const pendingModalChoice = nextState.pendingModalChoice &&
      (nextState.pendingModalChoice.actorId === playerId ||
        nextState.pendingModalChoice.playerId === playerId ||
        nextState.pendingModalChoice.authorizedViewerId === playerId)
      ? undefined
      : nextState.pendingModalChoice;

    const pendingExitPrevention = nextState.pendingExitPrevention?.preventionPlayerId === playerId
      ? undefined
      : nextState.pendingExitPrevention;

    const pendingDeckSearchVerification = (() => {
      const pending = nextState.pendingDeckSearchVerification;
      if (!pending) return undefined;
      if (pending.searcherId === playerId || pending.deckOwnerId === playerId) return undefined;
      const remaining = pending.verifierPlayerIds.filter(id => id !== playerId && survivingSet.has(id));
      return remaining.length > 0 ? { ...pending, verifierPlayerIds: remaining } : undefined;
    })();

    const pendingManualOverride = (() => {
      const pending = nextState.pendingManualOverride;
      if (!pending) return undefined;
      if (pending.actorId === playerId || playerOrder.length <= 1) return undefined;
      const remainingRequired = pending.requiredApproverIds?.filter(id => id !== playerId && survivingSet.has(id));
      if (remainingRequired && remainingRequired.length === 0) return undefined;
      return {
        ...pending,
        ...(remainingRequired ? { requiredApproverIds: remainingRequired } : {}),
        approvals: pending.approvals.filter(id => id !== playerId),
        rejections: pending.rejections.filter(id => id !== playerId)
      };
    })();

    const prevRoundStartId = nextState.roundStartPlayerId ?? nextState.playerOrder[0];
    const nextRoundStartPlayerId = prevRoundStartId === playerId && playerOrder.length > 0
      ? playerOrder[eliminatedIndex % playerOrder.length]
      : prevRoundStartId;
    const wrapsRound = wasActive && playerOrder.length > 0 && prevRoundStartId !== playerId &&
      playerOrder[currentTurnPlayerIndex] === nextRoundStartPlayerId;
    const nextRoundNumber = wrapsRound ? nextState.roundNumber + 1 : nextState.roundNumber;

    const updatedState: GameState = {
      ...nextState,
      playerOrder,
      currentTurnPlayerIndex,
      currentPhase: wasActive ? 'DRAW' : nextState.currentPhase,
      turnNumber: wasActive ? nextState.turnNumber + 1 : nextState.turnNumber,
      roundNumber: nextRoundNumber,
      roundStartPlayerId: nextRoundStartPlayerId,
      players: cleanedPlayers,
      battleContext,
      reactionWindow,
      pendingMulliganPlayerId,
      pendingEndPhaseDiscardPlayerId,
      pendingEndPhaseDiscardRevision,
      pendingDeckChoice,
      pendingHellChoice,
      pendingModalChoice,
      pendingExitPrevention,
      pendingDeckSearchVerification,
      pendingManualOverride,
      temporaryControlChanges: nextState.temporaryControlChanges?.filter(
        entry => entry.previousControllerId !== playerId && entry.temporaryControllerId !== playerId
      ),
      pendingDelayedSummons: nextState.pendingDelayedSummons?.filter(entry => entry.playerId !== playerId),
      pendingDelayedEndPhaseActions: nextState.pendingDelayedEndPhaseActions?.filter(entry => entry.actorId !== playerId),
      pendingHandReveal:
        nextState.pendingHandReveal?.viewerId === playerId || nextState.pendingHandReveal?.targetPlayerId === playerId
          ? undefined
          : nextState.pendingHandReveal,
      pendingMagicZoneReturns: nextState.pendingMagicZoneReturns?.filter(entry => entry.playerId !== playerId),
      pendingInteractiveTriggers: nextState.pendingInteractiveTriggers?.filter(entry => entry.controllerId !== playerId),
      eliminatedPlayerIds: [...(nextState.eliminatedPlayerIds ?? []), playerId],
      eliminations: [...(nextState.eliminations ?? []), {
        playerId,
        roundNumber: nextState.roundNumber,
        reason
      }],
      eventLog: [
        ...nextState.eventLog,
        {
          timestamp: Date.now(),
          type: 'PLAYER_ELIMINATED',
          description: `${eliminated.name} ${reason}`,
          actorId: playerId
        },
        ...(wrapsRound ? [{
          timestamp: Date.now(),
          type: 'ROUND_STARTED',
          description: `เริ่มรอบที่ ${nextRoundNumber}`,
          actorId: playerOrder[currentTurnPlayerIndex]
        }] : [])
      ]
    };

    return recomputeContinuousEffects(updatedState);
  }, [], { allowPendingPlayerChoice: true });
  if (!transaction.ok) return { state, winnerId: null };
  return { state: transaction.state, winnerId: playerOrder.length === 1 ? playerOrder[0] : null };
}

/**
 * Shared deck-out resolution for both DUEL and AD_MUA:
 * - AD_MUA: eliminates every surviving player whose Main Deck hit 0 cards and
 *   reports a winner only when a single survivor remains.
 * - DUEL: reports the opposing player as winner as soon as a player's deck hits 0.
 */
export function eliminateDeckedOutPlayers(
  state: GameState,
  reason = 'การ์ดในเด็คหมดและถูกกำจัดออกจากเกม'
): { state: GameState; eliminatedIds: string[]; winnerId?: string } {
  let nextState = state;
  const eliminatedIds: string[] = [];
  let winnerId: string | undefined;

  if (nextState.mode === 'AD_MUA') {
    const emptyIds = nextState.playerOrder.filter(id => {
      const player = nextState.players[id];
      return player && player.deck.filter(card => card.card.type !== 'Life').length === 0;
    });
    for (const emptyId of emptyIds) {
      if (!nextState.playerOrder.includes(emptyId) || nextState.playerOrder.length <= 1) break;
      const elimination = eliminatePlayer(nextState, emptyId, reason);
      nextState = elimination.state;
      eliminatedIds.push(emptyId);
      if (elimination.winnerId) {
        winnerId = elimination.winnerId;
        break;
      }
    }
    if (!winnerId && nextState.playerOrder.length === 1) {
      winnerId = nextState.playerOrder[0];
    }
    return { state: nextState, eliminatedIds, winnerId };
  }

  const deckOutPlayer = nextState.playerOrder.find(id => {
    const player = nextState.players[id];
    return player && player.deck.filter(card => card.card.type !== 'Life').length === 0;
  });
  if (!deckOutPlayer) return { state: nextState, eliminatedIds };
  return {
    state: nextState,
    eliminatedIds,
    winnerId: nextState.playerOrder.find(id => id !== deckOutPlayer)
  };
}

