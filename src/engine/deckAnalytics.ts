import type { Card } from './types';

export interface CostBucket {
  label: string;
  cost: number;
  count: number;
  percent: number;
}

export interface ColorBreakdown {
  color: string;
  total: number;
  gemProviders: number;
  costDemands: number;
}

export interface DeckAnalyticsSummary {
  mainCount: number;
  lifeCount: number;
  costBuckets: CostBucket[];
  maxCostBucketCount: number;
  typeCounts: {
    Avatar: number;
    Magic: number;
    Construct: number;
    Other: number;
  };
  gemBreakdown: {
    gem0: number;
    gem1: number;
    gem2Plus: number;
    totalGemValue: number;
  };
  colorBreakdown: ColorBreakdown[];
  avgCost: number;
  avgAvatarPower: number;
  onlyOneCount: number;
  advice: string[];
}

const KNOWN_COLORS = ['แดง', 'ฟ้า', 'เขียว', 'ม่วง', 'ไร้สี'] as const;

export function analyzeDeckBalance(mainDeck: Card[], lifeDeck: Card[]): DeckAnalyticsSummary {
  const bucketCounts = [0, 0, 0, 0, 0, 0, 0]; // 0, 1, 2, 3, 4, 5, 6+
  const typeCounts = { Avatar: 0, Magic: 0, Construct: 0, Other: 0 };
  let gem0 = 0;
  let gem1 = 0;
  let gem2Plus = 0;
  let totalGemValue = 0;
  let totalCost = 0;
  let costBearingCount = 0;
  let avatarPowerSum = 0;
  let avatarPowerCount = 0;
  let onlyOneCount = 0;

  const colorMap = new Map<string, ColorBreakdown>();
  for (const c of KNOWN_COLORS) {
    colorMap.set(c, { color: c, total: 0, gemProviders: 0, costDemands: 0 });
  }

  for (const card of mainDeck) {
    const hasCost = card.type === 'Avatar' || card.type === 'Construct';
    const cost = hasCost ? Math.max(0, card.cost ?? 0) : 0;
    const gem = Math.max(0, card.gem ?? 0);
    totalGemValue += gem;

    if (hasCost) {
      totalCost += cost;
      costBearingCount++;
      const bucketIdx = Math.min(6, cost);
      bucketCounts[bucketIdx]++;
    }

    if (card.type === 'Avatar') {
      typeCounts.Avatar++;
      avatarPowerSum += card.power ?? 0;
      avatarPowerCount++;
    } else if (card.type === 'Magic') {
      typeCounts.Magic++;
    } else if (card.type === 'Construct') {
      typeCounts.Construct++;
    } else {
      typeCounts.Other++;
    }

    if (gem === 0) gem0++;
    else if (gem === 1) gem1++;
    else gem2Plus++;

    if (card.isOnlyOne) onlyOneCount++;

    const colorKey = card.color || 'ไร้สี';
    const entry = colorMap.get(colorKey) ?? { color: colorKey, total: 0, gemProviders: 0, costDemands: 0 };
    entry.total++;
    if (hasCost && cost > 0) entry.costDemands++;
    colorMap.set(colorKey, entry);

    if (gem > 0) {
      const gemColorKeys = card.gemColors?.length
        ? card.gemColors
        : [card.gemColor?.trim() || (card.type === 'Magic' ? 'ไร้สี' : colorKey)];
      for (const gc of gemColorKeys) {
        const gemEntry = colorMap.get(gc) ?? { color: gc, total: 0, gemProviders: 0, costDemands: 0 };
        gemEntry.gemProviders++;
        colorMap.set(gc, gemEntry);
      }
    }
  }

  const maxCostBucketCount = Math.max(1, ...bucketCounts);
  const costBuckets: CostBucket[] = bucketCounts.map((count, idx) => ({
    label: idx === 6 ? '6+' : String(idx),
    cost: idx,
    count,
    percent: costBearingCount > 0 ? Math.round((count / costBearingCount) * 100) : 0,
  }));

  const avgCost = costBearingCount > 0 ? Number((totalCost / costBearingCount).toFixed(2)) : 0;
  const avgAvatarPower = avatarPowerCount > 0 ? Math.round(avatarPowerSum / avatarPowerCount) : 0;

  const advice: string[] = [];
  if (mainDeck.length >= 20) {
    if (gem0 > mainDeck.length * 0.28) {
      advice.push(`การ์ด GEM 0 มี ${gem0} ใบ (สูงเกิน 28%) — อาจจั่วแล้วไม่มี GEM ใช้จ่ายค่าร่าย Avatar/Construct`);
    }
    if (avgCost > 3.0) {
      advice.push(`ค่าร่ายเฉลี่ย ${avgCost} ค่อนข้างสูง — ควรเพิ่มการ์ด Cost 0–2 เพื่อเปิดเกมต้นเทิร์นให้ลื่นขึ้น`);
    }
    if (typeCounts.Avatar < Math.round(mainDeck.length * 0.4)) {
      advice.push(`สัดส่วน Avatar (${typeCounts.Avatar} ใบ) น้อยกว่า 40% — อาจขาดตัวลงสนามหรือป้องกัน LIFE`);
    }
    for (const col of colorMap.values()) {
      if (col.color !== 'ไร้สี' && col.costDemands >= 6 && col.gemProviders < 4) {
        advice.push(`สี${col.color} มีการ์ดที่ต้องจ่าย Cost ${col.costDemands} ใบ แต่มีตัวจ่าย GEM สีเดียวกันเพียง ${col.gemProviders} ใบ`);
      }
    }
    if (advice.length === 0) {
      advice.push('โครงสร้าง Cost Curve และสัดส่วน GEM ของเด็คนี้สมดุลดี พร้อมลงสนามจริง');
    }
  } else {
    advice.push('เพิ่มการ์ดให้ครบ 20 ใบขึ้นไปเพื่อดูคำแนะนำความสมดุลของเด็ค');
  }

  return {
    mainCount: mainDeck.length,
    lifeCount: lifeDeck.length,
    costBuckets,
    maxCostBucketCount,
    typeCounts,
    gemBreakdown: { gem0, gem1, gem2Plus, totalGemValue },
    colorBreakdown: Array.from(colorMap.values()).filter(c => c.total > 0),
    avgCost,
    avgAvatarPower,
    onlyOneCount,
    advice,
  };
}
