'use client';

import React from 'react';
import { Flame, Sparkles } from 'lucide-react';

export interface PowerDeltaPopup {
  id: string;
  delta: number;
}

export interface BoardImpactEffect {
  id: number;
  tone: 'crimson' | 'amber';
}

export interface NeonEventBanner {
  id: string;
  kind: 'LIFE_BREAK' | 'SUMMON';
  kicker: string;
  title: string;
  subtitle?: string;
}

/**
 * Floating POWER delta popups (+X cyan/emerald neon, -X crimson/magenta neon)
 * anchored directly over an on-board Avatar card. Strictly `pointer-events-none`.
 */
export const FloatingPowerPopups: React.FC<{
  deltas?: readonly PowerDeltaPopup[];
}> = ({ deltas }) => {
  if (!deltas || deltas.length === 0) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-1 z-40 flex flex-col items-center overflow-visible"
    >
      {deltas.map((item, idx) => {
        const isPositive = item.delta > 0;
        const label = isPositive ? `+${item.delta}` : `${item.delta}`;
        return (
          <span
            key={item.id}
            data-testid="power-delta-popup"
            data-delta-sign={isPositive ? 'positive' : 'negative'}
            style={idx > 0 ? { marginTop: '-6px' } : undefined}
            className={`bot-power-delta-float pointer-events-none select-none rounded-md border px-1.5 py-0.5 font-mono text-xs font-black leading-none tracking-tight tabular-nums sm:text-sm ${
              isPositive
                ? 'border-cyan-400/80 bg-slate-950/92 text-cyan-300 shadow-[0_0_14px_rgba(34,211,238,0.6),0_2px_8px_rgba(0,0,0,0.7)]'
                : 'border-pink-500/80 bg-slate-950/92 text-rose-300 shadow-[0_0_14px_rgba(244,63,94,0.65),0_2px_8px_rgba(0,0,0,0.7)]'
            }`}
          >
            {label}
          </span>
        );
      })}
    </div>
  );
};

/**
 * Non-blocking Combat Juice v2 visual overlay:
 * - Brief screen-edge crimson/amber impact flash (~250ms)
 * - Fast dark glassmorphism neon event banner (~700ms) for LIFE Break & Avatar Summon / Juti
 * Strictly `pointer-events-none` and strictly cyan/magenta/crimson/amber (zero purple/violet).
 */
export const CombatJuiceLayer: React.FC<{
  impact: BoardImpactEffect | null;
  banner: NeonEventBanner | null;
}> = ({ impact, banner }) => {
  if (!impact && !banner) return null;

  const isLifeBreak = banner?.kind === 'LIFE_BREAK';

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[57] overflow-hidden"
    >
      {/* Screen-edge crimson / amber impact flash (~250ms, opacity-only) */}
      {impact && (
        <div
          key={impact.id}
          data-testid="combat-impact-flash"
          data-tone={impact.tone}
          className={`bot-impact-flash pointer-events-none absolute inset-0 ${
            impact.tone === 'crimson'
              ? 'bg-[radial-gradient(ellipse_at_center,transparent_42%,rgba(225,29,72,0.34)_100%)] shadow-[inset_0_0_64px_rgba(244,63,94,0.45)]'
              : 'bg-[radial-gradient(ellipse_at_center,transparent_48%,rgba(245,158,11,0.26)_100%)] shadow-[inset_0_0_52px_rgba(251,191,36,0.38)]'
          }`}
        />
      )}

      {/* Sleek ~700ms Dark Glassmorphism Neon Event Banner */}
      {banner && (
        <div className="pointer-events-none fixed inset-x-0 top-14 flex justify-center px-3 sm:top-16">
          <div
            key={banner.id}
            data-testid="neon-event-banner"
            data-kind={banner.kind}
            className={`bot-neon-banner pointer-events-none relative flex max-w-md items-center gap-3 overflow-hidden rounded-xl border bg-slate-950/88 px-4 py-2 backdrop-blur-md ${
              isLifeBreak
                ? 'border-rose-500/80 shadow-[0_0_28px_rgba(244,63,94,0.45),0_8px_24px_rgba(0,0,0,0.65)]'
                : 'border-cyan-400/80 shadow-[0_0_26px_rgba(34,211,238,0.4),0_8px_24px_rgba(0,0,0,0.65)]'
            }`}
          >
            {/* Top neon hairline sweep */}
            <span
              className={`pointer-events-none absolute inset-x-0 top-0 h-[2px] ${
                isLifeBreak
                  ? 'bg-gradient-to-r from-transparent via-pink-500 to-rose-400'
                  : 'bg-gradient-to-r from-transparent via-cyan-300 to-emerald-400'
              }`}
            />
            {/* Ambient dark glass wash */}
            <span
              className={`pointer-events-none absolute inset-0 ${
                isLifeBreak
                  ? 'bg-gradient-to-r from-rose-600/20 via-pink-500/12 to-transparent'
                  : 'bg-gradient-to-r from-cyan-500/18 via-emerald-400/10 to-transparent'
              }`}
            />

            <div
              className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                isLifeBreak
                  ? 'border-pink-400/60 bg-rose-950/85 text-rose-300 shadow-[0_0_12px_rgba(244,63,94,0.5)]'
                  : 'border-cyan-300/60 bg-cyan-950/80 text-cyan-300 shadow-[0_0_12px_rgba(34,211,238,0.45)]'
              }`}
            >
              {isLifeBreak ? (
                <Flame className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Sparkles className="h-4 w-4" aria-hidden="true" />
              )}
            </div>

            <div className="relative min-w-0 text-left">
              <div className="flex items-center gap-2">
                <span
                  className={`text-[10px] font-black tracking-[0.14em] ${
                    isLifeBreak ? 'text-pink-400' : 'text-cyan-300'
                  }`}
                >
                  {banner.kicker}
                </span>
                <span className="text-xs font-extrabold tracking-wide text-slate-50 sm:text-sm whitespace-nowrap">
                  {banner.title}
                </span>
              </div>
              {banner.subtitle && (
                <p className="truncate max-w-[18rem] text-[11px] font-medium text-slate-300">
                  {banner.subtitle}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
