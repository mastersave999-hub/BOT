import json

with open('cards_raw.json', 'r', encoding='utf-8') as f:
    cards = json.load(f)

BASE = "https://cdn.bottcg.com/cards"
special_rares = ["SCR", "PR", "CBR"]
special_sets = set(["B2SA", "B2SB"])
subdirs = {
    "SD09": "123v1k1",
    "RM01": "0aslabe",
    "BT12": "thankyoupnes",
    "B2SA": "thankyoupnes",
    "B2SB": "thankyoupnes",
    "CC03": "234b2o"
}

def get_official_card_image_url(print_id, rare):
    p = print_id.split("-")[0]
    folder = subdirs.get(p)
    base_path = f"{BASE}/{folder.strip('/')}" if folder else BASE
    m = f"{print_id}-{rare}" if (rare and (rare in special_rares or p in special_sets)) else print_id
    return f"{base_path}/{m}.png"

# Official artwork-verified GEM errata for upstream JSON omissions/single-color schema limits:
# - BT10-066 (cdn.bottcg.com/cards/BT10-066.png): printed 2 Purple GEMs (raw JSON has gemColor: null).
# - BT12-073 (cdn.bottcg.com/cards/thankyoupnes/BT12-073.png): printed dual-color 1 Red + 1 Blue GEM.
OFFICIAL_PRINTED_GEM_ERRATA = {
    'BT10-066': {'gemColor': 'ม่วง'},
    'BT12-073': {'gemColor': 'แดง', 'gemColors': ['แดง', 'ฟ้า']},
}

normalized = []
for c in cards:
    print_id = c.get('print', '').strip()
    rare = c.get('rare', '').strip() if c.get('rare') else 'C'
    effect = c.get('mainEffect', '') or ''
    hashtag = c.get('hashtagText', '') or ''
    ex_field = str(c.get('ex', '') or '')
    
    is_only_one = (
        ex_field == 'Only #1' or
        'Only #1' in effect or
        'Only #1' in hashtag or
        c.get('customLimit') == 1
    )
    is_bias = ex_field == 'ลำเอียง' or 'ลำเอียง' in effect or 'ลำเอียง' in hashtag
    is_collab = ex_field == 'โดนใจ' or 'โดนใจ' in effect or 'โดนใจ' in hashtag

    img_url = get_official_card_image_url(print_id, rare)

    card_type = c.get('type', '').strip()
    card_color = c.get('color', '').strip() if c.get('color') else 'ไร้สี'
    raw_gem_color = c.get('gemColor').strip() if isinstance(c.get('gemColor'), str) and c.get('gemColor').strip() else None

    if card_type == 'Magic':
        # Official BotTCG raw JSON (cdn.bottcg.com/data/cards.*.json) stores Magic GEM count
        # in the raw `cost` key and omits `gem` (confirmed in bottcg.com frontend:
        # `s = e => "Life"===e.type ? -1 : "Magic"===e.type ? e.cost : e.gem`).
        # Per Rulebook v3.2 p.4, Magic cards have NO casting Cost (cost = 0), only Subtype + GEM.
        raw_magic_gem = c.get('gem') if c.get('gem') is not None else c.get('cost')
        norm_cost = 0
        norm_gem = raw_magic_gem if raw_magic_gem is not None else 0
        # Never infer Magic GEM color from card color (e.g. SD09-013..020 have color='เขียว'
        # in raw JSON but printed white/colorless GEMs). Only explicit raw `gemColor` is colored.
        norm_gem_color = raw_gem_color if raw_gem_color else ('ไร้สี' if norm_gem > 0 else None)
    else:
        norm_cost = c.get('cost', 0) if c.get('cost') is not None else 0
        norm_gem = c.get('gem', 0) if c.get('gem') is not None else 0
        # Official raw data sets `gemColor` only when printed GEMs are colored; otherwise they are
        # white/colorless (e.g. SD01-006 is a red card with 4 white GEMs). Never infer from card color.
        norm_gem_color = raw_gem_color if raw_gem_color else ('ไร้สี' if norm_gem > 0 else None)

    errata = OFFICIAL_PRINTED_GEM_ERRATA.get(print_id)
    if errata and 'gemColor' in errata:
        norm_gem_color = errata['gemColor']

    norm_card = {
        'printId': print_id,
        'name': c.get('name', '').strip(),
        'type': card_type,
        'subtype': c.get('subtype', '').strip() if c.get('subtype') else None,
        'soi': c.get('soi', 1),
        'cost': norm_cost,
        'gem': norm_gem,
        'gemColor': norm_gem_color,
        **({'gemColors': errata['gemColors']} if errata and 'gemColors' in errata else {}),
        'power': c.get('power', 0) if c.get('power') is not None else 0,
        'symbol': c.get('symbol', '').strip() if c.get('symbol') else None,
        'color': card_color,
        'rarity': rare,
        'dropRate': c.get('dropRate', ''),
        'mainEffect': effect,
        'favorText': c.get('favorText', ''),
        'creator': c.get('creator', ''),
        'isOnlyOne': is_only_one,
        'isBias': is_bias,
        'isCollab': is_collab,
        'imageUrl': img_url
    }
    normalized.append(norm_card)

with open('cards_clean.json', 'w', encoding='utf-8') as f:
    json.dump(normalized, f, ensure_ascii=False, indent=2)

with open('src/engine/sampleCards.json', 'w', encoding='utf-8') as f:
    json.dump(normalized[:80], f, ensure_ascii=False, indent=2)

# Keep starterDeck.json synchronized with the authoritative normalized catalog.
catalog_by_key = {(card['printId'], card['rarity']): card for card in normalized}
catalog_by_id = {}
for card in normalized:
    catalog_by_id.setdefault(card['printId'], card)

with open('src/engine/starterDeck.json', 'r', encoding='utf-8') as f:
    starter_deck = json.load(f)

for zone_key in ('mainDeck', 'lifeDeck'):
    if zone_key in starter_deck and isinstance(starter_deck[zone_key], list):
        starter_deck[zone_key] = [
            catalog_by_key.get((entry.get('printId'), entry.get('rarity')))
            or catalog_by_id.get(entry.get('printId'))
            or entry
            for entry in starter_deck[zone_key]
        ]

with open('src/engine/starterDeck.json', 'w', encoding='utf-8') as f:
    json.dump(starter_deck, f, ensure_ascii=False, indent=2)

print(f'Successfully normalized {len(normalized)} cards (including Magic GEM & gemColor) and synced sampleCards.json & starterDeck.json.')
