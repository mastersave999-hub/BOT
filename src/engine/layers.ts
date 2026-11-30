import { CardInstance } from './types';

export function getEffectiveName(card: Pick<CardInstance, 'card' | 'nameOverride'>): string {
  return card.nameOverride ?? card.card.name;
}

export function calculateSnapshotPower(avatar: CardInstance): number {
  const basePower = avatar.card.power + (avatar.basePowerAdd ?? 0);
  const modifiers = avatar.layerModifiers
    .filter(modifier => modifier.layer === 1 || modifier.layer === 2)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  return Math.max(0, modifiers.reduce((power, modifier) => modifier.powerSet ?? power + modifier.powerMod, basePower));
}

export function calculateEffectiveSymbol(avatar: CardInstance): string | null {
  const baseSymbol = avatar.symbolOverride ?? avatar.card.symbol ?? null;
  const modifiers = [...avatar.layerModifiers]
    .filter(modifier => modifier.symbolMod !== undefined)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  const overridden = modifiers.reduce((symbol, modifier) => modifier.symbolMod ?? symbol, baseSymbol);
  // "ตั๊กแตนพันธ์ุ X" (BT03-032): "จะนับเป็น Avatar {symbol แมลง} ด้วย" adds an
  // additional Symbol instead of replacing the printed one.
  const additions = avatar.layerModifiers
    .map(modifier => modifier.symbolAdd)
    .filter((symbol): symbol is string => !!symbol?.trim());
  if (additions.length === 0) return overridden;
  return [overridden, ...additions].filter(Boolean).join(' ');
}

/** Effective Cost of a card instance, applying Cost/POWER swap modifiers ("กลับหลังหัน !!!"). */
export function calculateEffectiveCost(card: CardInstance): number {
  const modifiers = [...card.layerModifiers]
    .filter(modifier => modifier.costSet !== undefined)
    .sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  return modifiers.reduce((cost, modifier) => modifier.costSet ?? cost, card.card.cost ?? 0);
}

export function calculateNetPower(avatar: CardInstance): number {
  // Layer 0: Base printed Power (plus any permanent base power boost like BT09-020)
  let currentPower = avatar.card.power + (avatar.basePowerAdd ?? 0);

  // Layer 1: Direct stat modifications (self buffs, Modification Magic equip)
  const orderedModifiers = [...avatar.layerModifiers].sort((left, right) => left.layer - right.layer || left.sourceCardId.localeCompare(right.sourceCardId));
  const layer1Mods = orderedModifiers.filter(m => m.layer === 1);
  for (const mod of layer1Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Layer 2: Indirect aura buffs (Land Magic, continuous allies)
  const layer2Mods = orderedModifiers.filter(m => m.layer === 2);
  for (const mod of layer2Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Layer 3: Snapshot Power established upon attack declaration
  const layer3Mods = orderedModifiers.filter(m => m.layer === 3);
  for (const mod of layer3Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Layer 4: Combat modifiers & React Magic active during combat
  const layer4Mods = orderedModifiers.filter(m => m.layer === 4);
  for (const mod of layer4Mods) {
    currentPower = mod.powerSet ?? currentPower + mod.powerMod;
  }

  // Net power cannot drop below 0 in combat resolution
  return Math.max(0, currentPower);
}
