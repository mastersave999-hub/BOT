import React, { useEffect, useState } from 'react';
import { Check, X, Wrench, ShieldCheck, ShieldX, Loader2, Plus, ListX, RefreshCw, ArrowUp, ArrowDown, Zap, Eye } from 'lucide-react';
import type {
  Card,
  CardInstance,
  GameState,
  ManualDeckSearchCriteria,
  ManualOverrideAction,
  ManualOverrideContext,
  PendingDeckChoice,
  PendingHandReveal,
  PendingHellChoice,
  PendingManualOverride,
  PendingModalChoice,
  PendingTopDeckGuess,
  TopDeckGuessType,
} from '../../engine/types';
import { describeManualOverrideAction } from '../../engine/hybridMode';
import { parseCardText } from '../../engine/cardTextAdapter';
import { getColorlessGemInstanceIds, getEffectiveCost, getRemainingAvatarSlots, getSummonSlotCount, normalizeCardNameText } from '../../engine/gameRules';
import {
  getGemPaymentCardUnavailableReason,
  resolveEffectiveGemColors,
  validateGemPayment
} from '../../engine/gemPayment';
import type { LegalActivatedAbility } from '../../engine/legalActions';
import { ClassificationBadge, OrnamentDivider } from './botTheme';
import { useDialogA11y } from '../ui/useDialogA11y';

function findInstances(state: GameState, ownerPlayerId: string, zone: 'deck' | 'hell', ids: string[]): Card[] {
  const player = state.players[ownerPlayerId];
  if (!player) return [];
  const byId = new Map(player[zone].map(card => [card.instanceId, card.card]));
  return ids.map(id => byId.get(id)).filter((card): card is Card => !!card);
}

/** Crisp card-face thumbnail for selection modals with graceful fallback. */
const CardFaceThumb: React.FC<{ card: Card; size?: 'sm' | 'md' }> = ({ card, size = 'md' }) => (
  <span
    className={`relative shrink-0 overflow-hidden rounded-md border border-amber-500/35 bg-slate-950 shadow ${
      size === 'sm' ? 'h-12 w-[2.15rem]' : 'h-14 w-10'
    }`}
  >
    {card.imageUrl ? (
      <img
        src={card.imageUrl}
        alt=""
        crossOrigin="anonymous"
        referrerPolicy="no-referrer"
        loading="lazy"
        className="h-full w-full object-cover"
        onError={event => { event.currentTarget.style.display = 'none'; }}
      />
    ) : null}
    <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-slate-950/85 px-0.5 text-center text-[7px] font-bold text-amber-200">
      {card.cost !== undefined && card.type !== 'Magic' ? `C${card.cost}` : card.type}
    </span>
  </span>
);

interface HandRevealModalProps {
  pending: PendingHandReveal;
  state: GameState;
  onDismiss: () => void;
}

export function HandRevealModal({ pending, state, onDismiss }: HandRevealModalProps) {
  const targetName = state.players[pending.targetPlayerId]?.name ?? pending.targetPlayerId;
  const dialogRef = useDialogA11y({ isOpen: true, onClose: onDismiss });
  const kind = pending.kind ?? 'HAND_REVEAL';
  const isSingleCardShowcase = pending.cards.length === 1;
  const heading =
    kind === 'DECK_SCOUT'
      ? `${pending.sourceCardName}: สอดแนมใบบนสุดของ Deck ของ ${targetName}`
      : kind === 'CARD_REVEAL'
        ? `${pending.sourceCardName}: การ์ดที่ ${targetName} แสดงและวางบนสุดของ Deck`
        : `${pending.sourceCardName}: การ์ดบนมือของ ${targetName} (${pending.totalHandCount} ใบ)`;
  const subtitle =
    pending.subtitle ??
    (kind === 'DECK_SCOUT'
      ? 'เฉพาะคุณเท่านั้นที่มองเห็นการ์ดใบบนสุดนี้ การ์ดถูกนำกลับไปไว้ที่เดิมบนสุดของ Deck แล้ว (ปิดลับจากผู้เล่นอื่นและบันทึกสาธารณะ)'
      : kind === 'CARD_REVEAL'
        ? `การ์ดที่ ${targetName} แสดงจากบนมือตามผลของ ${pending.sourceCardName} และนำไปวางบนสุดของ Deck แล้ว`
        : 'เฉพาะคุณเท่านั้นที่มองเห็นการ์ดเหล่านี้ (ปิดลับจากผู้เล่นอื่นและบันทึกสาธารณะ)');
  const badgeLabel =
    kind === 'DECK_SCOUT'
      ? 'Scout · Private'
      : kind === 'CARD_REVEAL'
        ? 'Card Reveal'
        : 'Private View';
  const emptyText =
    kind === 'DECK_SCOUT'
      ? `Deck ของ ${targetName} ไม่มีการ์ดเหลืออยู่ (0 ใบ)`
      : kind === 'CARD_REVEAL'
        ? 'ไม่มีการ์ดที่ถูกแสดง'
        : `มือของ ${targetName} ไม่มีการ์ดเหลืออยู่ (0 ใบ)`;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 sm:p-4 safe-top safe-bottom">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        className="bot-modal-in w-full max-w-2xl rounded-2xl border border-amber-400/60 bg-slate-900 p-5 shadow-2xl space-y-4 outline-none"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-amber-500/20 text-amber-300 border border-amber-500/30">
              <Eye className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-black text-amber-300">{heading}</h3>
              <p className="text-xs text-slate-300 mt-0.5">{subtitle}</p>
            </div>
          </div>
          <span className="shrink-0 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-bold text-emerald-300">
            {badgeLabel}
          </span>
        </div>

        <OrnamentDivider />

        {pending.cards.length === 0 ? (
          <div className="rounded-xl border border-slate-700 bg-slate-950/70 px-4 py-6 text-center text-xs text-slate-400">
            {emptyText}
          </div>
        ) : isSingleCardShowcase ? (
          (() => {
            const inst = pending.cards[0];
            const card = inst.card;
            return (
              <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 rounded-xl border border-sky-400/40 bg-slate-950/85 p-3.5 text-left">
                <div className="relative h-32 w-22 sm:h-36 sm:w-24 shrink-0 overflow-hidden rounded-xl border border-amber-400/50 bg-slate-900 shadow-lg">
                  {card.imageUrl ? (
                    <img
                      src={card.imageUrl}
                      alt={card.name}
                      crossOrigin="anonymous"
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover"
                      onError={event => { event.currentTarget.style.display = 'none'; }}
                    />
                  ) : null}
                </div>
                <div className="min-w-0 flex-1 space-y-2 w-full">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-base font-black text-slate-100">{card.name}</p>
                      <p className="text-xs text-slate-400 mt-0.5">
                        {card.type}
                        {card.subtype ? ` · ${card.subtype}` : ''}
                        {card.symbol ? ` · ${card.symbol}` : ''} · {card.color}
                      </p>
                    </div>
                    <span className="shrink-0 rounded-lg border border-amber-500/40 bg-amber-950/50 px-2 py-0.5 text-xs font-mono font-bold text-amber-300">
                      Cost {card.cost ?? 0}
                      {card.type === 'Avatar' ? ` · PWR ${card.power ?? 0}` : ''}
                    </span>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-900/80 p-2.5 text-xs text-slate-200 leading-relaxed whitespace-pre-wrap">
                    {card.mainEffect || 'ไม่มีข้อความความสามารถ'}
                  </div>
                </div>
              </div>
            );
          })()
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-80 overflow-y-auto pr-1">
            {pending.cards.map(inst => {
              const card = inst.card;
              return (
                <div
                  key={inst.instanceId}
                  className="flex items-start gap-2.5 rounded-xl border border-slate-700 bg-slate-950/80 p-2.5 text-left"
                >
                  <CardFaceThumb card={card} />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-100 truncate">{card.name}</p>
                        <p className="text-[10px] text-slate-400">
                          {card.type}
                          {card.subtype ? ` · ${card.subtype}` : ''}
                          {card.symbol ? ` · ${card.symbol}` : ''} · {card.color}
                        </p>
                      </div>
                      <span className="shrink-0 text-[10px] font-mono text-amber-300">
                        C:{card.cost ?? 0}
                        {card.type === 'Avatar' ? ` / P:${card.power ?? 0}` : ''}
                      </span>
                    </div>
                    {card.mainEffect && (
                      <p className="text-[11px] text-slate-300 leading-relaxed whitespace-pre-wrap line-clamp-3">
                        {card.mainEffect}
                      </p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <button
          type="button"
          onClick={onDismiss}
          className="w-full min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 transition"
        >
          <Check className="w-4 h-4" /> ปิด / รับทราบ
        </button>
      </div>
    </div>
  );
}

interface DeckChoiceModalProps {
  pending: PendingDeckChoice;
  state: GameState;
  submitted: boolean;
  onConfirm: (selectedInstanceIds: string[], options?: { bottomOrderIds?: string[]; topOrderIds?: string[] }) => void;
}

/** Scout / Deck search resolution for the authorized viewer only. */
export const DeckChoiceModal: React.FC<DeckChoiceModalProps> = ({ pending, state, submitted, onConfirm }) => {
  const [selected, setSelected] = useState<string[]>([]);
  const [topOrder, setTopOrder] = useState<string[]>([]);
  const [bottomOrder, setBottomOrder] = useState<string[]>([]);
  const dialogRef = useDialogA11y({ isOpen: true });
  useEffect(() => {
    if (
      pending.topOrderAllowed &&
      !pending.selectableInstanceIds &&
      pending.minSelect === pending.maxSelect &&
      pending.maxSelect === pending.candidateInstanceIds.length
    ) {
      setSelected(pending.candidateInstanceIds);
      setTopOrder(pending.candidateInstanceIds);
    } else {
      setSelected([]);
      setTopOrder([]);
    }
    setBottomOrder(pending.candidateInstanceIds);
  }, [pending.expectedRevision, pending.candidateInstanceIds, pending.topOrderAllowed, pending.selectableInstanceIds, pending.minSelect, pending.maxSelect]);

  const candidates = findInstances(state, pending.deckOwnerId, 'deck', pending.candidateInstanceIds);
  const cardById = new Map(pending.candidateInstanceIds.map((id, i) => [id, candidates[i]]));
  const selectableSet = pending.selectableInstanceIds ? new Set(pending.selectableInstanceIds) : null;
  const unselectedIds = bottomOrder.filter(id => !selected.includes(id));

  const moveSelectedTop = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= topOrder.length) return;
    const reordered = [...topOrder];
    [reordered[index], reordered[nextIdx]] = [reordered[nextIdx], reordered[index]];
    setTopOrder(reordered);
  };

  const moveUnselected = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= unselectedIds.length) return;
    const reordered = [...unselectedIds];
    [reordered[index], reordered[nextIdx]] = [reordered[nextIdx], reordered[index]];
    setBottomOrder([...selected, ...reordered]);
  };

  const label = pending.kind === 'SCOUT' ? 'สอดแนม (Scout)' : 'ค้นหาการ์ดใน Deck';
  const destinationLabel = pending.destination === 'avatarZone'
    ? (pending.summonWithJuti ? 'เลือกอัญเชิญ จุติ ลง Avatar Zone' : 'เลือกอัญเชิญลง Avatar Zone')
    : pending.destination === 'hand' ? 'เลือกไปไว้บนมือ'
      : pending.destination === 'hell'
        ? (pending.minSelect === 0 && pending.unselectedDeckPosition === 'top'
            ? 'เลือกเพื่อส่งลงนรก (หากไม่เลือกจะวางกลับบนสุดของ Deck)'
            : 'เลือกเพื่อส่งลงนรก')
        : pending.selectedDeckPosition === 'top' ? 'เลือกวางกลับด้านบนสุดของ Deck'
          : pending.selectedDeckPosition === 'bottom' ? 'เลือกวางกลับด้านล่างสุดของ Deck' : 'เลือกวางกลับใน Deck';
  const canConfirm = !submitted && selected.length >= pending.minSelect && selected.length <= pending.maxSelect;

  return (
    <div className="fixed inset-0 z-[65] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 safe-top safe-bottom">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="deck-choice-title"
        className="bot-modal-in rounded-2xl border border-amber-500/60 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[85dvh] overflow-y-auto shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
          <div>
            <h3 id="deck-choice-title" className="font-bold text-sm text-amber-400">{label} — เลือก {pending.minSelect === pending.maxSelect ? pending.minSelect : `${pending.minSelect}-${pending.maxSelect}`} ใบ</h3>
            {pending.scoutSourceName && (
              <p className="text-[11px] text-amber-200/90 mt-0.5">{pending.scoutSourceName}</p>
            )}
          </div>
        </div>
        <p className="text-[11px] text-slate-300">{destinationLabel} (ด้านบนสุดของ Deck ก่อน)</p>
        <div className="grid grid-cols-1 gap-2">
          {candidates.map((card, index) => {
            const instanceId = pending.candidateInstanceIds[index];
            const isEligible = !selectableSet || selectableSet.has(instanceId);
            const isSelected = selected.includes(instanceId);
            const canToggle = isEligible && (isSelected || (!submitted && selected.length < pending.maxSelect));
            return (
              <button
                key={instanceId}
                type="button"
                disabled={!canToggle}
                aria-pressed={isSelected}
                onClick={() => {
                  setSelected(prev => isSelected ? prev.filter(id => id !== instanceId) : [...prev, instanceId]);
                  setTopOrder(prev => isSelected ? prev.filter(id => id !== instanceId) : [...prev, instanceId]);
                }}
                className={`flex items-center gap-2.5 text-left px-2.5 py-2 rounded-xl border text-[11px] transition ${
                  !isEligible
                    ? 'border-slate-800 bg-slate-950/50 text-slate-500 opacity-60'
                    : isSelected
                      ? 'border-amber-400 bg-amber-950/50 text-amber-100 ring-1 ring-amber-400/50'
                      : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-amber-500/60'
                } disabled:opacity-50`}
              >
                <CardFaceThumb card={card} />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex items-center justify-between gap-1.5">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <ClassificationBadge card={card} size="sm" />
                      <span className="font-bold truncate text-xs">{card.name}</span>
                    </span>
                    {!isEligible && (
                      <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[9px] text-slate-400">ไม่ตรงเงื่อนไข</span>
                    )}
                  </span>
                  <span className="block text-[10px] text-slate-400">{card.type}{card.subtype ? ` · ${card.subtype}` : ''} · สี{card.color} · Cost {card.cost} · {card.printId}</span>
                  {card.mainEffect && (
                    <span className="block truncate text-[10px] text-slate-400/90">{card.mainEffect}</span>
                  )}
                </span>
              </button>
            );
          })}
          {candidates.length === 0 && <p className="text-xs text-slate-500 text-center py-4">ไม่มีการ์ดที่เลือกได้</p>}
        </div>
        {pending.topOrderAllowed && topOrder.length > 1 && (
          <div className="rounded-xl border border-amber-500/30 bg-slate-950/80 p-2.5 space-y-1.5">
            <p className="text-[11px] font-bold text-amber-300">เรียงลำดับการ์ดที่เลือกไว้บนสุดของ Deck (บนสุด → ล่าง)</p>
            <div className="space-y-1">
              {topOrder.map((id, idx) => {
                const c = cardById.get(id);
                return (
                  <div key={id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-[11px]">
                    <span className="truncate text-slate-200">{idx + 1}. {c?.name ?? id}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0 || submitted}
                        onClick={() => moveSelectedTop(idx, -1)}
                        aria-label="เลื่อนขึ้นบนสุด"
                        className="p-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-30 text-slate-200"
                      >
                        <ArrowUp className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === topOrder.length - 1 || submitted}
                        onClick={() => moveSelectedTop(idx, 1)}
                        aria-label="เลื่อนลงล่าง"
                        className="p-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-30 text-slate-200"
                      >
                        <ArrowDown className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {pending.bottomOrderAllowed && unselectedIds.length > 1 && (
          <div className="rounded-xl border border-slate-700 bg-slate-950/80 p-2.5 space-y-1.5">
            <p className="text-[11px] font-bold text-amber-300">เรียงลำดับการ์ดที่เหลือไว้ใต้ Deck (บน → ล่างสุด)</p>
            <div className="space-y-1">
              {unselectedIds.map((id, idx) => {
                const c = cardById.get(id);
                return (
                  <div key={id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-[11px]">
                    <span className="truncate text-slate-200">{idx + 1}. {c?.name ?? id}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0 || submitted}
                        onClick={() => moveUnselected(idx, -1)}
                        aria-label="เลื่อนขึ้น"
                        className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-30 text-slate-200"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === unselectedIds.length - 1 || submitted}
                        onClick={() => moveUnselected(idx, 1)}
                        aria-label="เลื่อนลง"
                        className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-30 text-slate-200"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        <button
          type="button"
          disabled={!canConfirm}
          onClick={() => {
            const opts = (pending.topOrderAllowed || pending.bottomOrderAllowed)
              ? {
                  ...(pending.topOrderAllowed ? { topOrderIds: topOrder } : {}),
                  ...(pending.bottomOrderAllowed ? { bottomOrderIds: unselectedIds } : {})
                }
              : undefined;
            onConfirm(selected, opts);
          }}
          className="w-full min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 transition"
        >
          {submitted ? <><Loader2 className="w-4 h-4 animate-spin" /> กำลังรอเจ้าของห้องยืนยัน…</> : <><Check className="w-4 h-4" /> ยืนยันการเลือก</>}
        </button>
      </div>
    </div>
  );
};

interface TopDeckGuessModalProps {
  pending: PendingTopDeckGuess;
  state: GameState;
  submitted: boolean;
  onConfirm: (declaredGuess: TopDeckGuessType) => void;
}

const GUESS_TYPE_LABELS: Record<TopDeckGuessType, string> = {
  Avatar: 'Avatar (อวาตาร)',
  Magic: 'Magic (เวทมนตร์)',
  Construct: 'Construct (สิ่งก่อสร้าง)'
};

/** Zero-leak top-deck guess prompt: displays ONLY guess type choices, never target deck card identity. */
export const TopDeckGuessModal: React.FC<TopDeckGuessModalProps> = ({ pending, state, submitted, onConfirm }) => {
  const [selectedType, setSelectedType] = useState<TopDeckGuessType | null>(null);
  useEffect(() => setSelectedType(null), [pending.expectedRevision]);
  const targetPlayerName = state.players[pending.targetPlayerId]?.name ?? pending.targetPlayerId;

  return (
    <div className="fixed inset-0 z-[65] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="top-deck-guess-title" className="rounded-2xl border border-sky-500/60 bg-slate-900 max-w-md w-full p-4 space-y-3 shadow-2xl">
        <div className="flex items-center justify-between border-b border-sky-500/20 pb-2">
          <h3 id="top-deck-guess-title" className="font-bold text-sm text-sky-300">
            {pending.sourceCardName} — ประกาศประเภทการ์ดใบบนสุด
          </h3>
        </div>
        <p className="text-[11px] text-slate-300">
          ทายประเภทของการ์ดใบบนสุดใน Deck ของ <b className="text-sky-200">{targetPlayerName}</b> ก่อนทำการสอดแนม
        </p>
        <div className="grid grid-cols-1 gap-2">
          {pending.allowedGuesses.map(guessType => {
            const isSelected = selectedType === guessType;
            return (
              <button
                key={guessType}
                type="button"
                disabled={submitted}
                aria-pressed={isSelected}
                onClick={() => setSelectedType(guessType)}
                className={`text-left px-3 py-2.5 rounded-xl border text-xs font-bold transition ${
                  isSelected
                    ? 'border-sky-400 bg-sky-950/60 text-sky-100'
                    : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-sky-500/60'
                } disabled:opacity-50`}
              >
                {GUESS_TYPE_LABELS[guessType] ?? guessType}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          disabled={submitted || !selectedType}
          onClick={() => selectedType && onConfirm(selectedType)}
          className="w-full py-2.5 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:opacity-40 text-slate-950 font-bold text-xs flex items-center justify-center gap-2"
        >
          {submitted ? <><Loader2 className="w-4 h-4 animate-spin" /> กำลังรอเจ้าของห้องตรวจสอบ…</> : <><Check className="w-4 h-4" /> ยืนยันการประกาศ</>}
        </button>
      </div>
    </div>
  );
};

interface HellChoiceModalProps {
  pending: PendingHellChoice;
  state: GameState;
  submitted: boolean;
  onConfirm: (selectedInstanceIds: string[]) => void;
}

interface MulliganModalProps {
  hand: CardInstance[];
  /** Locked while the command is in flight (online rooms). */
  submitted?: boolean;
  onConfirm: (selectedInstanceIds: string[]) => void;
}

/**
 * Rule Book 3.2 Game Setup step 3 (p.19) — opening-hand Mulligan
 * (เปลี่ยนมือเทิร์นแรก): select 0+ cards, they go to the bottom of the Main
 * Deck, the same count is drawn from the top, then the Main Deck is shuffled.
 */
export const MulliganModal: React.FC<MulliganModalProps> = ({ hand, submitted = false, onConfirm }) => {
  const [selected, setSelected] = useState<string[]>([]);
  const dialogRef = useDialogA11y({ isOpen: true });
  const toggle = (instanceId: string) =>
    setSelected(prev => prev.includes(instanceId) ? prev.filter(id => id !== instanceId) : [...prev, instanceId]);

  return (
    <div className="fixed inset-0 z-[60] bg-slate-950/90 backdrop-blur-sm flex items-center justify-center p-3 safe-top safe-bottom">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="mulligan-title"
        className="bot-modal-in rounded-2xl border border-amber-500/60 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[90dvh] overflow-y-auto shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
          <h3 id="mulligan-title" className="font-bold text-sm text-amber-400 flex items-center gap-1.5">
            <RefreshCw className="w-4 h-4" /> เปลี่ยนมือเทิร์นแรก (Mulligan)
          </h3>
        </div>
        <p className="text-[11px] leading-relaxed text-slate-300">
          เลือกการ์ดที่ต้องการเปลี่ยน (0 ใบขึ้นไป) — การ์ดที่เลือกจะถูกวางไว้<b className="text-amber-300">ท้าย Main Deck</b>{' '}
          แล้วจั่วการ์ดจำนวนเท่ากันจากด้านบนมาแทน จากนั้นสับ Main Deck ใหม่ (Rule Book 3.2 p.19)
        </p>
        <div className="grid grid-cols-3 gap-2" aria-label="การ์ดตั้งต้นบนมือ">
          {hand.map(card => {
            const isSelected = selected.includes(card.instanceId);
            return (
              <button
                key={card.instanceId}
                type="button"
                aria-pressed={isSelected}
                onClick={() => toggle(card.instanceId)}
                className={`relative rounded-lg border-2 overflow-hidden text-left transition ${isSelected ? 'border-amber-400 ring-2 ring-amber-400/50' : 'border-slate-700 hover:border-amber-500/60'}`}
              >
                <img
                  src={card.card.imageUrl}
                  alt={card.card.name}
                  crossOrigin="anonymous"
                  referrerPolicy="no-referrer"
                  loading="lazy"
                  className="aspect-[59/82] w-full object-cover"
                  onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                />
                <span className="absolute inset-x-0 bottom-0 truncate bg-slate-950/90 px-1 py-0.5 text-[9px] font-semibold text-white">
                  {card.card.name}
                </span>
                {isSelected && (
                  <span className="absolute right-1 top-1 rounded bg-amber-400 px-1.5 py-0.5 text-[9px] font-black text-slate-950 shadow">เปลี่ยน</span>
                )}
              </button>
            );
          })}
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={submitted || selected.length === 0}
            onClick={() => onConfirm(selected)}
            className="flex-1 min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 transition"
          >
            {submitted ? <><Loader2 className="w-4 h-4 animate-spin" /> กำลังส่ง…</> : <><Check className="w-4 h-4" /> เปลี่ยน {selected.length} ใบ</>}
          </button>
          <button
            type="button"
            disabled={submitted}
            onClick={() => onConfirm([])}
            className="flex-1 min-h-11 py-2.5 rounded-xl border border-slate-600 bg-slate-800 hover:bg-slate-700 text-slate-100 font-bold text-xs transition"
          >
            เก็บมือเดิม (ไม่เปลี่ยน)
          </button>
        </div>
      </div>
    </div>
  );
};

/** Hell recovery / summon-from-Hell resolution for the authorized viewer only. */
export const HellChoiceModal: React.FC<HellChoiceModalProps> = ({ pending, state, submitted, onConfirm }) => {
  const [selected, setSelected] = useState<string[]>([]);
  const dialogRef = useDialogA11y({ isOpen: true });
  useEffect(() => setSelected([]), [pending.expectedRevision]);
  const candidateEntries = pending.candidateInstanceIds.map(id => {
    if (pending.allPlayersHell) {
      for (const pid of state.playerOrder) {
        const found = state.players[pid]?.hell.find(c => c.instanceId === id);
        if (found) return { instanceId: id, card: found.card, ownerName: state.players[pid]?.name ?? pid };
      }
      return null;
    }
    const found = state.players[pending.playerId]?.hell.find(c => c.instanceId === id);
    return found ? { instanceId: id, card: found.card, ownerName: state.players[pending.playerId]?.name ?? pending.playerId } : null;
  }).filter((entry): entry is { instanceId: string; card: Card; ownerName: string } => entry !== null);
  const attachHost = pending.destination === 'attach_to_avatar' && pending.attachHostInstanceId
    ? state.players[pending.playerId]?.avatarZone.find(a => a.instanceId === pending.attachHostInstanceId)
    : undefined;
  const destinationLabel = pending.destination === 'avatarZone' ? 'อัญเชิญลง Avatar Zone'
    : pending.destination === 'attach_to_avatar'
      ? `นำการ์ดที่เลือกจากนรกมาสวมใส่ให้ "${attachHost?.nameOverride ?? attachHost?.card.name ?? 'Avatar'}"`
    : pending.destination === 'hand' ? 'หยิบกลับขึ้นมือ'
      : pending.destination === 'magicZone'
        ? (pending.renameTo ? `วางไว้บน Magic Zone ฝ่ายเรา (เปลี่ยนชื่อเป็น "${pending.renameTo}")` : 'วางไว้บน Magic Zone ฝ่ายเรา')
      : pending.destination === 'banish' ? 'เนรเทศออกนอกเกม (มิติมืด)'
        : pending.destination === 'deck_top' ? 'วางกลับด้านบนสุดของ Deck'
          : 'วางกลับด้านล่างสุดของ Deck';
  const totalSelectedCost = selected.reduce((sum, id) => {
    const entry = candidateEntries.find(e => e.instanceId === id);
    return sum + (entry?.card.cost ?? 0);
  }, 0);
  const withinCostCap = pending.totalCostAtMost === undefined || totalSelectedCost <= pending.totalCostAtMost;
  const canConfirm = !submitted && selected.length >= pending.minSelect && selected.length <= pending.maxSelect && withinCostCap;

  return (
    <div className="fixed inset-0 z-[65] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 safe-top safe-bottom">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="hell-choice-title"
        className="bot-modal-in rounded-2xl border border-red-500/60 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[85dvh] overflow-y-auto shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-red-500/20 pb-2">
          <h3 id="hell-choice-title" className="font-bold text-sm text-red-400">
            เลือกจากนรก ({pending.effectKind === 'summon_from_hell' ? 'อัญเชิญจากนรก' : pending.effectKind === 'banish_from_hell' ? 'เนรเทศจากนรก' : pending.effectKind === 'equip_from_hell_to_self' ? 'สวมใส่จากนรก' : 'นำกลับจากนรก'}) — {pending.minSelect === pending.maxSelect ? `${pending.minSelect} ใบ` : `${pending.minSelect}–${pending.maxSelect} ใบ`}
          </h3>
        </div>
        <p className="text-[11px] text-slate-300">
          {destinationLabel}
          {pending.uniqueNamesOnly && (
            <span className="ml-2 font-bold text-emerald-300">(เลือกชื่อไม่ซ้ำกันได้สูงสุด {pending.maxSelect} ใบ)</span>
          )}
          {pending.totalCostAtMost !== undefined && (
            <span className={`ml-2 font-bold ${withinCostCap ? 'text-amber-300' : 'text-red-400'}`}>
              (Cost รวม {totalSelectedCost}/{pending.totalCostAtMost})
            </span>
          )}
        </p>
        <div className="grid grid-cols-1 gap-2">
          {candidateEntries.map(({ instanceId, card, ownerName }) => {
            const isSelected = selected.includes(instanceId);
            const selectedNames = pending.uniqueNamesOnly
              ? new Set(
                  selected
                    .map(id => candidateEntries.find(e => e.instanceId === id)?.card.name.trim())
                    .filter((name): name is string => Boolean(name))
                )
              : null;
            const duplicateNameBlocked = !isSelected && Boolean(selectedNames?.has(card.name.trim()));
            const wouldExceedCost = !isSelected && pending.totalCostAtMost !== undefined && totalSelectedCost + (card.cost ?? 0) > pending.totalCostAtMost;
            const canToggle = isSelected || (!submitted && selected.length < pending.maxSelect && !wouldExceedCost && !duplicateNameBlocked);
            return (
              <button
                key={instanceId}
                type="button"
                disabled={!canToggle}
                aria-pressed={isSelected}
                onClick={() => setSelected(prev => isSelected ? prev.filter(id => id !== instanceId) : [...prev, instanceId])}
                className={`flex items-center gap-2.5 text-left px-2.5 py-2 rounded-xl border text-[11px] transition ${isSelected ? 'border-red-400 bg-red-950/50 text-red-100 ring-1 ring-red-400/50' : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-red-500/60'} disabled:opacity-50`}
              >
                <CardFaceThumb card={card} />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <ClassificationBadge card={card} size="sm" />
                    <span className="font-bold truncate text-xs">{card.name}</span>
                  </span>
                  <span className="block text-[10px] text-slate-400">
                    {pending.allPlayersHell ? `${ownerName} · ` : ''}{card.type} · Cost {card.cost} · POWER {card.power} · {card.printId}
                  </span>
                  {card.mainEffect && (
                    <span className="block truncate text-[10px] text-slate-400/90">{card.mainEffect}</span>
                  )}
                </span>
              </button>
            );
          })}
          {candidateEntries.length === 0 && <p className="text-xs text-slate-500 text-center py-4">ไม่มีการ์ดที่เลือกได้ในนรก</p>}
        </div>
        <button
          type="button"
          disabled={!canConfirm}
          onClick={() => onConfirm(selected)}
          className="w-full min-h-11 py-2.5 rounded-xl bg-red-500 hover:bg-red-400 disabled:opacity-40 text-white font-bold text-xs flex items-center justify-center gap-2 transition"
        >
          {submitted ? <><Loader2 className="w-4 h-4 animate-spin" /> กำลังรอเจ้าของห้องยืนยัน…</> : <><Check className="w-4 h-4" /> ยืนยันการเลือก</>}
        </button>
      </div>
    </div>
  );
};

interface ModalChoiceModalProps {
  pending: PendingModalChoice;
  submitted: boolean;
  onConfirm: (selectedOptionIndex: number) => void;
}

/** Interactive "เลือกปฏิบัติ" modal choice for the authorized viewer. */
export const ModalChoiceModal: React.FC<ModalChoiceModalProps> = ({ pending, submitted, onConfirm }) => {
  const firstLegalIndex = pending.options.find(opt => opt.legal)?.index ?? null;
  const [selectedIndex, setSelectedIndex] = useState<number | null>(firstLegalIndex);
  const dialogRef = useDialogA11y({ isOpen: true });

  useEffect(() => {
    setSelectedIndex(pending.options.find(opt => opt.legal)?.index ?? null);
  }, [pending.expectedRevision, pending.options]);

  const selectedOption = pending.options.find(opt => opt.index === selectedIndex && opt.legal);
  const canConfirm = !submitted && !!selectedOption;

  return (
    <div className="fixed inset-0 z-[65] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 safe-top safe-bottom">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-choice-title"
        className="bot-modal-in rounded-2xl border border-amber-500/60 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[85dvh] overflow-y-auto shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
          <h3 id="modal-choice-title" className="font-bold text-sm text-amber-300">
            เลือกปฏิบัติ — {pending.sourceCardName}
          </h3>
        </div>
        <p className="text-[11px] text-slate-300">{pending.promptLabel}</p>
        <div className="space-y-2">
          {pending.options.map(option => {
            const isSelected = selectedIndex === option.index && option.legal;
            return (
              <button
                key={option.index}
                type="button"
                disabled={submitted || !option.legal}
                aria-pressed={isSelected}
                onClick={() => setSelectedIndex(option.index)}
                className={`w-full text-left px-3 py-2.5 rounded-xl border transition space-y-1 ${
                  !option.legal
                    ? 'border-slate-800 bg-slate-950/60 text-slate-500 opacity-60 cursor-not-allowed'
                    : isSelected
                      ? 'border-amber-400 bg-amber-950/50 text-amber-100 ring-1 ring-amber-400/50'
                      : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-amber-500/60'
                }`}
              >
                <div className="flex items-start gap-2">
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-black ${
                    isSelected
                      ? 'bg-amber-400 text-slate-950'
                      : option.legal
                        ? 'bg-slate-800 text-amber-300'
                        : 'bg-slate-900 text-slate-500'
                  }`}>
                    {option.index})
                  </span>
                  <span className="text-xs font-semibold leading-relaxed">{option.label}</span>
                </div>
                {!option.legal && option.unavailableReason && (
                  <p className="text-[10px] text-red-300/90 pl-7">
                    ใช้ไม่ได้: {option.unavailableReason}
                  </p>
                )}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          disabled={!canConfirm}
          onClick={() => selectedOption && onConfirm(selectedOption.index)}
          className="w-full min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 transition"
        >
          {submitted ? <><Loader2 className="w-4 h-4 animate-spin" /> กำลังรอเจ้าของห้องยืนยัน…</> : <><Check className="w-4 h-4" /> ยืนยันการเลือกปฏิบัติ</>}
        </button>
      </div>
    </div>
  );
};

interface ManualOverrideControlsProps {
  state: GameState;
  actorId: string;
  manualCard: { instanceId: string; card: Card; status: 'UNSUPPORTED' | 'AMBIGUOUS' | 'VERIFIED_WORKING'; fallbackReason?: string } | null;
  /** Accepts a single action or a Phase 8 multi-step queue resolved with one confirmation. */
  onSubmit: (action: ManualOverrideAction | ManualOverrideAction[], context?: ManualOverrideContext) => void;
  onClose: () => void;
}

const MOVE_DESTINATIONS: Array<{ destination: 'deck' | 'hand' | 'avatarZone' | 'constructZone' | 'magicZone' | 'hell' | 'darkDimension'; deckPosition?: 'top' | 'bottom'; label: string }> = [
  { destination: 'hand', label: 'บนมือ' },
  { destination: 'avatarZone', label: 'Avatar Zone' },
  { destination: 'magicZone', label: 'Magic Zone' },
  { destination: 'constructZone', label: 'Construct Zone' },
  { destination: 'hell', label: 'นรก (Hell)' },
  { destination: 'darkDimension', label: 'มิติมืด (Banish)' },
  { destination: 'deck', deckPosition: 'top', label: 'Deck (บนสุด)' },
  { destination: 'deck', deckPosition: 'bottom', label: 'Deck (ล่างสุด)' }
];

const MANUAL_TABS: Array<{ id: 'deck' | 'field' | 'hand' | 'life' | 'ability'; label: string }> = [
  { id: 'deck', label: 'ค้นหา / กองการ์ด' },
  { id: 'field', label: 'สนาม / พลัง' },
  { id: 'hand', label: 'มือ / นรก' },
  { id: 'life', label: 'LIFE' },
  { id: 'ability', label: 'สั่งใช้ความสามารถ' }
];

const MAX_MANUAL_STEPS = 8;

/** Combat keywords most manual statuses grant; the input accepts any custom keyword too. */
const MANUAL_KEYWORD_OPTIONS = ['เตะไข่', 'ลูกฮึด', 'สามัคคี', 'แทงหลัง', 'โล่มนุษย์', 'คู่หู'];

const inputClass = 'w-full min-w-0 px-2 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-[11px] text-slate-200';
const addStepClass = 'flex items-center justify-center gap-1 w-full py-2 rounded-lg bg-amber-600/80 hover:bg-amber-500 border border-amber-400/60 text-slate-950 text-[11px] font-bold disabled:opacity-40 disabled:hover:bg-amber-600/80';
const groupClass = 'rounded-lg border border-slate-800 bg-slate-950 p-2 space-y-1.5';
const groupTitleClass = 'text-[10px] font-bold text-amber-200/90';

/** Structured, rule-bounded manual controls for UNSUPPORTED / AMBIGUOUS card resolution.
 *  Phase 8: tabbed step-by-step resolver — every action queues a step and the whole
 *  card effect is submitted once for a single opponent Confirm/Reject. */
export const ManualOverrideControls: React.FC<ManualOverrideControlsProps> = ({ state, actorId, manualCard, onSubmit, onClose }) => {
  const me = state.players[actorId];
  const opponentId = state.playerOrder.find(id => id !== actorId);
  const fieldCards = state.playerOrder.flatMap(playerId =>
    (['avatarZone', 'constructZone', 'magicZone'] as const).flatMap(zone =>
      (state.players[playerId]?.[zone] ?? []).map(instance => ({
        playerId, zone, instanceId: instance.instanceId, card: instance.card,
        isRested: instance.isRested, controllerId: instance.controllerId
      }))
    )
  );
  const [activeTab, setActiveTab] = useState<'deck' | 'field' | 'hand' | 'life' | 'ability'>('deck');
  const manualDialogRef = useDialogA11y({ isOpen: true, onClose });
  const [steps, setSteps] = useState<ManualOverrideAction[]>([]);
  const [targetId, setTargetId] = useState<string>(manualCard?.instanceId ?? fieldCards[0]?.instanceId ?? '');
  const [lifeTarget, setLifeTarget] = useState<string>(actorId);
  const [discardId, setDiscardId] = useState<string>('');
  const [summonHandId, setSummonHandId] = useState<string>('');
  const [summonSlot, setSummonSlot] = useState('1');

  // Deck tab inputs
  const [searchName, setSearchName] = useState('');
  const [searchType, setSearchType] = useState('');
  const [searchColor, setSearchColor] = useState('');
  const [searchMinCost, setSearchMinCost] = useState('');
  const [searchMaxCost, setSearchMaxCost] = useState('');
  const [searchSymbol, setSearchSymbol] = useState('');
  const [searchCount, setSearchCount] = useState('1');
  const [searchDestination, setSearchDestination] = useState<'hand' | 'hell' | 'deck'>('hand');
  const [scoutCount, setScoutCount] = useState('2');
  const [scoutDestination, setScoutDestination] = useState<'hand' | 'hell' | 'deck'>('deck');
  const [scoutPosition, setScoutPosition] = useState<'top' | 'bottom'>('top');
  const [millCount, setMillCount] = useState('1');
  const [drawCount, setDrawCount] = useState('1');
  const [hellCardType, setHellCardType] = useState<'Avatar' | 'Construct' | 'Magic'>('Avatar');
  const [hellCount, setHellCount] = useState('1');
  const [hellDestination, setHellDestination] = useState<'hand' | 'deck_top' | 'deck_bottom' | 'avatarZone' | 'banish'>('hand');
  const [tokenName, setTokenName] = useState('');
  const [tokenPower, setTokenPower] = useState('0');
  const [controlTargetId, setControlTargetId] = useState<string>(opponentId ?? actorId);
  const [symbolValue, setSymbolValue] = useState('');
  const [symbolDuration, setSymbolDuration] = useState<'END_OF_TURN' | 'PERMANENT'>('END_OF_TURN');
  const [keywordValue, setKeywordValue] = useState('');
  const [keywordDuration, setKeywordDuration] = useState<'END_OF_TURN' | 'PERMANENT'>('END_OF_TURN');
  const [abilityIndex, setAbilityIndex] = useState(0);
  const [abilityCostId, setAbilityCostId] = useState('');
  const [abilityTargetId, setAbilityTargetId] = useState('');

  // Phase 8.1: the pinned card's parsed activated abilities, executed through the
  // engine pipeline (activateRegisteredCardTextAbility) so costs, targets and the
  // once-per-turn limit are validated by the engine, not by the UI.
  const manualParsed = manualCard ? parseCardText(manualCard.card) : null;
  const activatedAbilities = (manualParsed?.clauses ?? [])
    .filter(clause => clause.timing.mode === 'ACTIVATED')
    .map((clause, index) => ({ clause, index }));
  const activeAbility = activatedAbilities[abilityIndex] ?? activatedAbilities[0];

  const target = fieldCards.find(entry => entry.instanceId === targetId);
  const queueFull = steps.length >= MAX_MANUAL_STEPS;

  const matchesAbilitySelector = (entry: (typeof fieldCards)[number], selector: ReturnType<typeof parseCardText>['clauses'][number]['selector']): boolean => {
    if (!selector) return true;
    if (selector.controller === 'opponent' && entry.controllerId === actorId) return false;
    if (selector.controller === 'self' && entry.controllerId !== actorId) return false;
    if (selector.cardTypes.length > 0 && !selector.cardTypes.includes(entry.card.type)) return false;
    if (selector.cost) {
      if (selector.cost.comparison === 'at_most' && entry.card.cost > selector.cost.value) return false;
      if (selector.cost.comparison === 'at_least' && entry.card.cost < selector.cost.value) return false;
    }
    if (selector.rested !== undefined && entry.isRested !== selector.rested) return false;
    return true;
  };
  const abilityTargets = activeAbility ? fieldCards.filter(entry => matchesAbilitySelector(entry, activeAbility.clause.selector)) : [];
  const abilityUsageKey = manualCard && activeAbility
    ? `${state.turnNumber}:${state.landMagicZone?.instanceId === manualCard.instanceId ? state.landMagicZone.controllerId : actorId}:${manualCard.instanceId}:card-text:${activeAbility.index}`
    : '';
  const abilityUsedThisTurn = !!abilityUsageKey && (state.triggerUsage ?? []).includes(abilityUsageKey);
  const abilityNeedsTarget = !!activeAbility && activeAbility.clause.effects.some(effect =>
    ['change_control', 'modify_power', 'set_power', 'change_symbol', 'destroy_avatar', 'bounce_avatar', 'banish_avatar', 'sacrifice_avatar', 'summon_from_hell'].includes(effect.kind));

  const addStep = (action: ManualOverrideAction) => {
    if (queueFull) return;
    setSteps(prev => [...prev, action]);
  };
  const removeStep = (index: number) => setSteps(prev => prev.filter((_, i) => i !== index));

  const submitSearch = () => {
    const criteria: ManualDeckSearchCriteria = {};
    if (searchName.trim()) criteria.nameIncludes = searchName.trim();
    if (searchType) criteria.types = [searchType as Card['type']];
    if (searchColor) criteria.colors = [searchColor];
    if (searchMinCost !== '') criteria.minCost = Number(searchMinCost);
    if (searchMaxCost !== '') criteria.maxCost = Number(searchMaxCost);
    if (searchSymbol.trim()) criteria.symbols = [searchSymbol.trim()];
    addStep({
      kind: 'MANUAL_SEARCH_DECK',
      deckOwnerId: actorId,
      criteria,
      selectCount: Math.max(1, Number(searchCount) || 1),
      destination: searchDestination
    });
  };

  const tabPanel: React.ReactNode = activeTab === 'deck' ? (
    <div className="space-y-2">
      <div className={groupClass}>
        <p className={groupTitleClass}>ค้นหาใน Deck (Search) — สับ Deck อัตโนมัติหลังค้นหา</p>
        <div className="grid grid-cols-2 gap-1.5">
          <input aria-label="ค้นหาจากชื่อการ์ด" placeholder="ชื่อมีคำว่า…" value={searchName} onChange={event => setSearchName(event.target.value)} className={inputClass} />
          <input aria-label="ค้นหาจาก Symbol" placeholder="Symbol…" value={searchSymbol} onChange={event => setSearchSymbol(event.target.value)} className={inputClass} />
          <select aria-label="กรองประเภทการ์ด" value={searchType} onChange={event => setSearchType(event.target.value)} className={inputClass}>
            <option value="">ทุกประเภท</option>
            <option value="Avatar">Avatar</option>
            <option value="Magic">Magic</option>
            <option value="Construct">Construct</option>
            <option value="Life">Life</option>
          </select>
          <select aria-label="กรองสีการ์ด" value={searchColor} onChange={event => setSearchColor(event.target.value)} className={inputClass}>
            <option value="">ทุกสี</option>
            <option value="แดง">แดง</option>
            <option value="ฟ้า">ฟ้า</option>
            <option value="เขียว">เขียว</option>
            <option value="ม่วง">ม่วง</option>
            <option value="ไร้สี">ไร้สี</option>
          </select>
          <input aria-label="Cost ต่ำสุด" type="number" min={0} placeholder="Cost ต่ำสุด" value={searchMinCost} onChange={event => setSearchMinCost(event.target.value)} className={inputClass} />
          <input aria-label="Cost สูงสุด" type="number" min={0} placeholder="Cost สูงสุด" value={searchMaxCost} onChange={event => setSearchMaxCost(event.target.value)} className={inputClass} />
          <select aria-label="จำนวนการ์ดที่ค้นหา" value={searchCount} onChange={event => setSearchCount(event.target.value)} className={inputClass}>
            {[1, 2, 3, 4, 5].map(count => <option key={count} value={count}>เลือก {count} ใบ</option>)}
          </select>
          <select aria-label="ปลายทางของการ์ดที่ค้นหา" value={searchDestination} onChange={event => setSearchDestination(event.target.value as 'hand' | 'hell' | 'deck')} className={inputClass}>
            <option value="hand">ขึ้นมือ</option>
            <option value="hell">ลงนรก</option>
            <option value="deck">กลับสู่ Deck</option>
          </select>
        </div>
        <button type="button" disabled={queueFull} onClick={submitSearch} className={addStepClass}><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนค้นหา Deck</button>
      </div>
      <div className={groupClass}>
        <p className={groupTitleClass}>สอดแนม (Scout) — ดูการ์ด N ใบด้านบนสุด</p>
        <div className="grid grid-cols-2 gap-1.5">
          <select aria-label="จำนวนการ์ดที่สอดแนม" value={scoutCount} onChange={event => setScoutCount(event.target.value)} className={inputClass}>
            {[1, 2, 3, 4, 5].map(count => <option key={count} value={count}>ดู {count} ใบ</option>)}
          </select>
          <select aria-label="ปลายทางของการ์ดที่สอดแนม" value={scoutDestination} onChange={event => setScoutDestination(event.target.value as 'hand' | 'hell' | 'deck')} className={inputClass}>
            <option value="deck">วางกลับ Deck</option>
            <option value="hand">ขึ้นมือ</option>
            <option value="hell">ลงนรก</option>
          </select>
          {scoutDestination === 'deck' && (
            <select aria-label="ตำแหน่งวางกลับ" value={scoutPosition} onChange={event => setScoutPosition(event.target.value as 'top' | 'bottom')} className={inputClass}>
              <option value="top">บนสุด</option>
              <option value="bottom">ล่างสุด</option>
            </select>
          )}
        </div>
        <button
          type="button"
          disabled={queueFull}
          onClick={() => addStep({
            kind: 'MANUAL_SCOUT_DECK', deckOwnerId: actorId, count: Math.max(1, Number(scoutCount) || 1),
            destination: scoutDestination,
            ...(scoutDestination === 'deck' ? { selectedDeckPosition: scoutPosition } : {})
          })}
          className={addStepClass}
        ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนสอดแนม</button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className={groupClass}>
          <p className={groupTitleClass}>Mill — ส่ง N ใบบนสุดลงนรก</p>
          <select aria-label="จำนวนการ์ดที่ Mill" value={millCount} onChange={event => setMillCount(event.target.value)} className={inputClass}>
            {[1, 2, 3, 4, 5].map(count => <option key={count} value={count}>{count} ใบ</option>)}
          </select>
          <button type="button" disabled={queueFull} onClick={() => addStep({ kind: 'MANUAL_MILL_DECK', deckOwnerId: actorId, count: Math.max(1, Number(millCount) || 1) })} className={addStepClass}><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอน Mill</button>
        </div>
        <div className={groupClass}>
          <p className={groupTitleClass}>สับ Deck ใหม่</p>
          <p className="text-[9px] text-slate-500">บันทึกสาธารณะใน Match Action Log</p>
          <button type="button" disabled={queueFull} onClick={() => addStep({ kind: 'MANUAL_SHUFFLE_DECK', deckOwnerId: actorId })} className={addStepClass}><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนสับ Deck</button>
        </div>
      </div>
    </div>
  ) : activeTab === 'field' ? (
    <div className="space-y-2">
      <div className="space-y-1">
        <label htmlFor="manual-target" className="text-[11px] font-semibold text-slate-400">การ์ดเป้าหมายบนสนาม</label>
        <select
          id="manual-target"
          value={targetId}
          onChange={event => setTargetId(event.target.value)}
          className={inputClass}
        >
          {fieldCards.map(entry => (
            <option key={entry.instanceId} value={entry.instanceId}>
              {entry.card.name} ({entry.card.type} · {state.players[entry.playerId]?.name ?? entry.playerId})
            </option>
          ))}
        </select>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className={groupClass}>
          <p className={groupTitleClass}>ปรับ POWER</p>
          <div className="flex gap-1.5">
            <button type="button" disabled={!targetId || queueFull} onClick={() => addStep({ kind: 'ADJUST_POWER', instanceId: targetId, delta: -1 })} className="flex-1 py-1.5 rounded bg-red-900/70 border border-red-500/50 text-red-100 text-[11px] font-bold disabled:opacity-40">−1</button>
            <button type="button" disabled={!targetId || queueFull} onClick={() => addStep({ kind: 'ADJUST_POWER', instanceId: targetId, delta: 1 })} className="flex-1 py-1.5 rounded bg-emerald-900/70 border border-emerald-500/50 text-emerald-100 text-[11px] font-bold disabled:opacity-40">+1</button>
          </div>
        </div>
        <div className={groupClass}>
          <p className={groupTitleClass}>สภาพ Wake / Rest</p>
          <div className="flex gap-1.5">
            <button type="button" disabled={!target || queueFull} onClick={() => addStep({ kind: 'SET_WAKE_STATE', instanceId: targetId, isRested: false })} className="flex-1 py-1.5 rounded bg-slate-800 border border-slate-600 text-slate-100 text-[11px] font-bold disabled:opacity-40">ตื่น</button>
            <button type="button" disabled={!target || queueFull} onClick={() => addStep({ kind: 'SET_WAKE_STATE', instanceId: targetId, isRested: true })} className="flex-1 py-1.5 rounded bg-slate-800 border border-slate-600 text-slate-100 text-[11px] font-bold disabled:opacity-40">นอน</button>
          </div>
        </div>
      </div>
      <div className={groupClass}>
        <p className={groupTitleClass}>เพิ่ม/ลบ สถานะบน Avatar (เตะไข่, ลูกฮึด, สามัคคี, …)</p>
        <div className="grid grid-cols-2 gap-1.5">
          <div>
            <input
              aria-label="ชื่อสถานะ (Keyword)"
              list="manual-keyword-options"
              placeholder="สถานะ เช่น เตะไข่"
              value={keywordValue}
              onChange={event => setKeywordValue(event.target.value)}
              className={inputClass}
            />
            <datalist id="manual-keyword-options">
              {MANUAL_KEYWORD_OPTIONS.map(keyword => <option key={keyword} value={keyword} />)}
            </datalist>
          </div>
          <select aria-label="ระยะเวลาของสถานะ" value={keywordDuration} onChange={event => setKeywordDuration(event.target.value as 'END_OF_TURN' | 'PERMANENT')} className={inputClass}>
            <option value="END_OF_TURN">จนจบเทิร์น</option>
            <option value="PERMANENT">ต่อเนื่อง (จนถูกลบ/ออกจากสนาม)</option>
          </select>
        </div>
        <div className="flex gap-1.5">
          <button
            type="button"
            disabled={!target || !keywordValue.trim() || queueFull}
            onClick={() => { addStep({ kind: 'MANUAL_GRANT_KEYWORD', instanceId: targetId, keyword: keywordValue.trim(), duration: keywordDuration }); setKeywordValue(''); }}
            className={addStepClass}
          ><Plus className="w-3.5 h-3.5" /> เพิ่มสถานะ</button>
          <button
            type="button"
            disabled={!target || !keywordValue.trim() || queueFull}
            onClick={() => { addStep({ kind: 'MANUAL_REMOVE_KEYWORD', instanceId: targetId, keyword: keywordValue.trim() }); setKeywordValue(''); }}
            className="flex-1 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-100 text-[11px] font-bold disabled:opacity-40"
          >
            ลบสถานะที่เคยให้
          </button>
        </div>
        <p className="text-[9px] text-slate-500">สถานะที่เพิ่มจะแสดงเป็นป้ายใต้ Avatar บนสนาม และเอนจินใช้ตรวจสอบการโจมตี/ต่อสู้ทันที (ลบได้เฉพาะสถานะที่ถูก &ldquo;ให้&rdquo; ไว้ ไม่ใช่คีย์เวิร์ดที่พิมพ์บนการ์ด)</p>
      </div>
      <div className={groupClass}>
        <p className={groupTitleClass}>ย้ายการ์ดระหว่างโซน</p>
        <div className="flex flex-wrap gap-1.5">
          {MOVE_DESTINATIONS.map(move => (
            <button
              key={`${move.destination}-${move.deckPosition ?? ''}`}
              type="button"
              disabled={!target || queueFull}
              onClick={() => addStep({
                kind: 'MOVE_CARD', instanceId: targetId, destination: move.destination,
                ...(move.deckPosition ? { deckPosition: move.deckPosition } : {})
              })}
              className="px-2 py-1.5 rounded bg-slate-800 border border-slate-600 text-slate-100 text-[10px] font-semibold hover:bg-slate-700 disabled:opacity-40"
            >
              {move.label}
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className={groupClass}>
          <p className={groupTitleClass}>สร้าง Token (รวมสูงสุด 6 ใบ)</p>
          <input aria-label="ชื่อ Token" placeholder="ชื่อ Token (ถ้ามี)" value={tokenName} onChange={event => setTokenName(event.target.value)} className={inputClass} />
          <input aria-label="POWER ของ Token" type="number" placeholder="POWER" value={tokenPower} onChange={event => setTokenPower(event.target.value)} className={inputClass} />
          <button
            type="button"
            disabled={queueFull || (me?.avatarZone.length ?? 0) >= 6}
            onClick={() => addStep({
              kind: 'MANUAL_SPAWN_TOKEN', playerId: actorId,
              ...(tokenName.trim() ? { name: tokenName.trim() } : {}),
              ...(tokenPower !== '' ? { power: Number(tokenPower) } : {})
            })}
            className={addStepClass}
          ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนสร้าง Token</button>
        </div>
        <div className={groupClass}>
          <p className={groupTitleClass}>เปลี่ยนผู้ควบคุม Avatar</p>
          <select aria-label="ผู้ควบคุมใหม่" value={controlTargetId} onChange={event => setControlTargetId(event.target.value)} className={inputClass}>
            {/* Every player is a valid new controller — the engine only rejects
                same-controller and zone-capacity cases, so the actor must be able
                to take an Avatar back too (e.g. returning a borrowed Avatar). */}
            {state.playerOrder.map(id => (
              <option key={id} value={id}>{state.players[id]?.name ?? id}{id === actorId ? ' (คุณ)' : ''}</option>
            ))}
          </select>
          <button
            type="button"
            disabled={!target || !controlTargetId || queueFull}
            onClick={() => addStep({ kind: 'MANUAL_CHANGE_CONTROL', instanceId: targetId, newControllerId: controlTargetId })}
            className={addStepClass}
          ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนเปลี่ยนผู้ควบคุม</button>
          <button
            type="button"
            disabled={!target || !controlTargetId || queueFull}
            onClick={() => addStep({ kind: 'MANUAL_CHANGE_CONTROL_TEMPORARY', instanceId: targetId, newControllerId: controlTargetId })}
            className={addStepClass}
          ><Plus className="w-3.5 h-3.5" /> เปลี่ยนผู้ควบคุมชั่วคราว (คืนสิทธิ์อัตโนมัติจนจบเทิร์น)</button>
        </div>
      </div>
      <div className={groupClass}>
        <p className={groupTitleClass}>เปลี่ยน Symbol ของ Avatar (layer modifier — Symbol ตัวพิมพ์เดิมไม่ถูกแก้)</p>
        <div className="grid grid-cols-2 gap-1.5">
          <input aria-label="Symbol ใหม่" placeholder="Symbol เช่น เทพ" value={symbolValue} onChange={event => setSymbolValue(event.target.value)} className={inputClass} />
          <select aria-label="ระยะเวลาของ Symbol ใหม่" value={symbolDuration} onChange={event => setSymbolDuration(event.target.value as 'END_OF_TURN' | 'PERMANENT')} className={inputClass}>
            <option value="END_OF_TURN">จนจบเทิร์น</option>
            <option value="PERMANENT">ต่อเนื่อง (จนการ์ดออกจากสนาม)</option>
          </select>
        </div>
        <button
          type="button"
          disabled={!target || !symbolValue.trim() || queueFull}
          onClick={() => { addStep({ kind: 'MANUAL_SET_SYMBOL', instanceId: targetId, symbol: symbolValue.trim(), duration: symbolDuration }); setSymbolValue(''); }}
          className={addStepClass}
        ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนเปลี่ยน Symbol</button>
      </div>
    </div>
  ) : activeTab === 'hand' ? (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <div className={groupClass}>
          <p className={groupTitleClass}>จั่วการ์ด</p>
          <select aria-label="จำนวนการ์ดที่จั่ว" value={drawCount} onChange={event => setDrawCount(event.target.value)} className={inputClass}>
            {[1, 2, 3].map(count => <option key={count} value={count}>จั่ว {count} ใบ</option>)}
          </select>
          <button
            type="button"
            disabled={queueFull}
            onClick={() => {
              const count = Math.max(1, Number(drawCount) || 1);
              setSteps(prev => [...prev, ...Array.from({ length: Math.min(count, MAX_MANUAL_STEPS - prev.length) }, () => ({ kind: 'DRAW_CARD' as const, playerId: actorId }))]);
            }}
            className={addStepClass}
          ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนจั่ว</button>
        </div>
        <div className={groupClass}>
          <p className={groupTitleClass}>ทิ้งการ์ดจากมือ</p>
          <select
            aria-label="เลือกการ์ดบนมือเพื่อทิ้ง"
            value={discardId}
            onChange={event => setDiscardId(event.target.value)}
            className={inputClass}
          >
            <option value="">เลือกการ์ดบนมือ…</option>
            {(me?.hand ?? []).map(card => <option key={card.instanceId} value={card.instanceId}>{card.card.name}</option>)}
          </select>
          <button type="button" disabled={!discardId || queueFull} onClick={() => { addStep({ kind: 'DISCARD_CARD', instanceId: discardId }); setDiscardId(''); }} className={addStepClass}><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนทิ้ง</button>
        </div>
      </div>
      {/* Universal Manual Resolver: always-available Avatar summon from hand into
          a chosen Avatar Zone slot (the engine re-validates the slot on apply). */}
      <div className={groupClass}>
        <p className={groupTitleClass}>อัญเชิญ Avatar จากมือ (Summon from Hand)</p>
        <div className="grid grid-cols-2 gap-1.5">
          <select
            aria-label="เลือก Avatar บนมือเพื่ออัญเชิญ"
            value={summonHandId}
            onChange={event => setSummonHandId(event.target.value)}
            className={inputClass}
          >
            <option value="">เลือก Avatar บนมือ…</option>
            {(me?.hand ?? []).filter(card => card.card.type === 'Avatar').map(card => (
              <option key={card.instanceId} value={card.instanceId}>{card.card.name}</option>
            ))}
          </select>
          <select
            aria-label="เลือกช่อง Avatar Zone"
            value={summonSlot}
            onChange={event => setSummonSlot(event.target.value)}
            className={inputClass}
          >
            {Array.from({ length: me ? getSummonSlotCount(me) : 4 }, (_, index) => index + 1).map(slot => (
              <option key={slot} value={slot}>ช่อง {slot}{me && slot <= me.avatarZone.length ? ` (ข้างการ์ด ${me.avatarZone[slot - 1].card.name})` : ''}</option>
            ))}
          </select>
        </div>
        <button
          type="button"
          disabled={!summonHandId || queueFull}
          onClick={() => { addStep({ kind: 'SUMMON_FROM_HAND', playerId: actorId, handInstanceId: summonHandId, slotIndex: Math.max(1, Number(summonSlot) || 1) }); setSummonHandId(''); }}
          className={addStepClass}
        ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนอัญเชิญจากมือ</button>
      </div>
      <div className={groupClass}>
        <p className={groupTitleClass}>หยิบจากนรก / มิติมืด (Hell Choice)</p>
        <div className="grid grid-cols-3 gap-1.5">
          <select aria-label="ประเภทการ์ดจากนรก" value={hellCardType} onChange={event => setHellCardType(event.target.value as 'Avatar' | 'Construct' | 'Magic')} className={inputClass}>
            <option value="Avatar">Avatar</option>
            <option value="Construct">Construct</option>
            <option value="Magic">Magic</option>
          </select>
          <select aria-label="จำนวนการ์ดจากนรก" value={hellCount} onChange={event => setHellCount(event.target.value)} className={inputClass}>
            {[1, 2, 3].map(count => <option key={count} value={count}>{count} ใบ</option>)}
          </select>
          <select aria-label="ปลายทางจากนรก" value={hellDestination} onChange={event => setHellDestination(event.target.value as 'hand' | 'deck_top' | 'deck_bottom' | 'avatarZone' | 'banish')} className={inputClass}>
            <option value="hand">ขึ้นมือ</option>
            <option value="avatarZone">Avatar Zone</option>
            <option value="deck_top">Deck บนสุด</option>
            <option value="deck_bottom">Deck ล่างสุด</option>
            <option value="banish">มิติมืด</option>
          </select>
        </div>
        <button
          type="button"
          disabled={queueFull}
          onClick={() => addStep({
            kind: 'MANUAL_HELL_CHOICE', playerId: actorId, cardType: hellCardType,
            count: Math.max(1, Number(hellCount) || 1), destination: hellDestination
          })}
          className={addStepClass}
        ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนเลือกจากนรก</button>
      </div>
    </div>
  ) : activeTab === 'ability' ? (
    <div className="space-y-2">
      {activatedAbilities.length === 0 || !manualCard ? (
        <div className={groupClass}>
          <p className={groupTitleClass}>ไม่มีความสามารถสั่งใช้ที่เอนจินแยกวิเคราะห์ได้</p>
          <p className="text-[10px] text-slate-500">การ์ดที่กำลังแก้ผลไม่มีข้อความ &quot;สั่งใช้&quot; ที่แปลงเป็นขั้นตอนเอนจินได้ — ใช้แท็บอื่นเพื่อแก้ผลด้วยมือแทน</p>
        </div>
      ) : (
        <div className={groupClass}>
          <p className={groupTitleClass}>ความสามารถสั่งใช้ — เอนจินตรวจ Cost เป้าหมาย และเทิร์นละครั้ง</p>
          {activatedAbilities.length > 1 && (
            <select
              aria-label="เลือกความสามารถสั่งใช้"
              value={abilityIndex}
              onChange={event => { setAbilityIndex(Number(event.target.value)); setAbilityCostId(''); setAbilityTargetId(''); }}
              className={inputClass}
            >
              {activatedAbilities.map((entry, index) => (
                <option key={entry.index} value={index}>#{entry.index + 1}: {entry.clause.effectText.slice(0, 48)}</option>
              ))}
            </select>
          )}
          <p className="text-[10px] text-slate-200 whitespace-pre-line">{activeAbility?.clause.source}</p>
          <p className="flex flex-wrap items-center gap-1 text-[9px] text-slate-400">
            <span className="rounded border border-emerald-400/60 bg-emerald-950/60 px-1 py-0.5 font-bold text-emerald-200">เอนจินรองรับ</span>
            {activeAbility?.clause.timing.frequency === 'ONCE_PER_TURN' && (
              <span className="rounded border border-amber-400/60 bg-amber-950/60 px-1 py-0.5 font-bold text-amber-200">เทิร์นละครั้ง{abilityUsedThisTurn ? ' — ใช้ไปแล้วเทิร์นนี้' : ''}</span>
            )}
          </p>
          {activeAbility?.clause.cost && (
            <div className="space-y-1">
              <p className="text-[10px] font-bold text-amber-200">Cost: ทิ้งการ์ด {activeAbility.clause.cost.count} ใบจากมือ</p>
              <select aria-label="เลือกการ์ดจ่าย Cost" value={abilityCostId} onChange={event => setAbilityCostId(event.target.value)} className={inputClass}>
                <option value="">เลือกการ์ดบนมือ…</option>
                {(me?.hand ?? []).map(card => (
                  <option key={card.instanceId} value={card.instanceId}>{card.card.name} ({card.card.type})</option>
                ))}
              </select>
            </div>
          )}
          <div className="space-y-1">
            <p className="text-[10px] font-bold text-amber-200">เป้าหมายตามเงื่อนไขบนการ์ด (เอนจินตรวจซ้ำอีกชั้น)</p>
            <select aria-label="เลือกเป้าหมายความสามารถ" value={abilityTargetId} onChange={event => setAbilityTargetId(event.target.value)} className={inputClass}>
              <option value="">เลือกเป้าหมาย…</option>
              {abilityTargets.map(entry => (
                <option key={entry.instanceId} value={entry.instanceId}>
                  {entry.card.name} (Cost {entry.card.cost}{entry.isRested ? ' · นอน' : ' · ตื่น'} · {state.players[entry.playerId]?.name ?? entry.playerId})
                </option>
              ))}
            </select>
            {activeAbility && abilityTargets.length === 0 && (
              <p className="text-[10px] text-red-300">ไม่มีเป้าหมายที่ถูกต้องบนสนาม — จึงสั่งใช้ไม่ได้</p>
            )}
          </div>
          <button
            type="button"
            disabled={queueFull || !activeAbility || abilityUsedThisTurn ||
              (!!activeAbility.clause.cost && !abilityCostId) || (abilityNeedsTarget && !abilityTargetId)}
            onClick={() => {
              if (!manualCard || !activeAbility) return;
              addStep({
                kind: 'MANUAL_ACTIVATE_ABILITY',
                sourceInstanceId: manualCard.instanceId,
                abilityIndex: activeAbility.index,
                costInstanceIds: abilityCostId ? [abilityCostId] : [],
                targetInstanceIds: abilityTargetId ? [abilityTargetId] : []
              });
              setAbilityCostId('');
              setAbilityTargetId('');
            }}
            className={addStepClass}
          ><Plus className="w-3.5 h-3.5" /> เพิ่มขั้นตอนสั่งใช้ความสามารถ</button>
        </div>
      )}
    </div>
  ) : (
    <div className={groupClass}>
      <p className={groupTitleClass}>LIFE — เซ็น (หงาย) / ฮีล (คว่ำ)</p>
      <div className="flex gap-1.5">
        <button type="button" aria-pressed={lifeTarget === actorId} onClick={() => setLifeTarget(actorId)} className={`flex-1 py-1.5 rounded text-[11px] font-bold border ${lifeTarget === actorId ? 'bg-emerald-900/70 border-emerald-500/60 text-emerald-100' : 'bg-slate-900 border-slate-700 text-slate-400'}`}>ฝ่ายเรา</button>
        <button type="button" aria-pressed={lifeTarget === opponentId} disabled={!opponentId} onClick={() => opponentId && setLifeTarget(opponentId)} className={`flex-1 py-1.5 rounded text-[11px] font-bold border disabled:opacity-40 ${lifeTarget === opponentId ? 'bg-red-900/70 border-red-500/60 text-red-100' : 'bg-slate-900 border-slate-700 text-slate-400'}`}>คู่แข่ง</button>
      </div>
      <div className="flex gap-1.5">
        <button type="button" disabled={queueFull} onClick={() => addStep({ kind: 'ADJUST_LIFE', playerId: lifeTarget, face: 'up' })} className="flex-1 py-1.5 rounded bg-red-900/70 border border-red-500/50 text-red-100 text-[11px] font-bold disabled:opacity-40">เซ็น LIFE (หงาย)</button>
        <button type="button" disabled={queueFull} onClick={() => addStep({ kind: 'ADJUST_LIFE', playerId: lifeTarget, face: 'down' })} className="flex-1 py-1.5 rounded bg-emerald-900/70 border border-emerald-500/50 text-emerald-100 text-[11px] font-bold disabled:opacity-40">ฮีล LIFE (คว่ำ)</button>
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 safe-top safe-bottom">
      <div
        ref={manualDialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="manual-controls-title"
        className="bot-modal-in rounded-2xl border border-amber-500/60 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[92dvh] overflow-y-auto shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-amber-500/20 pb-2">
          <h3 id="manual-controls-title" className="font-bold text-sm text-amber-300 flex items-center gap-1.5">
            <Wrench className="w-4 h-4" /> Manual Effect Resolution — ช่องทางจัดการด้วยมือ
          </h3>
          <button
            type="button"
            aria-label="ปิดช่องทางจัดการด้วยมือ"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white transition"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Pinned card effect header: the exact Thai text both players must verify. */}
        {manualCard && (
          <div className="sticky top-0 z-10 -mx-4 px-4 pt-1 pb-2 bg-slate-900/95 rounded-t-2xl border-b border-amber-500/30">
            <div className="rounded-lg border border-red-500/40 bg-red-950/30 p-2 space-y-1">
              <p className="flex items-center gap-1.5 text-[11px] font-bold text-amber-100">
                การ์ด: {manualCard.card.name}
                <span className="rounded border border-amber-400/70 bg-red-950/90 px-1.5 py-0.5 text-[9px] font-black tracking-widest text-amber-300">
                  {manualCard.status === 'AMBIGUOUS' ? 'MANUAL · AMBIGUOUS' : manualCard.status === 'VERIFIED_WORKING' ? 'MANUAL · ESCAPE HATCH' : 'MANUAL · UNSUPPORTED'}
                </span>
              </p>
              <p className="text-[10px] text-slate-200 whitespace-pre-line max-h-24 overflow-y-auto">{manualCard.card.mainEffect}</p>
              {manualCard.fallbackReason && (
                <p
                  data-testid="manual-fallback-reason"
                  className="rounded border border-amber-400/50 bg-amber-950/60 px-2 py-1 text-[10px] font-semibold text-amber-200"
                >
                  สาเหตุที่เปิด Manual: {manualCard.fallbackReason}
                </p>
              )}
              <p className="text-[9px] text-slate-500">ทุกขั้นตอนถูกบันทึกใน Match Action Log และต้องได้รับการยืนยันจากคู่แข่งก่อนนำไปใช้ (All-or-Nothing ตามกติกา หน้า 12)</p>
            </div>
          </div>
        )}

        {/* Category tabs */}
        <div role="tablist" aria-label="หมวดการกระทำ Manual Resolver" className="grid grid-cols-5 gap-1">
          {MANUAL_TABS.map(tab => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`manual-tab-${tab.id}`}
              aria-selected={activeTab === tab.id}
              aria-controls={`manual-panel-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`px-1 py-2 rounded-lg text-[10px] font-bold border transition ${activeTab === tab.id ? 'bg-amber-500 text-slate-950 border-amber-400' : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-amber-500/60'}`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div role="tabpanel" id={`manual-panel-${activeTab}`} aria-labelledby={`manual-tab-${activeTab}`} className="space-y-2">
          {tabPanel}
        </div>

        {/* Multi-step queue with a single opponent confirmation */}
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/20 p-2 space-y-1.5">
          <p className="text-[10px] font-bold text-amber-200">คิวขั้นตอน ({steps.length}/{MAX_MANUAL_STEPS}) — ส่งครั้งเดียว เพื่อให้คู่แข่งยืนยันทั้งหมด</p>
          {steps.length === 0 ? (
            <p className="text-[10px] text-slate-500">ยังไม่มีขั้นตอน — เลือกการกระทำจากแท็บด้านบนเพื่อเพิ่มขั้นตอน</p>
          ) : (
            <ol className="space-y-1">
              {steps.map((step, index) => (
                <li key={`${index}-${step.kind}`} className="flex items-start gap-1.5 text-[10px] text-slate-200">
                  <span className="shrink-0 rounded bg-amber-500/20 border border-amber-500/40 px-1 font-bold text-amber-200">{index + 1}</span>
                  <span className="min-w-0 flex-1">{describeManualOverrideAction(state, step)}</span>
                  <button type="button" aria-label={`ลบขั้นตอนที่ ${index + 1}`} onClick={() => removeStep(index)} className="shrink-0 text-slate-500 hover:text-red-300"><ListX className="w-3.5 h-3.5" /></button>
                </li>
              ))}
            </ol>
          )}
          <button
            type="button"
            disabled={steps.length === 0}
            onClick={() => { onSubmit(steps); setSteps([]); }}
            className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold text-xs flex items-center justify-center gap-2"
          >
            <Check className="w-4 h-4" /> ส่ง {steps.length} ขั้นตอนเพื่อยืนยันจากคู่แข่ง
          </button>
        </div>
      </div>
    </div>
  );
};

interface ManualOverrideBannerProps {
  pending: PendingManualOverride;
  state: GameState;
  meId: string;
  onApprove: () => void;
  onReject: () => void;
}

/** Anti-cheat approval banner: the opponent must Confirm or Reject every staged override. */
export const ManualOverrideBanner: React.FC<ManualOverrideBannerProps> = ({ pending, state, meId, onApprove, onReject }) => {
  const isActor = pending.actorId === meId;
  const context = pending.context;
  return (
    <section aria-label="Manual override approval" aria-live="polite" className="z-30 flex flex-wrap items-center gap-2 border-b border-amber-400/50 bg-red-950/95 px-3 py-2 text-xs text-amber-100">
      <div className="mr-auto min-w-0 space-y-0.5">
        <p className="font-bold">
          Manual Override · {state.players[pending.actorId]?.name ?? pending.actorId}
          {context?.cardName ? ` · ${context.cardName} (${context.cardStatus ?? 'Manual Effect Resolution'})` : ''}
        </p>
        <p className="text-[11px] text-amber-200">{describeManualOverrideAction(state, pending.action)}</p>
        {context?.fallbackReason && (
          <p className="text-[10px] font-semibold text-red-200">สาเหตุ: {context.fallbackReason}</p>
        )}
        {context?.cardText && <p className="text-[10px] text-amber-300/80 line-clamp-2">{context.cardText}</p>}
      </div>
      {isActor ? (
        <span className="flex items-center gap-1.5 text-[11px] text-amber-300">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> รอคู่แข่งยืนยัน…
          {pending.requiredApproverIds && ` (${pending.approvals.length}/${pending.requiredApproverIds.length})`}
        </span>
      ) : (
        <span className="flex items-center gap-2">
          <button type="button" onClick={onApprove} className="rounded bg-emerald-400 px-3 py-1.5 font-bold text-slate-950 flex items-center gap-1"><ShieldCheck className="w-3.5 h-3.5" /> ยืนยัน</button>
          <button type="button" onClick={onReject} className="rounded border border-red-400/70 px-3 py-1.5 font-bold text-red-200 flex items-center gap-1"><ShieldX className="w-3.5 h-3.5" /> ปฏิเสธ</button>
        </span>
      )}
    </section>
  );
};

interface ActivateAbilityModalProps {
  state: GameState;
  actorId: string;
  sourceCard: CardInstance;
  ability: LegalActivatedAbility;
  onConfirm: (bindings: { costInstanceIds: string[]; targetInstanceIds: string[] }) => void;
  onClose: () => void;
}

function findCardInstanceAnywhere(state: GameState, instanceId: string): { card: CardInstance; playerName: string; zoneLabel: string } | null {
  for (const pid of state.playerOrder) {
    const p = state.players[pid];
    if (!p) continue;
    const zones: Array<[readonly CardInstance[], string]> = [
      [p.hand, 'บนมือ'],
      [p.avatarZone, 'Avatar Zone'],
      [p.constructZone, 'Construct Zone'],
      [p.magicZone, 'Magic Zone'],
      [p.hell, 'นรก (Hell)'],
      [p.darkDimension, 'มิติมืด (Dark Dimension)']
    ];
    for (const [list, label] of zones) {
      for (const item of list) {
        if (item.instanceId === instanceId) return { card: item, playerName: p.name, zoneLabel: label };
        const attached = item.attachedInstances.find(att => att.instanceId === instanceId);
        if (attached) return { card: attached, playerName: p.name, zoneLabel: `สวมใส่บน ${item.nameOverride ?? item.card.name}` };
      }
    }
  }
  return null;
}

/**
 * Authoritative cost & target selection modal for Activated Abilities
 * ("สั่งใช้" / "เทิร์นละครั้ง สั่งใช้"). Cancelling leaves game state untouched.
 */
export const ActivateAbilityModal: React.FC<ActivateAbilityModalProps> = ({
  state,
  actorId,
  sourceCard,
  ability,
  onConfirm,
  onClose
}) => {
  const [selectedCosts, setSelectedCosts] = useState<string[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<string[]>([]);
  const activateDialogRef = useDialogA11y({ isOpen: true, onClose });

  useEffect(() => {
    setSelectedCosts([]);
    setSelectedTargets([]);
  }, [ability.sourceInstanceId, ability.abilityIndex, state.stateRevision]);

  const actor = state.players[actorId];
  const isSurvivalBook = ability.targetSpec?.kind === 'hand_blue_avatar';
  const isRm01021GemPayment = ability.costSpec?.kind === 'rm01_021_gem_payment';
  const isGalHandSummon = ability.costSpec?.kind === 'optional_servant_sacrifice';
  const avatarZoneFull = actor ? getRemainingAvatarSlots(actor) <= 0 : false;

  const selectedBlueAvatar = isSurvivalBook && selectedTargets[0]
    ? actor?.hand.find(c => c.instanceId === selectedTargets[0])
    : undefined;
  const discountedBlueCost = selectedBlueAvatar
    ? getEffectiveCost(state, actorId, selectedBlueAvatar, { magicZoneDiscount: 2 })
    : 0;
  const survivalPaymentPool = (actor?.hand ?? []).filter(c => c.instanceId !== selectedBlueAvatar?.instanceId);
  const survivalColorlessIds = selectedBlueAvatar && actor
    ? getColorlessGemInstanceIds(state, actorId, actor.hand)
    : undefined;
  const survivalGemValidation = selectedBlueAvatar && actor
    ? validateGemPayment(actor.hand, selectedBlueAvatar, selectedCosts, discountedBlueCost, { colorlessGemInstanceIds: survivalColorlessIds })
    : null;
  const rm01021RequiredCost = isRm01021GemPayment
    ? getEffectiveCost(state, actorId, sourceCard)
    : 0;
  const rm01021ColorlessIds = isRm01021GemPayment && actor
    ? getColorlessGemInstanceIds(state, actorId, actor.hand)
    : undefined;
  const rm01021GemValidation = isRm01021GemPayment && actor
    ? validateGemPayment(actor.hand, sourceCard, selectedCosts, rm01021RequiredCost, { colorlessGemInstanceIds: rm01021ColorlessIds })
    : null;

  const toggleSelection = (
    id: string,
    list: string[],
    setList: React.Dispatch<React.SetStateAction<string[]>>,
    maxCount: number
  ) => {
    if (list.includes(id)) {
      setList(list.filter(item => item !== id));
    } else if (maxCount === 1) {
      setList([id]);
    } else if (list.length < maxCount) {
      setList([...list, id]);
    }
  };

  const selectedCostGemSum = ability.costSpec?.requiredExactGemSum !== undefined
    ? selectedCosts.reduce((sum, id) => sum + (findCardInstanceAnywhere(state, id)?.card.card.gem ?? 0), 0)
    : 0;

  const selectedDistinctCostNames = new Set(
    selectedCosts
      .map(id => findCardInstanceAnywhere(state, id)?.card)
      .filter((c): c is CardInstance => !!c)
      .map(c => normalizeCardNameText(c.nameOverride ?? c.card.name))
  );

  const costValid = (() => {
    if (isSurvivalBook) {
      return Boolean(selectedBlueAvatar && survivalGemValidation?.valid);
    }
    if (isRm01021GemPayment) {
      return Boolean(rm01021GemValidation?.valid);
    }
    if (!ability.costSpec) return true;
    if (isGalHandSummon) {
      const okCount = selectedCosts.length >= ability.costSpec.minCount && selectedCosts.length <= ability.costSpec.maxCount;
      if (!okCount) return false;
      // Rule Book 3.2: if Avatar Zone is full (4/4 Avatars), at least 1 selected servant must come from avatarZone.
      if (avatarZoneFull) {
        return selectedCosts.some(id => actor?.avatarZone.some(av => av.instanceId === id));
      }
      return true;
    }
    const countValid = selectedCosts.length >= ability.costSpec.minCount && selectedCosts.length <= ability.costSpec.maxCount;
    if (!countValid) return false;
    if (ability.costSpec.distinctNames && selectedDistinctCostNames.size !== selectedCosts.length) {
      return false;
    }
    if (ability.costSpec.requiredExactGemSum !== undefined) {
      return selectedCostGemSum === ability.costSpec.requiredExactGemSum;
    }
    return true;
  })();

  const targetValid = (() => {
    if (!ability.targetSpec || ability.targetSpec.kind === 'hell_choice_pending' || ability.targetSpec.kind === 'none') {
      return true;
    }
    return selectedTargets.length >= ability.targetSpec.minCount && selectedTargets.length <= ability.targetSpec.maxCount;
  })();

  const canConfirm = ability.canActivate && costValid && targetValid;

  const handleSubmit = () => {
    if (!canConfirm) return;
    if (isGalHandSummon) {
      // bt09_020_hand_summon receives sacrificed servant IDs in targetInstanceIds.
      onConfirm({ costInstanceIds: [], targetInstanceIds: selectedCosts });
      return;
    }
    onConfirm({ costInstanceIds: selectedCosts, targetInstanceIds: selectedTargets });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 safe-top safe-bottom"
      onClick={onClose}
    >
      <div
        ref={activateDialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="activate-ability-title"
        onClick={e => e.stopPropagation()}
        className="bot-modal-in rounded-2xl border border-amber-400/60 bg-slate-900 max-w-lg w-full p-4 space-y-3 max-h-[88dvh] overflow-y-auto shadow-2xl outline-none"
      >
        <div className="flex items-start justify-between gap-2 border-b border-amber-500/20 pb-2">
          <div>
            <h3 id="activate-ability-title" className="font-bold text-sm text-amber-300 flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-amber-400" />
              สั่งใช้ความสามารถ — {sourceCard.nameOverride ?? sourceCard.card.name}
            </h3>
            <div className="mt-1 flex flex-wrap gap-1">
              <span className="rounded border border-emerald-400/60 bg-emerald-950/60 px-1.5 py-0.5 text-[9px] font-bold text-emerald-200">
                {ability.label}
              </span>
              {ability.isOncePerTurn && (
                <span className="rounded border border-amber-400/60 bg-amber-950/60 px-1.5 py-0.5 text-[9px] font-bold text-amber-200">
                  เทิร์นละครั้ง
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดหน้าต่างสั่งใช้ความสามารถ"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <p className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-[11px] text-slate-200 leading-relaxed whitespace-pre-line">
          {ability.sourceText}
        </p>

        {/* Cost section (for non-Survival-Book abilities) */}
        {ability.costSpec && !isSurvivalBook && (
          <div className="space-y-1.5">
            <p className="text-[11px] font-bold text-amber-200">
              {ability.costSpec.promptTh}
              {ability.costSpec.requiredExactGemSum !== undefined
                ? ` (GEM รวม: ${selectedCostGemSum}/${ability.costSpec.requiredExactGemSum})`
                : ` (${selectedCosts.length}/${ability.costSpec.maxCount})`}
            </p>
            {isGalHandSummon && (
              <p className="text-[10px] text-sky-300">
                พลังหลังอัญเชิญของ กัล: <b>{sourceCard.card.power + selectedCosts.length * 3} POWER</b>
                {avatarZoneFull && ' (Avatar Zone เต็ม — ต้องส่งข้ารับใช้บน Avatar Zone อย่างน้อย 1 ใบ)'}
              </p>
            )}
            {isRm01021GemPayment && (
              <p className={`text-[10px] font-medium ${rm01021GemValidation?.valid ? 'text-emerald-300' : 'text-amber-300'}`}>
                {rm01021GemValidation?.valid
                  ? `จ่ายค่า Cost ${rm01021RequiredCost} ครบถ้วนพร้อมอัญเชิญ (GEM รวม ${rm01021GemValidation.total})`
                  : `เลือกการ์ดบนมือที่มี GEM สี${sourceCard.card.color}/ไร้สี รวม ≥ ${rm01021RequiredCost} (ตอนนี้ ${rm01021GemValidation?.total ?? 0})`}
              </p>
            )}
            <div className="grid grid-cols-1 gap-1.5 max-h-48 overflow-y-auto">
              {ability.costSpec.candidateIds.map(id => {
                const info = findCardInstanceAnywhere(state, id);
                if (!info) return null;
                const isSelected = selectedCosts.includes(id);
                const normName = normalizeCardNameText(info.card.nameOverride ?? info.card.card.name);
                const duplicateNameBlocked = Boolean(
                  ability.costSpec?.distinctNames &&
                  !isSelected &&
                  selectedDistinctCostNames.has(normName)
                );
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={isSelected}
                    disabled={duplicateNameBlocked}
                    onClick={() => {
                      if (duplicateNameBlocked) return;
                      toggleSelection(id, selectedCosts, setSelectedCosts, ability.costSpec!.maxCount);
                    }}
                    className={`flex items-center gap-2.5 text-left px-2.5 py-2 rounded-xl border text-[11px] transition ${
                      isSelected
                        ? 'border-amber-400 bg-amber-950/50 text-amber-100 ring-1 ring-amber-400/50'
                        : duplicateNameBlocked
                          ? 'border-slate-800 bg-slate-950/40 text-slate-500 opacity-50 cursor-not-allowed'
                          : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-amber-500/60'
                    }`}
                  >
                    <CardFaceThumb card={info.card.card} size="sm" />
                    <span className="min-w-0 flex-1">
                      <span className="font-bold block truncate">
                        {info.card.nameOverride ?? info.card.card.name}
                        {duplicateNameBlocked ? ' (ชื่อซ้ำ)' : ''}
                      </span>
                      <span className="text-[10px] text-slate-400">
                        {info.zoneLabel} · {info.card.card.type} · Cost {info.card.card.cost} · POWER {info.card.card.power}
                        {(ability.costSpec?.requiredExactGemSum !== undefined || isRm01021GemPayment) ? ` · GEM ${info.card.card.gem} (${info.card.card.gemColor ?? 'ไร้สี'})` : ''}
                      </span>
                    </span>
                  </button>
                );
              })}
              {ability.costSpec.candidateIds.length === 0 && isGalHandSummon && (
                <p className="text-[10px] text-slate-400 px-1">ไม่มีข้ารับใช้บนสนาม — สามารถอัญเชิญด้วย POWER ตั้งต้น {sourceCard.card.power} ได้ทันที</p>
              )}
            </div>
          </div>
        )}

        {/* Target section */}
        {ability.targetSpec && ability.targetSpec.kind !== 'none' && (
          <div className="space-y-1.5">
            <p className="text-[11px] font-bold text-sky-200">
              {ability.targetSpec.promptTh}
              {ability.targetSpec.minCount > 0 && ` (${selectedTargets.length}/${ability.targetSpec.maxCount})`}
            </p>
            {ability.targetSpec.kind === 'hell_choice_pending' ? (
              <p className="rounded-lg border border-sky-500/30 bg-sky-950/30 px-2.5 py-2 text-[10px] text-sky-200">
                พบการ์ดที่เข้าเงื่อนไขในนรก {ability.targetSpec.candidateIds.length} ใบ — หลังกดยืนยันจะเปิดหน้าต่างนรกให้เลือกการ์ดทันที
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 max-h-52 overflow-y-auto">
                {ability.targetSpec.candidateIds.map(id => {
                  const info = findCardInstanceAnywhere(state, id);
                  if (!info) return null;
                  const isSelected = selectedTargets.includes(id);
                  const discounted = isSurvivalBook
                    ? getEffectiveCost(state, actorId, info.card, { magicZoneDiscount: 2 })
                    : null;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => {
                        toggleSelection(id, selectedTargets, setSelectedTargets, ability.targetSpec!.maxCount);
                        if (isSurvivalBook) setSelectedCosts([]);
                      }}
                      className={`flex items-center gap-2.5 text-left px-2.5 py-2 rounded-xl border text-[11px] transition ${
                        isSelected
                          ? 'border-sky-400 bg-sky-950/50 text-sky-100 ring-1 ring-sky-400/50'
                          : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-sky-500/60'
                      }`}
                    >
                      <CardFaceThumb card={info.card.card} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="font-bold block truncate">{info.card.nameOverride ?? info.card.card.name}</span>
                        <span className="text-[10px] text-slate-400">
                          {info.playerName} · {info.zoneLabel} · Cost {info.card.card.cost}
                          {discounted !== null && ` → ลดเหลือ ${discounted}`}
                          {' · '}POWER {info.card.card.power}
                          {info.card.card.type === 'Avatar' && (info.card.isRested ? ' · นอน' : ' · ตื่น')}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Survival Book GEM payment picker after selecting Blue Avatar */}
        {isSurvivalBook && selectedBlueAvatar && discountedBlueCost > 0 && (
          <div className="space-y-1.5 rounded-xl border border-emerald-500/40 bg-emerald-950/20 p-2.5">
            <p className="text-[11px] font-bold text-emerald-200">
              จ่าย GEM สำหรับ &quot;{selectedBlueAvatar.card.name}&quot; — ต้องการ Cost {discountedBlueCost} (สีฟ้า)
            </p>
            <div className="grid grid-cols-1 gap-1.5 max-h-44 overflow-y-auto">
              {survivalPaymentPool.map(card => {
                const isSelected = selectedCosts.includes(card.instanceId);
                const unavailableReason = getGemPaymentCardUnavailableReason(card, selectedBlueAvatar, {
                  colorlessGemInstanceIds: survivalColorlessIds
                });
                const gemColors = resolveEffectiveGemColors(card, {
                  colorlessGemInstanceIds: survivalColorlessIds
                });
                const gemColorLabel = gemColors.length === 1 && gemColors[0] === 'ไร้สี'
                  ? 'ไร้สี'
                  : `สี${gemColors.join('/')}`;
                const canToggle = isSelected || !unavailableReason;
                return (
                  <button
                    key={card.instanceId}
                    type="button"
                    disabled={!canToggle}
                    aria-pressed={isSelected}
                    onClick={() => {
                      if (!canToggle) return;
                      toggleSelection(card.instanceId, selectedCosts, setSelectedCosts, survivalPaymentPool.length);
                    }}
                    className={`flex items-center gap-2 text-left px-2.5 py-1.5 rounded-xl border text-[11px] transition disabled:cursor-not-allowed disabled:opacity-50 ${
                      isSelected
                        ? 'border-emerald-400 bg-emerald-950/60 text-emerald-100 ring-1 ring-emerald-400/50'
                        : 'border-slate-700 bg-slate-950 text-slate-200 hover:border-emerald-500/60'
                    }`}
                  >
                    <CardFaceThumb card={card.card} size="sm" />
                    <span className="min-w-0 flex-1">
                      <span className="font-bold block truncate">{card.card.name}</span>
                      <span className="text-[10px] text-slate-400 block">
                        {card.card.type} · GEM {card.card.gem ?? 0} ({gemColorLabel})
                      </span>
                      {unavailableReason && (
                        <span className="text-[10px] text-rose-300 block">{unavailableReason}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
            {survivalGemValidation && !survivalGemValidation.valid && (
              <p className="text-[10px] text-amber-300">
                GEM ที่เลือกยังไม่ถูกต้องหรือยังไม่ถึง {discountedBlueCost} (ปัจจุบัน {survivalGemValidation.total}/{discountedBlueCost})
              </p>
            )}
          </div>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 min-h-11 py-2.5 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold text-xs transition"
          >
            ยกเลิก
          </button>
          <button
            type="button"
            disabled={!canConfirm}
            onClick={handleSubmit}
            className="flex-1 min-h-11 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-black text-xs flex items-center justify-center gap-1.5 transition"
          >
            <Check className="w-4 h-4" /> ยืนยันสั่งใช้ความสามารถ
          </button>
        </div>
      </div>
    </div>
  );
};

