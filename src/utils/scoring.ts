import type { UniversalisItem, ScanResult, Quality } from '../types'

const TWO_DAYS_SEC = 60 * 60 * 24 * 2

// 「日次販売数」の単位はデータ源で違う。aggregated（リスト検索）は販売個数、
// CurrentlyShown（スキャン）は取引回数。同じ閾値を当てると個数側が素通りする。
//
// 個数側は実測で決めた。Meteor のランダム標本100件のうち販売実績のある38件で、
// 中央値 1.6 / 75%tile 8.6 / 90%tile 111.4 個・日。取引回数前提の 2 では 39% が
// 通ってしまうのでフィルタとして働かない。売り時は 75%tile、大量売りは 90%tile を採る。
// 実データが増えたらここを調整すること。
const SELL_THRESHOLD = { trades: 2, units: 10 } as const
const VOLUME_THRESHOLD = { trades: 5, units: 100 } as const

/**
 * アイテムから1品質分の値だけを取り出す。**表の1行はこれ1つに対応する。**
 * HQ と NQ は同じ ID でも別の市場で、実測では販売数が中央値31.9倍・最大423倍ずれる。
 * 合算値（regularSaleVelocity）を品質別の判断に混ぜないこと。
 */
function view(item: UniversalisItem, quality: Quality) {
  const hq = quality === 'HQ'
  const avg = (hq ? item.averagePriceHQ : item.averagePriceNQ) || 0
  const min = (hq ? item.minPriceHQ : item.minPriceNQ) || 0
  const sale = hq ? item.lastSaleHQ : item.lastSaleNQ
  return {
    avg,
    min,
    // 品質別が無ければ 0（不明）。**合算値に落としてはいけない** —— 両方の行に合計が出て、
    // 「片方の売れ行きでもう片方を測る」という直したはずの誤りが戻る。
    // 実測では両経路とも必ず品質別を返すので、ここは保険
    velocity: (hq ? item.hqSaleVelocity : item.nqSaleVelocity) ?? 0,
    lastPrice: sale?.price ?? 0,
    lastTime: sale?.timestamp ?? 0,
    // 最安が平均からどれだけ下に離れているか。負の値（最安 > 平均）は正常
    margin: avg > 0 ? (avg - min) / avg : 0,
    listingsCount: item.listingsCount ?? (item.listings?.length || -1), // -1 = 不明
    unit: item.velocityUnit ?? ('trades' as const),
  }
}

/**
 * そのアイテムで行を出すべき品質。
 *
 * **HQ は市場データがあるときだけ。所持数では出さない。**
 * HQ の価格も出品も1つも取れないアイテムは HQ が存在しないと見なす（クリスタル、シャード等）。
 * リスト側が「HQ を n 個持っている」と言っていても、値付けできない以上その行は
 * 価格・在庫総額・判定がすべて空になり、雑音にしかならない（実測: ファイアクリスタルHQ が
 * 「3 / — / — / — / 0.0% / 0.0」の行になっていた）。
 * **その個数は呼び出し側で NQ に寄せること**（黙って捨てると取得漏れに見える）。
 *
 * NQ 側は所持数でも出す。NQ が存在しないアイテムは無いので、これは
 * 「市場データが無いものを一覧から消さない」ための保険。
 */
export function qualitiesFor(item: UniversalisItem, qtyNQ = 0, _qtyHQ = 0): Quality[] {
  const out: Quality[] = []
  if ((item.averagePriceNQ || item.minPriceNQ || 0) > 0 || qtyNQ > 0) out.push('NQ')
  if ((item.averagePriceHQ || item.minPriceHQ || 0) > 0) out.push('HQ')
  return out.length ? out : ['NQ']
}

/** 4つの採点関数で共通の土台。判定とスコアだけが違う */
function base(item: UniversalisItem, name: string, quality: Quality): ScanResult {
  const v = view(item, quality)
  return {
    itemId: item.itemID,
    name,
    quality,
    averagePrice: v.avg,
    minPrice: v.min,
    marginHeadroom: v.margin,
    listingsCount: v.listingsCount,
    velocity: v.velocity,
    velocityUnit: v.unit,
    lastSaleTime: v.lastTime,
    lastSalePrice: v.lastPrice,
    lastUploadTime: item.lastUploadTime ?? 0,
    score: 0,
    isHiddenGem: false,
  }
}

export function filterAndScore(item: UniversalisItem, name: string, quality: Quality): ScanResult {
  const now = Date.now() / 1000
  const r = base(item, name, quality)

  // 出品数が不明（-1）のうちは判定を出さない。詳細取得が済んだ上位候補だけが対象
  const isHiddenGem =
    r.lastSaleTime > now - TWO_DAYS_SEC &&
    r.listingsCount >= 0 &&
    r.listingsCount <= 10 &&
    r.marginHeadroom > 0.15 &&
    r.velocity > 0

  return {
    ...r,
    isHiddenGem,
    score: isHiddenGem ? r.marginHeadroom * (1 / Math.max(r.listingsCount, 1)) : 0,
  }
}

export function filterAndScoreSell(item: UniversalisItem, name: string, quality: Quality): ScanResult {
  const now = Date.now() / 1000
  const r = base(item, name, quality)

  // 出品数が不明（-1）のうちは判定を出さない。詳細取得が済んだ上位候補だけが対象
  const isSellOpportunity =
    r.velocity >= SELL_THRESHOLD[r.velocityUnit] &&
    r.listingsCount >= 0 &&
    r.listingsCount <= 20 &&
    r.lastSaleTime > now - TWO_DAYS_SEC

  // 順位は velocity だけで決める。出品数で割ると、詳細取得が入った瞬間にそのアイテムの
  // 順位が落ちて上位から消え、「上位だけ詳細取得」が成立しない。
  // 出品数は競合の少なさを見る値なので、順位ではなく判定側で使う
  return { ...r, isHiddenGem: isSellOpportunity, score: r.velocity }
}

export function filterAndScoreVolume(item: UniversalisItem, name: string, quality: Quality): ScanResult {
  const now = Date.now() / 1000
  const r = base(item, name, quality)

  const isVolumeItem =
    r.velocity >= VOLUME_THRESHOLD[r.velocityUnit] && r.lastSaleTime > now - TWO_DAYS_SEC

  return { ...r, isHiddenGem: isVolumeItem, score: isVolumeItem ? r.velocity * r.averagePrice : 0 }
}

// 手持ちを捌く観点のスコア。既存の「大量売り」は市場側の流通額（販売個数 × 平均価格）
// しか見ておらず、1個しか持っていない物と999個持っている物が同点になる。こちらは
// 保有量を組み込む。
//
// 「大量にさばきやすい」と「単品でも高く売れる」は別々の指標に見えて、
// **日次回収ギル（保有額 ÷ 最短消化日数）ひとつで両方すくえる**:
//   高単価: 50万G × 1個 / 0.1個・日 → 10日 → 5.0万G・日
//   大量  : 50G × 999個 / 5000個・日 → 0.2日 → 5.0万G・日
// なのでランキングは1本にし、どちらの理由で上位に来たかはバッジで見せる。
const MAX_DAYS_TO_SELL = 30 // これ以上かかるものは「さばきやすい」とは言えない
const UNIT_PRICE_BADGE = 50000 // これ以上なら「高単価」
const BULK_QTY_BADGE = 20 // これ以上持っていれば「大量」

export function filterAndScoreRecommend(
  item: UniversalisItem,
  name: string,
  quality: Quality,
  qty = 0
): ScanResult {
  const r = filterAndScore(item, name, quality)
  const now = Date.now() / 1000
  const stock = qty * r.averagePrice

  // 取引「回数」では消化日数を出せない。単位が個数のとき（リスト検索）だけ成立する。
  // **この品質の売れ行きで割ること。** HQ の在庫を NQ の売れ行きで割ると、
  // 実測で中央値31.9倍・最大423倍ずれる
  const perDay = r.velocityUnit === 'units' ? r.velocity : 0
  const daysToSell = perDay > 0 && qty > 0 ? qty / perDay : Infinity

  // 1日未満で捌けるものを 0 で割らないよう下限を 1 日に置く
  const dailyGil = Number.isFinite(daysToSell) ? stock / Math.max(daysToSell, 1) : 0

  // 高値がついていても直近で売れていなければ絵に描いた餅
  const tradedRecently = r.lastSaleTime > now - TWO_DAYS_SEC * 7
  const sellable = qty > 0 && daysToSell <= MAX_DAYS_TO_SELL && tradedRecently

  const unitPrice = r.minPrice || r.averagePrice
  const kind = !sellable
    ? null
    : unitPrice >= UNIT_PRICE_BADGE
      ? 'unit'
      : qty >= BULK_QTY_BADGE
        ? 'bulk'
        : null

  return {
    ...r,
    daysToSell,
    recommendKind: kind,
    score: sellable ? dailyGil : 0,
    isHiddenGem: sellable,
  }
}
