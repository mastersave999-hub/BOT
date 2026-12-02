'use client';

import React from 'react';
import { Layers, MoonStar, Sparkles, Swords } from 'lucide-react';
import type { GameState, Phase } from '../../engine/types';

/**
 * Official Battle of Talingchan (Rulebook v3.2) turn phase sequence.
 * Presentation-only mirror of `Phase` — never alters rules, turn flow, or GameState.
 */
export const OFFICIAL_PHASE_ORDER: readonly Phase[] = ['DRAW', 'MAIN', 'BATTLE', 'END'] as const;

/** Total visual duration of the non-blocking cinematic callout (ms). */
export const PHASE_OVERLAY_DURATION_MS = 2200;

export interface PhaseTransitionEvent {
  /** Monotonic key uniquely identifying this phase transition instance. */
  key: string;
  phase: Phase;
  playerId: string;
  playerName: string;
  isMyTurn: boolean;
  turnNumber: number;
  roundNumber: number;
}

export interface PhaseVisualSpec {
  phase: Phase;
  englishTitle: string;
  thaiSubtitle: string;
  shortLabel: string;
  /** Primary title gradient classes */
  titleGradientClass: string;
  /** Outer banner accent border + shadow */
  bannerGlowStyle: React.CSSProperties;
  /** Center flash radial glow */
  flashBackground: string;
  /** Horizontal light beam gradient */
  beamGradient: string;
  /** Pill accent classes */
  pillClass: string;
  /** Active phase pip classes */
  activePipClass: string;
  /** Icon badge classes */
  iconClass: string;
}

export const PHASE_VISUAL_SPECS: Record<Phase, PhaseVisualSpec> = {
  DRAW: {
    phase: 'DRAW',
    englishTitle: 'DRAW PHASE',
    thaiSubtitle: 'ช่วงจั่วการ์ด',
    shortLabel: 'DRAW',
    titleGradientClass: 'from-sky-100 via-cyan-300 to-sky-500',
    bannerGlowStyle: {
      boxShadow: '0 0 42px rgba(56, 189, 248, 0.28), inset 0 1px 0 rgba(186, 230, 253, 0.35)'
    },
    flashBackground: 'radial-gradient(ellipse 65% 80% at 50% 50%, rgba(56, 189, 248, 0.36), transparent 72%)',
    beamGradient: 'linear-gradient(90deg, transparent 0%, rgba(56, 189, 248, 0.9) 25%, rgba(224, 242, 254, 1) 50%, rgba(56, 189, 248, 0.9) 75%, transparent 100%)',
    pillClass: 'border-sky-400/55 bg-sky-950/85 text-sky-100',
    activePipClass: 'border-sky-300 bg-sky-400 text-slate-950 shadow-[0_0_12px_rgba(56,189,248,0.85)]',
    iconClass: 'text-sky-300 drop-shadow-[0_0_10px_rgba(56,189,248,0.85)]'
  },
  MAIN: {
    phase: 'MAIN',
    englishTitle: 'MAIN PHASE',
    thaiSubtitle: 'ช่วงหลัก',
    shortLabel: 'MAIN',
    titleGradientClass: 'from-amber-100 via-amber-300 to-amber-500',
    bannerGlowStyle: {
      boxShadow: '0 0 46px rgba(245, 158, 11, 0.32), inset 0 1px 0 rgba(254, 243, 199, 0.4)'
    },
    flashBackground: 'radial-gradient(ellipse 65% 80% at 50% 50%, rgba(251, 191, 36, 0.38), transparent 72%)',
    beamGradient: 'linear-gradient(90deg, transparent 0%, rgba(245, 158, 11, 0.95) 25%, rgba(254, 243, 199, 1) 50%, rgba(245, 158, 11, 0.95) 75%, transparent 100%)',
    pillClass: 'border-amber-400/60 bg-amber-950/85 text-amber-100',
    activePipClass: 'border-amber-300 bg-amber-400 text-slate-950 shadow-[0_0_12px_rgba(251,191,36,0.9)]',
    iconClass: 'text-amber-300 drop-shadow-[0_0_10px_rgba(251,191,36,0.9)]'
  },
  BATTLE: {
    phase: 'BATTLE',
    englishTitle: 'BATTLE PHASE',
    thaiSubtitle: 'ช่วงต่อสู้',
    shortLabel: 'BATTLE',
    titleGradientClass: 'from-rose-100 via-red-400 to-amber-400',
    bannerGlowStyle: {
      boxShadow: '0 0 54px rgba(225, 29, 72, 0.44), inset 0 1px 0 rgba(254, 205, 211, 0.4)'
    },
    flashBackground: 'radial-gradient(ellipse 70% 85% at 50% 50%, rgba(244, 63, 94, 0.44), rgba(245, 158, 11, 0.14) 48%, transparent 74%)',
    beamGradient: 'linear-gradient(90deg, transparent 0%, rgba(225, 29, 72, 0.95) 22%, rgba(254, 226, 226, 1) 50%, rgba(245, 158, 11, 0.95) 78%, transparent 100%)',
    pillClass: 'border-rose-400/65 bg-rose-950/90 text-rose-100',
    activePipClass: 'border-rose-300 bg-rose-500 text-white shadow-[0_0_14px_rgba(244,63,94,0.95)]',
    iconClass: 'text-rose-300 drop-shadow-[0_0_12px_rgba(244,63,94,0.95)]'
  },
  END: {
    phase: 'END',
    englishTitle: 'END PHASE',
    thaiSubtitle: 'ช่วงจบเทิร์น',
    shortLabel: 'END',
    titleGradientClass: 'from-violet-100 via-purple-300 to-indigo-400',
    bannerGlowStyle: {
      boxShadow: '0 0 42px rgba(139, 92, 246, 0.34), inset 0 1px 0 rgba(233, 213, 255, 0.35)'
    },
    flashBackground: 'radial-gradient(ellipse 65% 80% at 50% 50%, rgba(139, 92, 246, 0.36), transparent 72%)',
    beamGradient: 'linear-gradient(90deg, transparent 0%, rgba(139, 92, 246, 0.9) 25%, rgba(237, 233, 254, 1) 50%, rgba(139, 92, 246, 0.9) 75%, transparent 100%)',
    pillClass: 'border-violet-400/55 bg-violet-950/85 text-violet-100',
    activePipClass: 'border-violet-300 bg-violet-400 text-slate-950 shadow-[0_0_12px_rgba(167,139,250,0.9)]',
    iconClass: 'text-violet-300 drop-shadow-[0_0_10px_rgba(167,139,250,0.9)]'
  }
};

/**
 * Pure key builder for phase-transition deduplication.
 * Changes ONLY when the match id, turn number, active player seat, or current
 * Battle of Talingchan phase actually changes — never on unrelated re-renders.
 */
export function buildPhaseTransitionKey(
  state: Pick<GameState, 'id' | 'turnNumber' | 'currentTurnPlayerIndex' | 'currentPhase'>
): string {
  return `${state.id}:${state.turnNumber}:${state.currentTurnPlayerIndex}:${state.currentPhase}`;
}

function PhaseIcon({ phase, className }: { phase: Phase; className?: string }) {
  if (phase === 'DRAW') return <Layers className={className} aria-hidden="true" />;
  if (phase === 'MAIN') return <Sparkles className={className} aria-hidden="true" />;
  if (phase === 'BATTLE') return <Swords className={className} aria-hidden="true" />;
  return <MoonStar className={className} aria-hidden="true" />;
}

export interface PhaseTransitionOverlayProps {
  transition: PhaseTransitionEvent | null;
}

/**
 * Non-blocking Cinematic Phase Transition Overlay (Visual Presentation Only).
 *
 * - Strictly `pointer-events-none`: never intercepts card taps, buttons, or modals.
 * - Driven exclusively by real `GameState` phase transitions (works identically
 *   across local, AI, and Multiplayer Host/Guest clients).
 * - Respects `prefers-reduced-motion`, safe areas, and mobile viewport widths.
 */
export const PhaseTransitionOverlay: React.FC<PhaseTransitionOverlayProps> = ({ transition }) => {
  if (!transition) return null;

  const spec = PHASE_VISUAL_SPECS[transition.phase];
  const playerHeadline = transition.isMyTurn
    ? `เทิร์นของคุณ · ${transition.playerName}`
    : `เทิร์นของ ${transition.playerName}`;

  return (
    <div
      key={transition.key}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="phase-transition-overlay"
      data-phase={transition.phase}
      className="bot-phase-backdrop pointer-events-none fixed inset-0 z-[58] flex items-center justify-center overflow-hidden select-none"
    >
      {/* Subtle atmospheric vignette band across center playmat */}
      <div
        className="absolute inset-x-0 top-1/2 h-44 -translate-y-1/2 sm:h-52"
        style={{
          background:
            'linear-gradient(180deg, transparent 0%, rgba(2, 6, 23, 0.82) 22%, rgba(2, 6, 23, 0.9) 50%, rgba(2, 6, 23, 0.82) 78%, transparent 100%)'
        }}
      />

      {/* Center cinematic light flash */}
      <div
        className="bot-phase-flash absolute inset-x-0 top-1/2 h-48 -translate-y-1/2 sm:h-60"
        style={{ background: spec.flashBackground }}
      />

      {/* Main content container (safe-area padded for notched phones) */}
      <div className="safe-x relative flex w-full max-w-2xl flex-col items-center justify-center py-3 text-center">
        {/* Top horizontal light beam */}
        <div
          className="bot-phase-beam mb-2.5 h-[2px] w-full max-w-xl"
          style={{ background: spec.beamGradient }}
        />

        {/* Player & Turn Pill */}
        <div className="bot-phase-sub mb-1.5 flex max-w-full flex-wrap items-center justify-center gap-1.5 sm:gap-2">
          <span
            className={`inline-flex max-w-[80vw] items-center gap-1.5 rounded-full border px-3 py-0.5 text-[11px] font-bold tracking-wide backdrop-blur-sm sm:text-xs ${spec.pillClass}`}
          >
            <PhaseIcon phase={transition.phase} className={`h-3.5 w-3.5 shrink-0 ${spec.iconClass}`} />
            <span className="truncate">{playerHeadline}</span>
          </span>
          <span className="rounded-full border border-slate-600/60 bg-slate-950/85 px-2.5 py-0.5 text-[10px] font-semibold tracking-wider text-slate-300 sm:text-[11px]">
            เทิร์น {transition.turnNumber} · รอบ {transition.roundNumber}
          </span>
        </div>

        {/* Hero Phase Title */}
        <div
          className="bot-phase-title relative flex flex-col items-center px-4 py-1.5 rounded-2xl border border-white/10 bg-slate-950/55 backdrop-blur-[2px]"
          style={spec.bannerGlowStyle}
        >
          <div className="flex items-center gap-2 sm:gap-3">
            <PhaseIcon phase={transition.phase} className={`h-6 w-6 shrink-0 sm:h-8 sm:w-8 ${spec.iconClass}`} />
            <h2
              className={`bg-gradient-to-b ${spec.titleGradientClass} bg-clip-text font-black italic uppercase tracking-[0.12em] text-transparent drop-shadow-[0_4px_18px_rgba(0,0,0,0.85)]`}
              style={{ fontSize: 'clamp(1.75rem, 6.2vw, 3.5rem)', lineHeight: 1.05 }}
            >
              {spec.englishTitle}
            </h2>
          </div>
          <p className="mt-0.5 text-xs font-bold tracking-[0.18em] text-slate-200/95 sm:text-sm">
            {spec.thaiSubtitle}
          </p>
        </div>

        {/* Official Rulebook 3.2 4-Phase Progression Bar (DRAW -> MAIN -> BATTLE -> END) */}
        <div className="bot-phase-sub mt-2.5 flex items-center gap-1.5 sm:gap-2" aria-hidden="true">
          {OFFICIAL_PHASE_ORDER.map((stepPhase, index) => {
            const isCurrent = stepPhase === transition.phase;
            const isPassed = OFFICIAL_PHASE_ORDER.indexOf(transition.phase) > index;
            return (
              <React.Fragment key={stepPhase}>
                <span
                  className={`rounded-md border px-2 py-0.5 text-[9px] font-extrabold tracking-widest transition-colors sm:px-2.5 sm:text-[10px] ${
                    isCurrent
                      ? spec.activePipClass
                      : isPassed
                        ? 'border-slate-600/70 bg-slate-800/80 text-slate-400'
                        : 'border-slate-700/60 bg-slate-950/75 text-slate-500'
                  }`}
                >
                  {PHASE_VISUAL_SPECS[stepPhase].shortLabel}
                </span>
                {index < OFFICIAL_PHASE_ORDER.length - 1 && (
                  <span className="h-[1px] w-2 bg-slate-600/70 sm:w-3" />
                )}
              </React.Fragment>
            );
          })}
        </div>

        {/* Bottom horizontal light beam */}
        <div
          className="bot-phase-beam mt-2.5 h-[2px] w-full max-w-xl"
          style={{ background: spec.beamGradient }}
        />
      </div>
    </div>
  );
};
