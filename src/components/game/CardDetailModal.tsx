'use client';

import React from 'react';
import { CardInstance } from '../../engine/types';
import { ClassificationBadge, OrnamentDivider, getCardExecutionStatus } from './botTheme';
import { peekRuntimeCompileStatus, type ActivatedClauseInspectorEntry } from '../../engine/ai/runtimeFallback';
import type { LegalActivatedAbility } from '../../engine/legalActions';
import { resolveEffectiveGemColors } from '../../engine/gemPayment';
import { calculateNetPower } from '../../engine/layers';
import { useDialogA11y } from '../ui/useDialogA11y';
import { useIsMobileLandscape } from '../../hooks/useIsMobileLandscape';
import { Loader2, Play, Sparkles, X, Zap } from 'lucide-react';

interface CardDetailModalProps {
  cardInstance: CardInstance | null;
  onClose: () => void;
  /** Effective summon Cost after continuous Land Magic auras (hand cards only). */
  effectiveCost?: number;
  /** Always-available escape hatch into the Phase 8 Universal Manual Effect Resolver. */
  onManualOverride?: () => void;
  /** Engine-verified activated abilities ("สั่งใช้" / "เทิร์นละครั้ง สั่งใช้") on this card. */
  engineActivatedAbilities?: LegalActivatedAbility[];
  /** Triggered when the player clicks to activate a verified engine activated ability. */
  onActivateEngineAbility?: (ability: LegalActivatedAbility) => void;
  /** Phase 10: AI-compiled activated clauses on this field card during Main Phase. */
  activatedClauses?: ActivatedClauseInspectorEntry[];
  /** True while compiling/analyzing the card's AST on inspect. */
  aiCompiling?: boolean;
  /** Optional status/error note for AI activated ability inspection. */
  aiActivationMessage?: string | null;
  /** Triggered when the player clicks "สั่งใช้ความสามารถ" for a specific clause. */
  onActivateAiClause?: (clauseIndex: number) => void;
  /** Clears cached failure and retries AI compilation for this card. */
  onRetryAiCompile?: () => void;
  /** Phase 11.2b: Legal Duo partners on controller's Avatar Zone during Main Phase (Rulebook pp. 20–21). */
  duoPartners?: CardInstance[];
  /** Triggered when the player declares Duo Status with a compatible partner Avatar. */
  onDeclareDuo?: (partnerInstanceId: string) => void;
  /** Navigate to another CardInstance (e.g. an equipped Modification Magic or its host Avatar). */
  onSelectCard?: (card: CardInstance) => void;
  /** Host Avatar when currently inspecting an equipped/attached card. */
  equippedHostAvatar?: CardInstance | null;
}

/**
 * BOT Card Inspector: uncropped original artwork, exact Thai text and the
 * unified Tier 1 + Static AUTO_VERIFIED resolution status. Tap-first: opened by
 * tapping the info corner of any visible card.
 */
export const CardDetailModal: React.FC<CardDetailModalProps> = ({
  cardInstance,
  onClose,
  effectiveCost,
  onManualOverride,
  engineActivatedAbilities,
  onActivateEngineAbility,
  activatedClauses,
  aiCompiling,
  aiActivationMessage,
  onActivateAiClause,
  onRetryAiCompile,
  duoPartners,
  onDeclareDuo,
  onSelectCard,
  equippedHostAvatar
}) => {
  const dialogRef = useDialogA11y({ isOpen: Boolean(cardInstance), onClose });
  const isMobileLandscape = useIsMobileLandscape();
  if (!cardInstance) return null;
  const { card } = cardInstance;
  const displayName = cardInstance.nameOverride ?? card.name;
  const displaySymbol = cardInstance.symbolOverride ?? card.symbol;
  const execStatus = getCardExecutionStatus(card);
  const isAuto = execStatus.isAuto;
  // Phase 9.5 / 13.1: synchronous peek at static bundle + hybrid cache (never fetches).
  const aiCompile = peekRuntimeCompileStatus(card);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`ตรวจการ์ด ${card.name}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-gradient-to-b from-black/85 to-slate-950/90 backdrop-blur-sm p-3 sm:p-4 safe-top safe-bottom"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        onClick={e => e.stopPropagation()}
        className={
          isMobileLandscape
            ? 'bot-modal-in relative w-full max-w-2xl rounded-2xl border border-amber-500/50 bg-slate-900 shadow-[0_0_50px_rgba(251,191,36,0.12),0_24px_60px_rgba(0,0,0,0.7)] overflow-hidden flex flex-row max-h-[90dvh] outline-none'
            : 'bot-modal-in relative w-full max-w-lg rounded-2xl border border-amber-500/50 bg-slate-900 shadow-[0_0_50px_rgba(251,191,36,0.12),0_24px_60px_rgba(0,0,0,0.7)] overflow-hidden flex flex-col md:flex-row max-h-[92dvh] outline-none'
        }
      >
        {/* Close Button */}
        <button
          type="button"
          onClick={onClose}
          aria-label="ปิดหน้าต่างตรวจการ์ด"
          className="absolute top-3 right-3 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-slate-950/85 text-amber-300 border border-amber-500/45 hover:text-slate-950 hover:bg-amber-400 transition"
        >
          <X className="w-5 h-5" aria-hidden="true" />
        </button>

        {/* Original Card Art — uncropped, original aspect ratio */}
        <div
          className={
            isMobileLandscape
              ? 'w-[36%] shrink-0 p-2.5 flex items-center justify-center bg-slate-950/80 border-r border-amber-500/20'
              : 'w-full md:w-1/2 p-4 flex items-center justify-center bg-slate-950/80 border-b md:border-b-0 md:border-r border-amber-500/20'
          }
        >
          <img
            src={card.imageUrl}
            alt={card.name}
            className={
              isMobileLandscape
                ? 'max-h-[80dvh] w-auto max-w-full object-contain rounded-lg shadow-lg bot-card-depth'
                : 'max-h-[38vh] md:max-h-[70vh] w-auto max-w-full object-contain rounded-lg shadow-lg bot-card-depth'
            }
            referrerPolicy="no-referrer"
            crossOrigin="anonymous"
          />
        </div>

        {/* Card Details */}
        <div
          className={
            isMobileLandscape
              ? 'w-[64%] min-h-0 flex-1 p-3 flex flex-col gap-2 overflow-y-auto'
              : 'w-full md:w-1/2 p-4 sm:p-5 flex flex-col gap-3 overflow-y-auto'
          }
        >
          {equippedHostAvatar && (
            <button
              type="button"
              onClick={() => onSelectCard?.(equippedHostAvatar)}
              className="flex w-fit max-w-full items-center gap-1.5 rounded-lg border border-indigo-400/60 bg-indigo-950/75 px-2.5 py-1 text-[11px] font-bold text-indigo-100 hover:bg-indigo-900/90 transition"
            >
              <span className="truncate">
                ← กลับไปดู Avatar ที่สวมใส่ ({equippedHostAvatar.nameOverride ?? equippedHostAvatar.card.name})
              </span>
            </button>
          )}
          <div>
            <div className="flex flex-wrap items-center gap-1.5 pr-10">
              <span className="text-xs px-2 py-0.5 rounded bg-slate-950 text-amber-300 border border-amber-500/40 font-mono">
                {card.printId}
              </span>
              <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-200 font-medium">
                {card.type} {card.subtype ? `(${card.subtype})` : ''}
              </span>
              <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-400">
                {card.rarity}
              </span>
              <ClassificationBadge card={card} size="md" />
              {card.isBias && (
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-fuchsia-950/90 text-fuchsia-200 border border-fuchsia-500/50">
                  ลำเอียง · Casual
                </span>
              )}
            </div>

            <h2 className="text-xl font-bold text-amber-300 mt-2">{displayName}</h2>
            {cardInstance.nameOverride && cardInstance.nameOverride !== card.name && (
              <p className="text-[10px] text-sky-300 mt-0.5">ชื่อเดิม: {card.name}</p>
            )}
          </div>

          <OrnamentDivider />

          {/* Stats */}
          <div className="grid grid-cols-3 gap-2 p-2 rounded-lg border border-amber-500/20 bg-slate-950/80 text-center text-xs">
            <div>
              <span className="text-slate-400 block text-[10px]">ค่าใช้ (Cost)</span>
              <span className="font-bold text-amber-400 text-sm">
                {card.type === 'Magic' || card.type === 'Life' ? '—' : (card.cost ?? 0)}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px]">เจม (GEM)</span>
              <span className="font-bold text-emerald-400 text-sm">{card.gem ?? 0}</span>
              {(card.gem ?? 0) > 0 && (() => {
                const colors = resolveEffectiveGemColors(cardInstance);
                return (
                  <span className="block text-[9px] text-emerald-300/80">
                    {colors.length === 1 && colors[0] === 'ไร้สี'
                      ? 'ไร้สี'
                      : `สี${colors.join('/')}`}
                  </span>
                );
              })()}
            </div>
            <div>
              <span className="text-slate-400 block text-[10px]">พลัง (POWER)</span>
              {(() => {
                const isUnit = card.type === 'Avatar' || card.type === 'Token' || card.type === 'Construct';
                const basePower = card.power ?? 0;
                const effectivePower = isUnit ? calculateNetPower(cardInstance) : basePower;
                const delta = isUnit ? effectivePower - basePower : 0;
                return (
                  <>
                    <span
                      className={`font-bold text-sm ${
                        delta > 0 ? 'text-emerald-400' : delta < 0 ? 'text-amber-300' : 'text-red-400'
                      }`}
                    >
                      {effectivePower}
                    </span>
                    {delta !== 0 && (
                      <span className="block text-[9px] text-slate-400">
                        เดิม {basePower} ({delta > 0 ? `+${delta}` : delta})
                      </span>
                    )}
                  </>
                );
              })()}
            </div>
          </div>

          <p className="text-[11px] text-slate-300">
            หมวด (Symbol): <b className="text-slate-100">{displaySymbol || 'ทั่วไป'}</b>
            {cardInstance.symbolOverride && cardInstance.symbolOverride !== card.symbol && (
              <span className="text-sky-300"> (เดิม: {card.symbol || 'ทั่วไป'})</span>
            )}
            {' · '}สี: <b className="text-slate-100">{card.color}</b>
          </p>

          {effectiveCost !== undefined && effectiveCost !== (card.cost ?? 0) && (
            <p className="rounded-lg border border-sky-500/40 bg-sky-950/40 px-2.5 py-1.5 text-[11px] text-sky-200">
              Cost จาก {card.cost ?? 0} กลายเป็น <b>{effectiveCost}</b> ตาม Land Magic ต่อเนื่องที่กำลังทำงาน
            </p>
          )}

          {/* Exact Thai effect text */}
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-400/90 mb-1 flex items-center gap-1">
              <Sparkles className="w-3.5 h-3.5 text-amber-400" />
              ความสามารถหลัก (Main Effect)
            </h3>
            <div className="p-3 rounded-lg border border-slate-800 bg-slate-950/60 text-xs text-slate-200 leading-relaxed whitespace-pre-line">
              {card.mainEffect || 'ไม่มีความสามารถพิเศษ (Normal Avatar)'}
            </div>
          </div>

          {card.favorText && (
            <div className="text-[11px] italic text-slate-400 border-l-2 border-amber-500/40 pl-2">
              &ldquo;{card.favorText}&rdquo;
            </div>
          )}

          {/* Equipped / Attached Cards on this Avatar (Own or Opponent) */}
          {(cardInstance.attachedInstances?.length ?? 0) > 0 && (
            <div className="rounded-lg border border-indigo-500/45 bg-indigo-950/35 p-2.5 space-y-2 text-[11px]">
              <p className="font-bold text-indigo-200 flex items-center justify-between gap-1.5">
                <span>การ์ดที่สวมใส่อยู่ (Equipped Cards)</span>
                <span className="rounded border border-indigo-400/50 bg-indigo-900/60 px-1.5 py-0.5 text-[10px] font-mono text-indigo-100">
                  {cardInstance.attachedInstances.length} ใบ
                </span>
              </p>
              <div className="space-y-1.5">
                {cardInstance.attachedInstances.map(mod => {
                  const modName = mod.nameOverride ?? mod.card.name;
                  const modSymbol = mod.symbolOverride ?? mod.card.symbol;
                  const snippet = (mod.card.mainEffect || 'ไม่มีข้อความความสามารถ').replace(/\s+/g, ' ').trim();
                  return (
                    <button
                      key={mod.instanceId}
                      type="button"
                      onClick={() => onSelectCard?.(mod)}
                      className="flex w-full items-start gap-2 rounded-lg border border-indigo-400/40 bg-slate-950/75 p-2 text-left hover:border-indigo-300 hover:bg-indigo-950/80 transition cursor-pointer"
                    >
                      <img
                        src={mod.card.imageUrl}
                        alt={modName}
                        crossOrigin="anonymous"
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        className="h-12 w-9 shrink-0 rounded object-cover border border-indigo-500/40"
                        onError={event => { event.currentTarget.style.visibility = 'hidden'; }}
                      />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="font-bold text-indigo-100 truncate">{modName}</span>
                          <span className="rounded bg-indigo-900/70 px-1 py-px text-[9px] text-indigo-200 border border-indigo-500/40">
                            {mod.card.subtype || mod.card.type}
                          </span>
                          {modSymbol && (
                            <span className="rounded bg-slate-800 px-1 py-px text-[9px] text-slate-300">
                              {modSymbol}
                            </span>
                          )}
                        </div>
                        <p className="text-[10px] text-slate-300 line-clamp-2 leading-snug">{snippet}</p>
                        <p className="text-[9px] font-semibold text-indigo-300">แตะเพื่อดูรายละเอียดการ์ดเต็ม</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {(() => {
            const hasOnlyUnsupportedEngineStubs =
              Boolean(engineActivatedAbilities && engineActivatedAbilities.length > 0) &&
              engineActivatedAbilities!.every(
                ab => !ab.canActivate && ab.executionTier !== 'AI_AST' && ab.blockedReason === 'ความสามารถนี้ยังไม่รองรับแบบอัตโนมัติ'
              );
            const hasAiFallbackUi =
              Boolean(aiCompiling || (activatedClauses && activatedClauses.length > 0) || aiActivationMessage);
            const showEngineActivatedSection =
              Boolean(engineActivatedAbilities && engineActivatedAbilities.length > 0) &&
              !(hasOnlyUnsupportedEngineStubs && (aiCompiling || (activatedClauses && activatedClauses.length > 0)));
            const showAiActivatedSection =
              (!engineActivatedAbilities || engineActivatedAbilities.length === 0 || hasOnlyUnsupportedEngineStubs) &&
              hasAiFallbackUi &&
              !showEngineActivatedSection;
            return (
              <>
                {/* Native Engine / Verified AST Activated Abilities ("สั่งใช้" / "เทิร์นละครั้ง สั่งใช้") */}
                {showEngineActivatedSection && engineActivatedAbilities && (
                  <div className="rounded-lg border border-amber-400/50 bg-amber-950/25 p-2.5 space-y-2 text-[11px]">
                    <p className="font-bold text-amber-200 flex items-center gap-1.5">
                      <Zap className="w-3.5 h-3.5 text-amber-400" />
                      ความสามารถสั่งใช้ (Activated Abilities)
                    </p>
                    <div className="space-y-2">
                      {engineActivatedAbilities.map(ability => (
                        <div
                          key={`${ability.sourceInstanceId}:${ability.abilityIndex}`}
                          className="rounded-lg border border-slate-700/80 bg-slate-950/75 p-2 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="rounded border border-emerald-400/60 bg-emerald-950/60 px-1.5 py-0.5 text-[9px] font-bold text-emerald-200">
                              {ability.label}
                            </span>
                            {ability.isOncePerTurn && (
                              <span className="rounded border border-amber-400/60 bg-amber-950/60 px-1.5 py-0.5 text-[9px] font-bold text-amber-200">
                                เทิร์นละครั้ง
                              </span>
                            )}
                            {ability.usedThisTurn && (
                              <span className="rounded border border-red-400/60 bg-red-950/70 px-1.5 py-0.5 text-[9px] font-bold text-red-200">
                                ใช้แล้วเทิร์นนี้
                              </span>
                            )}
                          </div>
                          <p className="text-[10px] text-slate-200 leading-relaxed whitespace-pre-line">{ability.sourceText}</p>
                          <button
                            type="button"
                            disabled={!ability.canActivate || !onActivateEngineAbility}
                            onClick={() => onActivateEngineAbility?.(ability)}
                            className="w-full rounded-lg bg-amber-500 hover:bg-amber-400 disabled:bg-slate-800 disabled:text-slate-400 disabled:border disabled:border-slate-700 px-3 py-2 text-xs font-black text-slate-950 flex items-center justify-center gap-1.5 transition"
                          >
                            <Play className="w-3.5 h-3.5" />
                            {ability.usedThisTurn
                              ? 'ใช้ความสามารถไปแล้วเทิร์นนี้'
                              : `สั่งใช้ความสามารถ (${ability.label})`}
                          </button>
                          {!ability.canActivate && ability.blockedReason && !ability.usedThisTurn && (
                            <p className="text-[10px] text-amber-300/90">{ability.blockedReason}</p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Phase 10: AI Activated Abilities ("สั่งใช้" / "เทิร์นละครั้ง") on Field Cards */}
                {showAiActivatedSection && (
                  <div className="rounded-lg border border-sky-500/40 bg-sky-950/30 p-2.5 space-y-2 text-[11px]">
                    <p className="font-bold text-sky-200 flex items-center gap-1.5">
                      <Zap className="w-3.5 h-3.5 text-amber-400" />
                      ความสามารถสั่งใช้บนสนาม (Activated Abilities)
                    </p>
                    {aiCompiling && (
                      <p className="flex items-center gap-1.5 text-[11px] text-sky-300">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        กำลังวิเคราะห์ความสามารถสั่งใช้ด้วย AI...
                      </p>
                    )}
                    {aiActivationMessage && !aiCompiling && (
                      <div className="space-y-1.5">
                        <p className="text-[10px] text-amber-200">{aiActivationMessage}</p>
                        {onRetryAiCompile && (
                          <button
                            type="button"
                            onClick={onRetryAiCompile}
                            className="rounded-lg border border-sky-400/50 bg-sky-900/50 hover:bg-sky-800/70 px-2.5 py-1 text-[10px] font-bold text-sky-100 transition"
                          >
                            ลองให้ AI แปลอีกครั้ง
                          </button>
                        )}
                      </div>
                    )}
                    {activatedClauses && activatedClauses.length > 0 && (
                      <div className="space-y-2">
                        {activatedClauses.map(entry => (
                          <div
                            key={entry.clauseIndex}
                            className="rounded-lg border border-slate-700/80 bg-slate-950/70 p-2 space-y-1.5"
                          >
                            <div className="flex flex-wrap items-center gap-1">
                              {entry.isOncePerTurn && (
                                <span className="rounded border border-amber-400/60 bg-amber-950/60 px-1.5 py-0.5 text-[9px] font-bold text-amber-200">
                                  เทิร์นละครั้ง
                                </span>
                              )}
                              {entry.usedThisTurn && (
                                <span className="rounded border border-red-400/60 bg-red-950/70 px-1.5 py-0.5 text-[9px] font-bold text-red-200">
                                  ใช้แล้วเทิร์นนี้
                                </span>
                              )}
                            </div>
                            <p className="text-[10px] text-slate-200 leading-relaxed">{entry.sourceText}</p>
                            <button
                              type="button"
                              disabled={!entry.canActivate || !onActivateAiClause}
                              onClick={() => onActivateAiClause?.(entry.clauseIndex)}
                              className="w-full rounded-lg bg-amber-500 hover:bg-amber-400 disabled:bg-slate-800 disabled:text-slate-400 disabled:border disabled:border-slate-700 px-3 py-1.5 text-xs font-black text-slate-950 flex items-center justify-center gap-1.5 transition"
                            >
                              <Play className="w-3.5 h-3.5" />
                              {entry.usedThisTurn
                                ? 'สั่งใช้ความสามารถ (ใช้แล้วเทิร์นนี้)'
                                : 'สั่งใช้ความสามารถ'}
                            </button>
                            {!entry.canActivate && entry.disabledReason && !entry.usedThisTurn && (
                              <p className="text-[10px] text-amber-300/90">{entry.disabledReason}</p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            );
          })()}

          {/* Phase 11.2b: Duo Status declaration (Rulebook Ver. 3.2 pp. 20–21) */}
          {duoPartners && duoPartners.length > 0 && onDeclareDuo && (
            <div className="rounded-lg border border-pink-400/50 bg-pink-950/30 p-2.5 space-y-2">
              <div className="text-[11px] font-bold text-pink-200">
                ประกาศสถานะคู่หู (Duo) — เลือกคู่หูบน Avatar Zone
              </div>
              <div className="space-y-1.5">
                {duoPartners.map(partner => (
                  <button
                    key={partner.instanceId}
                    type="button"
                    onClick={() => onDeclareDuo(partner.instanceId)}
                    className="w-full rounded-lg bg-pink-600 hover:bg-pink-500 px-3 py-1.5 text-xs font-bold text-white transition flex items-center justify-between"
                  >
                    <span>ประกาศคู่หูกับ &quot;{partner.nameOverride ?? partner.card.name}&quot;</span>
                    <span className="text-[10px] opacity-90">POWER {calculateNetPower(partner)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Engine resolution status */}
          <div
            className={`rounded-lg border p-2.5 text-[11px] leading-relaxed ${
              isAuto
                ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
                : 'border-amber-500/40 bg-red-950/40 text-amber-200'
            }`}
          >
            <p className="font-bold flex items-center gap-1.5">
              <ClassificationBadge card={card} size="md" />
              สถานะการแก้ผลโดยเอนจิน
            </p>
            <p className="mt-1 text-slate-300">
              {execStatus.tier === 'ENGINE_VERIFIED'
                ? 'การ์ดนี้ถูกแก้ผลครบถ้วนโดยอัตโนมัติ 100% ตาม Rule Book 3.2'
                : execStatus.tier === 'AUTO_VERIFIED'
                  ? 'การ์ดนี้ผ่านการรับรอง AUTO_VERIFIED (Static AST 0ms) แก้ผลอัตโนมัติครบถ้วนตาม Rule Book 3.2'
                  : `ต้องใช้ช่องทางจัดการด้วยมือ (Manual Fallback) เมื่อเล่น: ${execStatus.reason ?? 'ยังไม่รองรับ'}`}
            </p>
            {!isAuto && aiCompile.status !== 'NOT_COMPILED' && (
              <p className="mt-1 text-[10px] text-sky-300">
                AI Compile: <b>{aiCompile.status}</b>
                {aiCompile.status === 'NEEDS_MANUAL' && aiCompile.failureReasons?.length
                  ? ` — ${aiCompile.failureReasons.join(', ')}`
                  : ''}
              </p>
            )}
            {onManualOverride && (
              <button
                type="button"
                onClick={onManualOverride}
                className="mt-2 w-full rounded-lg border border-amber-400/60 bg-amber-500/10 px-3 py-2 text-xs font-bold text-amber-200 hover:bg-amber-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
              >
                แก้ผลด้วยมือ (Manual Override)
              </button>
            )}
          </div>

          <div className="pt-1 border-t border-slate-800 text-[10px] text-slate-500 flex justify-between">
            <span>{card.creator || 'Battle of Talingchan'}</span>
            <span>Rule Book Ver. 3.2</span>
          </div>
        </div>
      </div>
    </div>
  );
};
