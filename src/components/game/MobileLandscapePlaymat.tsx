'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  FastForward,
  Hand,
  List,
  LogOut,
  Maximize2,
  Menu,
  MessageSquare,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  Send,
  Shield,
  Skull,
  Sparkles,
  Swords,
  Volume2,
  VolumeX,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import type { Card, CardInstance, GameState } from '../../engine/types';
import { isPlayerInCriticalState } from '../../engine/gameRules';
import { calculateNetPower } from '../../engine/layers';
import { isCardAbilitiesBlanked } from '../../engine/continuousEffects';
import { avatarHasKeyword } from '../../engine/abilityEngine';
import { isUnityBlockedByConstruct, validateAttackTarget } from '../../engine/combatKeywords';
import {
  deriveLegalActivatedAbilities,
  deriveLegalAvatarActions,
  deriveLegalHandActions,
  describeBlockedHandReason,
  type HandActionKind,
  type LegalActivatedAbility,
} from '../../engine/legalActions';
import { getEligibleReactionCards } from '../../engine/reactionEngine';
import { describeReactionTrigger } from '../../engine/reactionPresentation';
import { mainPhaseAdvanceLabel } from '../../engine/turnEngine';
import { cancelHandSelection, tapHandCard } from '../../engine/tapFirstInteraction';
import type { ConnectionStatusInfo } from '../../engine/multiplayer';
import { CardBack, ClassificationBadge } from './botTheme';
import {
  SketchBorderOverlay,
  SketchDeckArrows,
  SketchHellFlames,
  SketchLandMountainIcon,
  SketchLifeDoodles,
  SketchMagicFlourishes,
  SketchVoidNebula,
} from './PlaymatSketchDecor';
import { DEFAULT_PLAYMAT_THEME, type PlaymatThemeTokens } from './playmatThemes';
import { ManualOverrideBanner } from './Phase5Modals';
import { ReconnectionOverlay } from './ReconnectionOverlay';
import { FRIEND_EMOTE_PRESETS } from './CombatVfxLayer';
import type { BoardImpactEffect, PowerDeltaPopup } from './CombatJuiceLayer';

const PHASE_STEPS = [
  { phase: 'DRAW', label: 'DRAW' },
  { phase: 'MAIN', label: 'MAIN' },
  { phase: 'BATTLE', label: 'BATTLE' },
  { phase: 'END', label: 'END' },
] as const;

const FRAME_GRADIENT: Record<string, string> = {
  'แดง': 'bg-gradient-to-br from-rose-400/85 via-slate-900 to-rose-800/85',
  'ฟ้า': 'bg-gradient-to-br from-sky-400/85 via-slate-900 to-sky-800/85',
  'เขียว': 'bg-gradient-to-br from-emerald-400/85 via-slate-900 to-emerald-800/85',
  'ม่วง': 'bg-gradient-to-br from-violet-400/85 via-slate-900 to-violet-800/85',
};
const DEFAULT_FRAME_GRADIENT = 'bg-gradient-to-br from-amber-300/85 via-slate-900 to-amber-700/85';

function pileTopCard(pile: CardInstance[]): CardInstance | null {
  return pile.length > 0 ? pile[pile.length - 1] : null;
}

export interface LandscapePendingAbility {
  sourceCard: CardInstance;
  triggerType: 'SUMMON_JUTI' | 'MAGIC_CAST' | 'EQUIP_MODIFICATION';
  targetScope: 'ANY_AVATAR' | 'OWN_AVATAR' | 'OPPONENT_AVATAR';
  prompt: string;
  reaction?: boolean;
}

export interface LandscapePendingSummonSlot {
  handCard: CardInstance;
  discardIds: string[];
  paidCost: boolean;
}

export interface LandscapeManualResolution {
  instanceId: string;
  card: Card;
  status: 'UNSUPPORTED' | 'AMBIGUOUS' | 'VERIFIED_WORKING';
  fallbackReason?: string;
}

export interface LandscapeBt12065Choice {
  handCard: CardInstance;
  candidates: Array<{ himlein: CardInstance; mod: CardInstance }>;
}

export interface LandscapeBt10063Choice {
  handCard: CardInstance;
  costCandidates: CardInstance[];
  targetCandidates: CardInstance[];
  selectedCostId: string;
}

export interface MobileLandscapePlaymatProps {
  theme?: PlaymatThemeTokens;
  gameState: GameState;
  meId: string;
  opponentId: string;
  opponentIds: string[];
  focusedOpponentId: string | null;
  activePlayerId: string;
  isMyTurn: boolean;
  isOnline: boolean;
  isHost: boolean;
  isEliminated: boolean;
  isAttackLockedInFirstRound: boolean;
  roomCode?: string;
  winnerName: string | null;
  opponentLeft: boolean;
  connectionStatus: ConnectionStatusInfo;
  disconnectedPlayerNames: string[];
  boardImpact: BoardImpactEffect | null;
  summonPopIds: Record<string, true>;
  powerDeltas: Record<string, PowerDeltaPopup[]>;
  getAvatarLungeClass: (instanceId: string, direction: 'up' | 'down') => string;

  // Selection & Pending State
  selectedHandCardId: string | null;
  onSelectHandCardId: (id: string | null) => void;
  selectedAttackerId: string | null;
  pendingAttackId: string | null;
  attackCommittedId: string | null;
  isAttackDeclared: boolean;
  activeDeclaredAttackerId: string | null;
  pendingHelperInstanceId: string | null;
  pendingAbility: LandscapePendingAbility | null;
  pendingSummonSlot: LandscapePendingSummonSlot | null;
  summonSlotCount: number;
  pendingSummonLegalSlots: number[];
  isMulliganPending: boolean;
  mulliganSelection: string[];
  pendingEndPhaseDiscards: string[] | null;
  isSubmittingEndPhaseDiscard: boolean;
  pendingBt12065Choice: LandscapeBt12065Choice | null;
  pendingBt10063Choice: LandscapeBt10063Choice | null;
  manualResolution: LandscapeManualResolution | null;
  activeRuleMode: string;
  combatKeywordHelpers: Array<{ avatar: CardInstance; keyword: 'สามัคคี' | 'แทงหลัง' }>;

  // Preferences & Popovers
  isHoldPriority: boolean;
  soundMuted: boolean;
  showEventLog: boolean;
  emoteMenuOpen: boolean;
  customEmoteText: string;

  // Refs
  ownDeckZoneRef: React.RefObject<HTMLButtonElement | null>;
  handFanRef: React.RefObject<HTMLDivElement | null>;

  // Derived Predicates & Callbacks
  canAttackOpponentLife: (targetPlayerId: string) => boolean;
  canTargetOpponentConstruct: (targetPlayerId: string, constructInstanceId: string) => boolean;
  onSetFocusedOpponentId: (id: string | null) => void;
  onInspectCard: (card: CardInstance) => void;
  onAvatarClick: (avatar: CardInstance, isMyAvatar: boolean, targetPlayerId?: string) => void;
  onConstructClick: (construct: CardInstance) => void;
  onTargetEnemyConstruct: (construct: CardInstance, targetPlayerId: string) => void;
  onAttackLifeZone: (targetPlayerId: string) => void;
  onPlaceSummonInSlot: (slot: number) => void;
  onCancelPendingSummonSlot: () => void;
  onCancelPendingAbility: () => void;
  onConfirmDeclareAttack: (avatar: CardInstance) => void;
  onCancelAttackerSelection: () => void;
  onPayCombatHelper: (helper: CardInstance, keyword: 'สามัคคี' | 'แทงหลัง') => void;
  onInitiatePlayCard: (handCard: CardInstance) => void;
  onDispatchConfirmedHandAction: (handCard: CardInstance, kind: HandActionKind) => void;
  onStartActivateEngineAbility: (sourceCard: CardInstance, ability: LegalActivatedAbility) => void;
  onDrawAction: () => void;
  onNextPhase: () => void;
  onToggleMulliganCard: (instanceId: string) => void;
  onConfirmMulligan: (selectedIds: string[]) => void;
  onClearEndPhaseDiscards: () => void;
  onConfirmEndPhaseDiscards: () => void;
  onReactionCard: (handCard: CardInstance) => void;
  onReactionPass: () => void;
  onUseReactionCombatKeyword: (avatar: CardInstance, keyword: 'สามัคคี' | 'แทงหลัง') => void;
  onResolveExitChoice: (shieldId?: string) => void;
  onResolveDestructionReplacementChoice: (substituteId?: string, awake?: boolean) => void;
  onResolveBt12065Choice: (himlein: CardInstance, mod: CardInstance) => void;
  onCancelBt12065Choice: () => void;
  onSelectBt10063Cost: (costId: string) => void;
  onResolveBt10063Choice: (targetCard: CardInstance) => void;
  onCancelBt10063Choice: () => void;
  onRespondManualOverride: (approved: boolean) => void;
  onOpenManualControls: () => void;
  onOpenManualResolverShortcut: () => void;
  onToggleHoldPriority: () => void;
  onToggleSoundMute: () => void;
  onToggleEventLog: () => void;
  onCloseEventLog: () => void;
  onOpenRulebook: () => void;
  onOpenKeywords: () => void;
  onOpenPause: () => void;
  onOpenLeaveOnline: () => void;
  onLeaveMatch: () => void;
  onOpenHellModal: (playerId: string) => void;
  onOpenVoidModal: (playerId: string) => void;
  onOpenMagicModal: (playerId: string) => void;
  onOpenConstructModal: (playerId: string) => void;
  onToggleEmoteMenu: () => void;
  onCustomEmoteTextChange: (text: string) => void;
  onSendFriendEmote: (id: string, text: string) => void;
  onNotify: (message: string) => void;
  onRestartMatch?: () => void;
  onExitToMenu?: () => void;
}

/** Compact landscape card tile sized to fit cleanly inside a ~24% viewport height row. */
const LandscapeBoardCard: React.FC<{
  cardInstance: CardInstance;
  isOpponent?: boolean;
  isRested?: boolean;
  isSelected?: boolean;
  isAttackTarget?: boolean;
  isReadyGlow?: boolean;
  slotNumber?: number;
  turnNumber?: number;
  size?: 'board' | 'construct' | 'hand';
  onClick?: () => void;
  onInspect?: () => void;
  onInspectAttachment?: (card: CardInstance) => void;
}> = ({
  cardInstance,
  isOpponent = false,
  isRested = false,
  isSelected = false,
  isAttackTarget = false,
  isReadyGlow = false,
  slotNumber,
  turnNumber,
  size = 'board',
  onClick,
  onInspect,
  onInspectAttachment,
}) => {
  const { card } = cardInstance;
  const displayName = cardInstance.nameOverride ?? card.name;
  const frameGradient = FRAME_GRADIENT[card.color] ?? DEFAULT_FRAME_GRADIENT;
  const isAvatarOrConstruct =
    card.type === 'Avatar' || card.type === 'Token' || card.type === 'Construct';
  const effectivePower = isAvatarOrConstruct ? calculateNetPower(cardInstance) : (card.power ?? 0);
  const powerDelta = isAvatarOrConstruct ? effectivePower - (card.power ?? 0) : 0;
  const showPower =
    (card.type === 'Construct' && card.power !== undefined) ||
    (effectivePower > 0 && (card.type === 'Avatar' || card.type === 'Token'));
  const showCost = size === 'hand' && card.type !== 'Magic' && (card.cost ?? 0) > 0;
  const showGem = size === 'hand' && (card.gem ?? 0) > 0;
  const attachments = cardInstance.attachedInstances ?? [];
  const blanked = turnNumber !== undefined && isCardAbilitiesBlanked(cardInstance, turnNumber);

  const sizeClass =
    size === 'hand'
      ? 'h-[clamp(4.6rem,27dvh,6.4rem)] aspect-[59/82]'
      : size === 'construct'
        ? 'h-[clamp(2.5rem,15.5dvh,3.9rem)] aspect-[59/82]'
        : 'h-[clamp(2.85rem,17.5dvh,4.55rem)] aspect-[59/82]';

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${displayName}${showPower ? ` POWER ${effectivePower}` : ''}${isRested ? ' (นอน)' : ''}`}
      title={displayName}
      onClick={onClick}
      onContextMenu={e => {
        e.preventDefault();
        onInspect?.();
      }}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick?.();
        }
      }}
      className={`group relative shrink-0 cursor-pointer rounded-md transition-transform duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 ${sizeClass} ${
        isRested ? 'rotate-90 mx-2.5' : ''
      } ${isSelected ? 'scale-105 -translate-y-1 z-20' : 'hover:scale-105 hover:z-10'}`}
    >
      <div
        className={`absolute inset-0 rounded-md p-[1.5px] shadow-[0_2px_6px_rgba(0,0,0,0.75)] ${frameGradient} ${
          isAttackTarget
            ? 'ring-2 ring-red-500 shadow-[0_0_12px_rgba(239,68,68,0.65)]'
            : isSelected || isReadyGlow
              ? 'ring-2 ring-amber-300 shadow-[0_0_12px_rgba(251,191,36,0.55)]'
              : ''
        }`}
      >
        <div className="relative h-full w-full overflow-hidden rounded-[4.5px] bg-slate-950">
          {card.imageUrl ? (
            <img
              src={card.imageUrl}
              alt={displayName}
              referrerPolicy="no-referrer"
              crossOrigin="anonymous"
              loading="lazy"
              className="absolute inset-0 h-full w-full object-cover"
              onError={e => {
                (e.currentTarget as HTMLElement).style.display = 'none';
              }}
            />
          ) : null}
          <div className="absolute inset-0 flex items-center justify-center p-0.5 text-center text-[7px] font-bold leading-tight text-slate-200">
            {displayName}
          </div>

          {slotNumber !== undefined && (
            <span className="pointer-events-none absolute left-0 top-0 rounded-br bg-[#0E1116]/85 px-0.5 text-[7px] font-black leading-none text-amber-300">
              {slotNumber}
            </span>
          )}

          {showCost && (
            <span className="pointer-events-none absolute left-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-amber-300/75 bg-slate-950/90 text-[8px] font-black text-amber-300">
              {card.cost}
            </span>
          )}

          {showGem && (
            <span className="pointer-events-none absolute bottom-0.5 left-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-emerald-300/75 bg-slate-950/90 text-[8px] font-black text-emerald-300">
              {card.gem}
            </span>
          )}

          {showPower && (
            <span
              className={`pointer-events-none absolute bottom-0.5 right-0.5 rounded border px-1 py-px text-[8px] font-black leading-none tabular-nums shadow ${
                powerDelta > 0
                  ? 'border-emerald-400/80 bg-emerald-950/95 text-emerald-200'
                  : powerDelta < 0
                    ? 'border-amber-400/80 bg-red-950/95 text-amber-200'
                    : 'border-red-400/75 bg-slate-950/92 text-red-200'
              }`}
            >
              {effectivePower}
            </span>
          )}

          {blanked && (
            <span className="pointer-events-none absolute inset-x-0 top-0 bg-red-950/90 text-center text-[6px] font-black text-red-200">
              ใบ้
            </span>
          )}

          {/* Mod / Attachment indicator badge (non-blocking, collapsed pill) */}
          {attachments.length === 1 && size === 'board' && (
            <span
              data-testid="avatar-equipped-badge"
              aria-label={`มีการ์ดสวมใส่ 1 ใบ: ${attachments[0].nameOverride ?? attachments[0].card.name}`}
              title={`สวมใส่: ${attachments[0].nameOverride ?? attachments[0].card.name}`}
              className="pointer-events-none absolute bottom-0.5 left-0.5 z-20 inline-flex max-w-[calc(100%-1.5rem)] items-center gap-0.5 rounded border border-indigo-300/80 bg-indigo-950/95 px-1 py-px text-[7px] font-bold leading-none text-indigo-100 shadow"
            >
              <Wrench className="h-2 w-2 shrink-0 text-indigo-300" aria-hidden="true" />
              <span className="truncate">{attachments[0].nameOverride ?? attachments[0].card.name}</span>
            </span>
          )}
          {attachments.length >= 2 && size === 'board' && (
            <span
              data-testid="avatar-equipped-badge"
              aria-label={`มีการ์ดสวมใส่ ${attachments.length} ใบ`}
              title={attachments.map(m => m.nameOverride ?? m.card.name).join(', ')}
              className="pointer-events-none absolute bottom-0.5 left-0.5 z-20 inline-flex items-center gap-0.5 rounded border border-indigo-300/80 bg-indigo-950/95 px-1 py-px text-[7px] font-black leading-none text-indigo-100 shadow"
            >
              <Wrench className="h-2 w-2 shrink-0 text-indigo-300" aria-hidden="true" />
              <span>MOD×{attachments.length}</span>
            </span>
          )}

          {!isOpponent && size === 'hand' && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/95 via-slate-950/60 to-transparent px-1 pb-0.5 pt-2">
              <span className="block truncate text-center text-[7px] font-bold text-amber-100">
                {displayName}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/** Compact vertical 5-slot LIFE card stack for the Left Rail. */
const LandscapeLifeStack: React.FC<{
  cards: CardInstance[];
  isCritical: boolean;
  isOpponent: boolean;
  canAttack?: boolean;
  allowAttackBubble?: boolean;
  theme: PlaymatThemeTokens;
  onZoneClick?: () => void;
  onInspect: (card: CardInstance) => void;
}> = ({
  cards,
  isCritical,
  isOpponent,
  canAttack = false,
  allowAttackBubble = false,
  theme,
  onZoneClick,
  onInspect,
}) => {
  const faceDownCount = cards.filter(c => !c.isFaceUp).length;
  const surfaceClass = canAttack
    ? theme.zones.life.attackableClass
    : isOpponent
      ? theme.zones.life.opponentSurface
      : theme.zones.life.playerSurface;

  return (
    <div
      onClick={onZoneClick}
      role={isOpponent && canAttack ? 'button' : undefined}
      title={isOpponent ? 'คลิกเพื่อโจมตี LIFE คู่แข่ง' : 'LIFE Card Zone ของคุณ'}
      className={`relative flex min-h-0 flex-1 flex-col items-center justify-between overflow-hidden px-1 py-1 transition ${surfaceClass} ${
        isOpponent ? 'cursor-pointer' : ''
      }`}
    >
      {!isOpponent && <SketchLifeDoodles className="opacity-20" />}
      <span
        aria-hidden="true"
        className={`${theme.zones.life.cautionTapeClass} pointer-events-none absolute inset-x-0 top-0 z-[2] h-1`}
      />
      <span
        aria-hidden="true"
        className={`${theme.zones.life.cautionTapeClass} pointer-events-none absolute inset-x-0 bottom-0 z-[2] h-1`}
      />

      {/* Header */}
      <div className="relative z-10 mt-0.5 flex w-full flex-col items-center gap-0.5">
        <div
          className={`flex w-full items-center justify-center gap-0.5 px-1 py-px text-[8px] font-extrabold leading-none tabular-nums ${theme.zones.life.headerBannerClass}`}
        >
          <Shield className="h-2.5 w-2.5 shrink-0 text-amber-200" aria-hidden="true" />
          <span className="font-sketch whitespace-nowrap">
            LIFE {faceDownCount}/{cards.length}
          </span>
        </div>
        {isCritical && (
          <span
            data-testid={isOpponent ? 'opponent-critical-badge' : 'player-critical-badge'}
            className={`w-full rounded px-1 py-px text-center text-[8px] font-black leading-tight ${theme.zones.life.criticalBadgeClass}`}
          >
            สาหัส!
          </span>
        )}
        {canAttack && (
          <span className="w-full rounded bg-red-600 px-1 py-px text-center text-[8px] font-black leading-tight text-white shadow">
            ตี LIFE!
          </span>
        )}
      </div>

      {/* 5 compact stacked LIFE slots */}
      <div className="relative z-10 my-0.5 flex min-h-0 w-full flex-1 flex-col items-center justify-center gap-[2px]">
        {cards.map((lifeCard, idx) => (
          <button
            key={lifeCard.instanceId || idx}
            type="button"
            aria-label={
              lifeCard.isFaceUp
                ? `LIFE หงายหน้า: ${lifeCard.card.name}`
                : `LIFE คว่ำหน้าใบที่ ${idx + 1}`
            }
            onClick={e => {
              if (!lifeCard.isFaceUp || allowAttackBubble) return;
              e.stopPropagation();
              onInspect(lifeCard);
            }}
            className={`relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden rounded-[4px] border text-[7px] font-bold transition ${
              lifeCard.isFaceUp
                ? 'border-emerald-400 bg-emerald-950/85 text-emerald-100 ring-1 ring-emerald-300/60 cursor-pointer'
                : 'border-amber-500/50 bg-[#0d1522] text-amber-200/80'
            }`}
          >
            {lifeCard.isFaceUp ? (
              <span className="flex h-full w-full items-center gap-1 px-1">
                {lifeCard.card.imageUrl && (
                  <img
                    src={lifeCard.card.imageUrl}
                    alt=""
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-full w-4 shrink-0 rounded-[2px] object-cover"
                    onError={ev => {
                      ev.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                )}
                <span className="min-w-0 flex-1 truncate text-left text-[7px] font-bold text-emerald-100">
                  {lifeCard.card.name}
                </span>
              </span>
            ) : (
              <span className="flex h-full w-full items-center justify-between px-1.5">
                <span className="font-sketch text-[7px] font-extrabold tracking-wider text-amber-300/85">
                  BOT
                </span>
                <span className="font-mono text-[7px] text-slate-200 tabular-nums">#{idx + 1}</span>
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
};

export const MobileLandscapePlaymat: React.FC<MobileLandscapePlaymatProps> = ({
  theme = DEFAULT_PLAYMAT_THEME,
  gameState,
  meId,
  opponentId,
  opponentIds,
  focusedOpponentId,
  activePlayerId,
  isMyTurn,
  isOnline,
  isHost,
  isEliminated,
  isAttackLockedInFirstRound,
  roomCode,
  winnerName,
  opponentLeft,
  connectionStatus,
  disconnectedPlayerNames,
  boardImpact,
  summonPopIds,
  powerDeltas,
  getAvatarLungeClass,
  selectedHandCardId,
  onSelectHandCardId,
  selectedAttackerId,
  pendingAttackId,
  attackCommittedId,
  isAttackDeclared,
  activeDeclaredAttackerId,
  pendingHelperInstanceId,
  pendingAbility,
  pendingSummonSlot,
  summonSlotCount,
  pendingSummonLegalSlots,
  isMulliganPending,
  mulliganSelection,
  pendingEndPhaseDiscards,
  isSubmittingEndPhaseDiscard,
  pendingBt12065Choice,
  pendingBt10063Choice,
  manualResolution,
  activeRuleMode,
  combatKeywordHelpers,
  isHoldPriority,
  soundMuted,
  showEventLog,
  emoteMenuOpen,
  customEmoteText,
  ownDeckZoneRef,
  handFanRef,
  canAttackOpponentLife,
  canTargetOpponentConstruct,
  onSetFocusedOpponentId,
  onInspectCard,
  onAvatarClick,
  onConstructClick,
  onTargetEnemyConstruct,
  onAttackLifeZone,
  onPlaceSummonInSlot,
  onCancelPendingSummonSlot,
  onCancelPendingAbility,
  onConfirmDeclareAttack,
  onCancelAttackerSelection,
  onPayCombatHelper,
  onInitiatePlayCard,
  onDispatchConfirmedHandAction,
  onStartActivateEngineAbility,
  onDrawAction,
  onNextPhase,
  onToggleMulliganCard,
  onConfirmMulligan,
  onClearEndPhaseDiscards,
  onConfirmEndPhaseDiscards,
  onReactionCard,
  onReactionPass,
  onUseReactionCombatKeyword,
  onResolveExitChoice,
  onResolveDestructionReplacementChoice,
  onResolveBt12065Choice,
  onCancelBt12065Choice,
  onSelectBt10063Cost,
  onResolveBt10063Choice,
  onCancelBt10063Choice,
  onRespondManualOverride,
  onOpenManualControls,
  onOpenManualResolverShortcut,
  onToggleHoldPriority,
  onToggleSoundMute,
  onToggleEventLog,
  onCloseEventLog,
  onOpenRulebook,
  onOpenKeywords,
  onOpenPause,
  onOpenLeaveOnline,
  onLeaveMatch,
  onOpenHellModal,
  onOpenVoidModal,
  onOpenMagicModal,
  onOpenConstructModal,
  onToggleEmoteMenu,
  onCustomEmoteTextChange,
  onSendFriendEmote,
  onNotify,
  onRestartMatch,
  onExitToMenu,
}) => {
  const me = gameState.players[meId];
  const activeOpponentId =
    focusedOpponentId && opponentIds.includes(focusedOpponentId)
      ? focusedOpponentId
      : opponentId;
  const opponent = gameState.players[activeOpponentId] ?? gameState.players[opponentId];

  // Collapsible hand drawer state (defaults collapsed on opponent turn)
  const [handExpanded, setHandExpanded] = useState<boolean>(() => isMyTurn || isMulliganPending);
  const [menuOpen, setMenuOpen] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  // Sync fullscreen indicator with browser state
  useEffect(() => {
    const syncFs = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      setIsFullscreen(Boolean(document.fullscreenElement || doc.webkitFullscreenElement));
    };
    syncFs();
    document.addEventListener('fullscreenchange', syncFs);
    document.addEventListener('webkitfullscreenchange', syncFs as EventListener);
    return () => {
      document.removeEventListener('fullscreenchange', syncFs);
      document.removeEventListener('webkitfullscreenchange', syncFs as EventListener);
    };
  }, []);

  const toggleFullscreen = async () => {
    try {
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null;
        webkitExitFullscreen?: () => Promise<void> | void;
      };
      const el = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void> | void;
      };
      if (document.fullscreenElement || doc.webkitFullscreenElement) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
      } else if (el.requestFullscreen) {
        await el.requestFullscreen();
      } else if (el.webkitRequestFullscreen) {
        await el.webkitRequestFullscreen();
      } else {
        onNotify('เบราว์เซอร์นี้ไม่รองรับโหมดเต็มจอ (Fullscreen)');
      }
    } catch {
      onNotify('ไม่สามารถสลับโหมดเต็มจอได้ในอุปกรณ์นี้');
    }
  };

  // Smart hand drawer lifecycle:
  // - Expand when Mulligan or End Phase Discard requires tapping hand cards
  // - Collapse when placing a summon slot or choosing an ability target on the board
  // - Collapse automatically when passing into opponent's turn so player Magic/Avatar rows stay clear
  useEffect(() => {
    if (isMulliganPending || gameState.pendingEndPhaseDiscardPlayerId === meId) {
      setHandExpanded(true);
    }
  }, [isMulliganPending, gameState.pendingEndPhaseDiscardPlayerId, meId]);

  useEffect(() => {
    if (pendingSummonSlot || pendingAbility) {
      setHandExpanded(false);
    }
  }, [pendingSummonSlot, pendingAbility]);

  useEffect(() => {
    if (!isMyTurn && !isMulliganPending) {
      setHandExpanded(false);
    }
  }, [isMyTurn, isMulliganPending]);

  // Derived Reaction Window legal actions (identical engine selectors as Playmat.tsx)
  const rw = gameState.reactionWindow;
  const isMyReactionPriority = Boolean(rw && rw.priorityPlayerId === meId && !rw.pendingReaction);

  const eligibleReactCards = useMemo(
    () => (isMyReactionPriority ? getEligibleReactionCards(gameState, meId) : []),
    [isMyReactionPriority, gameState, meId]
  );

  const reactiveHandAbilities = useMemo(
    () =>
      isMyReactionPriority && me
        ? me.hand.flatMap(handCard =>
            deriveLegalActivatedAbilities(gameState, meId, handCard, 'hand')
              .filter(ab => ab.canActivate)
              .map(ab => ({ card: handCard, ability: ab }))
          )
        : [],
    [isMyReactionPriority, gameState, me, meId]
  );

  const reactiveFieldAbilities = useMemo(
    () =>
      isMyReactionPriority && me
        ? me.avatarZone.flatMap(avatar => [
            ...deriveLegalActivatedAbilities(gameState, meId, avatar, 'avatarZone')
              .filter(ab => ab.canActivate)
              .map(ab => ({ card: avatar, ability: ab })),
            ...avatar.attachedInstances.flatMap(att =>
              deriveLegalActivatedAbilities(gameState, meId, att, 'attached')
                .filter(ab => ab.canActivate)
                .map(ab => ({ card: att, ability: ab }))
            ),
          ])
        : [],
    [isMyReactionPriority, gameState, me, meId]
  );

  const allReactiveAbilities = useMemo(
    () => [...reactiveHandAbilities, ...reactiveFieldAbilities],
    [reactiveHandAbilities, reactiveFieldAbilities]
  );

  const eligibleReactionIdSet = useMemo(
    () => new Set(eligibleReactCards.map(c => c.instanceId)),
    [eligibleReactCards]
  );
  const eligibleHandAbilityIdSet = useMemo(
    () => new Set(reactiveHandAbilities.map(r => r.card.instanceId)),
    [reactiveHandAbilities]
  );

  const hasUrgentHandAction =
    eligibleReactCards.length > 0 ||
    reactiveHandAbilities.length > 0 ||
    isMulliganPending ||
    gameState.pendingEndPhaseDiscardPlayerId === meId;

  const selectedHandCard =
    (selectedHandCardId && me?.hand.find(card => card.instanceId === selectedHandCardId)) || null;

  const meCritical = isPlayerInCriticalState(me);
  const opponentCritical = isPlayerInCriticalState(opponent);

  const currentPhaseIndex = PHASE_STEPS.findIndex(step => step.phase === gameState.currentPhase);
  const reactionPresentation = rw ? describeReactionTrigger(rw.trigger, gameState, meId) : null;

  const oppRevealedTopDeck =
    opponent &&
    opponent.topDeckFaceUp &&
    opponent.deck[0]?.isFaceUp &&
    opponent.deck[0].card.printId !== 'hidden-private-card'
      ? opponent.deck[0]
      : null;

  const myRevealedTopDeck =
    me &&
    me.topDeckFaceUp &&
    me.deck[0]?.isFaceUp &&
    me.deck[0].card.printId !== 'hidden-private-card'
      ? me.deck[0]
      : null;

  const landCard = gameState.landMagicZone;
  const readyLandAbility = landCard
    ? deriveLegalActivatedAbilities(gameState, meId, landCard, 'landMagicZone').find(a => a.canActivate)
    : undefined;
  const landOwnedByOpponent = Boolean(landCard && landCard.controllerId === activeOpponentId);

  // Battle prompt derived data
  const effectiveAttackerId = pendingAttackId ?? selectedAttackerId;
  const attackAvatar =
    effectiveAttackerId &&
    gameState.currentPhase === 'BATTLE' &&
    isMyTurn &&
    !rw &&
    !gameState.pendingEndPhaseDiscardPlayerId &&
    !winnerName
      ? me?.avatarZone.find(card => card.instanceId === effectiveAttackerId) ?? null
      : null;
  const isSelectedAttackerDeclared = Boolean(
    attackAvatar &&
      (pendingAttackId === attackAvatar.instanceId ||
        (attackCommittedId === attackAvatar.instanceId &&
          gameState.battleContext?.attackerInstanceId === attackAvatar.instanceId))
  );
  const legalAvatarAttackActions =
    attackAvatar && !isSelectedAttackerDeclared
      ? deriveLegalAvatarActions(gameState, meId, attackAvatar)
      : [];
  const legalLifeTargetIds =
    attackAvatar && isSelectedAttackerDeclared
      ? opponentIds.filter(
          oppId =>
            validateAttackTarget(gameState, attackAvatar.instanceId, {
              type: 'LIFE',
              playerId: oppId,
            }) === null
        )
      : [];
  const pendingHelper = pendingHelperInstanceId
    ? me?.avatarZone.find(card => card.instanceId === pendingHelperInstanceId && !card.isRested)
    : undefined;
  const helperKeyword: 'สามัคคี' | 'แทงหลัง' | null = pendingHelper
    ? avatarHasKeyword(pendingHelper, 'สามัคคี')
      ? 'สามัคคี'
      : 'แทงหลัง'
    : null;

  if (!me || !opponent) return null;

  return (
    <div
      data-testid="mobile-landscape-playmat"
      data-playmat-theme={theme.id}
      className={`relative flex h-[100dvh] w-screen overflow-hidden select-none ${theme.rootShellClass} ${
        boardImpact ? 'bot-board-shake' : ''
      }`}
      style={{
        paddingLeft: 'max(env(safe-area-inset-left, 0px), 4px)',
        paddingRight: 'max(env(safe-area-inset-right, 0px), 4px)',
        paddingTop: 'max(env(safe-area-inset-top, 0px), 3px)',
        paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 3px)',
      }}
    >
      {/* ==================== COLUMN 1: LEFT RAIL (LIFE STACKS + HAND TOGGLE) ==================== */}
      <aside
        aria-label="แถบ LIFE และปุ่มเปิด-ซ่อนมือ"
        className={`flex w-[11%] min-w-[78px] max-w-[110px] shrink-0 flex-col gap-1 pr-1 min-h-0 ${theme.railClass}`}
      >
        {/* Top: Opponent LIFE Stack */}
        <LandscapeLifeStack
          cards={opponent.lifeDeck}
          isCritical={opponentCritical}
          isOpponent
          canAttack={canAttackOpponentLife(activeOpponentId)}
          allowAttackBubble={isAttackDeclared}
          theme={theme}
          onZoneClick={() => onAttackLifeZone(activeOpponentId)}
          onInspect={onInspectCard}
        />

        {/* Bottom: Player LIFE Stack */}
        <LandscapeLifeStack
          cards={me.lifeDeck}
          isCritical={meCritical}
          isOpponent={false}
          theme={theme}
          onInspect={onInspectCard}
        />

        {/* Bottom-Left Corner: Hand Toggle Button */}
        <button
          type="button"
          data-testid="landscape-hand-toggle"
          aria-expanded={handExpanded}
          aria-label={handExpanded ? `ซ่อนมือ (มีการ์ด ${me.hand.length} ใบ)` : `กางมือ (มีการ์ด ${me.hand.length} ใบ)`}
          onClick={() => setHandExpanded(prev => !prev)}
          className={`flex h-8 shrink-0 cursor-pointer items-center justify-between gap-1 px-1.5 text-[10px] font-extrabold transition ${
            hasUrgentHandAction && !handExpanded
              ? theme.handOverlay.toggleAlertClass
              : handExpanded
                ? theme.handOverlay.toggleOpenClass
                : theme.handOverlay.toggleIdleClass
          }`}
        >
          <span className="flex items-center gap-0.5 truncate">
            {handExpanded ? (
              <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronUp className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span className="whitespace-nowrap">{handExpanded ? 'ซ่อนมือ' : 'กางมือ'}</span>
          </span>
          <span
            className={`rounded px-1 py-px font-mono text-[9px] font-black leading-none tabular-nums ${
              hasUrgentHandAction && !handExpanded
                ? 'bg-[#0E1116] text-amber-300'
                : theme.handOverlay.countBadgeClass
            }`}
          >
            {me.hand.length}
          </span>
        </button>
      </aside>

      {/* ==================== COLUMN 2: CENTER PLAYMAT BOARD (2-ROW-PER-SIDE) ==================== */}
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-1">
        {/* ---------- OPPONENT HALF (2 ROWS) ---------- */}
        <section
          aria-label={`สนามของ ${opponent.name}`}
          className={`flex min-h-0 flex-1 flex-col gap-1 p-1 ${theme.boardFrameClass}`}
        >
          {/* Opponent Back Row (~22%): LAND | MAGIC | DECK */}
          <div className="grid min-h-0 flex-[22] grid-cols-[17%_minmax(0,1fr)_13%] gap-1">
            {/* Opponent LAND */}
            <button
              type="button"
              onClick={() => landCard && onInspectCard(landCard)}
              aria-label={landCard ? `Land Magic: ${landCard.card.name}` : 'Land Zone ฝั่งคู่แข่ง'}
              className={`relative flex min-h-0 min-w-0 flex-col items-center justify-center overflow-hidden px-1 py-0.5 text-center transition ${theme.zones.land.opponentSurface} ${
                landCard ? 'cursor-pointer hover:brightness-115' : 'cursor-default opacity-80'
              }`}
            >
              <SketchLandMountainIcon className="absolute left-0.5 top-0.5 h-3 w-5 opacity-55" />
              {landCard && landOwnedByOpponent ? (
                <div className="relative z-10 flex w-full items-center justify-center gap-1 px-0.5">
                  <img
                    src={landCard.card.imageUrl}
                    alt=""
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-7 w-5 shrink-0 rounded border border-sky-300/60 object-cover"
                    onError={e => {
                      e.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                  <span className={`truncate text-[8px] font-bold ${theme.zones.land.cardNameClass}`}>
                    {landCard.nameOverride ?? landCard.card.name}
                  </span>
                </div>
              ) : (
                <span className={`relative z-10 text-[8px] font-bold tracking-wider ${theme.zones.land.opponentLabelClass}`}>
                  LAND
                </span>
              )}
            </button>

            {/* Opponent MAGIC (Wide Center) */}
            <div
              className={`relative flex min-h-0 min-w-0 items-center gap-1 overflow-hidden px-1.5 py-0.5 ${theme.zones.magic.opponentSurface}`}
            >
              <button
                type="button"
                onClick={() => onOpenMagicModal(activeOpponentId)}
                aria-label={`ดู Magic Zone ของ ${opponent.name} (${opponent.magicZone.length} ใบ)`}
                className="flex shrink-0 cursor-pointer flex-col items-start justify-center pr-1 text-left"
              >
                <span className={`text-[8px] font-extrabold tracking-wider ${theme.zones.magic.opponentLabelClass}`}>
                  MAGIC
                </span>
                <span className={`rounded px-1 py-px font-mono text-[8px] font-bold leading-none tabular-nums ${theme.zones.magic.opponentCountBadgeClass}`}>
                  {opponent.magicZone.length}
                </span>
              </button>
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar py-0.5">
                {opponent.magicZone.length === 0 ? (
                  <span className={`text-[8px] ${theme.zones.magic.emptyTextClass}`}>ว่าง</span>
                ) : (
                  opponent.magicZone.map(m => (
                    <button
                      key={m.instanceId}
                      type="button"
                      onClick={() => onInspectCard(m)}
                      className={`flex shrink-0 cursor-pointer items-center gap-1 rounded border pl-0.5 pr-1.5 py-0.5 text-left ${theme.zones.magic.cardChipClass}`}
                    >
                      <img
                        src={m.card.imageUrl}
                        alt=""
                        crossOrigin="anonymous"
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        className="h-7 w-5 shrink-0 rounded-[3px] object-cover"
                        onError={e => {
                          e.currentTarget.style.visibility = 'hidden';
                        }}
                      />
                      <span className={`max-w-[5.5rem] truncate text-[8px] font-bold ${theme.zones.magic.cardChipTextClass}`}>
                        {m.nameOverride ?? m.card.name}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>

            {/* Opponent DECK */}
            <div
              className={`relative flex min-h-0 min-w-0 flex-col items-center justify-center px-1 py-0.5 text-center ${theme.zones.deck.opponentSurface} ${
                oppRevealedTopDeck ? 'ring-1 ring-sky-500/80' : ''
              }`}
            >
              {oppRevealedTopDeck ? (
                <button
                  type="button"
                  onClick={() => onInspectCard(oppRevealedTopDeck)}
                  className="flex cursor-pointer items-center gap-1"
                  title={`ใบบนสุด Deck: ${oppRevealedTopDeck.card.name}`}
                >
                  <img
                    src={oppRevealedTopDeck.card.imageUrl}
                    alt={oppRevealedTopDeck.card.name}
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-7 w-5 rounded border border-sky-400 object-cover"
                  />
                  <span className={`font-mono text-[9px] font-black tabular-nums ${theme.zones.deck.opponentCountBadgeClass}`}>
                    {opponent.deck.length}
                  </span>
                </button>
              ) : (
                <div className="flex items-center gap-1">
                  <CardBack className="h-7 w-5 shrink-0 rounded-[3px]" />
                  <div className="flex flex-col leading-none">
                    <span className={`text-[7px] font-bold ${theme.zones.deck.opponentLabelClass}`}>DECK</span>
                    <span className={`font-mono text-[10px] font-black tabular-nums ${theme.zones.deck.opponentCountBadgeClass}`}>
                      {opponent.deck.length}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Opponent Front Row (~24%): CONSTRUCT | AVATAR | HELL */}
          <div className="grid min-h-0 flex-[24] grid-cols-[17%_minmax(0,1fr)_13%] gap-1">
            {/* Opponent CONSTRUCT (max 3) */}
            <div
              className={`relative flex min-h-0 min-w-0 items-center justify-center gap-1 overflow-hidden px-1 py-0.5 ${theme.zones.construct.opponentSurface}`}
            >
              <button
                type="button"
                onClick={() => onOpenConstructModal(activeOpponentId)}
                aria-label={`ดู Construct ของ ${opponent.name} (${opponent.constructZone.length}/3)`}
                className={`absolute right-0.5 top-0.5 z-10 cursor-pointer rounded px-1 font-mono text-[7px] font-bold ${theme.zones.construct.opponentCountBadgeClass}`}
              >
                {opponent.constructZone.length}/3
              </button>
              {opponent.constructZone.length === 0 ? (
                <span className={`text-[8px] font-bold tracking-wider ${theme.zones.construct.opponentLabelClass}`}>
                  CONSTRUCT
                </span>
              ) : (
                <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
                  {opponent.constructZone.map(cons => {
                    const isTarget = canTargetOpponentConstruct(activeOpponentId, cons.instanceId);
                    return (
                      <div
                        key={cons.instanceId}
                        className={summonPopIds[cons.instanceId] ? 'bot-card-summon-pop' : ''}
                      >
                        <LandscapeBoardCard
                          cardInstance={cons}
                          size="construct"
                          isOpponent
                          isAttackTarget={isTarget}
                          onClick={() =>
                            isTarget
                              ? onTargetEnemyConstruct(cons, activeOpponentId)
                              : onInspectCard(cons)
                          }
                          onInspect={() => onInspectCard(cons)}
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Opponent AVATAR (Wide Center, max 4) */}
            <div
              data-testid="opponent-avatar-zone"
              data-zone-owner={activeOpponentId}
              className={`relative flex min-h-0 min-w-0 items-center justify-center gap-2 overflow-x-auto overflow-y-visible no-scrollbar px-2 py-0.5 ${theme.zones.avatar.opponentSurface}`}
            >
              <span className={`pointer-events-none absolute right-1 top-0.5 rounded px-1 font-mono text-[7px] font-bold tabular-nums ${theme.zones.avatar.opponentCountBadgeClass}`}>
                {opponent.avatarZone.filter(c => c.card.type === 'Avatar').length}/4
              </span>
              {opponent.avatarZone.length === 0 ? (
                canAttackOpponentLife(activeOpponentId) ? (
                  <button
                    type="button"
                    onClick={() => onAttackLifeZone(activeOpponentId)}
                    className="flex cursor-pointer items-center gap-1 rounded-lg border border-red-300/75 bg-red-600/95 px-3 py-1 text-[10px] font-black text-white shadow-[0_0_14px_rgba(239,68,68,0.5)] animate-pulse"
                  >
                    <Shield className="h-3 w-3" />
                    <span>โจมตี LIFE โดยตรง!</span>
                  </button>
                ) : (
                  <span className={`text-[9px] font-bold tracking-widest ${theme.zones.avatar.opponentLabelClass}`}>
                    AVATAR
                  </span>
                )
              ) : (
                opponent.avatarZone.map(avatar => {
                  const isAvatarAttackTarget =
                    isAttackDeclared &&
                    (!activeDeclaredAttackerId ||
                      validateAttackTarget(gameState, activeDeclaredAttackerId, {
                        type: 'AVATAR',
                        playerId: activeOpponentId,
                        instanceId: avatar.instanceId,
                      }) === null);
                  const lungeClass = getAvatarLungeClass(avatar.instanceId, 'down');
                  const popClass = summonPopIds[avatar.instanceId] ? 'bot-card-summon-pop' : '';
                  const deltas = powerDeltas[avatar.instanceId];
                  return (
                    <div
                      key={avatar.instanceId}
                      data-testid="avatar-lunge-wrapper"
                      data-lunge-active={lungeClass ? 'true' : 'false'}
                      className={`relative inline-flex shrink-0 items-center justify-center ${lungeClass}`}
                    >
                      <div className={`relative ${popClass}`}>
                        <LandscapeBoardCard
                          cardInstance={avatar}
                          isOpponent
                          isRested={avatar.isRested}
                          isAttackTarget={isAvatarAttackTarget || Boolean(pendingAbility)}
                          turnNumber={gameState.turnNumber}
                          onClick={() => onAvatarClick(avatar, false, activeOpponentId)}
                          onInspect={() => onInspectCard(avatar)}
                          onInspectAttachment={onInspectCard}
                        />
                        {deltas && deltas.length > 0 && (
                          <span className="pointer-events-none absolute -top-2 left-1/2 z-30 -translate-x-1/2 rounded bg-slate-950/90 px-1 text-[8px] font-black text-amber-300">
                            {deltas[deltas.length - 1].delta > 0
                              ? `+${deltas[deltas.length - 1].delta}`
                              : deltas[deltas.length - 1].delta}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Opponent HELL */}
            <button
              type="button"
              onClick={() => onOpenHellModal(activeOpponentId)}
              aria-label={`ดูนรกของ ${opponent.name} (${opponent.hell.length} ใบ)`}
              className={`relative flex min-h-0 min-w-0 cursor-pointer items-center justify-center gap-1 px-1 py-0.5 text-center transition hover:brightness-110 ${theme.zones.hell.opponentSurface}`}
            >
              {(() => {
                const topOppHell = pileTopCard(opponent.hell);
                return topOppHell ? (
                  <img
                    src={topOppHell.card.imageUrl}
                    alt=""
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-7 w-5 shrink-0 rounded-[3px] border border-orange-400/55 object-cover"
                    onError={e => {
                      e.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                ) : (
                  <Skull className={`h-3.5 w-3.5 shrink-0 ${theme.zones.hell.iconClass}`} aria-hidden="true" />
                );
              })()}
              <div className="flex flex-col leading-none">
                <span className={`text-[7px] font-bold ${theme.zones.hell.opponentLabelClass}`}>HELL</span>
                <span className={`font-mono text-[10px] font-black tabular-nums ${theme.zones.hell.opponentCountBadgeClass}`}>
                  {opponent.hell.length}
                </span>
              </div>
            </button>
          </div>
        </section>

        {/* ---------- ULTRA-SLIM CENTER PHASE & PROMPT STRIP (~28px) ---------- */}
        <section
          aria-label="แถบเฟสและสถานะปัจจุบัน"
          className={`relative z-20 flex h-[28px] shrink-0 items-center justify-between gap-1.5 rounded-lg px-2 ${theme.centerStripClass}`}
        >
          {/* Left: Turn + Phase Pills */}
          <div className="flex shrink-0 items-center gap-1">
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-black leading-none tabular-nums ${
                isMyTurn ? theme.turnBadgeMyClass : theme.turnBadgeOppClass
              }`}
            >
              T{gameState.turnNumber}
            </span>
            <ol className="flex items-center gap-0.5" aria-label="DRAW, MAIN, BATTLE, END">
              {PHASE_STEPS.map((step, index) => {
                const isCurrent = index === currentPhaseIndex;
                const isCompleted = index < currentPhaseIndex;
                return (
                  <li
                    key={step.phase}
                    aria-current={isCurrent ? 'step' : undefined}
                    className={`rounded border px-1.5 py-0.5 text-[8px] font-extrabold leading-none tracking-wide ${
                      isCurrent
                        ? theme.phasePill.active
                        : isCompleted
                          ? theme.phasePill.completed
                          : theme.phasePill.upcoming
                    }`}
                  >
                    {step.label}
                  </li>
                );
              })}
            </ol>

            {/* 3–4 Player Ad-Mua opponent seat selector */}
            {opponentIds.length > 1 && (
              <div className="ml-1 flex items-center gap-0.5">
                {opponentIds.map(oid => {
                  const p = gameState.players[oid];
                  if (!p) return null;
                  const active = oid === activeOpponentId;
                  return (
                    <button
                      key={oid}
                      type="button"
                      onClick={() => onSetFocusedOpponentId(oid)}
                      className={`max-w-[4.5rem] truncate rounded border px-1 py-0.5 text-[8px] font-bold leading-none ${
                        active
                          ? theme.isLight
                            ? 'border-slate-950 bg-amber-300 text-slate-950'
                            : 'border-amber-400 bg-amber-500/25 text-amber-200'
                          : theme.isLight
                            ? 'border-slate-400 bg-slate-100 text-slate-700 hover:text-slate-950'
                            : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {p.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Center/Right: Concise Contextual Prompt / Inline Battle & Reaction Status */}
          <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 overflow-hidden">
            {rw && reactionPresentation ? (
              <div
                data-testid="reaction-window-banner"
                className="flex min-w-0 items-center gap-1.5 truncate text-[10px]"
              >
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[8px] font-black leading-none ${
                    isMyReactionPriority
                      ? theme.isLight
                        ? 'border border-slate-950 bg-amber-300 text-slate-950'
                        : 'bg-amber-400 text-[#0E1116]'
                      : theme.isLight
                        ? 'border border-sky-700 bg-sky-100 text-sky-950'
                        : 'bg-sky-500/25 text-sky-200 border border-sky-400/50'
                  }`}
                >
                  {isMyReactionPriority
                    ? 'สิทธิ์ตอบโต้!'
                    : `รอ ${gameState.players[rw.priorityPlayerId]?.name ?? 'คู่แข่ง'}`}
                </span>
                <span className={`truncate font-semibold ${theme.isLight ? 'text-slate-950' : 'text-amber-100'}`}>
                  {reactionPresentation.headline}
                </span>
                {(rw.chain?.length ?? 0) > 0 && (
                  <span
                    className={`shrink-0 rounded border px-1 py-px font-mono text-[8px] font-bold ${
                      theme.isLight
                        ? 'border-amber-700 bg-amber-100 text-amber-950'
                        : 'border-amber-400/50 bg-amber-950/70 text-amber-200'
                    }`}
                  >
                    Chain {rw.chain.length}
                  </span>
                )}
              </div>
            ) : pendingSummonSlot ? (
              <div className="flex min-w-0 items-center gap-1.5 text-[10px]">
                <span className={`truncate font-bold ${theme.promptAccentClass}`}>
                  เลือกช่อง Avatar (1–{summonSlotCount}) สำหรับ {pendingSummonSlot.handCard.card.name}
                </span>
                <button
                  type="button"
                  onClick={onCancelPendingSummonSlot}
                  className={`shrink-0 rounded border px-1.5 py-0.5 text-[9px] font-bold ${theme.promptCancelBtnClass}`}
                >
                  ยกเลิก
                </button>
              </div>
            ) : pendingAbility ? (
              <div className="flex min-w-0 items-center gap-1.5 text-[10px]">
                <Sparkles className={`h-3 w-3 shrink-0 animate-pulse ${theme.promptAccentClass}`} aria-hidden="true" />
                <span className={`truncate font-bold ${theme.promptAccentClass}`}>{pendingAbility.prompt}</span>
                {(!pendingAbility.reaction || !isHost) && (
                  <button
                    type="button"
                    onClick={onCancelPendingAbility}
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[9px] font-bold ${theme.promptCancelBtnClass}`}
                  >
                    ยกเลิก
                  </button>
                )}
              </div>
            ) : attackAvatar ? (
              <div className="flex min-w-0 items-center gap-1 text-[9px]">
                <Swords className={`h-3 w-3 shrink-0 ${theme.isLight ? 'text-red-700' : 'text-red-400'}`} aria-hidden="true" />
                <span className={`truncate font-bold ${theme.promptDangerClass}`}>
                  {attackAvatar.card.name}
                </span>
                {isSelectedAttackerDeclared ? (
                  <>
                    {legalLifeTargetIds.map(oppId => (
                      <button
                        key={oppId}
                        type="button"
                        onClick={() => onAttackLifeZone(oppId)}
                        className="shrink-0 rounded bg-red-600 px-2 py-0.5 text-[9px] font-black text-white shadow hover:bg-red-500"
                      >
                        ตี LIFE!
                      </button>
                    ))}
                    {pendingHelper && helperKeyword && (
                      <button
                        type="button"
                        onClick={() => onPayCombatHelper(pendingHelper, helperKeyword)}
                        className="shrink-0 rounded bg-orange-500 px-1.5 py-0.5 text-[9px] font-black text-slate-950"
                      >
                        ใช้ {helperKeyword}
                      </button>
                    )}
                    <span className={`hidden truncate sm:inline ${theme.promptDangerClass}`}>
                      แตะเป้าฝั่งตรงข้าม
                    </span>
                  </>
                ) : (
                  <>
                    {legalAvatarAttackActions.map(action => (
                      <button
                        key={action.kind}
                        type="button"
                        onClick={() => onConfirmDeclareAttack(attackAvatar)}
                        className="shrink-0 rounded bg-red-600 px-2 py-0.5 text-[9px] font-black text-white shadow hover:bg-red-500"
                      >
                        {action.label}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={onCancelAttackerSelection}
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-[9px] font-bold ${theme.promptCancelBtnClass}`}
                    >
                      ยกเลิก
                    </button>
                  </>
                )}
              </div>
            ) : isMulliganPending ? (
              <span className={`truncate text-[10px] font-bold ${theme.promptAccentClass}`}>
                Mulligan · แตะการ์ดในมือที่ต้องการเปลี่ยน ({mulliganSelection.length} ใบ)
              </span>
            ) : gameState.pendingEndPhaseDiscardPlayerId === meId && pendingEndPhaseDiscards !== null ? (
              <div className="flex min-w-0 items-center gap-1.5 text-[10px]">
                <span className={`truncate font-bold ${theme.promptAccentClass}`}>
                  ทิ้งการ์ด {pendingEndPhaseDiscards.length}/{Math.max(0, me.hand.length - 7)} ใบ
                </span>
                <button
                  type="button"
                  disabled={isSubmittingEndPhaseDiscard}
                  onClick={onClearEndPhaseDiscards}
                  className={`shrink-0 rounded border px-1.5 py-0.5 text-[9px] font-bold ${theme.promptCancelBtnClass}`}
                >
                  ล้าง
                </button>
              </div>
            ) : gameState.pendingDeckChoice && gameState.pendingDeckChoice.authorizedViewerId !== meId ? (
              <span className={`truncate text-[10px] font-semibold ${theme.promptWaitClass}`}>
                รอ {gameState.players[gameState.pendingDeckChoice.authorizedViewerId]?.name ?? 'คู่แข่ง'} เลือกจาก Deck…
              </span>
            ) : gameState.pendingHellChoice && gameState.pendingHellChoice.authorizedViewerId !== meId ? (
              <span className={`truncate text-[10px] font-semibold ${theme.promptDangerClass}`}>
                รอ {gameState.players[gameState.pendingHellChoice.authorizedViewerId]?.name ?? 'คู่แข่ง'} เลือกจากนรก…
              </span>
            ) : gameState.pendingModalChoice && gameState.pendingModalChoice.authorizedViewerId !== meId ? (
              <span className={`truncate text-[10px] font-semibold ${theme.promptWaitClass}`}>
                รอ {gameState.players[gameState.pendingModalChoice.authorizedViewerId]?.name ?? 'คู่แข่ง'} ตัดสินใจ…
              </span>
            ) : isAttackLockedInFirstRound ? (
              <span className={`truncate text-[9px] font-semibold ${theme.isLight ? 'text-purple-900' : 'text-purple-200'}`}>
                รอบที่ 1 ห้ามโจมตี (โหมดอัดมั่ว)
              </span>
            ) : (
              <span className={`truncate text-[10px] font-medium ${theme.promptNeutralClass}`}>
                {isEliminated
                  ? 'คุณถูกกำจัดแล้ว — กำลังรับชม'
                  : !isMyTurn
                    ? `เทิร์นของ ${gameState.players[activePlayerId]?.name ?? 'คู่แข่ง'}…`
                    : gameState.currentPhase === 'BATTLE'
                      ? 'Battle · แตะ Avatar ที่ตื่นอยู่เพื่อโจมตี'
                      : gameState.currentPhase === 'DRAW'
                        ? 'Draw · แตะ DECK หรือกดปุ่มจั่วการ์ด'
                        : 'Main · กางมือเพื่อลงการ์ด หรือแตะการ์ดบนสนาม'}
              </span>
            )}
          </div>
        </section>

        {/* ---------- PLAYER HALF (2 ROWS) ---------- */}
        <section
          aria-label="สนามของคุณ"
          className={`flex min-h-0 flex-1 flex-col gap-1 p-1 ${theme.boardFrameClass}`}
        >
          {/* Player Front Row (~24%): CONSTRUCT | AVATAR | HELL */}
          <div className="grid min-h-0 flex-[24] grid-cols-[17%_minmax(0,1fr)_13%] gap-1">
            {/* Player CONSTRUCT (max 3) */}
            <div
              className={`relative flex min-h-0 min-w-0 items-center justify-center gap-1 overflow-hidden px-1 py-0.5 ${theme.zones.construct.playerSurface}`}
            >
              <SketchBorderOverlay variant="construct" />
              <button
                type="button"
                onClick={() => onOpenConstructModal(meId)}
                aria-label={`ดู Construct ของคุณ (${me.constructZone.length}/3)`}
                className={`absolute right-0.5 top-0.5 z-20 cursor-pointer rounded px-1 font-mono text-[7px] font-bold leading-none ${theme.zones.construct.countBadgeClass}`}
              >
                {me.constructZone.length}/3
              </button>
              {me.constructZone.length === 0 ? (
                <span className={`relative z-10 text-[8px] font-extrabold tracking-wider ${theme.zones.construct.labelClass}`}>
                  CONSTRUCT
                </span>
              ) : (
                <div className="relative z-10 flex items-center gap-1 overflow-x-auto no-scrollbar">
                  {me.constructZone.map(cons => {
                    const readyAbility =
                      isMyTurn && !rw
                        ? deriveLegalActivatedAbilities(gameState, meId, cons, 'constructZone').find(
                            a => a.canActivate
                          )
                        : undefined;
                    return (
                      <div
                        key={cons.instanceId}
                        className={`relative shrink-0 ${summonPopIds[cons.instanceId] ? 'bot-card-summon-pop' : ''}`}
                      >
                        <LandscapeBoardCard
                          cardInstance={cons}
                          size="construct"
                          isReadyGlow={Boolean(readyAbility)}
                          onClick={() => onConstructClick(cons)}
                          onInspect={() => onInspectCard(cons)}
                        />
                        {readyAbility && (
                          <button
                            type="button"
                            onPointerDown={e => e.stopPropagation()}
                            onClick={e => {
                              e.stopPropagation();
                              onStartActivateEngineAbility(cons, readyAbility);
                            }}
                            className="absolute -top-1 right-0 z-30 rounded bg-amber-400 px-1 py-px text-[7px] font-black text-slate-950 shadow"
                          >
                            สั่งใช้
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Player AVATAR (Wide Center, max 4 slots / 6 with Tokens) */}
            <div
              data-testid="viewer-avatar-zone"
              data-zone-owner={meId}
              className={`relative flex min-h-0 min-w-0 items-center justify-center gap-2 overflow-x-auto overflow-y-visible no-scrollbar px-2 py-0.5 ${theme.zones.avatar.playerSurface}`}
            >
              <SketchBorderOverlay variant="avatar" />
              <span className={`pointer-events-none absolute right-1 top-0.5 z-10 rounded px-1 font-mono text-[7px] font-bold tabular-nums ${theme.zones.avatar.countBadgeClass}`}>
                {me.avatarZone.filter(c => c.card.type === 'Avatar').length}/4
              </span>
              <div
                className="relative z-10 flex items-center justify-center gap-2"
                aria-label="ช่อง Avatar Zone"
              >
                {Array.from({ length: summonSlotCount }, (_, idx) => idx + 1).map(slot => {
                  const occupant = slot <= me.avatarZone.length ? me.avatarZone[slot - 1] : null;
                  const legal = pendingSummonSlot ? pendingSummonLegalSlots.includes(slot) : false;

                  if (occupant) {
                    const readyAbilities =
                      !pendingSummonSlot && !pendingAbility
                        ? deriveLegalActivatedAbilities(gameState, meId, occupant, 'avatarZone').filter(
                            a => a.canActivate
                          )
                        : [];
                    const lungeClass = getAvatarLungeClass(occupant.instanceId, 'up');
                    const popClass = summonPopIds[occupant.instanceId] ? 'bot-card-summon-pop' : '';
                    const isAttacker = selectedAttackerId === occupant.instanceId;
                    const isDeclaredAttacker =
                      pendingAttackId === occupant.instanceId ||
                      (attackCommittedId === occupant.instanceId &&
                        gameState.battleContext?.attackerInstanceId === occupant.instanceId);
                    const canShowAttackBadge =
                      isDeclaredAttacker ||
                      (isAttacker &&
                        deriveLegalAvatarActions(gameState, meId, occupant).some(
                          action => action.kind === 'DECLARE_ATTACK'
                        ));
                    const canUnity =
                      Boolean(selectedAttackerId) &&
                      selectedAttackerId !== occupant.instanceId &&
                      !occupant.isRested &&
                      avatarHasKeyword(occupant, 'สามัคคี', gameState.turnNumber) &&
                      !isUnityBlockedByConstruct(gameState, meId);
                    const deltas = powerDeltas[occupant.instanceId];

                    return (
                      <div
                        key={occupant.instanceId}
                        data-testid="avatar-lunge-wrapper"
                        data-lunge-active={lungeClass ? 'true' : 'false'}
                        className={`relative inline-flex shrink-0 items-center justify-center ${lungeClass}`}
                      >
                        <div className={`relative ${popClass}`}>
                          <LandscapeBoardCard
                            cardInstance={occupant}
                            slotNumber={slot}
                            isRested={occupant.isRested}
                            isSelected={canShowAttackBadge}
                            isReadyGlow={Boolean(pendingSummonSlot && legal) || readyAbilities.length > 0}
                            turnNumber={gameState.turnNumber}
                            onClick={
                              pendingSummonSlot && legal
                                ? () => onPlaceSummonInSlot(slot)
                                : () => onAvatarClick(occupant, true)
                            }
                            onInspect={() => onInspectCard(occupant)}
                            onInspectAttachment={onInspectCard}
                          />
                          {readyAbilities.length > 0 && (
                            <button
                              type="button"
                              onPointerDown={e => e.stopPropagation()}
                              onClick={e => {
                                e.stopPropagation();
                                if (readyAbilities.length === 1) {
                                  onStartActivateEngineAbility(occupant, readyAbilities[0]);
                                } else {
                                  onInspectCard(occupant);
                                }
                              }}
                              className="absolute -top-1.5 right-0 z-30 inline-flex items-center gap-0.5 rounded bg-amber-400 px-1 py-px text-[7px] font-black text-slate-950 shadow ring-1 ring-amber-200/70"
                            >
                              <Zap className="h-2 w-2" aria-hidden="true" />
                              สั่งใช้
                            </button>
                          )}
                          {canShowAttackBadge && (
                            <span className="pointer-events-none absolute -top-1.5 left-1/2 z-30 -translate-x-1/2 rounded bg-amber-400 px-1 py-px text-[7px] font-black text-slate-950 shadow">
                              โจมตี!
                            </span>
                          )}
                          {canUnity && (
                            <span className="pointer-events-none absolute -top-1.5 left-1/2 z-30 -translate-x-1/2 rounded bg-red-600 px-1 py-px text-[7px] font-bold text-white shadow">
                              สามัคคี
                            </span>
                          )}
                          {deltas && deltas.length > 0 && (
                            <span className="pointer-events-none absolute -bottom-1.5 left-1/2 z-30 -translate-x-1/2 rounded bg-slate-950/90 px-1 text-[8px] font-black text-emerald-300">
                              {deltas[deltas.length - 1].delta > 0
                                ? `+${deltas[deltas.length - 1].delta}`
                                : deltas[deltas.length - 1].delta}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  }

                  return (
                    <button
                      key={`slot-${slot}`}
                      type="button"
                      disabled={!pendingSummonSlot || !legal}
                      aria-label={`ช่องที่ ${slot}${pendingSummonSlot && legal ? ' — แตะเพื่อวาง' : ''}`}
                      onClick={() => pendingSummonSlot && legal && onPlaceSummonInSlot(slot)}
                      className={`${theme.zones.avatar.emptySlotClass} flex h-[clamp(2.85rem,17.5dvh,4.55rem)] aspect-[59/82] shrink-0 flex-col items-center justify-center text-center transition ${
                        pendingSummonSlot && legal
                          ? 'animate-pulse cursor-pointer !border-amber-300 bg-amber-950/55 shadow-[0_0_12px_rgba(251,191,36,0.5)]'
                          : ''
                      } ${pendingSummonSlot && !legal ? 'opacity-35' : ''}`}
                    >
                      <span className={`font-sketch text-[8px] font-bold ${theme.zones.avatar.emptySlotTextClass}`}>
                        {slot}
                      </span>
                      {pendingSummonSlot && legal && (
                        <span className={`text-[7px] font-black ${theme.isLight ? 'text-emerald-800' : 'text-emerald-300'}`}>วาง</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Player HELL */}
            <button
              type="button"
              onClick={() => onOpenHellModal(meId)}
              aria-label={`ดูนรกของคุณ (${me.hell.length} ใบ)`}
              className={`relative flex min-h-0 min-w-0 cursor-pointer items-center justify-center gap-1 overflow-hidden px-1 py-0.5 text-center transition hover:brightness-110 ${theme.zones.hell.playerSurface}`}
            >
              {!theme.isLight && <SketchHellFlames active={me.hell.length > 0} />}
              {(() => {
                const topHell = pileTopCard(me.hell);
                return topHell ? (
                  <img
                    src={topHell.card.imageUrl}
                    alt=""
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="relative z-10 h-7 w-5 shrink-0 rounded-[3px] border border-orange-300/70 object-cover"
                    onError={e => {
                      e.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                ) : (
                  <Skull className={`relative z-10 h-3.5 w-3.5 shrink-0 ${theme.zones.hell.iconClass}`} aria-hidden="true" />
                );
              })()}
              <div className="relative z-10 flex flex-col leading-none">
                <span className={`text-[8px] font-extrabold ${theme.zones.hell.labelClass}`}>HELL</span>
                <span className={`font-mono text-[10px] font-black tabular-nums ${theme.zones.hell.subTextClass}`}>
                  {me.hell.length}
                </span>
              </div>
            </button>
          </div>

          {/* Player Back Row (~22%): LAND | MAGIC | DECK */}
          <div className="grid min-h-0 flex-[22] grid-cols-[17%_minmax(0,1fr)_13%] gap-1">
            {/* Player LAND */}
            <div
              onClick={() => landCard && onInspectCard(landCard)}
              role={landCard ? 'button' : undefined}
              className={`relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden px-1 py-0.5 text-center transition ${theme.zones.land.playerSurface} ${
                readyLandAbility ? 'ring-2 ring-amber-400' : ''
              } ${landCard ? 'cursor-pointer hover:brightness-110' : ''}`}
            >
              <SketchBorderOverlay variant="land" />
              <SketchLandMountainIcon className="absolute left-0.5 top-0.5 z-[1] h-3 w-5 opacity-80" />
              {landCard ? (
                <div className="relative z-10 flex w-full items-center justify-center gap-1">
                  <img
                    src={landCard.card.imageUrl}
                    alt={landCard.card.name}
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-7 w-5 shrink-0 rounded border border-sky-200/70 object-cover"
                    onError={e => {
                      e.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                  <div className="flex min-w-0 flex-col items-start leading-tight">
                    <span className={`max-w-full truncate text-[8px] font-bold ${theme.zones.land.cardNameClass}`}>
                      {landCard.nameOverride ?? landCard.card.name}
                    </span>
                    {readyLandAbility && (
                      <button
                        type="button"
                        onClick={e => {
                          e.stopPropagation();
                          onStartActivateEngineAbility(landCard, readyLandAbility);
                        }}
                        className="mt-0.5 rounded bg-amber-400 px-1 py-px text-[7px] font-black text-slate-950"
                      >
                        สั่งใช้
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <span className={`relative z-10 text-[8px] font-extrabold tracking-wider ${theme.zones.land.labelClass}`}>
                  LAND
                </span>
              )}
            </div>

            {/* Player MAGIC (Wide Center) */}
            <div
              className={`relative flex min-h-0 min-w-0 items-center gap-1 overflow-hidden px-1.5 py-0.5 ${theme.zones.magic.playerSurface} ${
                me.magicZone.length > 0 ? 'ring-1 ring-sky-400/65' : ''
              }`}
            >
              {!theme.isLight && <SketchBorderOverlay variant="magic" />}
              {!theme.isLight && <SketchMagicFlourishes className="opacity-55" />}
              <button
                type="button"
                onClick={() => onOpenMagicModal(meId)}
                aria-label={`ดู Magic Zone ของคุณ (${me.magicZone.length} ใบ)`}
                className="relative z-10 flex shrink-0 cursor-pointer flex-col items-start justify-center pl-4 pr-1 text-left"
              >
                <span className={`text-[8px] font-extrabold tracking-wider ${theme.zones.magic.labelClass}`}>
                  MAGIC
                </span>
                <span className={`rounded px-1 py-px font-mono text-[8px] font-bold leading-none tabular-nums ${theme.zones.magic.countBadgeClass}`}>
                  {me.magicZone.length}
                </span>
              </button>
              <div className="relative z-10 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar py-0.5">
                {me.magicZone.length === 0 ? (
                  <span className={`text-[8px] ${theme.zones.magic.emptyTextClass}`}>ยังไม่มี Magic บนสนาม</span>
                ) : (
                  me.magicZone.map(m => {
                    const readyMagic = deriveLegalActivatedAbilities(
                      gameState,
                      meId,
                      m,
                      'magicZone'
                    ).find(a => a.canActivate);
                    return (
                      <button
                        key={m.instanceId}
                        type="button"
                        onClick={() =>
                          readyMagic
                            ? onStartActivateEngineAbility(m, readyMagic)
                            : onInspectCard(m)
                        }
                        className={`flex shrink-0 cursor-pointer items-center gap-1 rounded border pl-0.5 pr-1.5 py-0.5 text-left transition ${
                          readyMagic
                            ? theme.isLight
                              ? 'border-amber-700 bg-amber-100 ring-1 ring-amber-500'
                              : 'border-amber-300 bg-amber-950/85 ring-1 ring-amber-300/75'
                            : theme.zones.magic.cardChipClass
                        }`}
                      >
                        <img
                          src={m.card.imageUrl}
                          alt=""
                          crossOrigin="anonymous"
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          className="h-7 w-5 shrink-0 rounded-[3px] object-cover"
                          onError={e => {
                            e.currentTarget.style.visibility = 'hidden';
                          }}
                        />
                        <span className="flex flex-col leading-tight">
                          <span className={`max-w-[5.5rem] truncate text-[8px] font-bold ${theme.zones.magic.cardChipTextClass}`}>
                            {m.nameOverride ?? m.card.name}
                          </span>
                          {readyMagic && (
                            <span className={`text-[7px] font-black ${theme.isLight ? 'text-amber-900' : 'text-amber-300'}`}>สั่งใช้ได้</span>
                          )}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Player DECK */}
            <div
              className={`relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden px-1 py-0.5 ${theme.zones.deck.playerSurface}`}
            >
              {!theme.isLight && <SketchBorderOverlay variant="deck" />}
              {!theme.isLight && <SketchDeckArrows />}
              <button
                type="button"
                ref={ownDeckZoneRef}
                onClick={onDrawAction}
                aria-label={`จั่วการ์ดจากเด็ค (เหลือ ${me.deck.length} ใบ)`}
                className="relative z-10 flex h-full w-full cursor-pointer items-center justify-center gap-1 active:scale-95"
              >
                {myRevealedTopDeck ? (
                  <img
                    src={myRevealedTopDeck.card.imageUrl}
                    alt={myRevealedTopDeck.card.name}
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-7 w-5 shrink-0 rounded-[3px] border border-sky-400 object-cover"
                    onClick={e => {
                      e.stopPropagation();
                      onInspectCard(myRevealedTopDeck);
                    }}
                  />
                ) : (
                  <CardBack className="h-7 w-5 shrink-0 rounded-[3px]" />
                )}
                <div className="flex flex-col leading-none">
                  <span className={`text-[7px] font-extrabold ${theme.zones.deck.labelClass}`}>
                    DECK
                  </span>
                  <span className={`font-mono text-[10px] font-black tabular-nums ${theme.zones.deck.subTextClass}`}>
                    {me.deck.length}
                  </span>
                </div>
              </button>
            </div>
          </div>
        </section>
      </main>

      {/* ==================== COLUMN 3: RIGHT RAIL (ICONS | DARK DIMENSION | THUMB ACTIONS) ==================== */}
      <aside
        aria-label="แถบเครื่องมือ มิติมืด และปุ่มสั่งการ"
        className={`flex w-[13.5%] min-w-[98px] max-w-[132px] shrink-0 flex-col justify-between gap-1 pl-1 min-h-0 ${theme.railClass}`}
      >
        {/* Top: Compact Icon Cluster + Opponent Badge */}
        <div className="flex shrink-0 flex-col gap-1">
          <div className="grid grid-cols-4 gap-0.5">
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? 'ออกจากโหมดเต็มจอ' : 'ขยายเต็มจอ'}
              title={isFullscreen ? 'ออกจากโหมดเต็มจอ' : 'ขยายเต็มจอ'}
              className={`flex h-7 cursor-pointer items-center justify-center ${theme.buttons.iconUtilityClass}`}
            >
              {isFullscreen ? (
                <Minimize2 className="h-3 w-3 text-amber-300" aria-hidden="true" />
              ) : (
                <Maximize2 className="h-3 w-3" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={onToggleHoldPriority}
              aria-pressed={isHoldPriority}
              aria-label={isHoldPriority ? 'โหมดบลัฟเปิดอยู่' : 'Smart Auto-Pass เปิดอยู่'}
              title={isHoldPriority ? 'โหมดบลัฟ (Hold Priority)' : 'Smart Auto-Pass'}
              className={`flex h-7 cursor-pointer items-center justify-center ${
                isHoldPriority ? theme.buttons.iconActiveClass : theme.buttons.iconUtilityClass
              }`}
            >
              {isHoldPriority ? (
                <Hand className="h-3 w-3 text-amber-300" aria-hidden="true" />
              ) : (
                <FastForward className="h-3 w-3 text-emerald-400" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={onToggleSoundMute}
              aria-label={soundMuted ? 'เปิดเสียง' : 'ปิดเสียง'}
              title={soundMuted ? 'เปิดเสียง' : 'ปิดเสียง'}
              className={`flex h-7 cursor-pointer items-center justify-center ${theme.buttons.iconUtilityClass}`}
            >
              {soundMuted ? (
                <VolumeX className="h-3 w-3 text-slate-400" aria-hidden="true" />
              ) : (
                <Volume2 className="h-3 w-3 text-amber-400" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setMenuOpen(o => !o)}
              aria-expanded={menuOpen}
              aria-label="เปิดเมนูและบันทึกเหตุการณ์"
              title="เมนู / Logs / กติกา"
              className={`flex h-7 cursor-pointer items-center justify-center ${
                menuOpen || showEventLog
                  ? theme.buttons.iconActiveClass
                  : theme.buttons.iconUtilityClass
              }`}
            >
              <Menu className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>

          {/* Opponent Compact Status Badge */}
          <div className={`flex items-center justify-between gap-1 rounded-lg border px-1.5 py-1 ${theme.opponentStatusBadgeClass}`}>
            <div className="flex min-w-0 items-center gap-1">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  activePlayerId === activeOpponentId ? 'bg-amber-400 animate-pulse' : 'bg-rose-500/70'
                }`}
                aria-hidden="true"
              />
              <span className={`truncate text-[9px] font-bold ${theme.opponentStatusNameClass}`}>{opponent.name}</span>
            </div>
            <span
              title={`การ์ดบนมือคู่แข่ง ${opponent.hand.length} ใบ`}
              className={`shrink-0 rounded border px-1 py-px font-mono text-[8px] font-black tabular-nums ${theme.opponentStatusHandClass}`}
            >
              มือ {opponent.hand.length}
            </span>
          </div>
        </div>

        {/* Middle: DARK DIMENSION Stacks (Opponent Top / Player Bottom) */}
        <div className="flex min-h-0 flex-1 flex-col justify-center gap-1">
          {/* Opponent Dark Dimension */}
          <button
            type="button"
            onClick={() => onOpenVoidModal(activeOpponentId)}
            aria-label={`ดูมิติมืดของ ${opponent.name} (${opponent.darkDimension.length} ใบ)`}
            className={`relative flex min-h-0 flex-1 cursor-pointer flex-col items-center justify-center overflow-hidden px-1 py-1 text-center transition hover:brightness-110 ${theme.zones.darkDimension.opponentSurface}`}
          >
            <div className="relative z-10 flex items-center gap-1">
              {(() => {
                const topOppVoid = pileTopCard(opponent.darkDimension);
                return topOppVoid ? (
                  <img
                    src={topOppVoid.card.imageUrl}
                    alt=""
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-6 w-4 shrink-0 rounded-[2px] border border-purple-400/60 object-cover"
                    onError={e => {
                      e.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                ) : null;
              })()}
              <div className="flex flex-col leading-tight">
                <span className={`text-[7px] font-bold ${theme.zones.darkDimension.opponentLabelClass}`}>มิติมืด · คู่แข่ง</span>
                <span className={`font-mono text-[9px] font-black tabular-nums ${theme.zones.darkDimension.opponentCountBadgeClass}`}>
                  {opponent.darkDimension.length} ใบ
                </span>
              </div>
            </div>
          </button>

          {/* Player Dark Dimension */}
          <button
            type="button"
            onClick={() => onOpenVoidModal(meId)}
            aria-label={`ดูมิติมืดของคุณ (${me.darkDimension.length} ใบ)`}
            className={`relative flex min-h-0 flex-1 cursor-pointer flex-col items-center justify-center overflow-hidden px-1 py-1 text-center transition hover:brightness-110 ${theme.zones.darkDimension.playerSurface}`}
          >
            {!theme.isLight && <SketchVoidNebula />}
            <div className="relative z-10 flex items-center gap-1">
              {(() => {
                const topMyVoid = pileTopCard(me.darkDimension);
                return topMyVoid ? (
                  <img
                    src={topMyVoid.card.imageUrl}
                    alt=""
                    crossOrigin="anonymous"
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="h-6 w-4 shrink-0 rounded-[2px] border border-purple-300/75 object-cover"
                    onError={e => {
                      e.currentTarget.style.visibility = 'hidden';
                    }}
                  />
                ) : null;
              })()}
              <div className="flex flex-col leading-tight">
                <span className={`text-[7px] font-extrabold ${theme.zones.darkDimension.labelClass}`}>
                  มิติมืด · ของเรา
                </span>
                <span className={`font-mono text-[9px] font-black tabular-nums ${theme.zones.darkDimension.emptyTextClass}`}>
                  {me.darkDimension.length} ใบ
                </span>
              </div>
            </div>
          </button>
        </div>

        {/* Bottom: Right-Thumb Action Zone */}
        <div className="flex shrink-0 flex-col gap-1">
          {/* Player Compact Badge */}
          <div className={`flex items-center justify-between gap-1 rounded-lg border px-1.5 py-0.5 ${theme.playerStatusBadgeClass}`}>
            <span className={`truncate text-[9px] font-bold ${theme.playerStatusNameClass}`}>{me.name}</span>
            {roomCode && (
              <span className={`shrink-0 font-mono text-[7px] ${theme.text.muted}`}>#{roomCode}</span>
            )}
          </div>

          {/* Primary Thumb CTA Stack */}
          {rw ? (
            isMyReactionPriority ? (
              <div className="flex flex-col gap-1">
                {/* Quick React Abilities (e.g. BT11-024 เพนกวิ้น ฮัท) */}
                {allReactiveAbilities.slice(0, 2).map(({ card, ability }) => (
                  <button
                    key={`${card.instanceId}-${ability.abilityIndex}`}
                    type="button"
                    onClick={() => onStartActivateEngineAbility(card, ability)}
                    className={`flex min-h-[34px] w-full cursor-pointer items-center justify-center gap-1 px-1.5 py-1 text-[9px] font-black leading-tight ${theme.buttons.reactAbilityClass}`}
                  >
                    <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">สั่งใช้ {card.nameOverride ?? card.card.name}</span>
                  </button>
                ))}
                {/* Quick React Magic Cards */}
                {eligibleReactCards.slice(0, allReactiveAbilities.length > 0 ? 1 : 2).map(card => (
                  <button
                    key={card.instanceId}
                    type="button"
                    onClick={() => onReactionCard(card)}
                    className={`flex min-h-[34px] w-full cursor-pointer items-center justify-center gap-1 px-1.5 py-1 text-[9px] font-black leading-tight ${theme.buttons.reactClass}`}
                  >
                    <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">ร่าย {card.nameOverride ?? card.card.name}</span>
                  </button>
                ))}
                {/* Combat Keyword Helpers in Reaction Window */}
                {combatKeywordHelpers.slice(0, 1).map(({ avatar, keyword }) => (
                  <button
                    key={`${avatar.instanceId}-${keyword}`}
                    type="button"
                    onClick={() => onUseReactionCombatKeyword(avatar, keyword)}
                    className={`${theme.isLight ? 'paper-btn border-slate-950 bg-cyan-300 text-slate-950' : 'sketch-btn border-[#0b0d12] bg-cyan-400 text-[#0E1116]'} flex min-h-[30px] w-full cursor-pointer items-center justify-center gap-1 px-1.5 py-0.5 text-[9px] font-black`}
                  >
                    <Swords className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{keyword}</span>
                  </button>
                ))}
                <button
                  type="button"
                  data-testid="reaction-pass-button"
                  onClick={onReactionPass}
                  className={`flex min-h-[36px] w-full cursor-pointer items-center justify-center gap-1 px-2 py-1 text-[10px] font-extrabold ${theme.buttons.passClass}`}
                >
                  <Check className={`h-3.5 w-3.5 ${theme.isLight ? 'text-emerald-700' : 'text-amber-300'}`} aria-hidden="true" />
                  <span>ผ่าน</span>
                </button>
              </div>
            ) : (
              <div
                data-testid="reaction-waiting-banner"
                className={`flex min-h-[36px] items-center justify-center gap-1 rounded-lg border px-1.5 py-1 text-center text-[9px] font-semibold ${theme.waitingBannerClass}`}
              >
                <Clock className={`h-3 w-3 shrink-0 animate-spin ${theme.isLight ? 'text-sky-700' : 'text-sky-400'}`} style={{ animationDuration: '4s' }} aria-hidden="true" />
                <span className="truncate">รอตอบโต้…</span>
              </div>
            )
          ) : isMulliganPending ? (
            <div className="flex flex-col gap-1">
              <button
                type="button"
                disabled={mulliganSelection.length === 0}
                onClick={() => onConfirmMulligan(mulliganSelection)}
                className={`flex min-h-[32px] w-full cursor-pointer items-center justify-center gap-1 px-1.5 text-[9px] font-black disabled:opacity-40 ${theme.buttons.reactClass}`}
              >
                <Check className="h-3 w-3" aria-hidden="true" />
                <span>เปลี่ยน {mulliganSelection.length}</span>
              </button>
              <button
                type="button"
                onClick={() => onConfirmMulligan([])}
                className={`flex min-h-[30px] w-full cursor-pointer items-center justify-center px-1.5 text-[9px] font-bold ${theme.buttons.passClass}`}
              >
                เก็บมือเดิม
              </button>
            </div>
          ) : gameState.pendingEndPhaseDiscardPlayerId === meId && pendingEndPhaseDiscards !== null ? (
            <button
              type="button"
              disabled={
                isSubmittingEndPhaseDiscard ||
                pendingEndPhaseDiscards.length !== Math.max(0, me.hand.length - 7)
              }
              onClick={onConfirmEndPhaseDiscards}
              className={`flex min-h-[38px] w-full cursor-pointer items-center justify-center px-1.5 text-[9px] font-black disabled:opacity-40 ${theme.buttons.reactClass}`}
            >
              {isSubmittingEndPhaseDiscard ? 'กำลังส่ง…' : 'ยืนยันทิ้ง'}
            </button>
          ) : isMyTurn ? (
            gameState.currentPhase === 'DRAW' ? (
              <button
                type="button"
                disabled={Boolean(gameState.pendingMulliganPlayerId)}
                onClick={onDrawAction}
                className={`flex min-h-[40px] w-full cursor-pointer items-center justify-center gap-1 px-1.5 text-[10px] font-black disabled:opacity-50 ${theme.buttons.drawPhaseClass}`}
              >
                <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>จั่วการ์ด</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="phase-advance-button"
                onClick={onNextPhase}
                className={`flex min-h-[40px] w-full cursor-pointer items-center justify-center gap-1 px-1.5 text-[10px] font-black ${theme.buttons.primaryPhaseClass}`}
              >
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {gameState.currentPhase === 'MAIN' && mainPhaseAdvanceLabel(gameState, meId)}
                  {gameState.currentPhase === 'BATTLE' && 'เข้า End'}
                  {gameState.currentPhase === 'END' && 'จบเทิร์น'}
                </span>
              </button>
            )
          ) : (
            <div
              className={`flex min-h-[38px] items-center justify-center gap-1 rounded-lg border px-1.5 text-center text-[9px] font-semibold ${
                theme.isLight
                  ? 'border-slate-900 bg-amber-100 text-amber-950'
                  : 'border-slate-700/80 bg-[#141822] text-amber-300/90'
              }`}
            >
              <RefreshCw className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
              <span className="truncate">{isEliminated ? 'จบเกมแล้ว' : 'เทิร์นคู่แข่ง'}</span>
            </div>
          )}
        </div>
      </aside>

      {/* ==================== FLOATING COLLAPSIBLE HAND OVERLAY ==================== */}
      {handExpanded && (
        <section
          aria-label="การ์ดบนมือของคุณ"
          data-testid="landscape-hand-overlay"
          className={`absolute bottom-1 left-[11.5%] right-[14%] z-30 flex flex-col gap-1 px-2 py-1.5 ${theme.handOverlay.panelClass}`}
        >
          {/* Two-step action confirmation bar when a hand card is selected */}
          {selectedHandCard && !gameState.pendingEndPhaseDiscardPlayerId && !rw && !isMulliganPending && (
            <div
              className={`flex flex-wrap items-center gap-1.5 rounded-lg border px-2 py-1 ${
                theme.isLight
                  ? 'border-slate-900 bg-amber-50 text-slate-950'
                  : 'border-amber-400/55 bg-slate-950/95'
              }`}
            >
              <span className={`max-w-[7.5rem] truncate text-[10px] font-bold ${theme.isLight ? 'text-slate-950' : 'text-amber-300'}`}>
                {selectedHandCard.card.name}
              </span>
              <ClassificationBadge card={selectedHandCard.card} size="sm" />
              {(() => {
                const legalHandActions = deriveLegalHandActions(gameState, meId, selectedHandCard);
                if (legalHandActions.length === 0) {
                  return (
                    <span className={`truncate text-[9px] ${theme.text.muted}`}>
                      {describeBlockedHandReason(gameState, meId, selectedHandCard)}
                    </span>
                  );
                }
                return legalHandActions.map(action => (
                  <button
                    key={action.kind}
                    type="button"
                    onClick={() => onDispatchConfirmedHandAction(selectedHandCard, action.kind)}
                    className="shrink-0 cursor-pointer rounded bg-amber-400 px-2.5 py-1 text-[10px] font-black text-slate-950 hover:bg-amber-300"
                  >
                    {action.label}
                  </button>
                ));
              })()}
              <button
                type="button"
                onClick={() => onInspectCard(selectedHandCard)}
                className={`shrink-0 cursor-pointer rounded border px-2 py-1 text-[10px] font-bold ${
                  theme.isLight
                    ? 'border-slate-900 bg-white text-slate-900 hover:bg-amber-100'
                    : 'border-amber-400/60 text-amber-200 hover:bg-amber-500/15'
                }`}
              >
                ตรวจการ์ด
              </button>
              <button
                type="button"
                onClick={() => onSelectHandCardId(cancelHandSelection().selectedHandCardId)}
                className={`ml-auto shrink-0 cursor-pointer rounded border px-2 py-1 text-[10px] ${theme.promptCancelBtnClass}`}
              >
                ยกเลิก
              </button>
            </div>
          )}

          {/* Slim Hand Overlay Header */}
          <div className="flex items-center justify-between text-[10px]">
            <span className={`font-sketch font-extrabold tracking-wider ${theme.text.accent}`}>
              {gameState.pendingEndPhaseDiscardPlayerId === meId
                ? `เลือกทิ้งการ์ด (${pendingEndPhaseDiscards?.length ?? 0}/${Math.max(0, me.hand.length - 7)})`
                : isMulliganPending
                  ? `MULLIGAN — เลือกแล้ว ${mulliganSelection.length} ใบ`
                  : `HAND · ${me.hand.length} ใบ`}
            </span>
            <button
              type="button"
              onClick={() => setHandExpanded(false)}
              className={`flex cursor-pointer items-center gap-0.5 rounded border px-1.5 py-0.5 text-[9px] font-bold ${theme.promptCancelBtnClass}`}
            >
              <ChevronDown className="h-3 w-3" aria-hidden="true" />
              <span>ซ่อนมือ</span>
            </button>
          </div>

          {/* Horizontally Scrollable Hand Fan */}
          <div ref={handFanRef} className="overflow-x-auto no-scrollbar pb-0.5 pt-1">
            <div className="mx-auto flex w-max min-w-full items-end justify-center gap-1.5">
              {me.hand.map(handCard => {
                const isSelected = selectedHandCardId === handCard.instanceId;
                const isMulliganPicked =
                  isMulliganPending && mulliganSelection.includes(handCard.instanceId);
                const isEndDiscardPicked =
                  gameState.pendingEndPhaseDiscardPlayerId === meId &&
                  Boolean(pendingEndPhaseDiscards?.includes(handCard.instanceId));
                const isReactionPlayable = eligibleReactionIdSet.has(handCard.instanceId);
                const isHandAbilityPlayable = eligibleHandAbilityIdSet.has(handCard.instanceId);

                return (
                  <div
                    key={handCard.instanceId}
                    className={`relative shrink-0 ${
                      isSelected || isMulliganPicked || isEndDiscardPicked || isReactionPlayable || isHandAbilityPlayable
                        ? 'sketch-hand-glow rounded-md'
                        : ''
                    }`}
                  >
                    {isMulliganPicked && (
                      <span className="pointer-events-none absolute right-0.5 top-0.5 z-20 rounded bg-amber-400 px-1 text-[7px] font-black text-slate-950">
                        เปลี่ยน
                      </span>
                    )}
                    {isEndDiscardPicked && (
                      <span className="pointer-events-none absolute right-0.5 top-0.5 z-20 rounded bg-rose-500 px-1 text-[7px] font-black text-white">
                        ทิ้ง
                      </span>
                    )}
                    {isHandAbilityPlayable ? (
                      <span className="pointer-events-none absolute right-0.5 top-0.5 z-20 rounded bg-cyan-400 px-1 text-[7px] font-black text-slate-950 shadow">
                        สั่งใช้
                      </span>
                    ) : isReactionPlayable ? (
                      <span className="pointer-events-none absolute right-0.5 top-0.5 z-20 rounded bg-amber-400 px-1 text-[7px] font-black text-slate-950 shadow">
                        ตอบโต้
                      </span>
                    ) : null}

                    <LandscapeBoardCard
                      cardInstance={handCard}
                      size="hand"
                      isSelected={isSelected}
                      isReadyGlow={isReactionPlayable || isHandAbilityPlayable}
                      onClick={() => {
                        if (isMulliganPending) {
                          onToggleMulliganCard(handCard.instanceId);
                          return;
                        }
                        if (gameState.pendingEndPhaseDiscardPlayerId || rw) {
                          onInitiatePlayCard(handCard);
                          return;
                        }
                        onSelectHandCardId(
                          tapHandCard({ selectedHandCardId }, handCard.instanceId).selectedHandCardId
                        );
                      }}
                      onInspect={() => onInspectCard(handCard)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* ==================== COMPACT MENU POPOVER (FROM RIGHT RAIL) ==================== */}
      {menuOpen && (
        <div
          className="fixed inset-0 z-40"
          onClick={() => setMenuOpen(false)}
        >
          <div
            onClick={e => e.stopPropagation()}
            className="bot-modal-in absolute right-2 top-9 z-50 w-44 rounded-xl border border-amber-500/45 bg-slate-900/95 p-2 shadow-2xl backdrop-blur-md space-y-1 text-[11px]"
          >
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onToggleEventLog();
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-slate-100 hover:bg-slate-800"
            >
              <List className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
              <span>บันทึกเหตุการณ์ (Logs)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenManualResolverShortcut();
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-slate-100 hover:bg-slate-800"
            >
              <Wrench className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
              <span>Manual Resolver</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenRulebook();
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-slate-100 hover:bg-slate-800"
            >
              <BookOpen className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
              <span>คู่มือกติกา v3.2</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenKeywords();
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-slate-100 hover:bg-slate-800"
            >
              <Eye className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              <span>คำอธิบาย Keyword</span>
            </button>
            {isOnline && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onToggleEmoteMenu();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-emerald-200 hover:bg-slate-800"
              >
                <MessageSquare className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                <span>ทักเพื่อน (Emote)</span>
              </button>
            )}
            {!isOnline && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenPause();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-slate-100 hover:bg-slate-800"
              >
                <Pause className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                <span>หยุดเกม (Pause)</span>
              </button>
            )}
            {isOnline && !winnerName && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenLeaveOnline();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-rose-300 hover:bg-rose-950/60"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>ออกจากห้อง</span>
              </button>
            )}
            {isEliminated && !isOnline && onRestartMatch && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onRestartMatch();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-amber-300 hover:bg-slate-800"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>เริ่มเกมใหม่</span>
              </button>
            )}
            {isEliminated && !isOnline && onExitToMenu && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onExitToMenu();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-rose-300 hover:bg-slate-800"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>กลับหน้าหลัก</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* ==================== ONLINE EMOTE POPOVER ==================== */}
      {isOnline && emoteMenuOpen && (
        <div
          className="fixed inset-0 z-40"
          onClick={onToggleEmoteMenu}
        >
          <div
            onClick={e => e.stopPropagation()}
            className="bot-modal-in absolute right-2 top-9 z-50 w-64 rounded-xl border border-amber-500/45 bg-slate-900 p-2.5 shadow-2xl space-y-2"
          >
            <div className="flex items-center justify-between text-[11px] font-bold text-amber-300">
              <span>ข้อความด่วนถึงเพื่อน</span>
              <button
                type="button"
                onClick={onToggleEmoteMenu}
                aria-label="ปิดหน้าต่างอีโมต"
                className="text-slate-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1">
              {FRIEND_EMOTE_PRESETS.map(preset => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onSendFriendEmote(preset.id, preset.text)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-left text-[10px] text-slate-200 hover:border-amber-400/60"
                >
                  {preset.text}
                </button>
              ))}
            </div>
            <form
              onSubmit={e => {
                e.preventDefault();
                onSendFriendEmote('custom', customEmoteText);
              }}
              className="flex gap-1"
            >
              <input
                type="text"
                value={customEmoteText}
                onChange={e => onCustomEmoteTextChange(e.target.value)}
                maxLength={80}
                placeholder="พิมพ์สั้นๆ..."
                className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[10px] text-slate-100"
              />
              <button
                type="submit"
                disabled={!customEmoteText.trim()}
                aria-label="ส่งข้อความ"
                className="rounded-lg bg-amber-500 px-2 py-1 text-slate-950 disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ==================== SLIDE-OVER EVENT LOG DRAWER ==================== */}
      {showEventLog && (
        <>
          <button
            type="button"
            aria-label="ปิดบันทึกเหตุการณ์"
            onClick={onCloseEventLog}
            className="fixed inset-0 z-40 bg-slate-950/60"
          />
          <aside
            id="event-log"
            aria-label="บันทึกเหตุการณ์"
            className={`fixed inset-y-0 right-0 z-50 flex w-[min(19rem,80vw)] flex-col shadow-2xl ${
              theme.isLight
                ? 'border-l-2 border-slate-900 bg-white/96 text-slate-900'
                : 'border-l border-slate-700 bg-slate-900'
            }`}
          >
            <div
              className={`flex h-8 shrink-0 items-center justify-between px-2.5 text-[11px] font-bold ${
                theme.isLight
                  ? 'border-b-2 border-slate-900/15 bg-amber-50/75 text-slate-900'
                  : 'border-b border-slate-800 text-slate-200'
              }`}
            >
              <span>บันทึกเหตุการณ์ (Event Log)</span>
              <button
                type="button"
                aria-label="ซ่อนบันทึกเหตุการณ์"
                onClick={onCloseEventLog}
                className={`rounded p-1 transition ${
                  theme.isLight
                    ? 'text-slate-700 hover:bg-slate-200 hover:text-slate-950'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2 text-[10px]">
              {gameState.eventLog
                .slice()
                .reverse()
                .map((ev, i) => (
                  <div
                    key={`${ev.timestamp}-${i}`}
                    className={`rounded border p-1.5 leading-snug ${
                      theme.isLight
                        ? 'border-slate-300 bg-[#FCFCFA] text-slate-800'
                        : 'border-slate-800 bg-slate-950/90 text-slate-300'
                    }`}
                  >
                    {ev.description}
                  </div>
                ))}
            </div>
          </aside>
        </>
      )}

      {/* ==================== FLOATING INTERRUPT BANNERS (ONLY WHEN ACTIVE) ==================== */}
      <div className="pointer-events-none fixed inset-x-[12%] top-1 z-40 flex flex-col gap-1">
        {gameState.pendingExitPrevention?.preventionPlayerId === meId &&
          !gameState.pendingExitPrevention.usedActivatedPrevention &&
          (() => {
            const pending = gameState.pendingExitPrevention;
            const target = Object.values(gameState.players)
              .flatMap(p => [...p.avatarZone, ...p.constructZone])
              .find(card => card.instanceId === pending.targetCardId);
            const abilities =
              target?.preventionShields?.filter(
                shield => shield.kind === 'DESTRUCTION' && shield.mode === 'ACTIVATED'
              ) ?? [];
            return (
              <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-lg border border-sky-400/60 bg-sky-950/95 px-2.5 py-1.5 text-[10px] text-sky-100 shadow-xl">
                <span className="mr-auto font-semibold">
                  {target?.card.name ?? 'การ์ด'} กำลังจะออกจากสนาม
                </span>
                {abilities.map(ability => (
                  <button
                    key={ability.id}
                    type="button"
                    onClick={() => onResolveExitChoice(ability.id)}
                    className="rounded bg-sky-300 px-2 py-1 font-bold text-slate-950"
                  >
                    ใช้การป้องกัน
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => onResolveExitChoice()}
                  className="rounded border border-sky-200 px-2 py-1"
                >
                  ไม่ใช้
                </button>
              </div>
            );
          })()}

        {gameState.pendingDestructionReplacement?.decisionPlayerId === meId &&
          (() => {
            const pending = gameState.pendingDestructionReplacement;
            const target = Object.values(gameState.players)
              .flatMap(p => p.avatarZone)
              .find(card => card.instanceId === pending.targetCardId);
            return (
              <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-lg border border-amber-400/60 bg-amber-950/95 px-2.5 py-1.5 text-[10px] text-amber-100 shadow-xl">
                <span className="mr-auto font-semibold">
                  {target?.card.name ?? 'Avatar'} กำลังจะถูกทำลาย — เลือกการ์ดแทน
                </span>
                {pending.candidates.map(candidate =>
                  candidate.action === 'EQUIP_FROM_HELL_REPLACEMENT' && target?.isRested ? (
                    <React.Fragment key={candidate.substituteInstanceId}>
                      <button
                        type="button"
                        onClick={() =>
                          onResolveDestructionReplacementChoice(candidate.substituteInstanceId, true)
                        }
                        className="rounded bg-amber-400 px-2 py-1 font-bold text-slate-950"
                      >
                        {candidate.label} + ตื่น
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onResolveDestructionReplacementChoice(candidate.substituteInstanceId, false)
                        }
                        className="rounded border border-amber-300/80 bg-amber-900/70 px-2 py-1 font-bold text-amber-100"
                      >
                        {candidate.label} (นอน)
                      </button>
                    </React.Fragment>
                  ) : (
                    <button
                      key={candidate.substituteInstanceId}
                      type="button"
                      onClick={() =>
                        onResolveDestructionReplacementChoice(candidate.substituteInstanceId)
                      }
                      className="rounded bg-amber-400 px-2 py-1 font-bold text-slate-950"
                    >
                      {candidate.label}
                    </button>
                  )
                )}
                <button
                  type="button"
                  onClick={() => onResolveDestructionReplacementChoice()}
                  className="rounded border border-amber-300/70 px-2 py-1"
                >
                  ปล่อยถูกทำลาย
                </button>
              </div>
            );
          })()}

        {pendingBt12065Choice && rw?.priorityPlayerId === meId && (
          <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-lg border border-sky-400/60 bg-sky-950/95 px-2.5 py-1.5 text-[10px] text-sky-100 shadow-xl">
            <span className="mr-auto font-semibold">
              {pendingBt12065Choice.handCard.card.name}: เลือก {'{mod}'} กลับใต้ Deck
            </span>
            {pendingBt12065Choice.candidates.map(({ himlein, mod }) => (
              <button
                key={mod.instanceId}
                type="button"
                onClick={() => onResolveBt12065Choice(himlein, mod)}
                className="rounded bg-sky-400 px-2 py-1 font-bold text-slate-950"
              >
                {mod.card.name} → {himlein.card.name}
              </button>
            ))}
            <button
              type="button"
              onClick={onCancelBt12065Choice}
              className="rounded border border-sky-300/70 px-2 py-1"
            >
              ยกเลิก
            </button>
          </div>
        )}

        {pendingBt10063Choice && rw?.priorityPlayerId === meId && (
          <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-lg border border-emerald-400/60 bg-emerald-950/95 px-2.5 py-1.5 text-[10px] text-emerald-100 shadow-xl">
            <span className="font-bold text-amber-300">Cost:</span>
            {pendingBt10063Choice.costCandidates.map(costAv => (
              <button
                key={costAv.instanceId}
                type="button"
                onClick={() => onSelectBt10063Cost(costAv.instanceId)}
                className={`rounded px-2 py-0.5 font-bold ${
                  pendingBt10063Choice.selectedCostId === costAv.instanceId
                    ? 'bg-amber-400 text-slate-950'
                    : 'border border-amber-400/50 bg-slate-900 text-amber-200'
                }`}
              >
                {costAv.card.name}
              </button>
            ))}
            <span className="font-bold text-rose-300">เป้า:</span>
            {pendingBt10063Choice.targetCandidates.map(targetCard => (
              <button
                key={targetCard.instanceId}
                type="button"
                onClick={() => onResolveBt10063Choice(targetCard)}
                className="rounded bg-rose-400 px-2 py-0.5 font-bold text-slate-950"
              >
                {targetCard.card.name}
              </button>
            ))}
            <button
              type="button"
              onClick={onCancelBt10063Choice}
              className="ml-auto rounded border border-emerald-300/70 px-2 py-0.5"
            >
              ยกเลิก
            </button>
          </div>
        )}

        {gameState.pendingManualOverride && (
          <div className="pointer-events-auto">
            <ManualOverrideBanner
              pending={gameState.pendingManualOverride}
              state={gameState}
              meId={meId}
              onApprove={() => onRespondManualOverride(true)}
              onReject={() => onRespondManualOverride(false)}
            />
          </div>
        )}

        {manualResolution && activeRuleMode === 'HYBRID' && !gameState.pendingManualOverride && (
          <div className="pointer-events-auto flex items-center justify-between gap-2 rounded-lg border border-amber-400/55 bg-red-950/95 px-2.5 py-1.5 text-[10px] text-amber-100 shadow-xl">
            <span className="truncate font-bold">
              Manual · {manualResolution.card.name}
            </span>
            {isMyTurn &&
              !rw &&
              !gameState.pendingDeckChoice &&
              !gameState.pendingHellChoice &&
              !gameState.pendingModalChoice && (
                <button
                  type="button"
                  onClick={onOpenManualControls}
                  className="shrink-0 rounded bg-amber-400 px-2 py-1 font-bold text-slate-950"
                >
                  เปิด Manual
                </button>
              )}
          </div>
        )}

        {disconnectedPlayerNames.length > 0 && !winnerName && !opponentLeft && (
          <div className="pointer-events-auto rounded-lg border border-red-700 bg-red-950/95 px-2.5 py-1 text-[10px] font-semibold text-red-200">
            ผู้เล่นหลุดการเชื่อมต่อ: {disconnectedPlayerNames.join(', ')}
          </div>
        )}
      </div>

      {/* Online Reconnecting Overlay */}
      {isOnline && !winnerName && !opponentLeft && (
        <ReconnectionOverlay
          status={connectionStatus}
          roomCode={roomCode}
          reconnectingNames={(connectionStatus.reconnectingPlayerIds ?? []).map(
            id => gameState.players[id]?.name ?? id
          )}
          onLeaveMatch={onLeaveMatch}
        />
      )}
    </div>
  );
};
