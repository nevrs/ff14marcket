import type { HistoryEntry, Quality, Recipe, UniversalisItem } from '../types'
// `.ts` 拡張子は消さないこと（Node から素の ESM として読む検査と tools/steady-premium.mjs のため。
// 理由は craftPick.ts の先頭と同じ）
import { buyerStats, SALE_TAX } from './craftPick.ts'
import { calculateCraftCost } from './calculations.ts'

// 「安定して売れ、利益が大きい」製作品の判定（製作おすすめタブの「安定・高利益」と tools/steady-premium.mjs）。
// 日次の売れ行き順（`craftPick.ts`）が見ない次の3点を、**ホームワールドの直近30日の約定履歴**で測る:
//   - 売れた日数（数日に固まった一時的な流行を外す。実測 2026-12-12: ハイランドブーツは
//     「週14個・買い手12人」に見えたが、30日のうち5日・直近の3日間に固まっていた）
//   - 買い手の広がり（1人の大量買いに支えられた売れ行きを外す）
//   - 価格の揃い方と直近の崩れ
// 売値は約定の中央値（個数で重み付け）。平均は約定1件で桁が変わるので使わない。

export const DAY = 86400

// 判定の既定値。測り直すときはここだけ直す
export const RULES = {
  minBuyers: 8,
  maxTopShare: 0.4,
  minActiveDays: 8, // 30日のうち、約定のあった日数（UTC の日付）
  minUnits: 6, // 30日の販売個数
  minSpread: 0.8, // 約定価格の下位10% ÷ 中央値
  minDrift: 0.85, // 直近7日の中央値 ÷ 30日の中央値（直近の約定が3件以上のときだけ見る）
  minProfit: 2000, // 1個あたり（手数料を引いた後）
}
export type Rules = typeof RULES

// 1段目の足切り（ホームの板の aggregated で）。**ここで履歴を取る品を絞る**:
// 履歴は1バッチ（10品）ごとに数秒かかるので、全製作品（約11,000件）には取れない
export const SCREEN = {
  minPrice: 2000,
  minVelocity: 0.3, // 日次個数。2日に1個未満は、30日で6個に届かない
  maxVelocity: 30, // 売れすぎる品は大量消費品で、この選定の対象外（日次利益の順位が見る）
}

export interface SteadyMetrics {
  units: number
  trades: number
  median: number
  p10: number
  spread: number
  activeDays: number
  drift: number | null // 直近の約定が3件未満なら null（見ない）
  buyers: number
  topShare: number
}

const quantile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]

/**
 * 1品質ぶんの約定（`entries`、その品質だけ）を指標に畳む。個数で重み付けした価格の分位を使う。
 * `now` は秒。窓は `days` 日。約定が無ければ null。
 */
export function analyze(
  entries: HistoryEntry[],
  { now, days = 30 }: { now: number; days?: number }
): SteadyMetrics | null {
  const within = entries.filter((e) => e.timestamp >= now - days * DAY && e.pricePerUnit > 0)
  if (!within.length) return null
  const prices = (es: HistoryEntry[]) =>
    es.flatMap((e) => Array(Math.max(e.quantity || 1, 1)).fill(e.pricePerUnit) as number[]).sort((a, b) => a - b)
  const all = prices(within)
  const recent = within.filter((e) => e.timestamp >= now - 7 * DAY)
  const median = quantile(all, 0.5)
  const p10 = quantile(all, 0.1)
  const buyer = buyerStats(within)
  return {
    units: all.length,
    trades: within.length,
    median,
    p10,
    spread: p10 / median,
    activeDays: new Set(within.map((e) => Math.floor(e.timestamp / DAY))).size,
    drift: recent.length >= 3 ? quantile(prices(recent), 0.5) / median : null,
    buyers: buyer?.buyers ?? 0,
    topShare: buyer?.topShare ?? 1,
  }
}

export type RejectReason = 'profit' | 'units' | 'buyers' | 'topShare' | 'days' | 'spread' | 'drift'

/** 落とす理由（最初に当たったもの）。通れば null */
export function rejectReason(m: SteadyMetrics, profit: number, rules: Rules = RULES): RejectReason | null {
  if (profit < rules.minProfit) return 'profit'
  if (m.units < rules.minUnits) return 'units'
  if (m.buyers < rules.minBuyers) return 'buyers'
  if (m.topShare > rules.maxTopShare) return 'topShare'
  if (m.activeDays < rules.minActiveDays) return 'days'
  if (m.spread < rules.minSpread) return 'spread'
  if (m.drift !== null && m.drift < rules.minDrift) return 'drift'
  return null
}

/** NQ 素材 / HQ 素材での原価（1個あたり）。どちらで見るかは `evaluateRow` が匠の早業の入力で後から決める */
export function costsOf(
  recipe: Pick<Recipe, 'yields' | 'ingredients'>,
  mats: Map<number, UniversalisItem>
): { costNQ: number; costHQ: number } {
  const c = calculateCraftCost(recipe.ingredients, mats, recipe.yields ?? 1)
  return { costNQ: c.totalNQCost, costHQ: c.totalHQCost }
}

/** 判定に要る1行ぶん。画面の取得結果と共有データ（`SteadySnapshot`）の行はこの形 */
export interface SteadyRow {
  id: number
  quality: Quality
  job: number
  lvl: number
  costNQ: number // NQ 素材での原価（1個あたり）
  costHQ: number // HQ 素材での原価
  other: boolean // 同じ完成品に別のレシピがある（使ったのは先頭の1件）
  m: SteadyMetrics
}

/**
 * 1行の原価・利益・落とす理由。**匠の早業が効くレシピ（レシピLvが自分のレベルより10以上低い）のHQは、
 * NQ 素材で品質が最大になる**ので NQ 素材で見る。`eyeLv` は「匠の早業が使える最大のレシピLv」
 * （Lv100 のクラフターなら 90）。それより上のレシピの HQ は HQ 素材で見る。
 */
export function evaluateRow(
  r: Pick<SteadyRow, 'quality' | 'lvl' | 'costNQ' | 'costHQ' | 'm'>,
  rules: Rules,
  eyeLv: number
): { cost: number; profit: number; why: RejectReason | null } {
  const cost = r.quality === 'HQ' && r.lvl > eyeLv ? r.costHQ : r.costNQ
  const profit = r.m.median * (1 - SALE_TAX) - cost
  return { cost, profit, why: rejectReason(r.m, profit, rules) }
}

// ── 共有データ（GitHub Actions が毎日1回つくる。どの端末も同じものを読む）────────────────
// 約11,000品の約定履歴を端末ごとに取り直すと、Universalis に数分ぶんの負荷が端末の数だけ掛かる。
// 1段目の足切りから約定履歴の指標までを1か所で済ませ、**判定の前**（`RULES` を掛ける前）の行を配る。
// 閾値と匠の早業の入力は端末側で効かせるので、画面の操作感は自分で取得したときと同じ。

export const SNAPSHOT_VERSION = 1
/** これより古い共有データには警告を出す（毎日更新なので、3日を超えたら止まっている） */
export const SNAPSHOT_STALE_SEC = 3 * DAY

export interface SteadySnapshot {
  v: typeof SNAPSHOT_VERSION
  world: string // 売値（約定）を見たホームワールド
  dc: string // 素材の価格を見たデータセンター
  at: number // 取得した時刻（秒）
  recipes: number // ホームの板を調べた製作品
  screened: number // 1段目を通った品
  noCost: number // 素材の価格が取れない品
  noHistory: number // 履歴が取れなかった品
  failed: number // 取り直しても価格が取れなかった品（ホームの板 + 素材）
  rows: SteadyRow[]
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
const isCount = (x: unknown): x is number => isNum(x) && x >= 0

/**
 * 共有データの検証。**形が違えば捨てる**（部分的に読まない）。壊れた値を画面に出すと
 * 「利益が NaN」のような形で現れ、取得の失敗より気づきにくい。
 */
export function parseSnapshot(raw: unknown): SteadySnapshot {
  const bad = (why: string): never => {
    throw new Error(`共有データの形が想定と違います（${why}）`)
  }
  if (!raw || typeof raw !== 'object') return bad('JSON のオブジェクトではない')
  const o = raw as Record<string, unknown>
  if (o.v !== SNAPSHOT_VERSION) return bad(`版 ${String(o.v)}（このアプリは ${SNAPSHOT_VERSION}）`)
  if (typeof o.world !== 'string' || !o.world) return bad('world')
  if (typeof o.dc !== 'string' || !o.dc) return bad('dc')
  if (!isCount(o.at) || o.at <= 0) return bad('at')
  for (const k of ['recipes', 'screened', 'noCost', 'noHistory', 'failed'] as const) {
    if (!isCount(o[k])) return bad(k)
  }
  if (!Array.isArray(o.rows)) return bad('rows')

  const seen = new Set<string>()
  const rows: SteadyRow[] = o.rows.map((x, i): SteadyRow => {
    const r = (x ?? {}) as Record<string, unknown>
    const m = (r.m ?? {}) as Record<string, unknown>
    const at = `rows[${i}]`
    if (!isNum(r.id) || !Number.isInteger(r.id) || r.id <= 0) return bad(`${at}.id`)
    if (r.quality !== 'NQ' && r.quality !== 'HQ') return bad(`${at}.quality`)
    if (!isCount(r.job) || !isCount(r.lvl)) return bad(`${at}.job/lvl`)
    if (!isCount(r.costNQ) || !isCount(r.costHQ)) return bad(`${at}.cost`)
    if (typeof r.other !== 'boolean') return bad(`${at}.other`)
    // 同じ品・同じ品質の行が2つあると、画面の行の key が重なる
    if (seen.has(`${r.id}-${r.quality}`)) return bad(`${at} が重複（${r.id} ${r.quality}）`)
    seen.add(`${r.id}-${r.quality}`)
    for (const k of ['units', 'trades', 'p10', 'spread', 'activeDays', 'buyers'] as const) {
      if (!isCount(m[k])) return bad(`${at}.m.${k}`)
    }
    if (!isNum(m.median) || m.median <= 0) return bad(`${at}.m.median`)
    if (!isNum(m.topShare) || m.topShare < 0 || m.topShare > 1) return bad(`${at}.m.topShare`)
    if (m.drift !== null && !isNum(m.drift)) return bad(`${at}.m.drift`)
    return {
      id: r.id, quality: r.quality, job: r.job, lvl: r.lvl, costNQ: r.costNQ, costHQ: r.costHQ, other: r.other,
      m: {
        units: m.units as number, trades: m.trades as number, median: m.median, p10: m.p10 as number,
        spread: m.spread as number, activeDays: m.activeDays as number, drift: m.drift as number | null,
        buyers: m.buyers as number, topShare: m.topShare,
      },
    }
  })
  return {
    v: SNAPSHOT_VERSION, world: o.world, dc: o.dc, at: o.at,
    recipes: o.recipes as number, screened: o.screened as number, noCost: o.noCost as number,
    noHistory: o.noHistory as number, failed: o.failed as number, rows,
  }
}

/**
 * 1段目の足切り。**売れ行きがホームワールド自身のものだけ数える**（`avgLevel*` が 'world'）。
 * aggregated は板に売れ行きが無いと DC や地域の値を黙って返す（実測 2026-12-12: 候補152品のうち
 * ホームの値だったのは7品）。それを通すと、ホームでは売れない品が上位に来る。
 */
export function screenQuality(item: UniversalisItem, quality: Quality): boolean {
  const level = quality === 'NQ' ? item.avgLevelNQ : item.avgLevelHQ
  const avg = quality === 'NQ' ? item.averagePriceNQ : item.averagePriceHQ
  const velocity = quality === 'NQ' ? item.nqSaleVelocity : item.hqSaleVelocity
  return (
    level === 'world' &&
    (avg ?? 0) >= SCREEN.minPrice &&
    (velocity ?? 0) >= SCREEN.minVelocity &&
    (velocity ?? 0) <= SCREEN.maxVelocity
  )
}
