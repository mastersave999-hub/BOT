/**
 * Theme-token registry shared by both Portrait/Desktop Playmat (`Playmat.tsx`)
 * and Mobile Landscape Playmat (`MobileLandscapePlaymat.tsx`).
 *
 * Adding or switching themes requires zero structural layout changes while
 * guaranteeing high-contrast typography and badges across dark and light boards.
 */

export type PlaymatThemeId = 'darkMarker' | 'notebookPaper';

export const DEFAULT_PLAYMAT_THEME_ID: PlaymatThemeId = 'darkMarker';

export function isValidPlaymatThemeId(value: unknown): value is PlaymatThemeId {
  return value === 'darkMarker' || value === 'notebookPaper';
}

export interface PlaymatZoneTokenPair {
  playerSurface: string;
  opponentSurface: string;
  labelClass: string;
  opponentLabelClass: string;
  emptyTextClass: string;
  countBadgeClass: string;
  opponentCountBadgeClass: string;
}

export interface PlaymatThemeTokens {
  id: PlaymatThemeId;
  displayName: string;
  isLight: boolean;
  rootShellClass: string;
  feltSurfaceClass: string;
  boardFrameClass: string;
  portraitBoardShellClass: string;
  panelClass: string;
  headerBarClass: string;
  headerBrandClass: string;
  headerMetaBadgeClass: string;
  railClass: string;
  centerStripClass: string;
  turnBadgeMyClass: string;
  turnBadgeOppClass: string;
  opponentStatusBadgeClass: string;
  opponentStatusNameClass: string;
  opponentStatusHandClass: string;
  playerStatusBadgeClass: string;
  playerStatusNameClass: string;
  promptNeutralClass: string;
  promptAccentClass: string;
  promptDangerClass: string;
  promptWaitClass: string;
  promptCancelBtnClass: string;
  waitingBannerClass: string;
  zones: {
    avatar: PlaymatZoneTokenPair & {
      emptySlotClass: string;
      emptySlotTextClass: string;
    };
    magic: PlaymatZoneTokenPair & {
      cardChipClass: string;
      cardChipTextClass: string;
    };
    construct: PlaymatZoneTokenPair;
    land: PlaymatZoneTokenPair & {
      cardNameClass: string;
    };
    hell: PlaymatZoneTokenPair & {
      iconClass: string;
      subTextClass: string;
    };
    deck: PlaymatZoneTokenPair & {
      subTextClass: string;
    };
    life: PlaymatZoneTokenPair & {
      headerBannerClass: string;
      cautionTapeClass: string;
      criticalBadgeClass: string;
      attackableClass: string;
    };
    darkDimension: PlaymatZoneTokenPair;
  };
  text: {
    primary: string;
    secondary: string;
    muted: string;
    accent: string;
  };
  phasePill: {
    active: string;
    completed: string;
    upcoming: string;
    activeDot: string;
    upcomingDot: string;
  };
  handOverlay: {
    panelClass: string;
    toggleIdleClass: string;
    toggleOpenClass: string;
    toggleAlertClass: string;
    countBadgeClass: string;
  };
  buttons: {
    iconUtilityClass: string;
    iconActiveClass: string;
    autoPassActiveClass: string;
    primaryPhaseClass: string;
    drawPhaseClass: string;
    passClass: string;
    reactClass: string;
    reactAbilityClass: string;
    dangerClass: string;
    disabledClass: string;
  };
}

export const PLAYMAT_THEMES: Record<PlaymatThemeId, PlaymatThemeTokens> = {
  darkMarker: {
    id: 'darkMarker',
    displayName: 'Dark Marker',
    isLight: false,
    rootShellClass: 'bg-[#0E1116] text-slate-100',
    feltSurfaceClass: 'bot-felt',
    boardFrameClass:
      'bg-[#11151d]/95 border border-slate-700/65 rounded-xl shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_4px_14px_rgba(0,0,0,0.7)]',
    portraitBoardShellClass: 'bot-sketch-shell',
    panelClass: 'sketch-panel',
    headerBarClass:
      'bg-[#0E1116] border-b-2 border-amber-500/30 shadow-[0_3px_0_rgba(0,0,0,0.75)] text-slate-200',
    headerBrandClass: 'text-amber-400',
    headerMetaBadgeClass: 'bg-[#141821] border-slate-600/80 text-slate-200',
    railClass: 'bg-[#0b0e14]/80',
    centerStripClass:
      'bg-[#121722]/95 border-y border-amber-500/35 shadow-[0_2px_10px_rgba(0,0,0,0.65)]',
    turnBadgeMyClass: 'border-emerald-400/60 bg-emerald-500/20 text-emerald-200',
    turnBadgeOppClass: 'border-rose-400/50 bg-rose-950/60 text-rose-200',
    opponentStatusBadgeClass: 'border-rose-500/40 bg-[#141822]/90',
    opponentStatusNameClass: 'text-rose-200',
    opponentStatusHandClass: 'bg-rose-950/90 border-rose-400/50 text-rose-100',
    playerStatusBadgeClass: 'border-amber-500/35 bg-[#141822]/90',
    playerStatusNameClass: 'text-amber-200',
    promptNeutralClass: 'text-slate-300',
    promptAccentClass: 'text-amber-300',
    promptDangerClass: 'text-red-200',
    promptWaitClass: 'text-amber-200',
    promptCancelBtnClass: 'border-slate-500 bg-slate-800 text-slate-200 hover:bg-slate-700',
    waitingBannerClass: 'border-sky-500/45 bg-[#121826] text-sky-200',
    zones: {
      avatar: {
        playerSurface: 'sketch-zone-avatar',
        opponentSurface: 'sketch-opp-avatar',
        labelClass: 'font-sketch text-rose-100/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        opponentLabelClass: 'font-sketch text-rose-200/40',
        emptyTextClass: 'text-rose-100/70',
        countBadgeClass: 'bg-[#0E1116]/80 border border-rose-400/45 text-rose-100',
        opponentCountBadgeClass: 'bg-[#0E1116]/75 text-rose-200/80',
        emptySlotClass: 'sketch-avatar-slot',
        emptySlotTextClass: 'text-rose-100/70',
      },
      magic: {
        playerSurface: 'sketch-zone-magic',
        opponentSurface: 'sketch-opp-magic',
        labelClass: 'font-sketch text-sky-100/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        opponentLabelClass: 'font-sketch text-sky-200/90',
        emptyTextClass: 'text-sky-100/70',
        countBadgeClass: 'bg-[#0E1116]/80 border border-sky-300/50 text-sky-100',
        opponentCountBadgeClass: 'bg-[#0E1116]/80 border border-sky-300/50 text-sky-100',
        cardChipClass: 'border-sky-400/55 bg-slate-950/80 hover:border-sky-300',
        cardChipTextClass: 'text-sky-100',
      },
      construct: {
        playerSurface: 'sketch-zone-construct',
        opponentSurface: 'sketch-opp-construct',
        labelClass: 'font-sketch text-amber-100/95 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        opponentLabelClass: 'font-sketch text-amber-200/55',
        emptyTextClass: 'text-amber-200/60',
        countBadgeClass: 'bg-[#0E1116]/80 border border-amber-400/55 text-amber-200',
        opponentCountBadgeClass: 'bg-[#0E1116]/85 border border-amber-400/40 text-amber-200',
      },
      land: {
        playerSurface: 'sketch-zone-land',
        opponentSurface:
          'bg-[#101c2a] border border-sky-400/40 rounded-[10px_12px_9px_11px/11px_9px_12px_10px] shadow-[inset_0_0_10px_rgba(14,17,22,0.6)]',
        labelClass: 'font-sketch text-sky-100/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        opponentLabelClass: 'font-sketch text-sky-200/55',
        emptyTextClass: 'text-sky-200/55',
        countBadgeClass: 'bg-[#0E1116]/80 border border-sky-400/45 text-sky-200',
        opponentCountBadgeClass: 'bg-[#0E1116]/80 border border-sky-400/45 text-sky-200',
        cardNameClass: 'text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
      },
      hell: {
        playerSurface: 'sketch-zone-hell',
        opponentSurface: 'sketch-opp-hell',
        labelClass: 'font-sketch text-amber-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        opponentLabelClass: 'font-sketch text-orange-200/90',
        emptyTextClass: 'text-orange-200/80',
        countBadgeClass: 'bg-[#0E1116]/85 border border-orange-400/60 text-orange-200',
        opponentCountBadgeClass: 'text-orange-300',
        iconClass: 'text-amber-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        subTextClass: 'text-orange-200 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
      },
      deck: {
        playerSurface: 'sketch-zone-deck',
        opponentSurface: 'sketch-opp-deck',
        labelClass: 'font-sketch text-slate-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        opponentLabelClass: 'font-sketch text-slate-300',
        emptyTextClass: 'text-slate-300',
        countBadgeClass: 'bg-[#0E1116]/85 border border-slate-400/55 text-slate-100',
        opponentCountBadgeClass: 'text-slate-100',
        subTextClass: 'text-slate-300/95 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
      },
      life: {
        playerSurface: 'sketch-zone-life',
        opponentSurface: 'sketch-opp-life',
        labelClass: 'font-sketch text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        opponentLabelClass: 'font-sketch text-white',
        emptyTextClass: 'text-sky-100',
        countBadgeClass: 'bg-[#0E1116]/80 border border-sky-300/50 text-sky-100',
        opponentCountBadgeClass: 'bg-[#0E1116]/80 border border-sky-300/50 text-sky-100',
        headerBannerClass:
          'rounded border border-[#0b0d12] bg-[#c83a2b] text-white shadow-[1px_1px_0_rgba(0,0,0,0.85)]',
        cautionTapeClass: 'sketch-caution-tape',
        criticalBadgeClass:
          'bg-red-600 border border-[#0b0d12] text-white animate-pulse shadow-[0_0_10px_rgba(239,68,68,0.65)]',
        attackableClass:
          'animate-pulse rounded-xl border-2 border-red-500 bg-red-950/65 ring-2 ring-red-500/60',
      },
      darkDimension: {
        playerSurface: 'sketch-zone-void',
        opponentSurface:
          'bg-[#130d1e]/90 border border-dashed border-purple-400/40 rounded-xl shadow-[inset_0_0_12px_rgba(88,28,135,0.3)]',
        labelClass: 'font-sketch text-purple-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        opponentLabelClass: 'font-sketch text-purple-200/80',
        emptyTextClass: 'text-purple-200',
        countBadgeClass: 'bg-[#0E1116]/85 border border-purple-400/55 text-purple-200',
        opponentCountBadgeClass: 'text-purple-100',
      },
    },
    text: {
      primary: 'text-slate-100',
      secondary: 'text-slate-300',
      muted: 'text-slate-400',
      accent: 'text-amber-300',
    },
    phasePill: {
      active:
        'border-[#0b0d12] bg-amber-400 text-[#0e1116] shadow-[1px_1px_0_rgba(0,0,0,0.9),0_0_10px_rgba(251,191,36,0.45)]',
      completed: 'border-emerald-500/55 bg-emerald-950/70 text-emerald-300',
      upcoming: 'border-slate-700/80 bg-[#0E1116]/80 text-slate-500',
      activeDot: 'bg-[#0e1116]',
      upcomingDot: 'bg-slate-600',
    },
    handOverlay: {
      panelClass:
        'sketch-panel bg-[#0E1116]/94 border-amber-400/55 backdrop-blur-md shadow-[0_-6px_24px_rgba(0,0,0,0.8)]',
      toggleIdleClass:
        'sketch-btn border-slate-500/80 bg-[#151a24] text-slate-100 hover:border-amber-400/70',
      toggleOpenClass:
        'sketch-btn border-amber-400/90 bg-amber-500/20 text-amber-200',
      toggleAlertClass:
        'sketch-btn border-amber-300 bg-gradient-to-b from-amber-400 to-orange-500 text-[#0E1116] animate-pulse shadow-[0_0_16px_rgba(251,191,36,0.75)]',
      countBadgeClass: 'bg-[#0E1116]/85 text-amber-300 border border-amber-400/40',
    },
    buttons: {
      iconUtilityClass:
        'sketch-btn border-slate-600/80 bg-[#151a24] text-slate-200 hover:border-amber-400/70 hover:text-amber-200',
      iconActiveClass:
        'sketch-btn border-amber-400/85 bg-amber-500/20 text-amber-200',
      autoPassActiveClass:
        'sketch-btn border-emerald-500/55 bg-[#151a24] text-emerald-300 hover:border-emerald-400/80 hover:text-emerald-200',
      primaryPhaseClass:
        'sketch-btn border-indigo-300/75 bg-indigo-600 hover:bg-indigo-500 text-white',
      drawPhaseClass:
        'sketch-btn border-[#0b0d12] bg-emerald-500 hover:bg-emerald-400 text-[#0b0d12]',
      passClass:
        'sketch-btn border-slate-400/80 bg-[#181e29] hover:border-amber-300 text-slate-100',
      reactClass:
        'sketch-btn border-[#0b0d12] bg-gradient-to-b from-amber-300 to-amber-500 text-[#0E1116] hover:from-amber-200 hover:to-amber-400',
      reactAbilityClass:
        'sketch-btn border-[#0b0d12] bg-gradient-to-b from-emerald-300 to-emerald-500 text-[#0E1116] hover:from-emerald-200 hover:to-emerald-400',
      dangerClass:
        'sketch-btn border-red-300/80 bg-red-600 hover:bg-red-500 text-white',
      disabledClass:
        'bg-slate-800 text-slate-400 border-slate-700 opacity-50 cursor-not-allowed',
    },
  },

  notebookPaper: {
    id: 'notebookPaper',
    displayName: 'กระดาษสมุด (Notebook Paper)',
    isLight: true,
    rootShellClass: 'bot-playmat-paper text-slate-900',
    feltSurfaceClass: 'bot-playmat-paper',
    boardFrameClass:
      'bg-white/75 border-2 border-slate-900/80 rounded-xl shadow-[0_3px_0_rgba(15,23,42,0.22)]',
    portraitBoardShellClass: 'paper-board-shell',
    panelClass: 'paper-panel',
    headerBarClass:
      'bg-[#FCFCFA]/95 border-b-2 border-slate-900 shadow-[0_2px_0_rgba(15,23,42,0.18)] text-slate-900',
    headerBrandClass: 'text-slate-950',
    headerMetaBadgeClass: 'bg-white border-slate-900 text-slate-900',
    railClass: 'bg-white/55',
    centerStripClass:
      'bg-white/95 border-y-2 border-slate-900/85 shadow-[0_2px_0_rgba(15,23,42,0.18)] text-slate-900',
    turnBadgeMyClass: 'border-emerald-700 bg-emerald-100 text-emerald-950',
    turnBadgeOppClass: 'border-rose-700 bg-rose-100 text-rose-950',
    opponentStatusBadgeClass: 'border-rose-700 bg-rose-50',
    opponentStatusNameClass: 'text-rose-950',
    opponentStatusHandClass: 'bg-rose-700 border-slate-950 text-white',
    playerStatusBadgeClass: 'border-slate-900 bg-amber-100',
    playerStatusNameClass: 'text-slate-950',
    promptNeutralClass: 'text-slate-800',
    promptAccentClass: 'text-amber-900',
    promptDangerClass: 'text-red-800',
    promptWaitClass: 'text-amber-900',
    promptCancelBtnClass: 'border-slate-900 bg-white text-slate-900 hover:bg-slate-100',
    waitingBannerClass: 'border-sky-700 bg-sky-100 text-sky-950',
    zones: {
      avatar: {
        playerSurface: 'paper-zone-avatar',
        opponentSurface: 'paper-opp-avatar',
        labelClass: 'font-sketch text-rose-950',
        opponentLabelClass: 'font-sketch text-rose-800/80',
        emptyTextClass: 'text-rose-900/80',
        countBadgeClass: 'bg-white/95 border border-rose-700 text-rose-950',
        opponentCountBadgeClass: 'bg-white/95 border border-rose-600/70 text-rose-950',
        emptySlotClass: 'paper-avatar-slot',
        emptySlotTextClass: 'text-rose-900',
      },
      magic: {
        playerSurface: 'paper-zone-magic',
        opponentSurface: 'paper-opp-magic',
        labelClass: 'font-sketch text-blue-950',
        opponentLabelClass: 'font-sketch text-blue-900',
        emptyTextClass: 'text-blue-900/80',
        countBadgeClass: 'bg-white/95 border border-blue-700 text-blue-950',
        opponentCountBadgeClass: 'bg-white/95 border border-blue-700 text-blue-950',
        cardChipClass: 'border-blue-800 bg-white/95 hover:bg-blue-50',
        cardChipTextClass: 'text-slate-950',
      },
      construct: {
        playerSurface: 'paper-zone-construct',
        opponentSurface: 'paper-opp-construct',
        labelClass: 'font-sketch text-amber-950',
        opponentLabelClass: 'font-sketch text-amber-900/85',
        emptyTextClass: 'text-amber-900/80',
        countBadgeClass: 'bg-white/95 border border-amber-700 text-amber-950',
        opponentCountBadgeClass: 'bg-white/95 border border-amber-700 text-amber-950',
      },
      land: {
        playerSurface: 'paper-zone-land',
        opponentSurface: 'paper-opp-land',
        labelClass: 'font-sketch text-sky-950',
        opponentLabelClass: 'font-sketch text-sky-900/85',
        emptyTextClass: 'text-sky-900/80',
        countBadgeClass: 'bg-white/95 border border-sky-700 text-sky-950',
        opponentCountBadgeClass: 'bg-white/95 border border-sky-700 text-sky-950',
        cardNameClass: 'text-slate-950',
      },
      hell: {
        playerSurface: 'paper-zone-hell',
        opponentSurface: 'paper-opp-hell',
        labelClass: 'font-sketch text-orange-950',
        opponentLabelClass: 'font-sketch text-orange-950',
        emptyTextClass: 'text-orange-900',
        countBadgeClass: 'bg-white/95 border border-orange-700 text-orange-950',
        opponentCountBadgeClass: 'text-orange-950',
        iconClass: 'text-orange-900',
        subTextClass: 'text-orange-950',
      },
      deck: {
        playerSurface: 'paper-zone-deck',
        opponentSurface: 'paper-opp-deck',
        labelClass: 'font-sketch text-slate-950',
        opponentLabelClass: 'font-sketch text-slate-800',
        emptyTextClass: 'text-slate-800',
        countBadgeClass: 'bg-white/95 border border-slate-900 text-slate-950',
        opponentCountBadgeClass: 'text-slate-950',
        subTextClass: 'text-slate-800',
      },
      life: {
        playerSurface: 'paper-zone-life',
        opponentSurface: 'paper-opp-life',
        labelClass: 'font-sketch text-white',
        opponentLabelClass: 'font-sketch text-white',
        emptyTextClass: 'text-slate-900',
        countBadgeClass: 'bg-white/95 border border-slate-900 text-slate-950',
        opponentCountBadgeClass: 'bg-white/95 border border-slate-900 text-slate-950',
        headerBannerClass:
          'rounded border-2 border-slate-950 bg-red-600 text-white shadow-[1px_1px_0_#0f172a]',
        cautionTapeClass: 'sketch-caution-tape',
        criticalBadgeClass:
          'bg-red-600 border-2 border-slate-950 text-white animate-pulse shadow-[0_2px_0_#0f172a]',
        attackableClass:
          'animate-pulse rounded-xl border-2 border-red-600 bg-red-100 ring-2 ring-red-500/70',
      },
      darkDimension: {
        playerSurface: 'paper-zone-void',
        opponentSurface: 'paper-opp-void',
        labelClass: 'font-sketch text-purple-950',
        opponentLabelClass: 'font-sketch text-purple-900',
        emptyTextClass: 'text-purple-900',
        countBadgeClass: 'bg-white/95 border border-purple-700 text-purple-950',
        opponentCountBadgeClass: 'text-purple-950',
      },
    },
    text: {
      primary: 'text-slate-950',
      secondary: 'text-slate-800',
      muted: 'text-slate-600',
      accent: 'text-amber-800',
    },
    phasePill: {
      active:
        'border-slate-950 bg-amber-300 text-slate-950 shadow-[1.5px_1.5px_0_#0f172a]',
      completed: 'border-emerald-700 bg-emerald-100 text-emerald-950',
      upcoming: 'border-slate-400 bg-slate-100 text-slate-700',
      activeDot: 'bg-slate-950',
      upcomingDot: 'bg-slate-500',
    },
    handOverlay: {
      panelClass:
        'paper-panel bg-white/96 border-2 border-slate-950 backdrop-blur-md shadow-[0_-6px_20px_rgba(15,23,42,0.22)] text-slate-950',
      toggleIdleClass:
        'paper-btn border-slate-900 bg-white text-slate-950 hover:bg-amber-100',
      toggleOpenClass:
        'paper-btn border-slate-950 bg-amber-300 text-slate-950',
      toggleAlertClass:
        'paper-btn border-slate-950 bg-amber-400 text-slate-950 animate-pulse shadow-[0_0_14px_rgba(245,158,11,0.65)]',
      countBadgeClass: 'bg-slate-900 text-amber-300 border border-slate-950',
    },
    buttons: {
      iconUtilityClass:
        'paper-btn border-slate-900 bg-white text-slate-900 hover:bg-amber-100',
      iconActiveClass:
        'paper-btn border-slate-950 bg-amber-300 text-slate-950',
      autoPassActiveClass:
        'paper-btn border-emerald-800 bg-emerald-100 text-emerald-950 hover:bg-emerald-200',
      primaryPhaseClass:
        'paper-btn border-slate-950 bg-indigo-600 hover:bg-indigo-500 text-white',
      drawPhaseClass:
        'paper-btn border-slate-950 bg-emerald-400 hover:bg-emerald-300 text-slate-950',
      passClass:
        'paper-btn border-slate-900 bg-white hover:bg-slate-100 text-slate-950',
      reactClass:
        'paper-btn border-slate-950 bg-amber-300 text-slate-950 hover:bg-amber-200',
      reactAbilityClass:
        'paper-btn border-slate-950 bg-emerald-400 text-slate-950 hover:bg-emerald-300',
      dangerClass:
        'paper-btn border-slate-950 bg-red-600 hover:bg-red-500 text-white',
      disabledClass:
        'bg-slate-200 text-slate-500 border-slate-400 opacity-65 cursor-not-allowed',
    },
  },
};

export const DEFAULT_PLAYMAT_THEME = PLAYMAT_THEMES.darkMarker;
