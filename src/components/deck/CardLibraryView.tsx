'use client';

import React, { useMemo, useState } from 'react';
import { ArrowLeft, BookOpen, Search, Sparkles } from 'lucide-react';
import allCardsData from '../../../cards_clean.json';
import type { Card, CardInstance } from '../../engine/types';
import { CardDetailModal } from '../game/CardDetailModal';
import { ClassificationBadge, getCardClassification } from '../game/botTheme';

interface CardLibraryViewProps {
  onBack: () => void;
  onOpenRulebook: () => void;
}

type SortOption = 'DEFAULT' | 'COST_ASC' | 'COST_DESC' | 'POWER_DESC' | 'NAME';

const CARD_TYPES = ['ALL', 'Avatar', 'Magic', 'Construct', 'Life'] as const;
const CARD_COLORS = ['ALL', 'แดง', 'ฟ้า', 'เขียว', 'ม่วง', 'ไร้สี'] as const;
const COST_FILTERS = ['ALL', '0', '1', '2', '3', '4+'] as const;

export const CardLibraryView: React.FC<CardLibraryViewProps> = ({
  onBack,
  onOpenRulebook,
}) => {
  const allCards = allCardsData as Card[];
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedType, setSelectedType] = useState<(typeof CARD_TYPES)[number]>('ALL');
  const [selectedColor, setSelectedColor] = useState<(typeof CARD_COLORS)[number]>('ALL');
  const [costFilter, setCostFilter] = useState<(typeof COST_FILTERS)[number]>('ALL');
  const [supportFilter, setSupportFilter] = useState<'ALL' | 'AUTO' | 'MANUAL'>('ALL');
  const [sortBy, setSortBy] = useState<SortOption>('DEFAULT');
  const [displayLimit, setDisplayLimit] = useState(60);
  const [inspectedCard, setInspectedCard] = useState<CardInstance | null>(null);

  const filteredCards = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = allCards.filter((card) => {
      if (q) {
        const matchesQuery =
          card.name.toLowerCase().includes(q) ||
          card.printId.toLowerCase().includes(q) ||
          (card.symbol ?? '').toLowerCase().includes(q) ||
          (card.mainEffect ?? '').toLowerCase().includes(q);
        if (!matchesQuery) return false;
      }
      if (selectedType !== 'ALL' && card.type !== selectedType) return false;
      if (selectedColor !== 'ALL' && card.color !== selectedColor) return false;
      if (costFilter !== 'ALL') {
        if (card.type === 'Magic') return false;
        const c = card.cost ?? 0;
        if (costFilter === '4+' ? c < 4 : c !== Number(costFilter)) return false;
      }
      if (supportFilter !== 'ALL') {
        const status = getCardClassification(card).status;
        if (supportFilter === 'AUTO' && status !== 'VERIFIED_WORKING') return false;
        if (supportFilter === 'MANUAL' && status === 'VERIFIED_WORKING') return false;
      }
      return true;
    });

    if (sortBy === 'DEFAULT') return list;
    const sorted = [...list];
    if (sortBy === 'COST_ASC') {
      sorted.sort((a, b) => {
        if (a.type === 'Magic' && b.type !== 'Magic') return 1;
        if (b.type === 'Magic' && a.type !== 'Magic') return -1;
        return (a.cost ?? 0) - (b.cost ?? 0);
      });
    } else if (sortBy === 'COST_DESC') {
      sorted.sort((a, b) => {
        if (a.type === 'Magic' && b.type !== 'Magic') return 1;
        if (b.type === 'Magic' && a.type !== 'Magic') return -1;
        return (b.cost ?? 0) - (a.cost ?? 0);
      });
    } else if (sortBy === 'POWER_DESC') sorted.sort((a, b) => (b.power ?? 0) - (a.power ?? 0));
    else if (sortBy === 'NAME') sorted.sort((a, b) => a.name.localeCompare(b.name, 'th'));
    return sorted;
  }, [allCards, searchTerm, selectedType, selectedColor, costFilter, supportFilter, sortBy]);

  const visibleCards = useMemo(
    () => filteredCards.slice(0, displayLimit),
    [filteredCards, displayLimit],
  );

  const openInspector = (card: Card, index: number) => {
    setInspectedCard({
      instanceId: `library-${card.printId}-${index}`,
      card,
      ownerId: 'library',
      controllerId: 'library',
      isFaceUp: true,
      isRested: false,
      attachedInstances: [],
      layerModifiers: [],
    });
  };

  return (
    <div className="flex h-[100dvh] w-full flex-col bg-slate-950 text-slate-100 font-kanit overflow-hidden">
      <header className="safe-top flex shrink-0 items-center justify-between gap-4 border-b border-amber-500/20 bg-slate-900 px-4 pb-3 sm:px-6">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="flex min-h-10 items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-slate-700 whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>หน้าแรก</span>
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-bold text-amber-300 sm:text-base">
              คลังการ์ดศึกตลิ่งชัน
            </h1>
            <p className="text-[11px] text-slate-400 tabular-nums">
              พบ {filteredCards.length} จาก {allCards.length} ใบ
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onOpenRulebook}
          className="flex min-h-10 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-slate-950 px-3 py-1.5 text-xs font-bold text-amber-300 transition hover:bg-amber-500 hover:text-slate-950 whitespace-nowrap shrink-0"
        >
          <BookOpen className="h-4 w-4" aria-hidden="true" />
          <span>คู่มือกติกา v3.2</span>
        </button>
      </header>

      {/* Filter Bar */}
      <section className="shrink-0 space-y-2.5 border-b border-slate-800 bg-slate-900/60 px-4 py-3 sm:px-6">
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setDisplayLimit(60);
              }}
              aria-label="ค้นหาการ์ดในคลัง"
              placeholder="ค้นหาชื่อการ์ด, รหัส (เช่น BT01-001), หมวด Symbol หรือข้อความเอฟเฟกต์..."
              className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2 pl-9 pr-4 text-xs text-slate-100 placeholder:text-slate-400 focus:border-amber-500"
            />
          </div>
          <select
            aria-label="เรียงลำดับการ์ด"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortOption)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200 focus:border-amber-500"
          >
            <option value="DEFAULT">เรียงตามรหัสชุดการ์ด</option>
            <option value="COST_ASC">Cost น้อย → มาก</option>
            <option value="COST_DESC">Cost มาก → น้อย</option>
            <option value="POWER_DESC">POWER สูงสุดก่อน</option>
            <option value="NAME">เรียงตามชื่อ ก–ฮ</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            {CARD_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => {
                  setSelectedType(type);
                  setDisplayLimit(60);
                }}
                className={`whitespace-nowrap rounded-md px-2.5 py-1 font-semibold transition ${
                  selectedType === type
                    ? 'bg-amber-500 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {type === 'ALL' ? 'ทุกประเภท' : type}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            {CARD_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                onClick={() => {
                  setSelectedColor(color);
                  setDisplayLimit(60);
                }}
                className={`whitespace-nowrap rounded-md px-2.5 py-1 font-semibold transition ${
                  selectedColor === color
                    ? 'bg-amber-500 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {color === 'ALL' ? 'ทุกสี' : color}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            {COST_FILTERS.map((cost) => (
              <button
                key={cost}
                type="button"
                onClick={() => {
                  setCostFilter(cost);
                  setDisplayLimit(60);
                }}
                className={`whitespace-nowrap rounded-md px-2 py-1 font-mono font-semibold tabular-nums transition ${
                  costFilter === cost
                    ? 'bg-emerald-500 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {cost === 'ALL' ? 'ทุก Cost' : `Cost ${cost}`}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            {(['ALL', 'AUTO', 'MANUAL'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  setSupportFilter(mode);
                  setDisplayLimit(60);
                }}
                className={`whitespace-nowrap rounded-md px-2.5 py-1 font-semibold transition ${
                  supportFilter === mode
                    ? 'bg-sky-400 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {mode === 'ALL' ? 'ทุกเอ็นจิน' : mode}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Card Grid */}
      <main className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        {visibleCards.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-slate-400">
            <Sparkles className="h-8 w-8 text-slate-600" aria-hidden="true" />
            <p className="text-sm font-semibold text-slate-300">ไม่พบการ์ดที่ตรงกับตัวกรอง</p>
            <p className="text-xs text-slate-500">ลองล้างคำค้นหาหรือเปลี่ยนหมวดสีและประเภทดูอีกครั้ง</p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
              {visibleCards.map((card, idx) => (
                <button
                  key={`${card.printId}-${card.color}-${card.rarity}-${idx}`}
                  type="button"
                  onClick={() => openInspector(card, idx)}
                  className="group flex flex-col overflow-hidden rounded-xl border border-slate-800 bg-slate-900 text-left transition hover:border-amber-500/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                >
                  <div className="relative aspect-[3/4] w-full overflow-hidden bg-slate-950">
                    <img
                      src={card.imageUrl}
                      alt={card.name}
                      referrerPolicy="no-referrer"
                      crossOrigin="anonymous"
                      loading="lazy"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                      className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                    />
                    <span className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-slate-950/85 px-1.5 py-0.5 font-mono text-[10px] font-bold tabular-nums text-amber-300">
                      {card.printId}
                    </span>
                    <div className="pointer-events-none absolute right-1.5 top-1.5">
                      <ClassificationBadge card={card} size="sm" />
                    </div>
                  </div>
                  <div className="space-y-1 p-2">
                    <p className="truncate text-xs font-bold text-slate-100">{card.name}</p>
                    <p className="truncate text-[10px] text-slate-400 tabular-nums">
                      {card.type} · {card.color}
                      {card.type === 'Magic'
                        ? ` · GEM ${card.gem ?? 0}`
                        : ` · Cost ${card.cost ?? 0} · GEM ${card.gem ?? 0}`}
                      {card.power ? ` · PWR ${card.power}` : ''}
                    </p>
                  </div>
                </button>
              ))}
            </div>

            {visibleCards.length < filteredCards.length && (
              <div className="mt-6 flex justify-center">
                <button
                  type="button"
                  onClick={() => setDisplayLimit((prev) => prev + 60)}
                  className="rounded-xl border border-slate-700 bg-slate-800 px-6 py-2.5 text-xs font-bold text-amber-300 transition hover:bg-slate-700"
                >
                  แสดงเพิ่มอีก 60 ใบ ({visibleCards.length} / {filteredCards.length})
                </button>
              </div>
            )}
          </>
        )}
      </main>

      <CardDetailModal
        cardInstance={inspectedCard}
        onClose={() => setInspectedCard(null)}
      />
    </div>
  );
};
