'use client';

import React from 'react';
import {
  ArrowLeft,
  Check,
  Clock,
  Flame,
  Shield,
  ShieldAlert,
  Sparkles,
  Swords,
  Wand2,
  Zap,
  HeartCrack,
  FastForward
} from 'lucide-react';
import type { CardInstance, GameState, ReactionTrigger } from '../../engine/types';
import type { LegalActivatedAbility } from '../../engine/legalActions';
import {
  describeChainEntry,
  describeReactionTrigger,
  type TriggerPresentation
} from '../../engine/reactionPresentation';

export { describeChainEntry, describeReactionTrigger, type TriggerPresentation };

function TriggerIcon({ tone, type }: { tone: TriggerPresentation['tone']; type: ReactionTrigger['type'] }) {
  const cls = 'w-4 h-4 shrink-0';
  if (type === 'LIFE_ATTACK') return <HeartCrack className={cls} aria-hidden="true" />;
  if (type === 'BEFORE_PHASE_CHANGE') return <FastForward className={cls} aria-hidden="true" />;
  if (tone === 'attack') return <Swords className={cls} aria-hidden="true" />;
  if (tone === 'danger') return <ShieldAlert className={cls} aria-hidden="true" />;
  if (tone === 'magic') return <Wand2 className={cls} aria-hidden="true" />;
  if (tone === 'summon') return <Flame className={cls} aria-hidden="true" />;
  return <Zap className={cls} aria-hidden="true" />;
}

export interface ReactionWindowBannerProps {
  gameState: GameState;
  meId: string;
  eligibleReactCards: CardInstance[];
  reactiveAbilities: Array<{ card: CardInstance; ability: LegalActivatedAbility }>;
  combatKeywordHelpers?: Array<{ avatar: CardInstance; keyword: 'สามัคคี' | 'แทงหลัง' }>;
  hasBodyguardOrShield: boolean;
  isHoldPriority?: boolean;
  onPlayReactCard: (card: CardInstance) => void;
  onActivateAbility: (card: CardInstance, ability: LegalActivatedAbility) => void;
  onUseCombatKeyword?: (avatar: CardInstance, keyword: 'สามัคคี' | 'แทงหลัง') => void;
  onPass: () => void;
}

export const ReactionWindowBanner: React.FC<ReactionWindowBannerProps> = ({
  gameState,
  meId,
  eligibleReactCards,
  reactiveAbilities,
  combatKeywordHelpers = [],
  hasBodyguardOrShield,
  isHoldPriority = false,
  onPlayReactCard,
  onActivateAbility,
  onUseCombatKeyword,
  onPass
}) => {
  const rw = gameState.reactionWindow;
  if (!rw) return null;

  const isMyPriority = rw.priorityPlayerId === meId;
  const priorityName = isMyPriority
    ? 'คุณ'
    : (gameState.players[rw.priorityPlayerId]?.name ?? 'คู่แข่ง');
  const presentation = describeReactionTrigger(rw.trigger, gameState, meId);
  const chain = rw.chain ?? [];
  const passedRoot = Boolean(rw.rootTimingPassedPlayerIds?.includes(meId)) && chain.length > 0;
  const totalOptions = eligibleReactCards.length + reactiveAbilities.length + combatKeywordHelpers.length;

  const toneBadgeClass =
    presentation.tone === 'attack'
      ? 'bg-rose-500/20 text-rose-200 border-rose-400/40'
      : presentation.tone === 'danger'
        ? 'bg-red-500/25 text-red-100 border-red-400/50'
        : presentation.tone === 'magic'
          ? 'bg-violet-500/20 text-violet-200 border-violet-400/40'
          : presentation.tone === 'summon'
            ? 'bg-amber-500/20 text-amber-200 border-amber-400/40'
            : 'bg-sky-500/20 text-sky-200 border-sky-400/40';

  return (
    <section
      role="region"
      aria-label="จังหวะตอบโต้"
      aria-live="polite"
      data-testid="reaction-window-banner"
      className={`shrink-0 z-30 border-b backdrop-blur-md transition-colors duration-200 ${
        isMyPriority
          ? 'border-amber-400/50 bg-gradient-to-r from-slate-950/95 via-amber-950/80 to-slate-950/95 shadow-[0_6px_24px_-6px_rgba(251,191,36,0.28)]'
          : 'border-sky-400/30 bg-slate-950/92'
      }`}
    >
      <div className="mx-auto flex flex-col gap-2.5 px-3 py-2.5 sm:px-4">
        {/* Top Row: Event Summary + Priority Status + Primary Pass CTA */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {/* Status Pill */}
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold tracking-wide ${
                isMyPriority
                  ? 'border-amber-300/60 bg-amber-400/20 text-amber-200'
                  : 'border-sky-400/40 bg-sky-500/15 text-sky-200'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  isMyPriority ? 'bg-amber-400 animate-pulse' : 'bg-sky-400'
                }`}
                aria-hidden="true"
              />
              {isMyPriority ? 'สิทธิ์ตอบโต้ของคุณ' : `รอ ${priorityName} ตอบสนอง`}
            </span>

            {/* Event Type Badge */}
            <span className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${toneBadgeClass}`}>
              <TriggerIcon tone={presentation.tone} type={rw.trigger.type} />
              <span>{presentation.badge}</span>
            </span>

            {/* Plain-Thai Headline */}
            <p className="min-w-0 text-xs font-semibold text-slate-100 sm:text-sm">
              {presentation.headline}
            </p>
          </div>

          {/* Right side: Pass button or Waiting indicator */}
          <div className="flex shrink-0 items-center gap-2">
            {isMyPriority ? (
              <button
                type="button"
                data-testid="reaction-pass-button"
                onClick={onPass}
                className="inline-flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-slate-500/70 bg-slate-800/90 px-4 py-1.5 text-xs font-bold text-slate-100 shadow-sm transition hover:border-amber-300/70 hover:bg-slate-700 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
              >
                <Check className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
                <span>ผ่าน / ไม่ตอบโต้</span>
              </button>
            ) : (
              <span
                data-testid="reaction-waiting-banner"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/80 px-3 py-1.5 text-xs text-slate-300"
              >
                <Clock className="h-3.5 w-3.5 text-sky-400 animate-spin" style={{ animationDuration: '4s' }} aria-hidden="true" />
                <span>รออีกฝั่งตอบสนอง (Reaction Window)...</span>
              </span>
            )}
          </div>
        </div>

        {/* Middle Row (Only when my priority): Quick-Cast React Cards, Reactive Abilities & Combat Keywords */}
        {isMyPriority && (totalOptions > 0 || hasBodyguardOrShield || passedRoot || isHoldPriority) && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-400/20 bg-slate-900/70 px-2.5 py-2">
            <span className="text-[11px] font-medium text-amber-200/90">
              {totalOptions > 0
                ? `เลือกตอบโต้ (${totalOptions}):`
                : hasBodyguardOrShield
                  ? 'มีความสามารถป้องกันบนสนามพร้อมใช้'
                  : isHoldPriority
                    ? 'หยุดรอตามโหมดบลัฟ (Hold Priority)'
                    : 'ไม่มีการ์ดตอบโต้ที่ใช้ได้'}
            </span>

            {eligibleReactCards.map(card => (
              <button
                key={card.instanceId}
                type="button"
                onClick={() => onPlayReactCard(card)}
                className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-amber-300/70 bg-gradient-to-b from-amber-400 to-amber-500 px-3 py-1 text-xs font-bold text-slate-950 shadow-sm transition hover:from-amber-300 hover:to-amber-400 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>ร่าย {card.nameOverride ?? card.card.name}</span>
              </button>
            ))}

            {reactiveAbilities.map(({ card, ability }) => (
              <button
                key={`${card.instanceId}-${ability.abilityIndex}`}
                type="button"
                onClick={() => onActivateAbility(card, ability)}
                className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-emerald-300/70 bg-gradient-to-b from-emerald-400 to-emerald-500 px-3 py-1 text-xs font-bold text-slate-950 shadow-sm transition hover:from-emerald-300 hover:to-emerald-400 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>ใช้ {card.nameOverride ?? card.card.name}</span>
              </button>
            ))}

            {combatKeywordHelpers.map(({ avatar, keyword }) => (
              <button
                key={`${avatar.instanceId}-${keyword}`}
                type="button"
                onClick={() => onUseCombatKeyword?.(avatar, keyword)}
                className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-cyan-300/70 bg-gradient-to-b from-cyan-400 to-cyan-500 px-3 py-1 text-xs font-bold text-slate-950 shadow-sm transition hover:from-cyan-300 hover:to-cyan-400 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Swords className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>ใช้ {keyword}: {avatar.nameOverride ?? avatar.card.name}</span>
              </button>
            ))}

            {hasBodyguardOrShield && reactiveAbilities.length === 0 && (
              <span className="inline-flex items-center gap-1 rounded-md border border-emerald-400/40 bg-emerald-500/15 px-2 py-1 text-[11px] font-semibold text-emerald-200">
                <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                <span>โล่มนุษย์ / ป้องกันพร้อมทำงาน</span>
              </span>
            )}

            {passedRoot && (
              <span className="rounded-md border border-amber-400/30 bg-amber-950/70 px-2 py-0.5 text-[11px] text-amber-200/90">
                ตอบโต้ได้เฉพาะการ์ดที่เพิ่งสั่งใช้ล่าสุด
              </span>
            )}
          </div>
        )}

        {/* Bottom Row: Chain Stack (only shown when chain has items, or compact root badge) */}
        {chain.length > 0 && (
          <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
            <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              ลำดับออกผล (ขวา→ซ้าย):
            </span>
            <ol aria-label="ลำดับ Chain จากใบแรกไปใบล่าสุด" className="flex items-center gap-1.5">
              <li className="shrink-0 rounded-md border border-slate-600/70 bg-slate-900/90 px-2 py-1 text-[11px] text-slate-300">
                {presentation.badge}
              </li>
              {chain.map((entry, index) => {
                const desc = describeChainEntry(entry, gameState);
                const key = entry.entryType === 'REACT_MAGIC' ? `${entry.sourceCard.instanceId}-${index}` : `${entry.triggerId}-${index}`;
                return (
                  <React.Fragment key={key}>
                    <ArrowLeft className="h-3 w-3 shrink-0 text-amber-400/70" aria-hidden="true" />
                    <li
                      className={`shrink-0 rounded-md border px-2.5 py-1 text-[11px] font-semibold ${
                        desc.cancelled
                          ? 'border-slate-600 bg-slate-900/80 text-slate-400 line-through'
                          : 'border-amber-400/50 bg-amber-500/15 text-amber-100'
                      }`}
                    >
                      <span className="mr-1 text-[10px] text-amber-300/80">#{index + 1}</span>
                      <span>{desc.kindLabel}: {desc.cardName}</span>
                      {desc.cancelled && <span className="ml-1 text-rose-300 no-underline">(ยกเลิก)</span>}
                    </li>
                  </React.Fragment>
                );
              })}
            </ol>
          </div>
        )}
      </div>
    </section>
  );
};
