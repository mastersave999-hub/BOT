'use client';

import React, { useMemo } from 'react';
import type { Card } from '../../engine/types';
import { analyzeDeckBalance } from '../../engine/deckAnalytics';
import { BarChart3 } from 'lucide-react';

interface DeckAnalyticsPanelProps {
  mainDeck: Card[];
  lifeDeck: Card[];
}

const COLOR_DOT_STYLES: Record<string, string> = {
  'แดง': 'bg-rose-500',
  'ฟ้า': 'bg-sky-400',
  'เขียว': 'bg-emerald-400',
  'ม่วง': 'bg-violet-400',
  'ไร้สี': 'bg-slate-400',
};

export const DeckAnalyticsPanel: React.FC<DeckAnalyticsPanelProps> = ({ mainDeck, lifeDeck }) => {
  const analytics = useMemo(() => analyzeDeckBalance(mainDeck, lifeDeck), [mainDeck, lifeDeck]);

  return (
    <section
      aria-label="กราฟความสมดุลเด็ค"
      className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/80 p-3 text-xs font-kanit"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
        <h3 className="flex items-center gap-1.5 font-bold text-amber-300">
          <BarChart3 className="h-4 w-4 shrink-0" aria-hidden="true" />
          กราฟความสมดุลเด็ค
        </h3>
        <div className="flex items-center gap-2 text-[11px] text-slate-400 tabular-nums font-mono">
          <span>Cost เฉลี่ย {analytics.avgCost}</span>
          <span aria-hidden="true">·</span>
          <span>PWR เฉลี่ย {analytics.avgAvatarPower}</span>
          <span aria-hidden="true">·</span>
          <span>Only#1 {analytics.onlyOneCount}/1</span>
        </div>
      </div>

      {/* Cost Curve Histogram */}
      <div>
        <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-400">
          <span>การกระจายค่าร่าย (Cost Curve)</span>
          <span className="font-mono tabular-nums text-slate-300">รวม {analytics.mainCount}/50 ใบ</span>
        </div>
        <div className="grid grid-cols-7 items-end gap-1.5 rounded-lg border border-slate-800/80 bg-slate-950/75 px-2.5 pb-2 pt-3">
          {analytics.costBuckets.map((bucket) => {
            const heightPct = bucket.count === 0 ? 4 : Math.max(14, Math.round((bucket.count / analytics.maxCostBucketCount) * 100));
            return (
              <div key={bucket.label} className="flex flex-col items-center gap-1">
                <span className="font-mono text-[10px] font-bold tabular-nums text-amber-300">
                  {bucket.count}
                </span>
                <div className="flex h-14 w-full items-end justify-center">
                  <div
                    className={`w-full max-w-[1.5rem] rounded-t transition-all duration-200 ${
                      bucket.count > 0 ? 'bg-gradient-to-t from-amber-600 to-amber-400' : 'bg-slate-800'
                    }`}
                    style={{ height: `${heightPct}%` }}
                    title={`Cost ${bucket.label}: ${bucket.count} ใบ (${bucket.percent}%)`}
                  />
                </div>
                <span className="font-mono text-[10px] tabular-nums text-slate-400">{bucket.label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Type & GEM Distribution */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-slate-800/80 bg-slate-950/70 p-2.5 space-y-1.5">
          <span className="block text-[11px] font-semibold text-slate-300">สัดส่วนประเภทการ์ด</span>
          <div className="flex items-center justify-between text-[11px] tabular-nums font-mono text-slate-200">
            <span>Avatar {analytics.typeCounts.Avatar}</span>
            <span className="text-slate-600">·</span>
            <span>Magic {analytics.typeCounts.Magic}</span>
            <span className="text-slate-600">·</span>
            <span>Construct {analytics.typeCounts.Construct}</span>
          </div>
          {analytics.mainCount > 0 && (
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="bg-amber-400"
                style={{ width: `${(analytics.typeCounts.Avatar / analytics.mainCount) * 100}%` }}
              />
              <div
                className="bg-violet-400"
                style={{ width: `${(analytics.typeCounts.Magic / analytics.mainCount) * 100}%` }}
              />
              <div
                className="bg-emerald-400"
                style={{ width: `${(analytics.typeCounts.Construct / analytics.mainCount) * 100}%` }}
              />
            </div>
          )}
        </div>

        <div className="rounded-lg border border-slate-800/80 bg-slate-950/70 p-2.5 space-y-1.5">
          <span className="block text-[11px] font-semibold text-slate-300">ค่าเจมสำหรับจ่าย (GEM Supply)</span>
          <div className="flex items-center justify-between text-[11px] tabular-nums font-mono text-slate-200">
            <span className={analytics.gemBreakdown.gem0 > 14 ? 'text-rose-300' : 'text-slate-300'}>
              GEM 0: {analytics.gemBreakdown.gem0}
            </span>
            <span className="text-slate-600">·</span>
            <span className="text-emerald-300">GEM 1: {analytics.gemBreakdown.gem1}</span>
            <span className="text-slate-600">·</span>
            <span className="text-sky-300">GEM 2+: {analytics.gemBreakdown.gem2Plus}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-400 tabular-nums">
            {analytics.colorBreakdown.map((col) => (
              <span key={col.color} className="flex items-center gap-1">
                <span className={`h-2 w-2 rounded-full ${COLOR_DOT_STYLES[col.color] ?? 'bg-slate-400'}`} />
                <span>{col.color} {col.total} (GEM {col.gemProviders})</span>
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Balance Advice */}
      <div className="rounded-lg border border-slate-800/80 bg-slate-950/50 px-3 py-2 text-[11px] leading-relaxed text-slate-300 space-y-1">
        {analytics.advice.map((tip, idx) => (
          <p key={idx}>{tip}</p>
        ))}
      </div>
    </section>
  );
};
