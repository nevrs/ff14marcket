import type { HistoryEntry, Quality, Recipe, UniversalisItem } from '../types'
// `.ts` 拡張子は消さないこと（Node から素の ESM として読む検査 `craftPick.test.mjs` のため。
// Node は拡張子なしの相対 import を解決しない。tsc / Vite は `allowImportingTsExtensions` で受ける）
import { calculateCraftCost, volumeZonePrice, OUTLIER_LOW, OUTLIER_HIGH } from './calculations.ts'

// 「取引高が高く、製作益の高いアイテム」を探す（製作おすすめタブ）の計算部分。
// 候補は取引高ランキング（marketshare）から来るが、**価格と利益はここでアプリの基準で出し直す**。
//   素材  = 取得範囲（DC 等）の実勢（aggregated の平均約定）。`calculateCraftCost` をそのまま使う
//   売値  = ホームワールドの板の実勢。売れるのはホームワールドだけなので DC の値は使わない
//   行    = 品質別。NQ は NQ 素材、HQ は HQ 素材の原価で見る（リスト検索と同じ規則）
// 並びは日次利益（1日に売れる個数 × 1個あたり利益）1本。「取引高」と「益」を別モードにしない

export interface BuyerStats {
  buyers: number // 買い手の人数
  topShare: number // 最も多く買った1人が占める割合（個数ベース、0〜1）
}

/**
 * 買い手がどれだけ散らばっているか。**1人の大量買いに支えられた売れ行きは、その人が抜けると
 * 消え、価格も振れる**（実測 2026-12-11 / Ramuh: シャーク級艦体は7日で166個だが1人が98個）。
 * `entries` はその品質の約定だけを渡すこと。買い手名の無い約定は数えない。1件も無ければ null。
 */
export function buyerStats(entries: HistoryEntry[]): BuyerStats | null {
  const units = new Map<string, number>()
  let total = 0
  for (const e of entries) {
    if (!e.buyerName) continue
    const q = Math.max(e.quantity || 1, 1)
    units.set(e.buyerName, (units.get(e.buyerName) ?? 0) + q)
    total += q
  }
  if (!total) return null
  return { buyers: units.size, topShare: Math.max(...units.values()) / total }
}

export const SALE_TAX = 0.05 // 販売手数料（街によって変わる。高いほうの値で見積もる）

/** 自分に入る1日の儲けの目安。`share` は市場の販売数のうち自分が取る割合（%） */
export function ownDaily(row: { sell: number; cost: number; velocity: number }, share: number): number {
  return (row.sell * (1 - SALE_TAX) - row.cost) * row.velocity * (share / 100)
}

export interface PickFilter {
  minVelocity: number // 日次販売個数の下限
  minMargin: number // 利益率（利益 ÷ 売値、%）の下限
  minBuyers: number // 買い手の人数の下限。0 なら見ない
  maxTopShare: number // 最大の買い手が占める割合（%）の上限。100 なら見ない
}

/**
 * 絞り込みの判定。買い手の条件を指定しているのに買い手が分からない行は 'unknown'
 * （条件を満たすとも満たさないとも言えないので、数えて別に出す）。
 */
export function matchFilter(
  row: { velocity: number; profit: number; sell: number; buyer: BuyerStats | null },
  f: PickFilter
): 'ok' | 'out' | 'unknown' {
  if (row.velocity < f.minVelocity) return 'out'
  if (!(row.sell > 0) || (row.profit / row.sell) * 100 < f.minMargin) return 'out'
  if (f.minBuyers <= 0 && f.maxTopShare >= 100) return 'ok'
  if (!row.buyer) return 'unknown'
  if (row.buyer.buyers < f.minBuyers) return 'out'
  return row.buyer.topShare * 100 > f.maxTopShare ? 'out' : 'ok'
}

/**
 * 平均が外れ値に引かれていないかの検査。**aggregated の平均は約定1件で桁が変わる。**
 *
 * 実測（2026-12-06 / Ramuh）: Courtly Lover's Hairpin of Fending は 2026-12-04 に 290,000,000G の
 * 約定が1件あり、ワールド平均が 48,415,832G になった（DC 平均 3,752,298 / リージョン 2,050,963）。
 * 最安も直近約定も 98,997G で、実際の相場はこちら。そのまま利益を出すと日次利益が 8,400万G で
 * 2位の22倍になり、順位が丸ごと歪む。
 * （「aggregated の平均は履歴の中央値とほぼ一致する」は6件の実測で、外れ値が入ると崩れる）
 *
 * チャートと同じ境目（`OUTLIER_LOW` / `OUTLIER_HIGH`）で、**最安・直近約定のどちらも平均と合わない**
 * ときだけ疑う。片方だけ合わないのは疑わない: 最安が捨て値のとき（ルテニウム 12G / 平均 972G）は
 * 直近約定が平均に合うので、平均のほうが正しい。
 * **限界**: 直近約定そのものが外れ値だと、平均と合ってしまい検出できない。
 */
export function avgIsSuspect(avg: number, ...evidence: number[]): boolean {
  const have = evidence.filter((e) => e > 0)
  if (!(avg > 0) || !have.length) return false
  return have.every((e) => e < avg * OUTLIER_LOW || e > avg * OUTLIER_HIGH)
}

export interface RobustAverage {
  /** 売値に使う実勢。疑わしいときは履歴から出し直した値、出し直せなければ 0（＝実勢は無いものとして扱う） */
  price: number
  suspect: boolean
  /** 元の平均。疑わしいときに「本来こう出ていた」を見せるため */
  original: number
}

/**
 * 売値の実勢を、外れ値に引かれていれば約定履歴から出し直した値に替える（クラフト収益タブ用）。
 *
 * 製作おすすめは疑わしい品を順位から外すが、1品を見ているこちらは外すと何も見えなくなる。
 * 約定履歴は手元にあるので、外れ値を落として個数で重み付けした中央値（`volumeZonePrice`、
 * CurrentlyShown の平均の出し直しと同じ関数）で置き換える。3件未満で出せなければ 0 を返し、
 * 呼び出し側は「実勢が無い」として最安出品に落とす（平均が元々無いときと同じ経路）。
 * `trades` は**その品質・その板**の約定だけを渡すこと。
 */
export function robustAverage(
  avg: number,
  min: number,
  last: number,
  trades: HistoryEntry[]
): RobustAverage {
  if (!avgIsSuspect(avg, min, last)) return { price: avg, suspect: false, original: avg }
  return { price: volumeZonePrice(trades), suspect: true, original: avg }
}

export type CraftPickStatus =
  | 'no-home' //  ホームワールドの板に、どちらの品質も平均約定が無い（DC の値に落ちた、または何も無い）
  | 'no-trade' // ホームの板にはあるが、売れている品質が無い（売れ行き0）
  | 'suspect' //  売れている品質の平均が外れ値に引かれている疑い（`avgIsSuspect`）
  | 'no-cost' //  素材の価格が1つでも取れない
  | 'ok'

export interface CraftPickRow {
  quality: Quality
  sell: number // 1個あたりの売値（ホームワールドの実勢）
  cost: number // 1個あたりの原価（その品質の素材で）
  profit: number // 1個あたりの利益
  perCraft: number // 1回の製作あたりの利益（yields 個ぶん）
  velocity: number // その品質の日次販売個数（ホームワールド）
  daily: number // 日次利益 = profit × velocity
}

export interface CraftPickEval {
  status: CraftPickStatus
  rows: CraftPickRow[] // status が 'ok' のときだけ入る。品質ごと（売れていない品質は出さない）
}

/**
 * 1つの完成品をアプリの基準で評価する。
 *
 * **品質ごとに判定する。** 製作装備は HQ しか売れないことが多く（実測: IL770帯で取引の100%が HQ）、
 * NQ の板が空なのは普通。NQ の階層だけ見て「ホーム板なし」にすると、HQ が売れている品まで落とす
 * （実測 2026-12-06 / Ramuh: 同じ候補で、合成の `avgLevel` で判定した最初の版は18件を
 * 「ホーム板なし」にしたが、品質別に直すと6件に減った）。
 * 売れていない品質の行は出さない（`nqTraded` / `hqTraded` と同じ考え方）。
 *
 * **素材の価格が1つでも取れなければ原価を出さない。** `calculateCraftCost` は欠損を 0 として合算するので、
 * そのまま並べると欠損行が「最安」として先頭に来る（通貨レートタブと同じ罠）。
 */
export function evaluateCraft(
  recipe: Recipe,
  home: UniversalisItem | null | undefined,
  mats: Map<number, UniversalisItem>
): CraftPickEval {
  if (!home) return { status: 'no-home', rows: [] }

  const quals = [
    {
      // **最安は品質ごとに NQ は NQ だけ見る。** `minPrice` は `NQ || HQ` の合成で、NQ の出品が無いと
      // HQ の最安が入る。それを NQ の平均の照合に使うと、HQ が高い品で NQ を誤って外れ値扱いにする
      quality: 'NQ' as Quality, level: home.avgLevelNQ, sell: home.averagePriceNQ || 0,
      min: home.minPriceNQ || 0, last: home.lastSaleNQ?.price ?? 0, velocity: home.nqSaleVelocity ?? 0,
    },
    {
      quality: 'HQ' as Quality, level: home.avgLevelHQ, sell: home.averagePriceHQ || 0,
      min: home.minPriceHQ || 0, last: home.lastSaleHQ?.price ?? 0, velocity: home.hqSaleVelocity ?? 0,
    },
  ]
  // 'world' 以外は、ホームのデータが無くて DC / リージョンの値が黙って返ったもの（売れる値ではない）
  const onHome = quals.filter((q) => q.level === 'world')
  if (!onHome.length) return { status: 'no-home', rows: [] }
  const selling = onHome.filter((q) => q.velocity > 0 && q.sell > 0)
  if (!selling.length) return { status: 'no-trade', rows: [] }
  const clean = selling.filter((q) => !avgIsSuspect(q.sell, q.min, q.last))
  if (!clean.length) return { status: 'suspect', rows: [] }

  const missing = recipe.ingredients.some((i) => {
    const m = mats.get(i.id)
    return !(m && (m.averagePriceNQ || m.averagePrice || m.minPriceNQ || m.minPrice))
  })
  if (missing) return { status: 'no-cost', rows: [] }

  const yields = recipe.yields ?? 1
  const cost = calculateCraftCost(recipe.ingredients, mats, yields)
  const rows = clean.map((q): CraftPickRow => {
    const c = q.quality === 'NQ' ? cost.totalNQCost : cost.totalHQCost
    const profit = q.sell - c
    return {
      quality: q.quality, sell: q.sell, cost: c, profit,
      perCraft: profit * yields, velocity: q.velocity, daily: profit * q.velocity,
    }
  })
  return { status: 'ok', rows }
}
