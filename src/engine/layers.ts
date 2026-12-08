import { CardInstance } from './types';

export function calculateSnapshotPower(avatar: CardInstance): number {
  const basePower = Math.max(0, (avatar.basePowerOverride ?? avatar.card.power ?? 0) + (avatar.basePowerMod ?? 0));
  const modifiers = avatar.layerModifiers
    .filter(modifier => modifier.layer === 1 || modifier.layer === 2)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  return Math.max(0, modifiers.reduce((power, modifier) => modifier.powerSet ?? power + modifier.powerMod, basePower));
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

/** Effective Color of a card instance, applying temporary or continuous color overrides (e.g. BT11-019). */
export function calculateEffectiveColor(avatar: CardInstance): string {
  const modifiers = [...avatar.layerModifiers]
    .filter(modifier => modifier.colorMod !== undefined)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  return modifiers.reduce((color, modifier) => modifier.colorMod ?? color, avatar.card.color ?? 'ไร้สี');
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

export function calculateNetPower(avatar: CardInstance): number {
  // Layer 0: Base printed Power (or continuous basePowerOverride) + basePowerMod
  let currentPower = Math.max(0, (avatar.basePowerOverride ?? avatar.card.power ?? 0) + (avatar.basePowerMod ?? 0));

  // Layer 1: Direct stat modifications (self buffs, Modification Magic equip)
  const orderedLayers1To3 = avatar.layerModifiers
    .filter(m => m.layer === 1 || m.layer === 2 || m.layer === 3)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  const layer1Mods = orderedLayers1To3.filter(m => m.layer === 1);
  for (const mod of layer1Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Layer 2: Indirect aura buffs (Land Magic, continuous allies)
  const layer2Mods = orderedLayers1To3.filter(m => m.layer === 2);
  for (const mod of layer2Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Layer 3: Snapshot Power established upon attack declaration
  const layer3Mods = orderedLayers1To3.filter(m => m.layer === 3);
  for (const mod of layer3Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Layer 4: Combat modifiers & React Magic active during combat (chronological order)
  const layer4Mods = avatar.layerModifiers.filter(m => m.layer === 4);
  for (const mod of layer4Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Net power cannot drop below 0 in combat resolution
  return Math.max(0, currentPower);
}
