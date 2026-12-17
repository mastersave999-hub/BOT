import type { CardInstance } from './types';
import { avatarHasColor, avatarHasSymbol, cardMatchesDelimitedName, cardMatchesName } from './layers';

export interface GemPaymentOptions {
  /** InstanceIds whose Gem is treated as ไร้สี (colorless) by an active continuous aura (e.g. "สภาแบงค์" BT06-061). */
  colorlessGemInstanceIds?: ReadonlySet<string>;
}

export interface GemPaymentValidation {
  valid: boolean;
  total: number;
  exactGemPaid: boolean;
  /**
   * The selected ids after trimming unnecessary cards (Rule Book 3.2 p.6: once
   * the Cost is covered the player may not pay more, so the engine resolves a
   * covering-but-oversized selection down to its minimal legal payment). Only
   * present when `valid` and `requiredCost > 0`; callers must discard exactly
   * these cards, leaving the trimmed ones in hand.
   */
  effectiveSelectedIds?: string[];
}

const COLORLESS_GEM_COLORS = new Set(['ไร้สี', 'ไม่มีสี', 'สีขาว', 'ขาว', 'colorless', 'white']);

export function isColorlessGemColor(color: string | null | undefined): boolean {
  if (!color) return false;
  return COLORLESS_GEM_COLORS.has(color.trim().toLowerCase());
}

/**
 * Resolves printed `#` conditional GEM overrides when paying for a specific target card
 * (e.g. BT10-045 นักข่าวสาว เดย์วัน: `#เมื่อการ์ดใบนี้ถูกใช้เป็น Cost เพื่ออัญเชิญ Avatar "ตำรวจ" การ์ดใบนี้จะถือว่ามี GEM 5 ไร้สี`).
 */
function resolveConditionalCostGemOverride(
  paymentCard: CardInstance,
  targetCard?: CardInstance
): { gem: number; color: string } | null {
  if (!targetCard || targetCard.card.type !== 'Avatar') return null;
  const text = paymentCard.card.mainEffect ?? '';
  if (!text) return null;
  const regex = /#เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*Avatar\s*"([^"]+)"\s*การ์ดใบนี้จะถือว่ามี\s*GEM\s*(\d+)\s*(ไร้สี|สี[^\s]+)/g;
  for (const match of text.matchAll(regex)) {
    const requiredName = match[1].trim();
    const gemValue = Number(match[2]);
    const rawColor = match[3].trim();
    if (!requiredName || !Number.isFinite(gemValue)) continue;
    if (cardMatchesName(targetCard, requiredName, false)) {
      const normalizedColor = isColorlessGemColor(rawColor)
        ? 'ไร้สี'
        : rawColor.replace(/^สี/, '');
      return { gem: Math.max(0, gemValue), color: normalizedColor };
    }
  }
  // BT07-006 ("อนันตวดี ราชินีแห่งนาค"):
  // "เมื่อการ์ดใบนี้ถูกใช้เป็น Cost เพื่ออัญเชิญ อนันต์ ราชาแห่งนาค Avatar ใบนี้จะถือว่ามี 6 GEM สีแดง"
  const bt07006Regex = /เมื่อการ์ดใบนี้ถูกใช้เป็น(?:ค่า)?\s*Cost\s*เพื่ออัญเชิญ\s*(?:Avatar\s*)?["“]?([^"”\n:]+?)["”]?\s*(?:Avatar|การ์ด)\s*ใบนี้จะถือว่ามี\s*(\d+)\s*GEM\s*(ไร้สี|สี[^\s]+)/gu;
  for (const match of text.matchAll(bt07006Regex)) {
    const requiredName = match[1].trim();
    const gemValue = Number(match[2]);
    const rawColor = match[3].trim();
    if (!requiredName || !Number.isFinite(gemValue)) continue;
    if (cardMatchesName(targetCard, requiredName, false)) {
      const normalizedColor = isColorlessGemColor(rawColor)
        ? 'ไร้สี'
        : rawColor.replace(/^สี/, '');
      return { gem: Math.max(0, gemValue), color: normalizedColor };
    }
  }
  // BT09-012 / BT09-013 / BT09-014 ("กุ่ย/ฮอล/นาย หน้าตาดี"):
  // "#สามารถใช้การ์ดใบนี้เป็น Cost ในการอัญเชิญ Avatar "กุ่ย" , "ฮอล" หรือ "นาย" ได้โดยที่จะถือว่าเป็น Gem ไร้สี"
  if (
    targetCard.card.type === 'Avatar' &&
    /#\s*สามารถใช้การ์ดใบนี้เป็น(?:ค่า)?\s*Cost\s*ในการอัญเชิญ\s*Avatar\s*["“]กุ่ย["”]\s*,?\s*["“]ฮอล["”]\s*หรือ\s*["“]นาย["”]\s*ได้โดยที่จะถือว่าเป็น\s*Gem\s*ไร้สี/iu.test(text) &&
    ['กุ่ย', 'ฮอล', 'นาย'].some(name => cardMatchesDelimitedName(targetCard, name))
  ) {
    return { gem: Math.max(0, paymentCard.card.gem ?? 0), color: 'ไร้สี' };
  }
  return null;
}

export function getEffectiveGemValue(
  paymentCard: CardInstance,
  targetCard?: CardInstance
): number {
  const override = resolveConditionalCostGemOverride(paymentCard, targetCard);
  if (override !== null) return override.gem;
  return Math.max(0, paymentCard.card.gem ?? 0);
}

export function resolveEffectiveGemColor(
  paymentCard: CardInstance,
  options: GemPaymentOptions = {},
  targetCard?: CardInstance
): string {
  if (options.colorlessGemInstanceIds?.has(paymentCard.instanceId)) {
    return 'ไร้สี';
  }
  const override = resolveConditionalCostGemOverride(paymentCard, targetCard);
  if (override !== null) {
    return override.color;
  }
  const rawGemColor = paymentCard.card.gemColor?.trim();
  if (rawGemColor) {
    return isColorlessGemColor(rawGemColor) ? 'ไร้สี' : rawGemColor;
  }
  // GEM color is strictly independent of card color: only an explicit printed gemColor is colored;
  // otherwise the printed GEM is white/colorless (e.g. SD01-006 is a red Avatar with 4 white GEMs).
  return 'ไร้สี';
}

export function resolveEffectiveGemColors(
  paymentCard: CardInstance,
  options: GemPaymentOptions = {},
  targetCard?: CardInstance
): string[] {
  if (options.colorlessGemInstanceIds?.has(paymentCard.instanceId)) {
    return ['ไร้สี'];
  }
  const override = resolveConditionalCostGemOverride(paymentCard, targetCard);
  if (override !== null) {
    return [override.color];
  }
  const printedMulti = paymentCard.card.gemColors
    ?.map(c => c.trim())
    .filter(Boolean)
    .map(c => (isColorlessGemColor(c) ? 'ไร้สี' : c));
  if (printedMulti && printedMulti.length > 0) {
    return printedMulti;
  }
  return [resolveEffectiveGemColor(paymentCard, options, targetCard)];
}

export function getGemPaymentCardUnavailableReason(
  paymentCard: CardInstance,
  targetCard: CardInstance,
  options: GemPaymentOptions = {}
): string | null {
  if (paymentCard.instanceId === targetCard.instanceId) {
    return 'ไม่สามารถใช้การ์ดที่จะลงมาจ่าย Cost ให้ตัวเองได้';
  }
  if (targetCard.card.type !== 'Avatar' && targetCard.card.type !== 'Construct') {
    return 'GEM ใช้ได้กับ Avatar หรือ Construct เท่านั้น';
  }
  // Rule Book 3.2 pp.3–4, 7, 17: ANY hand card (Avatar, Magic, Construct) with GEM >= 1 may pay Cost.
  if (paymentCard.card.type !== 'Avatar' && paymentCard.card.type !== 'Magic' && paymentCard.card.type !== 'Construct') {
    return 'การ์ดประเภทนี้ไม่สามารถใช้จ่าย GEM Cost ได้';
  }

  // "ไดบาเรีย" (KD04-005): "#การ์ดใบนี้ใช้เป็น Cost การอัญเชิญได้เฉพาะ Avatar {Symbol X} ที่มีสีของ Avatar เป็นสี Y เท่านั้น"
  const costOnly = (paymentCard.card.mainEffect ?? '').match(
    /การ์ดใบนี้ใช้เป็น Cost การอัญเชิญได้เฉพาะ\s*Avatar\s*\{\s*Symbol\s+([^}]+)\}\s*ที่มีสีของ Avatar เป็นสี(\S+?)\s*เท่านั้น/u
  );
  if (costOnly) {
    const requiredSymbol = costOnly[1].trim();
    const requiredColor = costOnly[2].trim();
    if (targetCard.card.type !== 'Avatar' ||
      !avatarHasSymbol(targetCard, requiredSymbol) ||
      !avatarHasColor(targetCard, requiredColor)) {
      return `${paymentCard.card.name} ใช้เป็น Cost ได้เฉพาะ Avatar {Symbol ${requiredSymbol}} สี${requiredColor}`;
    }
  }

  // "นางลักษมี" (PRMO-063) & "อนันตวดี ราชินีแห่งนาค" (BT07-006 / SL02-001):
  // "การ์ดใบนี้ใช้เป็น Cost การอัญเชิญได้เฉพาะ Avatar {symbol X} เท่านั้น"
  const costSymbolOnly = (paymentCard.card.mainEffect ?? '').match(
    /การ์ดใบนี้ใช้เป็น\s*Cost\s*การอัญเชิญได้เฉพาะ\s*Avatar\s*(?:\{\s*[Ss]ymbol\s+([^}]+)\}([^\s]*)|[Ss]ymbol\s+([^\s]+))\s*เท่านั้น/u
  );
  if (costSymbolOnly) {
    const requiredSymbol = `${costSymbolOnly[1] ?? costSymbolOnly[3] ?? ''}${costSymbolOnly[2] ?? ''}`.trim();
    if (
      targetCard.card.type !== 'Avatar' ||
      !avatarHasSymbol(targetCard, requiredSymbol)
    ) {
      return `${paymentCard.card.name} ใช้เป็น Cost การอัญเชิญได้เฉพาะ Avatar {Symbol ${requiredSymbol}} เท่านั้น`;
    }
  }

  const gem = getEffectiveGemValue(paymentCard, targetCard);
  if (!Number.isFinite(gem) || gem < 1) return 'GEM 0 ไม่สามารถใช้จ่าย Cost ได้';

  const gemColors = resolveEffectiveGemColors(paymentCard, options, targetCard);
  const matchesTargetColor = gemColors.some(gemColor => avatarHasColor(targetCard, gemColor));
  if (!gemColors.includes('ไร้สี') && !matchesTargetColor) {
    return gemColors.length > 1
      ? `GEM สี${gemColors.join('/')} ใช้ได้กับการ์ดสี${gemColors.join(' หรือ สี')}เท่านั้น`
      : `GEM สี${gemColors[0]} ใช้ได้กับการ์ดสี${gemColors[0]}เท่านั้น`;
  }

  return null;
}

/**
 * Single shared GEM payment eligibility check across Avatar Summoning,
 * Construct Building, engine validation, AI planning, and payment UI.
 */
export function isCardEligibleForGemPayment(
  paymentCard: CardInstance,
  targetCard: CardInstance,
  options: GemPaymentOptions = {}
): boolean {
  return getGemPaymentCardUnavailableReason(paymentCard, targetCard, options) === null;
}

export function getSelectedGemTotal(
  hand: CardInstance[],
  selectedIds: string[],
  targetCard?: CardInstance
): number {
  const selectedIdSet = new Set(selectedIds);
  return hand.reduce(
    (total, card) =>
      selectedIdSet.has(card.instanceId) ? total + getEffectiveGemValue(card, targetCard) : total,
    0
  );
}

/**
 * Trims a covering GEM selection down to its minimal legal payment (Rule Book
 * 3.2 p.6: once the Cost is covered the player may not pay more — e.g. Cost 4
 * cannot be paid with GEM 4 + GEM 1). Retained for helpers that auto-pick a
 * minimal subset from a larger candidate pool.
 */
export function trimGemPaymentToMinimal(
  hand: CardInstance[],
  targetCard: CardInstance,
  selectedIds: string[],
  requiredCost: number,
  options: GemPaymentOptions = {}
): string[] {
  const byId = new Map(hand.map(card => [card.instanceId, card]));
  const selected = selectedIds
    .map(id => byId.get(id))
    .filter((card): card is CardInstance => !!card && isCardEligibleForGemPayment(card, targetCard, options));
  const removed = new Set<string>();
  let total = selected.reduce((sum, card) => sum + getEffectiveGemValue(card, targetCard), 0);
  const ascending = [...selected].sort((left, right) => getEffectiveGemValue(left, targetCard) - getEffectiveGemValue(right, targetCard));
  for (const card of ascending) {
    const gem = getEffectiveGemValue(card, targetCard);
    if (total - gem < requiredCost) break;
    total -= gem;
    removed.add(card.instanceId);
  }
  return selectedIds.filter(id => !removed.has(id));
}

export function validateGemPayment(
  hand: CardInstance[],
  targetCard: CardInstance,
  selectedIds: string[],
  requiredCost: number,
  options: GemPaymentOptions = {}
): GemPaymentValidation {
  const invalid: GemPaymentValidation = { valid: false, total: 0, exactGemPaid: false };
  if (
    !Number.isSafeInteger(requiredCost) || requiredCost < 0 ||
    !hand.some(card => card.instanceId === targetCard.instanceId) ||
    (targetCard.card.type !== 'Avatar' && targetCard.card.type !== 'Construct') ||
    new Set(selectedIds).size !== selectedIds.length
  ) return { ...invalid, total: getSelectedGemTotal(hand, selectedIds, targetCard) };

  if (requiredCost === 0) return { valid: selectedIds.length === 0, total: 0, exactGemPaid: false };

  const paymentCards = selectedIds.map(instanceId => hand.find(card => card.instanceId === instanceId));
  if (paymentCards.some(card => !card || !isCardEligibleForGemPayment(card, targetCard, options))) {
    return { ...invalid, total: getSelectedGemTotal(hand, selectedIds, targetCard) };
  }

  const selectedTotal = paymentCards.reduce((sum, card) => sum + (card ? getEffectiveGemValue(card, targetCard) : 0), 0);
  if (selectedTotal < requiredCost) {
    return { ...invalid, total: selectedTotal };
  }

  // Rule Book 3.2 pp.6–7, 17 (minimal-payment constraint): once Cost is covered,
  // no unnecessary extra card may be discarded (e.g. Cost 4 allows GEM 3 + GEM 2,
  // but rejects GEM 4 + GEM 1).
  const smallestGem = Math.min(...paymentCards.map(card => (card ? getEffectiveGemValue(card, targetCard) : 0)));
  if (selectedTotal - smallestGem >= requiredCost) {
    return { ...invalid, total: selectedTotal };
  }

  return {
    valid: true,
    total: selectedTotal,
    exactGemPaid: selectedTotal === requiredCost,
    effectiveSelectedIds: [...selectedIds]
  };
}

/**
 * True when the player holds a legal Gem payment for `requiredCost` right now.
 * Mirrors validateGemPayment's validity rule (the total covers the cost and every
 * selected card is necessary) over the affordable candidates in hand.
 */
export function canPayCost(
  hand: readonly CardInstance[],
  targetCard: CardInstance,
  requiredCost: number,
  options: GemPaymentOptions = {}
): boolean {
  if (!Number.isSafeInteger(requiredCost) || requiredCost < 0) return false;
  if (requiredCost === 0) return true;
  if (targetCard.card.type !== 'Avatar' && targetCard.card.type !== 'Construct') return false;

  const candidates = hand
    .filter(card => isCardEligibleForGemPayment(card, targetCard, options))
    .sort((left, right) => getEffectiveGemValue(right, targetCard) - getEffectiveGemValue(left, targetCard))
    .slice(0, 16);

  const count = candidates.length;
  for (let mask = 1; mask < (1 << count); mask += 1) {
    let total = 0;
    let smallestGem = Number.POSITIVE_INFINITY;
    for (let index = 0; index < count; index += 1) {
      if ((mask & (1 << index)) === 0) continue;
      const gem = getEffectiveGemValue(candidates[index], targetCard);
      total += gem;
      if (gem < smallestGem) smallestGem = gem;
    }
    if (total >= requiredCost && total - smallestGem < requiredCost) return true;
  }
  return false;
}

/**
 * Phase 10: Validates a generic "ทิ้ง Gem รวมกันให้ได้ N หรือมากกว่า" ability Cost
 * from hand (any color GEM > 0 unless filtered by caller-supplied eligibleIds).
 * Preserves the Rule Book 3.2 p.6 minimal-payment rule (no unnecessary overpayment).
 */
export function validateGenericGemPayment(
  hand: readonly CardInstance[],
  selectedIds: string[],
  requiredAmount: number,
  eligibleIds?: ReadonlySet<string>
): GemPaymentValidation {
  const invalid: GemPaymentValidation = { valid: false, total: 0, exactGemPaid: false };
  if (!Number.isSafeInteger(requiredAmount) || requiredAmount < 1 || new Set(selectedIds).size !== selectedIds.length) {
    return { ...invalid, total: getSelectedGemTotal([...hand], selectedIds) };
  }
  const paymentCards = selectedIds.map(id => hand.find(card => card.instanceId === id));
  if (paymentCards.some(card => !card || (card.card.gem ?? 0) <= 0 || (eligibleIds && !eligibleIds.has(card.instanceId)))) {
    return { ...invalid, total: getSelectedGemTotal([...hand], selectedIds) };
  }
  const selectedTotal = paymentCards.reduce((sum, card) => sum + (card?.card.gem ?? 0), 0);
  if (selectedTotal < requiredAmount) {
    return { ...invalid, total: selectedTotal };
  }
  // Trim redundant cards so minimal payment invariant holds just like Avatar/Construct costs.
  const removed = new Set<string>();
  let total = selectedTotal;
  const ascending = [...(paymentCards as CardInstance[])].sort((a, b) => (a.card.gem ?? 0) - (b.card.gem ?? 0));
  for (const card of ascending) {
    if (total - (card.card.gem ?? 0) < requiredAmount) break;
    total -= card.card.gem ?? 0;
    removed.add(card.instanceId);
  }
  const effectiveIds = selectedIds.filter(id => !removed.has(id));
  return {
    valid: true,
    total,
    exactGemPaid: total === requiredAmount,
    effectiveSelectedIds: effectiveIds
  };
}

/**
 * True when the hand holds a legal GEM subset covering `requiredAmount` for an
 * ability Cost (`pay_gem`).
 */
export function canPayGenericGemCost(
  hand: readonly CardInstance[],
  requiredAmount: number,
  eligibleIds?: ReadonlySet<string>
): boolean {
  if (!Number.isSafeInteger(requiredAmount) || requiredAmount < 1) return false;
  const candidates = hand
    .filter(card => (card.card.gem ?? 0) > 0 && (!eligibleIds || eligibleIds.has(card.instanceId)))
    .sort((left, right) => (right.card.gem ?? 0) - (left.card.gem ?? 0))
    .slice(0, 16);
  const count = candidates.length;
  for (let mask = 1; mask < (1 << count); mask += 1) {
    let total = 0;
    let smallestGem = Number.POSITIVE_INFINITY;
    for (let index = 0; index < count; index += 1) {
      if ((mask & (1 << index)) === 0) continue;
      const gem = candidates[index].card.gem ?? 0;
      total += gem;
      if (gem < smallestGem) smallestGem = gem;
    }
    if (total >= requiredAmount && total - smallestGem < requiredAmount) return true;
  }
  return false;
}

