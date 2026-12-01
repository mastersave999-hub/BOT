import type { GameState, Phase, ReactionChainEntry, ReactionTrigger } from './types';

const PHASE_TH: Record<Phase, string> = {
  DRAW: 'Draw Phase (จั่วการ์ด)',
  MAIN: 'Main Phase (เล่นหลัก)',
  BATTLE: 'Battle Phase (ต่อสู้)',
  END: 'End Phase (จบเทิร์น)'
};

export interface TriggerPresentation {
  badge: string;
  headline: string;
  tone: 'attack' | 'danger' | 'magic' | 'summon' | 'neutral';
}

function findCardNameById(state: GameState, instanceId?: string): string | undefined {
  if (!instanceId) return undefined;
  if (state.landMagicZone?.instanceId === instanceId) {
    return state.landMagicZone.nameOverride ?? state.landMagicZone.card.name;
  }
  for (const player of Object.values(state.players)) {
    for (const zone of [
      player.avatarZone,
      player.constructZone,
      player.magicZone,
      player.hand,
      player.hell,
      player.darkDimension,
      player.lifeDeck
    ]) {
      const found = zone.find(c => c.instanceId === instanceId);
      if (found) return found.nameOverride ?? found.card.name;
    }
  }
  return undefined;
}

/** Converts an internal ReactionTrigger into clear, player-facing Thai copy (no raw enum tokens). */
export function describeReactionTrigger(
  trigger: ReactionTrigger,
  state: GameState,
  viewerId: string
): TriggerPresentation {
  const actorName = trigger.actorId === viewerId
    ? 'คุณ'
    : (state.players[trigger.actorId]?.name ?? 'คู่แข่ง');
  const sourceName =
    trigger.sourceCardName ??
    findCardNameById(state, trigger.sourceInstanceId) ??
    trigger.targetCardName ??
    findCardNameById(state, trigger.targetInstanceId);
  const targetName =
    trigger.targetCardName ??
    findCardNameById(state, trigger.targetInstanceId);

  switch (trigger.type) {
    case 'ATTACK_DECLARED':
      return {
        badge: 'ประกาศโจมตี',
        headline: sourceName
          ? `${actorName}ประกาศโจมตีด้วย "${sourceName}"`
          : `${actorName}ประกาศโจมตี`,
        tone: 'attack'
      };
    case 'AVATAR_TARGETED':
      return {
        badge: 'เลือกเป้าหมายโจมตี',
        headline: targetName
          ? `"${targetName}" ตกเป็นเป้าหมายการโจมตี`
          : `${actorName}เลือกเป้าหมายการโจมตี`,
        tone: 'attack'
      };
    case 'COMBAT_STARTED':
      return {
        badge: 'ช่วงปะทะต่อสู้',
        headline: sourceName && targetName && sourceName !== targetName
          ? `"${sourceName}" ปะทะ "${targetName}"`
          : 'Avatar กำลังต่อสู้กัน',
        tone: 'attack'
      };
    case 'LIFE_ATTACK':
      return {
        badge: 'โจมตี LIFE Card',
        headline: sourceName
          ? `${actorName}โจมตี LIFE Card ด้วย "${sourceName}"`
          : `${actorName}กำลังโจมตี LIFE Card`,
        tone: 'danger'
      };
    case 'AVATAR_SUMMONED':
      return {
        badge: 'อัญเชิญ Avatar',
        headline: targetName
          ? `${actorName}อัญเชิญ "${targetName}" ลงสนาม`
          : `${actorName}อัญเชิญ Avatar ลงสนาม`,
        tone: 'summon'
      };
    case 'CONSTRUCT_BUILT':
      return {
        badge: 'ก่อสร้าง Construct',
        headline: targetName
          ? `${actorName}ก่อสร้าง "${targetName}"`
          : `${actorName}ก่อสร้าง Construct`,
        tone: 'summon'
      };
    case 'MAGIC_PLAYED':
      return {
        badge: 'ร่ายการ์ดเวทย์',
        headline: sourceName
          ? `${actorName}ร่ายเวทย์ "${sourceName}"`
          : `${actorName}ร่ายการ์ดเวทย์`,
        tone: 'magic'
      };
    case 'ABILITY_USED':
      return {
        badge: 'สั่งใช้ความสามารถ',
        headline: sourceName
          ? `${actorName}สั่งใช้ความสามารถของ "${sourceName}"`
          : `${actorName}สั่งใช้ความสามารถการ์ด`,
        tone: 'magic'
      };
    case 'AVATAR_WOULD_BE_DESTROYED':
      return {
        badge: 'กำลังจะถูกทำลาย',
        headline: targetName
          ? `"${targetName}" กำลังจะถูกทำลาย — ตอบโต้เพื่อป้องกันได้`
          : 'Avatar กำลังจะถูกทำลาย',
        tone: 'danger'
      };
    case 'AVATAR_DESTROYED':
      return {
        badge: 'Avatar ถูกทำลาย',
        headline: targetName
          ? `"${targetName}" ถูกทำลาย`
          : 'Avatar ถูกทำลายออกจากสนาม',
        tone: 'danger'
      };
    case 'BEFORE_PHASE_CHANGE':
      return {
        badge: 'ก่อนเปลี่ยนช่วง',
        headline: trigger.nextPhase
          ? `กำลังจะเข้าสู่ ${PHASE_TH[trigger.nextPhase]}`
          : 'กำลังจะเปลี่ยน Phase',
        tone: 'neutral'
      };
    case 'TRIGGER_QUEUED':
      return {
        badge: 'ความสามารถอัตโนมัติ',
        headline: sourceName
          ? `ความสามารถของ "${sourceName}" กำลังทำงาน`
          : 'ความสามารถอัตโนมัติกำลังทำงาน',
        tone: 'magic'
      };
    default:
      return {
        badge: 'จังหวะตอบโต้',
        headline: `${actorName}กำลังดำเนินการ`,
        tone: 'neutral'
      };
  }
}

/** Converts a ReactionChainEntry into a human-readable Thai label using the real card name. */
export function describeChainEntry(entry: ReactionChainEntry, state: GameState): {
  kindLabel: string;
  cardName: string;
  cancelled: boolean;
} {
  if (entry.entryType === 'REACT_MAGIC') {
    return {
      kindLabel: 'ตอบโต้',
      cardName: entry.sourceCard.nameOverride ?? entry.sourceCard.card.name,
      cancelled: false
    };
  }
  const cardName = findCardNameById(state, entry.sourceCardId) ?? 'ความสามารถการ์ด';
  return {
    kindLabel: entry.entryType === 'TRIGGER_ABILITY' ? 'อัตโนมัติ' : 'สั่งใช้',
    cardName,
    cancelled: Boolean(entry.cancelled)
  };
}
