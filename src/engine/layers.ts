import { Card, CardInstance } from './types';

function normalizeName(text: string | undefined | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

/** True when a card instance is "หนึ่งเดียวเพื่อทุกอย่าง" (BT11-068 or variant/reprint). */
export function isOneForAllCard(card: CardInstance): boolean {
  if (card.card.printId === 'BT11-068' || card.card.printId.startsWith('BT11-068-')) return true;
  if (normalizeName(card.nameOverride ?? card.card.name).includes('หนึ่งเดียวเพื่อทุกอย่าง')) return true;
  return (card.additionalNames ?? []).some(name => normalizeName(name).includes('หนึ่งเดียวเพื่อทุกอย่าง'));
}

/** True when an Avatar currently has "หนึ่งเดียวเพื่อทุกอย่าง" (BT11-068) attached. */
export function hasOneForAllEquipped(avatar: CardInstance): boolean {
  return (avatar.attachedInstances ?? []).some(isOneForAllCard);
}

/** True when an Avatar is "เกดุ ฮีโร่วัยเยาว์" (BT12-042) or carries its conditional attack lock text. */
export function isBt12042AttackRestrictedCard(avatar: CardInstance): boolean {
  return avatar.card.printId === 'BT12-042' ||
    avatar.card.printId.startsWith('BT12-042-') ||
    /ไม่มี\s*หนึ่งเดียวเพื่อทุกอย่าง\s*สวมใส่อยู่/.test(avatar.card.mainEffect ?? '');
}

/** BT12-042 ("เกดุ ฮีโร่วัยเยาว์") # Rule Text: cannot gain POWER from other cards except "หนึ่งเดียวเพื่อทุกอย่าง". */
export function isBt12042PowerIncreaseLocked(avatar: CardInstance): boolean {
  return avatar.card.printId === 'BT12-042' ||
    avatar.card.printId.startsWith('BT12-042-') ||
    /#\s*Avatar\s*ใบนี้ไม่สามารถได้รับการเพิ่ม\s*POWER\s*จากการ์ดใบอื่น\s*ยกเว้น\s*หนึ่งเดียวเพื่อทุกอย่าง/.test(avatar.card.mainEffect ?? '');
}

/** True when a LayerModifier comes from "หนึ่งเดียวเพื่อทุกอย่าง" (BT11-068) or the Avatar itself. */
export function isAllowedBt12042PowerIncreaseSource(avatar: CardInstance, sourceCardId: string): boolean {
  if (sourceCardId.startsWith('bt11-068-one-for-all:') || sourceCardId.includes('หนึ่งเดียวเพื่อทุกอย่าง')) {
    return true;
  }
  return (avatar.attachedInstances ?? []).some(att =>
    isOneForAllCard(att) && sourceCardId.includes(att.instanceId)
  );
}

export function applyPowerModifierForAvatar(
  avatar: CardInstance,
  currentPower: number,
  modifier: CardInstance['layerModifiers'][number]
): number {
  const locked = isBt12042PowerIncreaseLocked(avatar);
  if (modifier.powerSet !== undefined) {
    if (locked && modifier.powerSet > currentPower && !isAllowedBt12042PowerIncreaseSource(avatar, modifier.sourceCardId)) {
      return currentPower;
    }
    return modifier.powerSet;
  }
  if (locked && modifier.powerMod > 0 && !isAllowedBt12042PowerIncreaseSource(avatar, modifier.sourceCardId)) {
    return currentPower;
  }
  return currentPower + modifier.powerMod;
}

export function calculateLayer0BasePower(avatar: CardInstance): number {
  let base = Math.max(0, (avatar.basePowerOverride ?? avatar.card.power ?? 0) + (avatar.basePowerMod ?? 0));
  for (const modifier of avatar.layerModifiers) {
    if (modifier.basePowerSet !== undefined) {
      if (
        isBt12042PowerIncreaseLocked(avatar) &&
        modifier.basePowerSet > base &&
        !isAllowedBt12042PowerIncreaseSource(avatar, modifier.sourceCardId)
      ) {
        continue;
      }
      base = Math.max(0, modifier.basePowerSet);
    }
  }
  return base;
}

function compareLayerModifiers(
  left: CardInstance['layerModifiers'][number],
  right: CardInstance['layerModifiers'][number]
): number {
  if (left.layer !== right.layer) return left.layer - right.layer;
  const leftIsSet = left.powerSet !== undefined ? 1 : 0;
  const rightIsSet = right.powerSet !== undefined ? 1 : 0;
  if (leftIsSet !== rightIsSet) return leftIsSet - rightIsSet;
  return left.sourceCardId.localeCompare(right.sourceCardId);
}

export function calculateSnapshotPower(avatar: CardInstance): number {
  const basePower = calculateLayer0BasePower(avatar);
  const modifiers = avatar.layerModifiers
    .filter(modifier => modifier.layer === 1 || modifier.layer === 2)
    .sort(compareLayerModifiers);
  return Math.max(0, modifiers.reduce((power, modifier) => applyPowerModifierForAvatar(avatar, power, modifier), basePower));
}

export function calculateEffectiveSymbol(avatar: CardInstance): string | null {
  const baseSymbol = avatar.symbolOverride ?? avatar.card.symbol ?? null;
  const modifiers = [...avatar.layerModifiers]
    .filter(modifier => modifier.symbolMod !== undefined || modifier.symbolNullified)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  // "GHD โคลค" (KD04-015): an Avatar wearing it cannot have its Symbol changed.
  const symbolLocked = avatar.attachedInstances.some(att => /Avatar\s*ที่สวมใส่การ์ดใบนี้\s*จะไม่ถูกเปลี่ยน\s*Symbol/u.test(att.card.mainEffect ?? ''));
  const overridden = symbolLocked ? baseSymbol : modifiers.reduce<string | null>(
    (symbol, modifier) => (modifier.symbolNullified ? null : (modifier.symbolMod ?? symbol)),
    baseSymbol
  );
  // "ตั๊กแตนพันธ์ุ X" (BT03-032) & "ลาพิเน่ โพลีกอน" (BT09-030): additional Symbols
  // granted by layer modifiers or printed # Rule Text.
  const printedSymbolAdds = [
    ...(avatar.card.mainEffect ?? '').matchAll(/#\s*(?:Avatar|การ์ด)\s*ใบนี้\s*นับ(?:ว่า)?เป็น\s*\{\s*[Ss]ymbol\s+([^}]+)\}\s*ด้วย/g)
  ].map(match => match[1].trim()).filter(Boolean);
  const additions = [
    ...printedSymbolAdds,
    ...avatar.layerModifiers
      .map(modifier => modifier.symbolAdd)
      .filter((symbol): symbol is string => !!symbol?.trim())
  ];
  if (additions.length === 0) return overridden;
  return [...new Set([overridden, ...additions].filter(Boolean))].join(' ');
}

/** Effective Cost of a card instance, applying Cost/POWER swap and continuous Cost modifiers. */
export function calculateEffectiveCost(card: CardInstance): number {
  const modifiers = [...card.layerModifiers]
    .filter(modifier => modifier.costSet !== undefined || modifier.costMod !== undefined)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  const computed = modifiers.reduce(
    (cost, modifier) => (modifier.costSet !== undefined ? modifier.costSet : cost + (modifier.costMod ?? 0)),
    card.card.cost ?? 0
  );
  return Math.max(0, computed);
}

/** All 4 main Avatar colors in Battle of Talingchan (used by BT05-016 โคลัมบัส นักท่องเรือ). */
export const ALL_AVATAR_COLORS = ['แดง', 'ฟ้า', 'เขียว', 'ม่วง'] as const;

/** True when an Avatar carries the `#Avatar ใบนี้ถือเป็น Avatar ทุกสี` Rule Text (BT05-016). */
export function isAllColorsAvatar(avatar: CardInstance): boolean {
  return avatar.card.type === 'Avatar' && (
    avatar.card.printId === 'BT05-016' ||
    avatar.card.printId.startsWith('BT05-016-') ||
    /#\s*Avatar\s*ใบนี้ถือเป็น\s*Avatar\s*ทุกสี/.test(avatar.card.mainEffect ?? '')
  );
}

/** Effective Color of a card instance, applying temporary or continuous color overrides (e.g. BT11-019). */
export function calculateEffectiveColor(avatar: CardInstance): string {
  const modifiers = [...avatar.layerModifiers]
    .filter(modifier => modifier.colorMod !== undefined)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  return modifiers.reduce((color, modifier) => modifier.colorMod ?? color, avatar.card.color ?? 'ไร้สี');
}

/** All effective colors of a card instance (BT05-016 counts as all 4 main colors simultaneously). */
export function getEffectiveColors(avatar: CardInstance): string[] {
  if (isAllColorsAvatar(avatar)) {
    return [...ALL_AVATAR_COLORS];
  }
  const color = calculateEffectiveColor(avatar);
  return color ? [color] : [];
}

/** True when the card has the given effective color (honors BT05-016 all-color Rule Text). */
export function avatarHasColor(avatar: CardInstance, color: string): boolean {
  const normalized = color.trim().replace(/^สี/, '');
  if (!normalized) return false;
  return getEffectiveColors(avatar).some(c => c.trim().replace(/^สี/, '') === normalized);
}

/** Normalizes a Symbol string by stripping braces `{}` and leading `symbol`/`Symbol` prefixes. */
export function normalizeSymbolToken(symbol: string | null | undefined): string {
  return (symbol ?? '')
    .replace(/[{}]/g, ' ')
    .replace(/\b(?:symbol)\s*:?\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when a Symbol string represents the Naga / Magical Beast tribe (สัตว์วิเศษ <-> สัตว์มหัศจรรย์ alias). */
export function isMagicalBeastSymbol(symbol: string | null | undefined): boolean {
  const s = normalizeSymbolToken(symbol).toLowerCase();
  return s.includes('สัตว์วิเศษ') || s.includes('สัตว์มหัศจรรย์');
}

/** True when a Symbol string represents the Machine / Robot tribe (เครื่องจักร <-> หุ่นยนต์ alias). */
export function isMachineRobotSymbol(symbol: string | null | undefined): boolean {
  const s = normalizeSymbolToken(symbol).toLowerCase();
  return s.includes('เครื่องจักร') || s.includes('หุ่นยนต์');
}

/** True when a Symbol string represents the Human tribe (คน <-> มนุษย์ alias). */
export function isHumanSymbol(symbol: string | null | undefined): boolean {
  const s = normalizeSymbolToken(symbol).toLowerCase();
  return s === 'คน' || s === 'มนุษย์' || s.split(/\s+/).some(token => token === 'คน' || token === 'มนุษย์');
}

/** Matches an effective Symbol against a required Symbol token, handling สัตว์วิเศษ <-> สัตว์มหัศจรรย์, เครื่องจักร <-> หุ่นยนต์, and คน <-> มนุษย์ aliases. */
export function symbolMatches(actualSymbol: string | null | undefined, requiredSymbol: string): boolean {
  const actual = normalizeSymbolToken(actualSymbol).toLowerCase();
  const required = normalizeSymbolToken(requiredSymbol).toLowerCase();
  if (!actual || !required) return false;
  if (actual.includes(required)) return true;
  if (isMagicalBeastSymbol(required) && isMagicalBeastSymbol(actual)) return true;
  if (isMachineRobotSymbol(required) && isMachineRobotSymbol(actual)) return true;
  if (isHumanSymbol(required) && isHumanSymbol(actual)) return true;
  return false;
}

/** Shared engine-wide Symbol matcher for both CardInstance (honoring overrides/layer modifiers) and raw Card objects. */
export function avatarHasSymbol(card: CardInstance | Card | null | undefined, requiredSymbol: string): boolean {
  if (!card) return false;
  const effectiveSymbol = 'card' in card
    ? (calculateEffectiveSymbol(card) ?? card.symbolOverride ?? card.card.symbol ?? null)
    : (card.symbol ?? null);
  return symbolMatches(effectiveSymbol, requiredSymbol);
}

/** All effective names of a card instance (primary nameOverride/nameMod/printed name + printed # aliases + continuous additionalNames). */
export function getEffectiveNames(card: CardInstance): string[] {
  const nameModifiers = [...card.layerModifiers]
    .filter(modifier => modifier.nameMod !== undefined)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  const modifiedName = nameModifiers.reduce<string | undefined>(
    (current, modifier) => modifier.nameMod ?? current,
    undefined
  );
  const primary = modifiedName ?? card.nameOverride ?? card.card.name;
  const extras = card.additionalNames ?? [];
  const mainEffect = card.card.mainEffect ?? '';
  const printedAliases = [
    ...mainEffect.matchAll(/#\s*(?:การ์ด|Avatar)\s*ใบนี้\s*นับ(?:ว่า)?เป็น(?:ชื่อ)?\s*["“]([^"”]+)["”]/g),
    ...mainEffect.matchAll(/#\s*การ์ดใบนี้นับเป็นชื่อ\s*([^\n<>,:：]+?)(?=\s+ซึ่ง|\s+และการ์ด|\s*$|[.。])/g)
  ].map(match => match[1].trim().replace(/[.。]+$/, '').trim()).filter(Boolean);
  return [...new Set([primary, ...extras, ...printedAliases].filter(Boolean))];
}

/** Returns true when any effective name of the card matches the query (exact or substring). */
export function cardMatchesName(card: CardInstance, query: string, exact = false): boolean {
  return getEffectiveNames(card).some(name => exact ? name === query : name.includes(query));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Returns true when any effective name contains `query` as a standalone delimited word/token
 * (bounded by start/end, whitespace, or punctuation), preventing false substring matches such as
 * `"นาย"` matching `"นายนิรยบาล"` or `"ทนายเตะปาก"`.
 */
export function cardMatchesDelimitedName(card: CardInstance, query: string): boolean {
  const normalizedQuery = normalizeName(query);
  if (!normalizedQuery) return false;
  const pattern = new RegExp(`(?:^|[\\s\\p{P}])${escapeRegExp(normalizedQuery)}(?=$|[\\s\\p{P}])`, 'u');
  return getEffectiveNames(card).some(name => pattern.test(normalizeName(name)));
}

export function calculateNetPower(avatar: CardInstance): number {
  // Layer 0: Base printed Power (or continuous basePowerOverride / temporary basePowerSet) + basePowerMod
  let currentPower = calculateLayer0BasePower(avatar);

  // Layer 1: Direct stat modifications (self buffs, Modification Magic equip)
  const orderedLayers1To3 = avatar.layerModifiers
    .filter(m => m.layer === 1 || m.layer === 2 || m.layer === 3)
    .sort(compareLayerModifiers);
  const layer1Mods = orderedLayers1To3.filter(m => m.layer === 1);
  for (const mod of layer1Mods) {
    currentPower = applyPowerModifierForAvatar(avatar, currentPower, mod);
  }

  // Layer 2: Indirect aura buffs (Land Magic, continuous allies)
  const layer2Mods = orderedLayers1To3.filter(m => m.layer === 2);
  for (const mod of layer2Mods) {
    currentPower = applyPowerModifierForAvatar(avatar, currentPower, mod);
  }

  // Layer 3: Snapshot Power established upon attack declaration
  const layer3Mods = orderedLayers1To3.filter(m => m.layer === 3);
  for (const mod of layer3Mods) {
    currentPower = applyPowerModifierForAvatar(avatar, currentPower, mod);
  }

  // Layer 4: Combat modifiers & React Magic active during combat (chronological order)
  const layer4Mods = avatar.layerModifiers.filter(m => m.layer === 4);
  for (const mod of layer4Mods) {
    currentPower = applyPowerModifierForAvatar(avatar, currentPower, mod);
  }

  // Net power cannot drop below 0 in combat resolution
  return Math.max(0, currentPower);
}
