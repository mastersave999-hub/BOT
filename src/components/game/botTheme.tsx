'use client';

import React from 'react';
import type { Card, CardInstance } from '../../engine/types';
import { classifyCard, type CardClassification } from '../../engine/hybridMode';
import {
  resolveCardUiExecutionStatus,
  type CardUiExecutionStatus
} from '../../engine/ai/verifiedStaticAsts';

export type { CardUiExecutionStatus };

/**
 * Shared Battle of Talingchan tabletop theme primitives.
 *
 * Visual identity rules (Phase 6 + Phase 13.1):
 * - Flat 2D tabletop with restrained depth; gold (amber) trim and crimson accents only.
 * - Badges reflect Tier 1 `classifyCard()` AND Tier 2 `AUTO_VERIFIED` static AST certification.
 * - Badges stay compact so original card artwork and Thai text are never obscured.
 */

const classificationCache = new Map<string, CardClassification>();
const executionStatusCache = new Map<string, CardUiExecutionStatus>();

/** Memoized classifyCard(): keyed by printId and effect text to never serve stale status. */
export function getCardClassification(card: Card): CardClassification {
  const key = `${card.printId}::${card.mainEffect ?? ''}`;
  const cached = classificationCache.get(key);
  if (cached) return cached;
  const classification = classifyCard(card);
  classificationCache.set(key, classification);
  return classification;
}

/** Unified UI execution status across Tier 1 Engine and Tier 2 Static AUTO_VERIFIED ASTs. */
export function getCardExecutionStatus(card: Card): CardUiExecutionStatus {
  const key = `${card.printId}::${card.mainEffect ?? ''}`;
  const cached = executionStatusCache.get(key);
  if (cached) return cached;
  const status = resolveCardUiExecutionStatus(card);
  executionStatusCache.set(key, status);
  return status;
}

export function instanceClassification(instance: CardInstance): CardClassification {
  return getCardClassification(instance.card);
}

interface ClassificationBadgeProps {
  card: Card;
  /** `sm` fits on board cards; `md` for hand/inspector/deck builder rows. */
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * Compact AUTO / MANUAL resolution badge.
 * AUTO  = VERIFIED_WORKING (Tier 1) or AUTO_VERIFIED (Tier 2 Static AST 0ms)
 * MANUAL = UNSUPPORTED / AMBIGUOUS (opens the Anti-Cheat Manual Fallback when played)
 */
export const ClassificationBadge: React.FC<ClassificationBadgeProps> = ({ card, size = 'sm', className = '' }) => {
  const { tier, label, reason } = getCardExecutionStatus(card);
  const title = tier === 'ENGINE_VERIFIED'
    ? 'AUTO — เอนจินแก้ผลการ์ดนี้ได้ครบถ้วนโดยอัตโนมัติ'
    : tier === 'AUTO_VERIFIED'
      ? 'AUTO (Verified) — ผ่านการรับรอง Static AST 0ms แก้ผลอัตโนมัติครบถ้วนตาม Rule Book 3.2'
      : `MANUAL — ${reason ?? 'ต้องใช้ช่องทางจัดการด้วยมือ (Manual Fallback)'}`;
  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center justify-center rounded-sm border font-black tracking-widest ${
        size === 'sm' ? 'px-1 py-px text-[7px] leading-none' : 'px-1.5 py-0.5 text-[9px] leading-none'
      } ${
        tier === 'ENGINE_VERIFIED'
          ? 'border-emerald-400/70 bg-emerald-950/90 text-emerald-300 shadow-[0_0_0_1px_rgba(251,191,36,0.25)]'
          : tier === 'AUTO_VERIFIED'
            ? 'border-emerald-400/75 bg-emerald-950/90 text-emerald-200 shadow-[0_0_0_1px_rgba(56,189,248,0.28)]'
            : 'border-amber-400/80 bg-red-950/90 text-amber-300'
      } ${className}`}
    >
      {label}
    </span>
  );
};

/**
 * Tiny A/M corner tag (max 14px tall) for card faces. Shows only the resolution
 * class letter so 90%+ of the artwork, Cost/GEM, title and PWR badge stay
 * unobstructed; the full AUTO/MANUAL explanation lives in the Card Inspector.
 */
export const ClassificationDot: React.FC<{ card: Card; className?: string }> = ({ card, className = '' }) => {
  const { tier, isAuto, label, shortLabel, reason } = getCardExecutionStatus(card);
  const title = tier === 'ENGINE_VERIFIED'
    ? 'AUTO — เอนจินแก้ผลการ์ดนี้ได้ครบถ้วนโดยอัตโนมัติ'
    : tier === 'AUTO_VERIFIED'
      ? 'AUTO (Verified) — ผ่านการรับรอง Static AST 0ms แก้ผลอัตโนมัติครบถ้วนตาม Rule Book 3.2'
      : `MANUAL — ${reason ?? 'ต้องใช้ช่องทางจัดการด้วยมือ (Manual Fallback)'}`;
  return (
    <span
      title={title}
      aria-label={label}
      className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border text-[8px] font-black leading-none ${
        isAuto
          ? 'border-emerald-400/80 bg-emerald-950/90 text-emerald-300'
          : 'border-amber-400/90 bg-red-950/90 text-amber-300'
      } ${className}`}
    >
      {shortLabel}
    </span>
  );
};

/** Thin gold divider with a restrained Thai ornamental diamond motif. */
export const OrnamentDivider: React.FC<{ className?: string; label?: string }> = ({ className = '', label }) => (
  <div className={`flex items-center gap-2 ${className}`} aria-hidden="true">
    <span className="bot-gold-line h-px flex-1" />
    <span className="bot-ornament-diamond" />
    {label ? <span className="text-[9px] font-bold tracking-[0.2em] text-amber-400/80">{label}</span> : null}
    <span className="bot-ornament-diamond" />
    <span className="bot-gold-line h-px flex-1" />
  </div>
);

/** Official card back artwork (Battle of Talingchan — hand-inked pylon emblem). */
export const CARD_BACK_SRC = '/images/card-back.png';

interface CardBackProps {
  /** Fills its parent when left empty; pass sizing classes for standalone use. */
  className?: string;
}

/**
 * The one true card back. Every face-down card in the game renders through this
 * component so the hidden-information surface stays visually consistent
 * (deck piles, LIFE tiles, opponent hands, face-down board cards).
 */
export const CardBack: React.FC<CardBackProps> = ({ className = '' }) => (
  <span
    aria-hidden="true"
    className={`block [contain:paint] overflow-hidden rounded-[inherit] border border-amber-500/30 bg-black shadow-[inset_0_0_0_1px_rgba(251,191,36,0.12),0_2px_6px_rgba(0,0,0,0.55)] ${className}`}
  >
    <img
      src={CARD_BACK_SRC}
      alt=""
      draggable={false}
      loading="lazy"
      className="h-full w-full object-cover"
    />
    {/* Restrained sheen so stacks read as physical cards, not flat images. */}
    <span className="pointer-events-none absolute inset-0 bg-gradient-to-br from-white/10 via-transparent to-black/45" />
  </span>
);

/** Standard gold-trimmed zone frame used across the playmat. */
export const zoneFrameClass =
  'rounded-xl border border-amber-500/25 bg-slate-950/70 shadow-[inset_0_1px_0_rgba(251,191,36,0.08),0_2px_6px_rgba(0,0,0,0.45)]';

export const zoneTitleClass = 'text-[10px] font-bold tracking-wide text-amber-300/90';
