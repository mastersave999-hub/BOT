'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { GameState, CardInstance, Card, DeferredReactionAction, ManualOverrideAction, ManualOverrideContext, ReactionTrigger, ReactionWindow, TopDeckGuessType } from '../../engine/types';
import {
  beginGuestPendingAction,
  createGuestSyncTracker,
  diagnoseGameStateSyncRejection,
  evaluateGuestActionRejected,
  evaluateIncomingGuestSync,
  executeAuthoritativeGuestAction,
  GUEST_ACTION_TIMEOUT_MS,
  isReactionCommandCurrent,
  isEndPhaseDiscardCommandCurrent,
  isExitPreventionCommandCurrent,
  isDestructionReplacementCommandCurrent,
  isDeckChoiceCommandCurrent,
  isHellChoiceCommandCurrent,
  isModalChoiceCommandCurrent,
  isTopDeckGuessCommandCurrent,
  isManualOverrideCommandCurrent,
  isGameStateValidForSync,
  isLegalGameStateSync,
  redactLifeCardsForViewer,
  restoreHiddenZonesFromCanonical,
  type ConnectionStatusInfo,
  type GuestPlayerAction,
  type GuestSyncTracker,
  type PlayerRegistryEntry,
  type RoomLink
} from '../../engine/multiplayer';
import {
  advanceSmartAutoPass,
  canUseNormalMagicAsReactOnOwnBattle,
  effectiveMagicSubtype,
  queueReactionCard,
  findBt10063CostCandidates,
  findBt10063TargetCandidates,
  findBt12065Candidates,
  findStealableRestedOpponentAvatars,
  getEligibleCombatKeywordHelpersForReaction,
  getEligibleReactionCards,
  getReactionEligibility,
  hasLegalReactionAction,
  isHoldPriorityEnabled,
  isReactionWindowStructurallyValid,
  isNormalMagicTreatedAsReact,
  openAvatarSummonedWindowForNewAvatars,
  openReactionWindow,
  passReactionPriority,
  reevaluateReactionWindowOnHost,
  sendResolvedMagicToHell,
  finalizeResolvedMagic
} from '../../engine/reactionEngine';
import { CardView } from './CardView';
import { resolveDestructionReplacement } from '../../engine/replacement';
import { CardDetailModal } from './CardDetailModal';
import { MobileLandscapePlaymat } from './MobileLandscapePlaymat';
import { useIsMobileLandscape } from '../../hooks/useIsMobileLandscape';
import { usePlaymatTheme } from '../../hooks/usePlaymatTheme';
import { DEFAULT_PLAYMAT_THEME, type PlaymatThemeTokens } from './playmatThemes';
import { OpeningDiceRoll } from './OpeningDiceRoll';
import { ReactionWindowBanner } from './ReactionWindowBanner';
import {
  SketchBorderOverlay,
  SketchConstructQuestionBadge,
  SketchDeckArrows,
  SketchHellFlames,
  SketchLandMountainIcon,
  SketchLifeDoodles,
  SketchMagicFlourishes,
  SketchParchmentBanner,
  SketchVoidNebula,
} from './PlaymatSketchDecor';
import { eliminateDeckedOutPlayers, executeDrawPhase, eliminatePlayer, finishEndPhaseTurn, isAdMuaFirstRoundAttackLocked, mainPhaseAdvanceLabel, nextPhaseAfterMain, transitionGamePhase } from '../../engine/turnEngine';
import {
  battlePower,
  computeBattleNetPowerStep4,
  confirmAttackTarget,
  confirmAttackTargetStep3,
  declareAttack,
  declareDuo,
  describeShieldRedirect,
  enterCombatStep5,
  getLegalDuoPartnerIds,
  isUnityBlockedByConstruct,
  payCombatKeyword,
  resolveDeclaredBattle,
  validateAttackTarget
} from '../../engine/combatKeywords';
import {
  dismissPendingInteractiveTrigger,
  dispatchTriggersForEvent,
  resolvePendingInteractiveTrigger
} from '../../engine/triggerEngine';
import { abortCombatIfParticipantsMissing, resolveAvatarCombat } from '../../engine/combatEngine';
import {
  parseCardAbility,
  detectAvatarTriggerHints,
  avatarHasKeyword,
  hasOnSummonAutoAbility,
  recomputeContinuousAuras,
  executeCardAbility
} from '../../engine/abilityEngine';
import { isCardAbilitiesBlanked } from '../../engine/continuousEffects';
import { activateRegisteredCardTextAbility } from '../../engine/cardTextAdapter';
import { calculateNetPower } from '../../engine/layers';
import { checkModificationEquip } from '../../engine/equipLegality';
import { appendGameEvents, subscribeGameEvents, type GameEvent } from '../../engine/gameEvents';
import { END_PHASE_DISCARD_TIMEOUT_MESSAGE_TH, startEndPhaseDiscardTimeoutGuard } from '../../engine/endPhaseDiscardGuard';
import { applySummonCostHooks, beginEndPhaseDiscard, declineExitPrevention, discardToHandLimit, moveCardBetweenZones, recordMagicTypeUsage, useExitPrevention, validateAvatarZone, validateMagicPlay, getEffectiveCost, getColorlessGemInstanceIds, getSummonSlotCount, insertAvatarAtSlot } from '../../engine/gameRules';
import {
  getEffectiveGemValue,
  getGemPaymentCardUnavailableReason,
  getSelectedGemTotal,
  resolveEffectiveGemColor,
  validateGemPayment
} from '../../engine/gemPayment';
import { resolveDeckChoice, type DeckOperationResult } from '../../engine/deckOperations';
import { resolveHellChoice } from '../../engine/hellChoice';
import { resolveModalChoice, type ModalChoiceResolution } from '../../engine/modalChoice';
import { dismissPendingHandReveal, resolveTopDeckGuess } from '../../engine/effectResolver';
import {
  approveManualOverride,
  autoApproveManualOverride,
  beginManualOverride,
  beginManualOverrideQueue,
  classifyCard,
  rejectManualOverride,
  shouldOfferManualResolution,
  type CardClassification
} from '../../engine/hybridMode';
import {
  attemptActivatedClauseExecution,
  attemptInteractivePlacementResolution,
  compileCardAstForRuntime,
  inspectCompiledActivatedClauses,
  invalidateRuntimeCardCache,
  isPrewarmTriggerCandidate,
  peekRuntimeCompileStatus,
  prepareAiTriggerAstForEvent,
  prewarmTriggerCandidates,
  shouldAttemptAiResolution,
  type ActivatedClauseInspectorEntry,
  type AiTriggerEvent,
  type AiAvatarTriggerEvent
} from '../../engine/ai/runtimeFallback';
import { getVerifiedStaticAst, toRawAiEffectAst } from '../../engine/ai/verifiedStaticAsts';
import type { AiEffectAst } from '../../engine/ai/effectAst';
import { analyzeAstClauseRequirements, executeAstClause, findActiveFieldSource } from '../../engine/ai/astEngineAdapter';
import { AiInteractivePromptModal, type PendingAiInteractivePrompt } from './AiInteractivePromptModal';
import {
  deriveLegalActivatedAbilities,
  deriveLegalAvatarActions,
  deriveLegalHandActions,
  deriveLegalSummonSlots,
  describeBlockedHandReason,
  type ActivatedAbilitySourceZone,
  type HandActionKind,
  type LegalActivatedAbility
} from '../../engine/legalActions';
import { applyMulligan } from '../../engine/mulligan';
import { pileTopCard, pileTopToBottom } from '../../engine/zoneOrder';
import { applyAiDeferredAction, shouldAiAct } from '../../engine/ai/aiDriver';
import { runAiTurnStepWithBrain } from '../../engine/ai/aiBrain';
import {
  beginDispatch,
  cancelHandSelection,
  EMPTY_DISPATCH_GUARD,
  isExplicitlyConfirmed,
  tapHandCard,
  type DispatchGuard
} from '../../engine/tapFirstInteraction';
import {
  ActivateAbilityModal,
  DeckChoiceModal,
  HandRevealModal,
  HellChoiceModal,
  ModalChoiceModal,
  TopDeckGuessModal,
  ManualOverrideBanner,
  ManualOverrideControls
} from './Phase5Modals';
import { CardBack, CARD_BACK_SRC, ClassificationBadge, OrnamentDivider } from './botTheme';
import {
  buildOpponentPods,
  formatEliminatedBadge,
  getDisconnectedPlayerNames,
  getStripPlayerIds,
  resolveZoneModalPlayerId,
  shouldUseSummaryPods,
  type OpponentPodModel
} from './opponentPods';
import {
  Swords, Shield, Flame, Play, RefreshCw,
  CheckCircle2, Check, BookOpen, X, Sparkles, Skull, Info, List, Wrench, Pause,
  Volume2, VolumeX, MessageSquare, Send, RotateCcw, Zap, Eye, LogOut, FastForward, Hand
} from 'lucide-react';
import { clearLocalMatch, saveLocalMatch } from '../../engine/localMatchPersistence';
import {
  clearAllOnlineMatchPersistence,
  extractOwnLifeCardMap,
  saveHostMatchBackup,
  saveOnlineMatchSession,
} from '../../engine/onlineMatchPersistence';
import { createCardInstance, shuffled } from '../../engine/localMatch';
import { rollOpeningOrder } from '../../engine/opening';
import {
  attachBattleAudioSubscriber,
  audioManager,
  dispatchAudioForEvents,
  getSoundPreferences,
  playGameSfx,
  setSoundPreferences,
} from '../../engine/audio';
import { CombatVfxLayer, FRIEND_EMOTE_PRESETS, type CombatVfxEvent, type FriendEmoteBubble } from './CombatVfxLayer';
import {
  PhaseTransitionOverlay,
  PHASE_OVERLAY_DURATION_MS,
  buildPhaseTransitionKey,
  type PhaseTransitionEvent
} from './PhaseTransitionOverlay';
import { AttackVFX, strikeFromBattleEndedEvent, type AttackStrikeEvent } from './AttackVFX';
import {
  CombatJuiceLayer,
  FloatingPowerPopups,
  type BoardImpactEffect,
  type NeonEventBanner,
  type PowerDeltaPopup,
} from './CombatJuiceLayer';
import {
  installSfxGestureUnlock,
  playJuiceSfx,
  setSfxMuted,
  unlockSfxAudio,
} from '../../utils/sfx';
import { RulebookModal } from './RulebookModal';
import { ReconnectionOverlay } from './ReconnectionOverlay';
import { useDialogA11y } from '../ui/useDialogA11y';

function collectAvatarPowerMap(state: GameState): Map<string, number> {
  const map = new Map<string, number>();
  for (const player of Object.values(state.players)) {
    for (const avatar of player.avatarZone) {
      map.set(avatar.instanceId, calculateNetPower(avatar));
    }
  }
  return map;
}

function collectFieldCardIds(state: GameState): Set<string> {
  const ids = new Set<string>();
  for (const player of Object.values(state.players)) {
    for (const avatar of player.avatarZone) ids.add(avatar.instanceId);
    for (const construct of player.constructZone) ids.add(construct.instanceId);
  }
  return ids;
}

interface PlaymatProps {
  initialState: GameState;
  currentUserId: string;
  isHost?: boolean;
  /** When provided the match is played against a remote player instead of the built-in AI. */
  link?: RoomLink;
  /** Online room code shown in the header for friend lobbies. */
  roomCode?: string;
  /** Online reconnect token for session recovery on accidental page reload. */
  reconnectToken?: string;
  /** Host-only seat & token registry persisted alongside authoritative game state. */
  playerRegistry?: Record<string, PlayerRegistryEntry>;
  /** True when this Playmat mounted from an automatic reload recovery. */
  reconnected?: boolean;
  /** Return to the main menu, cleanly closing the match and discarding saved state. */
  onExitToMenu?: () => void;
  /** Local matches only: rebuild the same match with fresh shuffles. */
  onRestartMatch?: () => void;
}

function preserveOwnLifeCardIdentities(
  incomingState: GameState,
  currentState: GameState,
  viewerId: string
): GameState {
  const incomingPlayer = incomingState.players[viewerId];
  const currentPlayer = currentState.players[viewerId];
  if (!incomingPlayer || !currentPlayer) return incomingState;

  const knownCards = new Map(currentPlayer.lifeDeck.map(card => [card.instanceId, card]));
  let changed = false;
  const lifeDeck = incomingPlayer.lifeDeck.map(card => {
    const knownCard = knownCards.get(card.instanceId);
    if (!knownCard || card.card.printId !== 'hidden-life-card') return card;
    changed = true;
    return { ...card, card: knownCard.card };
  });
  if (!changed) return incomingState;

  return {
    ...incomingState,
    players: {
      ...incomingState.players,
      [viewerId]: { ...incomingPlayer, lifeDeck }
    }
  };
}

interface PendingAbilityAction {
  sourceCard: CardInstance;
  triggerType: 'SUMMON_JUTI' | 'MAGIC_CAST' | 'EQUIP_MODIFICATION';
  targetScope: 'ANY_AVATAR' | 'OWN_AVATAR' | 'OPPONENT_AVATAR';
  prompt: string;
  reaction?: boolean;
}

interface PendingCostPayment {
  handCard: CardInstance;
  requiredCost: number;
  selectedDiscardIds: string[];
}

/** A paid Avatar summon waiting for the player to choose its Avatar Zone slot. */
interface PendingSummonSlot {
  handCard: CardInstance;
  discardIds: string[];
  paidCost: boolean;
}

const PHASE_STEPS = [
  { phase: 'DRAW', label: 'DRAW', description: 'จั่ว' },
  { phase: 'MAIN', label: 'MAIN', description: 'หลัก' },
  { phase: 'BATTLE', label: 'BATTLE', description: 'ต่อสู้' },
  { phase: 'END', label: 'END', description: 'จบ' }
] as const;

interface PhaseTrackerProps {
  currentPhase: GameState['currentPhase'];
  turnNumber: number;
  activePlayerName: string;
  isMyTurn: boolean;
  /** Current Reaction Window priority owner, shown only while a window is open. */
  priorityPlayerName?: string;
  isPriorityMine?: boolean;
  theme?: PlaymatThemeTokens;
}

const PhaseTracker: React.FC<PhaseTrackerProps> = ({
  currentPhase,
  turnNumber,
  activePlayerName,
  isMyTurn,
  priorityPlayerName,
  isPriorityMine,
  theme = DEFAULT_PLAYMAT_THEME
}) => {
  const currentIndex = PHASE_STEPS.findIndex(step => step.phase === currentPhase);
  const isLight = theme.isLight;

  return (
    <section
      aria-label="ลำดับ Phase ของเกม"
      className={`${theme.panelClass} sticky top-0 z-20 mx-auto w-full max-w-3xl self-center px-1.5 py-1 backdrop-blur`}
    >
      <div aria-live="polite" className="flex items-center gap-1.5">
        <span
          className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[8px] font-extrabold leading-none sm:text-[9px] ${
            isMyTurn ? theme.turnBadgeMyClass : theme.turnBadgeOppClass
          }`}
        >
          {isMyTurn ? 'YOUR TURN' : 'OPPONENT'}
        </span>
        <span className={`hidden min-w-0 truncate text-[9px] font-semibold sm:inline ${theme.text.secondary}`}>
          {activePlayerName || 'ผู้เล่น'} · T{turnNumber}
        </span>
        <span className={`min-w-0 truncate text-[9px] font-semibold sm:hidden ${theme.text.secondary}`}>T{turnNumber}</span>
        {priorityPlayerName && (
          <span
            className={`hidden shrink-0 rounded-full border px-1.5 py-0.5 text-[8px] font-bold leading-none md:inline ${
              isPriorityMine
                ? isLight
                  ? 'border-slate-950 bg-amber-300 text-slate-950'
                  : 'border-amber-400/70 bg-amber-500/15 text-amber-300'
                : isLight
                  ? 'border-slate-400 bg-slate-100 text-slate-800'
                  : 'border-slate-600 bg-slate-900 text-slate-300'
            }`}
          >
            สิทธิ์ตอบโต้: {priorityPlayerName}
          </span>
        )}
        <ol className="ml-auto grid min-w-0 flex-1 grid-cols-4 gap-1 sm:w-64 sm:flex-none" aria-label="DRAW, MAIN, BATTLE, END">
          {PHASE_STEPS.map((step, index) => {
            const isCurrent = index === currentIndex;
            const isCompleted = index < currentIndex;
            return (
              <li
                key={step.phase}
                aria-current={isCurrent ? 'step' : undefined}
                className={`flex min-w-0 items-center justify-center gap-1 rounded-md border-[1.5px] px-1 py-0.5 text-center transition-colors ${
                  isCurrent
                    ? theme.phasePill.active
                    : isCompleted
                      ? theme.phasePill.completed
                      : theme.phasePill.upcoming
                }`}
              >
                {isCompleted ? (
                  <CheckCircle2 aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
                ) : (
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      isCurrent ? theme.phasePill.activeDot : theme.phasePill.upcomingDot
                    }`}
                    aria-hidden="true"
                  />
                )}
                <span className="min-w-0 truncate text-[9px] font-extrabold tracking-normal leading-none">{step.label}</span>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
};

/** True below the `sm` breakpoint (360-412px phones): tiles tighten to keep the whole playmat reachable. */
function useCompactViewport(): boolean {
  const [isCompact, setIsCompact] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 639px)');
    const onChange = (event: MediaQueryListEvent) => setIsCompact(event.matches);
    setIsCompact(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return isCompact;
}

interface LifeCardTileProps {
  card: CardInstance;
  index: number;
  /** 'col' renders a distinct non-overlapping row in the owner's LIFE column; 'row' fans sideways in tight boards. */
  orientation: 'col' | 'row';
  /** Total tiles in the fan — compresses the sideways overlap so the fan never spills out of its fixed-width zone. */
  count?: number;
  /** While an opponent attack is declared, tapping any LIFE tile bubbles to handleAttackLifeZone even if face-up (สถานะสาหัส). */
  allowAttackBubble?: boolean;
  onInspect: () => void;
}

/** Stacked face-down deck pile rendered with the official card back. */
const DeckPile: React.FC<{ count: number; mini?: boolean }> = ({ count, mini = false }) => (
  <span className={`relative block ${mini ? 'h-8 w-6' : 'h-14 w-10 sm:h-16 sm:w-11'}`} aria-hidden="true">
    {count === 0 ? (
      <span className="absolute inset-0 flex items-center justify-center rounded-lg border-2 border-dashed border-slate-700 bg-slate-950/60 text-[9px] font-bold text-slate-600">
        ว่าง
      </span>
    ) : (
      <>
        {count > 2 && <CardBack className="absolute inset-0 translate-x-1 translate-y-1 rotate-2 opacity-70" />}
        {count > 1 && <CardBack className="absolute inset-0 -translate-x-0.5 translate-y-0.5 -rotate-1 opacity-85" />}
        <CardBack className="absolute inset-0" />
      </>
    )}
  </span>
);

const LifeCardTile: React.FC<LifeCardTileProps> = ({ card, index, orientation, count, allowAttackBubble = false, onInspect }) => {
  // Face-down cards fan like a deck pile (only an edge strip shows); a revealed
  // card pops out of the fan so its art stays fully readable.
  const overlapped = index > 0 && !card.isFaceUp;
  // Derive horizontal overlap from tile count so n tiles stay neatly inside the
  // opponent LIFE box while keeping the true card aspect ratio (59:82).
  const ROW_TILE_W_PX = 32;
  const rowOverlapPx = count && count > 1
    ? Math.min(22, Math.max(8, (count * ROW_TILE_W_PX - 68) / (count - 1)))
    : 0;
  return (
    <button
      type="button"
      aria-label={card.isFaceUp ? `Revealed LIFE card: ${card.card.name}. Inspect card` : `Face-down LIFE card ${index + 1}`}
      onClick={event => {
        if (!card.isFaceUp || allowAttackBubble) return; // bubbles to the LIFE zone (declare attack)
        event.stopPropagation();
        onInspect();
      }}
      style={orientation === 'row' && overlapped ? { marginLeft: -rowOverlapPx } : undefined}
      className={`bot-life-tile relative shrink-0 cursor-pointer [perspective:700px] transition-all duration-500 rounded-md border text-[9px] font-bold ${
        orientation === 'col'
          ? // Player LIFE 2-column grid: every tile fills its cell cleanly with
            // zero overlap (~38x53px on phones, ~52x72px on desktop).
            'w-full max-w-[2.75rem] sm:max-w-[3.25rem] aspect-[59/82]'
          : 'aspect-[59/82] h-[clamp(2.5rem,7dvh,3.25rem)] w-auto'
      } ${
        card.isFaceUp
          ? 'z-10 border-emerald-400 ring-1 ring-emerald-300/70 shadow-lg shadow-emerald-900/50'
          : 'border-amber-500/50 shadow-md shadow-black/50'
      }`}
    >
      <span className={`absolute inset-0 overflow-hidden rounded-[5px] ${card.isFaceUp ? 'life-card-flip' : ''}`}>
        <span
          aria-hidden="true"
          className={`absolute inset-0 transition-opacity duration-150 ${card.isFaceUp ? 'opacity-0' : 'opacity-100'}`}
        >
          <CardBack className="absolute inset-0" />
          <span className="absolute bottom-0 right-0 rounded-tl bg-slate-950/90 px-1 py-px text-[8px] font-black leading-none text-amber-300">
            {index + 1}
          </span>
        </span>
        <span className={`absolute inset-0 overflow-hidden rounded-[5px] transition-opacity duration-300 ${card.isFaceUp ? 'opacity-100' : 'opacity-0'}`}>
          <img
            src={card.card.imageUrl}
            alt=""
            crossOrigin="anonymous"
            referrerPolicy="no-referrer"
            loading="lazy"
            className="h-full w-full rounded-[5px] object-cover"
            onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
          />
          <span className="absolute inset-x-0 bottom-0 truncate bg-slate-950/90 px-1 py-0.5 text-center text-[8px] sm:text-[9px] font-bold text-emerald-100">
            {card.card.name}
          </span>
        </span>
      </span>
    </button>
  );
};

/** Magic or Construct card lying in a zone: art thumbnail + name, so played cards are recognisable at a glance. */
const MagicChip: React.FC<{
  card: CardInstance['card'];
  displayName?: string;
  onClick: () => void;
  small?: boolean;
  tone?: 'magic' | 'construct';
  netPower?: number;
  isAttackTarget?: boolean;
  targetLabel?: string;
  hasReadyAbility?: boolean;
  isLight?: boolean;
}> = ({ card, displayName, onClick, small = false, tone = 'magic', netPower, isAttackTarget = false, targetLabel = 'เป้าหมาย', hasReadyAbility = false, isLight = false }) => {
  const label = displayName ?? card.name;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={
        isAttackTarget
          ? `โจมตี Construct ${label}${netPower !== undefined ? ` (POWER ${netPower})` : ''}`
          : `${label}${tone === 'construct' && netPower !== undefined ? ` (POWER ${netPower})` : ''}${hasReadyAbility ? ' (สั่งใช้ความสามารถได้)' : ''}`
      }
      className={`relative flex shrink-0 items-center gap-2 rounded-lg border pl-1 pr-2.5 transition ${small ? 'py-0.5' : 'py-1'} ${
        isAttackTarget
          ? isLight
            ? 'animate-pulse cursor-pointer border-red-700 bg-red-100 ring-2 ring-red-500/70'
            : 'animate-pulse cursor-pointer border-red-400 bg-red-950/85 ring-2 ring-red-500/70 shadow-[0_0_12px_rgba(239,68,68,0.45)] hover:border-red-300 hover:bg-red-900/80'
          : hasReadyAbility
            ? isLight
              ? 'cursor-pointer border-amber-700 bg-amber-100 ring-1 ring-amber-500'
              : 'cursor-pointer border-amber-400 bg-amber-950/80 ring-1 ring-amber-400/75 shadow-[0_0_12px_rgba(251,191,36,0.38)] hover:border-amber-300'
            : tone === 'construct'
              ? isLight
                ? 'border-amber-800 bg-white/95 hover:bg-amber-50'
                : 'border-emerald-400/60 bg-emerald-950/85 shadow-[0_0_10px_rgba(16,185,129,0.2)] hover:border-emerald-300'
              : isLight
                ? 'border-blue-800 bg-white/95 hover:bg-blue-50'
                : 'border-violet-400/70 bg-violet-950/90 shadow-[0_0_12px_rgba(139,92,246,0.28)] hover:border-violet-300'
      }`}
    >
      <img
        src={card.imageUrl}
        alt=""
        crossOrigin="anonymous"
        referrerPolicy="no-referrer"
        loading="lazy"
        className={`shrink-0 rounded border object-cover shadow ${isLight ? 'border-slate-300' : 'border-white/15'} ${small ? 'h-9 w-7' : 'h-12 w-9'}`}
        onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
      />
      <span className="flex min-w-0 flex-col items-start leading-tight">
        <span className={`truncate font-bold ${small ? 'max-w-[8rem] text-[10px]' : 'max-w-[9.5rem] sm:max-w-[11rem] text-[11px] sm:text-xs'} ${
          isLight
            ? isAttackTarget ? 'text-red-950' : 'text-slate-950'
            : isAttackTarget ? 'text-red-100' : hasReadyAbility ? 'text-amber-100' : tone === 'construct' ? 'text-emerald-100' : 'text-violet-100'
        }`}>
          {label}
        </span>
        <span className={`font-semibold ${small ? 'text-[9px]' : 'text-[10px]'} ${
          isLight
            ? isAttackTarget ? 'text-red-800' : hasReadyAbility ? 'text-amber-900' : tone === 'construct' ? 'text-amber-800' : 'text-blue-800'
            : isAttackTarget ? 'text-red-200' : hasReadyAbility ? 'text-amber-300' : tone === 'construct' ? 'text-emerald-300' : 'text-violet-300'
        }`}>
          {hasReadyAbility ? 'สั่งใช้ได้' : tone === 'construct' && netPower !== undefined ? `PWR ${netPower}` : (card.subtype || 'Magic')}
        </span>
      </span>
      {isAttackTarget && (
        <span className="ml-0.5 rounded bg-red-600 px-1.5 py-0.5 text-[8px] font-black text-white shadow">
          {targetLabel}
        </span>
      )}
    </button>
  );
};

const KEYWORD_LEGEND = [
  { kw: 'จุติ', color: 'bg-blue-600', desc: 'เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost จะเกิดผลตามที่กำหนด' },
  { kw: 'คำสั่งเสีย', color: 'bg-indigo-700', desc: 'เมื่อ Avatar ตัวนี้ถูกทำลายลงนรก จะเกิดผลตามที่กำหนด' },
  { kw: 'เซ่นไหว้', color: 'bg-sky-600', desc: 'นำ Avatar บนสนามฝ่ายเราลงนรกตามจำนวนที่กำหนด' },
  { kw: 'ต่อเนื่อง', color: 'bg-emerald-600', desc: 'ความสามารถทำงานตลอดเวลาตราบเท่าที่การ์ดอยู่ในโซนที่กำหนด' },
  { kw: 'สามัคคี', color: 'bg-red-600', desc: 'นอน Avatar นี้ในสภาพตื่นเพื่อบวก POWER ให้ Avatar ที่โจมตี' },
  { kw: 'โล่มนุษย์', color: 'bg-orange-600', desc: 'บังคับ/เบี่ยงเบนการโจมตีของฝ่ายตรงข้ามมาที่ Avatar นี้' },
  { kw: 'ลูกฮึด', color: 'bg-rose-600', desc: 'เมื่อต่อสู้กับ Avatar ที่มี POWER เท่ากัน ตัวที่มีลูกฮึดจะเป็นฝ่ายชนะ' },
  { kw: 'เตะไข่', color: 'bg-pink-600', desc: 'สามารถโจมตีไปที่ LIFE Card ได้โดยตรง แม้ฝ่ายตรงข้ามจะมี Avatar อยู่' },
  { kw: 'แทงหลัง', color: 'bg-purple-600', desc: 'สามารถเลือกโจมตี Avatar ที่อยู่ในสภาพนอนได้โดยตรง' },
];

const AVATAR_KEYWORDS = KEYWORD_LEGEND.map(item => item.kw);

/** Compact status row under an Avatar: live POWER delta, active keyword tags and tucked Modification cards. */
const AvatarStatusChips: React.FC<{
  avatar: CardInstance;
  turnNumber?: number;
  onInspectAttachment?: (card: CardInstance) => void;
}> = ({ avatar, turnNumber, onInspectAttachment }) => {
  const netPower = calculateNetPower(avatar);
  const delta = netPower - avatar.card.power;
  const blanked = turnNumber !== undefined && isCardAbilitiesBlanked(avatar, turnNumber);
  const cannotBeTargeted = !blanked && Boolean(avatar.attackTargetPolicy?.cannotBeTargeted);
  const colorImmunities = !blanked ? (avatar.attackTargetPolicy?.cannotBeTargetedByColors ?? []) : [];
  const immuneToAllMagic = !blanked && Boolean(avatar.immuneToAllMagic);
  const symbolImmunities = !blanked ? (avatar.immuneToCardSymbols ?? []) : [];
  const keywords = blanked ? [] : AVATAR_KEYWORDS.filter(kw => avatarHasKeyword(avatar, kw));
  const attachments = avatar.attachedInstances ?? [];
  if (delta === 0 && !blanked && !cannotBeTargeted && colorImmunities.length === 0 && !immuneToAllMagic && symbolImmunities.length === 0 && keywords.length === 0 && attachments.length === 0) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 -bottom-1 z-20 flex max-w-[9rem] flex-wrap justify-center gap-0.5">
      {blanked && (
        <span className="rounded border border-red-500/70 bg-red-950/95 px-1 text-[7px] font-black leading-tight text-red-200">
          สูญเสียความสามารถ
        </span>
      )}
      {cannotBeTargeted && (
        <span className="rounded border border-sky-400/70 bg-sky-950/95 px-1 text-[7px] font-black leading-tight text-sky-200">
          โจมตีไม่ได้
        </span>
      )}
      {colorImmunities.map(color => (
        <span key={color} className="rounded border border-purple-400/70 bg-purple-950/95 px-1 text-[7px] font-black leading-tight text-purple-200">
          กันสี{color}
        </span>
      ))}
      {immuneToAllMagic && (
        <span className="rounded border border-emerald-400/70 bg-emerald-950/95 px-1 text-[7px] font-black leading-tight text-emerald-200">
          กันเวทย์
        </span>
      )}
      {symbolImmunities.map(sym => (
        <span key={sym} className="rounded border border-cyan-400/70 bg-cyan-950/95 px-1 text-[7px] font-black leading-tight text-cyan-200">
          กัน {sym}
        </span>
      ))}
      {delta !== 0 && (
        <span
          className={`rounded border px-1 text-[8px] font-black leading-tight ${
            delta > 0
              ? 'border-emerald-600/50 bg-emerald-950/90 text-emerald-300'
              : 'border-amber-600/50 bg-red-950/90 text-amber-300'
          }`}
        >
          POWER {delta > 0 ? `+${delta}` : delta}
        </span>
      )}
      {keywords.length > 0 && (
        <div className="flex max-w-full flex-wrap justify-center gap-0.5">
          {keywords.map(kw => (
            <span key={kw} className="rounded-sm border border-amber-500/40 bg-slate-900 px-1 text-[7px] font-bold text-amber-300">
              {kw}
            </span>
          ))}
        </div>
      )}
      {attachments.length === 1 && (
        <span
          data-testid="avatar-equipped-badge"
          title={`สวมใส่: ${attachments[0].nameOverride ?? attachments[0].card.name}`}
          aria-label={`มีการ์ดสวมใส่ 1 ใบ: ${attachments[0].nameOverride ?? attachments[0].card.name}`}
          className="pointer-events-none inline-flex max-w-[6rem] items-center gap-0.5 rounded border border-indigo-400/60 bg-indigo-950/95 px-1 py-px text-[7px] font-bold leading-tight text-indigo-100 shadow"
        >
          <Wrench className="h-2 w-2 shrink-0 text-indigo-300" aria-hidden="true" />
          <span className="truncate">{attachments[0].nameOverride ?? attachments[0].card.name}</span>
        </span>
      )}
      {attachments.length >= 2 && (
        <span
          data-testid="avatar-equipped-badge"
          title={attachments.map(m => m.nameOverride ?? m.card.name).join(', ')}
          aria-label={`มีการ์ดสวมใส่ ${attachments.length} ใบ`}
          className="pointer-events-none inline-flex items-center gap-0.5 rounded border border-indigo-400/60 bg-indigo-950/95 px-1 py-px text-[7px] font-black leading-tight text-indigo-100 shadow"
        >
          <Wrench className="h-2 w-2 shrink-0 text-indigo-300" aria-hidden="true" />
          <span>สวมใส่ ×{attachments.length}</span>
        </span>
      )}
    </div>
  );
};

/**
 * PR3 mobile strip: one ~44px summary row per opponent (3-4 player Ad-Mua on
 * compact phones). Tapping the row expands that opponent's full board (accordion)
 * while the other seats stay collapsed; eliminated seats render muted with an
 * explicit elimination badge instead of silently vanishing from the strip.
 */
const OpponentSummaryPod: React.FC<{
  pod: OpponentPodModel;
  canAttackLife?: boolean;
  isLight?: boolean;
  onAttackLife?: () => void;
  onToggle: () => void;
  onInspectHell: () => void;
  onInspectVoid: () => void;
  onInspectMagic: () => void;
  onInspectConstruct: () => void;
  onInspectTopDeck?: (card: CardInstance) => void;
}> = ({ pod, canAttackLife = false, isLight = false, onAttackLife, onToggle, onInspectHell, onInspectVoid, onInspectMagic, onInspectConstruct, onInspectTopDeck }) => {
  const subtitle = pod.isEliminated
    ? pod.eliminationReason ?? 'ออกจากการประลอง'
    : canAttackLife
      ? 'ตี LIFE ได้โดยตรง — แตะปุ่ม "ตี LIFE"'
      : pod.isTargetable
        ? 'แตะเพื่อเลือกเป้าโจมตี'
        : pod.isFocused
          ? 'แตะเพื่อยุบบอร์ด'
          : 'แตะเพื่อดูบอร์ดเต็ม';
  return (
    <div
      className={`rounded-lg border text-[10px] transition ${
        pod.isEliminated
          ? isLight ? 'border-slate-300 bg-slate-100 opacity-75' : 'border-slate-800 bg-slate-900/60 opacity-75'
          : pod.isTargetable
            ? isLight ? 'animate-pulse border-red-600 bg-red-100 ring-2 ring-red-500/40' : 'animate-pulse border-red-500 bg-red-950/40 ring-2 ring-red-500/40'
            : pod.isFocused
              ? isLight ? 'border-slate-950 bg-amber-50' : 'border-amber-400/70 bg-slate-900/90'
              : isLight ? 'border-slate-400 bg-white/95' : 'border-slate-800 bg-slate-950/70'
      }`}
    >
      <div className="flex min-h-[44px] items-center gap-1.5 px-1.5 py-1">
        <button
          type="button"
          onClick={onToggle}
          disabled={pod.isEliminated}
          aria-expanded={pod.isEliminated ? undefined : pod.isFocused}
          aria-label={`${pod.isEliminated ? 'ผู้เล่นที่ถูกกำจัด' : 'สนามของ'} ${pod.name}`}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left disabled:cursor-default"
        >
          {pod.isEliminated ? (
            <Skull className="h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" />
          ) : (
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${pod.isActiveTurn ? 'animate-pulse bg-amber-500' : isLight ? 'bg-slate-400' : 'bg-slate-700'}`}
              aria-label={pod.isActiveTurn ? 'กำลังเล่นเทิร์น' : undefined}
            />
          )}
          <span className="min-w-0 flex-1">
            <span className={`flex items-center gap-1 ${pod.isEliminated ? 'text-slate-500' : isLight ? 'font-bold text-rose-800' : 'font-bold text-red-400'}`}>
              <span className="truncate">{pod.name}</span>
              {!pod.isEliminated && pod.isCritical && (
                <span className="shrink-0 animate-pulse rounded bg-red-600 px-1 text-[8px] font-bold text-white">สาหัส!</span>
              )}
            </span>
            <span className={`block truncate text-[8px] ${isLight ? 'text-slate-600' : 'text-slate-500'}`}>{subtitle}</span>
          </span>
          <span className={`flex shrink-0 flex-col items-end font-mono text-[8px] leading-tight ${isLight ? 'text-slate-800' : 'text-slate-300'}`}>
            <span>AVATAR {pod.avatarCount}/4</span>
            <span className={!pod.isEliminated && (pod.isCritical || pod.lifeRemaining <= 2) ? (isLight ? 'font-bold text-red-700' : 'font-bold text-red-300') : ''}>
              LIFE {pod.lifeRemaining}/{pod.lifeTotal}
            </span>
          </span>
          <span className={`flex shrink-0 flex-col items-end font-mono text-[8px] leading-tight ${isLight ? 'text-slate-800' : 'text-slate-300'}`}>
            <span>HAND {pod.handCount}</span>
            <span className={isLight ? 'font-bold text-amber-800' : 'text-amber-300'}>DECK {pod.deckCount}</span>
          </span>
        </button>
        {canAttackLife && onAttackLife && !pod.isEliminated && (
          <button
            type="button"
            onClick={event => {
              event.stopPropagation();
              onAttackLife();
            }}
            aria-label={`โจมตี LIFE ของ ${pod.name}`}
            className="flex min-h-8 shrink-0 items-center gap-1 rounded-md border border-red-300/60 bg-red-600 px-2 py-1 text-[10px] font-black text-white shadow transition hover:bg-red-500 active:scale-95"
          >
            <Shield className="h-3 w-3" />
            <span>ตี LIFE</span>
          </button>
        )}
        {pod.isEliminated ? (
          <span className="shrink-0 rounded bg-slate-800 px-1 py-0.5 text-[8px] font-bold text-slate-300">
            {formatEliminatedBadge(pod.eliminationRound)}
          </span>
        ) : (
          <span className="grid shrink-0 grid-cols-2 gap-0.5">
            <button
              type="button"
              onClick={onInspectMagic}
              aria-label={`ดูการ์ดใน Magic Zone ของ ${pod.name}`}
              className="rounded border border-violet-500/40 bg-slate-900 px-1 font-mono text-[8px] font-black text-violet-300 transition hover:border-violet-400"
            >
              MAGIC {pod.magicCount}
            </button>
            <button
              type="button"
              onClick={onInspectConstruct}
              aria-label={`ดูการ์ดใน Construct Zone ของ ${pod.name}`}
              className="rounded border border-emerald-500/40 bg-slate-900 px-1 font-mono text-[8px] font-black text-emerald-300 transition hover:border-emerald-400"
            >
              CONS {pod.constructCount}/3
            </button>
            <button
              type="button"
              onClick={onInspectHell}
              aria-label={`ดูการ์ดในนรกของ ${pod.name}`}
              className="rounded border border-red-500/40 bg-slate-900 px-1 font-mono text-[8px] font-black text-red-300 transition hover:border-red-400"
            >
              HELL {pod.hellCount}
            </button>
            <button
              type="button"
              onClick={onInspectVoid}
              aria-label={`ดูการ์ดในมิติมืดของ ${pod.name}`}
              className="rounded border border-slate-700 bg-slate-900 px-1 font-mono text-[8px] font-black text-slate-300 transition hover:border-slate-500"
            >
              VOID {pod.voidCount}
            </button>
          </span>
        )}
      </div>
      {!pod.isEliminated && pod.revealedTopDeckCard && (
        <button
          type="button"
          onClick={() => onInspectTopDeck?.(pod.revealedTopDeckCard!)}
          aria-label={`ดูใบบนสุด Deck ที่หงายหน้าของ ${pod.name}: ${pod.revealedTopDeckCard.card.name}`}
          className="flex w-full cursor-pointer items-center justify-between gap-1.5 border-t border-sky-400/40 bg-sky-950/55 px-2 py-1 text-left transition hover:bg-sky-900/60"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <img
              src={pod.revealedTopDeckCard.card.imageUrl}
              alt=""
              crossOrigin="anonymous"
              referrerPolicy="no-referrer"
              loading="lazy"
              className="h-5 w-3.5 shrink-0 rounded object-cover border border-sky-400/80 shadow"
            />
            <Eye className="h-3 w-3 shrink-0 text-sky-300" aria-hidden="true" />
            <span className="truncate text-[9px] font-bold text-sky-100">
              ใบบนสุด Deck: {pod.revealedTopDeckCard.card.name}
            </span>
          </span>
          <span className="shrink-0 rounded border border-sky-400/50 bg-sky-900/80 px-1 py-px text-[8px] font-bold text-sky-200">
            แตะดู
          </span>
        </button>
      )}
    </div>
  );
};

export const Playmat: React.FC<PlaymatProps> = ({
  initialState,
  currentUserId,
  isHost = true,
  link,
  roomCode,
  reconnectToken,
  playerRegistry,
  reconnected = false,
  onExitToMenu,
  onRestartMatch
}) => {
  const [gameState, setGameState] = useState<GameState>(() => recomputeContinuousAuras(initialState));
  const isCompactViewport = useCompactViewport();
  const isMobileLandscape = useIsMobileLandscape();
  const { theme: playmatTheme } = usePlaymatTheme();
  const isLightPaper = playmatTheme.isLight;
  const [selectedAttackerId, setSelectedAttackerId] = useState<string | null>(null);
  const [inspectedCard, setInspectedCard] = useState<CardInstance | null>(null);
  const [notification, setNotification] = useState<string | null>(null);
  const [notificationLeaving, setNotificationLeaving] = useState(false);
  const notificationTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const [pendingAbility, setPendingAbility] = useState<PendingAbilityAction | null>(null);
  const [pendingActivateAbility, setPendingActivateAbility] = useState<{
    sourceCard: CardInstance;
    ability: LegalActivatedAbility;
  } | null>(null);
  const [pendingBt12065Choice, setPendingBt12065Choice] = useState<{
    handCard: CardInstance;
    candidates: Array<{ himlein: CardInstance; mod: CardInstance }>;
  } | null>(null);
  const [pendingBt10063Choice, setPendingBt10063Choice] = useState<{
    handCard: CardInstance;
    costCandidates: CardInstance[];
    targetCandidates: CardInstance[];
    selectedCostId: string;
  } | null>(null);
  const [pendingCost, setPendingCost] = useState<PendingCostPayment | null>(null);
  // Rule Book 3.2: the summoning player chooses the Avatar Zone slot (1..4, or 1..6 with Tokens).
  const [pendingSummonSlot, setPendingSummonSlot] = useState<PendingSummonSlot | null>(null);
  const [pendingEndPhaseDiscards, setPendingEndPhaseDiscards] = useState<string[] | null>(null);
  const [submittedDiscardRevision, setSubmittedDiscardRevision] = useState<number | null>(null);
  const [showKeywordsModal, setShowKeywordsModal] = useState<boolean>(false);
  const [showRulebookModal, setShowRulebookModal] = useState<boolean>(false);
  const [soundMuted, setSoundMuted] = useState<boolean>(() => getSoundPreferences().muted);
  const [vfxQueue, setVfxQueue] = useState<CombatVfxEvent[]>([]);
  const [attackStrikes, setAttackStrikes] = useState<AttackStrikeEvent[]>([]);
  const seenStrikeIdsRef = useRef<Set<string>>(new Set());
  const strikeTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  // Combat Juice v2 — UI-only visual & audio state (never mutates GameState)
  const [lungingAvatars, setLungingAvatars] = useState<Record<string, { direction: 'up' | 'down'; seq: number }>>({});
  const [powerDeltas, setPowerDeltas] = useState<Record<string, PowerDeltaPopup[]>>({});
  const [boardImpact, setBoardImpact] = useState<BoardImpactEffect | null>(null);
  const [neonBanner, setNeonBanner] = useState<NeonEventBanner | null>(null);
  const [summonPopIds, setSummonPopIds] = useState<Record<string, true>>({});
  const prevAvatarPowerRef = useRef<Map<string, number>>(collectAvatarPowerMap(initialState));
  const prevBoardCardIdsRef = useRef<Set<string>>(collectFieldCardIds(initialState));
  const prevBattleKeyRef = useRef<string | null>(
    initialState.battleContext
      ? `${initialState.battleContext.attackerInstanceId}:${initialState.battleContext.targetType}:${initialState.battleContext.targetInstanceId ?? initialState.battleContext.targetPlayerId ?? ''}`
      : null
  );
  const lungeSeqRef = useRef<number>(0);
  const lungeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastLungeAtRef = useRef<Map<string, number>>(new Map());
  const seenLungeEventIdsRef = useRef<Set<string>>(new Set());
  const seenImpactEventIdsRef = useRef<Set<string>>(new Set());
  const juiceTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const [emoteBubbles, setEmoteBubbles] = useState<FriendEmoteBubble[]>([]);
  const [emoteMenuOpen, setEmoteMenuOpen] = useState<boolean>(false);
  const [customEmoteText, setCustomEmoteText] = useState<string>('');
  const [rematchVotes, setRematchVotes] = useState<string[]>([]);
  const prevEventLogCountRef = useRef<number>(initialState.eventLog.length);
  const prevGameEventSeqRef = useRef<number>(initialState.gameEvents?.at(-1)?.sequence ?? -1);
  const prevTurnKeyRef = useRef<string>(`${initialState.turnNumber}-${initialState.currentTurnPlayerIndex}`);
  const prevPhaseKeyRef = useRef<string>(buildPhaseTransitionKey(initialState));
  const [phaseTransition, setPhaseTransition] = useState<PhaseTransitionEvent | null>(null);
  const phaseTransitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevReactionWindowIdRef = useRef<string | null>(initialState.reactionWindow?.id ?? null);
  const prevWinnerRef = useRef<string | null>(null);
  const [showEventLog, setShowEventLog] = useState<boolean>(false);
  // PR3: HELL/VOID inspection is per player — tapping the counter on any opponent
  // pod opens that specific player's card-face grid (ordered top-to-bottom).
  const [showHellModalPlayerId, setShowHellModalPlayerId] = useState<string | null>(null);
  const [showVoidModalPlayerId, setShowVoidModalPlayerId] = useState<string | null>(null);
  const [showMagicModalPlayerId, setShowMagicModalPlayerId] = useState<string | null>(null);
  const [showConstructModalPlayerId, setShowConstructModalPlayerId] = useState<string | null>(null);
  // Tap-the-deck draw: viewport coords of the deck zone when the draw started,
  // so a card back can fly from the deck into the hand fan.
  const ownDeckZoneRef = useRef<HTMLButtonElement | null>(null);
  const handFanRef = useRef<HTMLDivElement | null>(null);
  const [drawFlight, setDrawFlight] = useState<{ key: number; x: number; y: number; dx: number; dy: number } | null>(null);
  const drawFlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // In-game opening Mulligan: the player taps cards directly in the hand fan
  // instead of a separate modal (Rule Book 3.2 p.19).
  const [mulliganSelection, setMulliganSelection] = useState<string[]>([]);
  const [winnerName, setWinnerName] = useState<string | null>(null);
  const [opponentLeft, setOpponentLeft] = useState<boolean>(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatusInfo>({ state: 'CONNECTED' });
  const [confirmLeaveOnlineOpen, setConfirmLeaveOnlineOpen] = useState<boolean>(false);
  const intentionalLeaveRef = useRef<boolean>(false);
  // PR3: every peer that dropped out of a 3-4 player room, so the banner can name each one.
  const [disconnectedPlayerIds, setDisconnectedPlayerIds] = useState<string[]>([]);
  const [showOpeningRoll, setShowOpeningRoll] = useState<boolean>(() => !reconnected && !!initialState.openingRolls);
  const isOnline = !!link;
  // Last state that did not originate from a local action; it must not be echoed back to the peer.
  const baselineStateRef = useRef<GameState | null>(null);
  const initialGameStateRef = useRef<GameState>(gameState);
  const lastAuthoritativeResyncAtRef = useRef<number>(0);
  const winnerNameRef = useRef<string | null>(winnerName);
  winnerNameRef.current = winnerName;
  const hostStateVersionRef = useRef<number>(0);
  const hostPendingAckActionIdRef = useRef<string | null>(null);
  const guestSyncTrackerRef = useRef<GuestSyncTracker>(createGuestSyncTracker(0));
  const guestResyncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearGuestResyncTimeout = () => {
    if (guestResyncTimeoutRef.current) {
      clearTimeout(guestResyncTimeoutRef.current);
      guestResyncTimeoutRef.current = null;
    }
  };

  const armGuestPendingAction = (actionId: string) => {
    guestSyncTrackerRef.current = beginGuestPendingAction(guestSyncTrackerRef.current, actionId, Date.now());
    clearGuestResyncTimeout();
    if (!link || isHost) return;
    guestResyncTimeoutRef.current = setTimeout(() => {
      guestResyncTimeoutRef.current = null;
      if (guestSyncTrackerRef.current.pendingActionId !== actionId) return;
      link.send({ type: 'REQUEST_RESYNC', playerId: meId, reason: 'ACTION_TIMEOUT' });
    }, GUEST_ACTION_TIMEOUT_MS);
  };

  const dispatchGuestPlayerAction = (action: GuestPlayerAction, optimisticState?: GameState) => {
    if (!link || isHost) return;
    armGuestPendingAction(action.actionId);
    if (optimisticState) {
      // Pin baselineStateRef so the generic SYNC effect does not emit a duplicate raw SYNC.
      baselineStateRef.current = optimisticState;
      latestGameStateRef.current = optimisticState;
      setGameState(optimisticState);
    }
    link.send({ type: 'PLAYER_ACTION', action });
  };

  useEffect(() => () => {
    clearGuestResyncTimeout();
  }, []);

  // Viewer identity is strictly pinned to the local/human seat (`currentUserId`)
  // and MUST NEVER follow `activePlayerId` / `currentTurnPlayerIndex`.
  const meId = currentUserId;
  const isMulliganPending = gameState.pendingMulliganPlayerId === meId && !winnerName;
  useEffect(() => { setMulliganSelection([]); }, [gameState.pendingMulliganPlayerId]);
  const [focusedOpponentId, setFocusedOpponentId] = useState<string | null>(null);
  const opponentIds = useMemo(
    () => gameState.playerOrder.filter(id => id !== meId),
    [gameState.playerOrder, meId]
  );
  const opponentId =
    focusedOpponentId && opponentIds.includes(focusedOpponentId)
      ? focusedOpponentId
      : opponentIds[0] ?? Object.keys(gameState.players).find(id => id !== meId)!;
  // Local matches: every non-human seat is an AI opponent driven by the engine
  // (Ad-Mua runs 2-3 AI seats alongside the local player).
  const aiControlledIds = useMemo(
    () => (isOnline ? [] : gameState.playerOrder.filter(id => id !== meId)),
    [isOnline, gameState.playerOrder, meId]
  );
  const isEliminated = !gameState.playerOrder.includes(meId);
  const activePlayerId = gameState.playerOrder[gameState.currentTurnPlayerIndex];
  const isAttackLockedInFirstRound = isAdMuaFirstRoundAttackLocked(gameState);
  // Phase 6: rapid-tap dispatch guard and two-step attack confirmation tracking.
  const dispatchGuardRef = useRef<DispatchGuard>(EMPTY_DISPATCH_GUARD);
  const [attackCommittedId, setAttackCommittedId] = useState<string | null>(null);
  // Standardized attack flow: a tapped สามัคคี/แทงหลัง helper is only selected;
  // the confirm-bar button performs the engine payment (payCombatKeyword).
  const [pendingHelperInstanceId, setPendingHelperInstanceId] = useState<string | null>(null);
  // Authoritative pending attack declaration from GameState (never lost on SYNC or Reaction Window).
  const pendingAttackId =
    activePlayerId === meId && !gameState.reactionWindow && gameState.battleContext?.targetType === 'PENDING'
      ? gameState.battleContext.attackerInstanceId
      : null;
  // Standardized flow: opponent zones light up as aimable targets only once the
  // attack has been declared through the ประกาศโจมตี button (when PENDING).
  const isAttackDeclared = !!pendingAttackId || (!!attackCommittedId && selectedAttackerId === attackCommittedId &&
    gameState.battleContext?.attackerInstanceId === attackCommittedId);
  const activeDeclaredAttackerId = pendingAttackId ?? (
    selectedAttackerId && attackCommittedId === selectedAttackerId &&
    gameState.battleContext?.attackerInstanceId === selectedAttackerId &&
    gameState.battleContext?.targetType === 'PENDING'
      ? selectedAttackerId
      : null
  );
  // Immediate Combat Abortion UI Guard (Rulebook pp. 22–23): whenever battleContext
  // is cleared (e.g. by a React Magic, effect, or Universal Manual Resolver sending
  // the attacker/target off the field), immediately release all UI attack locks.
  useEffect(() => {
    if (!gameState.battleContext && attackCommittedId) {
      setAttackCommittedId(null);
      setSelectedAttackerId(null);
      setPendingHelperInstanceId(null);
      return;
    }
    const myAvatars = gameState.players[meId]?.avatarZone ?? [];
    if (selectedAttackerId && !myAvatars.some(card => card.instanceId === selectedAttackerId)) {
      setSelectedAttackerId(null);
      setAttackCommittedId(null);
      setPendingHelperInstanceId(null);
    }
  }, [gameState.battleContext, gameState.players, meId, attackCommittedId, selectedAttackerId]);
  const canAttackOpponentLife = (targetPlayerId: string): boolean => {
    if (!isAttackDeclared || !activeDeclaredAttackerId) return false;
    return validateAttackTarget(gameState, activeDeclaredAttackerId, { type: 'LIFE', playerId: targetPlayerId }) === null;
  };
  const canTargetOpponentConstruct = (targetPlayerId: string, constructInstanceId: string): boolean => {
    if (!isAttackDeclared || !activeDeclaredAttackerId || gameState.reactionWindow || gameState.pendingEndPhaseDiscardPlayerId || winnerName) return false;
    return validateAttackTarget(gameState, activeDeclaredAttackerId, {
      type: 'CONSTRUCT',
      playerId: targetPlayerId,
      instanceId: constructInstanceId
    }) === null;
  };
  // PR3 mobile strip: seat-ordered opponents (eliminated players included) rendered
  // as summary pods on compact phones once the match has 2+ opponents.
  const stripPlayerIds = useMemo(() => getStripPlayerIds(gameState, meId), [gameState, meId]);
  const useSummaryPods = shouldUseSummaryPods(opponentIds.length, isCompactViewport);
  const opponentPods = useMemo(
    () => buildOpponentPods(gameState, meId, {
      activePlayerId,
      focusedOpponentId,
      // Pods become aimable targets only for a DECLARED attack (standardized flow).
      selectedAttackerId: isAttackDeclared ? selectedAttackerId : null
    }),
    [gameState, meId, activePlayerId, focusedOpponentId, selectedAttackerId, isAttackDeclared]
  );
  const eliminatedPods = useMemo(() => opponentPods.filter(pod => pod.isEliminated), [opponentPods]);
  const disconnectedPlayerNames = useMemo(
    () => getDisconnectedPlayerNames(gameState, disconnectedPlayerIds),
    [gameState, disconnectedPlayerIds]
  );
  const leftPlayerIdsRef = useRef<Set<string>>(new Set());
  const [leftTick, setLeftTick] = useState<number>(0);
  // Smart Auto-Pass (default ON: holdPriority = false) vs Bluff / Hold Priority Mode.
  const [guestHoldPriority, setGuestHoldPriority] = useState<boolean>(() =>
    isHoldPriorityEnabled(initialState, meId)
  );
  const pendingGuestHoldPriorityRef = useRef<boolean | null>(null);
  const syncedHoldPriorityForMe = isHoldPriorityEnabled(gameState, meId);
  const isHoldPriority = isOnline && !isHost
    ? guestHoldPriority
    : syncedHoldPriorityForMe;
  useEffect(() => {
    if (!isOnline || isHost) return;
    if (pendingGuestHoldPriorityRef.current !== null) {
      if (syncedHoldPriorityForMe === pendingGuestHoldPriorityRef.current) {
        pendingGuestHoldPriorityRef.current = null;
        setGuestHoldPriority(syncedHoldPriorityForMe);
      }
      return;
    }
    setGuestHoldPriority(syncedHoldPriorityForMe);
  }, [syncedHoldPriorityForMe, isOnline, isHost]);
  const toggleHoldPriority = () => {
    const nextEnabled = !isHoldPriority;
    if (isOnline && !isHost && link) {
      pendingGuestHoldPriorityRef.current = nextEnabled;
      setGuestHoldPriority(nextEnabled);
      link.send({ type: 'SET_HOLD_PRIORITY', playerId: meId, enabled: nextEnabled });
    } else {
      setGameState(prev => {
        const current = prev.holdPriorityPlayerIds ?? [];
        const updated = nextEnabled
          ? (current.includes(meId) ? current : [...current, meId])
          : current.filter(id => id !== meId);
        return {
          ...prev,
          holdPriorityPlayerIds: updated.length > 0 ? updated : undefined
        };
      });
    }
    showNotification(
      nextEnabled
        ? 'เปิดโหมดบลัฟ — หยุดรอทุกจังหวะตอบโต้แม้ไม่มีการ์ดใช้ได้'
        : 'เปิด Smart Auto-Pass — ข้ามจังหวะที่ไม่มีการ์ด/ความสามารถใช้ได้อัตโนมัติ'
    );
  };
  // Local / Bot / Host evaluates Smart Auto-Pass immediately (0ms). Online Guest
  // cannot inspect Host's redacted hand or Bluff toggle, so Guest hands off a
  // provisional window (forceOpen) and lets Host resolve Smart Auto-Pass canonically.
  const openOnlineAwareReactionWindow = (
    state: GameState,
    trigger: ReactionTrigger,
    pendingAction?: ReactionWindow['pendingAction']
  ): { state: GameState; opened: boolean; isGuestHandoff: boolean } => {
    const isGuestHandoff = Boolean(isOnline && !isHost);
    const next = openReactionWindow(
      state,
      trigger,
      pendingAction,
      isGuestHandoff ? { forceOpen: true } : undefined
    );
    return { state: next, opened: next !== state, isGuestHandoff };
  };
  // Phase 5: Deck/Hell choice submission guard and Hybrid manual resolution tracking.
  const [submittedChoiceRevision, setSubmittedChoiceRevision] = useState<number | null>(null);
  const [dismissedHandRevealId, setDismissedHandRevealId] = useState<string | null>(null);
  const [manualResolution, setManualResolution] = useState<{ instanceId: string; card: Card; status: 'UNSUPPORTED' | 'AMBIGUOUS' | 'VERIFIED_WORKING'; fallbackReason?: string } | null>(null);
  const [manualControlsOpen, setManualControlsOpen] = useState<boolean>(false);
  const handledAiDestroyEventsRef = useRef<Set<string>>(new Set());
  const prewarmedGameIdRef = useRef<string | null>(null);
  // Always-current GameState ref so async AI compile completions execute against the live board
  // instead of silently dropping on `current === snapshot` race conditions.
  const latestGameStateRef = useRef<GameState>(gameState);
  latestGameStateRef.current = gameState;
  // Phase 9.5: non-blocking indicator while the AI runtime fallback compiles/resolves.
  const [aiResolvingInstanceId, setAiResolvingInstanceId] = useState<string | null>(null);
  // Phase 10: interactive Cost/Target prompt and field activated ability inspector.
  const [pendingAiPrompt, setPendingAiPrompt] = useState<PendingAiInteractivePrompt | null>(null);
  const [inspectedAiAst, setInspectedAiAst] = useState<{ instanceId: string; ast: AiEffectAst } | null>(null);
  const [inspectedAiCompiling, setInspectedAiCompiling] = useState<boolean>(false);
  const [inspectedAiMessage, setInspectedAiMessage] = useState<string | null>(null);
  const [aiRetryTick, setAiRetryTick] = useState<number>(0);
  const activeRuleMode = gameState.ruleMode ?? 'HYBRID';
  // Phase 6 tap-first hand: first tap selects/previews, the action dock executes.
  const [selectedHandCardId, setSelectedHandCardId] = useState<string | null>(null);
  // PR3 tap-to-target: the opponent pod tapped while an attacker is selected, shown
  // on the confirmation dock so the player can see who they are about to hit.
  const [selectedTargetPlayerId, setSelectedTargetPlayerId] = useState<string | null>(null);
  // Pause menu (local matches): freezes the AI loop and blocks the board behind an overlay.
  const [isPaused, setIsPaused] = useState(false);
  const pauseDialogRef = useDialogA11y({ isOpen: isPaused && !winnerName, onClose: () => setIsPaused(false) });
  const leaveConfirmDialogRef = useDialogA11y({ isOpen: confirmLeaveOnlineOpen && !winnerName, onClose: () => setConfirmLeaveOnlineOpen(false) });
  const gemPaymentDialogRef = useDialogA11y({ isOpen: Boolean(pendingCost), onClose: () => setPendingCost(null) });
  const victoryDialogRef = useDialogA11y({ isOpen: Boolean(winnerName) });

  useEffect(() => {
    if (pendingAttackId) {
      if (selectedAttackerId !== pendingAttackId) setSelectedAttackerId(pendingAttackId);
      if (attackCommittedId !== pendingAttackId) setAttackCommittedId(pendingAttackId);
      return;
    }
    setAttackCommittedId(current => (current !== null && current !== selectedAttackerId ? null : current));
  }, [pendingAttackId, selectedAttackerId, attackCommittedId]);

  // The tapped helper only matters while the declared attacker stays selected;
  // any change to the attacker selection or its commitment clears it.
  useEffect(() => {
    setPendingHelperInstanceId(null);
  }, [selectedAttackerId, attackCommittedId]);

  // The tapped target opponent only matters while an attacker is selected; every
  // path that clears the attacker (combat resolved, phase change, sync) clears it too.
  useEffect(() => {
    if (!selectedAttackerId) setSelectedTargetPlayerId(null);
  }, [selectedAttackerId]);

  useEffect(() => {
    if (window.matchMedia('(min-width: 1024px)').matches) setShowEventLog(true);
  }, []);

  const me = gameState.players[meId];
  const opponent = gameState.players[opponentId];
  // Derived (not stored): the selection self-clears when the card leaves the hand.
  const selectedHandCard = (selectedHandCardId && me?.hand.find(card => card.instanceId === selectedHandCardId)) || null;
  const isMyTurn = gameState.playerOrder[gameState.currentTurnPlayerIndex] === meId;
  const liveInspectedCard = useMemo(() => {
    if (!inspectedCard) return null;
    const active = findActiveFieldSource(gameState, inspectedCard.instanceId);
    if (active) return active.instance;
    for (const player of Object.values(gameState.players)) {
      for (const avatar of player.avatarZone) {
        const attached = (avatar.attachedInstances ?? []).find(att => att.instanceId === inspectedCard.instanceId);
        if (attached) return attached;
      }
      const deckCard = player.deck.find(c => c.instanceId === inspectedCard.instanceId && c.isFaceUp);
      if (deckCard) return deckCard;
    }
    return (
      me?.hand.find(c => c.instanceId === inspectedCard.instanceId) ??
      me?.hell.find(c => c.instanceId === inspectedCard.instanceId) ??
      me?.darkDimension.find(c => c.instanceId === inspectedCard.instanceId) ??
      inspectedCard
    );
  }, [gameState, inspectedCard, me]);

  const inspectedHostAvatar = useMemo(() => {
    if (!liveInspectedCard) return null;
    for (const player of Object.values(gameState.players)) {
      const host = player.avatarZone.find(avatar =>
        (avatar.attachedInstances ?? []).some(att => att.instanceId === liveInspectedCard.instanceId)
      );
      if (host) return host;
    }
    return null;
  }, [gameState, liveInspectedCard]);

  const inspectedFieldSource = useMemo(() => {
    if (!liveInspectedCard) return undefined;
    const found = findActiveFieldSource(gameState, liveInspectedCard.instanceId);
    if (!found) return undefined;
    const isFieldCard =
      found.zone === 'avatarZone' ||
      found.zone === 'constructZone' ||
      found.zone === 'landMagicZone';
    if (!isFieldCard || (found.zone !== 'landMagicZone' && found.instance.controllerId !== meId)) return undefined;
    return found;
  }, [gameState, liveInspectedCard, meId]);

  const findCardZoneForActivation = (state: GameState, cardInstanceId: string): ActivatedAbilitySourceZone | null => {
    if (state.landMagicZone?.instanceId === cardInstanceId) return 'landMagicZone';
    const player = state.players[meId];
    if (!player) return null;
    if (player.avatarZone.some(c => c.instanceId === cardInstanceId)) return 'avatarZone';
    if (player.avatarZone.some(av => av.attachedInstances.some(att => att.instanceId === cardInstanceId))) return 'attached';
    if (player.constructZone.some(c => c.instanceId === cardInstanceId)) return 'constructZone';
    if (player.magicZone.some(c => c.instanceId === cardInstanceId)) return 'magicZone';
    if (player.hand.some(c => c.instanceId === cardInstanceId)) return 'hand';
    if (player.hell.some(c => c.instanceId === cardInstanceId)) return 'hell';
    if (player.darkDimension.some(c => c.instanceId === cardInstanceId)) return 'darkDimension';
    return null;
  };

  const inspectedEngineAbilities = useMemo<LegalActivatedAbility[]>(() => {
    if (!liveInspectedCard) return [];
    const zone = findCardZoneForActivation(gameState, liveInspectedCard.instanceId);
    if (!zone) return [];
    return deriveLegalActivatedAbilities(gameState, meId, liveInspectedCard, zone);
  }, [gameState, inspectedAiAst, liveInspectedCard, meId]);

  useEffect(() => {
    if (!liveInspectedCard || !inspectedFieldSource || activeRuleMode !== 'HYBRID' || !shouldAttemptAiResolution(liveInspectedCard.card)) {
      setInspectedAiAst(null);
      setInspectedAiCompiling(false);
      setInspectedAiMessage(null);
      return;
    }
    const targetInstanceId = liveInspectedCard.instanceId;
    const peek = peekRuntimeCompileStatus(liveInspectedCard.card);
    if (peek.ast) {
      setInspectedAiAst({ instanceId: targetInstanceId, ast: peek.ast });
      setInspectedAiCompiling(false);
      setInspectedAiMessage(null);
      return;
    }
    if (peek.status === 'NEEDS_MANUAL' || peek.status === 'COMPILED_UNVERIFIED') {
      setInspectedAiAst(null);
      setInspectedAiCompiling(false);
      setInspectedAiMessage('ความสามารถนี้ยังไม่รองรับการสั่งใช้ผ่าน AI — ใช้ปุ่มแก้ผลด้วยมือได้ตลอดเวลา');
      return;
    }
    if (!isMyTurn || gameState.currentPhase !== 'MAIN') {
      setInspectedAiAst(null);
      setInspectedAiCompiling(false);
      setInspectedAiMessage('แตะตรวจการ์ดอีกครั้งใน Main Phase ของคุณเพื่อวิเคราะห์ความสามารถสั่งใช้');
      return;
    }
    let cancelled = false;
    setInspectedAiAst(null);
    setInspectedAiCompiling(true);
    setInspectedAiMessage(null);
    void compileCardAstForRuntime(liveInspectedCard.card).then(result => {
      if (cancelled) return;
      setInspectedAiCompiling(false);
      if (result.ok) {
        setInspectedAiAst({ instanceId: targetInstanceId, ast: result.ast });
        setInspectedAiMessage(null);
      } else {
        setInspectedAiAst(null);
        setInspectedAiMessage((result as { reason?: string }).reason ?? 'ไม่สามารถคอมไพล์ความสามารถนี้ได้');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeRuleMode, aiRetryTick, gameState.currentPhase, inspectedFieldSource, isMyTurn, liveInspectedCard]);

  const inspectedActivatedClauses = useMemo<ActivatedClauseInspectorEntry[]>(() => {
    if (!liveInspectedCard || !inspectedFieldSource || !inspectedAiAst || inspectedAiAst.instanceId !== liveInspectedCard.instanceId) {
      return [];
    }
    return inspectCompiledActivatedClauses(gameState, liveInspectedCard, meId, inspectedAiAst.ast);
  }, [gameState, inspectedAiAst, inspectedFieldSource, liveInspectedCard, meId]);
  const isSubmittingEndPhaseDiscard = submittedDiscardRevision !== null && submittedDiscardRevision === gameState.pendingEndPhaseDiscardRevision;
  // Rule Book 3.2 Board Area 1: 4 Avatar slots, expanding to 6 while Tokens exist.
  // While a paid summon awaits placement these on-mat slots are the tappable chooser.
  const summonSlotCount = getSummonSlotCount(me);
  const pendingSummonLegalSlots = pendingSummonSlot
    ? deriveLegalSummonSlots(gameState, meId, pendingSummonSlot.handCard)
    : [];

  useEffect(() => {
    if (gameState.pendingEndPhaseDiscardPlayerId === meId && isMyTurn && !gameState.reactionWindow) {
      setPendingEndPhaseDiscards(current => current ?? []);
      if (submittedDiscardRevision !== null && submittedDiscardRevision !== gameState.pendingEndPhaseDiscardRevision) {
        setSubmittedDiscardRevision(null);
      }
    } else if (!gameState.pendingEndPhaseDiscardPlayerId) {
      setPendingEndPhaseDiscards(null);
      setSubmittedDiscardRevision(null);
    }
  }, [gameState.pendingEndPhaseDiscardPlayerId, gameState.pendingEndPhaseDiscardRevision, gameState.reactionWindow, isMyTurn, meId, submittedDiscardRevision]);

  useEffect(() => {
    if (!link || isHost || !isSubmittingEndPhaseDiscard) return;
    return startEndPhaseDiscardTimeoutGuard(() => {
      setSubmittedDiscardRevision(null);
      showNotification(END_PHASE_DISCARD_TIMEOUT_MESSAGE_TH);
    });
  }, [isHost, isSubmittingEndPhaseDiscard, link]);

  const activeChoiceRevision =
    gameState.pendingModalChoice?.authorizedViewerId === meId
      ? gameState.pendingModalChoice.expectedRevision
      : gameState.pendingDeckChoice?.authorizedViewerId === meId
        ? gameState.pendingDeckChoice.expectedRevision
        : gameState.pendingHellChoice?.authorizedViewerId === meId
          ? gameState.pendingHellChoice.expectedRevision
          : null;

  useEffect(() => {
    if (activeChoiceRevision === null) {
      setSubmittedChoiceRevision(null);
      return;
    }
    setSubmittedChoiceRevision(prev => (prev === activeChoiceRevision ? prev : null));
    setInspectedCard(null);
  }, [activeChoiceRevision]);

  const messageHandlersRef = useRef<{
    appendLogs: (state: GameState, descriptions: string[], type?: string, actorId?: string) => GameState;
    finishDeferredReactionAction: (state: GameState, action?: DeferredReactionAction) => void;
    finishDeckChoice: (resolved: DeckOperationResult, actorId: string) => void;
    finishModalChoice: (resolved: ModalChoiceResolution, actorId: string) => void;
    runEngineActivatedAbility: (
      baseState: GameState,
      actorId: string,
      sourceCard: CardInstance,
      abilityIndex: number,
      bindings: { costInstanceIds?: string[]; targetInstanceIds?: string[] }
    ) => { ok: boolean; state: GameState; handledPrompt: boolean; reason?: string };
    showNotification: (msg: string) => void;
    pushEmoteBubble: (senderName: string, text: string, isMine: boolean) => void;
    applyLocalRematchReset: (nextState: GameState) => void;
  } | null>(null);

  useEffect(() => {
    if (!link) return;
    const effectiveWinnerFor = (state: GameState, overrideWinner?: string | null): string | null =>
      overrideWinner !== undefined
        ? overrideWinner
        : (winnerNameRef.current ?? (state.winnerId ? (state.players[state.winnerId]?.name ?? state.winnerId) : null));

    const sendAuthoritativeResync = (targetPlayerId?: string) => {
      if (!isHost) return;
      const now = Date.now();
      if (!targetPlayerId && now - lastAuthoritativeResyncAtRef.current < 250) return;
      lastAuthoritativeResyncAtRef.current = now;
      const liveState = latestGameStateRef.current;
      link.send(
        {
          type: 'SYNC',
          state: liveState,
          winner: effectiveWinnerFor(liveState),
          stateVersion: hostStateVersionRef.current,
          forceResync: true
        },
        targetPlayerId ? { onlyPlayerId: targetPlayerId } : undefined
      );
    };

    const sendActionRejected = (targetPlayerId: string, actionId: string, reason: string) => {
      if (!isHost) return;
      const liveState = latestGameStateRef.current;
      link.send(
        {
          type: 'ACTION_REJECTED',
          actionId,
          reason,
          stateVersion: hostStateVersionRef.current,
          state: liveState,
          winner: effectiveWinnerFor(liveState)
        },
        { onlyPlayerId: targetPlayerId }
      );
    };

    const commitHostAuthoritativeBroadcast = (
      nextState: GameState,
      nextWinner: string | null,
      lastAppliedActionId?: string
    ) => {
      hostStateVersionRef.current += 1;
      latestGameStateRef.current = nextState;
      baselineStateRef.current = nextState;
      link.send({
        type: 'SYNC',
        state: nextState,
        winner: nextWinner,
        stateVersion: hostStateVersionRef.current,
        ...(lastAppliedActionId ? { lastAppliedActionId } : {})
      });
      setGameState(nextState);
      setWinnerName(nextWinner);
    };

    const commitHostStateForEffectBroadcast = (nextState: GameState, ackActionId?: string | null) => {
      latestGameStateRef.current = nextState;
      baselineStateRef.current = null;
      hostPendingAckActionIdRef.current = ackActionId ?? null;
      setGameState(nextState);
    };

    const offMessage = link.onMessage((msg, senderPlayerId) => {
      const currentState = latestGameStateRef.current;
      const currentWinner = winnerNameRef.current;
      const handlers = messageHandlersRef.current;

      if (msg.type === 'REQUEST_RESYNC') {
        if (!isHost || !senderPlayerId || msg.playerId !== senderPlayerId) return;
        sendAuthoritativeResync(senderPlayerId);
        return;
      }

      if (msg.type === 'PLAYER_ACTION') {
        if (!isHost || !senderPlayerId) return;
        const outcome = executeAuthoritativeGuestAction(currentState, msg.action, senderPlayerId);
        if ('reason' in outcome) {
          sendActionRejected(senderPlayerId, msg.action.actionId, outcome.reason);
          return;
        }
        if (outcome.duplicate) {
          link.send(
            {
              type: 'SYNC',
              state: currentState,
              winner: effectiveWinnerFor(currentState),
              stateVersion: hostStateVersionRef.current,
              lastAppliedActionId: msg.action.actionId
            },
            { onlyPlayerId: senderPlayerId }
          );
          return;
        }
        const resolvedWinner = outcome.winnerId
          ? (outcome.state.players[outcome.winnerId]?.name ?? outcome.winnerId)
          : effectiveWinnerFor(outcome.state);
        commitHostAuthoritativeBroadcast(outcome.state, resolvedWinner, msg.action.actionId);
        return;
      }

      if (msg.type === 'ACTION_REJECTED') {
        if (isHost) return;
        const decision = evaluateGuestActionRejected(guestSyncTrackerRef.current, msg);
        if (!decision.apply) return;
        guestSyncTrackerRef.current = decision.tracker;
        if (decision.tracker.pendingActionId === null) {
          clearGuestResyncTimeout();
        }
        if (msg.state && isGameStateValidForSync(msg.state)) {
          const restoredOwnLife = preserveOwnLifeCardIdentities(msg.state, currentState, meId);
          const nextState = recomputeContinuousAuras(restoredOwnLife);
          baselineStateRef.current = nextState;
          latestGameStateRef.current = nextState;
          setGameState(nextState);
          setWinnerName(
            msg.winner ??
            (nextState.winnerId ? (nextState.players[nextState.winnerId]?.name ?? nextState.winnerId) : null)
          );
          setSubmittedChoiceRevision(null);
          setSubmittedDiscardRevision(null);
          setPendingSummonSlot(null);
          setPendingActivateAbility(null);
          setPendingAbility(null);
          setPendingCost(null);
        }
        handlers?.showNotification(msg.reason);
        return;
      }

      if (msg.type === 'END_PHASE_DISCARD') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isEndPhaseDiscardCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const discarded = discardToHandLimit(
          currentState,
          senderPlayerId,
          msg.command.selectedInstanceIds,
          msg.command.expectedRevision,
          msg.command.commandId
        );
        if (!discarded.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        commitHostStateForEffectBroadcast(finishEndPhaseTurn(discarded.state));
        return;
      }
      if (msg.type === 'EXIT_PREVENTION_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isExitPreventionCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const result = msg.command.kind === 'USE_EXIT_PREVENTION'
          ? useExitPrevention(currentState, senderPlayerId, msg.command.sourceCardId!)
          : declineExitPrevention(currentState, senderPlayerId, msg.command.expectedRevision);
        if (!result.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        commitHostStateForEffectBroadcast({
          ...result.state,
          processedCommandIds: [...(currentState.processedCommandIds ?? []), msg.command.commandId].slice(-128)
        });
        return;
      }
      if (msg.type === 'DESTRUCTION_REPLACEMENT_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isDestructionReplacementCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const result = resolveDestructionReplacement(
          currentState,
          senderPlayerId,
          msg.command.kind === 'USE_DESTRUCTION_REPLACEMENT'
            ? {
                choice: 'SUBSTITUTE',
                substituteInstanceId: msg.command.substituteInstanceId!,
                ...(msg.command.wakeTarget !== undefined ? { wakeTarget: msg.command.wakeTarget } : {})
              }
            : { choice: 'DECLINE' },
          msg.command.expectedRevision
        );
        if (!result.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        commitHostStateForEffectBroadcast({
          ...result.state,
          processedCommandIds: [...(currentState.processedCommandIds ?? []), msg.command.commandId].slice(-128)
        });
        return;
      }
      if (msg.type === 'SET_HOLD_PRIORITY') {
        if (!isHost || !senderPlayerId || msg.playerId !== senderPlayerId || msg.playerId === meId) return;
        baselineStateRef.current = null;
        setGameState(prev => {
          const current = prev.holdPriorityPlayerIds ?? [];
          const updated = msg.enabled
            ? (current.includes(senderPlayerId) ? current : [...current, senderPlayerId])
            : current.filter(id => id !== senderPlayerId);
          const next: GameState = {
            ...prev,
            holdPriorityPlayerIds: updated.length > 0 ? updated : undefined
          };
          latestGameStateRef.current = next;
          return next;
        });
        return;
      }
      if (msg.type === 'REACTION_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId || msg.command.playerId === meId) return;
        const currentWindow = currentState.reactionWindow;
        if (!isReactionCommandCurrent(currentState, msg.command, senderPlayerId) || !currentWindow) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }

        if (msg.command.kind === 'PASS') {
          const result = passReactionPriority(currentState, msg.command.playerId);
          if (!result.ok) {
            sendAuthoritativeResync(senderPlayerId);
            return;
          }
          const loggedState = result.logs?.length && handlers
            ? handlers.appendLogs(result.state, result.logs, 'REACTION', msg.command.playerId)
            : result.state;
          if (result.pendingAction && handlers) {
            latestGameStateRef.current = loggedState;
            handlers.finishDeferredReactionAction(loggedState, result.pendingAction);
          } else {
            commitHostStateForEffectBroadcast(loggedState);
          }
          return;
        }

        if (msg.command.kind === 'PAY_COMBAT_KEYWORD') {
          const helperId = msg.command.cardInstanceId;
          const keyword = msg.command.combatKeyword;
          const attackerId = currentState.battleContext?.attackerInstanceId ?? currentWindow.trigger.sourceInstanceId ?? currentWindow.trigger.targetInstanceId;
          if (!helperId || !keyword || !attackerId || currentWindow.trigger.type !== 'ATTACK_DECLARED' || currentWindow.trigger.actorId !== senderPlayerId) {
            sendAuthoritativeResync(senderPlayerId);
            return;
          }
          const paid = payCombatKeyword(currentState, attackerId, helperId, keyword);
          if (!paid) {
            sendAuthoritativeResync(senderPlayerId);
            return;
          }
          const helperCard = currentState.players[senderPlayerId]?.avatarZone.find(c => c.instanceId === helperId);
          const bonus = paid.players[senderPlayerId]?.avatarZone.find(c => c.instanceId === attackerId)?.layerModifiers.at(-1)?.powerMod ?? 0;
          const withRevision: GameState = paid.reactionWindow
            ? { ...paid, reactionWindow: { ...paid.reactionWindow, revision: (paid.reactionWindow.revision ?? 0) + 1 } }
            : paid;
          commitHostStateForEffectBroadcast(
            handlers
              ? handlers.appendLogs(
                  withRevision,
                  [`"${helperCard?.card.name ?? 'Avatar'}" ใช้ ${keyword} และเพิ่ม POWER ${bonus >= 0 ? '+' : ''}${bonus}`],
                  'ABILITY',
                  senderPlayerId
                )
              : withRevision
          );
          return;
        }

        if (msg.command.kind === 'ACTIVATE_ABILITY') {
          const cardInstanceId = msg.command.cardInstanceId;
          const senderPlayer = currentState.players[senderPlayerId];
          const sourceCard = cardInstanceId && senderPlayer
            ? [
                ...senderPlayer.hand,
                ...senderPlayer.avatarZone,
                ...senderPlayer.avatarZone.flatMap(av => av.attachedInstances),
                ...senderPlayer.magicZone,
                ...senderPlayer.constructZone,
                ...senderPlayer.hell,
                ...senderPlayer.darkDimension
              ].find(c => c.instanceId === cardInstanceId)
            : undefined;
          if (!sourceCard || !handlers) {
            sendAuthoritativeResync(senderPlayerId);
            return;
          }
          const outcome = handlers.runEngineActivatedAbility(
            currentState,
            senderPlayerId,
            sourceCard,
            msg.command.abilityIndex ?? 0,
            {
              ...(msg.command.costInstanceIds?.length ? { costInstanceIds: msg.command.costInstanceIds } : {}),
              ...(msg.command.targetInstanceIds?.length ? { targetInstanceIds: msg.command.targetInstanceIds } : {})
            }
          );
          if (!outcome.ok) {
            sendAuthoritativeResync(senderPlayerId);
            return;
          }
          const processed = msg.command.commandId
            ? [...(outcome.state.processedCommandIds ?? []), msg.command.commandId].slice(-128)
            : outcome.state.processedCommandIds;
          commitHostStateForEffectBroadcast({ ...outcome.state, ...(processed ? { processedCommandIds: processed } : {}) });
          return;
        }

        const cardInstanceId = msg.command.cardInstanceId;
        if (!cardInstanceId) return;
        const queued = queueReactionCard(
          currentState,
          msg.command.playerId,
          cardInstanceId,
          msg.command.targetInstanceId,
          (msg.command.costAttachmentId || msg.command.costAvatarId)
            ? {
                ...(msg.command.costAttachmentId ? { costAttachmentId: msg.command.costAttachmentId } : {}),
                ...(msg.command.costAvatarId ? { costAvatarId: msg.command.costAvatarId } : {})
              }
            : undefined
        );
        if (!queued.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const reactionCard = currentState.players[msg.command.playerId]?.hand.find(card => card.instanceId === cardInstanceId);
        const loggedState = reactionCard && handlers
          ? handlers.appendLogs(queued.state, [`${reactionCard.card.name} ถูกวางบน Chain (${currentWindow.trigger.type})`], 'REACTION', msg.command.playerId)
          : queued.state;
        commitHostStateForEffectBroadcast(loggedState);
        return;
      }

      if (msg.type === 'DECK_CHOICE_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isDeckChoiceCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const resolved = resolveDeckChoice(currentState, senderPlayerId, msg.command.selectedInstanceIds, msg.command.expectedRevision, {
          commandId: msg.command.commandId,
          ...(msg.command.topOrderIds ? { topOrderIds: msg.command.topOrderIds } : {}),
          ...(msg.command.bottomOrderIds ? { bottomOrderIds: msg.command.bottomOrderIds } : {})
        });
        if (!resolved.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        handlers?.finishDeckChoice(resolved, senderPlayerId);
        return;
      }
      if (msg.type === 'HELL_CHOICE_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isHellChoiceCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const resolved = resolveHellChoice(currentState, senderPlayerId, msg.command.selectedInstanceIds, msg.command.expectedRevision, msg.command.commandId);
        if (!resolved.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        handlers?.finishDeckChoice(resolved, senderPlayerId);
        return;
      }
      if (msg.type === 'MODAL_CHOICE_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isModalChoiceCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const resolved = resolveModalChoice(currentState, senderPlayerId, msg.command.selectedOptionIndex, msg.command.expectedRevision, msg.command.commandId);
        if (!resolved.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        handlers?.finishModalChoice(resolved, senderPlayerId);
        return;
      }
      if (msg.type === 'TOP_DECK_GUESS_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isTopDeckGuessCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const resolved = resolveTopDeckGuess(currentState, senderPlayerId, msg.command.declaredGuess, msg.command.expectedRevision, msg.command.commandId);
        if (!resolved.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const topLog = resolved.logs[0];
        if (topLog) handlers?.showNotification(topLog);
        commitHostStateForEffectBroadcast(openAvatarSummonedWindowForNewAvatars(currentState, resolved.state));
        setSubmittedChoiceRevision(null);
        return;
      }
      if (msg.type === 'MANUAL_OVERRIDE_COMMAND') {
        if (!isHost || !senderPlayerId || msg.command.playerId !== senderPlayerId) return;
        if (!isManualOverrideCommandCurrent(currentState, msg.command, senderPlayerId)) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        const result = msg.command.kind === 'SUBMIT_MANUAL_OVERRIDE'
          ? (msg.command.actions?.length
            ? beginManualOverrideQueue(currentState, senderPlayerId, msg.command.actions, msg.command.context, msg.command.commandId)
            : beginManualOverride(currentState, senderPlayerId, msg.command.action!, msg.command.context, msg.command.commandId))
          : msg.command.kind === 'APPROVE_MANUAL_OVERRIDE'
            ? approveManualOverride(currentState, senderPlayerId, msg.command.commandId)
            : rejectManualOverride(currentState, senderPlayerId, msg.command.commandId);
        if (!result.ok) {
          sendAuthoritativeResync(senderPlayerId);
          return;
        }
        commitHostStateForEffectBroadcast(result.state);
        return;
      }
      if (msg.type === 'EMOTE') {
        const authenticatedId = isHost && senderPlayerId ? senderPlayerId : msg.senderId;
        const authenticatedName = currentState.players[authenticatedId]?.name ?? msg.senderName;
        if (authenticatedId !== meId) {
          handlers?.pushEmoteBubble(authenticatedName, msg.text, false);
          playGameSfx('emote');
        }
        if (isHost && senderPlayerId) {
          link.send({
            type: 'EMOTE',
            senderId: authenticatedId,
            senderName: authenticatedName,
            emoteId: msg.emoteId,
            text: msg.text,
            sentAt: msg.sentAt,
          });
        }
        return;
      }
      if (msg.type === 'REMATCH_REQUEST') {
        const requesterId = isHost && senderPlayerId ? senderPlayerId : msg.playerId;
        setRematchVotes(prev => (prev.includes(requesterId) ? prev : [...prev, requesterId]));
        if (isHost && senderPlayerId) {
          link.send({
            type: 'REMATCH_REQUEST',
            playerId: requesterId,
            playerName: currentState.players[requesterId]?.name ?? msg.playerName,
          });
        }
        return;
      }
      if (msg.type === 'REMATCH_START') {
        if (isHost) return;
        clearGuestResyncTimeout();
        guestSyncTrackerRef.current = {
          ...guestSyncTrackerRef.current,
          pendingActionId: null,
          pendingActionSentAt: null
        };
        const ownSavedLife = initialGameStateRef.current.players[meId]?.lifeDeck.map(c => c.card) ?? [];
        const shuffledOwnLife = shuffled(ownSavedLife);
        const restoredState: GameState = {
          ...msg.state,
          players: {
            ...msg.state.players,
            ...(msg.state.players[meId]
              ? {
                  [meId]: {
                    ...msg.state.players[meId],
                    lifeDeck: msg.state.players[meId].lifeDeck.map((slot, idx) => ({
                      ...slot,
                      card: shuffledOwnLife[idx] ?? slot.card,
                    })),
                  },
                }
              : {}),
          },
        };
        latestGameStateRef.current = restoredState;
        handlers?.applyLocalRematchReset(restoredState);
        return;
      }
      if (msg.type !== 'SYNC') return;
      if (isHost && currentState.reactionWindow) {
        if (senderPlayerId && msg.actionId) {
          sendActionRejected(senderPlayerId, msg.actionId, 'มี Reaction Window เปิดค้างอยู่ — กรุณาตัดสินใจใน Reaction Window ก่อน');
        } else {
          sendAuthoritativeResync(senderPlayerId);
        }
        return;
      }
      if (!isGameStateValidForSync(msg.state) || (isHost && (!senderPlayerId || !isLegalGameStateSync(currentState, msg.state, senderPlayerId)))) {
        if (isHost) {
          const reason = senderPlayerId
            ? (diagnoseGameStateSyncRejection(currentState, msg.state, senderPlayerId) ?? 'การกระทำนี้ไม่สอดคล้องกับสถานะล่าสุดของโฮสต์')
            : 'ไม่สามารถยืนยันตัวตนผู้ส่งคำสั่งได้';
          if (senderPlayerId && msg.actionId) {
            sendActionRejected(senderPlayerId, msg.actionId, reason);
          } else {
            sendAuthoritativeResync(senderPlayerId);
          }
        }
        return;
      }

      if (!isHost) {
        const guestSyncEval = evaluateIncomingGuestSync(guestSyncTrackerRef.current, msg, Date.now());
        if (!guestSyncEval.apply) {
          return;
        }
        guestSyncTrackerRef.current = guestSyncEval.tracker;
        if (guestSyncEval.clearedPending) {
          clearGuestResyncTimeout();
        }
      }

      if (!isHost &&
        !msg.forceResync &&
        msg.stateVersion === undefined &&
        msg.state.id === currentState.id &&
        (msg.state.mulliganCompletedPlayerIds?.length ?? 0) < (currentState.mulliganCompletedPlayerIds?.length ?? 0)) {
        // Ignore stale host echo from before this client completed its opening Mulligan.
        return;
      }
      const incomingRev = msg.state.stateRevision ?? 0;
      const localRev = currentState.stateRevision ?? 0;
      const incomingHasPending = !!(
        msg.state.reactionWindow ||
        msg.state.pendingDeckChoice ||
        msg.state.pendingHellChoice ||
        msg.state.pendingModalChoice ||
        msg.state.pendingTopDeckGuess ||
        msg.state.pendingEndPhaseDiscardPlayerId ||
        msg.state.pendingExitPrevention ||
        msg.state.pendingManualOverride
      );
      const localHasOwnChoice = !!(
        currentState.pendingDeckChoice?.authorizedViewerId === meId ||
        currentState.pendingHellChoice?.authorizedViewerId === meId ||
        currentState.pendingModalChoice?.authorizedViewerId === meId ||
        currentState.pendingTopDeckGuess?.casterPlayerId === meId
      );
      const isStrictlyOlderSameTurn =
        incomingRev < localRev ||
        (incomingRev === localRev && (
          (msg.state.gameEvents?.length ?? 0) < (currentState.gameEvents?.length ?? 0) ||
          msg.state.eventLog.length < currentState.eventLog.length ||
          localHasOwnChoice
        ));
      if (!isHost && !msg.forceResync && msg.stateVersion === undefined && !incomingHasPending && !currentState.reactionWindow &&
        msg.state.turnNumber === currentState.turnNumber &&
        msg.state.currentTurnPlayerIndex === currentState.currentTurnPlayerIndex &&
        msg.state.playerOrder[msg.state.currentTurnPlayerIndex] === meId &&
        isStrictlyOlderSameTurn) {
        // Ignore legacy unversioned stale host echo when the guest has already progressed locally.
        return;
      }
      const authoritativeView = isHost && senderPlayerId
        ? restoreHiddenZonesFromCanonical(msg.state, currentState, senderPlayerId)
        : msg.state;
      if (isHost && authoritativeView.reactionWindow) {
        const incomingWindow = authoritativeView.reactionWindow;
        const activePlayerBeforeSync = currentState.playerOrder[currentState.currentTurnPlayerIndex];
        const isTriggerWindow =
          incomingWindow.id.startsWith(`${authoritativeView.id}:${authoritativeView.reactionSequence}:trigger:`) &&
          (incomingWindow.chain?.length ?? 0) > 0 &&
          incomingWindow.chain.every(entry => entry.entryType === 'TRIGGER_ABILITY');
        const isStandardWindow =
          (incomingWindow.chain?.length ?? 0) === 0 &&
          incomingWindow.revision === 0 &&
          incomingWindow.id === `${authoritativeView.id}:${authoritativeView.reactionSequence}:${incomingWindow.trigger.type}`;
        if (
          !senderPlayerId ||
          (isTriggerWindow && incomingWindow.passedPlayerIds.length !== 0) ||
          !!incomingWindow.pendingReaction ||
          (!isStandardWindow && !isTriggerWindow) ||
          incomingWindow.revision < 0 ||
          !isReactionWindowStructurallyValid(authoritativeView) ||
          (!isTriggerWindow && incomingWindow.trigger.actorId !== activePlayerBeforeSync) ||
          senderPlayerId !== activePlayerBeforeSync ||
          incomingWindow.turnOwnerId !== activePlayerBeforeSync ||
          JSON.stringify(incomingWindow.priorityOrder) !== JSON.stringify([
            ...currentState.playerOrder.slice(currentState.currentTurnPlayerIndex + 1),
            ...currentState.playerOrder.slice(0, currentState.currentTurnPlayerIndex),
            activePlayerBeforeSync
          ]) ||
          authoritativeView.id !== currentState.id ||
          authoritativeView.reactionSequence !== (currentState.reactionSequence ?? 0) + 1 ||
          authoritativeView.currentTurnPlayerIndex !== currentState.currentTurnPlayerIndex ||
          (!isTriggerWindow && authoritativeView.currentPhase !== currentState.currentPhase) ||
          authoritativeView.turnNumber !== currentState.turnNumber ||
          JSON.stringify(authoritativeView.playerOrder) !== JSON.stringify(currentState.playerOrder)
        ) {
          if (senderPlayerId && msg.actionId) {
            sendActionRejected(senderPlayerId, msg.actionId, 'ลำดับ Reaction Window ไม่ตรงกับสถานะโฮสต์ — ซิงค์กระดานล่าสุดให้แล้ว');
          } else {
            sendAuthoritativeResync(senderPlayerId);
          }
          return;
        }
        // Authoritative Host Smart Auto-Pass on Guest-opened Reaction Windows:
        // Host holds canonical hands & holdPriorityPlayerIds for every player, so Host
        // re-evaluates priorityOrder from index 0 and resolves/broadcasts atomically.
        const reevaluated = reevaluateReactionWindowOnHost(authoritativeView);
        if (reevaluated.closed || reevaluated.changed) {
          const loggedAuto = reevaluated.logs?.length && handlers
            ? handlers.appendLogs(reevaluated.state, reevaluated.logs, 'REACTION', meId)
            : reevaluated.state;
          hostPendingAckActionIdRef.current = msg.actionId ?? null;
          baselineStateRef.current = null;
          latestGameStateRef.current = loggedAuto;
          if (reevaluated.closed && reevaluated.pendingAction && handlers) {
            handlers.finishDeferredReactionAction(loggedAuto, reevaluated.pendingAction);
          } else if (reevaluated.closed) {
            // Compare against authoritativeView (not pre-summon currentState) so closing
            // an AVATAR_SUMMONED window never re-opens a duplicate window for the same Avatar.
            commitHostStateForEffectBroadcast(
              openAvatarSummonedWindowForNewAvatars(authoritativeView, loggedAuto),
              msg.actionId ?? null
            );
          } else {
            commitHostStateForEffectBroadcast(loggedAuto, msg.actionId ?? null);
          }
          return;
        }
      }
      const restoredOwnLife = preserveOwnLifeCardIdentities(authoritativeView, currentState, meId);
      const nextState = msg.forceResync ? recomputeContinuousAuras(restoredOwnLife) : restoredOwnLife;
      const nextWinner = msg.winner ??
        (nextState.winnerId ? (nextState.players[nextState.winnerId]?.name ?? nextState.winnerId) : currentWinner);
      const guestNeedsCanonicalChoiceData = !!(
        (nextState.pendingDeckChoice && nextState.pendingDeckChoice.deckOwnerId !== senderPlayerId) ||
        (nextState.pendingHellChoice && nextState.pendingHellChoice.playerId !== senderPlayerId) ||
        (nextState.pendingHandReveal &&
          nextState.pendingHandReveal.viewerId === senderPlayerId &&
          nextState.pendingHandReveal.targetPlayerId !== senderPlayerId)
      );
      if (!isHost) {
        // Store the exact post-restoration state object so the SYNC effect never echoes Host SYNCs back.
        baselineStateRef.current = nextState;
        latestGameStateRef.current = nextState;
      } else if (!guestNeedsCanonicalChoiceData) {
        // Authoritatively confirm accepted Guest SYNC to all connected guests (including sender)
        // with monotonic stateVersion + lastAppliedActionId so Guest never drifts or rolls back.
        hostStateVersionRef.current += 1;
        baselineStateRef.current = nextState;
        latestGameStateRef.current = nextState;
        link.send({
          type: 'SYNC',
          state: nextState,
          winner: nextWinner,
          stateVersion: hostStateVersionRef.current,
          ...(msg.actionId ? { lastAppliedActionId: msg.actionId } : {})
        });
      } else {
        hostPendingAckActionIdRef.current = msg.actionId ?? null;
        baselineStateRef.current = null;
        latestGameStateRef.current = nextState;
      }
      if (msg.forceResync) {
        // Prevent duplicate VFX/SFX/phase banners from replaying on reconnect snapshot restore.
        prevEventLogCountRef.current = nextState.eventLog.length;
        prevGameEventSeqRef.current = nextState.gameEvents?.at(-1)?.sequence ?? -1;
        prevTurnKeyRef.current = `${nextState.turnNumber}-${nextState.currentTurnPlayerIndex}`;
        prevPhaseKeyRef.current = buildPhaseTransitionKey(nextState);
        prevReactionWindowIdRef.current = nextState.reactionWindow?.id ?? null;
        prevAvatarPowerRef.current = collectAvatarPowerMap(nextState);
        prevBoardCardIdsRef.current = collectFieldCardIds(nextState);
        prevBattleKeyRef.current = nextState.battleContext
          ? `${nextState.battleContext.attackerInstanceId}:${nextState.battleContext.targetType}:${nextState.battleContext.targetInstanceId ?? nextState.battleContext.targetPlayerId ?? ''}`
          : null;
        setSubmittedChoiceRevision(null);
        setSubmittedDiscardRevision(null);
        setPendingSummonSlot(null);
        setPendingActivateAbility(null);
        setOpponentLeft(false);
      }
      setGameState(nextState);
      setWinnerName(nextWinner);
      const incomingTurnPlayerId = nextState.playerOrder[nextState.currentTurnPlayerIndex];
      const incomingPendingAttackerId =
        !nextState.reactionWindow &&
        incomingTurnPlayerId === meId &&
        nextState.battleContext?.targetType === 'PENDING'
          ? nextState.battleContext.attackerInstanceId
          : null;
      setSelectedAttackerId(incomingPendingAttackerId);
      setAttackCommittedId(incomingPendingAttackerId);
      if (!incomingPendingAttackerId) setPendingHelperInstanceId(null);
      const stateShiftedContext =
        !!msg.forceResync ||
        incomingTurnPlayerId !== meId ||
        nextState.turnNumber !== currentState.turnNumber ||
        nextState.currentPhase !== currentState.currentPhase ||
        !!nextState.reactionWindow ||
        !!nextState.pendingDeckChoice ||
        !!nextState.pendingHellChoice ||
        !!nextState.pendingModalChoice ||
        !!nextState.pendingTopDeckGuess;
      if (stateShiftedContext) {
        setPendingAbility(null);
        setPendingCost(null);
        setManualResolution(null);
        setManualControlsOpen(false);
      }
    });
    const offClose = link.onClose(() => setOpponentLeft(true));
    const offPeerLeft = link.onPeerLeft?.(playerId => {
      leftPlayerIdsRef.current.add(playerId);
      setDisconnectedPlayerIds(current => (current.includes(playerId) ? current : [...current, playerId]));
      setLeftTick(tick => tick + 1);
    });
    return () => {
      offMessage();
      offClose();
      offPeerLeft?.();
    };
  }, [isHost, link, meId]);

  // Propagate authoritative GameState.winnerId (e.g. Super Air รหัสดำ alternative win) to the Victory Modal.
  useEffect(() => {
    if (!gameState.winnerId || winnerName) return;
    setWinnerName(gameState.players[gameState.winnerId]?.name ?? gameState.winnerId);
  }, [gameState.winnerId, gameState.players, winnerName]);

  // Host only: a guest who dropped out of an Ad-Mua match is eliminated, even if a stale sync re-adds them.
  useEffect(() => {
    if (gameState.mode !== 'AD_MUA' || leftPlayerIdsRef.current.size === 0) return;
    let next = gameState;
    leftPlayerIdsRef.current.forEach(id => {
      if (next.playerOrder.includes(id)) next = eliminatePlayer(next, id, 'หลุดการเชื่อมต่อและถูกกำจัดออกจากเกม').state;
    });
    if (next === gameState) return;
    setGameState(next);
    if (next.playerOrder.length === 1 && !winnerName) {
      setWinnerName(next.players[next.playerOrder[0]].name);
    }
  }, [gameState, leftTick, winnerName]);

  // Authoritative deck-out safeguard (local matches + online host): whenever any
  // surviving player's Main Deck transitions to 0 cards from any effect (Mill,
  // Draw Magic, Juti, End Phase draw, Deck Choice), eliminate them (Ad-Mua) or
  // crown the opponent (Duel) immediately.
  const prevDeckCountsRef = useRef<Record<string, number>>(
    Object.fromEntries(
      Object.entries(initialState.players).map(([pid, p]) => [
        pid,
        p.deck.filter(card => card.card.type !== 'Life').length
      ])
    )
  );
  useEffect(() => {
    const currentCounts = Object.fromEntries(
      Object.entries(gameState.players).map(([pid, p]) => [
        pid,
        p.deck.filter(card => card.card.type !== 'Life').length
      ])
    );
    const prevCounts = prevDeckCountsRef.current;
    prevDeckCountsRef.current = currentCounts;
    if (winnerName || gameState.winnerId || gameState.pendingMulliganPlayerId) return;
    if (isOnline && !isHost) return;
    const newlyEmptied = gameState.playerOrder.some(
      pid => (prevCounts[pid] ?? 0) > 0 && currentCounts[pid] === 0
    );
    if (!newlyEmptied) return;
    const resolved = eliminateDeckedOutPlayers(gameState, 'การ์ดในเด็คหมดและถูกกำจัดออกจากเกม');
    if (resolved.state !== gameState) setGameState(resolved.state);
    if (resolved.winnerId) {
      setWinnerName(resolved.state.players[resolved.winnerId]?.name ?? resolved.winnerId);
    }
  }, [gameState, isHost, isOnline, winnerName]);

  // Follow whoever is taking their turn so their moves are visible without manual switching.
  useEffect(() => {
    if (activePlayerId && activePlayerId !== meId) setFocusedOpponentId(activePlayerId);
  }, [activePlayerId, meId]);

  // Manual resolution tracking is scoped to the active player's own turn.
  useEffect(() => {
    if (!isMyTurn) {
      setManualResolution(null);
      setManualControlsOpen(false);
    }
  }, [isMyTurn]);

  // Subscribe to PeerJS connection / reconnection lifecycle status (45s grace window).
  useEffect(() => {
    if (!link?.onConnectionStatus) {
      setConnectionStatus({ state: 'CONNECTED' });
      return;
    }
    return link.onConnectionStatus(setConnectionStatus);
  }, [link]);

  // Keep the Host transport's authoritative snapshot fresh so returning guests immediately receive latest state.
  useEffect(() => {
    if (!link || !isHost) return;
    const effectiveWinner = winnerName ?? (gameState.winnerId ? (gameState.players[gameState.winnerId]?.name ?? gameState.winnerId) : null);
    link.updateAuthoritativeState?.(gameState, effectiveWinner);
  }, [gameState, winnerName, link, isHost]);

  useEffect(() => {
    if (!link) return;
    if (gameState === initialGameStateRef.current || gameState === baselineStateRef.current) return;
    const effectiveWinner = winnerName ?? (gameState.winnerId ? (gameState.players[gameState.winnerId]?.name ?? gameState.winnerId) : null);
    if (isHost) {
      hostStateVersionRef.current += 1;
      const lastAppliedActionId = hostPendingAckActionIdRef.current;
      hostPendingAckActionIdRef.current = null;
      baselineStateRef.current = gameState;
      link.send({
        type: 'SYNC',
        state: gameState,
        winner: effectiveWinner,
        stateVersion: hostStateVersionRef.current,
        ...(lastAppliedActionId ? { lastAppliedActionId } : {})
      });
    } else {
      const actionId = globalThis.crypto.randomUUID();
      armGuestPendingAction(actionId);
      baselineStateRef.current = gameState;
      link.send({
        type: 'SYNC',
        state: gameState,
        winner: effectiveWinner,
        actionId
      });
    }
  }, [gameState, winnerName, link, isHost]);

  // Continuous Online Session & Host Authoritative State Backup for accidental page reload recovery.
  useEffect(() => {
    if (!isOnline || !roomCode || !reconnectToken) return;
    if (winnerName || gameState.winnerId || opponentLeft) {
      clearAllOnlineMatchPersistence();
      return;
    }
    const persistNow = () => {
      if (intentionalLeaveRef.current) return;
      const now = Date.now();
      const myName = gameState.players[meId]?.name ?? (isHost ? 'โฮสต์' : 'ผู้เล่น');
      saveOnlineMatchSession({
        roomId: roomCode,
        matchId: gameState.id,
        role: isHost ? 'host' : 'guest',
        playerId: meId,
        playerName: myName,
        reconnectToken,
        mode: gameState.mode,
        ruleMode: gameState.ruleMode,
        savedAt: now,
        ...(!isHost
          ? {
              ownLifeCards: extractOwnLifeCardMap(gameState, meId),
              lastKnownState: gameState,
            }
          : {}),
      });
      if (isHost && playerRegistry) {
        saveHostMatchBackup({
          roomId: roomCode,
          matchId: gameState.id,
          mode: gameState.mode,
          ruleMode: gameState.ruleMode,
          state: gameState,
          winnerName: null,
          playerRegistry,
          savedAt: now,
        });
      }
    };
    persistNow();
    const keepAlive = window.setInterval(persistNow, 15000);
    return () => window.clearInterval(keepAlive);
  }, [isOnline, isHost, roomCode, reconnectToken, playerRegistry, gameState, winnerName, opponentLeft, meId]);

  // Lightweight beforeunload confirmation guard to reduce accidental tab reloads during an active online match.
  useEffect(() => {
    if (!isOnline || winnerName || gameState.winnerId || opponentLeft) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (intentionalLeaveRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isOnline, winnerName, gameState.winnerId, opponentLeft]);

  // Local matches autosave so a page reload can resume the unfinished match (see HomeShell).
  useEffect(() => {
    if (isOnline) return;
    if (winnerName) {
      clearLocalMatch();
      return;
    }
    saveLocalMatch(gameState, null);
  }, [gameState, winnerName, isOnline]);

  // Local AI opponents (Phase A refactor): every decision comes from the pure
  // engine driver in src/engine/ai/aiDriver.ts — turn steps, pending Deck/Hell/
  // discard choices, manual-override approval and reaction windows included.
  // Multi-AI scheduler (Ad-Mua): whichever AI seat owns the next decision (its
  // turn, an opening Mulligan, a pending choice, or reaction priority) acts
  // next; the resulting state change re-triggers this effect.
  useEffect(() => {
    if (isOnline || isPaused || winnerName) return;
    const actingAiId = aiControlledIds.find(id => shouldAiAct(gameState, id));
    if (!actingAiId) return;
    const delay = AI_STEP_MIN_MS + Math.floor(Math.random() * AI_STEP_JITTER_MS);
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        // Strategic decisions consult the Gemini brain via /api/ai/decide;
        // trivial decisions stay on the local heuristic fast path.
        const outcome = await runAiTurnStepWithBrain(gameState, actingAiId);
        if (cancelled) return;
        if (outcome.kind === 'WAITING') return;
        if (outcome.winnerId) setWinnerName(outcome.state.players[outcome.winnerId]?.name ?? outcome.winnerId);
        if (outcome.pendingAction && outcome.pendingAction.actorId !== actingAiId) {
          // The window closed with a deferred action owned by the human player.
          finishDeferredReactionAction(outcome.state, outcome.pendingAction);
          return;
        }
        setGameState(outcome.state);
        if (outcome.kind === 'DONE') {
          showNotification(outcome.logs[outcome.logs.length - 1] ?? 'จบเทิร์นของคู่แข่ง');
        } else if (
          outcome.state.pendingHandReveal?.viewerId === meId &&
          outcome.state.pendingHandReveal.id !== gameState.pendingHandReveal?.id
        ) {
          showNotification(outcome.logs[outcome.logs.length - 1] ?? 'คู่แข่งแสดงการ์ดตามผลความสามารถ');
        }
      })();
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [gameState, isOnline, isPaused, winnerName, aiControlledIds]);

  // Authoritative Smart Auto-Pass (Local / Host): if a Reaction Window is open
  // (e.g. after queueing a React card, trigger dispatch, or combat keyword use) and
  // the current priority player has 0 legal non-pass actions and Hold Priority OFF,
  // auto-pass immediately without forcing manual clicks.
  useEffect(() => {
    if ((isOnline && !isHost) || isPaused || winnerName) return;
    const rw = gameState.reactionWindow;
    if (!rw || rw.pendingReaction) return;
    const priorityId = rw.priorityPlayerId;
    if (isHoldPriorityEnabled(gameState, priorityId) || hasLegalReactionAction(gameState, priorityId, rw)) {
      return;
    }
    const auto = advanceSmartAutoPass(gameState);
    if (!auto.autoPassed) return;
    const loggedState = auto.logs?.length
      ? appendLogs(auto.state, auto.logs, 'REACTION', priorityId)
      : auto.state;
    if (auto.pendingAction) {
      if (!isOnline && aiControlledIds.includes(auto.pendingAction.actorId)) {
        const applied = applyAiDeferredAction(loggedState, auto.pendingAction, auto.pendingAction.actorId);
        if (applied.winnerId) {
          setWinnerName(applied.state.players[applied.winnerId]?.name ?? applied.winnerId);
        }
        setGameState(applied.state);
      } else {
        finishDeferredReactionAction(loggedState, auto.pendingAction);
      }
      return;
    }
    setGameState(openAvatarSummonedWindowForNewAvatars(gameState, loggedState));
  }, [gameState, isOnline, isHost, isPaused, winnerName, aiControlledIds]);

  const scheduleJuiceTimer = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      juiceTimersRef.current.delete(timer);
      fn();
    }, ms);
    juiceTimersRef.current.add(timer);
    return timer;
  };

  const triggerAttackLunge = (
    attackerInstanceId: string,
    attackerOwnerId?: string,
    eventId?: string,
    forceRetrigger = false
  ) => {
    if (!attackerInstanceId) return;
    if (eventId) {
      if (seenLungeEventIdsRef.current.has(eventId)) return;
      seenLungeEventIdsRef.current.add(eventId);
      if (seenLungeEventIdsRef.current.size > 128) {
        const oldest = seenLungeEventIdsRef.current.values().next().value;
        if (oldest !== undefined) seenLungeEventIdsRef.current.delete(oldest);
      }
    }
    const now = Date.now();
    const lastFiredAt = lastLungeAtRef.current.get(attackerInstanceId) ?? 0;
    if (!forceRetrigger && now - lastFiredAt < 110) return;
    lastLungeAtRef.current.set(attackerInstanceId, now);

    const liveState = latestGameStateRef.current;
    const isViewerAvatar =
      attackerOwnerId === meId ||
      (liveState.players[meId]?.avatarZone.some(card => card.instanceId === attackerInstanceId) ?? false);
    const direction: 'up' | 'down' = isViewerAvatar ? 'up' : 'down';
    const seq = ++lungeSeqRef.current;

    const prevTimer = lungeTimersRef.current.get(attackerInstanceId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      lungeTimersRef.current.delete(attackerInstanceId);
    }

    setLungingAvatars(prev => ({ ...prev, [attackerInstanceId]: { direction, seq } }));
    playJuiceSfx('attackWhoosh');

    const cleanupTimer = setTimeout(() => {
      lungeTimersRef.current.delete(attackerInstanceId);
      setLungingAvatars(prev => {
        const current = prev[attackerInstanceId];
        if (!current || current.seq !== seq) return prev;
        const next = { ...prev };
        delete next[attackerInstanceId];
        return next;
      });
    }, 340);
    lungeTimersRef.current.set(attackerInstanceId, cleanupTimer);
  };

  const getAvatarLungeClass = (instanceId: string, defaultDirection: 'up' | 'down'): string => {
    const entry = lungingAvatars[instanceId];
    if (!entry) return '';
    const dir = entry.direction ?? defaultDirection;
    const useAlt = entry.seq % 2 === 1;
    if (dir === 'up') return useAlt ? 'bot-attack-lunge-up-alt' : 'bot-attack-lunge-up';
    return useAlt ? 'bot-attack-lunge-down-alt' : 'bot-attack-lunge-down';
  };

  const triggerBoardImpact = (tone: 'crimson' | 'amber', withHitSfx = true, eventId?: string) => {
    if (eventId) {
      if (seenImpactEventIdsRef.current.has(eventId)) return;
      seenImpactEventIdsRef.current.add(eventId);
      if (seenImpactEventIdsRef.current.size > 128) {
        const oldest = seenImpactEventIdsRef.current.values().next().value;
        if (oldest !== undefined) seenImpactEventIdsRef.current.delete(oldest);
      }
    }
    const impactId = Date.now() + Math.random();
    setBoardImpact({ id: impactId, tone });
    if (withHitSfx) playJuiceSfx('combatHit');
    scheduleJuiceTimer(() => {
      setBoardImpact(prev => (prev && prev.id === impactId ? null : prev));
    }, 280);
  };

  const triggerNeonBanner = (banner: Omit<NeonEventBanner, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setNeonBanner({ ...banner, id });
    scheduleJuiceTimer(() => {
      setNeonBanner(prev => (prev && prev.id === id ? null : prev));
    }, 740);
  };

  const triggerPowerDelta = (instanceId: string, delta: number) => {
    if (delta === 0) return;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setPowerDeltas(prev => {
      const existing = prev[instanceId] ?? [];
      return { ...prev, [instanceId]: [...existing.slice(-2), { id, delta }] };
    });
    scheduleJuiceTimer(() => {
      setPowerDeltas(prev => {
        const existing = prev[instanceId];
        if (!existing) return prev;
        const remaining = existing.filter(item => item.id !== id);
        const next = { ...prev };
        if (remaining.length === 0) {
          delete next[instanceId];
        } else {
          next[instanceId] = remaining;
        }
        return next;
      });
    }, 780);
  };

  const triggerSummonPop = (instanceId: string) => {
    setSummonPopIds(prev => ({ ...prev, [instanceId]: true }));
    scheduleJuiceTimer(() => {
      setSummonPopIds(prev => {
        if (!(instanceId in prev)) return prev;
        const next = { ...prev };
        delete next[instanceId];
        return next;
      });
    }, 360);
  };

  const pushVfxEvent = (event: Omit<CombatVfxEvent, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setVfxQueue(prev => [...prev.slice(-3), { ...event, id }]);
    scheduleJuiceTimer(() => {
      setVfxQueue(prev => prev.filter(item => item.id !== id));
    }, 1150);
  };

  const pushEmoteBubble = (senderName: string, text: string, isMe: boolean) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setEmoteBubbles(prev => [...prev.slice(-3), { id, senderName, text, isMe }]);
    scheduleJuiceTimer(() => {
      setEmoteBubbles(prev => prev.filter(item => item.id !== id));
    }, 2500);
  };

  const toggleSoundMute = () => {
    const next = setSoundPreferences({ muted: !soundMuted });
    setSoundMuted(next.muted);
    setSfxMuted(next.muted);
    if (!next.muted) {
      unlockSfxAudio();
      playGameSfx('tap');
      playJuiceSfx('cardSnap');
    }
  };

  const sendFriendEmote = (emoteId: string, text: string) => {
    const trimmed = text.trim().slice(0, 80);
    if (!trimmed || !link || !me) return;
    pushEmoteBubble(me.name, trimmed, true);
    playGameSfx('emote');
    link.send({
      type: 'EMOTE',
      senderId: meId,
      senderName: me.name,
      emoteId,
      text: trimmed,
      sentAt: Date.now(),
    });
    setEmoteMenuOpen(false);
    setCustomEmoteText('');
  };

  const applyLocalRematchReset = (nextState: GameState) => {
    const recomputed = recomputeContinuousAuras(nextState);
    initialGameStateRef.current = recomputed;
    baselineStateRef.current = isHost ? null : recomputed;
    prevEventLogCountRef.current = recomputed.eventLog.length;
    prevGameEventSeqRef.current = recomputed.gameEvents?.at(-1)?.sequence ?? -1;
    prevTurnKeyRef.current = `${recomputed.turnNumber}-${recomputed.currentTurnPlayerIndex}`;
    prevPhaseKeyRef.current = buildPhaseTransitionKey(recomputed);
    if (phaseTransitionTimerRef.current) {
      clearTimeout(phaseTransitionTimerRef.current);
      phaseTransitionTimerRef.current = null;
    }
    setPhaseTransition(null);
    prevReactionWindowIdRef.current = recomputed.reactionWindow?.id ?? null;
    prevWinnerRef.current = null;
    prevAvatarPowerRef.current = collectAvatarPowerMap(recomputed);
    prevBoardCardIdsRef.current = collectFieldCardIds(recomputed);
    prevBattleKeyRef.current = recomputed.battleContext
      ? `${recomputed.battleContext.attackerInstanceId}:${recomputed.battleContext.targetType}:${recomputed.battleContext.targetInstanceId ?? recomputed.battleContext.targetPlayerId ?? ''}`
      : null;
    lungeTimersRef.current.forEach(clearTimeout);
    lungeTimersRef.current.clear();
    lastLungeAtRef.current.clear();
    juiceTimersRef.current.forEach(clearTimeout);
    juiceTimersRef.current.clear();
    setLungingAvatars({});
    setPowerDeltas({});
    setBoardImpact(null);
    setNeonBanner(null);
    setSummonPopIds({});
    setAttackStrikes([]);
    setGameState(recomputed);
    setWinnerName(null);
    setRematchVotes([]);
    setSelectedAttackerId(null);
    setAttackCommittedId(null);
    setPendingHelperInstanceId(null);
    setPendingAbility(null);
    setPendingCost(null);
    setPendingSummonSlot(null);
    setManualResolution(null);
    setManualControlsOpen(false);
    setSubmittedChoiceRevision(null);
    setMulliganSelection([]);
    setShowOpeningRoll(!!recomputed.openingRolls);
    playGameSfx('turn');
  };

  const handleRequestOrStartRematch = () => {
    if (!link || !me) return;
    if (!rematchVotes.includes(meId)) {
      const nextVotes = [...rematchVotes, meId];
      setRematchVotes(nextVotes);
      link.send({ type: 'REMATCH_REQUEST', playerId: meId, playerName: me.name });
      playGameSfx('tap');
    }
    if (!isHost) return;

    // Host builds a freshly shuffled rematch from the original match decks.
    const originState = initialGameStateRef.current;
    const seatPlayers = Object.values(originState.players).sort((a, b) => a.seat - b.seat);
    const ids = seatPlayers.map(p => p.id);
    const opening = rollOpeningOrder(ids);
    const rebuiltPlayers: GameState['players'] = {};
    seatPlayers.forEach((seatPlayer) => {
      const poolMain = shuffled([
        ...seatPlayer.deck,
        ...seatPlayer.hand,
        ...seatPlayer.avatarZone,
        ...seatPlayer.constructZone,
        ...seatPlayer.magicZone,
        ...seatPlayer.hell,
        ...seatPlayer.darkDimension,
      ].map(c => c.card));
      const poolLife = shuffled(seatPlayer.lifeDeck.map(c => c.card));
      const prefix = `p${seatPlayer.seat + 1}-r${Date.now().toString(36).slice(-3)}`;
      rebuiltPlayers[seatPlayer.id] = {
        id: seatPlayer.id,
        name: seatPlayer.name,
        seat: seatPlayer.seat,
        deck: poolMain.slice(5).map((c, i) => createCardInstance(c, seatPlayer.id, `${prefix}-deck-${i}`, false)),
        hand: poolMain.slice(0, 5).map((c, i) => createCardInstance(c, seatPlayer.id, `${prefix}-hand-${i}`, true)),
        lifeDeck: poolLife.map((c, i) => createCardInstance(c, seatPlayer.id, `${prefix}-life-${i}`, false)),
        avatarZone: [],
        constructZone: [],
        magicZone: [],
        hell: [],
        darkDimension: [],
        isCritical: false,
        reactMagicBudget: { ownTurnRemaining: 1, opponentTurnRemaining: 1 },
        usedMagicTypesThisTurn: new Set(),
      };
    });

    const freshState: GameState = {
      id: `online-rematch-${Date.now()}`,
      mode: originState.mode,
      ruleMode: originState.ruleMode,
      playerOrder: opening.order,
      openingRolls: opening.rolls,
      currentTurnPlayerIndex: 0,
      currentPhase: 'DRAW',
      turnNumber: 1,
      roundNumber: 1,
      roundStartPlayerId: opening.order[0],
      pendingMulliganPlayerId: opening.order[0],
      mulliganCompletedPlayerIds: [],
      landMagicZone: null,
      players: rebuiltPlayers,
      eventLog: [
        {
          timestamp: Date.now(),
          type: 'GAME_STARTED',
          description: `รีแมตช์! ${seatPlayers.map(p => p.name).join(' vs ')} — เริ่มเกมใหม่แล้ว`,
          actorId: 'system',
        },
      ],
    };

    link.send({ type: 'REMATCH_START', state: freshState });
    applyLocalRematchReset(freshState);
  };

  const enqueueStrikeEvents = (events: readonly GameEvent[]) => {
    const freshStrikes: AttackStrikeEvent[] = [];
    for (const event of events) {
      const strike = strikeFromBattleEndedEvent(event);
      if (!strike || seenStrikeIdsRef.current.has(strike.id)) continue;
      seenStrikeIdsRef.current.add(strike.id);
      if (seenStrikeIdsRef.current.size > 128) {
        const oldest = seenStrikeIdsRef.current.values().next().value;
        if (oldest !== undefined) seenStrikeIdsRef.current.delete(oldest);
      }
      freshStrikes.push(strike);
    }
    if (freshStrikes.length === 0) return;
    setAttackStrikes(prev => [...prev.slice(-2), ...freshStrikes].slice(-3));
    for (const strike of freshStrikes) {
      const timer = setTimeout(() => {
        setAttackStrikes(prev => prev.filter(item => item.id !== strike.id));
      }, 680);
      strikeTimersRef.current.push(timer);
    }
  };

  // Subscribe Web Audio manager, Combat Juice SFX unlock, and AttackVFX directly to engine GameEvents.
  useEffect(() => {
    setSfxMuted(getSoundPreferences().muted);
    const detachSfxUnlock = installSfxGestureUnlock();
    const initialEvents = initialGameStateRef.current.gameEvents?.map(item => item.event) ?? [];
    if (initialEvents.length > 0) {
      audioManager.markEventIdsSeen(initialEvents);
      for (const event of initialEvents) {
        if (event.type === 'BATTLE_ENDED') {
          seenStrikeIdsRef.current.add(event.eventId);
          seenImpactEventIdsRef.current.add(event.eventId);
        }
        if (event.type === 'AVATAR_DESTROYED' || event.type === 'TOKEN_DESTROYED' || event.type === 'LIFE_REVEALED') {
          seenImpactEventIdsRef.current.add(event.eventId);
        }
        if (event.type === 'ATTACK_DECLARED' || event.type === 'ATTACK_TARGET_CONFIRMED') {
          seenLungeEventIdsRef.current.add(event.eventId);
        }
      }
    }
    const unsubAudio = attachBattleAudioSubscriber(meId);
    const unsubStrikes = subscribeGameEvents((event) => {
      enqueueStrikeEvents([event]);
      if (event.type === 'ATTACK_DECLARED') {
        triggerAttackLunge(event.attackerId, event.playerId, event.eventId);
      } else if (event.type === 'ATTACK_TARGET_CONFIRMED') {
        triggerAttackLunge(event.attackerId, event.playerId, event.eventId, true);
      } else if (event.type === 'BATTLE_ENDED') {
        triggerAttackLunge(event.attackerId, event.playerId, `${event.eventId}:lunge`);
        const heavy = event.targetType === 'LIFE' || event.destroyedDefender || event.destroyedAttacker;
        triggerBoardImpact(heavy ? 'crimson' : 'amber', true, event.eventId);
      } else if (event.type === 'AVATAR_DESTROYED' || event.type === 'TOKEN_DESTROYED') {
        triggerBoardImpact('crimson', true, event.eventId);
      } else if (event.type === 'LIFE_REVEALED') {
        triggerBoardImpact('crimson', false, event.eventId);
        playJuiceSfx('lifeBreak');
      }
    });
    return () => {
      detachSfxUnlock();
      unsubAudio();
      unsubStrikes();
      strikeTimersRef.current.forEach(clearTimeout);
      strikeTimersRef.current = [];
      lungeTimersRef.current.forEach(clearTimeout);
      lungeTimersRef.current.clear();
      juiceTimersRef.current.forEach(clearTimeout);
      juiceTimersRef.current.clear();
    };
  }, [meId]);

  // Combat Juice v2: purely reactive board diffs (floating POWER deltas, summon card pops, attack lunge fallback).
  useEffect(() => {
    const nextPowerMap = collectAvatarPowerMap(gameState);
    const prevPowerMap = prevAvatarPowerRef.current;
    let powerShiftedUp = false;
    let powerShiftedDown = false;
    nextPowerMap.forEach((nextPower, instanceId) => {
      const prevPower = prevPowerMap.get(instanceId);
      if (prevPower !== undefined && nextPower !== prevPower) {
        const delta = nextPower - prevPower;
        triggerPowerDelta(instanceId, delta);
        if (delta > 0) powerShiftedUp = true;
        else powerShiftedDown = true;
      }
    });
    if (powerShiftedUp) playJuiceSfx('powerUp');
    else if (powerShiftedDown) playJuiceSfx('powerDown');
    prevAvatarPowerRef.current = nextPowerMap;

    const nextFieldIds = collectFieldCardIds(gameState);
    const prevFieldIds = prevBoardCardIdsRef.current;
    nextFieldIds.forEach(instanceId => {
      if (!prevFieldIds.has(instanceId)) {
        triggerSummonPop(instanceId);
      }
    });
    prevBoardCardIdsRef.current = nextFieldIds;

    const bc = gameState.battleContext;
    const nextBattleKey = bc
      ? `${bc.attackerInstanceId}:${bc.targetType}:${bc.targetInstanceId ?? bc.targetPlayerId ?? ''}`
      : null;
    if (bc && nextBattleKey !== prevBattleKeyRef.current) {
      const attackerOwnerId =
        Object.values(gameState.players).find(p => p.avatarZone.some(a => a.instanceId === bc.attackerInstanceId))?.id ??
        gameState.playerOrder[gameState.currentTurnPlayerIndex] ??
        meId;
      const isTargetLocked = bc.targetType !== 'PENDING';
      triggerAttackLunge(bc.attackerInstanceId, attackerOwnerId, undefined, isTargetLocked);
    }
    prevBattleKeyRef.current = nextBattleKey;
  }, [gameState, meId]);

  // Drive Sound Effects, AttackVFX (including peer-synced GameEvents) & Combat VFX from state transitions.
  useEffect(() => {
    const engineEvents = gameState.gameEvents ?? [];
    const lastSeq = engineEvents.at(-1)?.sequence ?? -1;
    let handledTypedAudio = false;
    if (lastSeq > prevGameEventSeqRef.current) {
      const freshEngineEvents = engineEvents
        .filter(item => item.sequence > prevGameEventSeqRef.current)
        .map(item => item.event);
      prevGameEventSeqRef.current = lastSeq;
      if (freshEngineEvents.length > 0) {
        handledTypedAudio = true;
        dispatchAudioForEvents(freshEngineEvents, meId);
        enqueueStrikeEvents(freshEngineEvents);
        for (const ev of freshEngineEvents) {
          if (ev.type === 'ATTACK_DECLARED') {
            triggerAttackLunge(ev.attackerId, ev.playerId, ev.eventId);
          } else if (ev.type === 'ATTACK_TARGET_CONFIRMED') {
            triggerAttackLunge(ev.attackerId, ev.playerId, ev.eventId, true);
          } else if (ev.type === 'BATTLE_ENDED') {
            triggerAttackLunge(ev.attackerId, ev.playerId, `${ev.eventId}:lunge`);
            const heavy = ev.targetType === 'LIFE' || ev.destroyedDefender || ev.destroyedAttacker;
            triggerBoardImpact(heavy ? 'crimson' : 'amber', true, ev.eventId);
          } else if (ev.type === 'AVATAR_DESTROYED' || ev.type === 'TOKEN_DESTROYED') {
            triggerBoardImpact('crimson', true, ev.eventId);
          } else if (ev.type === 'LIFE_REVEALED') {
            triggerBoardImpact('crimson', false, ev.eventId);
            playJuiceSfx('lifeBreak');
          } else if (
            ev.type === 'CARD_DRAWN' ||
            ev.type === 'AVATAR_SUMMONED' ||
            ev.type === 'CONSTRUCT_ENTERED' ||
            ev.type === 'MAGIC_PLAYED'
          ) {
            playJuiceSfx('cardSnap');
          }
        }
        if (activeRuleMode === 'HYBRID' && !winnerName && (!link || isHost)) {
          for (const ev of freshEngineEvents) {
            // Helper: skip if triggerEngine already queued/chained this event for the source card
            const alreadyHandledByEngine = (instanceId: string) =>
              (gameState.pendingInteractiveTriggers ?? []).some(
                t => t.eventId === ev.eventId && t.sourceInstanceId === instanceId
              ) ||
              (gameState.reactionWindow?.chain ?? []).some(
                entry => entry.entryType === 'TRIGGER_ABILITY' && entry.eventId === ev.eventId && entry.sourceCardId === instanceId
              );

            if (ev.type === 'AVATAR_DESTROYED' && ev.controllerId === meId && !ev.wasAbilitiesBlanked) {
              if (handledAiDestroyEventsRef.current.has(ev.eventId)) continue;
              handledAiDestroyEventsRef.current.add(ev.eventId);
              if (alreadyHandledByEngine(ev.instanceId)) continue;
              const ownerPlayer = gameState.players[ev.ownerId];
              const destroyedInstance = ownerPlayer?.hell.find(c => c.instanceId === ev.instanceId);
              if (!destroyedInstance) continue;
              const destroyClassification = classifyCard(destroyedInstance.card);
              if (
                destroyClassification.status !== 'VERIFIED_WORKING' &&
                shouldAttemptAiResolution(destroyedInstance.card) &&
                detectAvatarTriggerHints(destroyedInstance.card).hasOnDestroy
              ) {
                if (peekRuntimeCompileStatus(destroyedInstance.card).status === 'NOT_COMPILED') {
                  void prepareAiTriggerAstForEvent(destroyedInstance.card);
                }
                offerAiResolutionOrManual(destroyedInstance, gameState, destroyClassification, 'ABILITY', {
                  triggerEvent: 'AVATAR_DESTROYED',
                  requireMatchedTrigger: true
                });
              }
            } else if (ev.type === 'CONSTRUCT_LEFT' && ev.destroyed === true && ev.playerId === meId) {
              if (handledAiDestroyEventsRef.current.has(ev.eventId)) continue;
              handledAiDestroyEventsRef.current.add(ev.eventId);
              if (alreadyHandledByEngine(ev.instanceId)) continue;
              const destroyedConstruct = gameState.players[ev.playerId]?.hell.find(c => c.instanceId === ev.instanceId);
              if (
                destroyedConstruct &&
                isPrewarmTriggerCandidate(destroyedConstruct.card) &&
                peekRuntimeCompileStatus(destroyedConstruct.card).status === 'NOT_COMPILED'
              ) {
                void prepareAiTriggerAstForEvent(destroyedConstruct.card);
                showNotification(`"${destroyedConstruct.card.name}" ยังไม่ถูกคอมไพล์ล่วงหน้า — กำลังเก็บลงแคช สามารถใช้ Manual Resolver แก้ผลรอบนี้ได้`);
              }
            } else if (ev.type === 'DECK_MILLED' && ev.playerId === meId) {
              if (handledAiDestroyEventsRef.current.has(ev.eventId)) continue;
              handledAiDestroyEventsRef.current.add(ev.eventId);
              const playerHell = gameState.players[ev.playerId]?.hell ?? [];
              for (const milledId of ev.cardInstanceIds) {
                if (alreadyHandledByEngine(milledId)) continue;
                const milledCard = playerHell.find(c => c.instanceId === milledId);
                if (
                  milledCard &&
                  isPrewarmTriggerCandidate(milledCard.card) &&
                  peekRuntimeCompileStatus(milledCard.card).status === 'NOT_COMPILED'
                ) {
                  void prepareAiTriggerAstForEvent(milledCard.card);
                  showNotification(`"${milledCard.card.name}" ถูกธรณีสูบก่อนคอมไพล์ล่วงหน้า — กำลังเก็บลงแคช สามารถใช้ Manual Resolver แก้ผลรอบนี้ได้`);
                }
              }
            }
          }
        }
      }
    } else if (lastSeq < prevGameEventSeqRef.current) {
      prevGameEventSeqRef.current = lastSeq;
    }

    const prevCount = prevEventLogCountRef.current;
    if (gameState.eventLog.length > prevCount) {
      const freshLogs = gameState.eventLog.slice(prevCount);
      prevEventLogCountRef.current = gameState.eventLog.length;
      const latest = freshLogs[freshLogs.length - 1];
      if (latest) {
        if (latest.type === 'ATTACK') {
          if (!handledTypedAudio) playGameSfx('attack');
          pushVfxEvent({ kind: 'ATTACK', title: 'ประกาศโจมตี!', subtitle: latest.description });
        } else if (latest.type === 'LIFE' || latest.description.includes('LIFE')) {
          playGameSfx('life_break');
          playJuiceSfx('lifeBreak');
          triggerBoardImpact('crimson', false);
          triggerNeonBanner({
            kind: 'LIFE_BREAK',
            kicker: 'LIFE BREAK',
            title: 'ไลฟ์แตก!',
            subtitle: latest.description,
          });
        } else if (latest.type === 'COMBAT') {
          if (!handledTypedAudio) playGameSfx('damage');
          triggerBoardImpact('amber');
          pushVfxEvent({ kind: 'DAMAGE', title: 'ปะทะพลัง!', subtitle: latest.description });
        } else if (latest.type === 'MAGIC' || latest.type === 'REACTION') {
          if (!handledTypedAudio) playGameSfx('magic');
          playJuiceSfx('cardSnap');
          pushVfxEvent({ kind: 'MAGIC', title: latest.type === 'REACTION' ? 'ตอบโต้ Chain!' : 'ร่ายเวทมนตร์!', subtitle: latest.description });
        } else if (latest.type === 'SUMMON') {
          if (!handledTypedAudio) playGameSfx('summon');
          playJuiceSfx('cardSnap');
          const isJuti = latest.description.includes('จุติ');
          triggerNeonBanner({
            kind: 'SUMMON',
            kicker: isJuti ? 'JUTI' : 'SUMMON',
            title: isJuti ? 'จุติอวตาร!' : 'อัญเชิญลงสนาม!',
            subtitle: latest.description,
          });
        } else if (latest.type === 'DRAW') {
          if (!handledTypedAudio) playGameSfx('draw');
          playJuiceSfx('cardSnap');
        }
      }
    } else {
      prevEventLogCountRef.current = gameState.eventLog.length;
    }

    const turnKey = `${gameState.turnNumber}-${gameState.currentTurnPlayerIndex}`;
    if (turnKey !== prevTurnKeyRef.current) {
      prevTurnKeyRef.current = turnKey;
      const currentActor = gameState.players[gameState.playerOrder[gameState.currentTurnPlayerIndex]];
      if (currentActor) {
        if (!handledTypedAudio) playGameSfx('turn');
        pushVfxEvent({
          kind: 'TURN',
          title: currentActor.id === meId ? 'ถึงเทิร์นของคุณ!' : `เทิร์นของ ${currentActor.name}`,
          subtitle: `เทิร์น ${gameState.turnNumber} · รอบ ${gameState.roundNumber}`,
        });
      }
    }

    const rwId = gameState.reactionWindow?.id ?? null;
    if (rwId && rwId !== prevReactionWindowIdRef.current && gameState.reactionWindow?.priorityPlayerId === meId) {
      playGameSfx('reaction');
      playJuiceSfx('reactionPing');
    }
    prevReactionWindowIdRef.current = rwId;

    if (winnerName && winnerName !== prevWinnerRef.current) {
      prevWinnerRef.current = winnerName;
      playGameSfx(winnerName === me?.name ? 'victory' : 'defeat');
    } else if (!winnerName) {
      prevWinnerRef.current = null;
    }
  }, [gameState, meId, me?.name, winnerName]);

  // Cinematic Phase Transition Overlay (pure visual presentation, zero GameState mutation).
  // Fires strictly when (matchId, turnNumber, activePlayerIndex, currentPhase) changes —
  // works identically for Local, AI, and Multiplayer Host/Guest clients.
  useEffect(() => {
    const nextKey = buildPhaseTransitionKey(gameState);
    if (nextKey === prevPhaseKeyRef.current) return;
    prevPhaseKeyRef.current = nextKey;

    if (winnerName || showOpeningRoll) return;
    const activePlayerId = gameState.playerOrder[gameState.currentTurnPlayerIndex];
    const activePlayer = activePlayerId ? gameState.players[activePlayerId] : undefined;
    if (!activePlayer) return;

    if (phaseTransitionTimerRef.current) {
      clearTimeout(phaseTransitionTimerRef.current);
    }
    setPhaseTransition({
      key: nextKey,
      phase: gameState.currentPhase,
      playerId: activePlayer.id,
      playerName: activePlayer.name,
      isMyTurn: activePlayer.id === meId,
      turnNumber: gameState.turnNumber,
      roundNumber: gameState.roundNumber
    });
    phaseTransitionTimerRef.current = setTimeout(() => {
      phaseTransitionTimerRef.current = null;
      setPhaseTransition(current => (current?.key === nextKey ? null : current));
    }, PHASE_OVERLAY_DURATION_MS);
  }, [
    gameState.id,
    gameState.turnNumber,
    gameState.currentTurnPlayerIndex,
    gameState.currentPhase,
    gameState.roundNumber,
    gameState.playerOrder,
    gameState.players,
    meId,
    winnerName,
    showOpeningRoll
  ]);

  useEffect(() => () => {
    if (phaseTransitionTimerRef.current) {
      clearTimeout(phaseTransitionTimerRef.current);
      phaseTransitionTimerRef.current = null;
    }
  }, []);

  const leaveMatch = () => {
    intentionalLeaveRef.current = true;
    setConfirmLeaveOnlineOpen(false);
    clearAllOnlineMatchPersistence();
    link?.close();
    if (onExitToMenu) {
      onExitToMenu();
      return;
    }
    window.location.reload();
  };

  const showNotification = (msg: string) => {
    notificationTimers.current.forEach(clearTimeout);
    setNotification(msg);
    setNotificationLeaving(false);
    // Fade out before unmounting so consecutive messages never cut each other short.
    notificationTimers.current = [
      setTimeout(() => setNotificationLeaving(true), 2800),
      setTimeout(() => setNotification(null), 3200)
    ];
  };

  // Helper to append logs
  const appendLogs = (state: GameState, descriptions: string[], type = 'ABILITY', actorId = meId): GameState => {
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
  };

  const finalizeMagicIfDone = (state: GameState, source: CardInstance, shouldFinalize?: boolean): GameState => {
    if (!shouldFinalize) return state;
    if (
      state.pendingModalChoice ||
      state.pendingHellChoice ||
      state.pendingDeckChoice ||
      state.pendingDeckSearchVerification
    ) {
      return state;
    }
    return finalizeResolvedMagic(state, meId, source);
  };

  // Phase 9.5 + Phase 10: unverified cards attempt the interactive AI runtime
  // fallback first (cache -> /api/ai/resolve-card -> continuous registration +
  // immediate one-shot / interactive target & cost bridging). Falls back to
  // Universal Manual Resolver only when genuinely uncompilable/unsupported.
  const offerAiResolutionOrManual = (
    source: CardInstance,
    snapshot: GameState,
    classification: CardClassification,
    logType = 'MAGIC',
    aiOptions?: {
      triggerEvent?: AiTriggerEvent;
      includeJuti?: boolean;
      requireMatchedTrigger?: boolean;
      finalizeMagicCast?: boolean;
    }
  ) => {
    const hasImmediateAst = Boolean(peekRuntimeCompileStatus(source.card).ast);
    if (!hasImmediateAst) {
      setAiResolvingInstanceId(source.instanceId);
      showNotification('กำลังแปลความสามารถด้วย AI...');
    }
    void compileCardAstForRuntime(source.card).then(async loaded => {
      // Execute the compiled AST against the CURRENT live GameState so a re-render
      // or log update during the 1-3s API call NEVER silently drops the effect.
      const liveState = latestGameStateRef.current.id === snapshot.id
        ? latestGameStateRef.current
        : snapshot;

      if (loaded.ok === false) {
        setAiResolvingInstanceId(current => (current === source.instanceId ? null : current));
        if (aiOptions?.finalizeMagicCast) {
          setGameState(current => finalizeMagicIfDone(current, source, true));
        }
        showNotification(loaded.reason);
        setManualResolution({
          instanceId: source.instanceId,
          card: source.card,
          status: classification.status === 'AMBIGUOUS' ? 'AMBIGUOUS' : 'UNSUPPORTED',
          fallbackReason: loaded.reason
        });
        return;
      }

      const outcome = await attemptInteractivePlacementResolution(liveState, source, {
        actorId: meId,
        ast: loaded.ast,
        ...(aiOptions?.triggerEvent ? { triggerEvent: aiOptions.triggerEvent } : {}),
        ...(aiOptions?.includeJuti !== undefined ? { includeJuti: aiOptions.includeJuti } : {})
      });
      setAiResolvingInstanceId(current => (current === source.instanceId ? null : current));

      if (outcome.outcome === 'EXECUTED') {
        const cleaned = finalizeMagicIfDone(outcome.state, source, aiOptions?.finalizeMagicCast);
        const logged = appendLogs(recomputeContinuousAuras(cleaned), outcome.logs, logType);
        setGameState(openAvatarSummonedWindowForNewAvatars(liveState, logged));
        showNotification(`AI แก้ผล "${source.card.name}" สำเร็จ`);
        return;
      }
      if (outcome.outcome === 'NEEDS_INPUT') {
        const baseState = outcome.state;
        if (baseState !== liveState) {
          setGameState(baseState);
        }
        setPendingAiPrompt({
          sourceCard: source,
          ast: outcome.ast,
          requirements: outcome.requirements,
          mode: 'PLACEMENT',
          logType,
          baseState,
          preLogs: outcome.logs,
          ...(aiOptions?.triggerEvent ? { triggerEvent: aiOptions.triggerEvent } : {}),
          ...(aiOptions?.includeJuti !== undefined ? { includeJuti: aiOptions.includeJuti } : {}),
          ...(aiOptions?.finalizeMagicCast ? { finalizeMagicCast: true } : {})
        });
        showNotification(
          outcome.requirements.modalPrompt
            ? `กรุณาเลือกปฏิบัติสำหรับ "${source.card.name}"`
            : `กรุณาเลือก Cost / เป้าหมายสำหรับ "${source.card.name}"`
        );
        return;
      }
      if (outcome.outcome === 'UNAVAILABLE') {
        const cleaned = finalizeMagicIfDone(outcome.state, source, aiOptions?.finalizeMagicCast);
        if (cleaned !== liveState) {
          setGameState(appendLogs(cleaned, [`${source.card.name}: ${outcome.reason}`], logType));
        }
        showNotification(outcome.reason);
        return;
      }
      if (outcome.outcome === 'SKIPPED') {
        if (aiOptions?.finalizeMagicCast) {
          setGameState(current => finalizeMagicIfDone(current, source, true));
        }
        if (aiOptions?.requireMatchedTrigger) {
          showNotification(outcome.reason);
          setManualResolution({
            instanceId: source.instanceId,
            card: source.card,
            status: classification.status === 'AMBIGUOUS' ? 'AMBIGUOUS' : 'UNSUPPORTED',
            fallbackReason: outcome.reason
          });
        }
        return;
      }
      if (aiOptions?.finalizeMagicCast) {
        setGameState(current => finalizeMagicIfDone(current, source, true));
      }
      if (outcome.outcome === 'MANUAL') showNotification(outcome.reason);
      setManualResolution({
        instanceId: source.instanceId,
        card: source.card,
        status: classification.status === 'AMBIGUOUS' ? 'AMBIGUOUS' : 'UNSUPPORTED',
        ...(outcome.outcome === 'MANUAL' ? { fallbackReason: outcome.reason } : {})
      });
    });
  };

  const executeAiActivatedAction = (
    source: CardInstance,
    ast: AiEffectAst,
    clauseIndex: number,
    selection?: { costInstanceIds: string[]; selectedTargetIds: string[]; selectedModalOptionIndex?: number; diceRollResults?: number[] }
  ) => {
    const logType = source.card.type === 'Construct' ? 'CONSTRUCT' : source.card.type === 'Magic' ? 'MAGIC_LAND' : 'ABILITY';
    const liveBase = latestGameStateRef.current;
    void attemptActivatedClauseExecution(liveBase, source, clauseIndex, {
      actorId: meId,
      ast,
      ...(selection?.costInstanceIds.length ? { costInstanceIds: selection.costInstanceIds } : {}),
      ...(selection?.selectedTargetIds.length ? { selectedTargetIds: selection.selectedTargetIds } : {}),
      ...(selection?.selectedModalOptionIndex !== undefined
        ? { selectedModalOptionIndex: selection.selectedModalOptionIndex }
        : {}),
      ...(selection?.diceRollResults?.length ? { diceRollResults: selection.diceRollResults } : {})
    }).then(outcome => {
      if (outcome.outcome === 'NEEDS_INPUT') {
        setInspectedCard(null);
        setPendingAiPrompt({
          sourceCard: source,
          ast: outcome.ast,
          requirements: outcome.requirements,
          mode: 'ACTIVATE',
          logType,
          baseState: outcome.state,
          ...(selection?.selectedModalOptionIndex !== undefined
            ? { selectedModalOptionIndex: selection.selectedModalOptionIndex }
            : {}),
          ...(selection?.diceRollResults?.length ? { diceRollResults: selection.diceRollResults } : {})
        });
        showNotification(
          outcome.requirements.dicePrompt
            ? `กรุณากดทอยลูกเต๋าสำหรับ "${source.card.name}"`
            : outcome.requirements.modalPrompt
              ? `กรุณาเลือกปฏิบัติสำหรับ "${source.card.name}"`
              : `กรุณาเลือก Cost / เป้าหมายสำหรับ "${source.card.name}"`
        );
        return;
      }
      if (outcome.outcome === 'UNAVAILABLE') {
        showNotification(outcome.reason);
        return;
      }
      if (outcome.outcome === 'MANUAL') {
        showNotification(outcome.reason);
        openManualOverrideEscapeHatch(source, outcome.reason);
        return;
      }
      if (outcome.outcome === 'EXECUTED') {
        const currentLive = latestGameStateRef.current.id === liveBase.id ? latestGameStateRef.current : liveBase;
        const abilityWindow = openOnlineAwareReactionWindow(
          currentLive,
          {
            type: 'ABILITY_USED',
            actorId: meId,
            sourceCardName: source.card.name,
            sourceInstanceId: source.instanceId
          },
          {
            type: 'RESOLVE_ABILITY',
            actorId: meId,
            sourceCard: source,
            abilityTrigger: 'AI_ACTIVATE',
            abilityIndex: clauseIndex,
            ...(selection?.costInstanceIds.length ? { costInstanceIds: selection.costInstanceIds } : {}),
            ...(selection?.selectedTargetIds.length ? { targetInstanceIds: selection.selectedTargetIds } : {}),
            ...(selection?.selectedModalOptionIndex !== undefined
              ? { selectedModalOptionIndex: selection.selectedModalOptionIndex }
              : {})
          }
        );
        if (abilityWindow.opened) {
          setInspectedCard(null);
          setGameState(abilityWindow.state);
          if (!abilityWindow.isGuestHandoff) {
            showNotification(`สั่งใช้ความสามารถ "${source.card.name}" — เปิด Reaction Window`);
          }
          return;
        }
        setInspectedCard(null);
        const diceLog = selection?.diceRollResults?.length
          ? [`🎲 ${me.name} ทอยลูกเต๋าได้ [${selection.diceRollResults.join(', ')}]`]
          : [];
        const logged = appendLogs(outcome.state, [...diceLog, ...outcome.logs], logType, meId);
        setGameState(openAvatarSummonedWindowForNewAvatars(currentLive, logged));
        showNotification(`สั่งใช้ความสามารถ "${source.card.name}" สำเร็จ`);
      }
    });
  };

  const handleActivateAiClause = (clauseIndex: number) => {
    if (!liveInspectedCard || !inspectedAiAst || inspectedAiAst.instanceId !== liveInspectedCard.instanceId) return;
    executeAiActivatedAction(liveInspectedCard, inspectedAiAst.ast, clauseIndex);
  };

  const runEngineActivatedAbility = (
    baseState: GameState,
    actorId: string,
    sourceCard: CardInstance,
    abilityIndex: number,
    bindings: { costInstanceIds?: string[]; targetInstanceIds?: string[] }
  ): { ok: boolean; state: GameState; handledPrompt: boolean; reason?: string } => {
    const beforeAvatarIds = new Set((baseState.players[actorId]?.avatarZone ?? []).map(c => c.instanceId));
    const res = activateRegisteredCardTextAbility(baseState, sourceCard.instanceId, abilityIndex, {
      actorId,
      ...(bindings.costInstanceIds?.length ? { costInstanceIds: bindings.costInstanceIds } : {}),
      ...(bindings.targetInstanceIds?.length ? { targetInstanceIds: bindings.targetInstanceIds } : {})
    });
    if (!res.ok) {
      return { ok: false, state: baseState, handledPrompt: false, reason: res.reason };
    }
    const actorName = res.state.players[actorId]?.name ?? actorId;
    const cardLabel = sourceCard.nameOverride ?? sourceCard.card.name;
    let nextState = appendLogs(
      recomputeContinuousAuras(res.state),
      [`⚡ ${actorName} สั่งใช้ความสามารถของ "${cardLabel}"`],
      'ABILITY',
      actorId
    );
    const newlySummoned = (nextState.players[actorId]?.avatarZone ?? []).find(c => !beforeAvatarIds.has(c.instanceId));
    if (newlySummoned && actorId === meId && !nextState.reactionWindow && !nextState.pendingModalChoice) {
      const parsed = parseCardAbility(newlySummoned.card);
      if (parsed.hasJuti || hasOnSummonAutoAbility(newlySummoned.card)) {
        if (parsed.needsTargetAvatar) {
          setGameState(nextState);
          setPendingAbility({
            sourceCard: newlySummoned,
            triggerType: 'SUMMON_JUTI',
            targetScope: parsed.targetScope === 'NONE' ? 'ANY_AVATAR' : parsed.targetScope,
            prompt: `ความสามารถเมื่ออัญเชิญของ "${newlySummoned.card.name}": คลิกเลือก Avatar เป้าหมายบนสนาม`
          });
          showNotification(`เลือก Avatar เป้าหมายสำหรับความสามารถของ "${newlySummoned.card.name}"`);
          return { ok: true, state: nextState, handledPrompt: true };
        }
        const jutiRes = executeCardAbility(nextState, actorId, newlySummoned, 'SUMMON_JUTI');
        nextState = appendLogs(jutiRes.state, jutiRes.logs, 'ABILITY', actorId);
      }
    }
    return { ok: true, state: nextState, handledPrompt: false };
  };

  const executeEngineActivatedAbility = (
    sourceCard: CardInstance,
    ability: LegalActivatedAbility,
    bindings: { costInstanceIds?: string[]; targetInstanceIds?: string[] }
  ) => {
    setPendingActivateAbility(null);
    setInspectedCard(null);
    const cardLabel = sourceCard.nameOverride ?? sourceCard.card.name;
    if (!isHost && link && gameState.reactionWindow && gameState.reactionWindow.priorityPlayerId === meId) {
      link.send({
        type: 'REACTION_COMMAND',
        command: {
          kind: 'ACTIVATE_ABILITY',
          playerId: meId,
          windowId: gameState.reactionWindow.id,
          expectedRevision: gameState.reactionWindow.revision,
          commandId: globalThis.crypto.randomUUID(),
          cardInstanceId: sourceCard.instanceId,
          abilityIndex: ability.abilityIndex,
          ...(bindings.costInstanceIds?.length ? { costInstanceIds: bindings.costInstanceIds } : {}),
          ...(bindings.targetInstanceIds?.length ? { targetInstanceIds: bindings.targetInstanceIds } : {})
        }
      });
      return;
    }
    if (!isHost && link && !gameState.reactionWindow) {
      const actionId = globalThis.crypto.randomUUID();
      dispatchGuestPlayerAction({
        kind: 'ACTIVATE_ABILITY',
        actionId,
        playerId: meId,
        cardInstanceId: sourceCard.instanceId,
        abilityIndex: ability.abilityIndex,
        ...(bindings.costInstanceIds?.length ? { costInstanceIds: bindings.costInstanceIds } : {}),
        ...(bindings.targetInstanceIds?.length ? { targetInstanceIds: bindings.targetInstanceIds } : {})
      });
      return;
    }
    const abilityWindow = openOnlineAwareReactionWindow(
      gameState,
      {
        type: 'ABILITY_USED',
        actorId: meId,
        sourceCardName: cardLabel,
        sourceInstanceId: sourceCard.instanceId
      },
      {
        type: 'RESOLVE_ABILITY',
        actorId: meId,
        sourceCard,
        abilityTrigger: 'CARD_TEXT_ACTIVATE',
        abilityIndex: ability.abilityIndex,
        ...(bindings.costInstanceIds?.length ? { costInstanceIds: bindings.costInstanceIds } : {}),
        ...(bindings.targetInstanceIds?.length ? { targetInstanceIds: bindings.targetInstanceIds } : {})
      }
    );
    if (abilityWindow.opened) {
      setGameState(abilityWindow.state);
      if (!abilityWindow.isGuestHandoff) {
        showNotification(`สั่งใช้ความสามารถ "${cardLabel}" — เปิด Reaction Window`);
      }
      return;
    }
    const outcome = runEngineActivatedAbility(gameState, meId, sourceCard, ability.abilityIndex, bindings);
    if (!outcome.ok) {
      showNotification(outcome.reason ?? 'ไม่สามารถสั่งใช้ความสามารถได้');
      return;
    }
    if (outcome.handledPrompt) return;
    setGameState(openAvatarSummonedWindowForNewAvatars(gameState, outcome.state));
    if (sourceCard.card.printId === 'BT11-024') {
      showNotification('ขอเทิร์นนึง! ยกเลิกการโจมตีและจบเทิร์นฝ่ายตรงข้ามทันที');
    } else {
      showNotification(`สั่งใช้ความสามารถ "${cardLabel}" สำเร็จ`);
    }
  };

  const startActivateEngineAbility = (sourceCard: CardInstance, ability: LegalActivatedAbility) => {
    if (!ability.canActivate) {
      showNotification(ability.blockedReason ?? 'ยังไม่สามารถสั่งใช้ความสามารถนี้ได้');
      return;
    }
    if (ability.executionTier === 'AI_AST') {
      const clauseIndex = ability.aiClauseIndex ?? ability.abilityIndex;
      const staticAst = getVerifiedStaticAst(sourceCard.card);
      const ast = staticAst
        ? toRawAiEffectAst(staticAst)
        : (inspectedAiAst?.instanceId === sourceCard.instanceId
          ? inspectedAiAst.ast
          : peekRuntimeCompileStatus(sourceCard.card).ast);
      if (!ast) {
        showNotification('ไม่พบข้อมูลความสามารถที่ผ่านการตรวจสอบของการ์ดนี้');
        return;
      }
      executeAiActivatedAction(sourceCard, ast, clauseIndex);
      return;
    }
    const needsModal =
      ability.costSpec !== null ||
      (ability.targetSpec !== null &&
        ability.targetSpec.kind !== 'none' &&
        ability.targetSpec.kind !== 'hell_choice_pending');
    if (!needsModal) {
      executeEngineActivatedAbility(sourceCard, ability, {});
      return;
    }
    setInspectedCard(null);
    setPendingActivateAbility({ sourceCard, ability });
  };

  const handleConfirmAiInteractivePrompt = (selection: {
    costInstanceIds: string[];
    selectedTargetIds: string[];
    selectedModalOptionIndex?: number;
    diceRollResults?: number[];
  }) => {
    if (!pendingAiPrompt) return;
    const prompt = pendingAiPrompt;
    setPendingAiPrompt(null);
    const chosenModalIndex = selection.selectedModalOptionIndex ?? prompt.selectedModalOptionIndex;
    const rolledDice = selection.diceRollResults?.length ? selection.diceRollResults : prompt.diceRollResults;
    if (prompt.mode === 'TRIGGER' && prompt.pendingTriggerId) {
      const liveBase = latestGameStateRef.current.id === prompt.baseState.id
        ? latestGameStateRef.current
        : prompt.baseState;
      const triggerResult = resolvePendingInteractiveTrigger(liveBase, prompt.pendingTriggerId, {
        actorId: meId,
        costInstanceIds: selection.costInstanceIds,
        selectedTargetIds: selection.selectedTargetIds,
        ...(chosenModalIndex !== undefined ? { selectedModalOptionIndex: chosenModalIndex } : {}),
        ...(rolledDice?.length ? { diceRollResults: rolledDice } : {})
      });
      if (triggerResult.status === 'RESOLVED') {
        const diceLog = rolledDice?.length ? [`🎲 ${me.name} ทอยลูกเต๋าได้ [${rolledDice.join(', ')}]`] : [];
        const logged = appendLogs(
          recomputeContinuousAuras(triggerResult.state),
          [...diceLog, ...triggerResult.logs],
          prompt.logType
        );
        setGameState(openAvatarSummonedWindowForNewAvatars(liveBase, logged));
        showNotification(`AI แก้ผล Trigger "${prompt.sourceCard.card.name}" สำเร็จ`);
        return;
      }
      if (triggerResult.status === 'NEEDS_INPUT') {
        setPendingAiPrompt({
          ...prompt,
          requirements: triggerResult.requirements,
          baseState: triggerResult.state,
          ...(chosenModalIndex !== undefined ? { selectedModalOptionIndex: chosenModalIndex } : {}),
          ...(rolledDice?.length ? { diceRollResults: rolledDice } : {})
        });
        return;
      }
      if (triggerResult.status === 'UNAVAILABLE') {
        setGameState(triggerResult.state);
        showNotification(triggerResult.reason);
        return;
      }
      if (triggerResult.status === 'MANUAL') {
        setGameState(triggerResult.state);
        showNotification(triggerResult.reason);
        openManualOverrideEscapeHatch(prompt.sourceCard, triggerResult.reason);
        return;
      }
      showNotification(triggerResult.reason);
      return;
    }
    if (prompt.mode === 'ACTIVATE') {
      executeAiActivatedAction(prompt.sourceCard, prompt.ast, prompt.requirements.clauseIndex, {
        ...selection,
        ...(chosenModalIndex !== undefined ? { selectedModalOptionIndex: chosenModalIndex } : {}),
        ...(rolledDice?.length ? { diceRollResults: rolledDice } : {})
      });
      return;
    }
    const liveBase = latestGameStateRef.current.id === prompt.baseState.id
      ? latestGameStateRef.current
      : prompt.baseState;
    void attemptInteractivePlacementResolution(liveBase, prompt.sourceCard, {
      actorId: meId,
      ast: prompt.ast,
      costInstanceIds: selection.costInstanceIds,
      selectedTargetIds: selection.selectedTargetIds,
      startClauseIndex: prompt.requirements.clauseIndex,
      ...(chosenModalIndex !== undefined ? { selectedModalOptionIndex: chosenModalIndex } : {}),
      ...(rolledDice?.length ? { diceRollResults: rolledDice } : {}),
      ...(prompt.triggerEvent ? { triggerEvent: prompt.triggerEvent } : {}),
      ...(prompt.includeJuti !== undefined ? { includeJuti: prompt.includeJuti } : {})
    }).then(outcome => {
      if (outcome.outcome === 'EXECUTED') {
        const cleaned = finalizeMagicIfDone(outcome.state, prompt.sourceCard, prompt.finalizeMagicCast);
        const diceLog = rolledDice?.length ? [`🎲 ${me.name} ทอยลูกเต๋าได้ [${rolledDice.join(', ')}]`] : [];
        const logged = appendLogs(
          recomputeContinuousAuras(cleaned),
          [...(prompt.preLogs ?? []), ...diceLog, ...outcome.logs],
          prompt.logType
        );
        setGameState(openAvatarSummonedWindowForNewAvatars(liveBase, logged));
        showNotification(`AI แก้ผล "${prompt.sourceCard.card.name}" สำเร็จ`);
        return;
      }
      if (outcome.outcome === 'NEEDS_INPUT') {
        if (outcome.state !== liveBase) {
          setGameState(outcome.state);
        }
        setPendingAiPrompt({
          ...prompt,
          requirements: outcome.requirements,
          baseState: outcome.state,
          preLogs: [...(prompt.preLogs ?? []), ...(outcome.logs ?? [])],
          ...(chosenModalIndex !== undefined ? { selectedModalOptionIndex: chosenModalIndex } : {}),
          ...(rolledDice?.length ? { diceRollResults: rolledDice } : {})
        });
        return;
      }
      if (outcome.outcome === 'UNAVAILABLE') {
        if (prompt.finalizeMagicCast) {
          setGameState(current => finalizeMagicIfDone(current, prompt.sourceCard, true));
        }
        showNotification(outcome.reason);
        return;
      }
      if (outcome.outcome === 'MANUAL') {
        if (prompt.finalizeMagicCast) {
          setGameState(current => finalizeMagicIfDone(current, prompt.sourceCard, true));
        }
        showNotification(outcome.reason);
        openManualOverrideEscapeHatch(prompt.sourceCard, outcome.reason);
      }
    });
  };

  // Phase 11.2b: Non-blocking deck AST pre-warm on match load so Hell/Mill/Destroy
  // triggers on unverified cards are cached before they leave the Deck.
  useEffect(() => {
    if (activeRuleMode !== 'HYBRID') return;
    if (prewarmedGameIdRef.current === gameState.id) return;
    prewarmedGameIdRef.current = gameState.id;
    const snapshot = latestGameStateRef.current;
    const cards: Card[] = [];
    for (const player of Object.values(snapshot.players)) {
      for (const zone of [
        player.deck,
        player.hand,
        player.avatarZone,
        player.constructZone,
        player.magicZone,
        player.hell,
        player.darkDimension
      ]) {
        for (const inst of zone) cards.push(inst.card);
      }
    }
    if (snapshot.landMagicZone) cards.push(snapshot.landMagicZone.card);
    void prewarmTriggerCandidates(cards, { concurrency: 2 });
  }, [gameState.id, activeRuleMode]);

  // Phase 11.2b: Observe `GameState.pendingInteractiveTriggers` and pop one prompt
  // at a time strictly for the owning controller (`head.controllerId === meId`).
  useEffect(() => {
    if (pendingAiPrompt || winnerName || gameState.reactionWindow) return;
    const head = gameState.pendingInteractiveTriggers?.[0];
    if (!head || head.controllerId !== meId) return;

    const findSourceInstance = (): CardInstance => {
      for (const player of Object.values(gameState.players)) {
        for (const zone of [player.avatarZone, player.constructZone, player.magicZone, player.hell, player.darkDimension, player.hand]) {
          const hit = zone.find(card => card.instanceId === head.sourceInstanceId);
          if (hit) return hit;
        }
      }
      if (gameState.landMagicZone?.instanceId === head.sourceInstanceId) return gameState.landMagicZone;
      return {
        instanceId: head.sourceInstanceId,
        card: head.card,
        ownerId: head.controllerId,
        controllerId: head.controllerId,
        isRested: false,
        isFaceUp: true,
        layerModifiers: [],
        attachedInstances: []
      };
    };

    const req = analyzeAstClauseRequirements(gameState, head.ast, head.clauseIndex, {
      actorId: head.controllerId,
      sourceInstanceId: head.sourceInstanceId,
      sourceCardType: head.card.type,
      ...(head.eventSubjectInstanceId ? { eventSubjectInstanceId: head.eventSubjectInstanceId } : {})
    });

    if (req.status === 'NEEDS_INPUT') {
      const sourceCard = findSourceInstance();
      setPendingAiPrompt({
        sourceCard,
        ast: head.ast,
        requirements: req,
        mode: 'TRIGGER',
        logType: 'ABILITY',
        baseState: gameState,
        pendingTriggerId: head.id
      });
      showNotification(
        req.modalPrompt
          ? `Trigger "${head.card.name}": กรุณาเลือกปฏิบัติ`
          : `Trigger "${head.card.name}": กรุณาเลือก Cost / เป้าหมาย`
      );
      return;
    }

    if (req.status === 'READY') {
      const autoRes = resolvePendingInteractiveTrigger(gameState, head.id, { actorId: meId });
      if (autoRes.status === 'RESOLVED') {
        setGameState(prev => appendLogs(recomputeContinuousAuras(autoRes.state), autoRes.logs, 'ABILITY'));
        return;
      }
      setGameState(prev => dismissPendingInteractiveTrigger(prev, head.id, meId));
      return;
    }

    setGameState(prev => dismissPendingInteractiveTrigger(prev, head.id, meId));
  }, [gameState, pendingAiPrompt, winnerName, meId]);

  // Phase 11.2b: Authoritative Duo declaration handler (Rulebook Ver. 3.2 pp. 20–21)
  // Emits `DUO_ENTERED` into `triggerEngine.ts` via `declareDuo()`.
  const handleDeclareDuo = (sourceInstanceId: string, partnerInstanceId: string) => {
    if (!isMyTurn || gameState.currentPhase !== 'MAIN' || gameState.reactionWindow || winnerName) return;
    const paired = declareDuo(gameState, sourceInstanceId, partnerInstanceId);
    if (!paired) {
      showNotification('ไม่สามารถประกาศสถานะคู่หูระหว่าง Avatar ทั้งสองใบนี้ได้');
      return;
    }
    const first = me.avatarZone.find(c => c.instanceId === sourceInstanceId);
    const second = me.avatarZone.find(c => c.instanceId === partnerInstanceId);
    setInspectedCard(null);
    setGameState(
      appendLogs(
        recomputeContinuousAuras(paired),
        [`${me.name} ประกาศสถานะคู่หู: "${first?.card.name ?? sourceInstanceId}" ♥ "${second?.card.name ?? partnerInstanceId}"`],
        'ABILITY'
      )
    );
    showNotification('ประกาศสถานะคู่หูสำเร็จ!');
  };

  // Phase 6: manual resolution is granular. The manual fallback is offered only when
  // the engine itself ran the card's resolution pipeline and reported that it could
  // not resolve the printed effect — a MANUAL badge alone never triggers it.
  const noteManualResolutionFromLogs = (source: CardInstance, logs: readonly string[], snapshot: GameState) => {
    if (activeRuleMode !== 'HYBRID') return;
    const classification = classifyCard(source.card);
    if (!shouldOfferManualResolution(classification, logs)) return;
    offerAiResolutionOrManual(source, snapshot, classification);
  };

  // Always-available escape hatch: any card (AUTO included) can be resolved through
  // the Phase 8 Universal Manual Effect Resolver at any time — during an opponent's
  // turn or with a reaction window open — because the engine still requires every
  // other player's Confirm/Reject before a staged override applies.
  const canUseManualEscapeHatch = activeRuleMode === 'HYBRID' && !winnerName &&
    !gameState.pendingDeckChoice && !gameState.pendingHellChoice && !gameState.pendingModalChoice &&
    !gameState.pendingManualOverride && !gameState.pendingEndPhaseDiscardPlayerId &&
    !gameState.pendingExitPrevention && !gameState.pendingDeckSearchVerification;

  const openManualOverrideEscapeHatch = (source: CardInstance, fallbackReason?: string) => {
    if (!canUseManualEscapeHatch) {
      showNotification('ตอนนี้ยังเปิดช่องทางแก้ผลด้วยมือไม่ได้');
      return;
    }
    const status = classifyCard(source.card).status;
    setManualResolution({
      instanceId: source.instanceId,
      card: source.card,
      status: status === 'AMBIGUOUS' ? 'AMBIGUOUS' : status === 'VERIFIED_WORKING' ? 'VERIFIED_WORKING' : 'UNSUPPORTED',
      ...(fallbackReason ? { fallbackReason } : {})
    });
    setInspectedCard(null);
    setManualControlsOpen(true);
  };

  // Top-bar shortcut: open the Phase 8 Universal Manual Effect Resolver at any
  // time during a match, even with no card pinned yet (the resolver's deck,
  // field, hand and LIFE tabs all work without a pinned card).
  const openManualResolverShortcut = () => {
    if (activeRuleMode !== 'HYBRID') {
      showNotification('ตัวแก้ผลด้วยมือ (Manual Resolver) ใช้ได้ในโหมด Hybrid เท่านั้น');
      return;
    }
    if (!canUseManualEscapeHatch) {
      showNotification('ตอนนี้ยังเปิดช่องทางแก้ผลด้วยมือไม่ได้');
      return;
    }
    setInspectedCard(null);
    setManualControlsOpen(true);
  };

  const resolveCombatAction = (
    state: GameState,
    attackerPlayerId: string,
    targetPlayerId: string,
    attackerInstanceId: string,
    targetAvatarId: string,
    checkedAvatarIds: string[] = []
  ): { state: GameState; events: string[] } => {
    const attacker = state.players[attackerPlayerId]?.avatarZone.find(card => card.instanceId === attackerInstanceId);
    const target = state.players[targetPlayerId]?.avatarZone.find(card => card.instanceId === targetAvatarId);
    if (!attacker || !target) {
      return {
        state: abortCombatIfParticipantsMissing(state),
        events: [`${attacker?.card.name ?? 'Avatar'} — เป้าหมายไม่อยู่บนสนาม การโจมตีสิ้นสุดลง`]
      };
    }
    // Standardized flow: the attack was already declared (rested + snapshot) by the
    // ประกาศโจมตี button, so this step only confirms the target on the PENDING
    // declaration and resolves the battle through the deterministic engine.
    const context = state.battleContext;
    let declared: GameState;
    if (context && context.attackerInstanceId === attackerInstanceId && context.targetType === 'PENDING') {
      const confirmed = confirmAttackTarget(state, { type: 'AVATAR', playerId: targetPlayerId, instanceId: targetAvatarId });
      if (!confirmed.ok) return { state, events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง'] };
      declared = confirmed.state;
    } else if (context && context.attackerInstanceId === attackerInstanceId && context.targetType !== 'PENDING') {
      // Re-entry after a deferred Reaction Window: the target is already confirmed.
      if (context.targetPlayerId !== targetPlayerId || context.targetInstanceId !== targetAvatarId) {
        return { state, events: ['เป้าหมายของการโจมตีที่ประกาศไว้ไม่ตรงกัน'] };
      }
      declared = state;
    } else {
      // Defensive fallback for callers that never went through the declaration button.
      const pending = declareAttack(state, attackerInstanceId);
      if (!pending) return { state, events: [] };
      const confirmed = confirmAttackTarget(pending, { type: 'AVATAR', playerId: targetPlayerId, instanceId: targetAvatarId });
      if (!confirmed.ok) return { state, events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง'] };
      declared = confirmed.state;
    }
    if (!declared.battleContext) {
      return { state: declared, events: [`${target.card.name} ถูกส่งลงนรกก่อนการต่อสู้!`] };
    }
    const snapshotPower = declared.battleContext.snapshotPower;
    const preview = resolveAvatarCombat(attacker, target, battlePower(snapshotPower, attacker), declared.turnNumber);
    const leavingAvatars = [
      ...(preview.attackerDestroyed ? [attacker] : []),
      ...(preview.defenderDestroyed ? [target] : [])
    ].sort((left, right) => Number(left.controllerId !== attackerPlayerId) - Number(right.controllerId !== attackerPlayerId));
    for (const leaving of leavingAvatars) {
      const automaticShield = leaving.preventionShields?.some(shield =>
        shield.kind === 'DESTRUCTION' && (shield.mode ?? 'AUTOMATIC') === 'AUTOMATIC' && shield.usesRemaining !== 0
      );
      if (checkedAvatarIds.includes(leaving.instanceId) || automaticShield) continue;
      const reactionWindowResult = openOnlineAwareReactionWindow(declared, {
        type: 'AVATAR_WOULD_BE_DESTROYED',
        actorId: attackerPlayerId,
        targetInstanceId: leaving.instanceId,
        targetCardName: leaving.card.name,
        sourceCardName: attacker.card.name
      }, {
        type: 'RESOLVE_COMBAT',
        actorId: attackerPlayerId,
        sourceCard: attacker,
        targetPlayerId,
        targetAvatarId,
        checkedAvatarIds: [...checkedAvatarIds, leaving.instanceId]
      });
      if (reactionWindowResult.opened) {
        return {
          state: reactionWindowResult.state,
          events: reactionWindowResult.isGuestHandoff
            ? []
            : [`${leaving.card.name} กำลังจะออกจากสนาม — เปิด Reaction Window`]
        };
      }
    }
    const result = resolveDeclaredBattle(declared);
    if (!result.ok) return { state, events: [result.reason ?? 'การต่อสู้ไม่สำเร็จ'] };
    const nextState = appendLogs(result.state, result.events, 'COMBAT', attackerPlayerId);
    return { state: nextState, events: result.events };
  };

  const resolveConstructCombatAction = (
    state: GameState,
    attackerPlayerId: string,
    targetPlayerId: string,
    attackerInstanceId: string,
    targetConstructId: string
  ): { state: GameState; events: string[] } => {
    const attacker = state.players[attackerPlayerId]?.avatarZone.find(card => card.instanceId === attackerInstanceId);
    const target = state.players[targetPlayerId]?.constructZone.find(card => card.instanceId === targetConstructId);
    if (!attacker || !target) {
      return {
        state: abortCombatIfParticipantsMissing(state),
        events: [`${attacker?.card.name ?? 'Avatar'} — เป้าหมายไม่อยู่บนสนาม การโจมตีสิ้นสุดลง`]
      };
    }
    const context = state.battleContext;
    let declared: GameState;
    if (context && context.attackerInstanceId === attackerInstanceId && context.targetType === 'PENDING') {
      const confirmed = confirmAttackTarget(state, {
        type: 'CONSTRUCT',
        playerId: targetPlayerId,
        instanceId: targetConstructId
      });
      if (!confirmed.ok) return { state, events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง'] };
      declared = confirmed.state;
    } else if (
      context &&
      context.attackerInstanceId === attackerInstanceId &&
      context.targetType === 'CONSTRUCT' &&
      context.targetPlayerId === targetPlayerId &&
      context.targetInstanceId === targetConstructId
    ) {
      declared = state;
    } else {
      const pending = declareAttack(state, attackerInstanceId);
      if (!pending) return { state, events: [] };
      const confirmed = confirmAttackTarget(pending, {
        type: 'CONSTRUCT',
        playerId: targetPlayerId,
        instanceId: targetConstructId
      });
      if (!confirmed.ok) return { state, events: ['reason' in confirmed ? confirmed.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง'] };
      declared = confirmed.state;
    }
    const result = resolveDeclaredBattle(declared);
    if (!result.ok) return { state, events: [result.reason ?? 'การโจมตี Construct ไม่สำเร็จ'] };
    const nextState = appendLogs(result.state, result.events, 'COMBAT', attackerPlayerId);
    return { state: nextState, events: result.events };
  };

  const finishDeferredReactionAction = (state: GameState, action?: DeferredReactionAction) => {
    // Phase A: deferred actions owned by a local AI seat are resolved by the
    // pure AI driver; only human-owned actions reach the UI prompts below.
    if (!isOnline && action && aiControlledIds.includes(action.actorId)) {
      const outcome = applyAiDeferredAction(state, action, action.actorId);
      if (outcome.winnerId) setWinnerName(outcome.state.players[outcome.winnerId]?.name ?? outcome.winnerId);
      setGameState(outcome.state);
      if (outcome.kind === 'DONE') {
        showNotification(outcome.logs[outcome.logs.length - 1] ?? 'จบเทิร์นของคู่แข่ง');
      }
      return;
    }
    let nextState = state;
    if (action?.type === 'SUMMON_JUTI') {
      const parsed = parseCardAbility(action.sourceCard.card);
      const jutiClassification = classifyCard(action.sourceCard.card);
      const summonHints = detectAvatarTriggerHints(action.sourceCard.card);
      if (
        activeRuleMode === 'HYBRID' &&
        action.actorId === meId &&
        jutiClassification.status !== 'VERIFIED_WORKING' &&
        shouldAttemptAiResolution(action.sourceCard.card) &&
        ((action.paidCost && parsed.hasJuti) || summonHints.hasOnSummon || parsed.hasContinuous)
      ) {
        setGameState(nextState);
        offerAiResolutionOrManual(action.sourceCard, nextState, jutiClassification, 'ABILITY', {
          triggerEvent: 'AVATAR_SUMMONED',
          includeJuti: action.paidCost
        });
        return;
      }
      if ((action.paidCost && parsed.hasJuti) || hasOnSummonAutoAbility(action.sourceCard.card)) {
        if (parsed.needsTargetAvatar && action.actorId === meId) {
          setGameState(nextState);
          setPendingAbility({
            sourceCard: action.sourceCard,
            triggerType: 'SUMMON_JUTI',
            targetScope: parsed.targetScope === 'NONE' ? 'ANY_AVATAR' : parsed.targetScope,
            prompt: `ความสามารถเมื่ออัญเชิญของ "${action.sourceCard.card.name}": คลิกเลือก Avatar เป้าหมายบนสนาม`
          });
          return;
        }
        const fallbackTargetId = parsed.needsTargetAvatar
          ? (
              parsed.targetScope === 'OWN_AVATAR'
                ? nextState.players[action.actorId]?.avatarZone[0]?.instanceId
                : parsed.targetScope === 'OPPONENT_AVATAR'
                  ? nextState.playerOrder
                      .filter(id => id !== action.actorId)
                      .flatMap(id => nextState.players[id]?.avatarZone ?? [])[0]?.instanceId
                  : nextState.playerOrder
                      .flatMap(id => nextState.players[id]?.avatarZone ?? [])[0]?.instanceId
            )
          : undefined;
        const ability = executeCardAbility(nextState, action.actorId, action.sourceCard, 'SUMMON_JUTI', fallbackTargetId);
        nextState = appendLogs(ability.state, ability.logs, 'ABILITY', action.actorId);
        noteManualResolutionFromLogs(action.sourceCard, ability.logs, nextState);
      }
    } else if (action?.type === 'RESOLVE_MAGIC') {
      const subtype = effectiveMagicSubtype(action.sourceCard.card);
      if (subtype === 'Land') {
        const currentActor = nextState.players[action.actorId];
        if (currentActor) {
          nextState = {
            ...nextState,
            players: {
              ...nextState.players,
              [action.actorId]: {
                ...currentActor,
                magicZone: currentActor.magicZone.filter(c => c.instanceId !== action.sourceCard.instanceId)
              }
            }
          };
        }
        if (nextState.landMagicZone) {
          const prevOwner = nextState.players[nextState.landMagicZone.ownerId];
          if (prevOwner) {
            const retiredLand: CardInstance = {
              ...nextState.landMagicZone,
              controllerId: prevOwner.id,
              isRested: false,
              layerModifiers: [],
              aiCompiledContinuousEffects: undefined,
              aiActivatedClausesThisTurn: undefined
            };
            nextState.players = {
              ...nextState.players,
              [prevOwner.id]: { ...prevOwner, hell: [...prevOwner.hell, retiredLand] }
            };
          }
        }
        const landInstance: CardInstance = { ...action.sourceCard, controllerId: action.actorId, isFaceUp: true };
        nextState.landMagicZone = landInstance;
        nextState = recomputeContinuousAuras(nextState);
        const actorName = nextState.players[action.actorId]?.name ?? action.actorId;
        const landClassification = classifyCard(action.sourceCard.card);
        if (landClassification.status === 'VERIFIED_WORKING') {
          const res = executeCardAbility(nextState, action.actorId, landInstance, 'LAND_MAGIC');
          nextState = appendLogs(nextState, [
            `🏔️ ${actorName} ร่าย Land Magic "${action.sourceCard.card.name}" ลงใน Land Magic Zone`,
            ...res.logs
          ], 'MAGIC_LAND');
          setGameState(nextState);
          showNotification(`เปิดใช้งาน Land Magic "${action.sourceCard.card.name}"!`);
          return;
        }
        nextState = appendLogs(nextState, [
          `🏔️ ${actorName} ร่าย Land Magic "${action.sourceCard.card.name}" — กำลังลองแก้ผลด้วย AI ก่อนเปิดช่องทางแก้ผลด้วยมือ`
        ], 'MAGIC_LAND');
        setGameState(nextState);
        offerAiResolutionOrManual(landInstance, nextState, landClassification, 'MAGIC_LAND');
        return;
      } else if (subtype === 'Modification') {
        const currentActor = nextState.players[action.actorId];
        const targetAvatar = currentActor?.avatarZone.find(a => a.instanceId === action.targetAvatarId);
        if (!currentActor || !targetAvatar || !checkModificationEquip(action.sourceCard.card, targetAvatar.card, targetAvatar, action.actorId).legal) {
          nextState = sendResolvedMagicToHell(nextState, action.actorId, action.sourceCard);
          nextState = appendLogs(nextState, [`${action.sourceCard.card.name}: ไม่มี Avatar เป้าหมายที่สวมใส่ได้ — ส่งการ์ดลงนรก`], 'EQUIP', action.actorId);
          setGameState(nextState);
          return;
        }
        const attachedMod: CardInstance = { ...action.sourceCard, controllerId: action.actorId, isFaceUp: true };
        nextState = {
          ...nextState,
          players: {
            ...nextState.players,
            [action.actorId]: {
              ...currentActor,
              magicZone: currentActor.magicZone.filter(c => c.instanceId !== action.sourceCard.instanceId),
              avatarZone: currentActor.avatarZone.map(a =>
                a.instanceId === targetAvatar.instanceId
                  ? { ...a, attachedInstances: [...(a.attachedInstances || []), attachedMod] }
                  : a)
            }
          }
        };
        nextState = recomputeContinuousAuras(nextState);
        nextState = appendLogs(nextState, [`🛡️ สวมใส่ "${action.sourceCard.card.name}" ให้กับ "${targetAvatar.card.name}"`], 'EQUIP', action.actorId);
        const modPlayedEvent: GameEvent = {
          type: 'MAGIC_PLAYED',
          instanceId: attachedMod.instanceId,
          playerId: action.actorId,
          subtype: 'Modification',
          cardName: attachedMod.card.name,
          eventId: `${nextState.id}:${nextState.gameEvents?.length ?? 0}:mod-equip:${attachedMod.instanceId}`
        };
        nextState = appendGameEvents(nextState, [modPlayedEvent]);
        nextState = dispatchTriggersForEvent(nextState, modPlayedEvent);
        setGameState(nextState);
        const modClassification = classifyCard(action.sourceCard.card);
        if (activeRuleMode === 'HYBRID' && action.actorId === meId && modClassification.status !== 'VERIFIED_WORKING' && shouldAttemptAiResolution(action.sourceCard.card)) {
          offerAiResolutionOrManual(attachedMod, nextState, modClassification, 'EQUIP');
        } else {
          showNotification(`สวมใส่ "${action.sourceCard.card.name}" สำเร็จ!`);
        }
        return;
      }
      const magicClassification = classifyCard(action.sourceCard.card);
      if (
        activeRuleMode === 'HYBRID' &&
        action.actorId === meId &&
        magicClassification.status !== 'VERIFIED_WORKING' &&
        shouldAttemptAiResolution(action.sourceCard.card)
      ) {
        nextState = appendLogs(nextState, [`✨ ร่าย Magic "${action.sourceCard.card.name}" — กำลังแปลความสามารถด้วย AI`], 'MAGIC', action.actorId);
        setGameState(nextState);
        offerAiResolutionOrManual(action.sourceCard, nextState, magicClassification, 'MAGIC', {
          finalizeMagicCast: true
        });
        return;
      }
      const ability = executeCardAbility(nextState, action.actorId, action.sourceCard, 'MAGIC_CAST', action.targetAvatarId);
      nextState = appendLogs(ability.state, ability.logs, 'MAGIC', action.actorId);
      // Same Rulebook cleanup as the direct cast path: resolved Magic goes to Hell
      // unless held in Limbo while a modal/Hell/Deck choice resolves.
      if (
        !nextState.pendingModalChoice &&
        !nextState.pendingHellChoice &&
        !nextState.pendingDeckChoice &&
        !nextState.pendingDeckSearchVerification
      ) {
        nextState = finalizeResolvedMagic(nextState, action.actorId, action.sourceCard);
      }
      noteManualResolutionFromLogs(action.sourceCard, ability.logs, nextState);
    } else if (action?.type === 'RESOLVE_ABILITY') {
      if (action.abilityTrigger === 'AI_ACTIVATE') {
        const peek = peekRuntimeCompileStatus(action.sourceCard.card);
        if (peek.ast) {
          const exec = executeAstClause(nextState, peek.ast, action.abilityIndex ?? 0, {
            actorId: action.actorId,
            sourceInstanceId: action.sourceCard.instanceId,
            sourceCardType: action.sourceCard.card.type,
            ...(action.costInstanceIds?.length ? { costInstanceIds: action.costInstanceIds } : {}),
            ...(action.targetInstanceIds?.length ? { selectedTargetIds: action.targetInstanceIds } : {}),
            ...(action.selectedModalOptionIndex !== undefined
              ? { selectedModalOptionIndex: action.selectedModalOptionIndex }
              : {})
          });
          if (exec.ok) {
            nextState = appendLogs(exec.state, [`AI สั่งใช้ความสามารถของ "${action.sourceCard.card.name}" สำเร็จตาม Rule Book 3.2`], 'ABILITY', action.actorId);
            if (exec.state.pendingModalChoice) {
              showNotification(`สั่งใช้ "${action.sourceCard.card.name}" สำเร็จ — รอฝ่ายตรงข้ามเลือกการ์ดแสดง`);
            } else if (exec.state.pendingHandReveal?.viewerId === meId) {
              showNotification(`สั่งใช้ "${action.sourceCard.card.name}" สำเร็จ — ฝ่ายตรงข้ามแสดงการ์ดไว้บนสุดของ Deck`);
            } else {
              showNotification(`สั่งใช้ความสามารถ "${action.sourceCard.card.name}" สำเร็จ`);
            }
          } else {
            showNotification(exec.reason ?? 'ไม่สามารถสั่งใช้ความสามารถได้ (All-or-Nothing)');
          }
        } else {
          setGameState(nextState);
          void attemptActivatedClauseExecution(nextState, action.sourceCard, action.abilityIndex ?? 0, {
            actorId: action.actorId,
            costInstanceIds: action.costInstanceIds,
            selectedTargetIds: action.targetInstanceIds,
            ...(action.selectedModalOptionIndex !== undefined
              ? { selectedModalOptionIndex: action.selectedModalOptionIndex }
              : {})
          }).then(outcome => {
            if (outcome.outcome === 'EXECUTED') {
              setGameState(current => appendLogs(outcome.state, outcome.logs, 'ABILITY', action.actorId));
              showNotification(`AI แก้ผล "${action.sourceCard.card.name}" สำเร็จ`);
            } else if (outcome.outcome === 'UNAVAILABLE') {
              showNotification(outcome.reason);
            } else if (outcome.outcome === 'MANUAL') {
              showNotification(outcome.reason);
              setManualResolution({
                instanceId: action.sourceCard.instanceId,
                card: action.sourceCard.card,
                status: classifyCard(action.sourceCard.card).status === 'AMBIGUOUS' ? 'AMBIGUOUS' : 'UNSUPPORTED',
                fallbackReason: outcome.reason
              });
            }
          });
          return;
        }
      } else if (action.abilityTrigger === 'CARD_TEXT_ACTIVATE') {
        const outcome = runEngineActivatedAbility(
          nextState,
          action.actorId,
          action.sourceCard,
          action.abilityIndex ?? 0,
          {
            costInstanceIds: action.costInstanceIds,
            targetInstanceIds: action.targetInstanceIds
          }
        );
        if (!outcome.ok) {
          showNotification(outcome.reason ?? 'ไม่สามารถสั่งใช้ความสามารถได้');
        }
        if (outcome.handledPrompt) return;
        if (outcome.ok) {
          showNotification(`สั่งใช้ความสามารถ "${action.sourceCard.nameOverride ?? action.sourceCard.card.name}" สำเร็จ`);
        }
        nextState = outcome.state;
      } else {
        const ability = executeCardAbility(nextState, action.actorId, action.sourceCard, action.abilityTrigger);
        nextState = appendLogs(ability.state, ability.logs, 'ABILITY', action.actorId);
        noteManualResolutionFromLogs(action.sourceCard, ability.logs, nextState);
      }
    } else if (action?.type === 'RESOLVE_COMBAT') {
      const result = resolveCombatAction(
        nextState,
        action.actorId,
        action.targetPlayerId,
        action.sourceCard.instanceId,
        action.targetAvatarId,
        action.checkedAvatarIds ?? []
      );
      setGameState(result.state);
      setSelectedAttackerId(null);
      setAttackCommittedId(null);
      setPendingHelperInstanceId(null);
      if (result.events.length > 0 || !result.state.reactionWindow) {
        showNotification(result.events[result.events.length - 1] ?? 'การต่อสู้สิ้นสุดลง');
      }
      return;
    } else if (action?.type === 'RESOLVE_LIFE_ATTACK') {
      if (!nextState.battleContext || nextState.battleContext.targetType !== 'LIFE') {
        setGameState(nextState);
        setSelectedAttackerId(null);
        setAttackCommittedId(null);
        setPendingHelperInstanceId(null);
        return;
      }
      const battle = resolveDeclaredBattle(nextState);
      if (!battle.ok) {
        setGameState(nextState);
        showNotification(battle.reason ?? 'การโจมตี LIFE ไม่สำเร็จ');
        return;
      }
      let resolvedState = appendLogs(battle.state, battle.events, 'ATTACK_LIFE', action.actorId);
      const isGameOver = battle.events.some(event => event.includes('lost the game'));
      if (isGameOver) {
        if (resolvedState.mode === 'AD_MUA') {
          const elimination = eliminatePlayer(resolvedState, action.targetPlayerId, 'LIFE หมดและถูกกำจัดออกจากเกม (การ์ดทั้งหมดถูกนำออกจากเกม)');
          resolvedState = elimination.state;
          if (elimination.winnerId) setWinnerName(resolvedState.players[elimination.winnerId].name);
        } else {
          setWinnerName(resolvedState.players[action.actorId]?.name ?? me.name);
        }
      }
      setGameState(resolvedState);
      setSelectedAttackerId(null);
      setAttackCommittedId(null);
      setPendingHelperInstanceId(null);
      showNotification(battle.events.join(' '));
      return;
    } else if (action?.type === 'START_ATTACK') {
      const attacker = nextState.players[action.actorId]?.avatarZone.find(card => card.instanceId === action.sourceCard.instanceId);
      if (attacker) {
        const atkClassification = classifyCard(attacker.card);
        const atkHints = detectAvatarTriggerHints(attacker.card);
        if (
          activeRuleMode === 'HYBRID' &&
          action.actorId === meId &&
          atkClassification.status !== 'VERIFIED_WORKING' &&
          atkHints.hasOnAttack &&
          shouldAttemptAiResolution(attacker.card)
        ) {
          if (action.actorId === meId) {
            setSelectedAttackerId(attacker.instanceId);
            setAttackCommittedId(attacker.instanceId);
          }
          setGameState(nextState);
          showNotification(`เลือก "${attacker.card.name}" โจมตี! คลิกเป้าหมายฝ่ายตรงข้ามหรือ LIFE`);
          offerAiResolutionOrManual(attacker, nextState, atkClassification, 'ABILITY', {
            triggerEvent: 'ATTACK_DECLARED',
            requireMatchedTrigger: true
          });
          return;
        }
        const parsed = parseCardAbility(attacker.card);
        if (parsed.hasOnAttack) {
          const ability = executeCardAbility(nextState, action.actorId, attacker, 'ON_ATTACK');
          nextState = appendLogs(ability.state, ability.logs, 'ABILITY', action.actorId);
        }
        if (action.actorId === meId) {
          setSelectedAttackerId(attacker.instanceId);
          setAttackCommittedId(attacker.instanceId);
        }
        setGameState(nextState);
        showNotification(`เลือก "${attacker.card.name}" โจมตี! คลิกเป้าหมายฝ่ายตรงข้ามหรือ LIFE`);
      } else {
        // The attacker left the field during its own declaration window (e.g. a
        // React Magic destroyed it): close out the declared battle so no
        // battleContext or END_OF_BATTLE modifier dangles into the next turn.
        const closed = resolveDeclaredBattle(nextState);
        const finalState = closed.ok ? appendLogs(closed.state, closed.events, 'COMBAT', action.actorId) : nextState;
        setSelectedAttackerId(null);
        setAttackCommittedId(null);
        setPendingHelperInstanceId(null);
        setGameState(finalState);
        showNotification(closed.events[closed.events.length - 1] ?? 'การโจมตีสิ้นสุดลง');
      }
      return;
    } else if (action?.type === 'ADVANCE_PHASE') {
      const actorName = nextState.players[action.actorId]?.name ?? 'ผู้เล่น';
      if (action.nextPhase === 'BATTLE' || action.nextPhase === 'END') {
        nextState = appendLogs(
          transitionGamePhase(nextState, action.actorId, action.nextPhase),
          [`${actorName} เข้าสู่ ${action.nextPhase === 'BATTLE' ? 'Battle' : 'End'} Phase`],
          'PHASE_CHANGE',
          action.actorId
        );
        if (action.nextPhase === 'END') {
          setSelectedAttackerId(null);
          setAttackCommittedId(null);
          setPendingHelperInstanceId(null);
        }
      } else if (action.nextPhase === 'DRAW') {
        const activePlayer = nextState.players[action.actorId];
        if (nextState.currentPhase === 'END' && (activePlayer?.hand.length ?? 0) > 7) {
          const discardState = beginEndPhaseDiscard(nextState, action.actorId);
          if (!discardState.ok) return;
          setGameState(discardState.state);
          if (action.actorId === meId) setPendingEndPhaseDiscards(current => current ?? []);
          showNotification(`ผู้เล่นที่กำลังจบเทิร์นต้องเลือก ${(activePlayer?.hand.length ?? 0) - 7} ใบเพื่อทิ้ง`);
          return;
        }
        nextState = finishEndPhaseTurn(nextState);
        const nextPlayerId = nextState.playerOrder[nextState.currentTurnPlayerIndex];
        const nextPlayerName = nextState.players[nextPlayerId]?.name ?? nextPlayerId;
        nextState = appendLogs(nextState, [`จบเทิร์นของ ${actorName} — เริ่มเทิร์นของ ${nextPlayerName}`], 'TURN_CHANGE', action.actorId);
        setGameState(nextState);
        showNotification(`ส่งเทิร์นให้ ${nextPlayerName}`);
        return;
      }
    }
    setGameState(openAvatarSummonedWindowForNewAvatars(state, nextState));
  };

  const handleReactionPass = () => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention)) return;
    const window = gameState.reactionWindow;
    if (!window || window.priorityPlayerId !== meId) return;
    if (link && !isHost) {
      link.send({
        type: 'REACTION_COMMAND',
        command: { kind: 'PASS', playerId: meId, windowId: window.id, expectedRevision: window.revision }
      });
      return;
    }
    const result = passReactionPriority(gameState, meId);
    if ('reason' in result) {
      showNotification(result.reason);
      return;
    }
    const loggedState = result.logs?.length
      ? appendLogs(result.state, result.logs, 'REACTION', meId)
      : result.state;
    if (result.pendingAction) {
      if (!isOnline && aiControlledIds.includes(result.pendingAction.actorId)) {
        const applied = applyAiDeferredAction(loggedState, result.pendingAction, result.pendingAction.actorId);
        if (applied.winnerId) {
          setWinnerName(applied.state.players[applied.winnerId]?.name ?? applied.winnerId);
        }
        setGameState(applied.state);
        if (applied.logs.length > 0) {
          showNotification(applied.logs[applied.logs.length - 1]);
        }
        return;
      }
      showNotification('Chain resolved — ดำเนินการเดิมต่อ');
      finishDeferredReactionAction(loggedState, result.pendingAction);
      return;
    }
    setGameState(openAvatarSummonedWindowForNewAvatars(gameState, loggedState));
  };

  const handleUseReactionCombatKeyword = (helper: CardInstance, keyword: 'สามัคคี' | 'แทงหลัง') => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention)) return;
    const window = gameState.reactionWindow;
    if (!window || window.priorityPlayerId !== meId) return;
    const attackerId = gameState.battleContext?.attackerInstanceId ?? window.trigger.sourceInstanceId ?? window.trigger.targetInstanceId;
    if (!attackerId) return;
    if (link && !isHost) {
      link.send({
        type: 'REACTION_COMMAND',
        command: {
          kind: 'PAY_COMBAT_KEYWORD',
          playerId: meId,
          windowId: window.id,
          expectedRevision: window.revision,
          cardInstanceId: helper.instanceId,
          combatKeyword: keyword
        }
      });
      return;
    }
    const paid = payCombatKeyword(gameState, attackerId, helper.instanceId, keyword);
    if (!paid) {
      showNotification(`ไม่สามารถใช้ ${keyword} จาก "${helper.card.name}" ได้ในขณะนี้`);
      return;
    }
    const bonus = paid.players[meId]?.avatarZone.find(c => c.instanceId === attackerId)?.layerModifiers.at(-1)?.powerMod ?? 0;
    const withRevision: GameState = paid.reactionWindow
      ? { ...paid, reactionWindow: { ...paid.reactionWindow, revision: (paid.reactionWindow.revision ?? 0) + 1 } }
      : paid;
    setGameState(appendLogs(
      withRevision,
      [`"${helper.card.name}" ใช้ ${keyword} และเพิ่ม POWER ${bonus >= 0 ? '+' : ''}${bonus}`],
      'ABILITY',
      meId
    ));
    showNotification(`${keyword}: POWER ${bonus >= 0 ? '+' : ''}${bonus} ให้ตัวโจมตี`);
  };

  const handleReactionCard = (handCard: CardInstance) => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention)) return;
    const eligibility = getReactionEligibility(gameState, meId, handCard.card);
    if (!eligibility.eligible) {
      showNotification(eligibility.reason ?? 'การ์ดนี้ไม่สามารถตอบโต้การกระทำดังกล่าวได้');
      return;
    }
    const window = gameState.reactionWindow;
    if (!window) return;

    const submitBt12065Reaction = (
      card: CardInstance,
      himleinId: string,
      attachmentId: string
    ) => {
      const currentWin = gameState.reactionWindow;
      if (!currentWin) return;
      setPendingBt12065Choice(null);
      if (!isHost && link) {
        link.send({
          type: 'REACTION_COMMAND',
          command: {
            kind: 'PLAY',
            playerId: meId,
            windowId: currentWin.id,
            expectedRevision: currentWin.revision,
            cardInstanceId: card.instanceId,
            targetInstanceId: himleinId,
            costAttachmentId: attachmentId
          }
        });
        setSelectedHandCardId(null);
        return;
      }
      const queued = queueReactionCard(gameState, meId, card.instanceId, himleinId, { costAttachmentId: attachmentId });
      if ('reason' in queued) {
        showNotification(queued.reason);
        return;
      }
      setSelectedHandCardId(null);
      setGameState(appendLogs(
        queued.state,
        [`${card.card.name} วางลงบน Chain — เตรียมเปลี่ยนเป้าหมายการโจมตีมาที่ "ฮิมไลน์"`],
        'REACTION',
        meId
      ));
    };

    const isBt12065 = /เปลี่ยนเป้าหมายการโจมตีมาที่\s*"ฮิมไลน์"\s*แทน/.test(handCard.card.mainEffect ?? '');
    if (isBt12065) {
      const candidates = findBt12065Candidates(gameState, meId);
      if (candidates.length === 0) {
        showNotification('ไม่มี {mod} ที่สวมใส่อยู่บน "ฮิมไลน์" เพื่อนำกลับเข้าใต้ Deck');
        return;
      }
      if (candidates.length === 1) {
        submitBt12065Reaction(handCard, candidates[0].himlein.instanceId, candidates[0].mod.instanceId);
        return;
      }
      setPendingBt12065Choice({ handCard, candidates });
      setSelectedHandCardId(null);
      return;
    }

    const isBt10063 = /ทำลาย\s*Avatar\s*"มะม่วง"\s*ที่เป็น\s*\{Symbol\s+ต้นไม้\}\s*1\s*ใบ/.test(handCard.card.mainEffect ?? '');
    if (isBt10063) {
      const costCandidates = findBt10063CostCandidates(gameState, meId);
      const targetCandidates = findBt10063TargetCandidates(gameState, meId);
      if (costCandidates.length === 0) {
        showNotification('ไม่มี Avatar "มะม่วง" {ต้นไม้} บน Avatar Zone ฝ่ายเราสำหรับทำลายเป็น Cost');
        return;
      }
      if (targetCandidates.length === 0) {
        showNotification('ไม่มีการ์ดบนสนามของฝ่ายตรงข้ามให้ทำลาย');
        return;
      }
      if (costCandidates.length === 1 && targetCandidates.length === 1) {
        const currentWin = gameState.reactionWindow;
        if (!currentWin) return;
        if (!isHost && link) {
          link.send({
            type: 'REACTION_COMMAND',
            command: {
              kind: 'PLAY',
              playerId: meId,
              windowId: currentWin.id,
              expectedRevision: currentWin.revision,
              cardInstanceId: handCard.instanceId,
              targetInstanceId: targetCandidates[0].instanceId,
              costAvatarId: costCandidates[0].instanceId
            }
          });
          setSelectedHandCardId(null);
          return;
        }
        const queued = queueReactionCard(gameState, meId, handCard.instanceId, targetCandidates[0].instanceId, {
          costAvatarId: costCandidates[0].instanceId
        });
        if ('reason' in queued) {
          showNotification(queued.reason);
          return;
        }
        setSelectedHandCardId(null);
        setGameState(appendLogs(
          queued.state,
          [`${handCard.card.name} วางลงบน Chain — ทำลาย "${costCandidates[0].card.name}" เพื่อทำลาย "${targetCandidates[0].card.name}"`],
          'REACTION',
          meId
        ));
        return;
      }
      setPendingBt10063Choice({
        handCard,
        costCandidates,
        targetCandidates,
        selectedCostId: costCandidates[0].instanceId
      });
      setSelectedHandCardId(null);
      return;
    }

    const isBt01042 = /เปลี่ยนการควบคุม\s*Avatar\s*ที่อยู่ในสภาพนอน\s*จากบนสนามอีกฝ่ายมาบนสนามฝ่ายเรา/.test(handCard.card.mainEffect ?? '');
    if (isBt01042) {
      const candidates = findStealableRestedOpponentAvatars(gameState, meId);
      if (candidates.length === 0) {
        showNotification('ไม่มี Avatar ในสภาพนอนของฝ่ายตรงข้ามที่สามารถเปลี่ยนการควบคุมได้');
        return;
      }
      if (candidates.length > 1) {
        setPendingAbility({
          sourceCard: handCard,
          triggerType: 'MAGIC_CAST',
          targetScope: 'OPPONENT_AVATAR',
          prompt: `ตอบโต้ด้วย "${handCard.card.name}": คลิกเลือก Avatar ในสภาพนอนของฝ่ายตรงข้าม 1 ใบ`,
          reaction: true
        });
        setSelectedHandCardId(null);
        return;
      }
      const singleTargetId = candidates[0].instanceId;
      if (!isHost && link) {
        link.send({
          type: 'REACTION_COMMAND',
          command: {
            kind: 'PLAY',
            playerId: meId,
            windowId: window.id,
            expectedRevision: window.revision,
            cardInstanceId: handCard.instanceId,
            targetInstanceId: singleTargetId
          }
        });
        setSelectedHandCardId(null);
        return;
      }
      const queued = queueReactionCard(gameState, meId, handCard.instanceId, singleTargetId);
      if ('reason' in queued) {
        showNotification(queued.reason);
        return;
      }
      setSelectedHandCardId(null);
      setGameState(appendLogs(
        queued.state,
        [`${handCard.card.name} วางลงบน Chain — รอการตอบโต้หรือผ่านสิทธิ์`],
        'REACTION',
        meId
      ));
      return;
    }

    const parsed = parseCardAbility(handCard.card);
    const triggerTargetId = window.trigger.targetInstanceId ?? window.trigger.sourceInstanceId;
    if (!isHost && link) {
      if (parsed.needsTargetAvatar) {
        setPendingAbility({
          sourceCard: handCard,
          triggerType: 'MAGIC_CAST',
          targetScope: parsed.targetScope === 'NONE' ? 'ANY_AVATAR' : parsed.targetScope,
          prompt: `ตอบโต้ด้วย "${handCard.card.name}": คลิกเลือก Avatar เป้าหมาย`,
          reaction: true
        });
        return;
      }
      link.send({
        type: 'REACTION_COMMAND',
        command: {
          kind: 'PLAY',
          playerId: meId,
          windowId: window.id,
          expectedRevision: window.revision,
          cardInstanceId: handCard.instanceId,
          targetInstanceId: triggerTargetId
        }
      });
      setSelectedHandCardId(null);
      return;
    }

    if (parsed.needsTargetAvatar) {
      setPendingAbility({
        sourceCard: handCard,
        triggerType: 'MAGIC_CAST',
        targetScope: parsed.targetScope === 'NONE' ? 'ANY_AVATAR' : parsed.targetScope,
        prompt: `ตอบโต้ด้วย "${handCard.card.name}": คลิกเลือก Avatar เป้าหมาย`,
        reaction: true
      });
      setSelectedHandCardId(null);
      return;
    }
    const queued = queueReactionCard(gameState, meId, handCard.instanceId, triggerTargetId);
    if ('reason' in queued) {
      showNotification(queued.reason);
      return;
    }
    setSelectedHandCardId(null);
    setGameState(appendLogs(
      queued.state,
      [`${handCard.card.name} วางลงบน Chain — รอการตอบโต้หรือผ่านสิทธิ์`],
      'REACTION',
      meId
    ));
  };

  // Phase 1: Draw Phase Action
  const handleDrawPhase = () => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention) || gameState.reactionWindow || !isMyTurn || gameState.currentPhase !== 'DRAW' || winnerName) return;
    // Rule Book 3.2 p.19: the opening-hand Mulligan resolves before the Turn 1 Draw Phase.
    if (gameState.pendingMulliganPlayerId) {
      showNotification(gameState.pendingMulliganPlayerId === meId
        ? 'ต้องเปลี่ยนมือเทิร์นแรก (Mulligan) หรือกดเก็บมือเดิมก่อนจั่ว'
        : `กำลังรอ ${gameState.players[gameState.pendingMulliganPlayerId]?.name ?? 'ผู้เล่น'} เปลี่ยนมือเทิร์นแรก (Mulligan)`);
      return;
    }
    let nextState = recomputeContinuousAuras(executeDrawPhase(gameState));
    const deckOut = eliminateDeckedOutPlayers(nextState, 'การ์ดในเด็คหมดและถูกกำจัดออกจากเกม');
    nextState = deckOut.state;
    if (deckOut.winnerId) {
      setWinnerName(nextState.players[deckOut.winnerId]?.name ?? deckOut.winnerId);
    }
    if (isOnline && !isHost && link) {
      dispatchGuestPlayerAction(
        { kind: 'DRAW_PHASE', actionId: globalThis.crypto.randomUUID(), playerId: meId },
        nextState
      );
    } else {
      setGameState(nextState);
    }
    if (deckOut.eliminatedIds.includes(meId)) {
      showNotification('การ์ดในเด็คหมดแล้ว — คุณถูกกำจัดออกจากเกม');
    } else {
      showNotification('จั่วการ์ดและตื่น Avatar ทั้งหมดแล้ว — เข้าสู่ Main Phase');
    }
  };

  // Tap-the-deck draw: same engine action as the Draw button, plus a card-back
  // flight from the deck zone to the hand fan for tactile feedback.
  const handleDrawAction = () => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention) || gameState.reactionWindow || !isMyTurn || winnerName) return;
    if (gameState.pendingMulliganPlayerId) {
      showNotification(gameState.pendingMulliganPlayerId === meId
        ? 'ต้องเปลี่ยนมือเทิร์นแรก (Mulligan) หรือกดเก็บมือเดิมก่อนจั่ว'
        : `กำลังรอ ${gameState.players[gameState.pendingMulliganPlayerId]?.name ?? 'ผู้เล่น'} เปลี่ยนมือเทิร์นแรก (Mulligan)`);
      return;
    }
    if (gameState.currentPhase !== 'DRAW') {
      showNotification('จั่วการ์ดได้เฉพาะใน Draw Phase เท่านั้น');
      return;
    }
    const deckRect = ownDeckZoneRef.current?.getBoundingClientRect();
    const handRect = handFanRef.current?.getBoundingClientRect();
    if (deckRect && handRect) {
      if (drawFlightTimer.current) clearTimeout(drawFlightTimer.current);
      setDrawFlight({
        key: Date.now(),
        x: deckRect.left + deckRect.width / 2,
        y: deckRect.top + deckRect.height / 2,
        dx: handRect.left + handRect.width / 2 - (deckRect.left + deckRect.width / 2),
        dy: handRect.top + handRect.height / 2 - (deckRect.top + deckRect.height / 2)
      });
      drawFlightTimer.current = setTimeout(() => setDrawFlight(null), 700);
    }
    handleDrawPhase();
  };

  // Rule Book 3.2 p.19: resolve the opening-hand Mulligan for the local player.
  const confirmMulligan = (selectedInstanceIds: string[]) => {
    if (gameState.pendingMulliganPlayerId !== meId) return;
    const result = applyMulligan(gameState, meId, selectedInstanceIds);
    if (!result.ok) {
      showNotification(result.reason ?? 'Mulligan ไม่สำเร็จ');
      return;
    }
    setGameState(result.state);
    setMulliganSelection([]);
    showNotification(result.replacedCount && result.replacedCount > 0
      ? `เปลี่ยนการ์ดตั้งต้น ${result.replacedCount} ใบ — วางท้ายเด็ค จั่วแทน แล้วสับเด็ค`
      : 'เก็บมือเดิม — พร้อมเริ่มเทิร์นแรก');
  };

  const confirmEndPhaseDiscards = () => {
    if (pendingEndPhaseDiscards === null || gameState.pendingEndPhaseDiscardPlayerId !== meId || isSubmittingEndPhaseDiscard) return;
    const expectedRevision = gameState.pendingEndPhaseDiscardRevision;
    if (expectedRevision === undefined) return;
    const commandId = globalThis.crypto.randomUUID();
    if (link && !isHost) {
      setSubmittedDiscardRevision(expectedRevision);
      link.send({
        type: 'END_PHASE_DISCARD',
        command: { playerId: meId, commandId, expectedRevision, selectedInstanceIds: pendingEndPhaseDiscards }
      });
      return;
    }
    const result = discardToHandLimit(gameState, meId, pendingEndPhaseDiscards, expectedRevision, commandId);
    if (!result.ok) {
      showNotification(result.reason ?? 'เลือกการ์ดที่ต้องทิ้งให้ถูกต้อง');
      return;
    }
    setPendingEndPhaseDiscards(null);
    const nextState = finishEndPhaseTurn(result.state);
    const nextPlayerId = nextState.playerOrder[nextState.currentTurnPlayerIndex];
    const nextPlayerName = nextState.players[nextPlayerId]?.name ?? nextPlayerId;
    setGameState(appendLogs(nextState, [`จบเทิร์นของ ${me.name} — เริ่มเทิร์นของ ${nextPlayerName}`], 'TURN_CHANGE', meId));
    showNotification(`ส่งเทิร์นให้ ${nextPlayerName}`);
  };

  const resolveExitChoice = (sourceCardId?: string) => {
    const pending = gameState.pendingExitPrevention;
    if (!pending || pending.preventionPlayerId !== meId || pending.usedActivatedPrevention) return;
    if (link && !isHost) {
      link.send({
        type: 'EXIT_PREVENTION_COMMAND',
        command: {
          kind: sourceCardId ? 'USE_EXIT_PREVENTION' : 'DECLINE_EXIT_PREVENTION',
          playerId: meId,
          commandId: globalThis.crypto.randomUUID(),
          expectedRevision: pending.expectedRevision,
          ...(sourceCardId ? { sourceCardId } : {})
        }
      });
      return;
    }
    const result = sourceCardId
      ? useExitPrevention(gameState, meId, sourceCardId)
      : declineExitPrevention(gameState, meId, pending.expectedRevision);
    if (!result.ok) {
      showNotification(result.reason ?? 'ไม่สามารถดำเนินการป้องกันได้');
      return;
    }
    setGameState(result.state);
  };

  const resolveDestructionReplacementChoice = (substituteInstanceId?: string, wakeTarget?: boolean) => {
    const pending = gameState.pendingDestructionReplacement;
    if (!pending || pending.decisionPlayerId !== meId) return;
    if (link && !isHost) {
      link.send({
        type: 'DESTRUCTION_REPLACEMENT_COMMAND',
        command: {
          kind: substituteInstanceId ? 'USE_DESTRUCTION_REPLACEMENT' : 'DECLINE_DESTRUCTION_REPLACEMENT',
          playerId: meId,
          commandId: globalThis.crypto.randomUUID(),
          expectedRevision: pending.expectedRevision,
          ...(substituteInstanceId ? { substituteInstanceId } : {}),
          ...(wakeTarget !== undefined ? { wakeTarget } : {})
        }
      });
      return;
    }
    const result = resolveDestructionReplacement(
      gameState,
      meId,
      substituteInstanceId
        ? {
            choice: 'SUBSTITUTE',
            substituteInstanceId,
            ...(wakeTarget !== undefined ? { wakeTarget } : {})
          }
        : { choice: 'DECLINE' },
      pending.expectedRevision
    );
    if (!result.ok) {
      showNotification(result.reason ?? 'ไม่สามารถดำเนินการแทนการถูกทำลายได้');
      return;
    }
    setGameState(result.state);
    if (result.reason) showNotification(result.reason);
  };

  // Phase 5: Deck/Hell choice resolution shared by the host command path and local play.
  const finishDeckChoice = (resolved: DeckOperationResult, actorId: string) => {
    if (!resolved.ok) {
      showNotification(resolved.reason ?? 'การเลือกการ์ดไม่สำเร็จ');
      return;
    }
    const wasJutiDeckSummon = Boolean(gameState.pendingDeckChoice?.summonWithJuti);
    const continuation = gameState.pendingChoiceContinuation;
    const beforeAvatarIds = new Set((gameState.players[actorId]?.avatarZone ?? []).map(c => c.instanceId));
    let nextState = recomputeContinuousAuras(resolved.state);
    nextState = appendLogs(nextState, [`${gameState.players[actorId]?.name ?? actorId} เลือกการ์ดเสร็จสิ้น`], 'DECK_CHOICE', actorId);
    const newlySummoned = (nextState.players[actorId]?.avatarZone ?? []).filter(c => !beforeAvatarIds.has(c.instanceId));
    for (const summoned of newlySummoned) {
      const parsed = parseCardAbility(summoned.card);
      if ((wasJutiDeckSummon && parsed.hasJuti) || hasOnSummonAutoAbility(summoned.card)) {
        const jutiRes = executeCardAbility(nextState, actorId, summoned, 'SUMMON_JUTI');
        nextState = appendLogs(recomputeContinuousAuras(jutiRes.state), jutiRes.logs, 'ABILITY', actorId);
      }
    }
    if (!nextState.pendingDeckChoice && continuation?.kind === 'POST_SUMMON_COST_FOLLOWUP' && continuation.deferredSummonJuti) {
      const deferred = continuation.deferredSummonJuti;
      const deferredAvatar = nextState.players[continuation.actorId]?.avatarZone.find(c => c.instanceId === deferred.summonedInstanceId);
      if (deferredAvatar) {
        const jutiRes = executeCardAbility(nextState, continuation.actorId, deferredAvatar, 'SUMMON_JUTI');
        nextState = appendLogs(recomputeContinuousAuras(jutiRes.state), jutiRes.logs, 'ABILITY', continuation.actorId);
      }
    }
    setGameState(openAvatarSummonedWindowForNewAvatars(gameState, nextState));
    setSubmittedChoiceRevision(null);
    if (resolved.winnerId) setWinnerName(nextState.players[resolved.winnerId]?.name ?? resolved.winnerId);
  };

  const submitDeckChoice = (
    selectedInstanceIds: string[],
    options?: { topOrderIds?: string[]; bottomOrderIds?: string[] }
  ) => {
    const pending = gameState.pendingDeckChoice;
    if (!pending || pending.authorizedViewerId !== meId) return;
    if (submittedChoiceRevision === pending.expectedRevision) return;
    const commandId = globalThis.crypto.randomUUID();
    if (link && !isHost) {
      setSubmittedChoiceRevision(pending.expectedRevision);
      link.send({
        type: 'DECK_CHOICE_COMMAND',
        command: {
          playerId: meId,
          commandId,
          expectedRevision: pending.expectedRevision,
          selectedInstanceIds,
          ...(options?.topOrderIds ? { topOrderIds: options.topOrderIds } : {}),
          ...(options?.bottomOrderIds ? { bottomOrderIds: options.bottomOrderIds } : {})
        }
      });
      return;
    }
    const resolved = resolveDeckChoice(gameState, meId, selectedInstanceIds, pending.expectedRevision, {
      commandId,
      ...(options?.topOrderIds ? { topOrderIds: options.topOrderIds } : {}),
      ...(options?.bottomOrderIds ? { bottomOrderIds: options.bottomOrderIds } : {})
    });
    finishDeckChoice(resolved, meId);
  };

  const submitHellChoice = (selectedInstanceIds: string[]) => {
    const pending = gameState.pendingHellChoice;
    if (!pending || pending.authorizedViewerId !== meId) return;
    if (submittedChoiceRevision === pending.expectedRevision) return;
    const commandId = globalThis.crypto.randomUUID();
    if (link && !isHost) {
      setSubmittedChoiceRevision(pending.expectedRevision);
      link.send({
        type: 'HELL_CHOICE_COMMAND',
        command: { playerId: meId, commandId, expectedRevision: pending.expectedRevision, selectedInstanceIds }
      });
      return;
    }
    const resolved = resolveHellChoice(gameState, meId, selectedInstanceIds, pending.expectedRevision, commandId);
    finishDeckChoice(resolved, meId);
  };

  const finishModalChoice = (resolved: ModalChoiceResolution, actorId: string) => {
    if (!resolved.ok) {
      showNotification(('reason' in resolved ? resolved.reason : undefined) ?? 'การเลือกปฏิบัติไม่สำเร็จ');
      return;
    }
    const wasCc02011Juti = gameState.pendingModalChoice?.kind === 'CC02_011';
    const beforeAvatarIds = new Set((gameState.players[actorId]?.avatarZone ?? []).map(c => c.instanceId));
    let nextState = recomputeContinuousAuras(resolved.state);
    nextState = appendLogs(nextState, [`${gameState.players[actorId]?.name ?? actorId} เลือกปฏิบัติเสร็จสิ้น`], 'ABILITY', actorId);
    const newlySummoned = (nextState.players[actorId]?.avatarZone ?? []).filter(c => !beforeAvatarIds.has(c.instanceId));
    for (const summoned of newlySummoned) {
      const parsed = parseCardAbility(summoned.card);
      if ((wasCc02011Juti && parsed.hasJuti) || hasOnSummonAutoAbility(summoned.card)) {
        const jutiRes = executeCardAbility(nextState, actorId, summoned, 'SUMMON_JUTI');
        nextState = appendLogs(recomputeContinuousAuras(jutiRes.state), jutiRes.logs, 'ABILITY', actorId);
        if (nextState.pendingDeckChoice || nextState.pendingHellChoice || nextState.pendingModalChoice) break;
      }
    }
    setGameState(openAvatarSummonedWindowForNewAvatars(gameState, nextState));
    setSubmittedChoiceRevision(null);
  };

  const submitModalChoice = (selectedOptionIndex: number) => {
    const pending = gameState.pendingModalChoice;
    if (!pending || pending.authorizedViewerId !== meId) return;
    if (submittedChoiceRevision === pending.expectedRevision) return;
    const commandId = globalThis.crypto.randomUUID();
    if (link && !isHost) {
      setSubmittedChoiceRevision(pending.expectedRevision);
      link.send({
        type: 'MODAL_CHOICE_COMMAND',
        command: { playerId: meId, commandId, expectedRevision: pending.expectedRevision, selectedOptionIndex }
      });
      return;
    }
    const resolved = resolveModalChoice(gameState, meId, selectedOptionIndex, pending.expectedRevision, commandId);
    finishModalChoice(resolved, meId);
  };

  messageHandlersRef.current = {
    appendLogs,
    finishDeferredReactionAction,
    finishDeckChoice,
    finishModalChoice,
    runEngineActivatedAbility,
    showNotification,
    pushEmoteBubble,
    applyLocalRematchReset
  };

  const submitTopDeckGuess = (declaredGuess: TopDeckGuessType) => {
    const pending = gameState.pendingTopDeckGuess;
    if (!pending || pending.casterPlayerId !== meId || gameState.winnerId) return;
    if (submittedChoiceRevision === pending.expectedRevision) return;
    const commandId = globalThis.crypto.randomUUID();
    if (link && !isHost) {
      setSubmittedChoiceRevision(pending.expectedRevision);
      link.send({
        type: 'TOP_DECK_GUESS_COMMAND',
        command: { playerId: meId, commandId, expectedRevision: pending.expectedRevision, declaredGuess }
      });
      return;
    }
    const resolved = resolveTopDeckGuess(gameState, meId, declaredGuess, pending.expectedRevision, commandId);
    if (!resolved.ok) {
      showNotification(resolved.reason ?? 'ไม่สามารถทายท็อปเด็คได้');
      return;
    }
    const topLog = resolved.logs[0];
    if (topLog) showNotification(topLog);
    setGameState(openAvatarSummonedWindowForNewAvatars(gameState, resolved.state));
    setSubmittedChoiceRevision(null);
  };

  // Phase 5/8: Hybrid manual fallback with anti-cheat opponent approval.
  // Accepts a single action or a Phase 8 multi-step queue resolved with one opponent confirmation.
  const submitManualOverride = (action: ManualOverrideAction | ManualOverrideAction[], context?: ManualOverrideContext) => {
    if (activeRuleMode === 'AUTO_STRICT') return;
    const actions = Array.isArray(action) ? action : [action];
    const commandId = globalThis.crypto.randomUUID();
    if (link && !isHost) {
      link.send({
        type: 'MANUAL_OVERRIDE_COMMAND',
        command: {
          kind: 'SUBMIT_MANUAL_OVERRIDE', playerId: meId, commandId, expectedRevision: gameState.stateRevision ?? 0,
          ...(actions.length === 1 ? { action: actions[0] } : { actions }),
          ...(context ? { context } : {})
        }
      });
      setManualControlsOpen(false);
      return;
    }
    const begun = beginManualOverrideQueue(gameState, meId, actions, context, commandId);
    if (!begun.ok) {
      showNotification(begun.reason ?? 'ส่ง Manual Override ไม่สำเร็จ');
      return;
    }
    if (!link) {
      // Offline match: every AI seat consents automatically so the action applies at once.
      let applied = autoApproveManualOverride(begun.state);
      while (applied.ok && applied.state.pendingManualOverride) {
        const next = autoApproveManualOverride(applied.state);
        if (!next.ok) break;
        applied = next;
      }
      if (applied.ok) {
        setGameState(applied.state);
        // `applied` is only set when the queue actually executed; a cancelled
        // queue (e.g. an illegal step) is logged to the event log instead.
        showNotification(applied.applied ? 'Manual Override ถูกนำไปใช้แล้ว' : 'Manual Override นำไปใช้ไม่สำเร็จ — ดูบันทึกเหตุการณ์');
        setManualControlsOpen(false);
        return;
      }
    }
    setGameState(begun.state);
    setManualControlsOpen(false);
  };

  const respondManualOverride = (approve: boolean) => {
    const pending = gameState.pendingManualOverride;
    if (!pending || pending.actorId === meId) return;
    const commandId = globalThis.crypto.randomUUID();
    if (link && !isHost) {
      link.send({
        type: 'MANUAL_OVERRIDE_COMMAND',
        command: { kind: approve ? 'APPROVE_MANUAL_OVERRIDE' : 'REJECT_MANUAL_OVERRIDE', playerId: meId, commandId, expectedRevision: pending.expectedRevision }
      });
      return;
    }
    const result = approve
      ? approveManualOverride(gameState, meId, commandId)
      : rejectManualOverride(gameState, meId, commandId);
    if (!result.ok) {
      showNotification(result.reason ?? 'ตอบรับ Manual Override ไม่สำเร็จ');
      return;
    }
    setGameState(result.state);
  };

  // Advance Phases & AI Opponent Turn
  const handleNextPhase = () => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention) || gameState.reactionWindow || !isMyTurn || winnerName) return;
    // A declared attack (rested attacker + PENDING target) must be completed:
    // Rulebook 3.2 p.22 note — the attack only ends through resolution or a
    // vanished target, never by leaving the Battle Phase with it half-open.
    if (gameState.currentPhase === 'BATTLE' && gameState.battleContext?.targetType === 'PENDING') {
      showNotification('การโจมตีที่ประกาศแล้วต้องเลือกเป้าหมายให้เสร็จก่อนจบ Battle Phase');
      return;
    }
    if (isOnline && !isHost && link) {
      const actionId = globalThis.crypto.randomUUID();
      if (gameState.currentPhase === 'END' && me.hand.length > 7) {
        dispatchGuestPlayerAction({ kind: 'ADVANCE_PHASE', actionId, playerId: meId });
        showNotification(`กำลังส่งคำสั่งเลือกการ์ดทิ้ง ${me.hand.length - 7} ใบให้โฮสต์ยืนยัน...`);
        return;
      }
      if (gameState.currentPhase === 'MAIN') {
        const phase = nextPhaseAfterMain(gameState, meId);
        const skipsBattle = phase === 'END';
        const skipLog = isAttackLockedInFirstRound
          ? `${me.name} ข้าม Battle Phase ในรอบที่ 1 (โหมดอัดมั่ว)`
          : `${me.name} ข้าม Battle Phase ในเทิร์นแรก`;
        const skipNotice = isAttackLockedInFirstRound
          ? 'โหมดอัดมั่ว: รอบที่ 1 ห้ามโจมตี — ข้าม Battle Phase เข้าสู่ End Phase'
          : 'เทิร์นแรกของผู้เล่นคนแรก — ข้าม Battle Phase เข้าสู่ End Phase';
        const optimistic = appendLogs(
          transitionGamePhase(gameState, meId, phase),
          [skipsBattle ? skipLog : `${me.name} เข้าสู่ Battle Phase`],
          'PHASE_CHANGE'
        );
        dispatchGuestPlayerAction({ kind: 'ADVANCE_PHASE', actionId, playerId: meId }, optimistic);
        showNotification(skipsBattle ? skipNotice : 'เข้าสู่ Battle Phase!');
        return;
      }
      if (gameState.currentPhase === 'BATTLE') {
        setSelectedAttackerId(null);
        setAttackCommittedId(null);
        setPendingHelperInstanceId(null);
        const optimistic = appendLogs(transitionGamePhase(gameState, meId, 'END'), [`${me.name} เข้าสู่ End Phase`], 'PHASE_CHANGE');
        dispatchGuestPlayerAction({ kind: 'ADVANCE_PHASE', actionId, playerId: meId }, optimistic);
        showNotification('เข้าสู่ End Phase!');
        return;
      }
      if (gameState.currentPhase === 'END') {
        const nextState = finishEndPhaseTurn(gameState);
        const nextPlayerId = nextState.playerOrder[nextState.currentTurnPlayerIndex];
        const nextPlayerName = nextState.players[nextPlayerId]?.name ?? nextPlayerId;
        const optimistic = appendLogs(nextState, [`จบเทิร์นของ ${me.name} — เริ่มเทิร์นของ ${nextPlayerName}`], 'TURN_CHANGE');
        dispatchGuestPlayerAction({ kind: 'ADVANCE_PHASE', actionId, playerId: meId }, optimistic);
        showNotification(`ส่งเทิร์นให้ ${nextPlayerName}`);
        return;
      }
    }

    const nextPhase = gameState.currentPhase === 'MAIN'
      ? nextPhaseAfterMain(gameState, meId)
      : gameState.currentPhase === 'BATTLE'
        ? 'END'
        : gameState.currentPhase === 'END'
          ? 'DRAW'
          : null;
    if (nextPhase) {
      const reactionResult = openOnlineAwareReactionWindow(
        gameState,
        { type: 'BEFORE_PHASE_CHANGE', actorId: meId, nextPhase },
        { type: 'ADVANCE_PHASE', actorId: meId, nextPhase }
      );
      if (reactionResult.opened) {
        setGameState(reactionResult.state);
        if (!reactionResult.isGuestHandoff) {
          showNotification('ก่อนเปลี่ยน Phase — เปิด Reaction Window ตามลำดับสิทธิ์');
        }
        return;
      }
    }

    if (gameState.currentPhase === 'END' && me.hand.length > 7) {
      const discardState = beginEndPhaseDiscard(gameState, meId);
      if (!discardState.ok) {
        showNotification(discardState.reason ?? 'เริ่มการเลือกการ์ดทิ้งไม่สำเร็จ');
        return;
      }
      setGameState(discardState.state);
      setPendingEndPhaseDiscards([]);
      showNotification(`เลือกการ์ด ${me.hand.length - 7} ใบเพื่อทิ้งก่อนจบเทิร์น`);
      return;
    }

    if (gameState.currentPhase === 'MAIN') {
      // The button label and this transition share one source of truth: nextPhaseAfterMain().
      const phase = nextPhaseAfterMain(gameState, meId);
      const skipsBattle = phase === 'END';
      const skipLog = isAttackLockedInFirstRound
        ? `${me.name} ข้าม Battle Phase ในรอบที่ 1 (โหมดอัดมั่ว)`
        : `${me.name} ข้าม Battle Phase ในเทิร์นแรก`;
      const skipNotice = isAttackLockedInFirstRound
        ? 'โหมดอัดมั่ว: รอบที่ 1 ห้ามโจมตี — ข้าม Battle Phase เข้าสู่ End Phase'
        : 'เทิร์นแรกของผู้เล่นคนแรก — ข้าม Battle Phase เข้าสู่ End Phase';
      setGameState(prev => appendLogs(
        transitionGamePhase(prev, meId, phase),
        [skipsBattle ? skipLog : `${me.name} เข้าสู่ Battle Phase`],
        'PHASE_CHANGE'
      ));
      showNotification(skipsBattle ? skipNotice : 'เข้าสู่ Battle Phase!');
    } else if (gameState.currentPhase === 'BATTLE') {
      setSelectedAttackerId(null);
      setAttackCommittedId(null);
      setPendingHelperInstanceId(null);
      setGameState(prev => appendLogs(transitionGamePhase(prev, meId, 'END'), [`${me.name} เข้าสู่ End Phase`], 'PHASE_CHANGE'));
      showNotification('เข้าสู่ End Phase!');
    } else if (gameState.currentPhase === 'END') {
      const nextState = finishEndPhaseTurn(gameState);
      const nextPlayerId = nextState.playerOrder[nextState.currentTurnPlayerIndex];
      const nextPlayerName = nextState.players[nextPlayerId]?.name ?? nextPlayerId;
      const loggedState = appendLogs(nextState, [`จบเทิร์นของ ${me.name} — เริ่มเทิร์นของ ${nextPlayerName}`], 'TURN_CHANGE');
      setGameState(loggedState);
      showNotification(`ส่งเทิร์นให้ ${nextPlayerName}`);
    }
  };

  // Automated AI Opponent Turn (Phase A refactor): every AI decision is made by
  // the pure engine driver in src/engine/ai/aiDriver.ts. This component only
  // schedules human-like pauses between driver steps (see the shouldAiAct
  // effect above) and dispatches the states the driver returns.
  const AI_STEP_MIN_MS = 900;
  const AI_STEP_JITTER_MS = 700;

  // Start playing a card from Hand (checks Cost first)
  const handleInitiatePlayCard = (handCard: CardInstance) => {
    if (gameState.pendingEndPhaseDiscardPlayerId) {
      if (isSubmittingEndPhaseDiscard || gameState.pendingEndPhaseDiscardPlayerId !== meId || !me.hand.some(card => card.instanceId === handCard.instanceId)) return;
      const selectedIds = pendingEndPhaseDiscards ?? [];
      if (selectedIds.includes(handCard.instanceId)) {
        setPendingEndPhaseDiscards(selectedIds.filter(id => id !== handCard.instanceId));
      } else {
        const requiredCount = Math.max(0, me.hand.length - 7);
        if (selectedIds.length >= requiredCount) {
          showNotification(`เลือกการ์ดได้ไม่เกิน ${requiredCount} ใบ`);
          return;
        }
        setPendingEndPhaseDiscards([...selectedIds, handCard.instanceId]);
      }
      return;
    }
    if (pendingEndPhaseDiscards !== null) return;
    if (gameState.reactionWindow) {
      if (gameState.reactionWindow.priorityPlayerId === meId) {
        if (!gameState.reactionWindow.pendingReaction) {
          const readyHandAbility = deriveLegalActivatedAbilities(gameState, meId, handCard, 'hand').find(ab => ab.canActivate);
          if (readyHandAbility) {
            startActivateEngineAbility(handCard, readyHandAbility);
            return;
          }
        }
        handleReactionCard(handCard);
      } else {
        setInspectedCard(handCard);
      }
      return;
    }
    if (!isMyTurn || winnerName) {
      setInspectedCard(handCard);
      return;
    }

    // Auto-Strict rooms only allow cards the engine resolves 100% automatically.
    if (activeRuleMode === 'AUTO_STRICT' && classifyCard(handCard.card).status !== 'VERIFIED_WORKING') {
      showNotification('โหมด Auto-Strict: การ์ดนี้ยังไม่รองรับการเล่นอัตโนมัติ');
      return;
    }

    const normalTreatedAsReact = canUseNormalMagicAsReactOnOwnBattle(gameState, meId, handCard.card);
    if (gameState.currentPhase !== 'MAIN' && !normalTreatedAsReact) {
      showNotification('สามารถอัญเชิญหรือใช้การ์ดได้ใน Main Phase (React Magic หรือ Normal ที่ระบุว่าเป็น React ใช้ได้ตามเงื่อนไข)');
      return;
    }

    if (handCard.card.type === 'Avatar' && validateAvatarZone({ avatarZone: [...me.avatarZone, handCard] })) {
      showNotification('Avatar Zone เต็มหรือมีชนิดการ์ดไม่ถูกต้องตามกฎ');
      return;
    }

    if (handCard.card.type === 'Construct') {
      const constructError = me.constructZone.length >= 3
        ? 'Construct Zone เต็มแล้ว (สูงสุด 3 ใบ)'
        : me.constructZone.some(card => card.card.name === handCard.card.name)
          ? 'ห้ามมี Construct ชื่อซ้ำกันใน Zone ของผู้เล่นคนเดียวกัน'
          : null;
      if (constructError) {
        showNotification(constructError);
        return;
      }
    }

    if (handCard.card.type === 'Magic') {
      const subtype = normalTreatedAsReact ? 'React' : effectiveMagicSubtype(handCard.card);
      const restriction = validateMagicPlay(gameState, meId, subtype, normalTreatedAsReact, handCard);
      if (restriction) {
        showNotification(restriction);
        return;
      }
    }

    const cost = getEffectiveCost(gameState, meId, handCard);
    const requiresGemPayment =
      (handCard.card.type === 'Avatar' || handCard.card.type === 'Construct') && cost > 0;

    if (requiresGemPayment) {
      setPendingCost({
        handCard,
        requiredCost: cost,
        selectedDiscardIds: []
      });
    } else {
      finalizePlayCard(handCard, [], cost === 0, normalTreatedAsReact);
    }
  };

  // Phase 6: the confirmation bar is the only path that dispatches a hand action.
  // The dispatch requires an explicit confirmation of the currently selected card
  // (0-Cost cards included) and is guarded against rapid duplicate taps.
  const dispatchConfirmedHandAction = (handCard: CardInstance, kind: HandActionKind) => {
    if (!isExplicitlyConfirmed({ selectedHandCardId }, handCard.instanceId)) return;
    if (!deriveLegalHandActions(gameState, meId, handCard).some(action => action.kind === kind)) {
      showNotification('เอนจินยังไม่อนุญาตการกระทำนี้');
      return;
    }
    const decision = beginDispatch(dispatchGuardRef.current, `hand:${handCard.instanceId}:${kind}`, Date.now());
    dispatchGuardRef.current = decision.guard;
    if (!decision.allowed) return;
    setSelectedHandCardId(null);
    if (kind === 'ACTIVATE_HAND') {
      const ready = deriveLegalActivatedAbilities(gameState, meId, handCard, 'hand').find(a => a.canActivate);
      if (!ready) {
        showNotification('ยังไม่สามารถสั่งใช้ความสามารถจากมือได้');
        return;
      }
      startActivateEngineAbility(handCard, ready);
      return;
    }
    handleInitiatePlayCard(handCard);
  };

  // Places a paid Avatar summon into the chosen Avatar Zone slot (1-based).
  // The Cost Step has already been validated by finalizePlayCard; this performs
  // the Summon step and its After-Summon triggers (Reaction Window / จุติ).
  const performAvatarSummon = (handCard: CardInstance, discardIds: string[], paidCost: boolean, slotIndex: number) => {
    const discardedCards = me.hand.filter(c => discardIds.includes(c.instanceId));
    const remainingHand = me.hand.filter(
      c => c.instanceId !== handCard.instanceId && !discardIds.includes(c.instanceId)
    );
    const parsed = parseCardAbility(handCard.card);
    const placed = insertAvatarAtSlot(me, handCard, slotIndex);
    if (!placed.ok) {
      showNotification(placed.reason ?? 'วาง Avatar ไม่สำเร็จ');
      return;
    }
    let nextState: GameState = { ...gameState };
    const summoned: CardInstance = { ...handCard, isFaceUp: true, isRested: false };
    const updatedMe = {
      ...me,
      hand: remainingHand,
      hell: [...me.hell, ...discardedCards],
      avatarZone: placed.avatarZone.map(card => card.instanceId === handCard.instanceId ? summoned : card),
      summonedAvatarNamesThisTurn: [...(me.summonedAvatarNamesThisTurn ?? []), handCard.card.name]
    };
    nextState.players = { ...nextState.players, [meId]: updatedMe };
    nextState = recomputeContinuousAuras(nextState);
    const summonHook = applySummonCostHooks(nextState, meId, discardedCards, summoned);
    nextState = summonHook.state;
    nextState = appendLogs(
      nextState,
      [
        `${me.name} อัญเชิญ Avatar "${handCard.card.name}" ลงช่องที่ ${slotIndex}${discardedCards.length > 0 ? ` (จ่าย Cost ${discardedCards.length} ใบ)` : ''}`,
        ...summonHook.logs
      ],
      'CARD_SUMMONED'
    );

    const summonClassification = classifyCard(summoned.card);
    const summonHints = detectAvatarTriggerHints(summoned.card);
    const hasAiSummonTrigger =
      activeRuleMode === 'HYBRID' &&
      summonClassification.status !== 'VERIFIED_WORKING' &&
      shouldAttemptAiResolution(summoned.card) &&
      ((paidCost && parsed.hasJuti) || summonHints.hasOnSummon || parsed.hasContinuous);

    const hasSummonTrigger = (paidCost && parsed.hasJuti) || hasOnSummonAutoAbility(summoned.card);

    // Online Guest authoritative forward: Host validates GEM/slot, runs Smart Auto-Pass
    // canonically, and replies with versioned SYNC + lastAppliedActionId so the Avatar
    // stays on board and never bounces back to Hand.
    if (isOnline && !isHost && link && !hasAiSummonTrigger) {
      let optimisticState = nextState;
      if (optimisticState.pendingDeckChoice && hasSummonTrigger && !parsed.needsTargetAvatar) {
        const existingCont = optimisticState.pendingChoiceContinuation;
        optimisticState = {
          ...optimisticState,
          pendingChoiceContinuation: existingCont?.kind === 'POST_SUMMON_COST_FOLLOWUP'
            ? {
                ...existingCont,
                deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost }
              }
            : {
                kind: 'POST_SUMMON_COST_FOLLOWUP',
                actorId: meId,
                playerId: meId,
                deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost }
              }
        };
      }
      dispatchGuestPlayerAction(
        {
          kind: 'SUMMON_AVATAR',
          actionId: globalThis.crypto.randomUUID(),
          playerId: meId,
          cardInstanceId: handCard.instanceId,
          discardInstanceIds: discardIds,
          slotIndex,
          paidCost
        },
        optimisticState
      );
      if (hasSummonTrigger && parsed.needsTargetAvatar && !optimisticState.pendingDeckChoice) {
        setPendingAbility({
          sourceCard: summoned,
          triggerType: 'SUMMON_JUTI',
          targetScope: parsed.targetScope === 'NONE' ? 'ANY_AVATAR' : parsed.targetScope,
          prompt: `ความสามารถเมื่ออัญเชิญของ "${summoned.card.name}": คลิกเลือก Avatar เป้าหมายบนสนาม`
        });
        showNotification(`เลือก Avatar เป้าหมายสำหรับความสามารถของ "${summoned.card.name}"`);
      } else {
        showNotification(`อัญเชิญ "${handCard.card.name}" สำเร็จ!`);
      }
      return;
    }

    if (nextState.pendingDeckChoice && hasSummonTrigger && !parsed.needsTargetAvatar) {
      const existingCont = nextState.pendingChoiceContinuation;
      nextState = {
        ...nextState,
        pendingChoiceContinuation: existingCont?.kind === 'POST_SUMMON_COST_FOLLOWUP'
          ? {
              ...existingCont,
              deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost }
            }
          : {
              kind: 'POST_SUMMON_COST_FOLLOWUP',
              actorId: meId,
              playerId: meId,
              deferredSummonJuti: { summonedInstanceId: summoned.instanceId, paidCost }
            }
      };
      setGameState(nextState);
      showNotification(`อัญเชิญ "${handCard.card.name}" — กรุณาเลือกผลของการ์ด Cost ก่อน`);
      return;
    }
    const summonWindow = openOnlineAwareReactionWindow(
      nextState,
      {
        type: 'AVATAR_SUMMONED',
        actorId: meId,
        targetInstanceId: summoned.instanceId,
        targetCardName: summoned.card.name,
        sourceCardName: summoned.card.name
      },
      hasSummonTrigger || hasAiSummonTrigger
        ? { type: 'SUMMON_JUTI', actorId: meId, sourceCard: summoned, paidCost }
        : undefined
    );
    if (summonWindow.opened) {
      setGameState(summonWindow.state);
      if (!summonWindow.isGuestHandoff) {
        showNotification(`อัญเชิญ "${summoned.card.name}" — เปิด Reaction Window ให้ผู้เล่นตามลำดับสิทธิ์`);
      }
      return;
    }

    if (hasAiSummonTrigger) {
      setGameState(nextState);
      showNotification(`อัญเชิญ "${handCard.card.name}" สำเร็จ!`);
      offerAiResolutionOrManual(summoned, nextState, summonClassification, 'ABILITY', {
        triggerEvent: 'AVATAR_SUMMONED',
        includeJuti: paidCost
      });
      return;
    }

    // Trigger จุติ (when Cost paid) or automatic on-summon abilities (e.g. เมื่อการ์ดใบนี้ถูกอัญเชิญ)
    if (hasSummonTrigger) {
      if (parsed.needsTargetAvatar) {
        setGameState(nextState);
        setPendingAbility({
          sourceCard: summoned,
          triggerType: 'SUMMON_JUTI',
          targetScope: parsed.targetScope === 'NONE' ? 'ANY_AVATAR' : parsed.targetScope,
          prompt: `ความสามารถเมื่ออัญเชิญของ "${summoned.card.name}": คลิกเลือก Avatar เป้าหมายบนสนาม`
        });
        showNotification(`เลือก Avatar เป้าหมายสำหรับความสามารถของ "${summoned.card.name}"`);
        return;
      } else {
        const res = executeCardAbility(nextState, meId, summoned, 'SUMMON_JUTI');
        nextState = appendLogs(res.state, res.logs, 'ABILITY');
        noteManualResolutionFromLogs(summoned, res.logs, nextState);
      }
    }

    setGameState(nextState);
    showNotification(`อัญเชิญ "${handCard.card.name}" สำเร็จ!`);
  };

  // Finalize playing a card only after its Cost Step has been successfully completed.
  const finalizePlayCard = (handCard: CardInstance, discardIds: string[], paidCost: boolean, playAsReact = false) => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention) || gameState.reactionWindow || !isMyTurn || winnerName) return;
    const isReactPlay = handCard.card.type === 'Magic' && (playAsReact || effectiveMagicSubtype(handCard.card) === 'React');
    if (gameState.currentPhase !== 'MAIN' && !isReactPlay) {
      showNotification('การ์ดนี้เล่นได้เฉพาะใน Main Phase');
      return;
    }
    const requiredCost = getEffectiveCost(gameState, meId, handCard);
    const requiresGemPayment =
      (handCard.card.type === 'Avatar' || handCard.card.type === 'Construct') && requiredCost > 0;

    // Rule Book 3.2 p.6: a covering selection is resolved to its minimal legal
    // payment — unnecessary GEM cards are trimmed back to hand, never discarded.
    const gemValidation = requiresGemPayment && paidCost
      ? validateGemPayment(me.hand, handCard, discardIds, requiredCost, {
        colorlessGemInstanceIds: getColorlessGemInstanceIds(gameState, meId, me.hand)
      })
      : null;
    if (
      (requiresGemPayment && (!paidCost || !gemValidation?.valid)) ||
      (!requiresGemPayment && discardIds.length > 0)
    ) {
      showNotification('เลือก GEM ที่ถูกต้องและเพียงพอก่อนยืนยัน Cost');
      return;
    }
    const effectiveDiscardIds = gemValidation?.effectiveSelectedIds ?? discardIds;

    if (handCard.card.type === 'Construct') {
      if (me.constructZone.length >= 3 || me.constructZone.some(card => card.card.name === handCard.card.name)) {
        showNotification(me.constructZone.length >= 3
          ? 'Construct Zone เต็มแล้ว (สูงสุด 3 ใบ)'
          : 'ห้ามมี Construct ชื่อซ้ำกันใน Zone ของผู้เล่นคนเดียวกัน');
        return;
      }
    }

    setPendingCost(null);
    const discardedCards = me.hand.filter(c => effectiveDiscardIds.includes(c.instanceId));
    const remainingHand = me.hand.filter(
      c => c.instanceId !== handCard.instanceId && !effectiveDiscardIds.includes(c.instanceId)
    );

    // Phase 6: the hybrid pipeline still resolves the card automatically here; the
    // manual fallback is offered later, only if the engine reports it could not
    // resolve the printed effect (see noteManualResolutionFromLogs).

    const parsed = parseCardAbility(handCard.card);
    let nextState: GameState = { ...gameState };
    const updatedMe = { ...me, hand: remainingHand, hell: [...me.hell, ...discardedCards] };

    if (handCard.card.type === 'Avatar') {
      // Rule Book 3.2: the summoning player chooses the Avatar Zone slot
      // (1..4, or 1..6 while Tokens are active). With exactly one legal slot
      // the summon proceeds directly; otherwise the slot chooser opens first.
      const legalSlots = deriveLegalSummonSlots(gameState, meId, handCard);
      if (legalSlots.length > 1) {
        setPendingSummonSlot({ handCard, discardIds: effectiveDiscardIds, paidCost });
        return;
      }
      return performAvatarSummon(handCard, effectiveDiscardIds, paidCost, legalSlots[0] ?? me.avatarZone.length + 1);
    }

    if (handCard.card.type === 'Construct') {
      const movement = moveCardBetweenZones(gameState, {
        instanceId: handCard.instanceId,
        actorId: meId,
        destination: 'constructZone',
        destinationPlayerId: meId
      });
      if (!movement.ok) {
        showNotification(movement.reason ?? 'วาง Construct ไม่สำเร็จ');
        return;
      }
      const movedPlayer = movement.state.players[meId];
      nextState = {
        ...movement.state,
        players: {
          ...movement.state.players,
          [meId]: { ...movedPlayer, hand: remainingHand, hell: [...me.hell, ...discardedCards] }
        }
      };
      nextState = recomputeContinuousAuras(nextState);
      const enteredEvent = [...(nextState.gameEvents ?? [])].reverse().find(
        entry => entry.event.type === 'CONSTRUCT_ENTERED' && entry.event.instanceId === handCard.instanceId
      )?.event;
      if (enteredEvent) {
        nextState = dispatchTriggersForEvent(nextState, enteredEvent);
      }
      nextState = appendLogs(nextState, [`${me.name} วาง Construct "${handCard.card.name}" ลงใน Construct Zone`], 'CONSTRUCT');
      const placedConstruct = nextState.players[meId]?.constructZone.find(c => c.instanceId === handCard.instanceId);
      const constructClassification = classifyCard(handCard.card);
      const needsAiConstruct = activeRuleMode === 'HYBRID' && Boolean(placedConstruct) && shouldAttemptAiResolution(handCard.card);
      if (isOnline && !isHost && link && !needsAiConstruct) {
        dispatchGuestPlayerAction(
          {
            kind: 'PLAY_CONSTRUCT',
            actionId: globalThis.crypto.randomUUID(),
            playerId: meId,
            cardInstanceId: handCard.instanceId,
            discardInstanceIds: effectiveDiscardIds,
            paidCost
          },
          nextState
        );
        showNotification(`วาง Construct "${handCard.card.name}" สำเร็จ!`);
        return;
      }
      setGameState(nextState);
      if (needsAiConstruct && placedConstruct) {
        offerAiResolutionOrManual(placedConstruct, nextState, constructClassification, 'CONSTRUCT');
      } else {
        showNotification(`วาง Construct "${handCard.card.name}" สำเร็จ!`);
      }
      return;
    }

    if (handCard.card.type === 'Magic') {
      const subtype = playAsReact ? 'React' : effectiveMagicSubtype(handCard.card);
      const restriction = validateMagicPlay(gameState, meId, subtype, playAsReact, handCard);
      if (restriction) {
        showNotification(restriction);
        return;
      }
      const magicUsage = recordMagicTypeUsage(updatedMe, subtype, handCard);
      updatedMe.usedMagicTypesThisTurn = magicUsage.usedMagicTypesThisTurn;
      updatedMe.extraNormalMagicUsesThisTurn = magicUsage.extraNormalMagicUsesThisTurn;
      if (subtype === 'React') {
        updatedMe.reactMagicBudget = {
          ...updatedMe.reactMagicBudget,
          ownTurnRemaining: Math.max(0, updatedMe.reactMagicBudget.ownTurnRemaining - 1)
        };
      }

      if (subtype === 'Land') {
        const stagedMagic: CardInstance = { ...handCard, controllerId: meId, isFaceUp: true };
        const stagedMe = { ...updatedMe, magicZone: [...updatedMe.magicZone, stagedMagic] };
        const stagedState: GameState = { ...nextState, players: { ...nextState.players, [meId]: stagedMe } };
        const magicWindow = openOnlineAwareReactionWindow(
          stagedState,
          {
            type: 'MAGIC_PLAYED',
            actorId: meId,
            sourceCardName: handCard.card.name,
            sourceInstanceId: handCard.instanceId
          },
          { type: 'RESOLVE_MAGIC', actorId: meId, sourceCard: stagedMagic }
        );
        if (magicWindow.opened) {
          setGameState(magicWindow.state);
          if (!magicWindow.isGuestHandoff) {
            showNotification(`ร่าย "${handCard.card.name}" — เปิด Reaction Window ก่อนออกผล`);
          }
          return;
        }
        // Replace previous Land Magic and strip transient field/AI flags before returning to Hell.
        if (nextState.landMagicZone) {
          const prevOwner = nextState.players[nextState.landMagicZone.ownerId];
          if (prevOwner) {
            const retiredLand: CardInstance = {
              ...nextState.landMagicZone,
              controllerId: prevOwner.id,
              isRested: false,
              layerModifiers: [],
              aiCompiledContinuousEffects: undefined,
              aiActivatedClausesThisTurn: undefined
            };
            nextState.players = {
              ...nextState.players,
              [prevOwner.id]: { ...prevOwner, hell: [...prevOwner.hell, retiredLand] }
            };
          }
        }
        const landInstance: CardInstance = { ...handCard, controllerId: meId, isFaceUp: true };
        nextState.landMagicZone = landInstance;
        nextState.players = { ...nextState.players, [meId]: updatedMe };
        nextState = recomputeContinuousAuras(nextState);
        const landClassification = classifyCard(handCard.card);
        if (landClassification.status === 'VERIFIED_WORKING') {
          // VERIFIED_WORKING Land Magic executes in the engine: registered
          // continuous hooks announce their live aura, other verified effects run.
          const res = executeCardAbility(nextState, meId, landInstance, 'LAND_MAGIC');
          nextState = appendLogs(nextState, [
            `🏔️ ${me.name} ร่าย Land Magic "${handCard.card.name}" ลงใน Land Magic Zone`,
            ...res.logs
          ], 'MAGIC_LAND');
          setGameState(nextState);
          showNotification(`เปิดใช้งาน Land Magic "${handCard.card.name}"!`);
          return;
        }
        // UNSUPPORTED / AMBIGUOUS Land Magic: Phase 9.5 first attempts the AI
        // runtime fallback (continuous registration for Land auras); on any
        // failure it opens the Phase 8 Universal Manual Effect Resolver.
        nextState = appendLogs(nextState, [
          `🏔️ ${me.name} ร่าย Land Magic "${handCard.card.name}" — กำลังลองแก้ผลด้วย AI ก่อนเปิดช่องทางแก้ผลด้วยมือ`
        ], 'MAGIC_LAND');
        setGameState(nextState);
        offerAiResolutionOrManual(landInstance, nextState, landClassification, 'MAGIC_LAND');
        return;
      }

      if (subtype === 'Modification') {
        if (me.avatarZone.length === 0) {
          showNotification('ต้องมี Avatar บนสนามก่อนจึงจะสวมใส่ Modification Magic ได้');
          return;
        }
        const legalTargets = me.avatarZone.filter(av => checkModificationEquip(handCard.card, av.card, av, meId).legal);
        if (legalTargets.length === 0) {
          const sampleReason = checkModificationEquip(handCard.card, me.avatarZone[0].card, me.avatarZone[0], meId).reason;
          showNotification(sampleReason ?? `ไม่มี Avatar ที่สามารถสวมใส่ "${handCard.card.name}" ได้`);
          return;
        }
        // Validate-before-commit: keep the Modification Magic in hand until the player selects a target Avatar.
        setPendingAbility({
          sourceCard: handCard,
          triggerType: 'EQUIP_MODIFICATION',
          targetScope: 'OWN_AVATAR',
          prompt: `เลือก Avatar ฝ่ายเราเพื่อสวมใส่ "${handCard.card.name}"`
        });
        showNotification(`คลิกเลือก Avatar ของคุณเพื่อสวมใส่ "${handCard.card.name}"`);
        return;
      }

      // Normal or React Magic: Put in Magic Zone (or Hell) before resolving its effect.
      updatedMe.magicZone = [...updatedMe.magicZone, { ...handCard, isFaceUp: true }];
      nextState.players = { ...nextState.players, [meId]: updatedMe };

      const magicClassification = classifyCard(handCard.card);
      const isAiMagic =
        activeRuleMode === 'HYBRID' &&
        magicClassification.status !== 'VERIFIED_WORKING' &&
        shouldAttemptAiResolution(handCard.card);

      if (subtype !== 'React' && (isAiMagic || !parsed.needsTargetAvatar)) {
        const magicWindow = openOnlineAwareReactionWindow(
          nextState,
          {
            type: 'MAGIC_PLAYED',
            actorId: meId,
            sourceCardName: handCard.card.name,
            sourceInstanceId: handCard.instanceId
          },
          { type: 'RESOLVE_MAGIC', actorId: meId, sourceCard: handCard }
        );
        if (magicWindow.opened) {
          setGameState(magicWindow.state);
          if (!magicWindow.isGuestHandoff) {
            showNotification(`ร่าย "${handCard.card.name}" — เปิด Reaction Window ก่อนออกผล`);
          }
          return;
        }
      }

      if (isAiMagic) {
        nextState = appendLogs(nextState, [`✨ ร่าย Magic "${handCard.card.name}" — กำลังแปลความสามารถด้วย AI`], 'MAGIC');
        setGameState(nextState);
        offerAiResolutionOrManual(handCard, nextState, magicClassification, 'MAGIC', {
          finalizeMagicCast: true
        });
        return;
      }

      if (parsed.needsTargetAvatar) {
        setGameState(nextState);
        setPendingAbility({
          sourceCard: handCard,
          triggerType: 'MAGIC_CAST',
          targetScope: parsed.targetScope === 'NONE' ? 'ANY_AVATAR' : parsed.targetScope,
          prompt: `ร่าย "${handCard.card.name}": คลิกเลือก Avatar เป้าหมายบนสนาม`
        });
        showNotification(`เลือก Avatar เป้าหมายสำหรับ "${handCard.card.name}"`);
        return;
      } else {
        const res = executeCardAbility(nextState, meId, handCard, 'MAGIC_CAST');
        nextState = appendLogs(res.state, [`✨ ร่าย Magic "${handCard.card.name}"`, ...res.logs], 'MAGIC');
        // Rulebook "Normal Magic": once the effect resolves, the card leaves the
        // Magic Zone for Hell unless held in Limbo while a choice modal resolves.
        if (
          !nextState.pendingModalChoice &&
          !nextState.pendingHellChoice &&
          !nextState.pendingDeckChoice &&
          !nextState.pendingDeckSearchVerification
        ) {
          nextState = finalizeResolvedMagic(nextState, meId, handCard);
        }
        noteManualResolutionFromLogs(handCard, res.logs, nextState);
        setGameState(openAvatarSummonedWindowForNewAvatars(gameState, nextState));
        showNotification(res.logs[0] || `ร่าย "${handCard.card.name}" สำเร็จ!`);
        return;
      }
    }
  };

  // Handle clicking an Avatar on the field (for Ability Target OR Combat)
  // Standardized attack flow: the "ประกาศโจมตี" button is the ONLY way to declare
  // an attack. It dispatches the single engine declaration action (declareAttack),
  // which rests the Avatar, takes the Layer 3 Snapshot and opens the declaration
  // Reaction Window; target selection happens strictly afterwards.
  const confirmDeclareAttack = (avatar: CardInstance) => {
    if (selectedAttackerId !== avatar.instanceId) return;
    if (!deriveLegalAvatarActions(gameState, meId, avatar).some(action => action.kind === 'DECLARE_ATTACK')) {
      showNotification('เอนจินยังไม่อนุญาตให้ Avatar นี้โจมตีในขณะนี้');
      return;
    }
    const decision = beginDispatch(dispatchGuardRef.current, `attack:${avatar.instanceId}`, Date.now());
    dispatchGuardRef.current = decision.guard;
    if (!decision.allowed) return;

    const declared = declareAttack(gameState, avatar.instanceId);
    if (!declared) {
      showNotification('เอนจินยังไม่อนุญาตให้ Avatar นี้โจมตีในขณะนี้');
      return;
    }
    setAttackCommittedId(avatar.instanceId);
    triggerAttackLunge(avatar.instanceId, meId, undefined, true);

    const attackWindow = openOnlineAwareReactionWindow(
      declared,
      {
        type: 'ATTACK_DECLARED',
        actorId: meId,
        sourceInstanceId: avatar.instanceId,
        targetInstanceId: avatar.instanceId,
        targetCardName: avatar.card.name,
        sourceCardName: avatar.card.name
      },
      { type: 'START_ATTACK', actorId: meId, sourceCard: avatar }
    );
    if (attackWindow.opened || declared.reactionWindow) {
      setGameState(attackWindow.state);
      if (!attackWindow.isGuestHandoff) {
        showNotification(
          attackWindow.state.reactionWindow?.priorityPlayerId === meId
            ? `ประกาศโจมตีด้วย "${avatar.card.name}" — ถึงจังหวะใช้สามัคคีหรือตอบโต้ของคุณ`
            : `ประกาศโจมตีด้วย "${avatar.card.name}" — เปิดจังหวะตอบโต้ให้คู่แข่ง`
        );
      }
      return;
    }

    // Trigger "เมื่อโจมตี" (ON_ATTACK) after the confirmed declaration; the Layer 3
    // Snapshot was already taken by declareAttack, so ability POWER gains land on top.
    let nextState: GameState = declared;
    const atkClassification = classifyCard(avatar.card);
    const atkHints = detectAvatarTriggerHints(avatar.card);
    if (
      activeRuleMode === 'HYBRID' &&
      atkClassification.status !== 'VERIFIED_WORKING' &&
      atkHints.hasOnAttack &&
      shouldAttemptAiResolution(avatar.card)
    ) {
      setGameState(nextState);
      showNotification(`ประกาศโจมตีด้วย "${avatar.card.name}" แล้ว — Avatar เข้าสภาพนอน คลิก Avatar, Construct ฝ่ายตรงข้าม หรือ LIFE`);
      offerAiResolutionOrManual(avatar, nextState, atkClassification, 'ABILITY', {
        triggerEvent: 'ATTACK_DECLARED',
        requireMatchedTrigger: true
      });
      return;
    }
    const parsed = parseCardAbility(avatar.card);
    if (parsed.hasOnAttack) {
      const res = executeCardAbility(nextState, meId, avatar, 'ON_ATTACK');
      nextState = appendLogs(res.state, res.logs, 'ABILITY');
    }
    setGameState(nextState);
    showNotification(`ประกาศโจมตีด้วย "${avatar.card.name}" แล้ว — Avatar เข้าสภาพนอน คลิก Avatar, Construct ฝ่ายตรงข้าม หรือ LIFE`);
  };

  const handleAvatarClick = (avatar: CardInstance, isMyAvatar: boolean, targetPlayerId: string = opponentId) => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention)) return;
    // 1. Resolve Pending Ability / Modification Equip Target
    if (pendingAbility) {
      if (pendingAbility.targetScope === 'OWN_AVATAR' && !isMyAvatar) {
        showNotification('กรุณาเลือก Avatar ฝ่ายเราเท่านั้น');
        return;
      }
      if (pendingAbility.targetScope === 'OPPONENT_AVATAR' && isMyAvatar) {
        showNotification('กรุณาเลือก Avatar ฝ่ายตรงข้ามเท่านั้น');
        return;
      }
      if (pendingAbility.reaction) {
        const window = gameState.reactionWindow;
        if (!window) return;
        if (link && !isHost) {
          link.send({
            type: 'REACTION_COMMAND',
            command: {
              kind: 'PLAY',
              playerId: meId,
              windowId: window.id,
              expectedRevision: window.revision,
              cardInstanceId: pendingAbility.sourceCard.instanceId,
              targetInstanceId: avatar.instanceId
            }
          });
          setPendingAbility(null);
          return;
        }
        const queued = queueReactionCard(
          gameState,
          meId,
          pendingAbility.sourceCard.instanceId,
          avatar.instanceId
        );
        if ('reason' in queued) {
          showNotification(queued.reason);
          return;
        }
        const nextState = appendLogs(
          queued.state,
          [`${pendingAbility.sourceCard.card.name} วางลงบน Chain — รอการตอบโต้หรือผ่านสิทธิ์`],
          'REACTION',
          meId
        );
        setPendingAbility(null);
        setGameState(nextState);
        return;
      }

      if (pendingAbility.triggerType === 'EQUIP_MODIFICATION') {
        const liveHandCard = me.hand.find(c => c.instanceId === pendingAbility.sourceCard.instanceId);
        if (!liveHandCard) {
          setPendingAbility(null);
          return;
        }
        const nextUsedMagicTypes = new Set(me.usedMagicTypesThisTurn);
        nextUsedMagicTypes.add('Modification');
        const meWithoutMod = {
          ...me,
          hand: me.hand.filter(c => c.instanceId !== liveHandCard.instanceId),
          usedMagicTypesThisTurn: nextUsedMagicTypes
        };
        const legality = checkModificationEquip(liveHandCard.card, avatar.card, avatar, meId);
        if (!legality.legal) {
          const requestedOwnerId = liveHandCard.originalOwnerId ?? liveHandCard.ownerId;
          const ownerId = gameState.players[requestedOwnerId] ? requestedOwnerId : meId;
          const nextPlayers: GameState['players'] = {
            ...gameState.players,
            [meId]: meWithoutMod
          };
          const ownerForHell = nextPlayers[ownerId] ?? meWithoutMod;
          nextPlayers[ownerId] = {
            ...ownerForHell,
            hell: [...ownerForHell.hell, { ...liveHandCard, originalOwnerId: ownerId, controllerId: ownerId }]
          };
          const rejected = appendGameEvents({
            ...gameState,
            players: nextPlayers
          }, [{
            type: 'CARD_MOVED', instanceId: liveHandCard.instanceId, ownerId, controllerId: ownerId,
            from: `${meId}:hand`, to: `${ownerId}:hell`, actorId: meId,
            eventId: `${gameState.id}:${gameState.gameEvents?.length ?? 0}:equip-illegal-play:${liveHandCard.instanceId}:${avatar.instanceId}`
          }]);
          const nextState = appendLogs(recomputeContinuousAuras(rejected), [
            `${liveHandCard.card.name}: ${legality.reason ?? 'เป้าหมายสวมใส่ไม่ได้'} จึงส่งการ์ดลงนรก`
          ], 'EQUIP', meId);
          setGameState(nextState);
          setPendingAbility(null);
          showNotification(legality.reason ?? 'เป้าหมายสวมใส่ไม่ได้ การ์ดถูกส่งลงนรก');
          return;
        }
        const stagedMagic: CardInstance = { ...liveHandCard, controllerId: meId, isFaceUp: true };
        const stagedState: GameState = {
          ...gameState,
          players: {
            ...gameState.players,
            [meId]: { ...meWithoutMod, magicZone: [...meWithoutMod.magicZone, stagedMagic] }
          }
        };
        const magicWindow = openOnlineAwareReactionWindow(
          stagedState,
          {
            type: 'MAGIC_PLAYED',
            actorId: meId,
            targetInstanceId: avatar.instanceId,
            targetCardName: avatar.card.name,
            sourceCardName: liveHandCard.card.name,
            sourceInstanceId: liveHandCard.instanceId
          },
          {
            type: 'RESOLVE_MAGIC',
            actorId: meId,
            sourceCard: stagedMagic,
            targetAvatarId: avatar.instanceId
          }
        );
        if (magicWindow.opened) {
          setGameState(magicWindow.state);
          setPendingAbility(null);
          if (!magicWindow.isGuestHandoff) {
            showNotification(`ร่าย "${liveHandCard.card.name}" — เปิด Reaction Window ก่อนสวมใส่`);
          }
          return;
        }
        let nextState = { ...gameState };
        const updatedAvatars = meWithoutMod.avatarZone.map(a =>
          a.instanceId === avatar.instanceId
            ? { ...a, attachedInstances: [...(a.attachedInstances || []), stagedMagic] }
            : a
        );
        nextState.players = { ...nextState.players, [meId]: { ...meWithoutMod, avatarZone: updatedAvatars } };
        nextState = recomputeContinuousAuras(nextState);
        nextState = appendLogs(
          nextState,
          [`🛡️ สวมใส่ "${liveHandCard.card.name}" ให้กับ "${avatar.card.name}"`],
          'EQUIP'
        );
        const modPlayedEvent: GameEvent = {
          type: 'MAGIC_PLAYED',
          instanceId: stagedMagic.instanceId,
          playerId: meId,
          subtype: 'Modification',
          cardName: stagedMagic.card.name,
          eventId: `${nextState.id}:${nextState.gameEvents?.length ?? 0}:mod-equip:${stagedMagic.instanceId}`
        };
        nextState = appendGameEvents(nextState, [modPlayedEvent]);
        nextState = dispatchTriggersForEvent(nextState, modPlayedEvent);
        setGameState(nextState);
        setPendingAbility(null);
        const modClassification = classifyCard(liveHandCard.card);
        if (activeRuleMode === 'HYBRID' && modClassification.status !== 'VERIFIED_WORKING' && shouldAttemptAiResolution(liveHandCard.card)) {
          offerAiResolutionOrManual(stagedMagic, nextState, modClassification, 'EQUIP');
        } else {
          showNotification(`สวมใส่ "${liveHandCard.card.name}" สำเร็จ!`);
        }
        return;
      }

      if (
        pendingAbility.triggerType === 'MAGIC_CAST' &&
        !isNormalMagicTreatedAsReact(pendingAbility.sourceCard.card) &&
        effectiveMagicSubtype(pendingAbility.sourceCard.card) !== 'React'
      ) {
        const magicWindow = openOnlineAwareReactionWindow(
          gameState,
          {
            type: 'MAGIC_PLAYED',
            actorId: meId,
            targetInstanceId: avatar.instanceId,
            targetCardName: avatar.card.name,
            sourceCardName: pendingAbility.sourceCard.card.name,
            sourceInstanceId: pendingAbility.sourceCard.instanceId
          },
          {
            type: 'RESOLVE_MAGIC',
            actorId: meId,
            sourceCard: pendingAbility.sourceCard,
            targetAvatarId: avatar.instanceId
          }
        );
        if (magicWindow.opened) {
          setGameState(magicWindow.state);
          setPendingAbility(null);
          if (!magicWindow.isGuestHandoff) {
            showNotification(`ร่าย "${pendingAbility.sourceCard.card.name}" — เปิด Reaction Window ก่อนออกผล`);
          }
          return;
        }
      }

      const res = executeCardAbility(
        gameState,
        meId,
        pendingAbility.sourceCard,
        pendingAbility.triggerType,
        avatar.instanceId
      );
      let nextState = appendLogs(res.state, res.logs, 'ABILITY');
      if (
        pendingAbility.triggerType === 'MAGIC_CAST' &&
        !nextState.pendingModalChoice &&
        !nextState.pendingHellChoice &&
        !nextState.pendingDeckChoice &&
        !nextState.pendingDeckSearchVerification
      ) {
        // Rulebook "Normal Magic": resolved Magic leaves the Magic Zone for Hell.
        nextState = finalizeResolvedMagic(nextState, meId, pendingAbility.sourceCard);
      }
      setGameState(openAvatarSummonedWindowForNewAvatars(gameState, nextState));
      setPendingAbility(null);
      noteManualResolutionFromLogs(pendingAbility.sourceCard, res.logs, nextState);
      showNotification(res.logs[0] || 'เปิดใช้งานความสามารถสำเร็จ!');
      return;
    }

    if (gameState.reactionWindow) {
      setInspectedCard(avatar);
      return;
    }

    // 2. Non-Battle Phase -> Inspect Card
    if (gameState.currentPhase !== 'BATTLE' || !isMyTurn || winnerName) {
      setInspectedCard(avatar);
      return;
    }

    // 3. Battle Phase: Click own Avatar — selection/inspection only. A tap never
    // declares an attack or mutates the game state; the ประกาศโจมตี button and the
    // confirm-bar helper button are the only mutating controls.
    if (isMyAvatar) {
      const declaredAttackerId = pendingAttackId ?? (attackCommittedId && selectedAttackerId === attackCommittedId ? attackCommittedId : null);
      // While a declared attacker is selected, tapping another own Avatar only
      // nominates it as a สามัคคี/แทงหลัง helper; the confirm-bar button pays it.
      if (declaredAttackerId && declaredAttackerId !== avatar.instanceId) {
        if (!avatar.isRested && (avatarHasKeyword(avatar, 'สามัคคี') || avatarHasKeyword(avatar, 'แทงหลัง'))) {
          const keyword = avatarHasKeyword(avatar, 'สามัคคี') ? 'สามัคคี' : 'แทงหลัง';
          setPendingHelperInstanceId(current => (current === avatar.instanceId ? null : avatar.instanceId));
          showNotification(`เลือก "${avatar.card.name}" เป็นการ์ดสนับสนุน (${keyword}) — กดปุ่มใช้ความสามารถในแถบยืนยัน`);
        } else {
          setInspectedCard(avatar);
        }
        return;
      }

      // Phase 6 two-step attack: the first tap only selects the attacker; the
      // declaration itself is dispatched from the confirmation bar button.
      if (selectedAttackerId === avatar.instanceId && !declaredAttackerId) {
        setSelectedAttackerId(null);
        setAttackCommittedId(null);
        return;
      }
      if (declaredAttackerId === avatar.instanceId) {
        // Re-tapping the declared attacker keeps the declaration; inspect only.
        setInspectedCard(avatar);
        return;
      }
      setSelectedAttackerId(avatar.instanceId);
      setAttackCommittedId(null);
      // Engine-derived hint only — selection itself never gates on UI flags.
      if (isAttackLockedInFirstRound) {
        showNotification('โหมดอัดมั่ว: ห้ามโจมตีจนกว่าผู้เล่นคนสุดท้ายของรอบแรกจะได้เล่นเทิร์น');
      } else if (avatar.isRested) {
        showNotification('Avatar ใบนี้อยู่ในสภาพนอน (โจมตีไปแล้ว)');
      } else {
        showNotification(`เลือก "${avatar.card.name}" — กดปุ่มประกาศโจมตีเพื่อยืนยัน`);
      }
      return;
    }

    // 4. Battle Phase: Click Opponent Avatar as target — only a declared attacker
    // (committed through the ประกาศโจมตี button) may aim; anything else inspects.
    const activeAttackerId = pendingAttackId ?? (
      selectedAttackerId && attackCommittedId === selectedAttackerId &&
      gameState.battleContext?.attackerInstanceId === selectedAttackerId
        ? selectedAttackerId
        : null
    );
    if (!activeAttackerId || !gameState.battleContext || gameState.battleContext.attackerInstanceId !== activeAttackerId) {
      setInspectedCard(avatar);
      return;
    }

    const attacker = me.avatarZone.find(c => c.instanceId === activeAttackerId);
    if (!attacker) return;

    // Engine-enforced target legality (โล่มนุษย์ Human Shield included) — the UI
    // renders the engine's verdict instead of deriving its own flags.
    const targetBlockReason = validateAttackTarget(gameState, attacker.instanceId, { type: 'AVATAR', playerId: targetPlayerId, instanceId: avatar.instanceId });
    if (targetBlockReason) {
      showNotification(targetBlockReason);
      return;
    }
    // The Human Shield redirect itself is enforced at resolution time; this engine
    // helper only surfaces the same warning the resolution would produce.
    const shieldNotice = describeShieldRedirect(gameState, attacker.instanceId, { type: 'AVATAR', playerId: targetPlayerId, instanceId: avatar.instanceId });
    if (shieldNotice) {
      showNotification(shieldNotice);
      return;
    }

    // Attack Step 3 (Rulebook p.22): Confirm Attack Target & trigger เมื่อถูกโจมตี / เป็นเป้าหมายการโจมตี.
    const step3 = confirmAttackTargetStep3(gameState, {
      target: { type: 'AVATAR', playerId: targetPlayerId, instanceId: avatar.instanceId }
    });
    if (!step3.ok) {
      showNotification('reason' in step3 ? step3.reason : 'เป้าหมายการโจมตีไม่ถูกต้อง');
      return;
    }
    let battleState = step3.logs.length > 0
      ? appendLogs(step3.state, step3.logs, 'ABILITY', targetPlayerId)
      : step3.state;
    if (step3.aborted) {
      setGameState(battleState);
      setSelectedAttackerId(null);
      setAttackCommittedId(null);
      setPendingHelperInstanceId(null);
      showNotification('การโจมตีสิ้นสุดลงเนื่องจากผู้เข้าร่วมไม่อยู่บนสนาม');
      return;
    }

    const targetWindow = openOnlineAwareReactionWindow(
      battleState,
      {
        type: 'AVATAR_TARGETED',
        actorId: meId,
        targetInstanceId: avatar.instanceId,
        targetCardName: avatar.card.name,
        sourceCardName: attacker.card.name
      },
      {
        type: 'RESOLVE_COMBAT',
        actorId: meId,
        sourceCard: attacker,
        targetPlayerId,
        targetAvatarId: avatar.instanceId
      }
    );
    if (targetWindow.opened) {
      setGameState(targetWindow.state);
      if (!targetWindow.isGuestHandoff) {
        showNotification(`"${avatar.card.name}" เป็นเป้าหมายโจมตี — เปิด Reaction Window`);
      }
      return;
    }

    // Attack Step 4 (Rulebook p.22): Compute Net POWER (POWER สุทธิ).
    const step4 = computeBattleNetPowerStep4(battleState);
    if (!step4.ok) {
      showNotification('reason' in step4 ? step4.reason : 'ไม่สามารถคำนวณ POWER สุทธิได้');
      return;
    }
    battleState = step4.state;
    if (step4.aborted) {
      setGameState(battleState);
      setSelectedAttackerId(null);
      setAttackCommittedId(null);
      setPendingHelperInstanceId(null);
      showNotification('การโจมตีสิ้นสุดลงเนื่องจากผู้เข้าร่วมไม่อยู่บนสนาม');
      return;
    }

    // Combat Step (Rulebook p.23 — Avatar vs. Avatar ONLY): Open Combat Reaction Window
    // with Opponent priority FIRST, then Turn Player (supporting chained reactions).
    const step5 = enterCombatStep5(battleState, isOnline && !isHost ? { forceOpenWindow: true } : undefined);
    if (step5.ok && step5.aborted) {
      setGameState(step5.state);
      setSelectedAttackerId(null);
      setAttackCommittedId(null);
      setPendingHelperInstanceId(null);
      showNotification('การต่อสู้สิ้นสุดลงเนื่องจากผู้เข้าร่วมไม่อยู่บนสนาม');
      return;
    }
    if (step5.ok && step5.windowOpened) {
      setGameState(step5.state);
      if (!(isOnline && !isHost)) {
        showNotification(`ช่วงต่อสู้: "${attacker.card.name}" vs "${avatar.card.name}" — เปิด Reaction Window`);
      }
      return;
    }

    const combatResult = resolveCombatAction(step5.ok ? step5.state : battleState, meId, targetPlayerId, attacker.instanceId, avatar.instanceId);
    setGameState(combatResult.state);
    setSelectedAttackerId(null);
    setAttackCommittedId(null);
    setPendingHelperInstanceId(null);
    if (combatResult.events.length > 0 || !combatResult.state.reactionWindow) {
      showNotification(combatResult.events[combatResult.events.length - 1] ?? 'การต่อสู้สิ้นสุดลง');
    }
  };

  // Attack Opponent LIFE Zone Directly — only for an attack already declared
  // through the ประกาศโจมตี button; this confirms the LIFE target and resolves.
  const handleAttackLifeZone = (targetPlayerId: string = opponentId) => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention) || gameState.reactionWindow || gameState.currentPhase !== 'BATTLE' || !isMyTurn || winnerName) return;
    const activeAttackerId = pendingAttackId ?? (
      selectedAttackerId && attackCommittedId === selectedAttackerId &&
      gameState.battleContext?.attackerInstanceId === selectedAttackerId &&
      gameState.battleContext?.targetType === 'PENDING'
        ? selectedAttackerId
        : null
    );
    if (!activeAttackerId) {
      if (selectedAttackerId) {
        const blockReason = validateAttackTarget(gameState, selectedAttackerId, { type: 'LIFE', playerId: targetPlayerId });
        showNotification(blockReason ?? 'กดปุ่ม "ประกาศโจมตี" ด้านล่างก่อน จากนั้นกด "โจมตี LIFE"');
      } else {
        const readyLifeAttacker =
          me.avatarZone.find(c => !c.isRested && validateAttackTarget(gameState, c.instanceId, { type: 'LIFE', playerId: targetPlayerId }) === null) ??
          (me.avatarZone.filter(c => !c.isRested).length === 1 ? me.avatarZone.find(c => !c.isRested) : undefined);
        if (readyLifeAttacker && !gameState.battleContext) {
          setSelectedAttackerId(readyLifeAttacker.instanceId);
          setSelectedTargetPlayerId(targetPlayerId);
          const blockReason = validateAttackTarget(gameState, readyLifeAttacker.instanceId, { type: 'LIFE', playerId: targetPlayerId });
          showNotification(blockReason ?? `เลือก "${readyLifeAttacker.card.name}" แล้ว — กด "ประกาศโจมตี" ด้านล่างเพื่อตี LIFE`);
        } else {
          showNotification('กรุณาเลือก Avatar ของคุณที่จะโจมตีก่อน');
        }
      }
      return;
    }

    const attacker = me.avatarZone.find(c => c.instanceId === activeAttackerId);
    if (!attacker) return;

    if (!gameState.battleContext ||
      gameState.battleContext.attackerInstanceId !== attacker.instanceId ||
      gameState.battleContext.targetType !== 'PENDING') {
      showNotification('กดปุ่ม "ประกาศโจมตี" เพื่อประกาศการโจมตีก่อนเลือกเป้าหมาย');
      return;
    }

    const decision = beginDispatch(dispatchGuardRef.current, `attack-life:${attacker.instanceId}:${targetPlayerId}`, Date.now());
    dispatchGuardRef.current = decision.guard;
    if (!decision.allowed) return;

    // Engine-enforced LIFE legality (no direct LIFE hit while defenders stand,
    // unless the attacker has "เตะไข่") — no UI-only flags.
    const blockReason = validateAttackTarget(gameState, attacker.instanceId, { type: 'LIFE', playerId: targetPlayerId });
    if (blockReason) {
      showNotification(blockReason);
      return;
    }

    const confirmed = confirmAttackTarget(gameState, { type: 'LIFE', playerId: targetPlayerId });
    if (!confirmed.ok) {
      showNotification('reason' in confirmed ? confirmed.reason : 'การโจมตี LIFE ไม่ถูกต้อง');
      return;
    }
    const lifeWindow = openOnlineAwareReactionWindow(
      confirmed.state,
      {
        type: 'LIFE_ATTACK',
        actorId: meId,
        sourceInstanceId: attacker.instanceId,
        sourceCardName: attacker.card.name,
        targetCardName: 'LIFE Card Zone'
      },
      {
        type: 'RESOLVE_LIFE_ATTACK',
        actorId: meId,
        sourceCard: attacker,
        targetPlayerId
      }
    );
    if (lifeWindow.opened) {
      setGameState(lifeWindow.state);
      if (!lifeWindow.isGuestHandoff) {
        showNotification(`โจมตี LIFE Card Zone ด้วย "${attacker.card.name}" — เปิด Reaction Window`);
      }
      return;
    }
    const battle = resolveDeclaredBattle(confirmed.state);
    if (!battle.ok) {
      showNotification(battle.reason ?? 'การโจมตี LIFE ไม่สำเร็จ');
      return;
    }
    let nextState = appendLogs(battle.state, battle.events, 'ATTACK_LIFE');
    const lifeRes = { isGameOver: battle.events.some(event => event.includes('lost the game')) };

    if (lifeRes.isGameOver) {
      if (gameState.mode === 'AD_MUA') {
        const elimination = eliminatePlayer(nextState, targetPlayerId, 'LIFE หมดและถูกกำจัดออกจากเกม (การ์ดทั้งหมดถูกนำออกจากเกม)');
        nextState = elimination.state;
        if (elimination.winnerId) setWinnerName(nextState.players[elimination.winnerId].name);
      } else {
        setWinnerName(me.name);
      }
    }

    setGameState(nextState);
    setSelectedAttackerId(null);
    setAttackCommittedId(null);
    setPendingHelperInstanceId(null);
    showNotification(battle.events.join(' '));
  };

  // Attack Opponent Construct directly — only for an already-declared PENDING attack.
  // Rulebook v3.2 ("ต่อยปูนขำๆ"): Construct is destroyed only if attacker POWER > Construct POWER;
  // equal or lower POWER destroys neither card.
  const handleTargetEnemyConstruct = (construct: CardInstance, targetPlayerId: string = opponentId) => {
    if (gameState.pendingEndPhaseDiscardPlayerId || (gameState.pendingExitPrevention && !gameState.pendingExitPrevention.usedActivatedPrevention)) return;
    if (gameState.reactionWindow || gameState.currentPhase !== 'BATTLE' || !isMyTurn || winnerName) {
      setInspectedCard(construct);
      return;
    }
    const activeAttackerId = pendingAttackId ?? (
      selectedAttackerId && attackCommittedId === selectedAttackerId &&
      gameState.battleContext?.attackerInstanceId === selectedAttackerId &&
      gameState.battleContext?.targetType === 'PENDING'
        ? selectedAttackerId
        : null
    );
    if (!activeAttackerId || !gameState.battleContext || gameState.battleContext.attackerInstanceId !== activeAttackerId) {
      setInspectedCard(construct);
      return;
    }

    const attacker = me.avatarZone.find(c => c.instanceId === activeAttackerId);
    if (!attacker) return;

    const targetBlockReason = validateAttackTarget(gameState, attacker.instanceId, {
      type: 'CONSTRUCT',
      playerId: targetPlayerId,
      instanceId: construct.instanceId
    });
    if (targetBlockReason) {
      showNotification(targetBlockReason);
      return;
    }

    const decision = beginDispatch(
      dispatchGuardRef.current,
      `attack-construct:${attacker.instanceId}:${targetPlayerId}:${construct.instanceId}`,
      Date.now()
    );
    dispatchGuardRef.current = decision.guard;
    if (!decision.allowed) return;

    const combatResult = resolveConstructCombatAction(
      gameState,
      meId,
      targetPlayerId,
      attacker.instanceId,
      construct.instanceId
    );
    setGameState(combatResult.state);
    setSelectedAttackerId(null);
    setAttackCommittedId(null);
    setPendingHelperInstanceId(null);
    showNotification(combatResult.events[combatResult.events.length - 1] ?? 'การโจมตี Construct สิ้นสุดลง');
  };

  // PR3: tapping a summary pod toggles its accordion; while a DECLARED attacker
  // (committed through the ประกาศโจมตี button) is selected the tap instead marks
  // that opponent as the attack target and expands their board so the player can
  // aim precisely (Avatar, Construct or LIFE) before confirming.
  const handleOpponentPodTap = (pod: OpponentPodModel) => {
    if (pod.isEliminated) return;
    if (isAttackDeclared) {
      setSelectedTargetPlayerId(pod.playerId);
      setFocusedOpponentId(pod.playerId);
      showNotification(`เลือก "${pod.name}" เป็นเป้าโจมตี — แตะ Avatar, Construct หรือ LIFE เพื่อยืนยัน`);
      return;
    }
    setFocusedOpponentId(current => (current === pod.playerId ? null : pod.playerId));
  };

  // Open full CardDetailModal on click so players can always inspect Construct cards
  // and activate any ready engine/AI abilities directly from the card modal (or via the ⚡ สั่งใช้ badge).
  const handleConstructClick = (cons: CardInstance) => {
    setInspectedCard(cons);
  };

  // Phase 6: one clearly identifiable board per opponent. `compact` tightens the zone
  // heights when 2-3 opponent boards share the row; the zone relationships
  // (Deck/Hell | Magic + Avatar | LIFE) stay identical to the official playmat.
  const renderOpponentBoard = (boardPlayerId: string, compact: boolean) => {
    // Hard UI invariant: the top Opponent Board must NEVER render the local viewer's seat.
    if (!boardPlayerId || boardPlayerId === meId) return null;
    const boardPlayer = gameState.players[boardPlayerId];
    if (!boardPlayer) return null;
    const revealedTopDeck =
      boardPlayer.topDeckFaceUp &&
      boardPlayer.deck[0]?.isFaceUp &&
      boardPlayer.deck[0].card.printId !== 'hidden-private-card'
        ? boardPlayer.deck[0]
        : null;

    // Compact phones: the whole opponent board collapses into one slim strip so the
    // full playmat fits inside 100dvh without scrolling. Zone relationships
    // (Deck/Hell | Avatar + Magic | LIFE) stay identical to the official playmat.
    if (isCompactViewport) {
      return (
        <section
          key={boardPlayerId}
          aria-label={`สนามของ ${boardPlayer.name}`}
          className={`${playmatTheme.panelClass} min-w-0 p-1`}
        >
          <div className={`flex items-center justify-between gap-2 px-0.5 text-[9px] ${playmatTheme.text.muted}`}>
            <div className="flex min-w-0 items-center gap-1.5">
              {boardPlayerId === activePlayerId && (
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" aria-label="กำลังเล่นเทิร์น" />
              )}
              <span className={`truncate font-bold ${isLightPaper ? 'text-rose-800' : 'text-red-400'}`}>{boardPlayer.name}</span>
              {boardPlayer.isCritical && (
                <span className="shrink-0 animate-pulse rounded bg-red-600 px-1 py-px text-[8px] font-bold text-white">สาหัส!</span>
              )}
            </div>
            <span className={`flex shrink-0 items-center gap-1 font-mono text-[8px] ${playmatTheme.text.secondary}`}>
              <span className="flex gap-px" aria-hidden="true">
                {boardPlayer.hand.slice(0, 8).map((_, i) => (
                  <CardBack key={i} className="h-3 w-2" />
                ))}
              </span>
              <span className={`rounded border px-1 ${isLightPaper ? 'border-slate-900 bg-white text-slate-900' : 'border-slate-700 bg-slate-900'}`}>HAND {boardPlayer.hand.length}</span>
              <span className={`rounded border px-1 ${isLightPaper ? 'border-amber-700 bg-amber-100 text-amber-950 font-bold' : 'border-amber-500/30 bg-slate-900 text-amber-300'}`}>DECK {boardPlayer.deck.length}</span>
            </span>
          </div>
          {/* Compact zone badges — opponent Magic/Construct stay visible even when the zones are empty; tap to inspect */}
          <div className="mt-1 flex items-center gap-1">
            <button
              type="button"
              onClick={() => setShowMagicModalPlayerId(boardPlayerId)}
              aria-label={`ดูการ์ดใน Magic Zone ของ ${boardPlayer.name}`}
              className={`${playmatTheme.zones.magic.opponentSurface} flex flex-1 cursor-pointer items-center justify-between px-1.5 py-0.5 text-[8px] font-bold tracking-wider transition hover:brightness-110`}
            >
              <span className={playmatTheme.zones.magic.opponentLabelClass}>MAGIC</span>
              <span className={`font-mono text-[8px] ${isLightPaper ? 'text-blue-950' : 'text-slate-200'}`}>{boardPlayer.magicZone.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowConstructModalPlayerId(boardPlayerId)}
              aria-label={`ดูการ์ดใน Construct Zone ของ ${boardPlayer.name}`}
              className={`${playmatTheme.zones.construct.opponentSurface} flex flex-1 cursor-pointer items-center justify-between px-1.5 py-0.5 text-[8px] font-bold tracking-wider transition hover:brightness-110`}
            >
              <span className={playmatTheme.zones.construct.opponentLabelClass}>CONSTRUCT</span>
              <span className={`font-mono text-[8px] ${isLightPaper ? 'text-amber-950' : 'text-slate-200'}`}>{boardPlayer.constructZone.length}/3</span>
            </button>
          </div>
          {revealedTopDeck && (
            <button
              type="button"
              onClick={() => setInspectedCard(revealedTopDeck)}
              aria-label={`ดูใบบนสุด Deck ที่หงายหน้าของ ${boardPlayer.name}: ${revealedTopDeck.card.name}`}
              className="mt-1 flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-md border border-sky-400/70 bg-sky-950/70 px-1.5 py-0.5 text-left transition hover:border-sky-300"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <img
                  src={revealedTopDeck.card.imageUrl}
                  alt=""
                  crossOrigin="anonymous"
                  referrerPolicy="no-referrer"
                  loading="lazy"
                  className="h-6 w-4 shrink-0 rounded object-cover border border-sky-400/80 shadow"
                />
                <Eye className="h-3 w-3 shrink-0 text-sky-300" aria-hidden="true" />
                <span className="truncate text-[9px] font-bold text-sky-100">
                  ใบบนสุด Deck: {revealedTopDeck.card.name}
                </span>
              </span>
              <span className="shrink-0 rounded border border-sky-400/50 bg-sky-900/85 px-1 py-px text-[8px] font-bold text-sky-200">
                แตะดู
              </span>
            </button>
          )}
          <div className="mt-1 flex items-stretch gap-1">
            {/* Deck + Hell mini column */}
            <div className="flex w-12 shrink-0 flex-col gap-0.5">
              <div className={`${playmatTheme.zones.deck.opponentSurface} flex flex-1 flex-col items-center justify-center gap-px py-0.5 ${revealedTopDeck ? 'border-sky-400/75 ring-1 ring-sky-400/40' : ''}`}>
                {revealedTopDeck ? (
                  <button
                    type="button"
                    onClick={() => setInspectedCard(revealedTopDeck)}
                    title={`ใบบนสุด Deck เปิดเผย: ${revealedTopDeck.card.name}`}
                    className="flex w-full cursor-pointer flex-col items-center gap-px text-center hover:opacity-90"
                  >
                    <img
                      src={revealedTopDeck.card.imageUrl}
                      alt={revealedTopDeck.card.name}
                      crossOrigin="anonymous"
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="h-8 w-6 rounded object-cover border border-sky-400/80 shadow"
                    />
                    <span className="rounded bg-sky-950/90 border border-sky-400/50 px-0.5 text-[6px] font-black text-sky-200">เปิดเผย</span>
                  </button>
                ) : (
                  <DeckPile count={boardPlayer.deck.length} mini />
                )}
                <span className={`text-[8px] font-bold tracking-wider ${playmatTheme.zones.deck.opponentLabelClass}`}>DECK {boardPlayer.deck.length}</span>
              </div>
              <div
                onClick={() => setShowHellModalPlayerId(boardPlayerId)}
                className={`${playmatTheme.zones.hell.opponentSurface} ${playmatTheme.zones.hell.opponentLabelClass} flex h-5 shrink-0 cursor-pointer items-center justify-center text-[8px] font-bold tracking-wider transition hover:brightness-110`}
              >
                HELL {boardPlayer.hell.length}
              </div>
            </div>
            {/* Avatars + played Magic chips (scrollable when crowded) */}
            <div
              data-testid="opponent-avatar-zone"
              data-zone-owner={boardPlayerId}
              className={`${playmatTheme.zones.avatar.opponentSurface} flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto no-scrollbar px-1 py-2`}
            >
              {boardPlayer.avatarZone.length === 0 ? (
                canAttackOpponentLife(boardPlayerId) ? (
                  <button
                    type="button"
                    onClick={() => handleAttackLifeZone(boardPlayerId)}
                    className="flex w-full cursor-pointer items-center justify-center gap-1 rounded-md border border-red-400/70 bg-red-600/90 px-2 py-1 text-[10px] font-black text-white shadow animate-pulse transition hover:bg-red-500 active:scale-95"
                  >
                    <Shield className="h-3 w-3" />
                    <span>ตี LIFE โดยตรง!</span>
                  </button>
                ) : (
                  <span className={`text-[9px] tracking-wider ${playmatTheme.zones.avatar.opponentLabelClass}`}>AVATAR 0/4 (0/6)</span>
                )
              ) : (
                boardPlayer.avatarZone.map(avatar => {
                  const isAvatarAttackTarget = isAttackDeclared && (!activeDeclaredAttackerId ||
                    validateAttackTarget(gameState, activeDeclaredAttackerId, {
                      type: 'AVATAR',
                      playerId: boardPlayerId,
                      instanceId: avatar.instanceId
                    }) === null);
                  const lungeClass = getAvatarLungeClass(avatar.instanceId, 'down');
                  const summonPopClass = summonPopIds[avatar.instanceId] ? 'bot-card-summon-pop' : '';
                  return (
                    <div
                      key={avatar.instanceId}
                      data-testid="avatar-lunge-wrapper"
                      data-lunge-active={lungeClass ? 'true' : 'false'}
                      className={`relative inline-flex shrink-0 flex-col items-center ${lungeClass}`}
                    >
                      <div className={`relative flex flex-col items-center ${summonPopClass}`}>
                        <CardView
                          cardInstance={avatar}
                          size="xs"
                          isRested={avatar.isRested}
                          isOpponent
                          onClick={() => handleAvatarClick(avatar, false, boardPlayerId)}
                          onInspect={() => setInspectedCard(avatar)}
                        />
                        <FloatingPowerPopups deltas={powerDeltas[avatar.instanceId]} />
                        <AvatarStatusChips avatar={avatar} turnNumber={gameState.turnNumber} onInspectAttachment={setInspectedCard} />
                        {(isAvatarAttackTarget || pendingAbility) && (
                          <div className="pointer-events-none absolute -bottom-1 left-1/2 z-30 -translate-x-1/2 rounded bg-red-600 px-1 py-px text-[7px] text-white shadow">
                            เป้าหมาย
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              {boardPlayer.constructZone.map(c => {
                const isConstructTarget = canTargetOpponentConstruct(boardPlayerId, c.instanceId);
                const constructPower = calculateNetPower(c);
                return (
                  <div
                    key={c.instanceId}
                    className={`relative flex shrink-0 flex-col items-center ${summonPopIds[c.instanceId] ? 'bot-card-summon-pop' : ''}`}
                    aria-label={isConstructTarget ? `โจมตี Construct ${c.card.name} (POWER ${constructPower})` : undefined}
                  >
                    <CardView
                      cardInstance={c}
                      size="xs"
                      isOpponent
                      className={isConstructTarget ? 'ring-2 ring-red-500 shadow-[0_0_12px_rgba(239,68,68,0.5)]' : 'ring-1 ring-emerald-400/50'}
                      onClick={() => isConstructTarget ? handleTargetEnemyConstruct(c, boardPlayerId) : setInspectedCard(c)}
                      onInspect={() => setInspectedCard(c)}
                    />
                    <span className="mt-0.5 rounded bg-slate-950/90 px-1 text-[7px] font-black text-emerald-300 border border-emerald-500/40">
                      PWR {constructPower}
                    </span>
                    {isConstructTarget && (
                      <div className="pointer-events-none absolute -top-1.5 left-1/2 -translate-x-1/2 rounded bg-red-600 px-1 py-px text-[7px] font-bold text-white shadow">
                        โจมตี
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {/* LIFE horizontal fan */}
            <div
              onClick={() => handleAttackLifeZone(boardPlayerId)}
              className={`flex w-[5.25rem] shrink-0 cursor-pointer flex-col items-center justify-center gap-0.5 p-1 transition ${
                canAttackOpponentLife(boardPlayerId)
                  ? playmatTheme.zones.life.attackableClass
                  : `${playmatTheme.zones.life.opponentSurface} hover:brightness-110`
              }`}
              title="คลิกเพื่อโจมตี LIFE คู่แข่ง"
            >
              <span className={`font-sketch flex items-center gap-0.5 px-1.5 py-0.5 text-[9px] font-bold tracking-wider whitespace-nowrap ${playmatTheme.zones.life.headerBannerClass}`}>
                <Shield className="h-2.5 w-2.5 text-amber-200 shrink-0" aria-hidden="true" />
                <span>LIFE {boardPlayer.lifeDeck.filter(c => !c.isFaceUp).length}/{boardPlayer.lifeDeck.length}</span>
              </span>
              {canAttackOpponentLife(boardPlayerId) && (
                <span className="rounded bg-red-600 px-1.5 py-0.5 text-[8px] font-black text-white shadow">
                  ตี LIFE!
                </span>
              )}
              <div className="flex w-full items-center justify-center overflow-hidden">
                {boardPlayer.lifeDeck.map((lifeCard, idx) => (
                  <LifeCardTile
                    key={lifeCard.instanceId || idx}
                    card={lifeCard}
                    index={idx}
                    count={boardPlayer.lifeDeck.length}
                    orientation="row"
                    allowAttackBubble={isAttackDeclared}
                    onInspect={() => setInspectedCard(lifeCard)}
                  />
                ))}
              </div>
            </div>
          </div>
          {boardPlayer.magicZone.length > 0 && (
            <div className={`${playmatTheme.zones.magic.opponentSurface} mt-1 flex items-center gap-1.5 overflow-x-auto no-scrollbar px-2 py-1`}>
              <span className={`flex shrink-0 items-center gap-1 text-[10px] font-bold tracking-wider ${playmatTheme.zones.magic.opponentLabelClass}`}>
                <Sparkles className={`h-3 w-3 ${isLightPaper ? 'text-blue-700' : 'text-sky-300'}`} aria-hidden="true" />
                MAGIC ({boardPlayer.magicZone.length})
              </span>
              {boardPlayer.magicZone.map(m => (
                <MagicChip key={m.instanceId} card={m.card} displayName={m.nameOverride} small isLight={isLightPaper} onClick={() => setInspectedCard(m)} />
              ))}
            </div>
          )}
        </section>
      );
    }

    return (
      <section
        key={boardPlayerId}
        aria-label={`สนามของ ${boardPlayer.name}`}
        className={`${playmatTheme.panelClass} min-w-0 space-y-1.5 p-1.5`}
      >
        <div className={`flex items-center justify-between gap-2 px-1 text-[10px] sm:text-xs ${playmatTheme.text.muted}`}>
          <div className="flex min-w-0 items-center gap-2">
            {boardPlayerId === activePlayerId && (
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-400" aria-label="กำลังเล่นเทิร์น" />
            )}
            <span className={`truncate font-bold ${isLightPaper ? 'text-rose-800' : 'text-red-400'}`}>{boardPlayer.name}</span>
            {boardPlayer.isCritical && (
              <span className="shrink-0 animate-pulse rounded bg-red-600 px-1.5 py-0.5 text-[9px] font-bold text-white">
                สถานะสาหัส!
              </span>
            )}
          </div>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="flex gap-0.5" aria-hidden="true">
              {boardPlayer.hand.slice(0, 8).map((_, handIdx) => (
                <CardBack key={handIdx} className="h-4 w-3" />
              ))}
            </span>
            <span className={`flex shrink-0 items-center gap-1 font-mono text-[9px] ${playmatTheme.text.secondary}`}>
              <span className={`rounded border px-1 py-px ${isLightPaper ? 'border-slate-900 bg-white text-slate-900' : 'border-slate-700 bg-slate-900'}`}>HAND {boardPlayer.hand.length}</span>
              <span className={`rounded border px-1 py-px ${isLightPaper ? 'border-amber-700 bg-amber-100 text-amber-950 font-bold' : 'border-amber-500/30 bg-slate-900 text-amber-300'}`}>DECK {boardPlayer.deck.length}</span>
            </span>
          </span>
        </div>

        {revealedTopDeck && (
          <button
            type="button"
            onClick={() => setInspectedCard(revealedTopDeck)}
            aria-label={`ดูใบบนสุด Deck ที่หงายหน้าของ ${boardPlayer.name}: ${revealedTopDeck.card.name}`}
            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-sky-400/65 bg-sky-950/60 px-2 py-1 text-left transition hover:border-sky-300 hover:bg-sky-900/70"
          >
            <span className="flex min-w-0 items-center gap-2">
              <img
                src={revealedTopDeck.card.imageUrl}
                alt=""
                crossOrigin="anonymous"
                referrerPolicy="no-referrer"
                loading="lazy"
                className="h-7 w-5 shrink-0 rounded object-cover border border-sky-400/80 shadow"
              />
              <Eye className="h-3.5 w-3.5 shrink-0 text-sky-300" aria-hidden="true" />
              <span className="truncate text-[11px] font-bold text-sky-100">
                ใบบนสุด Deck หงายหน้า: {revealedTopDeck.card.name}
              </span>
            </span>
            <span className="shrink-0 rounded border border-sky-400/50 bg-sky-900/80 px-1.5 py-0.5 text-[9px] font-bold text-sky-200">
              แตะดู
            </span>
          </button>
        )}

        {/* Opponent 3-Column Body (Mirrored: Deck/Hell Left | Avatar+Magic Center | Life Right) */}
        <div className="grid grid-cols-12 items-stretch gap-1 sm:gap-2">
          {/* Left Col: Deck & Hell (2 cols) */}
          <div className="col-span-2 flex flex-col gap-1.5">
            <div className={`${playmatTheme.zones.deck.opponentSurface} flex flex-1 flex-col items-center justify-center gap-1 p-1 text-center ${revealedTopDeck ? 'border-sky-400/75 ring-1 ring-sky-400/40' : ''}`}>
              {revealedTopDeck ? (
                <button
                  type="button"
                  onClick={() => setInspectedCard(revealedTopDeck)}
                  title={`ใบบนสุด Deck เปิดเผย: ${revealedTopDeck.card.name}`}
                  className="flex w-full cursor-pointer flex-col items-center gap-0.5 text-center hover:opacity-90"
                >
                  <img
                    src={revealedTopDeck.card.imageUrl}
                    alt={revealedTopDeck.card.name}
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-11 w-8 sm:h-14 sm:w-10 rounded object-cover border border-sky-400/80 shadow"
                  />
                  <span className="rounded bg-sky-950/90 border border-sky-400/50 px-1 text-[7px] font-black text-sky-200">
                    เปิดเผย
                  </span>
                  <span className={`max-w-full truncate text-[8px] font-bold px-0.5 ${isLightPaper ? 'text-sky-950' : 'text-sky-100'}`}>{revealedTopDeck.card.name}</span>
                </button>
              ) : (
                <DeckPile count={boardPlayer.deck.length} />
              )}
              <span className={`text-[9px] font-bold tracking-wider ${playmatTheme.zones.deck.opponentLabelClass}`}>DECK {boardPlayer.deck.length}</span>
            </div>
            <div
              onClick={() => {
                setFocusedOpponentId(boardPlayerId);
                setShowHellModalPlayerId(boardPlayerId);
              }}
              className={`${playmatTheme.zones.hell.opponentSurface} flex flex-1 cursor-pointer flex-col items-center justify-center gap-0.5 p-1 text-center transition hover:brightness-110`}
            >
              {(() => {
                const topOpponentHellCard = pileTopCard(boardPlayer.hell);
                return topOpponentHellCard ? (
                  <img
                    src={topOpponentHellCard.card.imageUrl}
                    alt={`การ์ดใบล่าสุดในนรกของ ${boardPlayer.name}: ${topOpponentHellCard.card.name}`}
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-9 w-6 rounded object-cover shadow"
                    onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                  />
                ) : null;
              })()}
              <span className={`text-[9px] font-bold tracking-wider ${playmatTheme.zones.hell.opponentLabelClass}`}>HELL</span>
              <span className={`text-sm font-black ${playmatTheme.zones.hell.opponentCountBadgeClass}`}>{boardPlayer.hell.length}</span>
            </div>
          </div>

          {/* Center Col: Magic Zone (top) + Avatar Zone (bottom, facing center) (8 cols) */}
          <div className="col-span-8 flex flex-col gap-1.5">
            {/* Opponent Magic Zone — face-up Magic is public info (Rule Book 3.2), so the chips render inline;
                tap the header to inspect the full zone modal */}
            <div className={`${playmatTheme.zones.magic.opponentSurface} flex min-h-[38px] sm:min-h-[48px] flex-col justify-center gap-1 px-2.5 py-1.5 text-xs transition ${
              boardPlayer.magicZone.length > 0
                ? 'ring-1 ring-sky-400/55 shadow-[0_0_12px_rgba(96,165,250,0.18)]'
                : 'hover:brightness-110'
            }`}>
              <button
                type="button"
                onClick={() => setShowMagicModalPlayerId(boardPlayerId)}
                aria-label={`ดูการ์ดใน Magic Zone ของ ${boardPlayer.name}`}
                className="flex cursor-pointer items-center justify-between"
              >
                <span className={`flex items-center gap-1 font-bold tracking-wider text-[11px] sm:text-xs ${playmatTheme.zones.magic.opponentLabelClass}`}>
                  <Sparkles className={`h-3.5 w-3.5 ${isLightPaper ? 'text-blue-700' : 'text-sky-300/85'}`} aria-hidden="true" />
                  MAGIC
                </span>
                <span className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-bold ${playmatTheme.zones.magic.opponentCountBadgeClass}`}>
                  {boardPlayer.magicZone.length} ใบ
                </span>
              </button>
              {boardPlayer.magicZone.length > 0 ? (
                <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
                  {boardPlayer.magicZone.map(m => (
                    <MagicChip key={m.instanceId} card={m.card} displayName={m.nameOverride} isLight={isLightPaper} onClick={() => setInspectedCard(m)} />
                  ))}
                </div>
              ) : (
                <span className={`text-[10px] ${playmatTheme.zones.magic.emptyTextClass}`}>ยังไม่มี Magic บนสนาม</span>
              )}
            </div>

            {/* Opponent Construct Zone — full face-up Construct cards; click to inspect or attack */}
            <div className={`${playmatTheme.zones.construct.opponentSurface} flex min-h-[26px] flex-col justify-center gap-1 px-2 py-1.5 text-[10px] transition hover:brightness-110`}>
              <button
                type="button"
                onClick={() => setShowConstructModalPlayerId(boardPlayerId)}
                aria-label={`ดูการ์ดใน Construct Zone ของ ${boardPlayer.name}`}
                className="flex cursor-pointer items-center justify-between"
              >
                <span className={`font-bold tracking-wider ${playmatTheme.zones.construct.opponentLabelClass}`}>CONSTRUCT</span>
                <span className={`rounded px-1.5 py-px font-mono text-[10px] font-bold ${playmatTheme.zones.construct.opponentCountBadgeClass}`}>{boardPlayer.constructZone.length}/3</span>
              </button>
              {boardPlayer.constructZone.length > 0 && (
                <div className="flex items-center justify-center gap-2 overflow-x-auto no-scrollbar py-1">
                  {boardPlayer.constructZone.map(c => {
                    const isConstructTarget = canTargetOpponentConstruct(boardPlayerId, c.instanceId);
                    const constructPower = calculateNetPower(c);
                    return (
                      <div
                        key={c.instanceId}
                        className={`relative flex shrink-0 flex-col items-center ${summonPopIds[c.instanceId] ? 'bot-card-summon-pop' : ''}`}
                        aria-label={isConstructTarget ? `โจมตี Construct ${c.card.name} (POWER ${constructPower})` : undefined}
                      >
                        <CardView
                          cardInstance={c}
                          size={compact ? 'xs' : 'sm'}
                          isOpponent
                          className={isConstructTarget ? 'ring-2 ring-red-500 shadow-[0_0_14px_rgba(239,68,68,0.5)]' : 'ring-1 ring-emerald-400/50'}
                          onClick={() => isConstructTarget ? handleTargetEnemyConstruct(c, boardPlayerId) : setInspectedCard(c)}
                          onInspect={() => setInspectedCard(c)}
                        />
                        <span className="mt-0.5 rounded bg-slate-950/90 px-1 text-[8px] font-black text-emerald-300 border border-emerald-500/40">
                          PWR {constructPower}
                        </span>
                        {isConstructTarget && (
                          <div className="pointer-events-none absolute -top-1.5 left-1/2 -translate-x-1/2 rounded bg-red-600 px-1.5 py-px text-[8px] font-black text-white shadow">
                            โจมตี
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Opponent Avatar Zone (Avatar max 4, total with Tokens max 6 — Rule Book 3.2 Board Area 1) */}
            <div
              data-testid="opponent-avatar-zone"
              data-zone-owner={boardPlayerId}
              className={`${playmatTheme.zones.avatar.opponentSurface} relative flex items-center justify-center gap-2 overflow-visible p-1.5 ${compact ? 'min-h-[64px]' : 'min-h-[64px] sm:min-h-[104px]'}`}
            >
              {boardPlayer.avatarZone.length === 0 ? (
                canAttackOpponentLife(boardPlayerId) ? (
                  <button
                    type="button"
                    onClick={() => handleAttackLifeZone(boardPlayerId)}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-red-400/70 bg-red-600/90 px-4 py-2 text-xs font-black text-white shadow-[0_0_16px_rgba(239,68,68,0.4)] animate-pulse transition hover:bg-red-500 active:scale-95"
                  >
                    <Shield className="h-4 w-4" />
                    <span>โจมตี LIFE โดยตรง!</span>
                  </button>
                ) : (
                  <span className={`text-[10px] tracking-wider ${playmatTheme.zones.avatar.opponentLabelClass}`}>AVATAR 0/4 (0/6)</span>
                )
              ) : (
                boardPlayer.avatarZone.map(avatar => {
                  const isAvatarAttackTarget = isAttackDeclared && (!activeDeclaredAttackerId ||
                    validateAttackTarget(gameState, activeDeclaredAttackerId, {
                      type: 'AVATAR',
                      playerId: boardPlayerId,
                      instanceId: avatar.instanceId
                    }) === null);
                  const lungeClass = getAvatarLungeClass(avatar.instanceId, 'down');
                  const summonPopClass = summonPopIds[avatar.instanceId] ? 'bot-card-summon-pop' : '';
                  return (
                    <div
                      key={avatar.instanceId}
                      data-testid="avatar-lunge-wrapper"
                      data-lunge-active={lungeClass ? 'true' : 'false'}
                      className={`relative inline-flex shrink-0 flex-col items-center ${lungeClass}`}
                    >
                      <div className={`relative flex flex-col items-center ${summonPopClass}`}>
                        <CardView
                          cardInstance={avatar}
                          size="sm"
                          isRested={avatar.isRested}
                          isOpponent
                          onClick={() => handleAvatarClick(avatar, false, boardPlayerId)}
                          onInspect={() => setInspectedCard(avatar)}
                        />
                        <FloatingPowerPopups deltas={powerDeltas[avatar.instanceId]} />
                        <AvatarStatusChips avatar={avatar} turnNumber={gameState.turnNumber} onInspectAttachment={setInspectedCard} />
                        {(isAvatarAttackTarget || pendingAbility) && (
                          <div className="pointer-events-none absolute -bottom-1.5 left-1/2 z-30 -translate-x-1/2 rounded bg-red-600 px-1.5 py-0.5 text-[8px] text-white shadow">
                            เป้าหมาย
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Col: Opponent Life Zone (2 cols) */}
          <div
            onClick={() => handleAttackLifeZone(boardPlayerId)}
            className={`col-span-2 flex cursor-pointer flex-col items-center justify-center gap-1 p-1.5 transition ${
              canAttackOpponentLife(boardPlayerId)
                ? playmatTheme.zones.life.attackableClass
                : `${playmatTheme.zones.life.opponentSurface} hover:brightness-110`
            }`}
            title="คลิกเพื่อโจมตี LIFE คู่แข่ง"
          >
            <span className={`font-sketch flex items-center gap-1 px-2 py-0.5 text-xs font-bold tracking-wider ${playmatTheme.zones.life.headerBannerClass}`}>
              <Shield className="h-3.5 w-3.5 text-amber-200" aria-hidden="true" />
              <span>LIFE {boardPlayer.lifeDeck.filter(c => !c.isFaceUp).length}/{boardPlayer.lifeDeck.length}</span>
            </span>
            {canAttackOpponentLife(boardPlayerId) && (
              <span className="rounded bg-red-600 px-2 py-0.5 text-[10px] font-black text-white shadow">
                ตี LIFE!
              </span>
            )}
            <div className="flex w-full items-center justify-center overflow-hidden py-0.5">
              {boardPlayer.lifeDeck.map((lifeCard, idx) => (
                <LifeCardTile
                  key={lifeCard.instanceId || idx}
                  card={lifeCard}
                  index={idx}
                  count={boardPlayer.lifeDeck.length}
                  orientation="row"
                  allowAttackBubble={isAttackDeclared}
                  onInspect={() => setInspectedCard(lifeCard)}
                />
              ))}
            </div>
          </div>
        </div>
      </section>
    );
  };

  return (
    <div
      data-testid="portrait-desktop-playmat"
      data-playmat-theme={playmatTheme.id}
      className={`flex flex-col h-[100dvh] w-full select-none overflow-hidden font-kanit ${playmatTheme.rootShellClass}`}
    >
      {isMobileLandscape ? (
        <MobileLandscapePlaymat
          theme={playmatTheme}
          gameState={gameState}
          meId={meId}
          opponentId={opponentId}
          opponentIds={opponentIds}
          focusedOpponentId={focusedOpponentId}
          activePlayerId={activePlayerId}
          isMyTurn={isMyTurn}
          isOnline={isOnline}
          isHost={isHost}
          isEliminated={isEliminated}
          isAttackLockedInFirstRound={isAttackLockedInFirstRound}
          roomCode={roomCode}
          winnerName={winnerName}
          opponentLeft={opponentLeft}
          connectionStatus={connectionStatus}
          disconnectedPlayerNames={disconnectedPlayerNames}
          boardImpact={boardImpact}
          summonPopIds={summonPopIds}
          powerDeltas={powerDeltas}
          getAvatarLungeClass={getAvatarLungeClass}
          selectedHandCardId={selectedHandCardId}
          onSelectHandCardId={setSelectedHandCardId}
          selectedAttackerId={selectedAttackerId}
          pendingAttackId={pendingAttackId}
          attackCommittedId={attackCommittedId}
          isAttackDeclared={isAttackDeclared}
          activeDeclaredAttackerId={activeDeclaredAttackerId}
          pendingHelperInstanceId={pendingHelperInstanceId}
          pendingAbility={pendingAbility}
          pendingSummonSlot={pendingSummonSlot}
          summonSlotCount={summonSlotCount}
          pendingSummonLegalSlots={pendingSummonLegalSlots}
          isMulliganPending={isMulliganPending}
          mulliganSelection={mulliganSelection}
          pendingEndPhaseDiscards={pendingEndPhaseDiscards}
          isSubmittingEndPhaseDiscard={isSubmittingEndPhaseDiscard}
          pendingBt12065Choice={pendingBt12065Choice}
          pendingBt10063Choice={pendingBt10063Choice}
          manualResolution={manualResolution}
          activeRuleMode={activeRuleMode}
          combatKeywordHelpers={
            gameState.reactionWindow &&
            gameState.reactionWindow.priorityPlayerId === meId &&
            !gameState.reactionWindow.pendingReaction
              ? getEligibleCombatKeywordHelpersForReaction(gameState, meId, gameState.reactionWindow)
              : []
          }
          isHoldPriority={isHoldPriority}
          soundMuted={soundMuted}
          showEventLog={showEventLog}
          emoteMenuOpen={emoteMenuOpen}
          customEmoteText={customEmoteText}
          ownDeckZoneRef={ownDeckZoneRef}
          handFanRef={handFanRef}
          canAttackOpponentLife={canAttackOpponentLife}
          canTargetOpponentConstruct={canTargetOpponentConstruct}
          onSetFocusedOpponentId={setFocusedOpponentId}
          onInspectCard={setInspectedCard}
          onAvatarClick={handleAvatarClick}
          onConstructClick={handleConstructClick}
          onTargetEnemyConstruct={handleTargetEnemyConstruct}
          onAttackLifeZone={handleAttackLifeZone}
          onPlaceSummonInSlot={slot => {
            if (!pendingSummonSlot) return;
            const choice = pendingSummonSlot;
            setPendingSummonSlot(null);
            performAvatarSummon(choice.handCard, choice.discardIds, choice.paidCost, slot);
          }}
          onCancelPendingSummonSlot={() => setPendingSummonSlot(null)}
          onCancelPendingAbility={() => setPendingAbility(null)}
          onConfirmDeclareAttack={confirmDeclareAttack}
          onCancelAttackerSelection={() => {
            setSelectedAttackerId(null);
            setAttackCommittedId(null);
          }}
          onPayCombatHelper={(helper, keyword) => {
            if (!selectedAttackerId) return;
            const nextState = payCombatKeyword(gameState, selectedAttackerId, helper.instanceId, keyword);
            if (!nextState) {
              showNotification('ไม่สามารถใช้ความสามารถสนับสนุนการโจมตีนี้ได้');
              return;
            }
            const bonus =
              nextState.players[meId].avatarZone
                .find(card => card.instanceId === selectedAttackerId)
                ?.layerModifiers.at(-1)?.powerMod ?? 0;
            setPendingHelperInstanceId(null);
            setGameState(
              appendLogs(
                nextState,
                [`"${helper.card.name}" ใช้ ${keyword} และเพิ่ม POWER ${bonus >= 0 ? '+' : ''}${bonus}`],
                'ABILITY'
              )
            );
            showNotification(`${keyword}: POWER ${bonus >= 0 ? '+' : ''}${bonus} ให้ตัวโจมตี`);
          }}
          onInitiatePlayCard={handleInitiatePlayCard}
          onDispatchConfirmedHandAction={dispatchConfirmedHandAction}
          onStartActivateEngineAbility={startActivateEngineAbility}
          onDrawAction={handleDrawAction}
          onNextPhase={handleNextPhase}
          onToggleMulliganCard={instanceId =>
            setMulliganSelection(prev =>
              prev.includes(instanceId)
                ? prev.filter(id => id !== instanceId)
                : [...prev, instanceId]
            )
          }
          onConfirmMulligan={confirmMulligan}
          onClearEndPhaseDiscards={() => setPendingEndPhaseDiscards([])}
          onConfirmEndPhaseDiscards={confirmEndPhaseDiscards}
          onReactionCard={handleReactionCard}
          onReactionPass={handleReactionPass}
          onUseReactionCombatKeyword={handleUseReactionCombatKeyword}
          onResolveExitChoice={resolveExitChoice}
          onResolveDestructionReplacementChoice={resolveDestructionReplacementChoice}
          onResolveBt12065Choice={(himlein, mod) => {
            const win = gameState.reactionWindow;
            if (!win || !pendingBt12065Choice) {
              setPendingBt12065Choice(null);
              return;
            }
            const handCard = pendingBt12065Choice.handCard;
            setPendingBt12065Choice(null);
            if (!isHost && link) {
              link.send({
                type: 'REACTION_COMMAND',
                command: {
                  kind: 'PLAY',
                  playerId: meId,
                  windowId: win.id,
                  expectedRevision: win.revision,
                  cardInstanceId: handCard.instanceId,
                  targetInstanceId: himlein.instanceId,
                  costAttachmentId: mod.instanceId,
                },
              });
              return;
            }
            const queued = queueReactionCard(gameState, meId, handCard.instanceId, himlein.instanceId, {
              costAttachmentId: mod.instanceId,
            });
            if ('reason' in queued) {
              showNotification(queued.reason);
              return;
            }
            setGameState(
              appendLogs(
                queued.state,
                [`${handCard.card.name} วางลงบน Chain — เตรียมเปลี่ยนเป้าหมายการโจมตีมาที่ "${himlein.card.name}"`],
                'REACTION',
                meId
              )
            );
          }}
          onCancelBt12065Choice={() => setPendingBt12065Choice(null)}
          onSelectBt10063Cost={costId =>
            setPendingBt10063Choice(prev => (prev ? { ...prev, selectedCostId: costId } : null))
          }
          onResolveBt10063Choice={targetCard => {
            const win = gameState.reactionWindow;
            if (!win || !pendingBt10063Choice) {
              setPendingBt10063Choice(null);
              return;
            }
            const { handCard, selectedCostId, costCandidates } = pendingBt10063Choice;
            const chosenCost =
              costCandidates.find(c => c.instanceId === selectedCostId) ?? costCandidates[0];
            setPendingBt10063Choice(null);
            if (!isHost && link) {
              link.send({
                type: 'REACTION_COMMAND',
                command: {
                  kind: 'PLAY',
                  playerId: meId,
                  windowId: win.id,
                  expectedRevision: win.revision,
                  cardInstanceId: handCard.instanceId,
                  targetInstanceId: targetCard.instanceId,
                  costAvatarId: chosenCost.instanceId,
                },
              });
              return;
            }
            const queued = queueReactionCard(
              gameState,
              meId,
              handCard.instanceId,
              targetCard.instanceId,
              { costAvatarId: chosenCost.instanceId }
            );
            if ('reason' in queued) {
              showNotification(queued.reason);
              return;
            }
            setGameState(
              appendLogs(
                queued.state,
                [
                  `${handCard.card.name} วางลงบน Chain — ทำลาย "${chosenCost.card.name}" เพื่อทำลาย "${targetCard.card.name}"`,
                ],
                'REACTION',
                meId
              )
            );
          }}
          onCancelBt10063Choice={() => setPendingBt10063Choice(null)}
          onRespondManualOverride={respondManualOverride}
          onOpenManualControls={() => setManualControlsOpen(true)}
          onOpenManualResolverShortcut={openManualResolverShortcut}
          onToggleHoldPriority={toggleHoldPriority}
          onToggleSoundMute={toggleSoundMute}
          onToggleEventLog={() => setShowEventLog(open => !open)}
          onCloseEventLog={() => setShowEventLog(false)}
          onOpenRulebook={() => setShowRulebookModal(true)}
          onOpenKeywords={() => setShowKeywordsModal(true)}
          onOpenPause={() => setIsPaused(true)}
          onOpenLeaveOnline={() => setConfirmLeaveOnlineOpen(true)}
          onLeaveMatch={leaveMatch}
          onOpenHellModal={pid => {
            if (pid !== meId) setFocusedOpponentId(pid);
            setShowHellModalPlayerId(pid);
          }}
          onOpenVoidModal={setShowVoidModalPlayerId}
          onOpenMagicModal={setShowMagicModalPlayerId}
          onOpenConstructModal={setShowConstructModalPlayerId}
          onToggleEmoteMenu={() => setEmoteMenuOpen(open => !open)}
          onCustomEmoteTextChange={setCustomEmoteText}
          onSendFriendEmote={sendFriendEmote}
          onNotify={showNotification}
          onRestartMatch={onRestartMatch}
          onExitToMenu={onExitToMenu}
        />
      ) : (
        <>
      {/* Top Header Bar */}
      <header className={`safe-top shrink-0 min-h-9 sm:min-h-11 px-2 sm:px-3 pb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 z-30 sm:flex-nowrap ${playmatTheme.headerBarClass}`}>
        <div className="flex items-center space-x-2">
          <span className={`font-extrabold tracking-wider flex items-center gap-1 text-xs sm:text-sm whitespace-nowrap ${playmatTheme.headerBrandClass}`}>
            <Flame className="w-4 h-4 text-red-500 fill-red-500" />
            ศึกตลิ่งชัน ONLINE
          </span>
          {roomCode && (
            <span className={`hidden sm:inline-block text-[10px] px-2 py-0.5 rounded border font-mono tabular-nums ${isLightPaper ? 'bg-amber-100 border-slate-900 text-slate-950 font-bold' : 'bg-[#141821] border-amber-500/40 text-amber-300'}`}>
              ห้อง {roomCode}
            </span>
          )}
          <span className={`hidden sm:inline-block text-[10px] px-2 py-0.5 rounded border font-mono tabular-nums ${playmatTheme.headerMetaBadgeClass}`}>
            TURN {gameState.turnNumber}
          </span>
        </div>

        {/* Utility controls: Smart Auto-Pass / Bluff toggle, Audio toggle & Rulebook reference */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={toggleHoldPriority}
            aria-pressed={isHoldPriority}
            aria-label={isHoldPriority ? 'โหมดบลัฟเปิดอยู่ (หยุดทุกจังหวะตอบโต้) — คลิกเพื่อกลับเป็น Auto-Pass' : 'Smart Auto-Pass เปิดอยู่ — คลิกเพื่อเปิดโหมดบลัฟ'}
            title={isHoldPriority ? 'โหมดบลัฟเปิดอยู่: หยุดรอทุกจังหวะตอบโต้แม้ไม่มีการ์ดใช้ได้' : 'Smart Auto-Pass เปิดอยู่: ข้ามจังหวะที่ไม่มีการ์ด/ความสามารถใช้ได้อัตโนมัติ'}
            className={`flex h-7 items-center gap-1 px-2 text-[10px] font-semibold transition ${
              isHoldPriority ? playmatTheme.buttons.iconActiveClass : playmatTheme.buttons.autoPassActiveClass
            }`}
          >
            {isHoldPriority ? (
              <Hand className={`h-3.5 w-3.5 ${isLightPaper ? 'text-slate-950' : 'text-amber-300'}`} aria-hidden="true" />
            ) : (
              <FastForward className={`h-3.5 w-3.5 ${isLightPaper ? 'text-emerald-800' : 'text-emerald-400'}`} aria-hidden="true" />
            )}
            <span className="hidden sm:inline">{isHoldPriority ? 'บลัฟ' : 'Auto-Pass'}</span>
          </button>
          <button
            type="button"
            onClick={toggleSoundMute}
            aria-label={soundMuted ? 'เปิดเสียงประกอบ' : 'ปิดเสียงประกอบ'}
            title={soundMuted ? 'เปิดเสียงประกอบ' : 'ปิดเสียงประกอบ'}
            className={`flex h-7 items-center gap-1 px-2 text-[10px] font-semibold transition ${playmatTheme.buttons.iconUtilityClass}`}
          >
            {soundMuted ? <VolumeX className="h-3.5 w-3.5 text-slate-500" /> : <Volume2 className={`h-3.5 w-3.5 ${isLightPaper ? 'text-amber-700' : 'text-amber-400'}`} />}
            <span className="hidden sm:inline">{soundMuted ? 'ปิดเสียง' : 'เสียง'}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowRulebookModal(true)}
            aria-label="เปิดคู่มือกติกา v3.2"
            className={`flex h-7 items-center gap-1 px-2 text-[10px] font-semibold transition ${playmatTheme.buttons.iconUtilityClass}`}
          >
            <BookOpen className={`h-3.5 w-3.5 ${isLightPaper ? 'text-amber-700' : 'text-amber-400'}`} />
            <span className="hidden sm:inline">กติกา v3.2</span>
          </button>
          {isOnline && !winnerName && (
            <button
              type="button"
              onClick={() => setConfirmLeaveOnlineOpen(true)}
              aria-label="ออกจากห้อง (Leave Match)"
              title="ออกจากห้อง (Leave Match)"
              className={`flex h-7 items-center gap-1 px-2 text-[10px] font-semibold transition ${
                isLightPaper
                  ? 'paper-btn border-red-800 bg-red-100 text-red-950 hover:bg-red-200'
                  : 'sketch-btn border-red-500/60 bg-red-950/70 text-red-200 hover:bg-red-900/80'
              }`}
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">ออกจากห้อง</span>
            </button>
          )}
          <span className={`sm:hidden text-[10px] px-2 py-0.5 rounded-md border-2 font-mono tabular-nums font-bold ${playmatTheme.headerMetaBadgeClass}`}>
            T{gameState.turnNumber}
          </span>
        </div>
      </header>

      {gameState.pendingExitPrevention?.preventionPlayerId === meId && !gameState.pendingExitPrevention.usedActivatedPrevention && (() => {
        const pending = gameState.pendingExitPrevention;
        const target = Object.values(gameState.players).flatMap(player => [...player.avatarZone, ...player.constructZone])
          .find(card => card.instanceId === pending.targetCardId);
        const abilities = target?.preventionShields?.filter(shield => shield.kind === 'DESTRUCTION' && shield.mode === 'ACTIVATED') ?? [];
        return <section aria-label="Exit prevention choice" aria-live="polite" className="z-30 flex flex-wrap items-center gap-2 border-b border-sky-400/40 bg-sky-950/95 px-3 py-2 text-xs text-sky-100">
          <p className="mr-auto">{target?.card.name ?? 'การ์ด'} กำลังจะออกจากสนาม — ใช้การป้องกันแบบสั่งใช้ได้หนึ่งครั้ง</p>
          {abilities.map(ability => <button key={ability.id} type="button" onClick={() => resolveExitChoice(ability.id)} className="rounded bg-sky-300 px-3 py-1.5 font-bold text-slate-950">ใช้การป้องกัน</button>)}
          <button type="button" onClick={() => resolveExitChoice()} className="rounded border border-sky-200 px-3 py-1.5">ไม่ใช้ / ดำเนินการต่อ</button>
        </section>;
      })()}

      {gameState.pendingDestructionReplacement?.decisionPlayerId === meId && (() => {
        const pending = gameState.pendingDestructionReplacement;
        const target = Object.values(gameState.players).flatMap(player => player.avatarZone)
          .find(card => card.instanceId === pending.targetCardId);
        return (
          <section
            aria-label="Destruction replacement choice"
            aria-live="polite"
            className="z-30 flex flex-wrap items-center gap-2 border-b border-amber-400/50 bg-amber-950/95 px-3 py-2 text-xs text-amber-100"
          >
            <p className="mr-auto font-medium">
              {target?.card.name ?? 'Avatar'} กำลังจะถูกทำลาย — เลือกการ์ดแทนการถูกทำลาย
            </p>
            {pending.candidates.map(candidate => (
              candidate.action === 'EQUIP_FROM_HELL_REPLACEMENT' && target?.isRested ? (
                <React.Fragment key={candidate.substituteInstanceId}>
                  <button
                    type="button"
                    onClick={() => resolveDestructionReplacementChoice(candidate.substituteInstanceId, true)}
                    className="rounded bg-amber-400 px-3 py-1.5 font-bold text-slate-950 hover:bg-amber-300"
                  >
                    {candidate.label} + ตื่น
                  </button>
                  <button
                    type="button"
                    onClick={() => resolveDestructionReplacementChoice(candidate.substituteInstanceId, false)}
                    className="rounded border border-amber-300/80 bg-amber-900/70 px-3 py-1.5 font-bold text-amber-100 hover:bg-amber-800/80"
                  >
                    {candidate.label} (คงสภาพนอน)
                  </button>
                </React.Fragment>
              ) : (
                <button
                  key={candidate.substituteInstanceId}
                  type="button"
                  onClick={() => resolveDestructionReplacementChoice(candidate.substituteInstanceId)}
                  className="rounded bg-amber-400 px-3 py-1.5 font-bold text-slate-950 hover:bg-amber-300"
                >
                  {candidate.label}
                </button>
              )
            ))}
            <button
              type="button"
              onClick={() => resolveDestructionReplacementChoice()}
              className="rounded border border-amber-300/70 px-3 py-1.5 hover:bg-amber-900/60"
            >
              ไม่ใช้สิทธิ์ (ปล่อยถูกทำลาย)
            </button>
          </section>
        );
      })()}

      {pendingBt12065Choice && gameState.reactionWindow?.priorityPlayerId === meId && (
        <section
          aria-label="BT12-065 attachment cost choice"
          aria-live="polite"
          className="z-30 flex flex-wrap items-center gap-2 border-b border-sky-400/50 bg-sky-950/95 px-3 py-2 text-xs text-sky-100"
        >
          <p className="mr-auto font-medium">
            {pendingBt12065Choice.handCard.card.name}: เลือก {'{mod}'} บน &quot;ฮิมไลน์&quot; 1 ใบกลับเข้าใต้ Deck เพื่อเปลี่ยนเป้าหมายการโจมตี
          </p>
          {pendingBt12065Choice.candidates.map(({ himlein, mod }) => (
            <button
              key={mod.instanceId}
              type="button"
              onClick={() => {
                const win = gameState.reactionWindow;
                if (!win) {
                  setPendingBt12065Choice(null);
                  return;
                }
                const handCard = pendingBt12065Choice.handCard;
                setPendingBt12065Choice(null);
                if (!isHost && link) {
                  link.send({
                    type: 'REACTION_COMMAND',
                    command: {
                      kind: 'PLAY',
                      playerId: meId,
                      windowId: win.id,
                      expectedRevision: win.revision,
                      cardInstanceId: handCard.instanceId,
                      targetInstanceId: himlein.instanceId,
                      costAttachmentId: mod.instanceId
                    }
                  });
                  return;
                }
                const queued = queueReactionCard(gameState, meId, handCard.instanceId, himlein.instanceId, { costAttachmentId: mod.instanceId });
                if ('reason' in queued) {
                  showNotification(queued.reason);
                  return;
                }
                setGameState(appendLogs(
                  queued.state,
                  [`${handCard.card.name} วางลงบน Chain — เตรียมเปลี่ยนเป้าหมายการโจมตีมาที่ "${himlein.card.name}"`],
                  'REACTION',
                  meId
                ));
              }}
              className="rounded bg-sky-400 px-3 py-1.5 font-bold text-slate-950 hover:bg-sky-300"
            >
              เก็บ {mod.card.name} ใต้ Deck → รับแทนด้วย {himlein.card.name}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setPendingBt12065Choice(null)}
            className="rounded border border-sky-300/70 px-3 py-1.5 hover:bg-sky-900/60"
          >
            ยกเลิก
          </button>
        </section>
      )}

      {pendingBt10063Choice && gameState.reactionWindow?.priorityPlayerId === meId && (
        <section
          aria-label="BT10-063 mango roots cost and target choice"
          aria-live="polite"
          className="z-30 flex flex-wrap items-center gap-2 border-b border-emerald-400/50 bg-emerald-950/95 px-3 py-2 text-xs text-emerald-100"
        >
          <p className="w-full font-medium">
            {pendingBt10063Choice.handCard.card.name}: 1) เลือก Avatar &quot;มะม่วง&quot; {'{ต้นไม้}'} ฝ่ายเราเพื่อทำลายเป็น Cost แล้ว 2) เลือกการ์ดบนสนามฝ่ายตรงข้าม 1 ใบเพื่อทำลาย
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold text-amber-300">Cost (ฝ่ายเรา):</span>
            {pendingBt10063Choice.costCandidates.map(costAv => {
              const active = pendingBt10063Choice.selectedCostId === costAv.instanceId;
              return (
                <button
                  key={costAv.instanceId}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPendingBt10063Choice(prev => prev ? { ...prev, selectedCostId: costAv.instanceId } : null)}
                  className={`rounded px-2.5 py-1 text-[11px] font-bold transition ${active ? 'bg-amber-400 text-slate-950 ring-2 ring-amber-200' : 'border border-amber-400/50 bg-slate-900 text-amber-200 hover:bg-amber-950/60'}`}
                >
                  {costAv.card.name} (PWR {costAv.card.power})
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold text-rose-300">เป้าหมาย (สนามอีกฝ่าย):</span>
            {pendingBt10063Choice.targetCandidates.map(targetCard => (
              <button
                key={targetCard.instanceId}
                type="button"
                onClick={() => {
                  const win = gameState.reactionWindow;
                  if (!win) {
                    setPendingBt10063Choice(null);
                    return;
                  }
                  const { handCard, selectedCostId, costCandidates } = pendingBt10063Choice;
                  const chosenCost = costCandidates.find(c => c.instanceId === selectedCostId) ?? costCandidates[0];
                  setPendingBt10063Choice(null);
                  if (!isHost && link) {
                    link.send({
                      type: 'REACTION_COMMAND',
                      command: {
                        kind: 'PLAY',
                        playerId: meId,
                        windowId: win.id,
                        expectedRevision: win.revision,
                        cardInstanceId: handCard.instanceId,
                        targetInstanceId: targetCard.instanceId,
                        costAvatarId: chosenCost.instanceId
                      }
                    });
                    return;
                  }
                  const queued = queueReactionCard(gameState, meId, handCard.instanceId, targetCard.instanceId, {
                    costAvatarId: chosenCost.instanceId
                  });
                  if ('reason' in queued) {
                    showNotification(queued.reason);
                    return;
                  }
                  setGameState(appendLogs(
                    queued.state,
                    [`${handCard.card.name} วางลงบน Chain — ทำลาย "${chosenCost.card.name}" เพื่อทำลาย "${targetCard.card.name}"`],
                    'REACTION',
                    meId
                  ));
                }}
                className="rounded bg-rose-400 px-2.5 py-1 text-[11px] font-bold text-slate-950 hover:bg-rose-300"
              >
                ทำลาย {targetCard.card.name} ({targetCard.card.type})
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setPendingBt10063Choice(null)}
            className="ml-auto rounded border border-emerald-300/70 px-3 py-1 hover:bg-emerald-900/60"
          >
            ยกเลิก
          </button>
        </section>
      )}

      {gameState.pendingEndPhaseDiscardPlayerId === meId && pendingEndPhaseDiscards !== null && (
        <section aria-label="End Phase hand discard" aria-live="polite" className={`z-40 flex items-center gap-2 bg-amber-950/95 px-3 py-2 text-xs text-amber-100 ${isCompactViewport ? 'fixed inset-x-1 top-11 flex-nowrap rounded-lg border border-amber-400/40 shadow-lg' : 'flex-wrap border-b border-amber-400/40'}`}>
          <p className="mr-auto">เลือก {Math.max(0, me.hand.length - 7)} ใบเพื่อทิ้งลงนรก ({pendingEndPhaseDiscards.length} เลือกแล้ว){isSubmittingEndPhaseDiscard ? ' — กำลังรอการยืนยันจากเจ้าของห้อง' : ''}</p>
          <button type="button" disabled={isSubmittingEndPhaseDiscard} onClick={() => setPendingEndPhaseDiscards([])} className="rounded border border-slate-500 px-3 py-1.5 disabled:opacity-50">ล้างที่เลือก</button>
          <button type="button" disabled={isSubmittingEndPhaseDiscard || pendingEndPhaseDiscards.length !== Math.max(0, me.hand.length - 7)} onClick={confirmEndPhaseDiscards} className="rounded bg-amber-400 px-3 py-1.5 font-bold text-slate-950 disabled:opacity-50">{isSubmittingEndPhaseDiscard ? 'กำลังส่ง…' : 'ยืนยันการทิ้ง'}</button>
        </section>
      )}

      {gameState.pendingManualOverride && (
        <ManualOverrideBanner
          pending={gameState.pendingManualOverride}
          state={gameState}
          meId={meId}
          onApprove={() => respondManualOverride(true)}
          onReject={() => respondManualOverride(false)}
        />
      )}

      {manualResolution && activeRuleMode === 'HYBRID' && !gameState.pendingManualOverride && (
        <section aria-label="Manual Effect Resolution" aria-live="polite" className="z-30 flex flex-wrap items-center gap-2 border-b border-amber-400/50 bg-red-950/95 px-3 py-2 text-xs text-amber-100">
          <div className="mr-auto min-w-0">
            <p className="font-bold">
              Manual Effect Resolution · {manualResolution.card.name}
              <span className="ml-1.5 rounded border border-amber-400/70 bg-red-950/90 px-1.5 py-0.5 text-[9px] font-black tracking-widest text-amber-300">{manualResolution.status}</span>
            </p>
            <p className="text-[10px] text-amber-200 line-clamp-2">{manualResolution.card.mainEffect}</p>
            {manualResolution.fallbackReason && (
              <p data-testid="manual-banner-fallback-reason" className="mt-0.5 text-[10px] font-semibold text-amber-100">
                สาเหตุที่เปิด Manual: {manualResolution.fallbackReason}
              </p>
            )}
          </div>
          {isMyTurn && !gameState.reactionWindow && !gameState.pendingDeckChoice && !gameState.pendingHellChoice && !gameState.pendingModalChoice && (
            <button type="button" onClick={() => setManualControlsOpen(true)} className="rounded bg-amber-400 px-3 py-1.5 font-bold text-slate-950">
              เปิดช่องทางจัดการด้วยมือ
            </button>
          )}
        </section>
      )}

      {gameState.pendingDeckChoice && gameState.pendingDeckChoice.authorizedViewerId !== meId && (
        <div role="status" className="z-30 border-b border-amber-400/40 bg-amber-950/95 px-3 py-2 text-xs text-amber-100">
          กำลังรอ {gameState.players[gameState.pendingDeckChoice.authorizedViewerId]?.name ?? 'ผู้เล่น'} เลือกการ์ดจาก Deck…
        </div>
      )}
      {gameState.pendingHellChoice && gameState.pendingHellChoice.authorizedViewerId !== meId && (
        <div role="status" className="z-30 border-b border-red-400/40 bg-red-950/95 px-3 py-2 text-xs text-red-100">
          กำลังรอ {gameState.players[gameState.pendingHellChoice.authorizedViewerId]?.name ?? 'ผู้เล่น'} เลือกการ์ดจากนรก…
        </div>
      )}
      {gameState.pendingModalChoice && gameState.pendingModalChoice.authorizedViewerId !== meId && (
        <div role="status" className="z-30 border-b border-amber-400/40 bg-amber-950/95 px-3 py-2 text-xs text-amber-100">
          กำลังรอ {gameState.players[gameState.pendingModalChoice.authorizedViewerId]?.name ?? 'ผู้เล่น'} เลือกปฏิบัติ ({gameState.pendingModalChoice.sourceCardName})…
        </div>
      )}

      {gameState.reactionWindow && (() => {
        const rw = gameState.reactionWindow;
        const isMyPriority = rw.priorityPlayerId === meId && !rw.pendingReaction;
        const eligibleReactCards = isMyPriority ? getEligibleReactionCards(gameState, meId) : [];
        const reactiveFieldAbilities = isMyPriority
          ? me.avatarZone.flatMap(avatar => [
              ...deriveLegalActivatedAbilities(gameState, meId, avatar, 'avatarZone')
                .filter(ab => ab.canActivate)
                .map(ab => ({ card: avatar, ability: ab })),
              ...avatar.attachedInstances.flatMap(att =>
                deriveLegalActivatedAbilities(gameState, meId, att, 'attached')
                  .filter(ab => ab.canActivate)
                  .map(ab => ({ card: att, ability: ab }))
              )
            ])
          : [];
        const reactiveHandAbilities = isMyPriority
          ? me.hand.flatMap(handCard =>
              deriveLegalActivatedAbilities(gameState, meId, handCard, 'hand')
                .filter(ab => ab.canActivate)
                .map(ab => ({ card: handCard, ability: ab }))
            )
          : [];
        const reactiveAbilities = [...reactiveHandAbilities, ...reactiveFieldAbilities];
        const combatKeywordHelpers = isMyPriority
          ? getEligibleCombatKeywordHelpersForReaction(gameState, meId, rw)
          : [];
        const defendingPlayerId = gameState.battleContext?.targetPlayerId;
        const isPotentialDefender = rw.trigger.actorId !== meId && (!defendingPlayerId || defendingPlayerId === meId);
        const hasBodyguardOrShield = isMyPriority && me.avatarZone.some(a =>
          (isPotentialDefender && !a.isRested && avatarHasKeyword(a, 'โล่มนุษย์', gameState.turnNumber) && (rw.trigger.type === 'ATTACK_DECLARED' || rw.trigger.type === 'AVATAR_TARGETED')) ||
          ((!rw.trigger.targetInstanceId || rw.trigger.targetInstanceId === a.instanceId) &&
            a.preventionShields?.some(s => s.kind === 'DESTRUCTION' && s.mode === 'ACTIVATED' && s.usesRemaining !== 0) &&
            rw.trigger.type === 'AVATAR_WOULD_BE_DESTROYED')
        );
        return (
          <ReactionWindowBanner
            gameState={gameState}
            meId={meId}
            eligibleReactCards={eligibleReactCards}
            reactiveAbilities={reactiveAbilities}
            combatKeywordHelpers={combatKeywordHelpers}
            hasBodyguardOrShield={hasBodyguardOrShield}
            isHoldPriority={isHoldPriority}
            theme={playmatTheme}
            onPlayReactCard={handleReactionCard}
            onActivateAbility={startActivateEngineAbility}
            onUseCombatKeyword={handleUseReactionCombatKeyword}
            onPass={handleReactionPass}
          />
        );
      })()}

      {/* Pending Ability Target Banner */}
      {pendingAbility && (
        <div className="bg-amber-500 text-slate-950 font-bold text-xs px-4 py-1.5 flex items-center justify-between z-30 shadow-lg">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 animate-pulse" />
            <span>{pendingAbility.prompt}</span>
          </div>
          {(!pendingAbility.reaction || (link && !isHost)) && (
            <button
              onClick={() => setPendingAbility(null)}
              className="px-2 py-0.5 rounded bg-slate-950/20 hover:bg-slate-950/30 text-[11px]"
            >
              ข้าม/ยกเลิก
            </button>
          )}
        </div>
      )}

      {/* Avatar Zone slot chooser banner (Rule Book 3.2 Board Area 1): the paid
          summon is placed by tapping one of the highlighted on-mat slots —
          ช่อง 1..4, expanding to ช่อง 1..6 while Tokens are active. */}
      {pendingSummonSlot && (
        <div className="bg-amber-500 text-slate-950 font-bold text-xs px-4 py-1.5 flex items-center justify-between gap-2 z-30 shadow-lg">
          <span className="min-w-0 truncate">
            เลือกช่อง Avatar Zone สำหรับ &quot;{pendingSummonSlot.handCard.card.name}&quot; — แตะช่องที่ไฮไลต์บนสนาม (ช่อง 1–{summonSlotCount})
          </span>
          <button
            type="button"
            onClick={() => setPendingSummonSlot(null)}
            className="shrink-0 px-2 py-0.5 rounded bg-slate-950/20 hover:bg-slate-950/30 text-[11px]"
          >
            ยกเลิก
          </button>
        </div>
      )}

      {isEliminated && !winnerName && (
        <div role="status" className="bg-red-950 text-red-200 text-xs font-semibold px-4 py-1.5 z-30 border-b border-red-800 flex flex-wrap items-center justify-between gap-2">
          <span>คุณถูกกำจัดออกจากเกมแล้ว — กำลังรับชมจนจบเกม</span>
          {!isOnline && (onRestartMatch || onExitToMenu) && (
            <div className="flex items-center gap-1.5">
              {onRestartMatch && (
                <button
                  type="button"
                  onClick={onRestartMatch}
                  className="rounded-md border border-amber-400/50 bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-bold text-amber-200 transition hover:bg-amber-500/30"
                >
                  เริ่มเกมใหม่
                </button>
              )}
              {onExitToMenu && (
                <button
                  type="button"
                  onClick={onExitToMenu}
                  className="rounded-md border border-red-400/50 bg-red-900/60 px-2.5 py-0.5 text-[11px] font-bold text-red-100 transition hover:bg-red-800/80"
                >
                  กลับหน้าหลัก
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Online Reconnecting Banner (Ad-Mua partial peer drop) / Blocking Overlay */}
      {isOnline && !winnerName && !opponentLeft && (
        <ReconnectionOverlay
          status={connectionStatus}
          roomCode={roomCode}
          reconnectingNames={(connectionStatus.reconnectingPlayerIds ?? []).map(id => gameState.players[id]?.name ?? id)}
          onLeaveMatch={leaveMatch}
        />
      )}

      {/* PR3: name every disconnected peer in a 3-4 player room instead of one boolean banner. */}
      {disconnectedPlayerNames.length > 0 && !winnerName && !opponentLeft && (
        <div role="status" className="bg-red-950/90 text-red-200 text-[11px] font-semibold px-4 py-1 z-30 border-b border-red-800">
          ผู้เล่นหลุดการเชื่อมต่อ: {disconnectedPlayerNames.join(', ')} — ถูกกำจัดออกจากเกมแล้ว
        </div>
      )}

      {isAttackLockedInFirstRound && !isEliminated && (
        <div role="status" className="bg-purple-950 text-purple-200 text-[11px] px-4 py-1 z-30 border-b border-purple-800">
          โหมดอัดมั่ว: รอบที่ 1 ห้ามโจมตีและข้าม Battle Phase จนกว่าทุกคนจะจบเทิร์นแรก (เทิร์น {gameState.turnNumber}/{Object.keys(gameState.players).length})
        </div>
      )}

      {/* Main Playmat + Side Event Log */}
      <main className={`flex-1 flex min-w-0 w-full overflow-hidden relative ${boardImpact ? 'bot-board-shake' : ''}`}>
        {/* Official Playmat Arena — dark marker felt or ruled notebook paper depending on user theme. */}
        <div className={`${playmatTheme.feltSurfaceClass} relative flex min-h-0 min-w-0 w-full flex-1 overflow-hidden`}>
          {/* Diegetic playmat art: subtle card-back emblem watermark & corner brackets on dark marker felt. */}
          {!isLightPaper && (
            <>
              <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center">
                <img
                  src={CARD_BACK_SRC}
                  alt=""
                  className="max-h-[72%] max-w-[46%] object-contain opacity-[0.04] mix-blend-screen"
                />
              </div>
              <span aria-hidden="true" className="bot-corner bot-corner-tl" />
              <span aria-hidden="true" className="bot-corner bot-corner-tr" />
              <span aria-hidden="true" className="bot-corner bot-corner-bl" />
              <span aria-hidden="true" className="bot-corner bot-corner-br" />
            </>
          )}
          <div className="relative z-10 flex min-h-0 min-w-0 w-full flex-1 flex-col justify-start gap-1 p-1 sm:p-2 overflow-y-auto overflow-x-hidden no-scrollbar">
          {/* ==================== OPPONENT PLAYMAT BOARDS (2/3/4-player layouts) ==================== */}
          {/* 2 players: one full-width mirrored board. 3 players: two boards side by side.
              4 players: three boards in a responsive row — every participant keeps a clearly
              identifiable board area with the official Rule Book 3.2 zone relationships. */}
          {useSummaryPods ? (
            /* PR3: compact 3-4 player strip — one summary pod per seat, the focused
               seat's full board expands beneath it (accordion, auto-follows the turn). */
            <div role="list" aria-label="แถบสรุปคู่แข่ง (โหมดอัดมั่ว)" className="shrink-0 space-y-1">
              {opponentPods.map(pod => (
                <div key={pod.playerId} role="listitem" className="space-y-1">
                  <OpponentSummaryPod
                    pod={pod}
                    canAttackLife={canAttackOpponentLife(pod.playerId)}
                    isLight={isLightPaper}
                    onAttackLife={() => handleAttackLifeZone(pod.playerId)}
                    onToggle={() => handleOpponentPodTap(pod)}
                    onInspectHell={() => setShowHellModalPlayerId(pod.playerId)}
                    onInspectVoid={() => setShowVoidModalPlayerId(pod.playerId)}
                    onInspectMagic={() => setShowMagicModalPlayerId(pod.playerId)}
                    onInspectConstruct={() => setShowConstructModalPlayerId(pod.playerId)}
                    onInspectTopDeck={setInspectedCard}
                  />
                  {pod.isFocused && renderOpponentBoard(pod.playerId, true)}
                </div>
              ))}
            </div>
          ) : (
            <>
              <div
                className={
                  opponentIds.length >= 3
                    ? 'grid shrink-0 grid-cols-1 gap-2 md:grid-cols-3'
                    : opponentIds.length === 2
                      ? 'grid shrink-0 grid-cols-1 gap-2 md:grid-cols-2'
                      : 'shrink-0'
                }
              >
                {opponentIds.map(boardPlayerId => renderOpponentBoard(boardPlayerId, opponentIds.length > 1))}
              </div>
              {/* Eliminated players never vanish from the strip: muted pods keep the
                  elimination round and reason visible on every viewport size. */}
              {eliminatedPods.length > 0 && (
                <div role="list" aria-label="ผู้เล่นที่ถูกกำจัด" className="shrink-0 space-y-1">
                  {eliminatedPods.map(pod => (
                    <div key={pod.playerId} role="listitem">
                      <OpponentSummaryPod
                        pod={pod}
                        isLight={isLightPaper}
                        onToggle={() => handleOpponentPodTap(pod)}
                        onInspectHell={() => setShowHellModalPlayerId(pod.playerId)}
                        onInspectVoid={() => setShowVoidModalPlayerId(pod.playerId)}
                        onInspectMagic={() => setShowMagicModalPlayerId(pod.playerId)}
                        onInspectConstruct={() => setShowConstructModalPlayerId(pod.playerId)}
                        onInspectTopDeck={setInspectedCard}
                      />
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          <PhaseTracker
            currentPhase={gameState.currentPhase}
            turnNumber={gameState.turnNumber}
            activePlayerName={gameState.players[activePlayerId]?.name ?? ''}
            isMyTurn={isMyTurn}
            priorityPlayerName={gameState.reactionWindow ? gameState.players[gameState.reactionWindow.priorityPlayerId]?.name : undefined}
            isPriorityMine={gameState.reactionWindow?.priorityPlayerId === meId}
            theme={playmatTheme}
          />

          {/* ==================== SHARED CENTER & MY TOP ROW (Matches Playmat Top Row!) ==================== */}
          {/* Construct Zone (Left 37%) | Land Magic Zone (Center 26%) | Dark Dimension (Right 37%) */}
          <div className="grid shrink-0 grid-cols-12 gap-1.5 sm:gap-2 sm:my-1 items-stretch">
            {/* Construct Zone (Left ~37% -> 4.5 cols, use col-span-5) */}
            <div className={`${playmatTheme.zones.construct.playerSurface} col-span-5 p-1.5 sm:p-2 flex flex-col justify-between min-h-[4.25rem] sm:min-h-[7.25rem]`}>
              {!isLightPaper && <SketchBorderOverlay variant="construct" />}
              <button
                type="button"
                onClick={() => setShowConstructModalPlayerId(meId)}
                aria-label={`ดูการ์ดใน Construct Zone ของ ${me.name}`}
                className="relative z-10 flex cursor-pointer items-center justify-end text-[10px] hover:opacity-90"
              >
                <span className={`rounded px-1.5 py-px font-mono text-[10px] font-bold ${playmatTheme.zones.construct.countBadgeClass}`}>{me.constructZone.length}/3</span>
              </button>
              <div className="relative z-10 flex flex-1 items-center justify-center sm:justify-start gap-1.5 sm:gap-2 mt-0.5 overflow-x-auto no-scrollbar py-0.5">
                {me.constructZone.length === 0 ? null : (
                  me.constructZone.map(cons => {
                    const readyConstructAbility =
                      isMyTurn && !gameState.reactionWindow
                        ? deriveLegalActivatedAbilities(gameState, meId, cons, 'constructZone').find(a => a.canActivate)
                        : undefined;
                    return (
                      <div key={cons.instanceId} className={`relative flex shrink-0 flex-col items-center ${summonPopIds[cons.instanceId] ? 'bot-card-summon-pop' : ''}`}>
                        <CardView
                          cardInstance={cons}
                          size={isCompactViewport ? 'xs' : 'sm'}
                          className={readyConstructAbility ? 'sketch-hand-glow' : ''}
                          onClick={() => handleConstructClick(cons)}
                          onInspect={() => setInspectedCard(cons)}
                        />
                        {readyConstructAbility && (
                          <button
                            type="button"
                            onPointerDown={e => e.stopPropagation()}
                            onClick={e => {
                              e.stopPropagation();
                              startActivateEngineAbility(cons, readyConstructAbility);
                            }}
                            title={readyConstructAbility.label}
                            className="absolute -top-2 right-0 z-30 inline-flex min-h-[22px] items-center gap-0.5 rounded bg-amber-500 px-2 py-0.5 text-[9px] font-black text-slate-950 shadow-md ring-1 ring-amber-200/70 transition hover:bg-amber-400"
                          >
                            <Zap className="h-2.5 w-2.5" />
                            สั่งใช้
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
              {/* Torn parchment banner + '?' marker badge along bottom rim (non-interactive) */}
              <div className="pointer-events-none absolute -bottom-2 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1">
                <SketchParchmentBanner label="CONSTRUCT" size="xs" />
                <SketchConstructQuestionBadge />
              </div>
            </div>

            {/* Land Magic Zone (Center ~20% -> col-span-2) */}
            {(() => {
              const landCard = gameState.landMagicZone;
              const readyLandAbility = landCard
                ? deriveLegalActivatedAbilities(gameState, meId, landCard, 'landMagicZone').find(a => a.canActivate)
                : undefined;
              return (
                <div
                  onClick={() => landCard && setInspectedCard(landCard)}
                  className={`${playmatTheme.zones.land.playerSurface} col-span-2 p-1.5 flex flex-col items-center justify-center text-center cursor-pointer transition ${
                    readyLandAbility
                      ? 'ring-2 ring-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.45)]'
                      : 'hover:brightness-105'
                  }`}
                >
                  {!isLightPaper && <SketchBorderOverlay variant="land" />}
                  <SketchLandMountainIcon className="absolute left-1 top-1 z-[1] opacity-90" />
                  {landCard ? (
                    <div className="relative z-10 flex w-full flex-col items-center pt-1">
                      <img
                        src={landCard.card.imageUrl}
                        alt=""
                        crossOrigin="anonymous"
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        className="h-8 w-6 shrink-0 rounded object-cover border border-sky-200/70 shadow"
                        onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                      />
                      <span className={`text-[9px] font-semibold mt-0.5 truncate max-w-full ${playmatTheme.zones.land.cardNameClass}`}>
                        {landCard.nameOverride ?? landCard.card.name}
                      </span>
                      {readyLandAbility && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            startActivateEngineAbility(landCard, readyLandAbility);
                          }}
                          className="mt-0.5 inline-flex items-center gap-0.5 rounded bg-amber-500 px-1.5 py-px text-[8px] font-black text-slate-950 shadow hover:bg-amber-400"
                        >
                          <Zap className="h-2.5 w-2.5" />
                          สั่งใช้
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="sr-only">LAND</span>
                  )}
                  <div className="pointer-events-none absolute -bottom-2 left-1/2 z-20 -translate-x-1/2">
                    <SketchParchmentBanner label="LAND" size="xs" />
                  </div>
                </div>
              );
            })()}

            {/* Dark Dimension Zone (Rule Book 3.2 Zone 7 — มิติมืด, public banish pile) */}
            <div
              onClick={() => setShowVoidModalPlayerId(meId)}
              className={`${playmatTheme.zones.darkDimension.playerSurface} col-span-5 p-1.5 sm:p-2 flex flex-col justify-between min-h-[2rem] sm:min-h-[56px] cursor-pointer hover:brightness-105 transition`}
              title="คลิกเพื่อดูการ์ดในมิติมืด"
            >
              {!isLightPaper && <SketchVoidNebula />}
              <div className="relative z-10 flex items-center justify-end text-[10px]">
                <span className={`rounded px-1.5 py-px font-mono text-[10px] font-bold ${playmatTheme.zones.darkDimension.countBadgeClass}`}>
                  {me.darkDimension.length}
                </span>
              </div>
              {/* The most recently banished card shows its face on top of the pile. */}
              {(() => {
                const topVoidCard = pileTopCard(me.darkDimension);
                return topVoidCard ? (
                  <div className="relative z-10 flex items-center justify-center gap-1.5">
                    <img
                      src={topVoidCard.card.imageUrl}
                      alt={`การ์ดใบล่าสุดในมิติมืด: ${topVoidCard.card.name}`}
                      crossOrigin="anonymous"
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="h-9 w-6 sm:h-10 sm:w-7 rounded object-cover border border-purple-300/70 shadow"
                      onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                    />
                    <div className="flex flex-col text-left leading-tight">
                      <span className={`text-[9px] sm:text-[11px] font-bold tracking-wide ${playmatTheme.zones.darkDimension.labelClass}`}>
                        DARK DIMENSION
                      </span>
                      <span className={`text-[9px] sm:text-[10px] font-bold ${playmatTheme.zones.darkDimension.emptyTextClass}`}>
                        มิติมืด
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="relative z-10 flex flex-1 flex-col items-center justify-center text-center leading-tight">
                    <span className={`text-[10px] sm:text-xs font-bold tracking-wider ${playmatTheme.zones.darkDimension.labelClass}`}>
                      DARK DIMENSION
                    </span>
                    <span className={`text-[10px] sm:text-xs font-bold ${playmatTheme.zones.darkDimension.emptyTextClass}`}>
                      มิติมืด
                    </span>
                  </div>
                );
              })()}
            </div>
          </div>

          {/* ==================== MY PLAYMAT HALF (EXACT OFFICIAL PROPORTIONS) ==================== */}
          {!isCompactViewport && (
            isLightPaper ? (
              <div className="my-0.5 flex items-center gap-2 px-1" aria-hidden="true">
                <span className="h-px flex-1 bg-slate-400/70" />
                <span className="font-sketch text-[10px] font-extrabold tracking-widest text-slate-700">สนามของคุณ</span>
                <span className="h-px flex-1 bg-slate-400/70" />
              </div>
            ) : (
              <OrnamentDivider className="my-0.5" label="สนามของคุณ" />
            )
          )}
          {/* flex-1: the arena absorbs spare viewport height so tall phones get a bigger
              board instead of dead gaps between the zones (justify-between spread them out). */}
          <div className={`${playmatTheme.portraitBoardShellClass} flex min-w-0 w-full flex-1 flex-col rounded-2xl p-1 sm:p-2`}>
            <div className="grid min-w-0 w-full flex-1 grid-cols-12 grid-rows-[minmax(0,1fr)] gap-1 sm:gap-2 items-stretch">
              {/* LEFT COLUMN: LIFE ZONE (Full Height spanning Avatar + Magic rows) */}
              <div className={`${playmatTheme.zones.life.playerSurface} min-w-0 overflow-hidden ${isCompactViewport ? 'col-span-3' : 'col-span-2'} p-1 sm:p-1.5 flex flex-col items-center justify-between gap-1`}>
                {!isLightPaper && <SketchBorderOverlay variant="life" />}
                {!isLightPaper && <SketchLifeDoodles />}
                {/* Top & bottom yellow-black caution striped tape */}
                <span aria-hidden="true" className="sketch-caution-tape pointer-events-none absolute inset-x-0 top-0 z-[2] h-1.5 sm:h-2" />
                <span aria-hidden="true" className="sketch-caution-tape pointer-events-none absolute inset-x-0 bottom-0 z-[2] h-1.5 sm:h-2" />

                <div className={`relative z-10 mt-1.5 flex w-full max-w-full items-center justify-center gap-0.5 sm:gap-1 px-1 sm:px-2 py-0.5 ${playmatTheme.zones.life.headerBannerClass}`}>
                  <Shield className="h-3 w-3 sm:h-3.5 sm:w-3.5 shrink-0 text-amber-200" aria-hidden="true" />
                  <span className="font-sketch text-[10px] sm:text-xs font-extrabold tracking-wide text-white whitespace-nowrap">
                    LIFE {me.lifeDeck.filter(c => !c.isFaceUp).length}/{me.lifeDeck.length}
                  </span>
                </div>

                {/* 2-column LIFE grid: 5 distinct, large, zero-overlap cards so
                    every LIFE tile fills the column cleanly and stays easy to tap. */}
                <div className="relative z-10 grid min-h-0 w-full flex-1 grid-cols-2 place-items-center content-center gap-1 sm:gap-1.5 py-0.5 mb-1.5">
                  {me.lifeDeck.map((lifeCard, idx) => (
                    <LifeCardTile
                      key={lifeCard.instanceId || idx}
                      card={lifeCard}
                      index={idx}
                      count={me.lifeDeck.length}
                      orientation="col"
                      onInspect={() => setInspectedCard(lifeCard)}
                    />
                  ))}
                </div>

                {me.isCritical && (
                  <span className={`relative z-10 mb-1.5 text-[10px] font-bold px-2 py-0.5 rounded ${playmatTheme.zones.life.criticalBadgeClass}`}>
                    สาหัส!
                  </span>
                )}
              </div>

              {/* CENTER COLUMN: AVATAR ZONE (TOP) + MAGIC ZONE (BOTTOM) */}
              <div className={`min-w-0 ${isCompactViewport ? 'col-span-6' : 'col-span-8'} flex flex-col gap-1.5 sm:gap-2`}>
                {/* AVATAR ZONE — two separate limits (Rule Book 3.2 Board Area 1):
                    normal Avatars max 4, Avatar+Token total max 6. Always bound strictly to `me` (local viewer). */}
                <div
                  data-testid="viewer-avatar-zone"
                  data-zone-owner={meId}
                  className={`${playmatTheme.zones.avatar.playerSurface} min-w-0 min-h-[4.25rem] sm:min-h-[124px] flex-[2] overflow-visible p-1 sm:p-2 flex flex-col justify-between relative`}
                >
                  {!isLightPaper && <SketchBorderOverlay variant="avatar" />}
                  <div className="relative z-10 flex items-center justify-end gap-1 text-[10px]">
                    <span className={`flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-px font-mono font-bold ${playmatTheme.zones.avatar.countBadgeClass}`}>
                      <span>{me.avatarZone.filter(card => card.card.type === 'Avatar').length}/4</span>
                      <span className="opacity-65">·</span>
                      <span>{me.avatarZone.length}/6</span>
                    </span>
                  </div>

                  {/* Distinct tappable Avatar slots (ช่อง 1..4, 1..6 with Tokens).
                      While a summon awaits placement, tapping a legal slot places
                      the card exactly there (inserted before that slot's occupant). */}
                  <div className="relative z-10 flex-1 flex min-w-0 items-center justify-start sm:justify-center gap-1 sm:gap-3 py-2.5 sm:py-1.5 overflow-x-auto sm:overflow-visible no-scrollbar" aria-label="ช่อง Avatar Zone (ช่อง 1 ถึง ช่อง 6)">
                    {Array.from({ length: summonSlotCount }, (_, slotIndex) => slotIndex + 1).map(slot => {
                      const occupant = slot <= me.avatarZone.length ? me.avatarZone[slot - 1] : null;
                      const legal = pendingSummonSlot ? pendingSummonLegalSlots.includes(slot) : false;
                      const placeHere = () => {
                        if (!pendingSummonSlot || !legal) return;
                        const choice = pendingSummonSlot;
                        setPendingSummonSlot(null);
                        performAvatarSummon(choice.handCard, choice.discardIds, choice.paidCost, slot);
                      };
                      if (occupant) {
                        const readyAvatarAbilities =
                          !pendingSummonSlot && !pendingAbility
                            ? deriveLegalActivatedAbilities(gameState, meId, occupant, 'avatarZone').filter(a => a.canActivate)
                            : [];
                        const isDeclaredAttacker =
                          pendingAttackId === occupant.instanceId ||
                          (attackCommittedId === occupant.instanceId &&
                            gameState.battleContext?.attackerInstanceId === occupant.instanceId);
                        const canShowAttackBadge =
                          isDeclaredAttacker ||
                          (selectedAttackerId === occupant.instanceId &&
                            deriveLegalAvatarActions(gameState, meId, occupant).some(
                              action => action.kind === 'DECLARE_ATTACK'
                            ));
                        const lungeClass = getAvatarLungeClass(occupant.instanceId, 'up');
                        const summonPopClass = summonPopIds[occupant.instanceId] ? 'bot-card-summon-pop' : '';
                        return (
                          <div
                            key={occupant.instanceId}
                            data-testid="avatar-lunge-wrapper"
                            data-lunge-active={lungeClass ? 'true' : 'false'}
                            className={`relative inline-flex shrink-0 flex-col items-center ${lungeClass}`}
                          >
                            <div className={`relative flex flex-col items-center ${summonPopClass}`}>
                              <CardView
                                cardInstance={occupant}
                                size={isCompactViewport ? 'xs' : 'sm'}
                                isRested={occupant.isRested}
                                className={`${canShowAttackBadge ? 'bot-attack-glow' : ''} ${pendingSummonSlot && legal ? 'sketch-hand-glow' : ''}`}
                                onClick={pendingSummonSlot && legal ? placeHere : () => handleAvatarClick(occupant, true)}
                                onInspect={() => setInspectedCard(occupant)}
                              />
                              <FloatingPowerPopups deltas={powerDeltas[occupant.instanceId]} />
                              <AvatarStatusChips avatar={occupant} turnNumber={gameState.turnNumber} onInspectAttachment={setInspectedCard} />
                              <span className="pointer-events-none absolute left-0 top-0 rounded-br bg-[#0E1116]/85 px-0.5 text-[7px] font-bold leading-tight text-amber-300/90">
                                {slot}
                              </span>
                              {readyAvatarAbilities.length > 0 && (
                                <button
                                  type="button"
                                  onPointerDown={e => e.stopPropagation()}
                                  onClick={e => {
                                    e.stopPropagation();
                                    if (readyAvatarAbilities.length === 1) {
                                      startActivateEngineAbility(occupant, readyAvatarAbilities[0]);
                                    } else {
                                      setInspectedCard(occupant);
                                    }
                                  }}
                                  title={readyAvatarAbilities.length === 1
                                    ? readyAvatarAbilities[0].label
                                    : `มี ${readyAvatarAbilities.length} ความสามารถสั่งใช้ — แตะเพื่อเลือก`}
                                  className="absolute -top-2 right-0 z-30 inline-flex min-h-[22px] items-center gap-0.5 rounded bg-amber-500 px-2 py-0.5 text-[9px] font-black text-slate-950 shadow-md ring-1 ring-amber-200/70 transition hover:bg-amber-400"
                                >
                                  <Zap className="h-2.5 w-2.5" />
                                  {readyAvatarAbilities.length > 1 ? `สั่งใช้ (${readyAvatarAbilities.length})` : 'สั่งใช้'}
                                </button>
                              )}
                              {canShowAttackBadge && (
                                <div className="pointer-events-none absolute -top-2 left-1/2 -translate-x-1/2 bg-amber-500 text-slate-950 font-black text-[8px] px-1.5 py-0.5 rounded shadow">
                                  โจมตี!
                                </div>
                              )}
                              {selectedAttackerId && selectedAttackerId !== occupant.instanceId && !occupant.isRested && avatarHasKeyword(occupant, 'สามัคคี', gameState.turnNumber) && !isUnityBlockedByConstruct(gameState, meId) && (
                                <div className="pointer-events-none absolute -top-2 left-1/2 -translate-x-1/2 bg-red-600 text-white font-bold text-[8px] px-1.5 py-0.5 rounded shadow animate-bounce">
                                  คลิกใช้สามัคคี
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      }
                      return (
                        <button
                          key={`empty-slot-${slot}`}
                          type="button"
                          disabled={!pendingSummonSlot || !legal}
                          aria-label={`ช่องที่ ${slot}${pendingSummonSlot ? (legal ? ' — แตะเพื่ออัญเชิญที่นี่' : ' — อัญเชิญที่ช่องนี้ไม่ได้') : ' (ช่องว่าง)'}`}
                          onClick={placeHere}
                          className={`${playmatTheme.zones.avatar.emptySlotClass} flex ${isCompactViewport ? 'h-[clamp(3.25rem,11dvh,4.5rem)] w-[clamp(2.5rem,8dvh,3.25rem)]' : 'h-24 w-16'} shrink-0 flex-col items-center justify-center gap-0.5 text-center transition ${
                            pendingSummonSlot && legal
                              ? isLightPaper
                                ? 'animate-pulse cursor-pointer !border-amber-600 bg-amber-100 hover:bg-amber-200 shadow'
                                : 'animate-pulse cursor-pointer !border-amber-300 bg-amber-950/45 hover:bg-amber-900/50 shadow-[0_0_12px_rgba(251,191,36,0.45)]'
                              : ''
                          } ${pendingSummonSlot && !legal ? 'opacity-40' : ''}`}
                        >
                          <span className={`font-sketch text-[9px] font-bold tracking-wide ${pendingSummonSlot && legal ? (isLightPaper ? 'text-amber-950' : 'text-amber-200') : playmatTheme.zones.avatar.emptySlotTextClass}`}>
                            ช่อง {slot}
                          </span>
                          {pendingSummonSlot && legal && (
                            <span className={`text-[8px] font-bold ${isLightPaper ? 'text-emerald-800' : 'text-emerald-300'}`}>วางที่นี่</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                  {/* Torn parchment AVATAR banner centered on bottom rim (non-interactive) */}
                  <div className="pointer-events-none absolute -bottom-2.5 left-1/2 z-20 -translate-x-1/2">
                    <SketchParchmentBanner label="AVATAR" size="sm" />
                  </div>
                </div>

                {/* MAGIC ZONE */}
                <div className={`${playmatTheme.zones.magic.playerSurface} min-h-[3.75rem] sm:min-h-[84px] flex-1 p-1.5 sm:p-2 flex flex-col justify-between transition ${
                  me.magicZone.length > 0
                    ? 'ring-1 ring-sky-400/70 shadow-[0_0_18px_rgba(96,165,250,0.3)]'
                    : ''
                }`}>
                  {!isLightPaper && <SketchBorderOverlay variant="magic" />}
                  {!isLightPaper && <SketchMagicFlourishes />}
                  <div className="relative z-10 flex items-center justify-between pl-5 sm:pl-6 text-[10px]">
                    <span className={`font-extrabold tracking-wider text-xs ${playmatTheme.zones.magic.labelClass}`}>
                      MAGIC
                    </span>
                    <span className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-bold ${playmatTheme.zones.magic.countBadgeClass}`}>
                      {me.magicZone.length} ใบ
                    </span>
                  </div>

                  <div className="relative z-10 flex items-center gap-2 pl-5 sm:pl-6 overflow-x-auto no-scrollbar py-1">
                    {me.magicZone.length === 0 ? (
                      <span className={`text-[10px] font-medium ${playmatTheme.zones.magic.emptyTextClass}`}>ยังไม่มี Magic บนสนาม</span>
                    ) : (
                      me.magicZone.map(m => {
                        const readyMagicAbility = deriveLegalActivatedAbilities(gameState, meId, m, 'magicZone').find(a => a.canActivate);
                        return (
                          <MagicChip
                            key={m.instanceId}
                            card={m.card}
                            displayName={m.nameOverride}
                            hasReadyAbility={!!readyMagicAbility}
                            isLight={isLightPaper}
                            onClick={() => readyMagicAbility ? startActivateEngineAbility(m, readyMagicAbility) : setInspectedCard(m)}
                          />
                        );
                      })
                    )}
                  </div>
                </div>
              </div>

              {/* RIGHT COLUMN: HELL (TOP) + DECK (BOTTOM) */}
              <div className={`min-w-0 ${isCompactViewport ? 'col-span-3' : 'col-span-2'} flex flex-col gap-1.5 sm:gap-2`}>
                {/* HELL ZONE — the most recently discarded card shows its face on top of the pile. */}
                <div
                  onClick={() => setShowHellModalPlayerId(meId)}
                  className={`${playmatTheme.zones.hell.playerSurface} flex-1 hover:brightness-105 p-1.5 flex flex-col items-center justify-center gap-0.5 text-center cursor-pointer transition`}
                  title="คลิกเพื่อดูการ์ดในนรก"
                >
                  {!isLightPaper && <SketchHellFlames active={me.hell.length > 0} />}
                  <Skull className={`relative z-10 w-4 h-4 mb-0.5 ${playmatTheme.zones.hell.iconClass}`} />
                  {(() => {
                    const topHellCard = pileTopCard(me.hell);
                    return topHellCard ? (
                      <img
                        src={topHellCard.card.imageUrl}
                        alt={`การ์ดใบล่าสุดในนรก: ${topHellCard.card.name}`}
                        crossOrigin="anonymous"
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        className="relative z-10 h-10 w-7 rounded object-cover border border-orange-300/70 shadow"
                        onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                      />
                    ) : null;
                  })()}
                  <span className={`relative z-10 text-xs sm:text-sm font-extrabold tracking-wider leading-none ${playmatTheme.zones.hell.labelClass}`}>
                    HELL
                  </span>
                  <span className={`font-sketch relative z-10 text-[10px] font-bold leading-tight ${playmatTheme.zones.hell.subTextClass}`}>
                    นรก · {me.hell.length}
                  </span>
                </div>

                {/* DECK ZONE — tap to draw during your Draw Phase */}
                {(() => {
                  const myRevealedTop =
                    me.topDeckFaceUp && me.deck[0]?.isFaceUp && me.deck[0].card.printId !== 'hidden-private-card'
                      ? me.deck[0]
                      : null;
                  return (
                    <div className={`${playmatTheme.zones.deck.playerSurface} relative flex-1 p-1.5 flex flex-col items-center justify-center gap-1 text-center transition hover:brightness-105`}>
                      {!isLightPaper && <SketchBorderOverlay variant="deck" />}
                      {!isLightPaper && <SketchDeckArrows />}
                      <button
                        type="button"
                        ref={ownDeckZoneRef}
                        onClick={handleDrawAction}
                        aria-label={`จั่วการ์ดจากเด็ค (เหลือ ${me.deck.length} ใบ)`}
                        title="แตะเด็คเพื่อจั่วการ์ด"
                        className="relative z-10 flex w-full flex-1 flex-col items-center justify-center gap-0.5 text-center cursor-pointer active:scale-95"
                      >
                        {myRevealedTop ? (
                          <span className="relative inline-flex flex-col items-center gap-0.5">
                            <img
                              src={myRevealedTop.card.imageUrl}
                              alt={myRevealedTop.card.name}
                              crossOrigin="anonymous"
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              className="h-10 w-7 sm:h-12 sm:w-8 rounded object-cover border border-sky-400/80 ring-1 ring-sky-400/40 shadow"
                            />
                            <span className="rounded bg-sky-950/90 border border-sky-400/50 px-1 text-[8px] font-bold text-sky-200">
                              หงายหน้า
                            </span>
                          </span>
                        ) : (
                          <DeckPile count={me.deck.length} mini={isCompactViewport} />
                        )}
                        <div className="mt-0.5 flex flex-col items-center gap-0.5 leading-none">
                          <span className={`text-xs sm:text-sm font-extrabold tracking-wider ${playmatTheme.zones.deck.labelClass}`}>
                            DECK {me.deck.length}
                          </span>
                          <span className={`font-sketch text-[9px] font-bold ${playmatTheme.zones.deck.subTextClass}`}>
                            กองจั่ว
                          </span>
                        </div>
                      </button>
                      {myRevealedTop && (
                        <button
                          type="button"
                          onClick={() => setInspectedCard(myRevealedTop)}
                          aria-label={`ดูใบบนสุด Deck ของคุณ: ${myRevealedTop.card.name}`}
                          className="relative z-10 inline-flex max-w-full items-center gap-1 rounded border border-sky-400/60 bg-sky-950/85 px-1.5 py-0.5 text-[9px] font-bold text-sky-200 hover:bg-sky-900 cursor-pointer"
                        >
                          <Eye className="h-2.5 w-2.5 shrink-0 text-sky-300" aria-hidden="true" />
                          <span className="truncate">{myRevealedTop.card.name}</span>
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          </div>

          {/* Standardized attack confirmation bar: the ประกาศโจมตี button exists only
              when the engine authorizes the declaration for the selected Avatar, and
              it is the only control that declares an attack. After declaration the
              bar switches to target selection (plus the สามัคคี/แทงหลัง helper
              payment button); the declaration itself can no longer be cancelled. */}
          {(pendingAttackId || selectedAttackerId) && gameState.currentPhase === 'BATTLE' && isMyTurn &&
            !gameState.reactionWindow && !gameState.pendingEndPhaseDiscardPlayerId && !winnerName && (() => {
            const effectiveAttackerId = pendingAttackId ?? selectedAttackerId!;
            const attackAvatar = me.avatarZone.find(card => card.instanceId === effectiveAttackerId);
            if (!attackAvatar) return null;
            const isDeclared = (pendingAttackId === effectiveAttackerId) ||
              (attackCommittedId === effectiveAttackerId &&
                gameState.battleContext?.attackerInstanceId === effectiveAttackerId);
            const legalAvatarActions = isDeclared
              ? []
              : deriveLegalAvatarActions(gameState, meId, attackAvatar);
            const pendingHelper = pendingHelperInstanceId
              ? me.avatarZone.find(card => card.instanceId === pendingHelperInstanceId && !card.isRested)
              : undefined;
            const helperKeyword = pendingHelper
              ? avatarHasKeyword(pendingHelper, 'สามัคคี') ? 'สามัคคี' : 'แทงหลัง'
              : null;
            const payHelper = () => {
              if (!pendingHelper || !helperKeyword) return;
              const nextState = payCombatKeyword(gameState, selectedAttackerId, pendingHelper.instanceId, helperKeyword);
              if (!nextState) {
                showNotification('ไม่สามารถใช้ความสามารถสนับสนุนการโจมตีนี้ได้');
                return;
              }
              const bonus = nextState.players[meId].avatarZone.find(card => card.instanceId === selectedAttackerId)
                ?.layerModifiers.at(-1)?.powerMod ?? 0;
              setPendingHelperInstanceId(null);
              setGameState(appendLogs(nextState, [`"${pendingHelper.card.name}" ใช้ ${helperKeyword} และเพิ่ม POWER ${bonus >= 0 ? '+' : ''}${bonus}`], 'ABILITY'));
              showNotification(`${helperKeyword}: POWER ${bonus >= 0 ? '+' : ''}${bonus} ให้ตัวโจมตี`);
            };
            return (
              <div
                className={`bot-modal-in mt-1.5 flex flex-wrap items-center justify-center gap-2 rounded-xl border px-3 py-2 ${
                  isLightPaper
                    ? 'border-red-700 bg-red-50 text-red-950 shadow-[0_2px_0_rgba(185,28,28,0.2)]'
                    : 'border-red-500/50 bg-gradient-to-r from-red-950/80 via-red-900/60 to-red-950/80 shadow-[0_0_24px_rgba(239,68,68,0.18)]'
                }`}
              >
                <span className={`text-[11px] font-bold ${isLightPaper ? 'text-red-950' : 'text-red-100'}`}>เลือกโจมตีด้วย &quot;{attackAvatar.card.name}&quot;</span>
                {selectedTargetPlayerId && gameState.players[selectedTargetPlayerId] && (
                  <span className={`rounded border px-2 py-0.5 text-[10px] font-bold ${isLightPaper ? 'border-red-700 bg-white text-red-900' : 'border-red-400/60 bg-red-950/80 text-red-100'}`}>
                    เป้าหมาย: {gameState.players[selectedTargetPlayerId].name}
                  </span>
                )}
                {isDeclared ? (() => {
                  const legalLifeTargets = opponentIds.filter(oppId =>
                    validateAttackTarget(gameState, attackAvatar.instanceId, { type: 'LIFE', playerId: oppId }) === null
                  );
                  return (
                    <>
                      {legalLifeTargets.map(oppId => {
                        const oppPlayer = gameState.players[oppId];
                        if (!oppPlayer) return null;
                        const remainingLife = oppPlayer.lifeDeck.filter(c => !c.isFaceUp).length;
                        return (
                          <button
                            key={`life-target-${oppId}`}
                            type="button"
                            onClick={() => handleAttackLifeZone(oppId)}
                            className="flex min-h-9 items-center gap-1.5 rounded-lg border border-red-300/60 bg-red-600 px-3.5 py-1.5 text-xs font-black text-white shadow-[0_0_16px_rgba(239,68,68,0.45)] transition hover:bg-red-500 active:scale-95"
                          >
                            <Shield className="h-3.5 w-3.5" />
                            <span>
                              {opponentIds.length === 1
                                ? `โจมตี LIFE คู่แข่ง! (${remainingLife > 0 ? `เหลือ ${remainingLife}` : 'สาหัส!'})`
                                : `โจมตี LIFE ${oppPlayer.name} (${remainingLife > 0 ? `เหลือ ${remainingLife}` : 'สาหัส!'})`}
                            </span>
                          </button>
                        );
                      })}
                      <span className={`text-[10px] ${isLightPaper ? 'font-semibold text-red-900' : 'text-red-200'}`}>
                        {legalLifeTargets.length > 0
                          ? 'ประกาศโจมตีแล้ว — กดปุ่มโจมตี LIFE ด้านบน หรือแตะ Avatar / Construct คู่แข่ง'
                          : 'ประกาศโจมตีแล้ว — ยังมี Avatar ขวางอยู่ แตะ Avatar หรือ Construct คู่แข่งเพื่อโจมตี'}
                      </span>
                      {pendingHelper && helperKeyword && (
                        <button
                          type="button"
                          onClick={payHelper}
                          className="rounded-lg bg-orange-600 px-3 py-1.5 text-[11px] font-bold text-white shadow transition hover:bg-orange-500"
                        >
                          ใช้ {helperKeyword} — &quot;{pendingHelper.card.name}&quot;
                        </button>
                      )}
                    </>
                  );
                })() : legalAvatarActions.length > 0 ? (
                  legalAvatarActions.map(action => (
                    <button
                      key={action.kind}
                      type="button"
                      onClick={() => confirmDeclareAttack(attackAvatar)}
                      className="rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-bold text-white shadow transition hover:bg-red-500"
                    >
                      {action.label}
                    </button>
                  ))
                ) : (
                  <span className={`text-[10px] ${isLightPaper ? 'font-semibold text-red-800' : 'text-red-300/80'}`}>เอนจินยังไม่อนุญาตการโจมตีในขณะนี้</span>
                )}
                {!isDeclared && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedAttackerId(null);
                      setAttackCommittedId(null);
                    }}
                    className={`rounded-lg border px-3 py-1.5 text-[11px] font-semibold transition ${playmatTheme.promptCancelBtnClass}`}
                  >
                    ยกเลิก
                  </button>
                )}
              </div>
            );
          })()}

          {/* ==================== ACTION BAR (just above the HAND zone) ==================== */}
          {/* Primary phase buttons + utility icons live here instead of the top edge so
              they stay within thumb reach on phones (360-412px) while the 100dvh
              viewport never scrolls. */}
          <div className={`${playmatTheme.panelClass} mb-1 flex flex-wrap items-center justify-center gap-1.5 px-2 py-1.5`}>
            {/* In-game Mulligan: selection happens on the hand fan itself, so the
                action bar swaps the phase buttons for Mulligan controls. */}
            {isMulliganPending ? (
              <>
                <span className={`font-sketch flex items-center gap-1.5 px-1 text-[11px] font-bold ${playmatTheme.text.accent}`}>
                  <RefreshCw className="w-3.5 h-3.5" />
                  Mulligan — แตะการ์ดในมือที่ต้องการเปลี่ยน
                </span>
                <button
                  type="button"
                  disabled={mulliganSelection.length === 0}
                  onClick={() => confirmMulligan(mulliganSelection)}
                  className={`flex items-center gap-1 px-3 py-1.5 font-bold text-xs transition disabled:opacity-55 ${playmatTheme.buttons.reactClass}`}
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>เปลี่ยน {mulliganSelection.length} ใบ</span>
                </button>
                <button
                  type="button"
                  onClick={() => confirmMulligan([])}
                  className={`px-3 py-1.5 font-bold text-xs transition ${playmatTheme.buttons.passClass}`}
                >
                  เก็บมือเดิม
                </button>
              </>
            ) : isMyTurn ? (
              gameState.currentPhase === 'DRAW' ? (
                gameState.pendingMulliganPlayerId ? (
                  <button
                    type="button"
                    disabled
                    className={`px-3 py-1.5 font-bold text-xs flex items-center gap-1 opacity-80 cursor-not-allowed ${playmatTheme.buttons.passClass}`}
                  >
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>รอ {gameState.players[gameState.pendingMulliganPlayerId]?.name ?? 'ผู้เล่น'} เปลี่ยนมือ...</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(gameState.reactionWindow)}
                    aria-disabled={Boolean(gameState.reactionWindow)}
                    title={gameState.reactionWindow ? 'กรุณาตัดสินใจใน Reaction Window ก่อน' : undefined}
                    onClick={handleDrawAction}
                    className={`px-3 py-1.5 font-bold text-xs flex items-center gap-1 transition ${
                      gameState.reactionWindow
                        ? playmatTheme.buttons.disabledClass
                        : playmatTheme.buttons.drawPhaseClass
                    }`}
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>จั่วการ์ด (Draw)</span>
                  </button>
                )
              ) : (
                <button
                  type="button"
                  data-testid="phase-advance-button"
                  disabled={Boolean(gameState.reactionWindow)}
                  aria-disabled={Boolean(gameState.reactionWindow)}
                  title={gameState.reactionWindow ? 'กรุณาตัดสินใจใน Reaction Window ก่อน' : undefined}
                  onClick={handleNextPhase}
                  className={`px-3 py-1.5 font-bold text-xs flex items-center gap-1 transition ${
                    gameState.reactionWindow
                      ? playmatTheme.buttons.disabledClass
                      : playmatTheme.buttons.primaryPhaseClass
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>
                    {gameState.currentPhase === 'MAIN' && mainPhaseAdvanceLabel(gameState, meId)}
                    {gameState.currentPhase === 'BATTLE' && 'เข้า End Phase'}
                    {gameState.currentPhase === 'END' && 'จบเทิร์น'}
                  </span>
                </button>
              )
            ) : (
              <span className={`text-xs font-semibold animate-pulse flex items-center gap-1 px-2 ${playmatTheme.text.accent}`}>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                {isEliminated ? 'คุณถูกกำจัดแล้ว' : `เทิร์นของ ${gameState.players[activePlayerId]?.name ?? 'คู่แข่ง'}...`}
              </span>
            )}
            {/* PR3: explicit Round-1 lock badge on the action dock — every player sees
                why attacks stay locked until the last Round-1 seat has played. */}
            {isAttackLockedInFirstRound && (
              <span
                role="status"
                className={`rounded-full border px-2.5 py-1 text-[10px] font-bold ${
                  isLightPaper
                    ? 'border-purple-700 bg-purple-100 text-purple-950'
                    : 'border-purple-400/60 bg-purple-950/80 text-purple-200'
                }`}
              >
                รอบที่ 1 — ยังโจมตีไม่ได้
              </span>
            )}
            <span aria-hidden="true" className={`mx-0.5 hidden h-5 w-px sm:block ${isLightPaper ? 'bg-slate-300' : 'bg-slate-700'}`} />
            <button
              type="button"
              onClick={() => setShowEventLog(open => !open)}
              aria-label={showEventLog ? 'Close event log' : 'Open event log'}
              aria-controls={showEventLog ? 'event-log' : undefined}
              aria-expanded={showEventLog}
              className={`px-2 py-1 text-[11px] font-medium flex items-center gap-1 transition ${showEventLog ? playmatTheme.buttons.iconActiveClass : playmatTheme.buttons.iconUtilityClass}`}
            >
              <List className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Logs</span>
            </button>
            <button
              type="button"
              onClick={openManualResolverShortcut}
              aria-label="เปิดตัวแก้ผลด้วยมือ (Manual Effect Resolver)"
              className={`px-2 py-1 text-[11px] font-medium flex items-center gap-1 ${playmatTheme.buttons.iconUtilityClass}`}
            >
              <Wrench className={`w-3.5 h-3.5 ${isLightPaper ? 'text-sky-700' : 'text-sky-400'}`} />
              <span className="hidden sm:inline">Manual</span>
            </button>
            <button
              onClick={() => setShowKeywordsModal(true)}
              aria-label="เปิดคำอธิบาย Keyword"
              className={`px-2 py-1 text-[11px] font-medium flex items-center gap-1 ${playmatTheme.buttons.iconUtilityClass}`}
            >
              <BookOpen className={`w-3.5 h-3.5 ${isLightPaper ? 'text-amber-700' : 'text-amber-400'}`} />
              <span className="hidden sm:inline">Keyword</span>
            </button>
            {isOnline && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setEmoteMenuOpen(open => !open)}
                  aria-expanded={emoteMenuOpen}
                  aria-label="ส่งอีโมตหรือข้อความด่วนถึงเพื่อน"
                  className={`px-2 py-1 text-[11px] font-medium flex items-center gap-1 transition ${
                    emoteMenuOpen
                      ? playmatTheme.buttons.autoPassActiveClass
                      : playmatTheme.buttons.iconUtilityClass
                  }`}
                >
                  <MessageSquare className={`w-3.5 h-3.5 ${isLightPaper ? 'text-emerald-700' : 'text-emerald-400'}`} />
                  <span className="hidden sm:inline">ทักเพื่อน</span>
                </button>
                {emoteMenuOpen && (
                  <div className="bot-modal-in absolute bottom-9 right-0 z-50 w-64 rounded-xl border border-amber-500/40 bg-slate-900 p-2.5 shadow-2xl space-y-2">
                    <div className="flex items-center justify-between text-[11px] font-bold text-amber-300">
                      <span>ข้อความด่วนถึงเพื่อน</span>
                      <button
                        type="button"
                        onClick={() => setEmoteMenuOpen(false)}
                        aria-label="ปิดหน้าต่างอีโมต"
                        className="text-slate-400 hover:text-white"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {FRIEND_EMOTE_PRESETS.map(preset => (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => sendFriendEmote(preset.id, preset.text)}
                          className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-left text-[11px] text-slate-200 transition hover:border-amber-400/60 hover:text-amber-200"
                        >
                          {preset.text}
                        </button>
                      ))}
                    </div>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        sendFriendEmote('custom', customEmoteText);
                      }}
                      className="flex gap-1"
                    >
                      <input
                        type="text"
                        value={customEmoteText}
                        onChange={(e) => setCustomEmoteText(e.target.value)}
                        maxLength={80}
                        placeholder="พิมพ์สั้นๆ..."
                        className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 focus:border-amber-500"
                      />
                      <button
                        type="submit"
                        disabled={!customEmoteText.trim()}
                        aria-label="ส่งข้อความ"
                        className="rounded-lg bg-amber-500 px-2 py-1 text-slate-950 disabled:opacity-40"
                      >
                        <Send className="h-3.5 w-3.5" />
                      </button>
                    </form>
                  </div>
                )}
              </div>
            )}
            {!isOnline && (
              <button
                type="button"
                onClick={() => setIsPaused(true)}
                aria-label="หยุดเกมชั่วคราว (Pause)"
                className={`px-2 py-1 text-[11px] font-medium flex items-center gap-1 ${playmatTheme.buttons.iconUtilityClass}`}
              >
                <Pause className={`w-3.5 h-3.5 ${isLightPaper ? 'text-emerald-700' : 'text-emerald-400'}`} />
                <span className="hidden sm:inline">Pause</span>
              </button>
            )}
          </div>

          {/* ==================== PLAYER HAND FAN (tap-first) ==================== */}
          <div className={`${playmatTheme.panelClass} safe-bottom mt-1 min-w-0 w-full p-1 sm:p-2 flex flex-col shrink-0`}>
            <div className="flex items-center justify-between text-[11px] mb-1 px-1">
              <span className={`font-sketch font-extrabold tracking-wider ${playmatTheme.text.accent}`}>
                {gameState.pendingEndPhaseDiscardPlayerId === meId
                  ? `ทิ้งการ์ด (${pendingEndPhaseDiscards?.length ?? 0}/${Math.max(0, me.hand.length - 7)})`
                  : gameState.pendingEndPhaseDiscardPlayerId
                    ? `รอ ${gameState.players[gameState.pendingEndPhaseDiscardPlayerId]?.name ?? 'ผู้เล่น'} ทิ้งการ์ด`
                    : isMulliganPending
                      ? `MULLIGAN — เลือกแล้ว ${mulliganSelection.length} ใบ`
                      : 'HAND'}
              </span>
              <span className={`font-mono text-[10px] font-bold ${playmatTheme.text.secondary}`}>{me.hand.length}</span>
            </div>
            {/* w-max + mx-auto centers the fan when it fits and stays scrollable from the
                left edge when the hand is wider than the screen (justify-center alone would
                clip both sides of an overflowing flex row). */}
            <div ref={handFanRef} className="bot-hand-fan order-2 overflow-x-auto">
              <div className="mx-auto flex w-max min-w-full items-end justify-center">
              {(() => {
                const eligibleReactionIds = gameState.reactionWindow?.priorityPlayerId === meId && !gameState.reactionWindow.pendingReaction
                  ? new Set(getEligibleReactionCards(gameState, meId).map(c => c.instanceId))
                  : null;
                const eligibleHandAbilityIds = gameState.reactionWindow?.priorityPlayerId === meId && !gameState.reactionWindow.pendingReaction
                  ? new Set(
                      me.hand
                        .filter(c => deriveLegalActivatedAbilities(gameState, meId, c, 'hand').some(ab => ab.canActivate))
                        .map(c => c.instanceId)
                    )
                  : null;
                return me.hand.map((handCard, handIndex) => {
                const center = (me.hand.length - 1) / 2;
                const offset = handIndex - center;
                const isSelected = selectedHandCardId === handCard.instanceId;
                const isMulliganPicked = isMulliganPending && mulliganSelection.includes(handCard.instanceId);
                const isReactionPlayable = !!eligibleReactionIds?.has(handCard.instanceId);
                const isHandAbilityPlayable = !!eligibleHandAbilityIds?.has(handCard.instanceId);
                return (
                  <div
                    key={handCard.instanceId}
                    className={`bot-hand-card relative shrink-0 ${isSelected ? 'is-selected sketch-hand-glow' : ''} ${isMulliganPicked || isReactionPlayable || isHandAbilityPlayable ? 'sketch-hand-glow' : ''}`}
                    style={{
                      ['--fan-rot' as string]: `${(offset * 2.0).toFixed(2)}deg`,
                      ['--fan-y' as string]: `${(Math.abs(offset) * 2).toFixed(1)}px`,
                      marginLeft: handIndex === 0 ? undefined : '-0.55rem',
                      zIndex: handIndex
                    }}
                  >
                    {isMulliganPicked && (
                      <span className="absolute right-0.5 top-0.5 z-10 rounded bg-amber-400 px-1 text-[8px] font-black text-slate-950">เปลี่ยน</span>
                    )}
                    {isHandAbilityPlayable ? (
                      <span className="pointer-events-none absolute right-0.5 top-0.5 z-10 rounded bg-cyan-400 px-1 text-[8px] font-black text-slate-950 shadow">สั่งใช้</span>
                    ) : isReactionPlayable ? (
                      <span className="pointer-events-none absolute right-0.5 top-0.5 z-10 rounded bg-amber-400 px-1 text-[8px] font-black text-slate-950 shadow">ตอบโต้</span>
                    ) : null}
                    <CardView
                      cardInstance={handCard}
                      size="hand"
                      isSelected={isSelected}
                      onClick={() => {
                        if (isMulliganPending) {
                          setMulliganSelection(prev => prev.includes(handCard.instanceId)
                            ? prev.filter(id => id !== handCard.instanceId)
                            : [...prev, handCard.instanceId]);
                          return;
                        }
                        if (gameState.pendingEndPhaseDiscardPlayerId || gameState.reactionWindow) {
                          handleInitiatePlayCard(handCard);
                          return;
                        }
                        // Phase 6 tap-first: a tap only selects/deselects for inspection.
                        // Dispatching happens exclusively through the confirmation bar.
                        setSelectedHandCardId(tapHandCard({ selectedHandCardId }, handCard.instanceId).selectedHandCardId);
                      }}
                      onInspect={() => setInspectedCard(handCard)}
                    />
                  </div>
                );
              });
              })()}
              </div>
            </div>

            {/* Phase 6 two-step action confirmation bar: buttons come strictly from the engine.
                Rendered above the fan (order-1) so it pops up over the playmat, not off-screen. */}
            {selectedHandCard && !gameState.pendingEndPhaseDiscardPlayerId && !gameState.reactionWindow && (
              <div
                className={`bot-modal-in order-1 mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border px-2 py-1.5 ${
                  isLightPaper
                    ? 'border-slate-900 bg-amber-50 text-slate-950 shadow-sm'
                    : 'border-amber-400/50 bg-gradient-to-r from-slate-950 via-amber-950/40 to-slate-950 shadow-[0_0_20px_rgba(251,191,36,0.12)]'
                }`}
              >
                <span className={`max-w-[7rem] shrink-0 truncate text-[11px] font-bold ${isLightPaper ? 'text-slate-950' : 'text-amber-300'}`}>{selectedHandCard.card.name}</span>
                <ClassificationBadge card={selectedHandCard.card} size="md" />
                <span className={`shrink-0 font-mono text-[10px] ${playmatTheme.text.muted}`}>
                  {selectedHandCard.card.type === 'Magic'
                    ? ((selectedHandCard.card.gem ?? 0) > 0
                        ? `GEM ${selectedHandCard.card.gem} (${selectedHandCard.card.gemColors?.length ? selectedHandCard.card.gemColors.join('/') : (selectedHandCard.card.gemColor || 'ไร้สี')})`
                        : 'ไม่มี GEM')
                    : `ใช้ ${selectedHandCard.card.cost ?? 0} · GEM ${selectedHandCard.card.gem ?? 0}${selectedHandCard.card.power ? ` · PWR ${selectedHandCard.card.power}` : ''}`}
                </span>
                {(() => {
                  const legalHandActions = deriveLegalHandActions(gameState, meId, selectedHandCard);
                  if (legalHandActions.length === 0) {
                    return (
                      <span
                        className={`shrink-0 truncate rounded-lg border px-3 py-1.5 text-[10px] font-semibold ${
                          isLightPaper
                            ? 'border-slate-300 bg-white text-slate-700'
                            : 'border-slate-700 bg-slate-900 text-slate-400'
                        }`}
                      >
                        {describeBlockedHandReason(gameState, meId, selectedHandCard)}
                      </span>
                    );
                  }
                  return legalHandActions.map(action => (
                    <button
                      key={action.kind}
                      type="button"
                      onClick={() => dispatchConfirmedHandAction(selectedHandCard, action.kind)}
                      className="shrink-0 rounded-lg bg-amber-500 px-3 py-1.5 text-[11px] font-bold text-slate-950 shadow transition hover:bg-amber-400"
                    >
                      {action.label}
                    </button>
                  ));
                })()}
                <button
                  type="button"
                  onClick={() => setInspectedCard(selectedHandCard)}
                  className={`shrink-0 rounded-lg border px-3 py-1.5 text-[11px] font-bold transition ${
                    isLightPaper
                      ? 'border-slate-900 bg-white text-slate-950 hover:bg-amber-100'
                      : 'border-amber-500/50 text-amber-300 hover:bg-amber-500/10'
                  }`}
                >
                  ตรวจการ์ด
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedHandCardId(cancelHandSelection().selectedHandCardId)}
                  className={`shrink-0 rounded-lg border px-3 py-1.5 text-[11px] font-semibold transition ${playmatTheme.promptCancelBtnClass}`}
                >
                  ยกเลิก
                </button>
              </div>
            )}
          </div>
        </div>
        </div>

        {showEventLog && (
          <>
            <button
              type="button"
              aria-label="ปิดบันทึกเหตุการณ์"
              onClick={() => setShowEventLog(false)}
              className="absolute inset-0 z-30 bg-slate-950/55 lg:hidden"
            />
            <aside
              id="event-log"
              aria-label="บันทึกเหตุการณ์"
              className={`absolute inset-y-0 right-0 z-40 flex w-[min(22rem,92vw)] shrink-0 flex-col shadow-2xl lg:relative lg:inset-auto lg:z-auto lg:w-64 lg:shadow-none ${
                isLightPaper
                  ? 'border-l-2 border-slate-900 bg-white/96 text-slate-900'
                  : 'border-l border-slate-800 bg-slate-900'
              }`}
            >
              <div
                className={`h-9 shrink-0 px-3 flex items-center justify-between text-xs font-bold ${
                  isLightPaper
                    ? 'border-b-2 border-slate-900/15 bg-amber-50/70 text-slate-900'
                    : 'border-b border-slate-800 text-slate-300'
                }`}
              >
                <span>บันทึกเหตุการณ์ (Event Log)</span>
                <button
                  type="button"
                  aria-label="ซ่อนบันทึกเหตุการณ์"
                  onClick={() => setShowEventLog(false)}
                  className={`rounded p-1 transition ${
                    isLightPaper
                      ? 'text-slate-700 hover:bg-slate-200 hover:text-slate-950'
                      : 'text-slate-400 hover:bg-slate-800 hover:text-white'
                  }`}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2.5 text-[11px]">
                {gameState.eventLog.slice().reverse().map((ev, i) => (
                  <div
                    key={`${ev.timestamp}-${i}`}
                    className={`rounded-lg border p-2 leading-relaxed ${
                      isLightPaper
                        ? 'border-slate-300 bg-[#FCFCFA] text-slate-800 shadow-[0_1px_0_rgba(15,23,42,0.08)]'
                        : 'border-slate-800/80 bg-slate-950/90 text-slate-300'
                    }`}
                  >
                    {ev.description}
                  </div>
                ))}
              </div>
            </aside>
          </>
        )}
      </main>
        </>
      )}

      {/* Phase 9.5: non-blocking AI resolution indicator */}
      {aiResolvingInstanceId && (
        <div className="fixed top-24 left-1/2 -translate-x-1/2 z-50" role="status" aria-live="polite">
          <div className="flex items-center gap-2 rounded-full border border-sky-400/50 bg-slate-900/90 px-3 py-1.5 text-xs font-bold text-sky-200 shadow-2xl">
            <RefreshCw className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            <span>AI กำลังแปลความสามารถ...</span>
          </div>
        </div>
      )}

      {/* Notification Banner */}
      {notification && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50">
          <div
            role="status"
            aria-live="polite"
            className={`bot-toast sketch-toast flex items-center gap-1.5 bg-amber-400 px-4 py-1.5 text-xs font-extrabold text-[#0E1116] ${notificationLeaving ? 'is-leaving' : ''}`}
          >
            <Swords className="w-3.5 h-3.5" />
            <span>{notification}</span>
          </div>
        </div>
      )}

      {/* Gem Cost Payment Modal */}
      {pendingCost && (() => {
        const selectedCards = me.hand.filter(c => pendingCost.selectedDiscardIds.includes(c.instanceId));
        const selectedTotal = getSelectedGemTotal(me.hand, pendingCost.selectedDiscardIds, pendingCost.handCard);
        const colorlessGemIds = getColorlessGemInstanceIds(gameState, meId, me.hand);
        const paymentValidation = validateGemPayment(
          me.hand,
          pendingCost.handCard,
          pendingCost.selectedDiscardIds,
          pendingCost.requiredCost,
          { colorlessGemInstanceIds: colorlessGemIds }
        );
        const effectiveIds = paymentValidation.effectiveSelectedIds ?? pendingCost.selectedDiscardIds;
        const hasUnnecessaryOverpayment = selectedTotal >= pendingCost.requiredCost && !paymentValidation.valid && selectedCards.length > 0;
        const actionLabel = pendingCost.handCard.card.type === 'Avatar' ? 'อัญเชิญ' : 'ก่อสร้าง';

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
            <div
              ref={gemPaymentDialogRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-labelledby="gem-payment-title"
              className="bot-modal-in max-h-[92dvh] w-full max-w-lg space-y-3 overflow-y-auto rounded-2xl border border-amber-500/50 bg-slate-900 p-4 shadow-2xl outline-none"
            >
              <div className="flex items-center justify-between gap-3">
                <h3 id="gem-payment-title" className="text-sm font-bold text-amber-400">
                  เลือก GEM เพื่อ{actionLabel} "{pendingCost.handCard.card.name}" (Cost {pendingCost.requiredCost})
                </h3>
                <button
                  type="button"
                  aria-label="ปิดหน้าต่างชำระ Cost"
                  onClick={() => setPendingCost(null)}
                  className="text-slate-400 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-1 rounded-lg border border-slate-800 bg-slate-950 p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-300">ความสามารถของการ์ดที่จะลง</span>
                  <button
                    type="button"
                    onClick={() => setInspectedCard(pendingCost.handCard)}
                    className="shrink-0 text-[11px] text-amber-400 underline hover:text-amber-300"
                  >
                    ดูการ์ดเต็ม
                  </button>
                </div>
                <p className="max-h-24 overflow-y-auto whitespace-pre-line text-[11px] leading-relaxed text-slate-400">
                  {pendingCost.handCard.card.mainEffect || 'ไม่มีความสามารถพิเศษ (Normal Avatar)'}
                </p>
              </div>
              <p className="text-xs text-slate-400">
                เลือกการ์ดใดก็ได้บนมือ (Avatar / Magic / Construct) ที่มี GEM ≥ 1: GEM 0 ใช้ไม่ได้, GEM ไร้สี/สีขาว ใช้ได้ทุกสี, และ GEM สีต้องตรงกับสีของการ์ดเป้าหมาย
              </p>
              <div className="flex gap-2 overflow-x-auto py-2" aria-label="เลือกการ์ด GEM จากมือ">
                {me.hand
                  .filter(c => c.instanceId !== pendingCost.handCard.instanceId)
                  .map(c => {
                    const isSelected = pendingCost.selectedDiscardIds.includes(c.instanceId);
                    const unavailableReason = getGemPaymentCardUnavailableReason(c, pendingCost.handCard, {
                      colorlessGemInstanceIds: colorlessGemIds
                    });
                    const gemColorLabel = resolveEffectiveGemColor(c, { colorlessGemInstanceIds: colorlessGemIds }, pendingCost.handCard);
                    const effectiveGemValue = getEffectiveGemValue(c, pendingCost.handCard);
                    const canToggle = isSelected || (!unavailableReason && selectedTotal < pendingCost.requiredCost);

                    return (
                      <div
                        key={c.instanceId}
                        className={`w-36 shrink-0 rounded-lg border-2 p-1.5 transition ${
                          isSelected ? 'border-amber-400 bg-amber-950/40' : 'border-slate-800 bg-slate-950'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={!canToggle}
                          aria-pressed={isSelected}
                          onClick={() => {
                            if (!isSelected && (unavailableReason || selectedTotal >= pendingCost.requiredCost)) return;
                            setPendingCost(prev =>
                              prev
                                ? {
                                    ...prev,
                                    selectedDiscardIds: isSelected
                                      ? prev.selectedDiscardIds.filter(id => id !== c.instanceId)
                                      : [...prev.selectedDiscardIds, c.instanceId]
                                  }
                                : null
                            );
                          }}
                          className="w-full text-left disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <div className="relative mb-1.5 h-24 w-full overflow-hidden rounded border border-slate-800 bg-slate-950">
                            {c.card.imageUrl ? (
                              <img
                                src={c.card.imageUrl}
                                alt=""
                                crossOrigin="anonymous"
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                className="h-full w-full object-cover"
                                onError={event => { event.currentTarget.style.display = 'none'; }}
                              />
                            ) : null}
                            <span className="absolute bottom-1 right-1 rounded bg-slate-950/90 px-1.5 py-0.5 text-[9px] font-black text-emerald-300 border border-emerald-500/40">
                              GEM {effectiveGemValue}
                            </span>
                          </div>
                          <span className="block truncate text-[11px] font-bold text-slate-200">{c.card.name}</span>
                          <span className="block text-[10px] text-emerald-400">
                            {c.card.type} · {gemColorLabel === 'ไร้สี' ? 'ไร้สี' : `สี${gemColorLabel}`}
                          </span>
                          <span className="mt-1 block min-h-[2.6em] line-clamp-2 text-[10px] leading-snug text-slate-400">
                            {c.card.mainEffect || 'ไม่มีความสามารถพิเศษ'}
                          </span>
                          {unavailableReason && (
                            <span className="mt-1 block text-[9px] leading-snug text-rose-300">{unavailableReason}</span>
                          )}
                          {!isSelected && !unavailableReason && selectedTotal >= pendingCost.requiredCost && (
                            <span className="mt-1 block text-[9px] text-slate-500">GEM เพียงพอแล้ว</span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setInspectedCard(c)}
                          className="mt-1 flex w-full items-center justify-center gap-1 rounded border border-amber-400/60 py-1 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-500 hover:text-slate-950"
                        >
                          <Info className="h-3 w-3" aria-hidden="true" />
                          ดูความสามารถ
                          <span className="sr-only"> {c.card.name}</span>
                        </button>
                      </div>
                    );
                  })}
              </div>
              <div className="space-y-2 border-t border-slate-800 pt-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                  <span className="text-slate-300">
                    การ์ดที่เลือก: {selectedCards.length ? selectedCards.map(c => c.card.name).join(' / ') : 'ยังไม่ได้เลือก'}
                  </span>
                  <span className="text-slate-300">
                    GEM รวม <b className="text-amber-400">{paymentValidation.valid ? paymentValidation.total : selectedTotal}</b> / {pendingCost.requiredCost}
                  </span>
                </div>
                {hasUnnecessaryOverpayment && (
                  <p className="text-[10px] leading-snug text-rose-300">
                    มี GEM ส่วนเกินที่ไม่จำเป็นตามกติกา (ห้ามทิ้งการ์ดเพิ่มเมื่อ Cost เพียงพอแล้ว) — กรุณานำการ์ดส่วนเกินออก
                  </p>
                )}
                <button
                  type="button"
                  disabled={!paymentValidation.valid}
                  onClick={() => finalizePlayCard(pendingCost.handCard, effectiveIds, true)}
                  className="w-full rounded-lg bg-amber-500 px-3 py-2 text-xs font-bold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
                >
                  ยืนยันจ่าย Cost และ{actionLabel}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Rule Book 3.2 p.19: opening-hand Mulligan now resolves in-game on the
          hand fan (see the action bar + hand card selection), not in a modal. */}
      {gameState.pendingMulliganPlayerId && gameState.pendingMulliganPlayerId !== meId && !winnerName && (
        <div role="status" className="fixed inset-x-0 top-10 z-40 border-b border-amber-400/40 bg-amber-950/95 px-3 py-2 text-center text-xs text-amber-100">
          กำลังรอ {gameState.players[gameState.pendingMulliganPlayerId]?.name ?? 'ผู้เล่น'} เปลี่ยนมือเทิร์นแรก (Mulligan)…
        </div>
      )}

      {/* Keyword Reference Modal (From Playmat Bottom-Left Legend) */}
      {showKeywordsModal && (
        <div onClick={() => setShowKeywordsModal(false)} className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div onClick={e => e.stopPropagation()} className="bg-slate-900 border border-slate-700 rounded-2xl max-w-2xl w-full p-5 space-y-3 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <h3 className="font-bold text-base text-amber-400">คำอธิบาย Keyword (อ้างอิงจาก Playmat ทางการ)</h3>
              <button onClick={() => setShowKeywordsModal(false)} className="text-slate-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
              {KEYWORD_LEGEND.map(item => (
                <div key={item.kw} className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 flex items-start gap-2.5">
                  <span className={`${item.color} text-white font-bold px-2 py-0.5 rounded text-[10px] shrink-0`}>
                    {item.kw}
                  </span>
                  <p className="text-slate-300 leading-relaxed">{item.desc}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Hell Inspection Modal — PR3: opens for whichever player's HELL counter was tapped. */}
      {(() => {
        const hellPlayerId = resolveZoneModalPlayerId(showHellModalPlayerId, gameState);
        if (!hellPlayerId) return null;
        const hellPlayer = gameState.players[hellPlayerId];
        return (
        <div onClick={() => setShowHellModalPlayerId(null)} className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div onClick={e => e.stopPropagation()} className="rounded-2xl border border-amber-500/40 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[80vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
              <h3 className="font-bold text-sm text-red-400">
                นรก (Hell) — {hellPlayer.name}
              </h3>
              <button onClick={() => setShowHellModalPlayerId(null)} aria-label="ปิดดูการ์ดในนรก" className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[10px] text-slate-500">เรียงจากใบล่าสุด (บนสุด) → เก่าสุด (ล่างสุด) — แตะการ์ดเพื่อดูรายละเอียด หรือกดสั่งใช้จากนรกเมื่อเงื่อนไขครบ</p>
            <div className="grid grid-cols-3 gap-2">
              {pileTopToBottom(hellPlayer.hell).map((c, idx) => {
                const hellAbilities = hellPlayerId === meId
                  ? deriveLegalActivatedAbilities(gameState, meId, c, 'hell').filter(ab => ab.canActivate)
                  : [];
                return (
                <div
                  key={`${c.instanceId}-${idx}`}
                  className="flex flex-col overflow-hidden rounded-lg border-2 border-slate-800 bg-slate-950/60 transition hover:border-amber-500"
                >
                  <button
                    type="button"
                    onClick={() => setInspectedCard(c)}
                    aria-label={`ดูรายละเอียดการ์ด ${c.card.name}`}
                    className="relative w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                  >
                    <img
                      src={c.card.imageUrl}
                      alt={c.card.name}
                      crossOrigin="anonymous"
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="h-24 w-full object-cover"
                      onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                    />
                    <span className="absolute inset-x-0 bottom-0 truncate bg-slate-950/90 px-1 py-0.5 text-[8px] font-semibold text-white">
                      {c.card.name}
                    </span>
                    {idx === 0 && (
                      <span className="absolute left-1 top-1 rounded bg-amber-400 px-1 text-[8px] font-black text-slate-950">ใบล่าสุด</span>
                    )}
                  </button>
                  {hellAbilities.map(ab => (
                    <button
                      key={`${c.instanceId}-hell-ab-${ab.abilityIndex}`}
                      type="button"
                      onClick={() => {
                        setShowHellModalPlayerId(null);
                        startActivateEngineAbility(c, ab);
                      }}
                      className="w-full flex items-center justify-center gap-1 border-t border-emerald-400/40 bg-emerald-500/90 px-1.5 py-1 text-[9px] font-black text-slate-950 hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <Sparkles className="w-3 h-3 shrink-0" />
                      <span>สั่งใช้จากนรก</span>
                    </button>
                  ))}
                </div>
                );
              })}
              {hellPlayer.hell.length === 0 && (
                <div className="col-span-3 text-center py-6 text-slate-500 text-xs">ยังไม่มีการ์ดในนรก</div>
              )}
            </div>
          </div>
        </div>
        );
      })()}

      {/* Dark Dimension (Banish) Inspection Modal — Rule Book 3.2 Zone 7.
          PR3: opens for whichever player's VOID counter was tapped. */}
      {(() => {
        const voidPlayerId = resolveZoneModalPlayerId(showVoidModalPlayerId, gameState);
        if (!voidPlayerId) return null;
        const voidPlayer = gameState.players[voidPlayerId];
        return (
        <div onClick={() => setShowVoidModalPlayerId(null)} className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div onClick={e => e.stopPropagation()} className="rounded-2xl border border-amber-500/40 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[80vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
              <h3 className="font-bold text-sm text-amber-400">
                มิติมืด (Dark Dimension) — {voidPlayer.name}
              </h3>
              <button onClick={() => setShowVoidModalPlayerId(null)} aria-label="ปิดดูการ์ดในมิติมืด" className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[10px] text-slate-500">โซนสาธารณะสำหรับการ์ดที่ถูกนำออกจากเกม (Banish) ตาม Rule Book 3.2 — แตะการ์ดเพื่อดูรายละเอียด หรือกดสั่งใช้จากมิติมืดเมื่อเงื่อนไขครบ</p>
            <div className="grid grid-cols-3 gap-2">
              {pileTopToBottom(voidPlayer.darkDimension).map((c, idx) => {
                const darkAbilities = voidPlayerId === meId
                  ? deriveLegalActivatedAbilities(gameState, meId, c, 'darkDimension').filter(ab => ab.canActivate)
                  : [];
                return (
                <div
                  key={`${c.instanceId}-${idx}`}
                  className="flex flex-col overflow-hidden rounded-lg border-2 border-slate-800 bg-slate-950/60 transition hover:border-amber-500"
                >
                  <button
                    type="button"
                    onClick={() => setInspectedCard(c)}
                    aria-label={`ดูรายละเอียดการ์ด ${c.card.name}`}
                    className="relative w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                  >
                    <img
                      src={c.card.imageUrl}
                      alt={c.card.name}
                      crossOrigin="anonymous"
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="h-24 w-full object-cover"
                      onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                    />
                    <span className="absolute inset-x-0 bottom-0 truncate bg-slate-950/90 px-1 py-0.5 text-[8px] font-semibold text-white">
                      {c.card.name}
                    </span>
                    {idx === 0 && (
                      <span className="absolute left-1 top-1 rounded bg-amber-400 px-1 text-[8px] font-black text-slate-950">ใบล่าสุด</span>
                    )}
                  </button>
                  {darkAbilities.map(ab => (
                    <button
                      key={`${c.instanceId}-dark-ab-${ab.abilityIndex}`}
                      type="button"
                      onClick={() => {
                        setShowVoidModalPlayerId(null);
                        startActivateEngineAbility(c, ab);
                      }}
                      className="w-full flex items-center justify-center gap-1 border-t border-fuchsia-400/40 bg-fuchsia-500/90 px-1.5 py-1 text-[9px] font-black text-slate-950 hover:bg-fuchsia-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <Sparkles className="w-3 h-3 shrink-0" />
                      <span>สั่งใช้จากมิติมืด</span>
                    </button>
                  ))}
                </div>
                );
              })}
              {voidPlayer.darkDimension.length === 0 && (
                <div className="col-span-3 text-center py-6 text-slate-500 text-xs">ยังไม่มีการ์ดถูกเนรเทศไปมิติมืด</div>
              )}
            </div>
          </div>
        </div>
        );
      })()}

      {/* Magic Zone Inspection Modal — opens for whichever player's MAGIC counter was tapped.
          Magic in the zone is face-up public information (Rule Book 3.2). */}
      {(() => {
        const magicPlayerId = resolveZoneModalPlayerId(showMagicModalPlayerId, gameState);
        if (!magicPlayerId) return null;
        const magicPlayer = gameState.players[magicPlayerId];
        return (
        <div onClick={() => setShowMagicModalPlayerId(null)} className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div onClick={e => e.stopPropagation()} className="rounded-2xl border border-amber-500/40 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[80vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
              <h3 className="font-bold text-sm text-violet-400">
                Magic Zone — {magicPlayer.name}
              </h3>
              <button onClick={() => setShowMagicModalPlayerId(null)} aria-label="ปิดดูการ์ดใน Magic Zone" className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[10px] text-slate-500">Magic ที่ร่ายแล้วรอการแก้ผล (เปิดหน้าการ์ดสาธารณะ) — เรียงจากใบล่าสุด (บนสุด) → เก่าสุด (ล่างสุด) — แตะการ์ดเพื่อดูรายละเอียด</p>
            <div className="grid grid-cols-3 gap-2">
              {pileTopToBottom(magicPlayer.magicZone).map((c, idx) => (
                <button
                  key={`${c.instanceId}-${idx}`}
                  type="button"
                  onClick={() => setInspectedCard(c)}
                  aria-label={`ดูรายละเอียดการ์ด ${c.card.name}`}
                  className="relative overflow-hidden rounded-lg border-2 border-slate-800 text-left transition hover:border-amber-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                >
                  <img
                    src={c.card.imageUrl}
                    alt={c.card.name}
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-24 w-full object-cover"
                    onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                  />
                  <span className="absolute inset-x-0 bottom-0 truncate bg-slate-950/90 px-1 py-0.5 text-[8px] font-semibold text-white">
                    {c.card.name}
                  </span>
                  {idx === 0 && (
                    <span className="absolute left-1 top-1 rounded bg-amber-400 px-1 text-[8px] font-black text-slate-950">ใบล่าสุด</span>
                  )}
                </button>
              ))}
              {magicPlayer.magicZone.length === 0 && (
                <div className="col-span-3 text-center py-6 text-slate-500 text-xs">ยังไม่มี Magic อยู่ในโซน</div>
              )}
            </div>
          </div>
        </div>
        );
      })()}

      {/* Construct Zone Inspection Modal — opens for whichever player's CONSTRUCT counter was tapped.
          Constructs stay face-up on the board (max 3, no duplicate names per player). */}
      {(() => {
        const constructPlayerId = resolveZoneModalPlayerId(showConstructModalPlayerId, gameState);
        if (!constructPlayerId) return null;
        const constructPlayer = gameState.players[constructPlayerId];
        return (
        <div onClick={() => setShowConstructModalPlayerId(null)} className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div onClick={e => e.stopPropagation()} className="rounded-2xl border border-amber-500/40 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[80vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
              <h3 className="font-bold text-sm text-emerald-400">
                Construct Zone — {constructPlayer.name}
              </h3>
              <button onClick={() => setShowConstructModalPlayerId(null)} aria-label="ปิดดูการ์ดใน Construct Zone" className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-[10px] text-slate-500">Construct บนสนาม (สูงสุด 3 ใบ ห้ามชื่อซ้ำ) — แตะการ์ดเพื่อดูรายละเอียด</p>
            <div className="grid grid-cols-3 gap-2">
              {constructPlayer.constructZone.map(c => {
                const isConstructTarget = constructPlayerId !== meId && canTargetOpponentConstruct(constructPlayerId, c.instanceId);
                const constructPower = calculateNetPower(c);
                return (
                  <button
                    key={c.instanceId}
                    type="button"
                    onClick={() => {
                      if (isConstructTarget) {
                        setShowConstructModalPlayerId(null);
                        handleTargetEnemyConstruct(c, constructPlayerId);
                      } else {
                        setInspectedCard(c);
                      }
                    }}
                    aria-label={
                      isConstructTarget
                        ? `โจมตี Construct ${c.card.name} (POWER ${constructPower})`
                        : `ดูรายละเอียดการ์ด ${c.card.name}`
                    }
                    className={`relative overflow-hidden rounded-lg border-2 text-left transition focus-visible:outline-none focus-visible:ring-2 ${
                      isConstructTarget
                        ? 'animate-pulse border-red-400 ring-2 ring-red-500/60 hover:border-red-300 focus-visible:ring-red-400'
                        : 'border-slate-800 hover:border-amber-500 focus-visible:ring-amber-400'
                    }`}
                  >
                    <img
                      src={c.card.imageUrl}
                      alt={c.card.name}
                      crossOrigin="anonymous"
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="h-24 w-full object-cover"
                      onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                    />
                    <span className="absolute right-1 top-1 rounded bg-slate-950/90 px-1 py-0.5 font-mono text-[8px] font-black text-emerald-300">
                      PWR {constructPower}
                    </span>
                    {isConstructTarget && (
                      <span className="absolute left-1 top-1 rounded bg-red-600 px-1 py-0.5 text-[8px] font-black text-white shadow">
                        โจมตีได้
                      </span>
                    )}
                    <span className="absolute inset-x-0 bottom-0 truncate bg-slate-950/90 px-1 py-0.5 text-[8px] font-semibold text-white">
                      {c.card.name}
                    </span>
                  </button>
                );
              })}
              {constructPlayer.constructZone.length === 0 && (
                <div className="col-span-3 text-center py-6 text-slate-500 text-xs">ยังไม่มี Construct บนสนาม</div>
              )}
            </div>
          </div>
        </div>
        );
      })()}

      {/* Pause menu (local matches): the full-screen overlay also blocks every board action. */}
      {isPaused && !winnerName && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="เมนูหยุดเกมชั่วคราว"
          className="fixed inset-0 z-[70] bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4 safe-top safe-bottom"
        >
          <div
            ref={pauseDialogRef}
            tabIndex={-1}
            className="bot-modal-in bg-slate-900 border-2 border-amber-500/60 rounded-2xl max-w-sm w-full p-6 text-center space-y-3 shadow-2xl outline-none"
          >
            <Pause className="w-10 h-10 text-amber-400 mx-auto" aria-hidden="true" />
            <h2 className="text-xl font-black text-amber-400">พักเกม</h2>
            <p className="text-xs text-slate-300">
              {gameState.mode === 'DUEL' ? 'Duel' : 'อัดมั่ว'} • เทิร์น {gameState.turnNumber} • รอบ {gameState.roundNumber}
            </p>
            <button
              type="button"
              onClick={() => setIsPaused(false)}
              className="w-full min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm transition"
            >
              เล่นต่อ
            </button>
            {onRestartMatch && (
              <button
                type="button"
                onClick={onRestartMatch}
                className="w-full min-h-11 py-2.5 rounded-xl border border-slate-600 bg-slate-800 hover:bg-slate-700 text-slate-100 font-bold text-sm flex items-center justify-center gap-2 transition"
              >
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
                เริ่มเกมใหม่ (Restart)
              </button>
            )}
            {onExitToMenu && (
              <button
                type="button"
                onClick={onExitToMenu}
                className="w-full min-h-11 py-2.5 rounded-xl border border-red-500/50 bg-red-950/40 hover:bg-red-900/50 text-red-200 font-bold text-sm transition"
              >
                ออกจากเกม (กลับหน้าหลัก)
              </button>
            )}
            <p className="text-[11px] text-slate-400">เกมถูกบันทึกอัตโนมัติ — ปิดหน้าเว็บแล้วกลับมาเล่นต่อได้</p>
          </div>
        </div>
      )}

      {/* Online Leave Match confirmation modal */}
      {isOnline && confirmLeaveOnlineOpen && !winnerName && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="ยืนยันออกจากห้องออนไลน์"
          className="fixed inset-0 z-[72] flex items-center justify-center bg-slate-950/90 p-4 backdrop-blur-md safe-top safe-bottom"
        >
          <div
            ref={leaveConfirmDialogRef}
            tabIndex={-1}
            className="bot-modal-in w-full max-w-sm space-y-4 rounded-2xl border-2 border-red-500/60 bg-slate-900 p-6 text-center shadow-2xl outline-none"
          >
            <LogOut className="mx-auto h-10 w-10 text-red-400" aria-hidden="true" />
            <h2 className="text-xl font-black text-red-300">ออกจากแมตช์ออนไลน์?</h2>
            <p className="text-xs leading-relaxed text-slate-300">
              หากออกตอนนี้จะแจ้งให้คู่แข่งทราบทันทีและล้างข้อมูลการเชื่อมต่อกลับของห้อง {roomCode ?? ''}
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={leaveMatch}
                className="min-h-11 w-full rounded-xl bg-red-600 py-2.5 text-sm font-bold text-white transition hover:bg-red-500"
              >
                ยืนยันออกจากห้อง (Leave Match)
              </button>
              <button
                type="button"
                onClick={() => setConfirmLeaveOnlineOpen(false)}
                className="min-h-11 w-full rounded-xl border border-slate-700 bg-slate-800 py-2.5 text-sm font-semibold text-slate-200 transition hover:bg-slate-700"
              >
                กลับไปเล่นต่อ
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Game Over Victory Modal */}
      {winnerName && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="ผลการแข่งขัน"
          className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4 safe-top safe-bottom"
        >
          <div
            ref={victoryDialogRef}
            tabIndex={-1}
            className="bot-modal-in bg-slate-900 border-2 border-amber-500 rounded-2xl max-w-sm w-full p-6 text-center space-y-4 shadow-2xl outline-none"
          >
            <Flame className="w-12 h-12 text-amber-400 mx-auto" aria-hidden="true" />
            <h2 className="text-2xl font-black text-amber-400">จบการประลอง!</h2>
            <p className="text-sm text-slate-200">ผู้ชนะคือ: <b className="text-emerald-400">{winnerName}</b></p>
            {gameState.winReason && (
              <p className="text-xs text-amber-300/90 bg-amber-950/40 border border-amber-500/30 rounded-lg px-3 py-1.5">
                {gameState.winReason}
              </p>
            )}
            {isOnline && (
              <div className="space-y-2">
                {rematchVotes.length > 0 && (
                  <p className="text-xs text-emerald-300">
                    ผู้เล่นที่พร้อมดวลอีกรอบ: {rematchVotes.map(id => gameState.players[id]?.name ?? id).join(', ')}
                  </p>
                )}
                <button
                  type="button"
                  onClick={handleRequestOrStartRematch}
                  className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-2.5 text-sm font-bold text-white transition hover:bg-emerald-500"
                >
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  {isHost
                    ? (rematchVotes.length > 0 ? 'เริ่มแมตช์ใหม่ทันที (Rematch)' : 'ชวนเพื่อนเล่นอีกรอบ (Rematch)')
                    : (rematchVotes.includes(meId) ? 'ส่งคำขอเล่นอีกรอบแล้ว — รอโฮสต์เริ่ม' : 'ขอเล่นอีกรอบ (Rematch)')}
                </button>
              </div>
            )}
            {!isOnline && onRestartMatch && (
              <button
                type="button"
                onClick={onRestartMatch}
                className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-2.5 text-sm font-bold text-white transition hover:bg-emerald-500"
              >
                <RotateCcw className="h-4 w-4" aria-hidden="true" />
                เล่นใหม่อีกครั้ง
              </button>
            )}
            <button
              type="button"
              onClick={isOnline ? leaveMatch : (onExitToMenu ?? leaveMatch)}
              className="w-full min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm transition"
            >
              กลับสู่หน้าหลัก
            </button>
          </div>
        </div>
      )}

      {/* Opponent Disconnected — PR3: list every remote player who dropped instead of a single boolean banner. */}
      {opponentLeft && !winnerName && (() => {
        const leftNames = disconnectedPlayerNames.length > 0
          ? disconnectedPlayerNames
          : stripPlayerIds.map(id => gameState.players[id]?.name ?? id);
        return (
          <div role="alertdialog" aria-modal="true" aria-label="คู่แข่งหลุดการเชื่อมต่อ" className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4 safe-top safe-bottom">
            <div className="bot-modal-in bg-slate-900 border-2 border-red-500 rounded-2xl max-w-sm w-full p-6 text-center space-y-4 shadow-2xl">
              <h2 className="text-xl font-black text-red-400">คู่แข่งหลุดการเชื่อมต่อ</h2>
              <p className="text-sm text-slate-300">
                ผู้เล่นที่หลุด: <b className="text-red-300">{leftNames.join(', ') || 'คู่แข่ง'}</b>
                <br />
                ออกจากห้องหรือเครือข่ายขัดข้อง เกมนี้จึงไม่สามารถเล่นต่อได้
              </p>
            <button
              type="button"
              onClick={leaveMatch}
              className="w-full min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm transition"
            >
              กลับสู่หน้าหลัก
            </button>
            </div>
          </div>
        );
      })()}

      {/* Phase 5: Deck choice (Scout / Deck search) modal for the authorized viewer */}
      {gameState.pendingDeckChoice && gameState.pendingDeckChoice.authorizedViewerId === meId && (
        <DeckChoiceModal
          pending={gameState.pendingDeckChoice}
          state={gameState}
          submitted={submittedChoiceRevision === gameState.pendingDeckChoice.expectedRevision}
          onConfirm={submitDeckChoice}
        />
      )}

      {/* Phase 5: Hell recovery / summon choice modal for the authorized viewer */}
      {gameState.pendingHellChoice && gameState.pendingHellChoice.authorizedViewerId === meId && (
        <HellChoiceModal
          pending={gameState.pendingHellChoice}
          state={gameState}
          submitted={submittedChoiceRevision === gameState.pendingHellChoice.expectedRevision}
          onConfirm={submitHellChoice}
        />
      )}

      {/* Modal choice ("เลือกปฏิบัติ") for the authorized viewer */}
      {gameState.pendingModalChoice && gameState.pendingModalChoice.authorizedViewerId === meId && (
        <ModalChoiceModal
          pending={gameState.pendingModalChoice}
          submitted={submittedChoiceRevision === gameState.pendingModalChoice.expectedRevision}
          onConfirm={submitModalChoice}
        />
      )}

      {/* Zero-leak Top-Deck Guess prompt ("ประกาศประเภทของการ์ดใบบนสุด...") */}
      {!winnerName && !gameState.winnerId && gameState.pendingTopDeckGuess && gameState.pendingTopDeckGuess.casterPlayerId === meId && (
        <TopDeckGuessModal
          pending={gameState.pendingTopDeckGuess}
          state={gameState}
          submitted={submittedChoiceRevision === gameState.pendingTopDeckGuess.expectedRevision}
          onConfirm={submitTopDeckGuess}
        />
      )}

      {/* Zero-leak Private Hand Reveal / Deck Scout / Card Reveal modal */}
      {!winnerName &&
        !gameState.winnerId &&
        gameState.pendingHandReveal &&
        gameState.pendingHandReveal.viewerId === meId &&
        dismissedHandRevealId !== gameState.pendingHandReveal.id &&
        gameState.pendingHandReveal.cards.every(c => c.card.printId !== 'hidden-private-card') && (
        <HandRevealModal
          pending={gameState.pendingHandReveal}
          state={gameState}
          onDismiss={() => {
            const revealId = gameState.pendingHandReveal?.id ?? null;
            setDismissedHandRevealId(revealId);
            setGameState(prev => dismissPendingHandReveal(prev, meId));
          }}
        />
      )}

      {/* Phase 5: Hybrid manual fallback controls — also openable unpinned from
          the top-bar Manual shortcut, so the resolver is reachable at any time. */}
      {manualControlsOpen && activeRuleMode === 'HYBRID' && (
        <ManualOverrideControls
          state={gameState}
          actorId={meId}
          manualCard={manualResolution}
          onSubmit={(action, context) => submitManualOverride(action, context ?? (manualResolution ? {
            cardInstanceId: manualResolution.instanceId,
            cardName: manualResolution.card.name,
            cardText: manualResolution.card.mainEffect,
            cardStatus: manualResolution.status,
            ...(manualResolution.fallbackReason ? { fallbackReason: manualResolution.fallbackReason } : {})
          } : undefined))}
          onClose={() => setManualControlsOpen(false)}
        />
      )}

      {/* Phase 10: Interactive Cost & Target bridging modal for AI-compiled abilities */}
      {pendingAiPrompt && (
        <AiInteractivePromptModal
          prompt={pendingAiPrompt}
          actorId={meId}
          onConfirm={handleConfirmAiInteractivePrompt}
          onCancel={() => {
            const prompt = pendingAiPrompt;
            setPendingAiPrompt(null);
            if (prompt.mode === 'TRIGGER' && prompt.pendingTriggerId) {
              setGameState(current => dismissPendingInteractiveTrigger(current, prompt.pendingTriggerId!, meId));
            }
            if (prompt.finalizeMagicCast) {
              setGameState(current => finalizeMagicIfDone(current, prompt.sourceCard, true));
            }
            showNotification('ยกเลิกการใช้ความสามารถ (ไม่มีการจ่าย Cost)');
          }}
          onFallbackManual={canUseManualEscapeHatch
            ? () => {
                const prompt = pendingAiPrompt;
                setPendingAiPrompt(null);
                if (prompt.mode === 'TRIGGER' && prompt.pendingTriggerId) {
                  setGameState(current => dismissPendingInteractiveTrigger(current, prompt.pendingTriggerId!, meId));
                }
                if (prompt.finalizeMagicCast) {
                  setGameState(current => finalizeMagicIfDone(current, prompt.sourceCard, true));
                }
                openManualOverrideEscapeHatch(prompt.sourceCard);
              }
            : undefined}
        />
      )}

      {/* Authoritative Engine Activated Ability Modal (สั่งใช้ / เทิร์นละครั้ง สั่งใช้) */}
      {pendingActivateAbility && (
        <ActivateAbilityModal
          state={gameState}
          actorId={meId}
          sourceCard={pendingActivateAbility.sourceCard}
          ability={pendingActivateAbility.ability}
          onConfirm={bindings =>
            executeEngineActivatedAbility(
              pendingActivateAbility.sourceCard,
              pendingActivateAbility.ability,
              bindings
            )
          }
          onClose={() => setPendingActivateAbility(null)}
        />
      )}

      {/* Card Detail Inspection Modal */}
      <CardDetailModal
        cardInstance={liveInspectedCard}
        onClose={() => setInspectedCard(null)}
        onSelectCard={setInspectedCard}
        equippedHostAvatar={inspectedHostAvatar}
        effectiveCost={liveInspectedCard && me.hand.some(card => card.instanceId === liveInspectedCard.instanceId)
          ? getEffectiveCost(gameState, meId, liveInspectedCard)
          : undefined}
        onManualOverride={liveInspectedCard && canUseManualEscapeHatch
          ? () => openManualOverrideEscapeHatch(liveInspectedCard)
          : undefined}
        engineActivatedAbilities={inspectedEngineAbilities}
        onActivateEngineAbility={ability => {
          if (liveInspectedCard) startActivateEngineAbility(liveInspectedCard, ability);
        }}
        activatedClauses={inspectedActivatedClauses}
        aiCompiling={inspectedAiCompiling}
        aiActivationMessage={inspectedAiMessage}
        onActivateAiClause={handleActivateAiClause}
        duoPartners={
          liveInspectedCard &&
          isMyTurn &&
          gameState.currentPhase === 'MAIN' &&
          !gameState.reactionWindow &&
          !winnerName &&
          me.avatarZone.some(c => c.instanceId === liveInspectedCard.instanceId)
            ? getLegalDuoPartnerIds(gameState, meId, liveInspectedCard.instanceId)
                .map(partnerId => me.avatarZone.find(c => c.instanceId === partnerId))
                .filter((c): c is CardInstance => Boolean(c))
            : undefined
        }
        onDeclareDuo={
          liveInspectedCard
            ? partnerId => handleDeclareDuo(liveInspectedCard.instanceId, partnerId)
            : undefined
        }
        onRetryAiCompile={liveInspectedCard && inspectedFieldSource && activeRuleMode === 'HYBRID'
          ? () => {
              invalidateRuntimeCardCache(liveInspectedCard.card.printId);
              setInspectedAiMessage(null);
              setAiRetryTick(t => t + 1);
            }
          : undefined}
      />

      {showOpeningRoll && gameState.openingRolls && (
        <OpeningDiceRoll
          playerOrder={gameState.playerOrder}
          rolls={gameState.openingRolls}
          names={Object.fromEntries(
            Object.values(gameState.players)
              .sort((a, b) => a.seat - b.seat)
              .map(player => [player.id, player.name])
          )}
          meId={meId}
          onClose={() => setShowOpeningRoll(false)}
        />
      )}

      {/* Tap-the-deck draw: the card back flies from the deck zone into the hand fan. */}
      {drawFlight && (
        <div
          key={drawFlight.key}
          aria-hidden="true"
          className="bot-draw-flight pointer-events-none fixed z-[60]"
          style={{
            left: drawFlight.x - 14,
            top: drawFlight.y - 20,
            width: 28,
            height: 40,
            ['--flight-dx' as string]: `${drawFlight.dx.toFixed(0)}px`,
            ['--flight-dy' as string]: `${drawFlight.dy.toFixed(0)}px`,
            ['--flight-rot' as string]: `${drawFlight.dx >= 0 ? 24 : -24}deg`
          }}
        >
          <CardBack className="h-full w-full rounded shadow-lg shadow-black/50" />
        </div>
      )}
      {/* Non-blocking Combat VFX, Combat Juice v2 Layer, Framer Motion Attack Strike VFX, Cinematic Phase Overlay & Friend Emote Layer */}
      <AttackVFX strikes={attackStrikes} />
      <CombatJuiceLayer impact={boardImpact} banner={neonBanner} />
      <CombatVfxLayer vfxQueue={vfxQueue} emoteBubbles={emoteBubbles} />
      <PhaseTransitionOverlay transition={phaseTransition} />

      {/* Full In-App Rulebook v3.2 Modal */}
      <RulebookModal
        isOpen={showRulebookModal}
        onClose={() => setShowRulebookModal(false)}
      />
    </div>
  );
};
