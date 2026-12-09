'use client';

import React from 'react';

/**
 * Lightweight inline SVG hand-drawn marker & colored-pencil overlays for the
 * Dark Marker Playmat Skin. Every decorative element is strictly
 * `pointer-events-none` and `aria-hidden="true"` so zero touch, click, or drag
 * boundaries are ever altered.
 */

export type SketchZoneVariant = 'construct' | 'land' | 'life' | 'avatar' | 'magic' | 'deck';

const BORDER_STROKE: Record<SketchZoneVariant, { outer: string; inner: string }> = {
  construct: { outer: '#facc15', inner: '#090b0f' },
  land: { outer: '#7dd3fc', inner: '#090b0f' },
  life: { outer: '#93c5fd', inner: '#090b0f' },
  avatar: { outer: '#f87171', inner: '#090b0f' },
  magic: { outer: '#60a5fa', inner: '#090b0f' },
  deck: { outer: '#f1f5f9', inner: '#94a3b8' },
};

/** Hand-drawn double-pass marker outline that stretches cleanly to any zone box. */
export const SketchBorderOverlay: React.FC<{ variant: SketchZoneVariant; className?: string }> = ({
  variant,
  className = '',
}) => {
  const { outer, inner } = BORDER_STROKE[variant];
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 200 100"
      preserveAspectRatio="none"
      className={`pointer-events-none absolute -inset-[2px] z-[1] h-[calc(100%+4px)] w-[calc(100%+4px)] overflow-visible ${className}`}
    >
      {/* Rough dark ink backing stroke */}
      <path
        d="M 8 3 C 58 1, 138 4, 192 2.5 C 197 2.5, 198 8, 197.5 22 C 199 48, 197 76, 198 91 C 198 96, 193 98, 186 97.5 C 132 99, 64 96.5, 11 98 C 4 98, 2 94, 2.5 84 C 1.5 58, 3.5 31, 2 11 C 2 5, 4 3, 8 3 Z"
        fill="none"
        stroke={inner}
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        opacity="0.78"
      />
      {/* Vibrant colored-pencil / chalky marker sketch pass */}
      <path
        d="M 9 3.5 C 62 2.2, 135 1.5, 191 3.5 C 196.5 3.8, 197.5 10, 196.8 25 C 198.2 52, 196.2 74, 197.2 89 C 197.2 95.5, 192 97.2, 184 96.8 C 128 98.2, 68 95.8, 12 97.2 C 5 97.2, 2.8 93, 3.2 82 C 2.2 54, 4.2 29, 2.8 11 C 2.8 6, 5 3.5, 9 3.5 Z"
        fill="none"
        stroke={outer}
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        opacity="0.92"
      />
      {/* Subtle second hand-drawn over-sketch line */}
      <path
        d="M 16 5 C 76 4.2, 140 5.4, 186 4.6 M 189 95.2 C 124 96.4, 62 94.6, 14 95.6"
        fill="none"
        stroke={outer}
        strokeWidth="1"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
        opacity="0.45"
      />
    </svg>
  );
};

/** Torn parchment paper hand-drawn title patch (CONSTRUCT / LAND / AVATAR / MAGIC). */
export const SketchParchmentBanner: React.FC<{
  label: string;
  size?: 'xs' | 'sm';
  className?: string;
}> = ({ label, size = 'sm', className = '' }) => (
  <span
    aria-hidden="true"
    className={`sketch-parchment font-sketch pointer-events-none inline-flex items-center justify-center font-bold uppercase tracking-wider leading-none whitespace-nowrap ${
      size === 'xs'
        ? 'px-2 py-0.5 text-[9px] sm:text-[10px]'
        : 'px-3 py-0.5 text-[10px] sm:px-4 sm:py-1 sm:text-xs'
    } ${className}`}
  >
    {label}
  </span>
);

/** Tiny cream/orange '?' square marker tag for the Construct zone corner. */
export const SketchConstructQuestionBadge: React.FC<{ className?: string }> = ({ className = '' }) => (
  <span
    aria-hidden="true"
    className={`font-sketch pointer-events-none inline-flex h-4 w-4 sm:h-5 sm:w-5 items-center justify-center rounded-[4px] border-[1.5px] border-[#0b0d12] bg-[#f4e4c1] text-[10px] sm:text-xs font-extrabold leading-none text-[#c2410c] shadow-[1.5px_1.5px_0_rgba(0,0,0,0.88)] ${className}`}
  >
    ?
  </span>
);

/** Small hand-drawn white-chalk mountain outline for the LAND zone. */
export const SketchLandMountainIcon: React.FC<{ className?: string }> = ({ className = '' }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 42 24"
    className={`pointer-events-none h-4 w-7 sm:h-5 sm:w-9 ${className}`}
  >
    <path
      d="M 3 21 L 13 6 L 19 13 L 26 3 L 39 21 Z"
      fill="rgba(14, 17, 22, 0.72)"
      stroke="#f8fafc"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M 10.5 10.5 L 13.5 11.5 L 16 9.5 M 22.5 8 L 26 9.5 L 29.5 7.5"
      fill="none"
      stroke="#f8fafc"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity="0.85"
    />
  </svg>
);

/** Swirling purple/violet hand-drawn nebula + scribbles + winged dice doodle for DARK DIMENSION / มิติมืด. */
export const SketchVoidNebula: React.FC<{ className?: string }> = ({ className = '' }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 240 110"
    preserveAspectRatio="none"
    className={`sketch-void-nebula-anim pointer-events-none absolute -inset-1 z-0 h-[calc(100%+8px)] w-[calc(100%+8px)] overflow-visible ${className}`}
  >
    <defs>
      <radialGradient id="bot-void-nebula-grad" cx="50%" cy="50%" r="54%">
        <stop offset="0%" stopColor="#3b0764" stopOpacity="0.95" />
        <stop offset="48%" stopColor="#6b21a8" stopOpacity="0.72" />
        <stop offset="78%" stopColor="#9333ea" stopOpacity="0.34" />
        <stop offset="100%" stopColor="#0E1116" stopOpacity="0" />
      </radialGradient>
    </defs>
    {/* Organic hand-painted violet cloud */}
    <path
      d="M 22 24 C 46 6, 94 10, 128 8 C 166 6, 206 12, 222 30 C 236 46, 234 74, 214 90 C 190 108, 146 102, 114 104 C 74 106, 30 102, 16 82 C 4 64, 4 38, 22 24 Z"
      fill="url(#bot-void-nebula-grad)"
    />
    {/* Rough marker swirl arcs */}
    <g className="sketch-void-swirl-anim">
      <path
        d="M 28 32 C 52 14, 102 15, 138 14 C 176 13, 210 22, 218 44"
        fill="none"
        stroke="#c084fc"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray="10 6 4 5"
        opacity="0.58"
      />
      <path
        d="M 212 76 C 188 96, 136 96, 92 94 C 54 92, 24 84, 18 62"
        fill="none"
        stroke="#a855f7"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray="12 5 3 6"
        opacity="0.54"
      />
    </g>
    {/* Curly marker doodle spiral — top right */}
    <path
      d="M 214 18 C 221 12, 229 18, 224 25 C 219 30, 212 24, 217 20"
      fill="none"
      stroke="#e9d5ff"
      strokeWidth="1.5"
      strokeLinecap="round"
      opacity="0.5"
    />
    {/* Curly marker doodle spiral — bottom left */}
    <path
      d="M 18 86 C 11 91, 17 99, 24 94 C 29 90, 24 83, 19 88"
      fill="none"
      stroke="#d8b4fe"
      strokeWidth="1.5"
      strokeLinecap="round"
      opacity="0.45"
    />
    {/* Tiny sketched winged dice doodle (nod to official BOT playmat) */}
    <g transform="translate(10, 12) scale(0.75)" opacity="0.42" stroke="#e9d5ff" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d="M 12 10 L 24 6 L 34 11 L 22 15 Z" />
      <path d="M 12 10 L 12 22 L 22 27 L 22 15" />
      <path d="M 34 11 L 34 22 L 22 27" />
      <circle cx="17" cy="18" r="1.2" fill="#e9d5ff" />
      <circle cx="28" cy="17" r="1.2" fill="#e9d5ff" />
      <circle cx="23" cy="10.5" r="1.1" fill="#e9d5ff" />
      {/* Mini wings */}
      <path d="M 11 14 C 5 11, 2 14, 6 18 C 3 20, 7 22, 11 20" />
      <path d="M 35 14 C 41 11, 44 14, 40 18 C 43 20, 39 22, 35 20" />
    </g>
  </svg>
);

/** White-chalk cartoon creature doodles peeking behind the LIFE cards. */
export const SketchLifeDoodles: React.FC<{ className?: string }> = ({ className = '' }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 120 220"
    preserveAspectRatio="xMidYMax slice"
    className={`pointer-events-none absolute inset-0 z-0 h-full w-full opacity-[0.34] ${className}`}
  >
    {/* Top-left goofy creature silhouette */}
    <path
      d="M 10 92 C 18 76, 38 78, 42 94 C 44 104, 34 110, 26 112 L 42 122 L 22 126 C 14 134, 8 122, 10 92 Z"
      fill="none"
      stroke="#f8fafc"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle cx="25" cy="92" r="2.2" fill="#f8fafc" />
    {/* Right peeking rabbit/spirit doodle */}
    <path
      d="M 86 84 C 82 62, 92 54, 96 74 C 102 58, 112 64, 104 86 C 110 100, 104 124, 94 126 C 84 124, 80 102, 86 84 Z"
      fill="none"
      stroke="#f8fafc"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle cx="92" cy="94" r="1.8" fill="#f8fafc" />
    <circle cx="99" cy="94" r="1.8" fill="#f8fafc" />
    <path d="M 93 102 Q 96 105 99 102" fill="none" stroke="#f8fafc" strokeWidth="1.8" strokeLinecap="round" />
    {/* Bottom playful floating ghost/bunny peeking above caution tape */}
    <path
      d="M 44 198 C 44 176, 62 170, 74 178 C 80 160, 92 162, 88 180 C 98 168, 106 176, 94 190 C 98 202, 86 212, 68 210 C 52 212, 42 206, 44 198 Z"
      fill="none"
      stroke="#f8fafc"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle cx="64" cy="188" r="2" fill="#f8fafc" />
    <circle cx="75" cy="189" r="2" fill="#f8fafc" />
    <path d="M 10 166 Q 22 158 34 166 T 58 166" fill="none" stroke="#e0f2fe" strokeWidth="1.8" strokeLinecap="round" opacity="0.65" />
  </svg>
);

/** White-chalk sketched star, wrench, and curved-arrow flourishes on the left edge of MAGIC. */
export const SketchMagicFlourishes: React.FC<{ className?: string }> = ({ className = '' }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 36 86"
    className={`pointer-events-none absolute left-1 top-1/2 z-[1] h-[82%] max-h-[76px] w-5 sm:w-6 -translate-y-1/2 opacity-80 ${className}`}
  >
    {/* 4-point hand-drawn sparkle star */}
    <path
      d="M 16 4 Q 17 13 26 14 Q 17 15 16 24 Q 15 15 6 14 Q 15 13 16 4 Z"
      fill="rgba(14, 17, 22, 0.55)"
      stroke="#f8fafc"
      strokeWidth="2.1"
      strokeLinejoin="round"
    />
    {/* Hand-drawn wrench doodle */}
    <path
      d="M 12 34 C 9 37, 9 43, 13 45 L 13 55 C 13 57, 17 57, 17 55 L 17 45 C 21 43, 21 37, 18 34 L 16 38 L 14 38 Z"
      fill="rgba(14, 17, 22, 0.5)"
      stroke="#f8fafc"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    {/* Hand-drawn curved react arrow */}
    <path
      d="M 22 64 C 13 64, 9 72, 16 79 C 20 82, 25 80, 26 75 M 21 60 L 24 65 L 19 68"
      fill="none"
      stroke="#f8fafc"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Blazing orange-red hand-drawn flame ring framing the HELL นรก zone. */
export const SketchHellFlames: React.FC<{ active?: boolean; className?: string }> = ({
  active = false,
  className = '',
}) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 120 140"
    preserveAspectRatio="none"
    className={`${active ? 'sketch-hell-flame-active' : 'sketch-hell-flame-idle'} pointer-events-none absolute -inset-1.5 z-0 h-[calc(100%+12px)] w-[calc(100%+12px)] overflow-visible ${className}`}
  >
    <defs>
      <linearGradient id="bot-hell-flame-outer" x1="0%" y1="100%" x2="0%" y2="0%">
        <stop offset="0%" stopColor="#dc2626" stopOpacity="0.92" />
        <stop offset="55%" stopColor="#f97316" stopOpacity="0.9" />
        <stop offset="100%" stopColor="#fde047" stopOpacity="0.88" />
      </linearGradient>
    </defs>
    {/* Outer blazing flame tongue silhouette */}
    <path
      d="M 10 24 C 4 14, 16 8, 24 14 C 28 2, 42 0, 48 11 C 56 -2, 70 0, 74 12 C 84 2, 98 4, 98 16 C 110 10, 118 22, 112 34 C 120 46, 118 62, 113 74 C 120 88, 118 106, 111 118 C 116 128, 106 138, 94 134 C 82 140, 68 138, 60 134 C 48 140, 34 138, 24 133 C 12 138, 2 128, 8 116 C 2 102, 4 86, 8 72 C 2 56, 4 38, 10 24 Z"
      fill="none"
      stroke="url(#bot-hell-flame-outer)"
      strokeWidth="4.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      vectorEffect="non-scaling-stroke"
      opacity="0.92"
    />
    {/* Inner bright ember marker line */}
    <path
      d="M 14 24 C 24 15, 42 13, 60 15 C 78 13, 96 15, 106 24 C 110 48, 111 86, 106 118 C 94 128, 76 129, 60 128 C 44 129, 26 128, 14 118 C 9 86, 10 48, 14 24 Z"
      fill="none"
      stroke="#fbbf24"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      vectorEffect="non-scaling-stroke"
      opacity="0.78"
    />
  </svg>
);

/** Subtle chalky top draw arc & upper-corner chevrons for DECK กองจั่ว (positioned well clear of bottom text). */
export const SketchDeckArrows: React.FC<{ className?: string }> = ({ className = '' }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 100 100"
    preserveAspectRatio="none"
    className={`pointer-events-none absolute inset-0 z-0 h-full w-full opacity-[0.16] ${className}`}
  >
    <path
      d="M 24 10 Q 50 3 76 10"
      fill="none"
      stroke="#f8fafc"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    <path
      d="M 10 24 L 15 16 L 20 24 M 80 24 L 85 16 L 90 24"
      fill="none"
      stroke="#f8fafc"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
