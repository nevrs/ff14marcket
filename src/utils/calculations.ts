import type { HistoryEntry, DailyStat, UniversalisItem } from '../types'

// 日別集計の切れ目は見る人の真夜中。toISOString() は UTC なので、日本から見ると
// 1日が午前9時から翌9時までになり、チャートの「今日」が半端な区間を指す
function toDateString(ts: number): string {
  const d = new Date(ts * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// 基準値から著しく離れた取引（1G の贈与、ご祝儀価格、極端な投げ売り）の境目。
// チャートの外れ値除外と、表の「直近売買」の外れ値表示で同じ値を使う。
// 片方だけ変えると「チャートには出ないのに表には出る」というずれ方をする
export const OUTLIER_LOW = 0.05
export const OUTLIER_HIGH = 10

/** 中央値から著しく乖離した取引（1G ギフト等）を除外する。中央値の5%未満または10倍超を除外。3件未満はスキップ。 */
export function filterOutlierEntries(entries: HistoryEntry[]): HistoryEntry[] {
  if (entries.length < 3) return entries
  const sorted = entries.map((e) => e.pricePerUnit).sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const med = sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid]
  return entries.filter(
    (e) => e.pricePerUnit >= med * OUTLIER_LOW && e.pricePerUnit <= med * OUTLIER_HIGH
  )
}

/**
 * 実際に取引が集まっている価格帯（ボリュームゾーン）。外れ値を落としてから、
 * **個数で重み付けした中央値**を返す。3件未満は判定できないので 0（＝使わない）。
 *
 * CurrentlyShown の `averagePrice` は生の約定を無加工で平均するので、1件の異常な取引で
 * 桁が変わる（実測: ミネラルウォーターで 15,295G。同じ履歴のボリュームゾーンは 91G）。
 * 履歴そのものが手元にあるのだから、こちらで出し直したほうが実態に近い。
 * 個数で重み付けするのは、999個の約定と1個の約定を同じ重みにしないため
 * （シャード類では1回の取引量が3桁違う）。
 */
export function volumeZonePrice(entries: HistoryEntry[]): number {
  const valid = entries.filter((e) => e.pricePerUnit > 0)
  // 標本数の判定は**外れ値を落とす前**に行う。落とした後で数えると、3件中1件が
  // 外れ値だったときに残り2件の正常な約定まで捨てることになる
  if (valid.length < 3) return 0
  const clean = filterOutlierEntries(valid)
  if (!clean.length) return 0
  const sorted = [...clean].sort((a, b) => a.pricePerUnit - b.pricePerUnit)
  const total = sorted.reduce((s, e) => s + Math.max(e.quantity || 1, 1), 0)
  let acc = 0
  for (const e of sorted) {
    acc += Math.max(e.quantity || 1, 1)
    if (acc >= total / 2) return e.pricePerUnit
  }
  return sorted[sorted.length - 1].pricePerUnit
}

/**
 * GAS: calculateDailyStatistics
 * 履歴エントリを日別に集計し、安値・高値・取引量を返す（直近7日分）
 */
/**
 * @param entries  履歴エントリ
 * @param days     集計日数（デフォルト7）
 * @param filterHQ undefined=全件 / true=HQのみ / false=NQのみ
 */
export function calculateDailyStatistics(
  entries: HistoryEntry[],
  days = 7,
  filterHQ?: boolean
): DailyStat[] {
  const cutoff = Date.now() / 1000 - days * 86400

  const periodEntries = entries.filter((e) => {
    if (e.timestamp < cutoff) return false
    if (filterHQ !== undefined && e.hq !== filterHQ) return false
    return true
  })
  const clean = filterOutlierEntries(periodEntries)

  const byDate = new Map<string, { prices: number[]; volume: number }>()
  for (const e of clean) {
    const date = toDateString(e.timestamp)
    if (!byDate.has(date)) byDate.set(date, { prices: [], volume: 0 })
    const day = byDate.get(date)!
    day.prices.push(e.pricePerUnit)
    day.volume += e.quantity
  }

  const stats: DailyStat[] = []
  for (const [date, { prices, volume }] of byDate) {
    const avg = Math.round(prices.reduce((s, p) => s + p, 0) / prices.length)
    stats.push({
      date,
      low: Math.min(...prices),
      high: Math.max(...prices),
      avg,
      volume,
    })
  }

  stats.sort((a, b) => a.date.localeCompare(b.date))
  return stats
}

/**
 * GAS: gotoStackSizeHistogram
 * 直近24時間の取引量を合計し、1日あたり取引個数を返す
 */
export function calculateDailyVolume(entries: HistoryEntry[]): number {
  const oneDayAgo = Date.now() / 1000 - 86400
  let total = 0
  for (const e of entries) {
    if (e.timestamp >= oneDayAgo) {
      total += e.quantity
    }
  }
  return total
}

/**
 * 売値に使う最安出品。**平均から極端に下に離れた最安は実在しないことが多い。**
 * ゲーム内実測（2026-08-17）: ルテニウムインゴットの最安出品 12G（平均972G）は
 * マーケットに無く、実際の最安は 1,000G だった。誰かが売った瞬間の値が残っているだけで、
 * それを売値として利益を出すと「作るほど赤字」に見える。
 * チャートと同じ境目（`OUTLIER_LOW`）を外れたら実勢に落とし、落としたことを呼び出し側に返す。
 */
export function listingOrMarket(min: number, avg: number): { price: number; dumped: boolean } {
  if (min > 0 && avg > 0 && min < avg * OUTLIER_LOW) return { price: avg, dumped: true }
  return { price: min || avg || 0, dumped: false }
}

export interface CraftIngredientRow {
  id: number
  amount: number
  nqUnitPrice: number // 実勢（平均約定）。見積もりの基準はこちら
  hqUnitPrice: number
  nqSubtotal: number
  hqSubtotal: number
  nqMinPrice: number // 現在の最安出品。参考として併記するだけで、合計には使わない
  hqMinPrice: number
}

export interface CraftCostResult {
  breakdown: CraftIngredientRow[]
  /** yields で割った1個あたり NQ素材合計コスト */
  totalNQCost: number
  /** yields で割った1個あたり HQ素材合計コスト */
  totalHQCost: number
}

/**
 * GAS: gotoCreateCost (素材コスト計算) — NQ/HQ 両方を同時に算出
 * yields で割って 1個あたりのコストを返す
 */
export function calculateCraftCost(
  ingredients: { id: number; amount: number }[],
  priceMap: Map<number, UniversalisItem>,
  yields: number
): CraftCostResult {
  let rawNQ = 0
  let rawHQ = 0
  const breakdown: CraftIngredientRow[] = []

  for (const ing of ingredients) {
    const item = priceMap.get(ing.id)
    const nqMinPrice = item ? (item.minPriceNQ || item.minPrice || 0) : 0
    const hqMinPrice = item ? (item.minPriceHQ || 0) : 0
    // **買値は最安出品ではなく実勢（平均約定）で見積もる。** 最安は1件ぶんの値で、
    // 必要数を買えるとは限らず、しかもスナップショットなので既に無いことが多い。
    // 売値側（完成品）が最安を使うのと逆なのは意図的——売るには最安を下回る必要があるが、
    // 買うときは実勢を払う。ゲーム内実測（2026-08-17 / Meteor）でも:
    //   ルテニウムインゴット: 最安出品12G は**実在せず**、実際の最安は1,000G（平均約定972G）
    //   コバルトタングステンインゴット: 最安出品700G に対し実際は950G（平均約定1,020G）
    // 素材310件で 最安÷平均 の中央値は 0.49、51%が半額未満だった
    const nqUnitPrice = item ? (item.averagePriceNQ || item.averagePrice || nqMinPrice) : 0
    const hqUnitPrice = item
      ? (item.averagePriceHQ || hqMinPrice || item.averagePriceNQ || item.averagePrice || nqMinPrice)
      : 0
    const nqSubtotal = nqUnitPrice * ing.amount
    const hqSubtotal = hqUnitPrice * ing.amount
    rawNQ += nqSubtotal
    rawHQ += hqSubtotal
    breakdown.push({
      id: ing.id, amount: ing.amount,
      nqUnitPrice, hqUnitPrice, nqSubtotal, hqSubtotal, nqMinPrice, hqMinPrice,
    })
  }

  const div = yields > 1 ? yields : 1
  return {
    breakdown,
    totalNQCost: rawNQ / div,
    totalHQCost: rawHQ / div,
  }
}

/**
 * 数値を日本語カンマ区切りにフォーマット。
 * `unit: false` は単位を付けない —— 列に何度も「G」を並べるより、ヘッダに一度書くほうが
 * 表の横幅が縮む（価格の列が5本あるので効く）
 */
export function formatGil(value: number, unit = true): string {
  if (!value || isNaN(value)) return '—'
  return Math.round(value).toLocaleString('ja-JP') + (unit ? ' G' : '')
}
