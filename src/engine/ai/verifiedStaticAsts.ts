import type { Card } from '../types';
import { classifyCard } from '../hybridMode';
import {
  AI_EFFECT_AST_SCHEMA_VERSION,
  RULEBOOK_VERSION,
  normalizeCardText,
  validateCompiledAst,
  type AiEffectAst,
  type AiEffectClause,
  type CompiledEffectAst,
  type ModalOptionClause
} from './effectAst';
import { EFFECT_COMPILER_PROMPT_VERSION } from './effectCompilerCore';
import { resolveCertifiedExecutionMode } from './executionMode';

/**
 * Phase 13.1 — Static Verified AST Bundle (0ms / Zero-API Runtime).
 *
 * Single authoritative bundle storing the exact `CompiledCardEffectAst` definitions
 * proven end-to-end against real `GameState` assertions for every card registered
 * in `VERIFIED_AI_CARD_REGISTRY` (Phases 11.4, 12.1, 12.2, 12.3).
 *
 * Guarantees:
 * - Zero network / AI API calls at runtime or Deck Pre-warm for certified cards.
 * - Strict fail-closed validation on every lookup: normalized `mainEffect` hash,
 *   Rulebook version, AST schema version, prompt version, and Phase 11.1
 *   `validateCompiledAst` / `checkSemanticCompleteness` must all pass. Any drift
 *   immediately revokes the static AST and returns `null`.
 */

export type StaticAstCardLike = Pick<Card, 'printId'> & { mainEffect?: string };

export interface VerifiedCompiledEffectAst extends CompiledEffectAst {
  status: 'COMPILE_CANDIDATE';
  fullySupported: true;
}

export type CompiledCardEffectAst = VerifiedCompiledEffectAst;

export type CardExecutionBadgeTier = 'ENGINE_VERIFIED' | 'AUTO_VERIFIED' | 'MANUAL';

export interface CardUiExecutionStatus {
  tier: CardExecutionBadgeTier;
  isAuto: boolean;
  label: 'AUTO' | 'MANUAL';
  shortLabel: 'A' | 'M';
  executionMode: 'VERIFIED_WORKING' | 'AUTO_VERIFIED' | 'MANUAL';
  reason?: string;
}

function cl(
  partial: Partial<AiEffectClause> & Pick<AiEffectClause, 'sourceText'>
): AiEffectClause {
  return {
    conditions: [],
    effects: [],
    continuousEffects: [],
    unresolved: [],
    ...partial
  };
}

function modalCl(
  partial: Partial<ModalOptionClause> & Pick<ModalOptionClause, 'sourceText'>
): ModalOptionClause {
  return {
    conditions: [],
    effects: [],
    continuousEffects: [],
    unresolved: [],
    ...partial
  };
}

function staticAst(
  printId: string,
  clauses: AiEffectClause[]
): [string, CompiledCardEffectAst] {
  return [
    printId,
    Object.freeze({
      printId,
      schemaVersion: AI_EFFECT_AST_SCHEMA_VERSION,
      ruleVersion: RULEBOOK_VERSION,
      status: 'COMPILE_CANDIDATE' as const,
      fullySupported: true as const,
      clauses,
      unsupportedReasons: []
    })
  ];
}

/** Converts a `CompiledEffectAst` envelope back to the strict raw `AiEffectAst` shape. */
export function toRawAiEffectAst(ast: CompiledEffectAst): AiEffectAst {
  return {
    status: 'COMPILE_CANDIDATE',
    printId: ast.printId,
    clauses: ast.clauses,
    unsupportedReasons: ast.unsupportedReasons
  };
}

export const VERIFIED_STATIC_AST_REGISTRY: Readonly<Record<string, CompiledCardEffectAst>> = Object.freeze(
  Object.fromEntries([
    // =========================================================================
    // Phase 11.4 (20 real cards)
    // =========================================================================
    staticAst('BT04-044', [
      cl({
        sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ : ทำลาย Avatar บนสนามฝ่ายตรงข้าม 1 ใบ',
        cost: { kind: 'discard_from_hand', count: 1 },
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]),
    staticAst('BT01-036', [
      cl({
        sourceText: 'ทำลาย Avatar บนสนามอีกฝ่ายทุกใบ',
        effects: [{ kind: 'destroy_avatar', target: 'all_opponent_avatars' }]
      })
    ]),
    staticAst('SD01-018', [
      cl({
        sourceText: 'ทิ้ง Avatar {symbol เทพ} จากบนมือ 1 ใบ : จั่วการ์ด 2 ใบ',
        cost: {
          kind: 'discard_from_hand',
          count: 1,
          selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนมือ'], symbol: 'เทพ' }
        },
        effects: [{ kind: 'draw_self', count: 2 }]
      })
    ]),
    staticAst('BT02-052', [
      cl({
        sourceText: 'เมื่อ Avatar อีกฝ่ายประกาศโจมตี Avatar ฝ่ายเรา เลือก Avatar อีกฝ่าย 1 ใบ : POWER -2 จนจบเทิร์น',
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
        selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'modify_power', target: 'selected_avatar', amount: -2, duration: 'END_OF_TURN' }]
      })
    ]),
    staticAst('BT03-047', [
      cl({
        sourceText: 'เมื่อมี Avatar อัญเชิญลงมาบน Avatar Zone : เปลี่ยน Avatar ใบนั้นเป็นสภาพนอน',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' },
        selector: { controller: 'either', cardTypes: ['Avatar'], zones: ['Avatar Zone'] },
        effects: [{ kind: 'set_avatar_rest', target: 'selected_avatar', rested: true }]
      })
    ]),
    staticAst('BT02-019', [
      cl({
        sourceText: 'จุติ(เมื่อ Avatar ใบนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) ธรณีสูบ 9 ใบ : นำ Avatar {symbol เทพ} 1 ใบจาก Deck ขึ้นมือ หลังจากนั้นสับ Deck',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' },
        cost: { kind: 'mill', count: 9 },
        effects: [{ kind: 'search_deck', cardType: 'Avatar', symbol: 'เทพ', count: 1 }]
      })
    ]),
    staticAst('BT08-024', [
      cl({
        sourceText: 'ลูกฮึด จุติ ธรณีสูบ 3 ใบ : นำ Land Magic โคกอีสานนูน 1 ใบ จากใน Deck หรือ นรกเรา และนำขึ้นมือ ถ้านำจาก Deck ให้สับ Deck',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED' },
        cost: { kind: 'mill', count: 3 },
        effects: [{
          kind: 'search_deck_or_hell_to_hand',
          cardType: 'Magic',
          name: { kind: 'exact-name', value: 'โคกอีสานนูน', matching: 'EXACT_CARD_NAME' },
          count: 1
        }]
      })
    ]),
    staticAst('BT02-004', [
      cl({
        sourceText: 'อัตโนมัติ เทิร์นละครั้ง เมื่อ Avatar ใบนี้ประกาศโจมตี ทิ้งการ์ดบนมือ 1 ใบ : การ์ดใบนี้ POWER +2 จนจบเทิร์น',
        timing: { mode: 'AUTOMATIC', frequency: 'ONCE_PER_TURN', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' },
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{ kind: 'modify_power', target: 'source_avatar', amount: 2, duration: 'END_OF_TURN' }]
      })
    ]),
    staticAst('BT03-008', [
      cl({
        sourceText: 'อัตโนมัติ เมื่อ Avatar ใบนี้ทำลาย Avatar อีกฝ่ายจากการต่อสู้สำเร็จ : POWER ของการ์ดใบนี้ +1',
        timing: { mode: 'AUTOMATIC', event: 'ON_KILL_AVATAR', eventSubject: 'SOURCE' },
        effects: [{ kind: 'modify_power', target: 'source_avatar', amount: 1, duration: 'PERMANENT' }]
      })
    ]),
    staticAst('SD03-002', [
      cl({
        sourceText: 'อัตโนมัติ เมื่อ Avatar ใบนี้เป็นเป้าหมายโจมตีหรือสั่งโจมตี : ธรณีสูบ (ส่งการ์ดใบบนสุดจาก Deck ตกนรก) 2 ใบ POWER +1 จนจบเทิร์น',
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', eventSubject: 'SOURCE' },
        effects: [
          { kind: 'mill_self', count: 2 },
          { kind: 'modify_power', target: 'source_avatar', amount: 1, duration: 'END_OF_TURN' }
        ]
      })
    ]),
    staticAst('BT03-027', [
      cl({
        sourceText: 'คำสั่งเสีย (เมื่อAvatarตัวนี้ถูกทำลาย): ทำลาย Avatar ที่ Cost เท่ากับ 4 หรือต่ำกว่า บนสนาม 1 ใบ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
        selector: { controller: 'either', cardTypes: ['Avatar'], zones: ['บนสนาม'], cost: { comparison: 'at_most', value: 4 } },
        effects: [{ kind: 'destroy_avatar', target: 'selected_avatar' }]
      })
    ]),
    staticAst('BT01-012', [
      cl({
        sourceText: 'คำสั่งเสีย (เมื่อAvatarใบนี้ถูกทำลาย) : นำ LIFE Card ที่หงายอยู่ใบบนสุด กลับมาคว่ำ 1 ใบ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'flip_life', player: 'self', face: 'down', count: 1, allowWhileCritical: false }]
      })
    ]),
    staticAst('BT06-070', [
      cl({
        sourceText: 'สั่งใช้ ในช่วง Draw Phase ฝ่ายเรา สามารถทำลายการ์ดใบนี้ : เลือก LIFE Card 1 ใบของเราที่หงายอยู่ จากนั้นคว่ำการ์ดใบนั้น',
        timing: { mode: 'ACTIVATED', phase: 'DRAW' },
        cost: { kind: 'sacrifice_avatar', count: 1 },
        effects: [{ kind: 'flip_life', player: 'self', face: 'down', count: 1, allowWhileCritical: false }]
      })
    ]),
    staticAst('BT01-047', [
      cl({
        sourceText: 'เมื่อมีการประกาศโจมตี : ฝ่ายที่ประกาศโจมตี ธรณีสูบ (ส่งการ์ดใบบนสุดจาก Deck ตกนรก) 2 ใบ',
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED' },
        effects: [{ kind: 'mill_self', count: 2 }]
      })
    ]),
    staticAst('BT01-007', [
      cl({
        sourceText: 'อัตโนมัติ ในช่วง End Phase ของเรา : Avatar ใบนี้ POWER +1',
        timing: { mode: 'AUTOMATIC', event: 'PHASE_STARTED', phase: 'END' },
        effects: [{ kind: 'modify_power', target: 'source_avatar', amount: 1, duration: 'PERMANENT' }]
      })
    ]),
    staticAst('BT01-004', [
      cl({
        sourceText: 'ต่อเนื่อง การ์ดใบนี้ เพิ่ม POWER ตามจำนวน Avatar {symbol เทพ} บนสนามฝ่ายเรา ใบละ 1',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{ layer: 1, powerMod: 0, targetSelf: true, perSymbolCountPower: { symbol: 'เทพ', amount: 1 } }]
      })
    ]),
    staticAst('SD01-020', [
      cl({
        sourceText: 'POWER +1 ให้ Avatar {symbol เทพ} บนสนามทุกใบ',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{ layer: 2, powerMod: 1, targetCardType: 'Avatar', targetController: 'ANY', targetSymbol: 'เทพ' }]
      })
    ]),
    staticAst('BT04-032', [
      cl({
        sourceText: 'ต่อเนื่อง ตราบเท่าที่ Avatar Zone ฝ่ายเรามี " ราชาอาณาจักรของแพง พระเจ้านิโคไล " Avartar ใบนี้ได้รับความสามารถ " เตะไข่ "',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          targetSelf: true,
          grantKeyword: 'เตะไข่',
          requiresAllyNamed: 'ราชาอาณาจักรของแพง พระเจ้านิโคไล'
        }]
      })
    ]),
    staticAst('BT09-056', [
      cl({
        sourceText: 'เลือกปฏิบัติ : 1) นำ Avatar "เรื่องราว" 1 ใบ จาก Deck เราขึ้นมือ จากนั้นสับ Deck 2) นำ Avatar "เรื่องราว" 1 ใบ จาก นรกเรา ขึ้นมือ หลังจากนั้น ถ้าในนรกฝ่ายมี Magic 8 ใบหรือมากกว่า เราสามารถจั่วการ์ด 1 ใบ',
        effects: [{
          kind: 'modal_choice',
          promptLabel: 'เลือกปฏิบัติ 1 อย่าง',
          options: [
            [modalCl({
              sourceText: 'นำ Avatar "เรื่องราว" 1 ใบ จาก Deck เราขึ้นมือ จากนั้นสับ Deck',
              effects: [{
                kind: 'search_deck',
                cardType: 'Avatar',
                name: { kind: 'quoted-word', value: 'เรื่องราว', matching: 'DELIMITED_WORD_SEQUENCE' },
                count: 1
              }]
            })],
            [modalCl({
              sourceText: 'นำ Avatar "เรื่องราว" 1 ใบ จาก นรกเรา ขึ้นมือ หลังจากนั้น ถ้าในนรกฝ่ายมี Magic 8 ใบหรือมากกว่า เราสามารถจั่วการ์ด 1 ใบ',
              effects: [
                {
                  kind: 'recover_from_hell',
                  cardType: 'Avatar',
                  name: { kind: 'quoted-word', value: 'เรื่องราว', matching: 'DELIMITED_WORD_SEQUENCE' },
                  count: 1,
                  destination: 'hand'
                },
                {
                  kind: 'if_condition',
                  conditions: [{ kind: 'hell_count', controller: 'self', minimum: 8, cardType: 'Magic' }],
                  thenEffects: [{ kind: 'draw_self', count: 1 }]
                }
              ]
            })]
          ]
        }]
      })
    ]),
    staticAst('BT05-053', [
      cl({
        sourceText: 'สามารถใช้การ์ดนี้ได้เมื่อฝ่ายตรงข้ามควบคุม Avatar ในสนาม ตั้งแต่ 5 ใบ ขึ้นไป : ทำลาย Avatar ทุกใบบนสนามฝ่ายตรงข้าม',
        conditions: [{ kind: 'zone_count', controller: 'opponent', zone: 'avatarZone', comparison: 'at_least', value: 5 }],
        effects: [{ kind: 'destroy_avatar', target: 'all_opponent_avatars' }]
      })
    ]),

    // =========================================================================
    // Phase 12.1 (19 real cards): Mill Trigger Headers + Hell Recovery/Summon/Banish
    // =========================================================================
    staticAst('BT01-015', [
      cl({
        sourceText: 'เมื่อการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ(การ์ดตกนรกจาก Deck) : ทั้งสองฝ่าย ธรณีสูบ 2ใบ',
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [
          { kind: 'mill_cards', player: 'self', count: 2 },
          { kind: 'mill_cards', player: 'opponent', count: 2 }
        ]
      })
    ]),
    staticAst('BT01-018', [
      cl({
        sourceText: 'เมื่อการ์ดใบนี้ตกนรกด้วยผลของ ธรณีสูบ(การ์ดตกนรกจาก Deck) : นำการ์ดใบนี้กลับ Deck แล้วสับ',
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'return_to_deck', target: 'source_card', count: 1, position: 'shuffle' }]
      })
    ]),
    staticAst('CC02-014', [
      cl({
        sourceText: 'อัตโนมัติ เทิร์นละครั้ง เมื่อมีการ ธรณีสูบ : จั่วการ์ด 1 ใบ',
        timing: { mode: 'AUTOMATIC', frequency: 'ONCE_PER_TURN', event: 'DECK_MILLED' },
        effects: [{ kind: 'draw_self', count: 1 }]
      })
    ]),
    staticAst('ODY1-030', [
      cl({
        sourceText: 'เมื่อการ์ดใบนี้ตกนรกด้วยผลของ ธรณีสูบ : ทั้งสองฝ่าย ธรณีสูบ 2ใบ',
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [
          { kind: 'mill_cards', player: 'self', count: 2 },
          { kind: 'mill_cards', player: 'opponent', count: 2 }
        ]
      })
    ]),
    staticAst('ODY1-031', [
      cl({
        sourceText: 'เมื่อการ์ดใบนี้ตกนรกด้วยผลของ ธรณีสูบ: นำการ์ดใบนี้กลับ Deck แล้วสับ',
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'return_to_deck', target: 'source_card', count: 1, position: 'shuffle' }]
      })
    ]),
    staticAst('BT01-013', [
      cl({
        sourceText: 'คำสั่งเสีย (เมื่อAvatarใบนี้ถูกทำลาย) : เลือก Avatar {symbol สัตว์} Cost ไม่เกิน 4 ในนรกเรา นำกลับขึ้นมือ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'recover_from_hell',
          cardType: 'Avatar',
          symbol: 'สัตว์',
          costAtMost: 4,
          count: 1,
          destination: 'hand'
        }]
      })
    ]),
    staticAst('BT06-063', [
      cl({
        sourceText: 'เทิร์นละครั้ง สั่งใช้ ธรณีสูบ 2 ใบ : เลือก Avatar "เทพธิดาแห่งวัลฮัลลา" 1 ใบ ในนรกฝ่ายเรานำกลับขึ้นมือ',
        timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN' },
        cost: { kind: 'mill', count: 2 },
        effects: [{
          kind: 'recover_from_hell',
          cardType: 'Avatar',
          name: { kind: 'quoted-word', value: 'เทพธิดาแห่งวัลฮัลลา', matching: 'DELIMITED_WORD_SEQUENCE' },
          count: 1,
          destination: 'hand'
        }]
      })
    ]),
    staticAst('BT07-038', [
      cl({
        sourceText: 'จุติ ถ้าเราควบคุม Avatar "ตั๊กแตน" อยู่ และ LIFE Card เรา หงาย 2 ใบ หรือ มากกว่า : นำการ์ด "ตั๊กแตน" 1 ใบ จากนรกเรา ขึ้นมือ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        conditions: [
          { kind: 'avatar_name', controller: 'self', name: { kind: 'quoted-word', value: 'ตั๊กแตน', matching: 'DELIMITED_WORD_SEQUENCE' } },
          { kind: 'face_up_life', controller: 'self', comparison: 'at_least', value: 2 }
        ],
        effects: [{
          kind: 'recover_from_hell',
          name: { kind: 'quoted-word', value: 'ตั๊กแตน', matching: 'DELIMITED_WORD_SEQUENCE' },
          count: 1,
          destination: 'hand'
        }]
      })
    ]),
    staticAst('BT05-005', [
      cl({
        sourceText: 'เทิร์นละครั้ง สั่งใช้ : นำ Modification Magic "ขวาน" จากใน นรกเรา 1 ใบ ขึ้นมือ',
        timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN' },
        effects: [{
          kind: 'recover_from_hell',
          cardType: 'Magic',
          magicSubtype: 'Modification',
          name: { kind: 'quoted-word', value: 'ขวาน', matching: 'DELIMITED_WORD_SEQUENCE' },
          count: 1,
          destination: 'hand'
        }]
      })
    ]),
    staticAst('BT04-026', [
      cl({
        sourceText: 'จุติ : นำการ์ด Magic "แผนการ" จาก Deck หรือ นรก 1 ใบ และนำขึ้นมือ ถ้านำขึ้นมือจาก Deck ให้สับ Deck ด้วย',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'search_deck_or_hell_to_hand',
          cardType: 'Magic',
          name: { kind: 'quoted-word', value: 'แผนการ', matching: 'DELIMITED_WORD_SEQUENCE' },
          count: 1
        }]
      })
    ]),
    staticAst('BT11-015', [
      cl({
        sourceText: 'จุติ : นำการ์ด Magic {symbol ทหาร} จากในนรกเรา 1 ใบ กลับขึ้นมือ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'recover_from_hell',
          cardType: 'Magic',
          symbol: 'ทหาร',
          count: 1,
          destination: 'hand'
        }]
      }),
      cl({
        sourceText: 'ต่อเนื่อง Avatar "หน่วยรบ XVI" บน Avatar Zone ฝ่ายเรา POWER+1',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 2,
          powerMod: 1,
          targetCardType: 'Avatar',
          targetController: 'SOURCE_CONTROLLER',
          targetNameIncludes: 'หน่วยรบ XVI'
        }]
      })
    ]),
    staticAst('SD03-001', [
      cl({
        sourceText: 'จุติ (เมื่อ Avatar ตัวนี้ถูกอัญเชิญลงสนามแบบจ่าย Cost) : เลือก Avatar "นายนิรยบาล" ในนรกเรา 1 ใบ อัญเชิญลง Avatar Zone ฝ่ายเรา',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'summon_from_hell',
          cardType: 'Avatar',
          name: { kind: 'quoted-word', value: 'นายนิรยบาล', matching: 'DELIMITED_WORD_SEQUENCE' },
          count: 1,
          rested: false
        }]
      })
    ]),
    staticAst('BT04-024', [
      cl({
        sourceText: 'จุติ : ทิ้งการ์ดจากบนมือ 1 ใบ : ธรณีสูบ 3 ใบ จากนั้น อัญเชิญ Avatar ที่มี {Symbol นรก} ค่า Cost ไม่เกิน 4 จากในนรกเรา 1ใบ ลง Avatar Zone ฝ่ายเรา',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [
          { kind: 'mill_self', count: 3 },
          {
            kind: 'summon_from_hell',
            cardType: 'Avatar',
            symbol: 'นรก',
            costAtMost: 4,
            count: 1,
            rested: false
          }
        ]
      })
    ]),
    staticAst('BT04-034', [
      cl({
        sourceText: 'คำสั่งเสีย : อัญเชิญ Avatar "หมา" หรือ "แมว" ที่มี {Symbol สัตว์} และ Cost ไม่เกิน 3 จากในนรกฝ่ายเรา 1 ใบมาบน Avatar Zone ฝ่ายเรา',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_DESTROYED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'summon_from_hell',
          cardType: 'Avatar',
          name: { kind: 'quoted-word', value: 'หมา', matching: 'DELIMITED_WORD_SEQUENCE' },
          alternateNames: [{ kind: 'quoted-word', value: 'แมว', matching: 'DELIMITED_WORD_SEQUENCE' }],
          symbol: 'สัตว์',
          costAtMost: 3,
          count: 1,
          rested: false
        }]
      })
    ]),
    staticAst('BT07-053', [
      cl({
        sourceText: 'สามารถใช้การ์ดนี้ได้เมื่อ อยู่ในสถานะ สาหัส เท่านั้น : อัญเชิญ "ตั๊กแตนหยิน" หรือ "ตั๊กแตนหยาง" 1 ใบ จากนรกเรา ลงบน Avatar Zone ฝ่ายเรา',
        conditions: [{ kind: 'critical', controller: 'self' }],
        effects: [{
          kind: 'summon_from_hell',
          cardType: 'Avatar',
          name: { kind: 'quoted-word', value: 'ตั๊กแตนหยิน', matching: 'DELIMITED_WORD_SEQUENCE' },
          alternateNames: [{ kind: 'quoted-word', value: 'ตั๊กแตนหยาง', matching: 'DELIMITED_WORD_SEQUENCE' }],
          count: 1,
          rested: false
        }]
      })
    ]),
    staticAst('SD09-009', [
      cl({
        sourceText: 'เทิร์นละครั้ง สั่งใช้ เซ่นไหว้ Avatar {Symbol สัตว์} 2 ใบ บน Avatar Zone เรา : อัญเชิญ "พาลี" 1 ใบ จากนรกเรา ลงบน Avatar Zone เรา',
        timing: { mode: 'ACTIVATED', frequency: 'ONCE_PER_TURN' },
        cost: {
          kind: 'sacrifice_avatar',
          count: 2,
          selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'], symbol: 'สัตว์' }
        },
        effects: [{
          kind: 'summon_from_hell',
          cardType: 'Avatar',
          name: { kind: 'quoted-word', value: 'พาลี', matching: 'DELIMITED_WORD_SEQUENCE' },
          count: 1,
          rested: false
        }]
      })
    ]),
    staticAst('BT09-003', [
      cl({
        sourceText: 'สั่งใช้ จากนรก เนรเทศ การ์ดใบนี้ : เลือก Avatar 1 ใบ บน Avatar Zone ฝ่ายเรา Avatar ใบที่เลือก POWER +2 จนจบเทิร์น',
        timing: { mode: 'ACTIVATED' },
        cost: { kind: 'banish', count: 1 },
        selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'] },
        effects: [{ kind: 'modify_power', amount: 2, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]),
    staticAst('BT12-021', [
      cl({
        sourceText: 'สั่งใช้ จากนรก เนรเทศ Avatar ใบนี้ เลือก Avatar {Symbol รัททาทุย} 1 ใบ บน Avatar Zone เรา : Avatar ใบที่เลือก POWER+1 จนจบเทิร์น',
        timing: { mode: 'ACTIVATED' },
        cost: { kind: 'banish', count: 1 },
        selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'], symbol: 'รัททาทุย' },
        effects: [{ kind: 'modify_power', amount: 1, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]),
    staticAst('PRMO-122', [
      cl({
        sourceText: 'สั่งใช้ จากนรก เนรเทศ การ์ดใบนี้ : เลือก Avatar 1 ใบ บน Avatar Zone ฝ่ายเรา Avatar ใบที่เลือก POWER +2 จนจบเทิร์น',
        timing: { mode: 'ACTIVATED' },
        cost: { kind: 'banish', count: 1 },
        selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['Avatar Zone'] },
        effects: [{ kind: 'modify_power', amount: 2, target: 'selected_avatar', duration: 'END_OF_TURN' }]
      })
    ]),

    // =========================================================================
    // Phase 12.2 (18 real cards): Continuous Auras + Modification Equip Restrictions
    // =========================================================================
    staticAst('BT05-015', [
      cl({
        sourceText: 'โล่มนุษย์ ต่อเนื่อง POWER +2 ในเทิร์นฝ่ายตรงข้าม',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 2,
          targetSelf: true,
          onlyDuringTurn: 'opponent'
        }]
      })
    ]),
    staticAst('RM01-014', [
      cl({
        sourceText: 'โล่มนุษย์ ต่อเนื่อง POWER +2 ในเทิร์นฝ่ายตรงข้าม',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 2,
          targetSelf: true,
          onlyDuringTurn: 'opponent'
        }]
      })
    ]),
    staticAst('SD03-005', [
      cl({
        sourceText: 'ต่อเนื่อง Avatar ใบนี้จะ เพื่ม POWER ตามจำนวน Avatar "นายนิรยบาล" ที่ชื่อต่างกันในนรกเราชื่อละ 1',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          targetSelf: true,
          perHellNamedUniquePower: {
            nameIncludes: 'นายนิรยบาล',
            cardType: 'Avatar',
            amount: 1,
            uniqueNames: true
          }
        }]
      })
    ]),
    staticAst('BT09-036', [
      cl({
        sourceText: 'ต่อเนื่อง ถ้าบน Land Magic Zone มี "ป่าพงไพร เผ่าพงศ์พันธุ์" Avatar ใบนี้ได้รับ โล่มนุษย์',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          targetSelf: true,
          grantKeyword: 'โล่มนุษย์',
          requiresLandNamed: 'ป่าพงไพร เผ่าพงศ์พันธุ์'
        }]
      })
    ]),
    staticAst('BT09-038', [
      cl({
        sourceText: 'ต่อเนื่อง ถ้าบน Land Magic Zone มี "ป่าพงไพร เผ่าพงศ์พันธุ์" และ ฝ่ายตรงข้าม มี LIFE Card ที่คว่ำอยู่ Avatar ใบนี้ได้รับ เตะไข่',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          targetSelf: true,
          grantKeyword: 'เตะไข่',
          requiresLandNamed: 'ป่าพงไพร เผ่าพงศ์พันธุ์',
          requiresOpponentFaceDownLife: true
        }]
      })
    ]),
    staticAst('BT12-038', [
      cl({
        sourceText: 'สามัคคี ต่อเนื่อง ถ้าบน Avatar Zone เรามี "ฮอล" Avatar ใบนี้ได้รับ โล่มนุษย์ ต่อเนื่อง ถ้าบน Avatar Zone เรามี "นาย" Avatar ใบนี้ได้รับ POWER +2',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [
          {
            layer: 1,
            powerMod: 0,
            targetSelf: true,
            grantKeyword: 'โล่มนุษย์',
            requiresAllyNamed: 'ฮอล'
          },
          {
            layer: 1,
            powerMod: 2,
            targetSelf: true,
            requiresAllyNamed: 'นาย'
          }
        ]
      })
    ]),
    staticAst('BT09-075', [
      cl({
        sourceText: 'ต่อเนื่อง Avatar ทุกใบบน Avatar Zone ฝ่ายตรงข้าม Cost -1',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 2,
          powerMod: 0,
          costMod: -1,
          targetController: 'OPPONENT'
        }]
      })
    ]),
    staticAst('SD03-019', [
      cl({
        sourceText: 'POWER +1 ให้ Avatar {symbol นรก} ทุกใบบนสนาม',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 2,
          powerMod: 1,
          targetSymbol: 'นรก',
          targetController: 'ANY'
        }]
      })
    ]),
    staticAst('KD01-019', [
      cl({
        sourceText: 'POWER +1 ให้ Avatar {symbol เทพ} บนสนามทุกใบ',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 2,
          powerMod: 1,
          targetSymbol: 'เทพ',
          targetController: 'ANY'
        }]
      })
    ]),
    staticAst('SD07-019', [
      cl({
        sourceText: 'หากบน Avatar Zone ฝ่ายเรามี Avatar 4 สี ขึ้นไป Avatar ทุกใบบน Avatar Zone ฝ่ายเรา POWER +2',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 2,
          powerMod: 2,
          targetController: 'SOURCE_CONTROLLER',
          requiresDistinctColorsOnField: 4
        }]
      })
    ]),
    staticAst('CC02-049', [
      cl({
        sourceText: 'ถ้าบน Avatar Zone ฝ่ายเรา มี Avatar ตั้งแต่ 2 ใบ ขึ้นไป และไม่มี Avatar ที่มี Symbol เหมือนกัน Avatar ทุกใบ POWER +1',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 2,
          powerMod: 1,
          targetController: 'ANY',
          requiresUniqueSymbolsMinAvatars: 2
        }]
      })
    ]),
    staticAst('SD09-019', [
      cl({
        sourceText: 'สวมใส่ได้เฉพาะ Avatar "วานร"',
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          name: { kind: 'quoted-word', value: 'วานร', matching: 'DELIMITED_WORD_SEQUENCE' }
        }]
      }),
      cl({
        sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ POWER +2',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 2,
          onlyAttachedHost: true
        }]
      })
    ]),
    staticAst('SD06-016', [
      cl({
        sourceText: 'สวมใส่ได้เฉพาะ Avatar ที่มี "ค่ายบางระจัน" อยู่ใน Text Box เท่านั้น',
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          textBoxIncludes: 'ค่ายบางระจัน'
        }]
      }),
      cl({
        sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ได้รับความสามารถ ลูกฮึด',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          onlyAttachedHost: true,
          grantKeyword: 'ลูกฮึด'
        }]
      })
    ]),
    staticAst('BT03-051', [
      cl({
        sourceText: 'สวมใส่ได้เฉพาะ Avatar {Symbol หุ่นยนต์} เท่านั้น',
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          symbol: 'หุ่นยนต์'
        }]
      }),
      cl({
        sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ POWER + 1 แต่ถ้า Avatar ที่สวมใส่การ์ดใบนี้ชื่อ "หุ่นนักรบผู้กล้า" POWER + 3 แทน',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 1,
          onlyAttachedHost: true,
          overridePowerIfHostNamed: { name: 'หุ่นนักรบผู้กล้า', powerMod: 3 }
        }]
      })
    ]),
    staticAst('SD08-016', [
      cl({
        sourceText: 'สวมใส่ได้แค่ Avatar {symbol รัททาทุย}',
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          symbol: 'รัททาทุย'
        }]
      }),
      cl({
        sourceText: 'Avatar ที่สวมใส่ POWER+1 ตาม Avatar {symbol รัททาทุย} บนสนามฝ่ายเรา',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          onlyAttachedHost: true,
          perSymbolCountPower: { symbol: 'รัททาทุย', amount: 1, controller: 'self' }
        }]
      })
    ]),
    staticAst('BT09-066', [
      cl({
        sourceText: 'สวมใส่ได้เฉพาะ "เทพธิดาแห่งวัลฮัลลา " เท่านั้น',
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          name: { kind: 'quoted-word', value: 'เทพธิดาแห่งวัลฮัลลา', matching: 'DELIMITED_WORD_SEQUENCE' }
        }]
      }),
      cl({
        sourceText: 'Avatar ที่สวมใส่การ์ดใบนี้ POWER+1',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 1,
          onlyAttachedHost: true
        }]
      }),
      cl({
        sourceText: 'ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ : สามารถนำการ์ดใบนี้ไปสวมใส่ให้ "เทพธิดาแห่งวัลฮัลลา" บน Avatar Zone ฝ่ายเราได้',
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          controller: 'self',
          name: { kind: 'quoted-word', value: 'เทพธิดาแห่งวัลฮัลลา', matching: 'DELIMITED_WORD_SEQUENCE' },
          fromZone: 'hell'
        }]
      })
    ]),
    staticAst('SD03-018', [
      cl({
        sourceText: 'POWER +1 ให้ Avatar {symbol นรก} ที่สวมใส่',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 1,
          onlyAttachedHost: true,
          targetSymbol: 'นรก'
        }]
      }),
      cl({
        sourceText: 'ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ (ส่งการ์ดใบบนสุดจาก Deck ตกนรก) และในเทิร์นนี้ยังไม่ได้ใช้ Modification Magic : สามารถใช้งานการ์ดใบนี้จากนรกได้',
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          controller: 'self',
          symbol: 'นรก',
          fromZone: 'hell',
          countsAsModificationMagic: true
        }]
      })
    ]),
    staticAst('ODY1-077', [
      cl({
        sourceText: 'POWER +1 ให้ Avatar {symbol นรก} ที่สวมใส่',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 1,
          onlyAttachedHost: true,
          targetSymbol: 'นรก'
        }]
      }),
      cl({
        sourceText: 'ถ้าการ์ดใบนี้ถูกส่งลงนรกด้วยผลของ ธรณีสูบ : สามารถใช้งานการ์ดใบนี้จากนรกได้',
        timing: { mode: 'AUTOMATIC', event: 'DECK_MILLED', eventSubject: 'SOURCE' },
        effects: [{
          kind: 'equip_modification',
          source: 'source_card',
          controller: 'self',
          symbol: 'นรก',
          fromZone: 'hell'
        }]
      })
    ]),

    // =========================================================================
    // Phase 12.3 (19 real cards): Delayed Removal, React Cancellation & Hand Reveal
    // =========================================================================
    staticAst('PRE0-003', [
      cl({
        sourceText: 'จุติ : ดูการ์ดบนมือฝ่ายตรงข้ามทั้งหมด',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'reveal_opponent_hand', player: 'opponent' }]
      })
    ]),
    staticAst('PRE0-002', [
      cl({
        sourceText: 'จุติ : สุ่มการ์ดบนมืออีกฝ่าย 1 ใบวางไว้ใบบนสุดของ Deck อีกฝ่าย',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [{ kind: 'return_to_deck', target: 'random_opponent_hand', count: 1, position: 'top' }]
      })
    ]),
    staticAst('BT06-031', [
      cl({
        sourceText: 'เทิร์นละครั้ง เลือกปฏิบัติ : 1) เซ่นไหว้ Avatar ใบนี้ จั่วการ์ด 2 ใบ 2) ได้รับ ความสามารถ เตะไข่ จนจบเทิร์น จากนั้นทำลาย Avatar ใบนี้ ในช่วง End Phase',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
        effects: [{
          kind: 'modal_choice',
          promptLabel: 'เลือกปฏิบัติ (งี่เง่า และ งอแง)',
          options: [
            [
              modalCl({
                sourceText: 'เซ่นไหว้ Avatar ใบนี้ จั่วการ์ด 2 ใบ',
                effects: [
                  { kind: 'sacrifice_avatar', target: 'source_avatar' },
                  { kind: 'draw_self', count: 2 }
                ]
              })
            ],
            [
              modalCl({
                sourceText: 'ได้รับ ความสามารถ เตะไข่ จนจบเทิร์น จากนั้นทำลาย Avatar ใบนี้ ในช่วง End Phase',
                effects: [
                  { kind: 'grant_keyword', target: 'source_avatar', keyword: 'เตะไข่' },
                  { kind: 'schedule_delayed_removal', target: 'source_avatar', action: 'DESTROY_AVATAR', timing: 'END_OF_CURRENT_TURN' }
                ]
              })
            ]
          ]
        }]
      })
    ]),
    staticAst('SL02-006', [
      cl({
        sourceText: 'เทิร์นละครั้ง เลือกปฏิบัติ : 1) เซ่นไหว้ Avatar ใบนี้ จั่วการ์ด 2 ใบ 2) ได้รับ ความสามารถ เตะไข่ จนจบเทิร์น จากนั้นทำลาย Avatar ใบนี้ ในช่วง End Phase',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
        effects: [{
          kind: 'modal_choice',
          promptLabel: 'เลือกปฏิบัติ (งี่เง่ากับงอแง)',
          options: [
            [
              modalCl({
                sourceText: 'เซ่นไหว้ Avatar ใบนี้ จั่วการ์ด 2 ใบ',
                effects: [
                  { kind: 'sacrifice_avatar', target: 'source_avatar' },
                  { kind: 'draw_self', count: 2 }
                ]
              })
            ],
            [
              modalCl({
                sourceText: 'ได้รับ ความสามารถ เตะไข่ จนจบเทิร์น จากนั้นทำลาย Avatar ใบนี้ ในช่วง End Phase',
                effects: [
                  { kind: 'grant_keyword', target: 'source_avatar', keyword: 'เตะไข่' },
                  { kind: 'schedule_delayed_removal', target: 'source_avatar', action: 'DESTROY_AVATAR', timing: 'END_OF_CURRENT_TURN' }
                ]
              })
            ]
          ]
        }]
      })
    ]),
    staticAst('BT06-034', [
      cl({
        sourceText: 'ต่อเนื่อง Avatar ใบนี้โจมตีไม่ได้',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{ layer: 1, powerMod: 0, targetSelf: true, cannotAttack: true }]
      }),
      cl({
        sourceText: 'เทิร์นละครั้ง สั่งใช้ : อัญเชิญ Avatar "ผู้เจริญ" 1 ใบ จากมือเรา ลงบน Avatar Zone ฝ่ายเรา Avatar ใบนั้นได้รับ POWER +1 ในช่วง End Phase เรา ส่ง Avatar ที่ถูกอัญเชิญด้วยความสามารถนี้ลงนรกเรา',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED' },
        effects: [
          { kind: 'summon_from_hand', cardType: 'Avatar', name: { kind: 'quoted-word', value: 'ผู้เจริญ', matching: 'DELIMITED_WORD_SEQUENCE' }, count: 1, rested: false },
          { kind: 'modify_power', target: 'summoned_avatar', amount: 1, duration: 'PERMANENT' },
          { kind: 'schedule_delayed_removal', target: 'summoned_avatar', action: 'DESTROY_AVATAR', timing: 'END_OF_CURRENT_TURN' }
        ]
      })
    ]),
    staticAst('CC01-018', [
      cl({
        sourceText: 'ต่อเนื่อง การ์ดใบนี้โจมตีไม่ได้',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{ layer: 1, powerMod: 0, targetSelf: true, cannotAttack: true }]
      }),
      cl({
        sourceText: 'จุติ : อัญเชิญ "ผู้เจริญ" 1 ใบ จากใน Deck ฝ่ายเรา เมื่อจบเทิร์นนำ Avatar ที่อัญเชิญจากความสามารถของการ์ดใบนี้กลับขึ้นมือ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_SUMMONED', eventSubject: 'SOURCE' },
        effects: [
          { kind: 'summon_from_deck', cardType: 'Avatar', name: { kind: 'quoted-word', value: 'ผู้เจริญ', matching: 'DELIMITED_WORD_SEQUENCE' }, count: 1, rested: false },
          { kind: 'schedule_delayed_removal', target: 'summoned_avatar', action: 'BOUNCE_TO_HAND', timing: 'END_OF_CURRENT_TURN' }
        ]
      })
    ]),
    staticAst('SD06-013', [
      cl({
        sourceText: 'ทิ้งการ์ดบนมือ 1 ใบ : อัญเชิญ จุติ Avatar ที่มี "ค่ายบางระจัน" อยู่ใน Text Box จากในนรกเรา 1 ใบ ลงบน Avatar Zone ฝ่ายเรา เมื่อจบเทิร์นถัดไปของฝ่ายตรงข้าม ส่ง Avatar ที่อัญเชิญด้วยความสามารถนี้ลงนรก',
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [
          { kind: 'summon_from_hell', cardType: 'Avatar', textBoxIncludes: 'ค่ายบางระจัน', count: 1, rested: false },
          { kind: 'schedule_delayed_removal', target: 'summoned_avatar', action: 'DESTROY_AVATAR', timing: 'OPPONENT_NEXT_END_PHASE' }
        ]
      })
    ]),
    staticAst('CC03-047', [
      cl({
        sourceText: 'สวมใส่ได้เฉพาะ Avatar ฝ่ายเรา',
        effects: [{ kind: 'equip_modification', source: 'source_card', controller: 'self' }]
      }),
      cl({
        sourceText: 'Avatar ที่สวมใส่ POWER+2',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{ layer: 1, powerMod: 2, onlyAttachedHost: true }]
      }),
      cl({
        sourceText: 'อัตโนมัติ ในช่วง End Phase : ส่งการ์ดใบนี้และ Avatar ที่สวมใส่ลงนรก',
        timing: { mode: 'AUTOMATIC', phase: 'END' },
        effects: [{ kind: 'destroy_avatar', target: 'attached_host' }]
      })
    ]),
    staticAst('BT08-057', [
      cl({
        sourceText: 'เมื่อฝ่ายตรงข้ามประกาศโจมตี : ยกเลิกการประกาศโจมตีนั้น',
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
        effects: [{ kind: 'cancel_attack' }]
      })
    ]),
    staticAst('PRMO-133', [
      cl({
        sourceText: 'เมื่อฝ่ายตรงข้ามประกาศโจมตี : ยกเลิกการประกาศโจมตีนั้น',
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
        effects: [{ kind: 'cancel_attack' }]
      })
    ]),
    staticAst('RM01-049', [
      cl({
        sourceText: 'เมื่อฝ่ายตรงข้ามประกาศโจมตี : ยกเลิกการประกาศโจมตีนั้น',
        timing: { mode: 'AUTOMATIC', event: 'ATTACK_DECLARED', actorRelation: 'OPPONENT' },
        effects: [{ kind: 'cancel_attack' }]
      })
    ]),
    staticAst('SD05-016', [
      cl({
        sourceText: 'เมื่อ Avatar "บึงทมิฬ People" เป็นเป้าหมายการโจมตี : ยกเลิกการโจมตีนั้น และเปลี่ยน สภาพ Avatar ทุกใบบนสนาม ยกเว้น Avatar ใบที่สั่งโจมตี',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_TARGETED' },
        conditions: [{
          kind: 'avatar_name',
          controller: 'self',
          name: { kind: 'quoted-word', value: 'บึงทมิฬ People', matching: 'DELIMITED_WORD_SEQUENCE' }
        }],
        effects: [
          { kind: 'cancel_attack' },
          { kind: 'set_avatar_rest', target: 'all_avatars_except_attacker', rested: true, toggle: true }
        ]
      })
    ]),
    staticAst('BT08-055', [
      cl({
        sourceText: 'เมื่อฝ่ายตรงข้ามใช้ความสามารถ คำสั่งเสีย : ยกเลิกความสามารถนั้น',
        timing: { mode: 'AUTOMATIC', event: 'ABILITY_USED', actorRelation: 'OPPONENT' },
        effects: [{ kind: 'cancel_chain_ability', targetScope: 'LAST_WORDS', player: 'opponent' }]
      })
    ]),
    staticAst('BT05-060', [
      cl({
        sourceText: 'เมื่อฝ่ายตรงข้ามจะนำการ์ดจาก Deck ขึ้นมือ ด้วยความสามารถของ Avatar หรือ Magic : ยกเลิกผลความสามารถนั้น',
        timing: { mode: 'AUTOMATIC', event: 'ABILITY_USED', actorRelation: 'OPPONENT' },
        effects: [{ kind: 'cancel_chain_ability', targetScope: 'DECK_TO_HAND_ABILITY', player: 'opponent' }]
      })
    ]),
    staticAst('CC02-056', [
      cl({
        sourceText: 'เมื่อฝ่ายตรงข้ามจะนำการ์ดจาก Deck ขึ้นมือ ด้วยความสามารถของ Avatar หรือ Magic : ยกเลิกผลความสามารถนั้น',
        timing: { mode: 'AUTOMATIC', event: 'ABILITY_USED', actorRelation: 'OPPONENT' },
        effects: [{ kind: 'cancel_chain_ability', targetScope: 'DECK_TO_HAND_ABILITY', player: 'opponent' }]
      })
    ]),
    staticAst('SD07-016', [
      cl({
        sourceText: 'เมื่อ Avatar ฝ่ายเรา ถูกโจมตี : นำ Avatar ใบที่ถูกโจมตี กลับขึ้นมือ',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_TARGETED', actorRelation: 'SELF' },
        selector: { controller: 'self', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'bounce_avatar', target: 'selected_avatar' }]
      })
    ]),
    staticAst('SD07-017', [
      cl({
        sourceText: 'เมื่อ Avatar บนสนามจะถูกทำลาย : Avatar ใบนั้นจะไม่ถูกทำลาย',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_WOULD_BE_DESTROYED' },
        selector: { controller: 'either', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'grant_destruction_shield', target: 'selected_avatar' }]
      })
    ]),
    staticAst('ODY1-073', [
      cl({
        sourceText: 'เมื่อ Avatar จะถูกทำลาย : Avatar ตัวนั้นจะไม่ถูกทำลาย',
        timing: { mode: 'AUTOMATIC', event: 'AVATAR_WOULD_BE_DESTROYED' },
        selector: { controller: 'either', cardTypes: ['Avatar'], zones: ['บนสนาม'] },
        effects: [{ kind: 'grant_destruction_shield', target: 'selected_avatar' }]
      })
    ]),
    staticAst('BT06-050', [
      cl({
        sourceText: 'เมื่อ Constuct Card จะถูกทำลาย : Construct ใบนั้น จะไม่ถูกทำลาย',
        timing: { mode: 'AUTOMATIC', event: 'CONSTRUCT_WOULD_BE_DESTROYED' },
        selector: { controller: 'either', cardTypes: ['Construct'], zones: ['บนสนาม'] },
        effects: [{ kind: 'grant_destruction_shield', target: 'selected_construct' }]
      })
    ]),

    // =========================================================================
    // Phase 13.2 (5 cards): Real Deck Certification #1 — ตำรวจลาดตระเวนสนามบิน V.2
    // =========================================================================
    staticAst('CC01-042', [
      cl({
        sourceText: 'เลือกปฏิบัติ\n1) จั่วการ์ด ให้การ์ดบนมือมีครบ 5 ใบ\n2) ทำลาย Avatar อีกฝ่ายไม่เกิน 2 ตัว\n3) นำการ์ดประเภทใดก็ได้จากนรกฝ่ายเราขึ้นมือ 2 ใบ',
        effects: [{
          kind: 'modal_choice',
          promptLabel: 'เลือกปฏิบัติ (พรของอิศวร)',
          options: [
            [
              modalCl({
                sourceText: 'จั่วการ์ด ให้การ์ดบนมือมีครบ 5 ใบ',
                effects: [{ kind: 'draw_self', count: 0, fillHandTo: 5 }]
              })
            ],
            [
              modalCl({
                sourceText: 'ทำลาย Avatar อีกฝ่ายไม่เกิน 2 ตัว',
                selector: { controller: 'opponent', cardTypes: ['Avatar'], zones: ['Avatar Zone'] },
                effects: [{ kind: 'destroy_avatar', target: 'selected_avatar', count: 2, upTo: true }]
              })
            ],
            [
              modalCl({
                sourceText: 'นำการ์ดประเภทใดก็ได้จากนรกฝ่ายเราขึ้นมือ 2 ใบ',
                effects: [{ kind: 'recover_from_hell', player: 'self', count: 2, cardType: 'ANY', destination: 'hand' }]
              })
            ]
          ]
        }]
      })
    ]),
    staticAst('PRMO-050', [
      cl({
        sourceText: 'เทิร์นละครั้ง สั่งใช้ ทิ้งการ์ดจากมือ 1 ใบ : เลือกการ์ด Avatar จากในนรก 1 ใบที่ Cost ไม่เกิน 3 ขึ้นมือได้ ในเทิร์นนี้การ์ดที่ขึ้นมือจากความสามารถ"โรงบาล"จะไม่สามารถอัญเชิญและไม่สามารถใช้ความสามารถได้ รวมถึงการ์ดชื่อเดียวกันกับที่ขึ้นมือทั้งหมด',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED', phase: 'MAIN' },
        cost: { kind: 'discard_from_hand', count: 1 },
        effects: [{
          kind: 'recover_from_hell',
          player: 'self',
          count: 1,
          cardType: 'Avatar',
          costAtMost: 3,
          destination: 'hand',
          hospitalRestrict: true
        }]
      })
    ]),
    staticAst('BT07-074', [
      cl({
        sourceText: 'ใน Main Phase ถัดไป อัญเชิญ Avatar 1 ใบ จากนรก ที่มี Cost ไม่เกิน 2 ลงบน Avatar Zone ฝ่ายเรา',
        timing: { mode: 'AUTOMATIC', event: 'LIFE_REVEALED', phase: 'MAIN' },
        effects: [{ kind: 'summon_from_hell', cardType: 'Avatar', count: 1, costAtMost: 2, rested: false }]
      })
    ]),
    staticAst('BT07-008', [
      cl({
        sourceText: 'เทิร์นละครั้ง สั่งใช้ : ฝ่ายตรงข้ามจั่วการ์ด 1 ใบ จากนั้น ฝ่ายตรงข้ามแสดงการ์ด 1 ใบ จากบนมือ นำการ์ดที่แสดงไปไว้บนสุดของ Deck',
        timing: { frequency: 'ONCE_PER_TURN', mode: 'ACTIVATED', phase: 'MAIN' },
        effects: [
          { kind: 'draw_cards', player: 'opponent', count: 1 },
          { kind: 'return_to_deck', target: 'opponent_hand_reveal', count: 1, position: 'top' }
        ]
      })
    ]),
    staticAst('BT05-038', [
      cl({
        sourceText: 'สั่งใช้ เมื่อ เครื่องบิน Super Air จะถูกทำลายจากการต่อสู้และความสามารถของการ์ด สามารถทำลายการ์ดใบนี้ที่อยู่บนสนามแทนได้',
        timing: { mode: 'ACTIVATED', event: 'AVATAR_WOULD_BE_DESTROYED' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          targetSelf: true,
          replaceDestructionForAllyNamed: 'เครื่องบิน Super Air'
        }]
      }),
      cl({
        sourceText: 'ต่อเนื่อง ตราบเท่าที่ เครื่องบิน Super Air อยู่บน Avatar Zone ฝ่ายเรา Avatar ใบนี้จะไม่สามารถถูก เลือกเป็นเป้าหมายการโจมตีได้',
        timing: { mode: 'CONTINUOUS' },
        continuousEffects: [{
          layer: 1,
          powerMod: 0,
          targetSelf: true,
          requiresAllyNamed: 'เครื่องบิน Super Air',
          cannotBeAttackTarget: true
        }]
      })
    ])
  ])
);

const MAX_STATIC_VALIDATION_CACHE = 256;
const verifiedStaticValidationCache = new Map<string, CompiledCardEffectAst | null>();

function rememberStaticValidation(key: string, value: CompiledCardEffectAst | null): CompiledCardEffectAst | null {
  if (verifiedStaticValidationCache.has(key)) {
    verifiedStaticValidationCache.delete(key);
  }
  verifiedStaticValidationCache.set(key, value);
  while (verifiedStaticValidationCache.size > MAX_STATIC_VALIDATION_CACHE) {
    const oldest = verifiedStaticValidationCache.keys().next().value;
    if (oldest === undefined) break;
    verifiedStaticValidationCache.delete(oldest);
  }
  return value;
}

export function hasVerifiedStaticAst(printId: string): boolean {
  return Object.prototype.hasOwnProperty.call(VERIFIED_STATIC_AST_REGISTRY, printId);
}

export function listVerifiedStaticAstPrintIds(): string[] {
  return Object.keys(VERIFIED_STATIC_AST_REGISTRY);
}

/**
 * Returns the statically bundled `CompiledCardEffectAst` at 0ms if and only if:
 * 1) `printId` is registered in `VERIFIED_STATIC_AST_REGISTRY`
 * 2) Bundle AST envelope versions (`schemaVersion`, `ruleVersion`, `status`, `fullySupported`) match live runtime constants
 * 3) Phase 11.1 `validateCompiledAst` + `checkSemanticCompleteness` pass against normalized `card.mainEffect`
 * 4) `resolveCertifiedExecutionMode(card, rawAst)` returns `'AUTO_VERIFIED'` (verifying `effectHash` + versions).
 *
 * Fail-closed: returns `null` on any mismatch or text drift.
 */
export function getVerifiedStaticAst(card: StaticAstCardLike): CompiledCardEffectAst | null {
  const entry = Object.prototype.hasOwnProperty.call(VERIFIED_STATIC_AST_REGISTRY, card.printId)
    ? VERIFIED_STATIC_AST_REGISTRY[card.printId]
    : undefined;
  if (!entry) return null;

  const rawText = card.mainEffect ?? '';
  const cacheKey = `${card.printId}::${RULEBOOK_VERSION}::${AI_EFFECT_AST_SCHEMA_VERSION}::${EFFECT_COMPILER_PROMPT_VERSION}::${rawText}`;
  if (verifiedStaticValidationCache.has(cacheKey)) {
    return verifiedStaticValidationCache.get(cacheKey) ?? null;
  }

  if (
    entry.schemaVersion !== AI_EFFECT_AST_SCHEMA_VERSION ||
    entry.ruleVersion !== RULEBOOK_VERSION ||
    entry.status !== 'COMPILE_CANDIDATE' ||
    entry.fullySupported !== true
  ) {
    return rememberStaticValidation(cacheKey, null);
  }

  const normalizedText = normalizeCardText(rawText);
  if (!normalizedText) {
    return rememberStaticValidation(cacheKey, null);
  }

  const rawAst = toRawAiEffectAst(entry);
  const validation = validateCompiledAst(rawAst, normalizedText, card.printId);
  if (
    !validation.ok ||
    !validation.ast ||
    validation.ast.fullySupported !== true ||
    validation.ast.status !== 'COMPILE_CANDIDATE'
  ) {
    return rememberStaticValidation(cacheKey, null);
  }

  const cert = resolveCertifiedExecutionMode(card, rawAst);
  if (cert.mode !== 'AUTO_VERIFIED') {
    return rememberStaticValidation(cacheKey, null);
  }

  const verifiedAst = Object.freeze({
    ...validation.ast,
    status: 'COMPILE_CANDIDATE' as const,
    fullySupported: true as const
  }) as CompiledCardEffectAst;
  return rememberStaticValidation(cacheKey, verifiedAst);
}

/**
 * Pure unified UI execution status resolver across Tier 1 Deterministic Engine
 * (`VERIFIED_WORKING`) and Tier 2 Static Verified AST Bundle (`AUTO_VERIFIED`).
 * Leaves Tier 1 `classifyCard()` itself untouched.
 */
export function resolveCardUiExecutionStatus(card: Card): CardUiExecutionStatus {
  const classification = classifyCard(card);
  if (classification.status === 'VERIFIED_WORKING') {
    return {
      tier: 'ENGINE_VERIFIED',
      isAuto: true,
      label: 'AUTO',
      shortLabel: 'A',
      executionMode: 'VERIFIED_WORKING',
      reason: classification.reason
    };
  }
  if (getVerifiedStaticAst(card) !== null) {
    return {
      tier: 'AUTO_VERIFIED',
      isAuto: true,
      label: 'AUTO',
      shortLabel: 'A',
      executionMode: 'AUTO_VERIFIED',
      reason: 'AUTO_VERIFIED — รับรองผลการทำงานด้วย Static AST อัตโนมัติ (0ms)'
    };
  }
  return {
    tier: 'MANUAL',
    isAuto: false,
    label: 'MANUAL',
    shortLabel: 'M',
    executionMode: 'MANUAL',
    reason: classification.reason
  };
}
