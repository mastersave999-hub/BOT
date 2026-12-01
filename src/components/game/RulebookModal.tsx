'use client';

import React, { useMemo, useState } from 'react';
import { BookOpen, Search, X } from 'lucide-react';
import { KEYWORD_GLOSSARY, RULEBOOK_SECTIONS } from '../../engine/rulebookData';
import { useDialogA11y } from '../ui/useDialogA11y';

interface RulebookModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: 'RULES' | 'KEYWORDS';
}

export const RulebookModal: React.FC<RulebookModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'RULES',
}) => {
  const [activeTab, setActiveTab] = useState<'RULES' | 'KEYWORDS'>(initialTab);
  const [keywordQuery, setKeywordQuery] = useState('');
  const dialogRef = useDialogA11y({ isOpen, onClose });

  const filteredKeywords = useMemo(() => {
    const q = keywordQuery.trim().toLowerCase();
    if (!q) return KEYWORD_GLOSSARY;
    return KEYWORD_GLOSSARY.filter(
      (entry) =>
        entry.keyword.toLowerCase().includes(q) ||
        entry.tag.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q),
    );
  }, [keywordQuery]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="คู่มือกติกา Battle of Talingchan เวอร์ชัน 3.2"
      onClick={onClose}
      className="fixed inset-0 z-[75] flex items-center justify-center bg-slate-950/85 p-3 sm:p-5 safe-top safe-bottom backdrop-blur-sm font-kanit"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="bot-modal-in flex max-h-[88dvh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-amber-500/40 bg-slate-900 shadow-2xl outline-none"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-800 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <BookOpen className="h-5 w-5 shrink-0 text-amber-400" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="truncate text-base font-bold text-amber-300">
                คู่มือกติกาฉบับพกพา
              </h2>
              <p className="text-[11px] text-slate-400">
                Rule Book Ver. 3.2 · กติกาอัดมั่ว 3–4 คน
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดคู่มือกติกา"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-800 text-slate-300 transition hover:bg-slate-700 hover:text-white"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </header>

        <div className="flex shrink-0 items-center gap-2 border-b border-slate-800 bg-slate-950/60 px-4 py-2 sm:px-6">
          <div role="tablist" aria-label="หมวดหมู่คู่มือกติกา" className="flex rounded-lg bg-slate-900 p-1 border border-slate-800">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'RULES'}
              onClick={() => setActiveTab('RULES')}
              className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-bold transition ${
                activeTab === 'RULES'
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              โครงสร้างกติกา
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'KEYWORDS'}
              onClick={() => setActiveTab('KEYWORDS')}
              className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-bold transition ${
                activeTab === 'KEYWORDS'
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              พจนานุกรมคีย์เวิร์ด ({KEYWORD_GLOSSARY.length})
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          {activeTab === 'RULES' ? (
            <div className="space-y-5">
              {RULEBOOK_SECTIONS.map((section) => (
                <section
                  key={section.id}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-800/80 pb-2">
                    <h3 className="text-sm font-bold text-amber-300">{section.title}</h3>
                    <span className="text-[11px] text-slate-400">{section.subtitle}</span>
                  </div>
                  <ul className="space-y-2 text-xs leading-relaxed text-slate-200">
                    {section.bullets.map((bullet, idx) => (
                      <li key={idx} className="flex items-start gap-2">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400/80" aria-hidden="true" />
                        <span>{bullet}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
                <input
                  type="text"
                  value={keywordQuery}
                  onChange={(e) => setKeywordQuery(e.target.value)}
                  aria-label="ค้นหาคีย์เวิร์ดในพจนานุกรม"
                  placeholder="ค้นหาคีย์เวิร์ด เช่น จุติ, ลูกฮึด, เตะไข่, โล่มนุษย์..."
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-4 text-xs text-slate-100 placeholder:text-slate-400 focus:border-amber-500"
                />
              </div>

              {filteredKeywords.length === 0 ? (
                <p className="py-10 text-center text-xs text-slate-400">
                  ไม่พบคีย์เวิร์ดที่ตรงกับ &ldquo;{keywordQuery}&rdquo;
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {filteredKeywords.map((item) => (
                    <article
                      key={item.keyword}
                      className="rounded-xl border border-slate-800 bg-slate-950/75 p-3 space-y-1"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-xs font-bold text-amber-300">{item.keyword}</h3>
                        <span className="text-[11px] text-slate-400">{item.tag}</span>
                      </div>
                      <p className="text-xs leading-relaxed text-slate-300">{item.description}</p>
                    </article>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
