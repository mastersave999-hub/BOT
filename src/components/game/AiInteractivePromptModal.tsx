'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Coins,
  Crosshair,
  Dice1,
  Dice2,
  Dice3,
  Dice4,
  Dice5,
  Dice6,
  Dices,
  Flame,
  Layers,
  ListChecks,
  ShieldAlert,
  Wrench,
  X
} from 'lucide-react';
import type { CardInstance, GameState } from '../../engine/types';
import type { AiEffectAst } from '../../engine/ai/effectAst';
import {
  findActiveFieldSource,
  survivingPlayerIds,
  type AstClauseRequirements
} from '../../engine/ai/astEngineAdapter';
import { validateGenericGemPayment } from '../../engine/gemPayment';
import { calculateNetPower } from '../../engine/layers';
import type { AiTriggerEvent } from '../../engine/ai/runtimeFallback';
import { useDialogA11y } from '../ui/useDialogA11y';

const DICE_FACES = [Dice1, Dice2, Dice3, Dice4, Dice5, Dice6] as const;

export interface PendingAiInteractivePrompt {
  sourceCard: CardInstance;
  ast: AiEffectAst;
  requirements: AstClauseRequirements;
  mode: 'ACTIVATE' | 'PLACEMENT' | 'TRIGGER';
  logType: string;
  baseState: GameState;
  preLogs?: string[];
  triggerEvent?: AiTriggerEvent;
  includeJuti?: boolean;
  selectedModalOptionIndex?: number;
  diceRollResults?: number[];
  finalizeMagicCast?: boolean;
  /** Phase 11.2b: Queue ID in `GameState.pendingInteractiveTriggers` when mode === 'TRIGGER'. */
  pendingTriggerId?: string;
}

interface AiInteractivePromptModalProps {
  prompt: PendingAiInteractivePrompt;
  actorId: string;
  onConfirm: (selection: {
    costInstanceIds: string[];
    selectedTargetIds: string[];
    selectedModalOptionIndex?: number;
    diceRollResults?: number[];
  }) => void;
  onCancel: () => void;
  onFallbackManual?: () => void;
}

function findCardForPrompt(
  state: GameState,
  actorId: string,
  instanceId: string
): { card: CardInstance; ownerName: string; zoneLabel: string } | undefined {
  const active = findActiveFieldSource(state, instanceId);
  if (active) {
    const ownerName = active.playerId
      ? (active.playerId === actorId ? 'ฝ่ายเรา' : state.players[active.playerId]?.name ?? active.playerId)
      : (active.instance.controllerId === actorId ? 'ฝ่ายเรา' : state.players[active.instance.controllerId]?.name ?? active.instance.controllerId);
    const zoneLabel = active.zone === 'avatarZone'
      ? 'Avatar Zone'
      : active.zone === 'constructZone'
        ? 'Construct Zone'
        : active.zone === 'landMagicZone'
          ? 'Land Zone'
          : 'Magic Zone';
    return { card: active.instance, ownerName, zoneLabel };
  }
  for (const playerId of survivingPlayerIds(state)) {
    const player = state.players[playerId];
    if (!player) continue;
    const ownerName = playerId === actorId ? 'ฝ่ายเรา' : player.name;
    const handCard = player.hand.find(c => c.instanceId === instanceId);
    if (handCard) return { card: handCard, ownerName, zoneLabel: 'บนมือ' };
    const hellCard = player.hell.find(c => c.instanceId === instanceId);
    if (hellCard) return { card: hellCard, ownerName, zoneLabel: 'นรก' };
    const deckCard = player.deck.find(c => c.instanceId === instanceId);
    if (deckCard) return { card: deckCard, ownerName, zoneLabel: 'Deck' };
    const darkCard = player.darkDimension.find(c => c.instanceId === instanceId);
    if (darkCard) return { card: darkCard, ownerName, zoneLabel: 'มิติมืด' };
  }
  return undefined;
}

/**
 * Phase 10: Interactive Cost & Target bridging modal for AI-compiled abilities.
 * Displays ONLY deterministic legal candidates computed by `analyzeAstClauseRequirements()`.
 * Cancelling returns cleanly with zero Cost paid and zero GameState mutations.
 */
export const AiInteractivePromptModal: React.FC<AiInteractivePromptModalProps> = ({
  prompt,
  actorId,
  onConfirm,
  onCancel,
  onFallbackManual
}) => {
  const { costPrompt, targetPrompt, modalPrompt, dicePrompt, sourceText } = prompt.requirements;
  const [selectedCosts, setSelectedCosts] = useState<string[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<string[]>([]);
  const [diceRolling, setDiceRolling] = useState<boolean>(false);
  const [tumblingFaces, setTumblingFaces] = useState<number[]>(() =>
    Array.from({ length: dicePrompt?.count ?? 1 }, () => 1)
  );
  const [rolledResults, setRolledResults] = useState<number[] | null>(
    () => (prompt.diceRollResults?.length ? prompt.diceRollResults : null)
  );
  const diceTimersRef = useRef<{ tick?: ReturnType<typeof setInterval>; stop?: ReturnType<typeof setTimeout> }>({});

  useEffect(() => () => {
    if (diceTimersRef.current.tick) clearInterval(diceTimersRef.current.tick);
    if (diceTimersRef.current.stop) clearTimeout(diceTimersRef.current.stop);
  }, []);

  const handleRollDice = () => {
    if (!dicePrompt || diceRolling || rolledResults) return;
    const count = dicePrompt.count;
    const finalRolls = Array.from({ length: count }, () => Math.floor(Math.random() * 6) + 1);
    setDiceRolling(true);
    diceTimersRef.current.tick = setInterval(() => {
      setTumblingFaces(Array.from({ length: count }, () => Math.floor(Math.random() * 6) + 1));
    }, 80);
    diceTimersRef.current.stop = setTimeout(() => {
      if (diceTimersRef.current.tick) clearInterval(diceTimersRef.current.tick);
      setTumblingFaces(finalRolls);
      setRolledResults(finalRolls);
      setDiceRolling(false);
    }, 850);
  };

  const defaultModalIndex = useMemo(
    () => prompt.selectedModalOptionIndex ?? modalPrompt?.options.find(opt => opt.legal)?.index,
    [modalPrompt, prompt.selectedModalOptionIndex]
  );
  const [selectedModalOptionIndex, setSelectedModalOptionIndex] = useState<number | undefined>(defaultModalIndex);

  const actorHand = prompt.baseState.players[actorId]?.hand ?? [];

  const costValidation = useMemo(() => {
    if (!costPrompt) return { ready: true, effectiveIds: [] as string[], gemTotal: 0 };
    if (costPrompt.kind === 'pay_gem') {
      const check = validateGenericGemPayment(
        actorHand,
        selectedCosts,
        costPrompt.requiredCount,
        new Set(costPrompt.candidateIds)
      );
      return {
        ready: check.valid,
        effectiveIds: check.effectiveSelectedIds ?? [],
        gemTotal: check.total
      };
    }
    return {
      ready: selectedCosts.length === costPrompt.requiredCount,
      effectiveIds: selectedCosts,
      gemTotal: 0
    };
  }, [actorHand, costPrompt, selectedCosts]);

  const modalReady = !modalPrompt || (
    selectedModalOptionIndex !== undefined &&
    modalPrompt.options.some(opt => opt.index === selectedModalOptionIndex && opt.legal)
  );
  const diceReady = !dicePrompt || (
    !diceRolling && !!rolledResults && rolledResults.length >= dicePrompt.count
  );
  const minTargets = targetPrompt?.minCount ?? targetPrompt?.requiredCount ?? 0;
  const targetsReady = !targetPrompt || (selectedTargets.length >= minTargets && selectedTargets.length <= targetPrompt.requiredCount);
  const canConfirm = costValidation.ready && modalReady && diceReady && targetsReady;

  const toggleCost = (id: string) => {
    if (!costPrompt) return;
    setSelectedCosts(prev => {
      if (prev.includes(id)) return prev.filter(item => item !== id);
      if (costPrompt.kind !== 'pay_gem' && prev.length >= costPrompt.requiredCount) {
        return costPrompt.requiredCount === 1 ? [id] : prev;
      }
      return [...prev, id];
    });
  };

  const toggleTarget = (id: string) => {
    if (!targetPrompt) return;
    setSelectedTargets(prev => {
      if (prev.includes(id)) return prev.filter(item => item !== id);
      if (prev.length >= targetPrompt.requiredCount) {
        return targetPrompt.requiredCount === 1 ? [id] : prev;
      }
      return [...prev, id];
    });
  };

  const costCards = useMemo(
    () => (costPrompt?.candidateIds ?? [])
      .map(id => ({ id, info: findCardForPrompt(prompt.baseState, actorId, id) }))
      .filter((entry): entry is { id: string; info: NonNullable<ReturnType<typeof findCardForPrompt>> } => !!entry.info),
    [actorId, costPrompt, prompt.baseState]
  );

  const targetCards = useMemo(
    () => (targetPrompt?.candidateIds ?? [])
      .map(id => ({ id, info: findCardForPrompt(prompt.baseState, actorId, id) }))
      .filter((entry): entry is { id: string; info: NonNullable<ReturnType<typeof findCardForPrompt>> } => !!entry.info),
    [actorId, prompt.baseState, targetPrompt]
  );

  const dialogRef = useDialogA11y({ isOpen: true, onClose: onCancel });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`เลือก Cost และเป้าหมายสำหรับ ${prompt.sourceCard.card.name}`}
      className="fixed inset-0 z-[55] flex items-center justify-center bg-slate-950/85 backdrop-blur-sm p-3 sm:p-4 safe-top safe-bottom"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="bot-modal-in w-full max-w-lg rounded-2xl border border-amber-500/60 bg-slate-900 p-4 shadow-2xl space-y-3 max-h-[90dvh] overflow-y-auto outline-none"
      >
        <div className="flex items-start justify-between gap-2 border-b border-amber-500/20 pb-2">
          <div className="min-w-0">
            <h3 className="text-sm font-black text-amber-300 flex items-center gap-1.5">
              <Crosshair className="w-4 h-4 shrink-0" />
              เลือกเงื่อนไขความสามารถ — {prompt.sourceCard.card.name}
            </h3>
            <p className="mt-1 text-[11px] text-slate-300 leading-relaxed whitespace-pre-line">
              {sourceText}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="ยกเลิกการใช้ความสามารถ"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-800 hover:text-white transition"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Step 1: Cost Selection */}
        {costPrompt && (
          <div className="rounded-xl border border-amber-500/40 bg-slate-950/70 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
                {costPrompt.kind === 'pay_gem' ? <Coins className="w-3.5 h-3.5 text-emerald-400" /> : <Layers className="w-3.5 h-3.5 text-amber-400" />}
                {costPrompt.label}
              </p>
              <span className={`text-[11px] font-bold px-2 py-0.5 rounded border ${
                costValidation.ready
                  ? 'border-emerald-500/60 bg-emerald-950/60 text-emerald-200'
                  : 'border-amber-500/40 bg-amber-950/50 text-amber-200'
              }`}>
                {costPrompt.kind === 'pay_gem'
                  ? `GEM ${costValidation.gemTotal}/${costPrompt.requiredCount}`
                  : `เลือกแล้ว ${selectedCosts.length}/${costPrompt.requiredCount}`}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-44 overflow-y-auto pr-1">
              {costCards.map(({ id, info }) => {
                const isSelected = selectedCosts.includes(id);
                const isEffective = costPrompt.kind !== 'pay_gem' || costValidation.effectiveIds.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => toggleCost(id)}
                    aria-pressed={isSelected}
                    className={`rounded-lg border p-2 text-left transition ${
                      isSelected
                        ? isEffective
                          ? 'border-emerald-400 bg-emerald-950/60 text-white'
                          : 'border-amber-400 bg-amber-950/50 text-amber-100'
                        : 'border-slate-700 bg-slate-900/90 text-slate-200 hover:border-amber-500/60'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <img
                        src={info.card.card.imageUrl}
                        alt={info.card.card.name}
                        crossOrigin="anonymous"
                        referrerPolicy="no-referrer"
                        className="h-10 w-7 shrink-0 rounded object-cover"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[11px] font-bold">{info.card.card.name}</p>
                        <p className="text-[10px] text-slate-400">
                          {costPrompt.kind === 'pay_gem'
                            ? `GEM ${info.card.card.gem ?? 0} · ${info.card.card.color}`
                            : `${info.card.card.type} · ${info.zoneLabel}`}
                        </p>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
            {costPrompt.kind === 'pay_gem' && selectedCosts.length > costValidation.effectiveIds.length && (
              <p className="text-[10px] text-amber-300">
                GEM ครบตามจำนวนแล้ว — การ์ดส่วนเกินที่ไม่ได้ใช้จะยังคงอยู่บนมือตามกฎ Rulebook 3.2
              </p>
            )}
          </div>
        )}

        {/* Step 1.5: Modal Choice ("เลือกปฏิบัติ") */}
        {modalPrompt && (
          <div className="rounded-xl border border-amber-500/40 bg-slate-950/70 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
                <ListChecks className="w-3.5 h-3.5 text-amber-400" />
                {modalPrompt.promptLabel}
              </p>
              <span className={`text-[11px] font-bold px-2 py-0.5 rounded border ${
                modalReady
                  ? 'border-emerald-500/60 bg-emerald-950/60 text-emerald-200'
                  : 'border-amber-500/40 bg-amber-950/50 text-amber-200'
              }`}>
                เลือกปฏิบัติ
              </span>
            </div>
            <div className="space-y-1.5">
              {modalPrompt.options.map(option => {
                const isSelected = selectedModalOptionIndex === option.index && option.legal;
                return (
                  <button
                    key={option.index}
                    type="button"
                    disabled={!option.legal}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedModalOptionIndex(option.index)}
                    className={`w-full rounded-lg border px-2.5 py-2 text-left transition space-y-0.5 ${
                      !option.legal
                        ? 'border-slate-800 bg-slate-900/50 text-slate-500 opacity-60 cursor-not-allowed'
                        : isSelected
                          ? 'border-amber-400 bg-amber-950/60 text-amber-100'
                          : 'border-slate-700 bg-slate-900/90 text-slate-200 hover:border-amber-500/60'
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
                        {option.index + 1})
                      </span>
                      <span className="text-[11px] font-semibold leading-snug">{option.label}</span>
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
          </div>
        )}

        {/* Step 2: Target Selection */}
        {targetPrompt && (
          <div className="rounded-xl border border-sky-500/40 bg-slate-950/70 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-sky-200 flex items-center gap-1.5">
                <Flame className="w-3.5 h-3.5 text-sky-400" />
                {targetPrompt.label}
              </p>
              <span className={`text-[11px] font-bold px-2 py-0.5 rounded border ${
                targetsReady
                  ? 'border-emerald-500/60 bg-emerald-950/60 text-emerald-200'
                  : 'border-sky-500/40 bg-sky-950/50 text-sky-200'
              }`}>
                เลือกแล้ว {selectedTargets.length}/
                {minTargets < targetPrompt.requiredCount
                  ? `${minTargets}–${targetPrompt.requiredCount}`
                  : targetPrompt.requiredCount}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-52 overflow-y-auto pr-1">
              {targetCards.map(({ id, info }) => {
                const isSelected = selectedTargets.includes(id);
                const netPower = info.card.card.type === 'Avatar' ? calculateNetPower(info.card) : null;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => toggleTarget(id)}
                    aria-pressed={isSelected}
                    className={`rounded-lg border p-2 text-left transition ${
                      isSelected
                        ? 'border-sky-400 bg-sky-950/70 text-white shadow-[0_0_12px_rgba(56,189,248,0.25)]'
                        : 'border-slate-700 bg-slate-900/90 text-slate-200 hover:border-sky-500/60'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <img
                        src={info.card.card.imageUrl}
                        alt={info.card.card.name}
                        crossOrigin="anonymous"
                        referrerPolicy="no-referrer"
                        className="h-11 w-8 shrink-0 rounded object-cover"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[11px] font-bold">{info.card.card.name}</p>
                        <p className="text-[10px] text-slate-400">
                          {info.ownerName} · {info.zoneLabel}
                        </p>
                        <p className="text-[10px] text-amber-300">
                          {netPower !== null ? `PWR ${netPower} · ` : ''}Cost {info.card.card.cost}
                          {info.card.isRested ? ' · นอน' : ''}
                        </p>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Step 2.5: Interactive Dice Roller (ทอยลูกเต๋า) */}
        {dicePrompt && (
          <div className="rounded-xl border border-amber-400/50 bg-slate-950/80 p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
                <Dices className="w-4 h-4 text-amber-400" />
                {dicePrompt.label}
              </p>
              {rolledResults && (
                <span className="rounded-full border border-emerald-400/60 bg-emerald-950/70 px-2 py-0.5 text-[10px] font-bold text-emerald-200">
                  รวม {rolledResults.reduce((s, r) => s + r, 0)} · {rolledResults.every(r => r % 2 === 0) ? 'ออกคู่ (EVEN)' : 'ออกคี่ (ODD)'}
                </span>
              )}
            </div>

            <div className="flex items-center justify-center gap-4 py-2">
              {Array.from({ length: dicePrompt.count }, (_, idx) => {
                const faceVal = rolledResults ? rolledResults[idx] : (tumblingFaces[idx] ?? 1);
                const FaceIcon = DICE_FACES[Math.max(0, Math.min(5, faceVal - 1))];
                return (
                  <div
                    key={idx}
                    className={`flex flex-col items-center gap-1 rounded-2xl border px-4 py-3 transition ${
                      rolledResults
                        ? 'border-amber-400 bg-amber-950/40 shadow-[0_0_20px_rgba(251,191,36,0.3)]'
                        : diceRolling
                          ? 'border-amber-500/60 bg-slate-900 animate-bounce'
                          : 'border-slate-700 bg-slate-900/80'
                    }`}
                  >
                    <FaceIcon
                      className={`h-12 w-12 ${
                        rolledResults ? 'text-amber-300' : diceRolling ? 'text-amber-400/80' : 'text-slate-400'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="text-sm font-black text-white">
                      {rolledResults ? faceVal : diceRolling ? '...' : '?'}
                    </span>
                  </div>
                );
              })}
            </div>

            {!rolledResults && (
              <button
                type="button"
                disabled={diceRolling}
                onClick={handleRollDice}
                data-testid="ai-roll-dice-button"
                className="w-full rounded-xl bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 disabled:opacity-50 py-2.5 text-xs font-black text-slate-950 flex items-center justify-center gap-2 shadow-lg transition"
              >
                <Dices className="w-4 h-4" />
                {diceRolling ? 'กำลังทอยลูกเต๋า...' : `กดทอยลูกเต๋า (${dicePrompt.count} ลูก)`}
              </button>
            )}
          </div>
        )}

        <div className="rounded-lg border border-slate-800 bg-slate-950/50 px-2.5 py-1.5 text-[10px] text-slate-400 flex items-center gap-1.5">
          <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          ระบบจะจ่าย Cost และแก้ผลพร้อมกันแบบ All-or-Nothing ตาม Rulebook v3.2 หากกดยกเลิกจะไม่เสียทรัพยากรใดๆ
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={!canConfirm}
            onClick={() => onConfirm({
              costInstanceIds: costValidation.effectiveIds,
              selectedTargetIds: selectedTargets,
              ...(selectedModalOptionIndex !== undefined ? { selectedModalOptionIndex } : {}),
              ...(rolledResults?.length ? { diceRollResults: rolledResults } : {})
            })}
            className="flex-1 min-w-[140px] rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 px-3 py-2 text-xs font-black text-slate-950 flex items-center justify-center gap-1.5 transition"
          >
            <Check className="w-4 h-4" />
            {dicePrompt && rolledResults ? 'ยืนยันผลลูกเต๋าและดำเนินการต่อ' : 'ยืนยันสั่งใช้ความสามารถ'}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-xl border border-slate-600 bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs font-bold text-slate-200 transition"
          >
            ยกเลิก
          </button>
          {onFallbackManual && (
            <button
              type="button"
              onClick={onFallbackManual}
              title="เปิดตัวแก้ผลด้วยมือ (Manual Override)"
              className="rounded-xl border border-amber-500/40 bg-amber-950/30 hover:bg-amber-900/40 px-2.5 py-2 text-[11px] font-bold text-amber-200 flex items-center gap-1 transition"
            >
              <Wrench className="w-3.5 h-3.5" />
              แก้ผลด้วยมือ
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
