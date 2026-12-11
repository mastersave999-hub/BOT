/**
 * Theme-token registry for the Mobile Landscape Playmat.
 * Structured so adding a `classicWhite` paper theme toggle later requires
 * zero layout or component structural changes.
 */

export type PlaymatThemeId = 'darkMarker';

export interface PlaymatZoneTokenPair {
  playerSurface: string;
  opponentSurface: string;
  labelClass: string;
  countBadgeClass: string;
}

export interface PlaymatThemeTokens {
  id: PlaymatThemeId;
  displayName: string;
  rootShellClass: string;
  boardFrameClass: string;
  railClass: string;
  centerStripClass: string;
  zones: {
    avatar: PlaymatZoneTokenPair & {
      emptySlotClass: string;
    };
    magic: PlaymatZoneTokenPair;
    construct: PlaymatZoneTokenPair;
    land: PlaymatZoneTokenPair;
    hell: PlaymatZoneTokenPair;
    deck: PlaymatZoneTokenPair;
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
  };
  handOverlay: {
    panelClass: string;
    toggleIdleClass: string;
    toggleOpenClass: string;
    toggleAlertClass: string;
  };
  buttons: {
    iconUtilityClass: string;
    iconActiveClass: string;
    primaryPhaseClass: string;
    drawPhaseClass: string;
    passClass: string;
    reactClass: string;
    reactAbilityClass: string;
    dangerClass: string;
  };
}

export const PLAYMAT_THEMES: Record<PlaymatThemeId, PlaymatThemeTokens> = {
  darkMarker: {
    id: 'darkMarker',
    displayName: 'Dark Marker',
    rootShellClass: 'bg-[#0E1116] text-slate-100',
    boardFrameClass:
      'bg-[#11151d]/95 border border-slate-700/65 rounded-xl shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_4px_14px_rgba(0,0,0,0.7)]',
    railClass: 'bg-[#0b0e14]/80',
    centerStripClass:
      'bg-[#121722]/95 border-y border-amber-500/35 shadow-[0_2px_10px_rgba(0,0,0,0.65)]',
    zones: {
      avatar: {
        playerSurface: 'sketch-zone-avatar',
        opponentSurface: 'sketch-opp-avatar',
        labelClass: 'font-sketch text-rose-100/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        countBadgeClass: 'bg-[#0E1116]/80 border border-rose-400/45 text-rose-100',
        emptySlotClass: 'sketch-avatar-slot',
      },
      magic: {
        playerSurface: 'sketch-zone-magic',
        opponentSurface: 'sketch-opp-magic',
        labelClass: 'font-sketch text-sky-100/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        countBadgeClass: 'bg-[#0E1116]/80 border border-sky-300/50 text-sky-100',
      },
      construct: {
        playerSurface: 'sketch-zone-construct',
        opponentSurface: 'sketch-opp-construct',
        labelClass: 'font-sketch text-amber-100/95 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        countBadgeClass: 'bg-[#0E1116]/80 border border-amber-400/55 text-amber-200',
      },
      land: {
        playerSurface: 'sketch-zone-land',
        opponentSurface:
          'bg-[#101c2a] border border-sky-400/40 rounded-[10px_12px_9px_11px/11px_9px_12px_10px] shadow-[inset_0_0_10px_rgba(14,17,22,0.6)]',
        labelClass: 'font-sketch text-sky-100/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]',
        countBadgeClass: 'bg-[#0E1116]/80 border border-sky-400/45 text-sky-200',
      },
      hell: {
        playerSurface: 'sketch-zone-hell',
        opponentSurface: 'sketch-opp-hell',
        labelClass: 'font-sketch text-amber-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        countBadgeClass: 'bg-[#0E1116]/85 border border-orange-400/60 text-orange-200',
      },
      deck: {
        playerSurface: 'sketch-zone-deck',
        opponentSurface: 'sketch-opp-deck',
        labelClass: 'font-sketch text-slate-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        countBadgeClass: 'bg-[#0E1116]/85 border border-slate-400/55 text-slate-100',
      },
      life: {
        playerSurface: 'sketch-zone-life',
        opponentSurface: 'sketch-opp-life',
        labelClass: 'font-sketch text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]',
        countBadgeClass: 'bg-[#0E1116]/80 border border-sky-300/50 text-sky-100',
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
        countBadgeClass: 'bg-[#0E1116]/85 border border-purple-400/55 text-purple-200',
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
    },
    buttons: {
      iconUtilityClass:
        'sketch-btn border-slate-600/80 bg-[#151a24] text-slate-200 hover:border-amber-400/70 hover:text-amber-200',
      iconActiveClass:
        'sketch-btn border-amber-400/85 bg-amber-500/20 text-amber-200',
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
    },
  },
};

export const DEFAULT_PLAYMAT_THEME = PLAYMAT_THEMES.darkMarker;
