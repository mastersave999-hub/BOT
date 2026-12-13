import type { Card, CardInstance } from './types';
import { calculateEffectiveColor, calculateEffectiveCost, calculateEffectiveSymbol, getEffectiveNames, symbolMatches } from './layers';

export interface EquipLegalityResult {
  legal: boolean;
  restricted: boolean;
  reason?: string;
}

function matchesQuotedWordSequence(cardName: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s\\p{P}])${escaped}(?=$|[\\s\\p{P}])`, 'u').test(cardName);
}

function normalizeColorToken(color: string | undefined): string {
  return (color ?? '').trim().replace(/^สี/, '');
}

type EquipRestriction = {
  names?: Array<{ value: string; quoted: boolean }>;
  symbol?: string;
  color?: string;
  textBox?: string;
  costAtMost?: number;
  costAtLeast?: number;
  controller?: 'self' | 'opponent';
};

function equipRestriction(card: Card): EquipRestriction | null | undefined {
  const text = (card.mainEffect ?? '').replace(/""/g, '"');
  if (!/สวมใส่ได้\s*(?:เฉพาะ|แค่)/u.test(text)) return null;
  const phrase = text.match(/สวมใส่ได้\s*(?:เฉพาะ|แค่)\s+([\s\S]{1,180})/u)?.[1];
  if (!phrase) return undefined;
  const restrictionText = phrase.split(/เท่านั้น|(?=\n)|(?=Avatar\s+ที่สวมใส่)/u, 1)[0].trim();
  const textBox = restrictionText.match(/Avatar\s+ที่มี\s*["“]([^"”]+)["”]\s*อยู่ใน\s*Text Box/u)?.[1]?.trim();
  const symbol = restrictionText.match(/(?:\{\s*symbol\s*:?\s*([^}]+)\}|\bSymbol\s+([\p{L}\p{N}ก-๙_-]+))/iu);
  const color = restrictionText.match(/สี\s*(แดง|ฟ้า|เขียว|ม่วง|เหลือง|ไร้สี)/u)?.[1];
  const costAtMostMatch = restrictionText.match(/Cost\s*(?:ไม่เกิน\s*(\d+)|(\d+)\s*(?:หรือต่ำกว่า|หรือน้อยกว่า))/iu);
  const costAtLeastMatch = restrictionText.match(/Cost\s*(?:ตั้งแต่\s*(\d+)\s*ขึ้นไป|(\d+)\s*(?:หรือมากกว่า|ขึ้นไป))/iu);
  const costAtMost = costAtMostMatch ? Number(costAtMostMatch[1] ?? costAtMostMatch[2]) : undefined;
  const costAtLeast = costAtLeastMatch ? Number(costAtLeastMatch[1] ?? costAtLeastMatch[2]) : undefined;
  const controller: 'self' | 'opponent' | undefined = /ฝ่ายเรา|ของเรา/.test(restrictionText)
    ? 'self'
    : /ฝ่ายตรงข้าม|อีกฝ่าย/.test(restrictionText)
      ? 'opponent'
      : undefined;
  const quotedNames = textBox
    ? []
    : [...restrictionText.matchAll(/["“]([^"”]+)["”]/gu)].map(match => match[1].trim()).filter(Boolean);
  const plainName = restrictionText
    .replace(/^Avatar\s*/iu, '')
    .replace(/\{\s*symbol\s*:?\s*[^}]+\}|\bSymbol\s+[\p{L}\p{N}ก-๙_-]+/giu, '')
    .replace(/Cost\s*(?:ไม่เกิน\s*\d+|\d+\s*(?:หรือต่ำกว่า|หรือน้อยกว่า|หรือมากกว่า|ขึ้นไป)|ตั้งแต่\s*\d+\s*ขึ้นไป)/giu, '')
    .replace(/สี\s*(?:แดง|ฟ้า|เขียว|ม่วง|เหลือง|ไร้สี)|ฝ่ายเรา|ของเรา|ฝ่ายตรงข้าม|อีกฝ่าย|ที่เป็น|อยู่ใน Text Box|หรือ/gu, '')
    .replace(/["“][^"”]+["”]/gu, '')
    .trim();
  const names = quotedNames.length > 0
    ? quotedNames.map(value => ({ value, quoted: true }))
    : (plainName && plainName !== 'ที่มี' ? [{ value: plainName, quoted: false }] : undefined);
  return {
    ...(names ? { names } : {}),
    ...(symbol ? { symbol: (symbol[1] ?? symbol[2]).trim() } : {}),
    ...(color ? { color } : {}),
    ...(textBox ? { textBox } : {}),
    ...(costAtMost !== undefined ? { costAtMost } : {}),
    ...(costAtLeast !== undefined ? { costAtLeast } : {}),
    ...(controller ? { controller } : {})
  };
}

/** Rule Book 3.2 pp.13, 18: every declared equip criterion must match its host. */
export function checkModificationEquip(
  modification: Card,
  target: Card,
  hostInstance?: Partial<CardInstance> & { nameOverride?: string; additionalNames?: string[]; symbolOverride?: string },
  casterPlayerId?: string
): EquipLegalityResult {
  if (target.type !== 'Avatar') return { legal: false, restricted: true, reason: 'Modification Magic can only equip an Avatar' };
  if (hostInstance?.immuneToAllMagic) {
    return { legal: false, restricted: true, reason: 'Avatar ใบนี้ไม่รับผลของ Magic Card' };
  }
  if (
    hostInstance?.immuneToCardSymbols?.length &&
    modification.symbol &&
    hostInstance.immuneToCardSymbols.some(sym => symbolMatches(modification.symbol, sym))
  ) {
    return { legal: false, restricted: true, reason: `Avatar ใบนี้ไม่รับผลความสามารถจากการ์ด {Symbol ${modification.symbol}}` };
  }
  const restriction = equipRestriction(modification);
  if (restriction === null) return { legal: true, restricted: false };
  if (!restriction) return { legal: false, restricted: true, reason: 'Equip restriction is not fully parseable' };
  const fullInstance = hostInstance && 'card' in hostInstance && Array.isArray(hostInstance.layerModifiers)
    ? (hostInstance as CardInstance)
    : undefined;
  const candidateNames = fullInstance
    ? getEffectiveNames(fullInstance)
    : [
        hostInstance?.nameOverride ?? target.name,
        ...(hostInstance?.additionalNames ?? [])
      ].filter(Boolean);
  const effectiveSymbol = (fullInstance ? calculateEffectiveSymbol(fullInstance) : (hostInstance?.symbolOverride ?? target.symbol)) ?? '';
  const effectiveColor = fullInstance ? calculateEffectiveColor(fullInstance) : (target.color ?? '');
  const effectiveCost = fullInstance ? calculateEffectiveCost(fullInstance) : (target.cost ?? 0);
  const hostControllerId = hostInstance?.controllerId;
  const controllerOk = !restriction.controller || !casterPlayerId || !hostControllerId
    ? true
    : restriction.controller === 'self'
      ? hostControllerId === casterPlayerId
      : hostControllerId !== casterPlayerId;
  const valid =
    controllerOk &&
    (!restriction.names?.length || restriction.names.some(name => candidateNames.some(candidate => name.quoted
      ? (matchesQuotedWordSequence(candidate, name.value) ||
        (name.value === 'ทหาร' && candidate.includes('ทหาร')) ||
        (name.value === 'ผู้กล้า' && candidate.includes('ผู้กล้า')) ||
        (name.value === 'นาค' && candidate.includes('นาค')) ||
        (name.value === 'อัศวินโต๊ะกลม' && candidate.includes('อัศวินโต๊ะกลม')) ||
        (name.value === 'ดาบศักดิ์สิทธิ์' && candidate.includes('ดาบศักดิ์สิทธิ์')) ||
        (name.value === 'มอเดรด' && candidate.includes('มอเดรด')))
      : candidate.trim() === name.value))) &&
    (!restriction.symbol || symbolMatches(effectiveSymbol, restriction.symbol)) &&
    (!restriction.color || normalizeColorToken(effectiveColor) === normalizeColorToken(restriction.color)) &&
    (restriction.costAtMost === undefined || effectiveCost <= restriction.costAtMost) &&
    (restriction.costAtLeast === undefined || effectiveCost >= restriction.costAtLeast) &&
    (!restriction.textBox || (target.mainEffect ?? '').normalize('NFC').includes(restriction.textBox.normalize('NFC')));
  return valid ? { legal: true, restricted: true } : {
    legal: false, restricted: true,
    reason: 'Modification Magic equip criteria do not match the Avatar'
  };
}
