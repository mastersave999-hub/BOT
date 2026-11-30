'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Card } from '../../engine/types';
import type { SavedDeck } from '../../engine/authTypes';
import type { SavedAiDeck } from '../../engine/localDeckPersistence';
import { formatDeckToText } from '../../engine/deckTextCodec';
import {
  DEFAULT_AI_DECK_NAME,
  generateRandomLegalAiDeck,
  parseAiDeckCode,
  toSavedAiDeck,
} from '../../engine/aiDeckPreset';
import {
  AlertTriangle,
  Bot,
  CheckCircle,
  ClipboardPaste,
  Info,
  RotateCcw,
  Shuffle,
  X,
} from 'lucide-react';

const PLACEHOLDER = `สุดโหด

Main Deck

4x SD01-001-SR
4x SD01-002-R
... (รวม 50 ใบ)

Life Cards

1x SD01-021-SR
1x SD01-022-R
1x SD01-023-C
1x SD01-024-SR
1x SD01-025-R`;

interface AiDeckModalProps {
  isOpen: boolean;
  catalog: Card[];
  currentAiDeck: SavedAiDeck | null;
  savedDecks: SavedDeck[];
  onApply: (deck: SavedAiDeck) => void;
  onResetDefault: () => void;
  onClose: () => void;
}

export const AiDeckModal: React.FC<AiDeckModalProps> = ({
  isOpen,
  catalog,
  currentAiDeck,
  savedDecks,
  onApply,
  onResetDefault,
  onClose,
}) => {
  const [text, setText] = useState<string>(currentAiDeck?.rawCode ?? '');
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setText(currentAiDeck?.rawCode ?? '');
    setClipboardError(null);
    const frame = requestAnimationFrame(() => textareaRef.current?.focus());
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, currentAiDeck, onClose]);

  const { parsed, canApply } = useMemo(
    () => parseAiDeckCode(text, catalog, DEFAULT_AI_DECK_NAME),
    [text, catalog],
  );

  if (!isOpen) return null;

  const hasInput = text.trim().length > 0;

  const handlePasteFromClipboard = async () => {
    setClipboardError(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      setClipboardError('เบราว์เซอร์ไม่รองรับการอ่านคลิปบอร์ดอัตโนมัติ กรุณากดวาง (Ctrl+V / วาง) ในช่องด้านล่าง');
      textareaRef.current?.focus();
      return;
    }
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip.trim()) {
        setClipboardError('ไม่พบข้อความรหัสเด็คในคลิปบอร์ด');
        return;
      }
      setText(clip);
    } catch {
      setClipboardError('ไม่ได้รับสิทธิ์อ่านคลิปบอร์ด กรุณากดวางลงในช่องด้านล่างด้วยตัวเอง');
      textareaRef.current?.focus();
    }
  };

  const handleGenerateRandomDeck = () => {
    setClipboardError(null);
    const generated = generateRandomLegalAiDeck(catalog, 'เด็ค AI สุ่มใหม่');
    if (!generated) {
      setClipboardError('ไม่สามารถสร้างเด็คสุ่มได้ในขณะนี้');
      return;
    }
    setText(generated.rawCode);
  };

  const handleUseSavedDeck = (deck: SavedDeck) => {
    setClipboardError(null);
    setText(formatDeckToText(deck.mainDeck, deck.lifeDeck, deck.name, catalog));
  };

  const handleConfirmApply = () => {
    const saved = toSavedAiDeck(parsed, text, DEFAULT_AI_DECK_NAME);
    if (!saved) return;
    onApply(saved);
    onClose();
  };

  const handleReset = () => {
    onResetDefault();
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="กำหนดรหัสเด็คให้ AI"
      onClick={onClose}
    >
      <div
        className="bot-modal-in flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-amber-500/40 bg-slate-950 shadow-2xl sm:rounded-2xl"
        onClick={event => event.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-gradient-to-r from-slate-950 via-red-950/40 to-slate-950 px-4 py-3">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-sm font-bold text-amber-400">
              <Bot className="h-4 w-4 shrink-0" aria-hidden="true" />
              กำหนดรหัสเด็คให้ AI (Quick Match)
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">
              วางรหัสเด็คชุมชน (50 Main + 5 Life) เพื่อให้ AI ใช้ดวลแทนเด็คเดิม
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดหน้าต่างตั้งค่าเด็ค AI"
            className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3 text-left">
          {/* Quick action tools */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handlePasteFromClipboard()}
              className="flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-950/40 px-2.5 py-1.5 text-[11px] font-bold text-sky-200 transition hover:bg-sky-900/60"
            >
              <ClipboardPaste className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
              วางจากคลิปบอร์ด
            </button>
            <button
              type="button"
              onClick={handleGenerateRandomDeck}
              className="flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-950/35 px-2.5 py-1.5 text-[11px] font-bold text-amber-200 transition hover:bg-amber-900/50"
            >
              <Shuffle className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
              สุ่มรหัสเด็คใหม่จากคลัง
            </button>
          </div>

          {clipboardError && (
            <p role="status" className="rounded-lg border border-amber-800/60 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200">
              {clipboardError}
            </p>
          )}

          {/* Quick-pick from user's own saved decks */}
          {savedDecks.length > 0 && (
            <div className="space-y-1">
              <p className="text-[10px] font-semibold text-slate-400">
                หรือเลือกจากเด็คที่บันทึกไว้ให้ AI ลองเล่น:
              </p>
              <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-1">
                {savedDecks.map(deck => (
                  <button
                    key={deck.id}
                    type="button"
                    onClick={() => handleUseSavedDeck(deck)}
                    className="shrink-0 rounded-full border border-slate-700 bg-slate-900/80 px-2.5 py-1 text-[10px] font-semibold text-slate-200 transition hover:border-amber-500/60 hover:text-amber-300"
                  >
                    {deck.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={text}
            onChange={event => {
              setClipboardError(null);
              setText(event.target.value);
            }}
            placeholder={PLACEHOLDER}
            rows={9}
            spellCheck={false}
            aria-label="รหัสเด็คสำหรับ AI"
            className="w-full resize-y rounded-xl border border-slate-700 bg-slate-900 px-3 py-2.5 font-mono text-[11px] leading-relaxed text-slate-200 placeholder:text-slate-600 focus:border-amber-500 focus:outline-none"
          />

          {hasInput && (
            <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="max-w-full truncate text-xs font-bold text-amber-300">
                  {parsed.deckName ?? DEFAULT_AI_DECK_NAME}
                </span>
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  parsed.counts.main === 50 ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-amber-300'
                }`}>
                  Main {parsed.counts.main}/50
                </span>
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  parsed.counts.life === 5 ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-amber-300'
                }`}>
                  Life {parsed.counts.life}/5
                </span>
              </div>

              {parsed.unknownCodes.length > 0 && (
                <ul className="space-y-1 rounded-lg border border-amber-900/60 bg-amber-950/30 p-2 text-[10px] text-amber-200">
                  {parsed.unknownCodes.map(entry => (
                    <li key={`${entry.lineNumber}-${entry.code}`} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" aria-hidden="true" />
                      <span>ไม่รู้จักรหัส &quot;{entry.code}&quot; (บรรทัด {entry.lineNumber})</span>
                    </li>
                  ))}
                </ul>
              )}

              {parsed.validation.errors.length > 0 && (
                <ul className="space-y-1 rounded-lg border border-red-900/60 bg-red-950/30 p-2 text-[10px] text-red-200">
                  {parsed.validation.errors.map((error, index) => (
                    <li key={index} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-red-400" aria-hidden="true" />
                      <span>{error}</span>
                    </li>
                  ))}
                </ul>
              )}

              {parsed.warnings.length > 0 && (
                <ul className="space-y-1 text-[10px] text-slate-400">
                  {parsed.warnings.map((warning, index) => (
                    <li key={index} className="flex items-start gap-1.5">
                      <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{warning}</span>
                    </li>
                  ))}
                </ul>
              )}

              {canApply && (
                <p
                  data-testid="ai-deck-valid-status"
                  className="flex items-center gap-1.5 text-[10px] font-semibold text-emerald-300"
                >
                  <CheckCircle className="h-3 w-3" aria-hidden="true" />
                  เด็คนี้ผ่านกติกาทางการ Ver 3.2 พร้อมให้ AI ใช้ดวลแล้ว
                </p>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-slate-800 px-4 py-3">
          {currentAiDeck && (
            <button
              type="button"
              onClick={handleReset}
              className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2.5 text-xs font-bold text-slate-300 transition hover:border-slate-500 hover:text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              ใช้เด็คค่าเริ่มต้น
            </button>
          )}
          <button
            type="button"
            disabled={!canApply}
            onClick={handleConfirmApply}
            className="flex-1 rounded-xl bg-amber-500 px-4 py-2.5 text-xs font-bold text-slate-950 shadow transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500"
          >
            ใช้เด็คนี้ให้ AI
          </button>
        </div>
      </div>
    </div>
  );
};
