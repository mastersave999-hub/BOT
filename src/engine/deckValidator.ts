import { Card } from './types';
import { parseCardNameRules } from './cardTextAdapter';

export interface DeckValidationResult {
  isValid: boolean;
  errors: string[];
  warnings?: string[];
  hasBiasCards?: boolean;
}

export interface DeckValidationOptions {
  strictTournament?: boolean;
}

export function getCardCopyLimit(card: Pick<Card, 'isOnlyOne' | 'mainEffect'>): number {
  if (card.isOnlyOne) return 1;
  const text = card.mainEffect ?? '';
  const match =
    text.match(/(?:สามารถ)?ใส่ใน\s*(?:Deck|เด็ค)\s*(?:จำนวน)?\s*ได้\s*(?:มากสุด|สูงสุด)\s*(\d+)\s*ใบ/iu) ??
    text.match(/up to (\d+) copies/iu);
  if (match) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return 4;
}

export function validateDeck(
  mainDeck: Card[],
  lifeDeck: Card[],
  options?: DeckValidationOptions
): DeckValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const biasCardNames = new Set<string>();
  let hasBiasCards = false;

  // Rule 1: Main deck must be exactly 50 cards
  if (mainDeck.length !== 50) {
    errors.push(`Main Deck must contain exactly 50 cards (current: ${mainDeck.length}) [RuleBook p.1]`);
  }

  // Rule 2: Life deck must be exactly 5 cards
  if (lifeDeck.length !== 5) {
    errors.push(`LIFE Deck must contain exactly 5 cards (current: ${lifeDeck.length}) [RuleBook p.1]`);
  }

  // LIFE cards belong exclusively to the separate LIFE Deck (Rule Book 3.2, p.1).
  if (mainDeck.some(card => card.type === 'Life')) {
    errors.push('Main Deck cannot contain LIFE cards; they must remain in the separate LIFE Deck [RuleBook p.1]');
  }
  if (lifeDeck.some(card => card.type !== 'Life')) {
    errors.push('LIFE Deck can contain only LIFE cards [RuleBook p.1]');
  }

  // Rule 3: Life deck cards must have unique names
  const lifeNames = new Set<string>();
  for (const card of lifeDeck) {
    if (lifeNames.has(card.name)) {
      errors.push(`LIFE Deck cards must all have unique names. Duplicate found: "${card.name}" [RuleBook p.1, p.5]`);
    }
    lifeNames.add(card.name);
    if (card.isBias) {
      hasBiasCards = true;
      if (options?.strictTournament) {
        errors.push(`Card "${card.name}" has symbol "ลำเอียง" and is forbidden in standard competition [RuleBook p.1, p.5]`);
      } else if (!biasCardNames.has(card.name)) {
        biasCardNames.add(card.name);
        warnings.push(`การ์ด "${card.name}" เป็นการ์ดลำเอียง (Casual / Fun — ใส่เด็คเล่นได้ แต่ไม่อนุญาตในการแข่งขันทางการ [RuleBook p.1, p.5])`);
      }
    }
  }

  // Rule 4: enforce primary-name caps (default 4, or printed copy-limit override like 50); secondary aliases permit up to eight combined copies.
  const nameCounts = new Map<string, number>();
  const nameLimits = new Map<string, number>();
  const secondaryPairs = new Set<string>();
  let onlyOneCount = 0;

  for (const card of mainDeck) {
    const rules = parseCardNameRules(card);
    const primaryNames = [card.name, ...rules.additionalPrimaryNames];
    const cardLimit = getCardCopyLimit(card);
    for (const name of new Set(primaryNames)) {
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      nameLimits.set(name, Math.max(nameLimits.get(name) ?? 4, cardLimit));
    }
    for (const alias of rules.secondaryNames) {
      const pair = [card.name, alias].sort().join('\\u0000');
      secondaryPairs.add(pair);
    }
    if (card.isOnlyOne) onlyOneCount++;
    if (card.isBias) {
      hasBiasCards = true;
      if (options?.strictTournament) {
        errors.push(`Card "${card.name}" has symbol "ลำเอียง" and is forbidden in standard competition [RuleBook p.1, p.5]`);
      } else if (!biasCardNames.has(card.name)) {
        biasCardNames.add(card.name);
        warnings.push(`การ์ด "${card.name}" เป็นการ์ดลำเอียง (Casual / Fun — ใส่เด็คเล่นได้ แต่ไม่อนุญาตในการแข่งขันทางการ [RuleBook p.1, p.5])`);
      }
    }
  }

  for (const [name, count] of nameCounts) {
    const maxLimit = nameLimits.get(name) ?? 4;
    if (count > maxLimit) {
      errors.push(`Card "${name}" exceeds maximum allowed ${maxLimit} copies (found: ${count}) [RuleBook p.1]`);
    }
  }
  for (const pair of secondaryPairs) {
    const [primaryName, secondaryName] = pair.split('\\u0000');
    const combined = (nameCounts.get(primaryName) ?? 0) + (nameCounts.get(secondaryName) ?? 0);
    if (combined > 8) errors.push(`Cards named "${primaryName}" and secondary alias "${secondaryName}" exceed 8 combined copies (found: ${combined}) [RuleBook p.14]`);
  }

  // Rule 5: Exactly 1 "Only #1" card in Main Deck
  if (onlyOneCount !== 1) {
    errors.push(`Main Deck must contain exactly 1 card with symbol "Only #1" (found: ${onlyOneCount}) [RuleBook p.1, p.5]`);
  }

  return {
    isValid: errors.length === 0,
    errors,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(hasBiasCards ? { hasBiasCards: true } : {})
  };
}
