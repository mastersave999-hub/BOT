'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Copy,
  Layers,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { SavedDeck } from '../../engine/authTypes';
import type { Card } from '../../engine/types';
import { validateDeck } from '../../engine/deckValidator';
import packageJson from '../../../package.json';

export interface DeckMenuViewProps {
  decks: SavedDeck[];
  activeDeckId: string | null;
  activeDeckName: string;
  starterMainDeck: Card[];
  starterLifeDeck: Card[];
  accountMessage?: string | null;
  isSignedIn: boolean;
  onBack: () => void;
  onEquipDeck: (deck: SavedDeck) => void;
  onEquipStarterDeck: () => void;
  onCreateDeck: () => void;
  onEditDeck: (deck: SavedDeck) => void;
  onDuplicateDeck: (deck: SavedDeck) => void | Promise<void>;
  onDeleteDeck: (deckId: string) => void | Promise<void>;
}

export const DeckMenuView: React.FC<DeckMenuViewProps> = ({
  decks,
  activeDeckId,
  activeDeckName,
  starterMainDeck,
  starterLifeDeck,
  accountMessage = null,
  isSignedIn,
  onBack,
  onEquipDeck,
  onEquipStarterDeck,
  onCreateDeck,
  onEditDeck,
  onDuplicateDeck,
  onDeleteDeck,
}) => {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyDeckId, setBusyDeckId] = useState<string | null>(null);

  const isStarterActive = activeDeckId === null;
  const starterValidation = validateDeck(starterMainDeck, starterLifeDeck);

  const handleDuplicate = async (deck: SavedDeck) => {
    setBusyDeckId(deck.id);
    try {
      await onDuplicateDeck(deck);
    } finally {
      setBusyDeckId(null);
    }
  };

  const handleDelete = async (deckId: string) => {
    setBusyDeckId(deckId);
    try {
      await onDeleteDeck(deckId);
      setConfirmDeleteId(null);
    } finally {
      setBusyDeckId(null);
    }
  };

  return (
    <div
      data-testid="deck-menu-view"
      className="bot-notebook-paper flex min-h-[100dvh] w-full flex-col font-kanit text-neutral-950"
    >
      {/* Solid Black Top Header Bar (BotTCG aesthetic) */}
      <header className="safe-top sticky top-0 z-20 flex w-full items-center justify-between gap-2 border-b-2 border-black bg-black px-3 pb-2.5 text-white sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onBack}
            aria-label="กลับหน้าหลัก"
            className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl border-2 border-white/80 bg-neutral-900 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-white hover:text-black"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>หน้าหลัก</span>
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-base font-black tracking-tight text-white sm:text-lg">
              จัดเด็คของฉัน
            </h1>
          </div>
        </div>

        <button
          type="button"
          onClick={onCreateDeck}
          data-testid="deck-menu-create-btn"
          className="inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border-2 border-black bg-amber-300 px-3.5 py-1.5 text-xs font-black text-black shadow-[0_3px_0_#ffffff33] transition hover:bg-amber-200 active:translate-y-0.5 sm:px-4 sm:text-sm"
        >
          <Plus className="h-4 w-4 stroke-[2.75]" aria-hidden="true" />
          <span>สร้างเด็คใหม่</span>
        </button>
      </header>

      {/* Main Content */}
      <main className="safe-x mx-auto flex w-full max-w-5xl flex-1 flex-col gap-5 py-6">
        {/* Summary Bar */}
        <section className="bot-comic-card flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-black bg-amber-300 text-black">
              <Layers className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold text-neutral-600">
                เด็คที่กำลังใช้งานอยู่ (Quick Match &amp; ห้องออนไลน์)
              </p>
              <p
                data-testid="deck-menu-active-name"
                className="truncate text-base font-black text-black sm:text-lg"
              >
                {activeDeckName}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs font-semibold text-neutral-700">
            <span className="tabular-nums">
              บันทึกไว้ {decks.length} เด็ค
            </span>
            <span aria-hidden="true">·</span>
            <span>{isSignedIn ? 'ซิงค์กับบัญชีแล้ว' : 'บันทึกในเครื่องนี้'}</span>
          </div>
        </section>

        {accountMessage && (
          <div
            role="alert"
            className="bot-comic-card rounded-2xl bg-red-50 px-4 py-3 text-xs font-bold text-red-800"
          >
            {accountMessage}
          </div>
        )}

        {/* Saved Decks Grid */}
        <section aria-labelledby="saved-decks-heading" className="space-y-3">
          <div className="flex items-baseline justify-between gap-2">
            <h2 id="saved-decks-heading" className="text-lg font-black text-black sm:text-xl">
              รายการเด็คทั้งหมด
            </h2>
            <span className="text-xs font-semibold text-neutral-600">
              กติกา Ver. 3.2 · Main 50 + LIFE 5
            </span>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {/* User / Guest Saved Deck Cards */}
            {decks.map((deck) => {
              const isActive = activeDeckId === deck.id;
              const validation = validateDeck(deck.mainDeck, deck.lifeDeck);
              const isConfirmingDelete = confirmDeleteId === deck.id;
              const isBusy = busyDeckId === deck.id;

              return (
                <article
                  key={deck.id}
                  data-testid={`deck-card-${deck.id}`}
                  className={`bot-comic-card flex flex-col justify-between gap-3.5 rounded-2xl p-4 transition ${
                    isActive ? 'bg-amber-50/95' : 'bg-white'
                  }`}
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="min-w-0 truncate text-base font-black text-black">
                        {deck.name}
                      </h3>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 text-xs font-bold ${
                          validation.isValid ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {validation.isValid ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        ) : (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        )}
                        <span>{validation.isValid ? 'สมบูรณ์' : 'ยังไม่ครบ'}</span>
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-neutral-700 tabular-nums">
                      <span>Main {deck.mainDeck.length}/50</span>
                      <span aria-hidden="true">·</span>
                      <span>LIFE {deck.lifeDeck.length}/5</span>
                      <span aria-hidden="true">·</span>
                      <span>รวม {deck.mainDeck.length + deck.lifeDeck.length} ใบ</span>
                    </div>

                    {!validation.isValid && validation.errors[0] && (
                      <p className="text-[11px] font-medium text-red-700 line-clamp-1">
                        {validation.errors[0]}
                      </p>
                    )}
                  </div>

                  {/* Primary Equip Status / Button */}
                  <div className="space-y-2.5">
                    {isActive ? (
                      <div
                        data-testid={`deck-active-indicator-${deck.id}`}
                        className="flex min-h-10 w-full items-center justify-center gap-1.5 rounded-xl border-2 border-black bg-emerald-400 px-3 py-2 text-xs font-black text-black"
                      >
                        <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>กำลังใช้งาน</span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onEquipDeck(deck)}
                        className="bot-comic-btn-sm flex min-h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-amber-300 px-3 py-2 text-xs font-black text-black hover:bg-amber-200"
                      >
                        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>เลือกใช้เด็คนี้</span>
                      </button>
                    )}

                    {/* Organized Manage Actions: Edit / Copy / Delete */}
                    {isConfirmingDelete ? (
                      <div className="flex items-center gap-2 pt-0.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleDelete(deck.id)}
                          className="bot-comic-btn-sm flex min-h-9 flex-1 items-center justify-center gap-1 rounded-xl bg-red-600 px-2.5 py-1.5 text-xs font-black text-white hover:bg-red-500 disabled:opacity-60"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>ยืนยันลบ</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmDeleteId(null)}
                          className="bot-comic-btn-sm flex min-h-9 flex-1 items-center justify-center rounded-xl bg-white px-2.5 py-1.5 text-xs font-bold text-black hover:bg-neutral-100 disabled:opacity-60"
                        >
                          ยกเลิก
                        </button>
                      </div>
                    ) : (
                      <div className="grid grid-cols-3 gap-1.5 pt-0.5">
                        <button
                          type="button"
                          onClick={() => onEditDeck(deck)}
                          aria-label={`แก้ไขเด็ค ${deck.name}`}
                          className="bot-comic-btn-sm flex min-h-9 items-center justify-center gap-1 rounded-xl bg-white px-2 py-1.5 text-xs font-bold text-black hover:bg-sky-50"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>แก้ไข</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleDuplicate(deck)}
                          aria-label={`คัดลอกเด็ค ${deck.name}`}
                          className="bot-comic-btn-sm flex min-h-9 items-center justify-center gap-1 rounded-xl bg-white px-2 py-1.5 text-xs font-bold text-black hover:bg-amber-50 disabled:opacity-60"
                        >
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>คัดลอก</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmDeleteId(deck.id)}
                          aria-label={`ลบเด็ค ${deck.name}`}
                          className="bot-comic-btn-sm flex min-h-9 items-center justify-center gap-1 rounded-xl bg-white px-2 py-1.5 text-xs font-bold text-red-700 hover:bg-red-50 disabled:opacity-60"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>ลบ</span>
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}

            {/* Built-in Starter Deck Card (Always available fallback) */}
            <article
              data-testid="deck-card-starter"
              className={`bot-comic-card flex flex-col justify-between gap-3.5 rounded-2xl p-4 transition ${
                isStarterActive ? 'bg-amber-50/95' : 'bg-white'
              }`}
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="truncate text-base font-black text-black">
                      เด็คเริ่มต้นทางการ
                    </h3>
                    <p className="text-[11px] font-semibold text-neutral-600">
                      เด็คมาตรฐานประจำระบบ
                    </p>
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 text-xs font-bold ${
                      starterValidation.isValid ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{starterValidation.isValid ? 'สมบูรณ์' : 'ยังไม่ครบ'}</span>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold text-neutral-700 tabular-nums">
                  <span>Main {starterMainDeck.length}/50</span>
                  <span aria-hidden="true">·</span>
                  <span>LIFE {starterLifeDeck.length}/5</span>
                  <span aria-hidden="true">·</span>
                  <span>รวม {starterMainDeck.length + starterLifeDeck.length} ใบ</span>
                </div>
              </div>

              <div className="space-y-2.5">
                {isStarterActive ? (
                  <div
                    data-testid="deck-active-indicator-starter"
                    className="flex min-h-10 w-full items-center justify-center gap-1.5 rounded-xl border-2 border-black bg-emerald-400 px-3 py-2 text-xs font-black text-black"
                  >
                    <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>กำลังใช้งาน</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={onEquipStarterDeck}
                    className="bot-comic-btn-sm flex min-h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-amber-300 px-3 py-2 text-xs font-black text-black hover:bg-amber-200"
                  >
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>เลือกใช้เด็คนี้</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() =>
                    onEditDeck({
                      id: '',
                      name: 'เด็คเริ่มต้น (ปรับแต่ง)',
                      createdAt: Date.now(),
                      mainDeck: starterMainDeck,
                      lifeDeck: starterLifeDeck,
                    })
                  }
                  className="bot-comic-btn-sm flex min-h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-white px-3 py-1.5 text-xs font-bold text-black hover:bg-sky-50"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>นำมาปรับแต่งเป็นเด็คใหม่</span>
                </button>
              </div>
            </article>
          </div>
        </section>

        {decks.length === 0 && (
          <section className="bot-comic-card flex flex-col items-center justify-between gap-3 rounded-2xl bg-white px-5 py-5 text-center sm:flex-row sm:text-left">
            <div>
              <h3 className="text-sm font-black text-black">
                ยังไม่มีเด็คที่คุณสร้างเอง
              </h3>
              <p className="mt-0.5 text-xs font-medium text-neutral-600">
                สร้างเด็คใหม่ตั้งแต่ต้น หรือวางรหัสเด็คจากชุมชนเพื่อเริ่มดวลด้วยสไตล์ของคุณเอง
              </p>
            </div>
            <button
              type="button"
              onClick={onCreateDeck}
              className="bot-comic-btn inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-black text-white hover:bg-red-500"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>สร้างเด็คแรกของคุณ</span>
            </button>
          </section>
        )}
      </main>

      {/* Fanmade Footer */}
      <footer className="safe-bottom mx-auto flex w-full max-w-5xl flex-col items-center justify-between gap-1 border-t-2 border-black/15 px-4 pt-3 text-center text-[11px] font-semibold text-neutral-700 sm:flex-row">
        <span>Fanmade by Save • โปรเจกต์แฟนเมดเพื่อความบันเทิง</span>
        <span className="tabular-nums">เวอร์ชัน {packageJson.version} • คลังการ์ด 2,014 ใบ</span>
      </footer>
    </div>
  );
};
