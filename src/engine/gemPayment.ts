import type { CardInstance } from './types';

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

export function getGemPaymentCardUnavailableReason(
  paymentCard: CardInstance,
  targetCard: CardInstance,
  options: GemPaymentOptions = {}
): string | null {
  if (targetCard.card.type !== 'Avatar' && targetCard.card.type !== 'Construct') {
    return 'GEM ใช้ได้กับ Avatar หรือ Construct เท่านั้น';
  }

  const gem = paymentCard.card.gem ?? 0;
  if (!Number.isFinite(gem) || gem <= 0) return 'GEM 0 ไม่สามารถใช้จ่าย Cost ได้';

  const gemColor = options.colorlessGemInstanceIds?.has(paymentCard.instanceId)
    ? 'ไร้สี'
    : (paymentCard.card.gemColor ?? paymentCard.card.color);
  if (gemColor !== 'ไร้สี' && gemColor !== targetCard.card.color) {
    return `GEM สี${gemColor} ใช้ได้กับการ์ดสี${gemColor}เท่านั้น`;
  }

  return null;
}

export function getSelectedGemTotal(hand: CardInstance[], selectedIds: string[]): number {
  const selectedIdSet = new Set(selectedIds);
  return hand.reduce(
    (total, card) =>
      selectedIdSet.has(card.instanceId) ? total + Math.max(0, card.card.gem ?? 0) : total,
    0
  );
}

/**
 * Trims a covering GEM selection down to its minimal legal payment (Rule Book
 * 3.2 p.6: once the Cost is covered the player may not pay more — e.g. Cost 4
 * cannot be paid with GEM 4 + GEM 1). The smallest GEM cards are dropped one at
 * a time while the rest still covers the Cost, so every remaining card stays
 * necessary. Same-color and ไร้สี (colorless) GEMs count exactly as validated
 * by `getGemPaymentCardUnavailableReason`.
 */
export function trimGemPaymentToMinimal(
  hand: CardInstance[],
  targetCard: CardInstance,
  selectedIds: string[],
  requiredCost: number,
  options: GemPaymentOptions = {}
): string[] {
  const byId = new Map(hand.map(card => [card.instanceId, card]));
  const selected = selectedIds.map(id => byId.get(id)).filter((card): card is CardInstance => !!card);
  // Greedy pass over the smallest GEMs first; the returned ids keep the
  // player's original selection order so logs and the UI stay predictable.
  const removed = new Set<string>();
  let total = selected.reduce((sum, card) => sum + (card.card.gem ?? 0), 0);
  const ascending = [...selected].sort((left, right) => (left.card.gem ?? 0) - (right.card.gem ?? 0));
  for (const card of ascending) {
    if (total - (card.card.gem ?? 0) < requiredCost) break;
    total -= card.card.gem ?? 0;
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
  ) return { ...invalid, total: getSelectedGemTotal(hand, selectedIds) };

  if (requiredCost === 0) return { valid: selectedIds.length === 0, total: 0, exactGemPaid: false };

  const paymentCards = selectedIds.map(instanceId => hand.find(card => card.instanceId === instanceId));
  if (paymentCards.some(card => !card || card.instanceId === targetCard.instanceId ||
    getGemPaymentCardUnavailableReason(card, targetCard, options) !== null)) {
    return { ...invalid, total: getSelectedGemTotal(hand, selectedIds) };
  }

  const selectedTotal = paymentCards.reduce((sum, card) => sum + (card?.card.gem ?? 0), 0);
  if (selectedTotal < requiredCost) {
    return { ...invalid, total: selectedTotal };
  }
  // The selection covers the Cost: resolve it to the minimal legal payment so a
  // player who selected every matching-color / colorless GEM in hand is never
  // dead-ended by the p.6 "no overpayment" rule (the trimmed cards stay in hand).
  const effectiveIds = trimGemPaymentToMinimal(hand, targetCard, selectedIds, requiredCost, options);
  const effectiveCards = effectiveIds
    .map(instanceId => paymentCards.find(card => card?.instanceId === instanceId))
    .filter((card): card is CardInstance => !!card);
  const total = effectiveCards.reduce((sum, card) => sum + (card.card.gem ?? 0), 0);
  return {
    valid: true,
    total,
    exactGemPaid: total === requiredCost,
    effectiveSelectedIds: effectiveIds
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
    .filter(card => card.instanceId !== targetCard.instanceId && (card.card.gem ?? 0) > 0 &&
      getGemPaymentCardUnavailableReason(card, targetCard, options) === null)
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

