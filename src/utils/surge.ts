import type { HistoryEntry } from '../types'
// `.ts` 拡張子は消さないこと（Node から素の ESM として読む検査のため。理由は craftPick.ts の先頭と同じ）
import { buyerStats } from './craftPick.ts'
import { volumeZonePrice } from './calculations.ts'
import { DAY } from './steadyPick.ts'
import { HISTORY_ENTRY_CAP } from './history.ts'

// 「急に売れ出した品」を見つける（製作おすすめの3つ目のモード「急上昇」と、その検査）。
//
// **「安定・高利益」（`steadyPick.ts`）の逆側の道具。** あちらは数日に固まった流行を外す。こちらはそれを
// 拾う——メジャーアップデート直後に新アイテムが出て価格が一気に動くときや、任意の時点で「いま何が動いたか」を
// 見たいときのため。**拾うのは短期の動きで、継続需要の保証ではない**（ハイランドブーツは30日のうち
// 3日間に固まっていた。DESIGN.md）。並べるだけで、おすすめとは呼ばない。
//
// 2段で絞る（全アイテムの約定履歴は重く、そもそも急上昇の候補は全体のごく一部）:
//   1段目 `surgeCandidates` — Saddlebag の marketshare を「直近24時間」と「直近7日」で2回引き、
//         直近24時間の販売が7日の販売に占める割合で候補を選ぶ。**marketshare は何を見るかを選ぶだけ**
//         で、表に出す数字はここで使わない（アプリの方針: 数字は Universalis から取り直す）
//   2段目 `analyzeSurge` — 候補の約定履歴（ホームワールド30日）から、直近と普段を並べて測る
// ホームワールドの約定だけを見る（売れるのはホームだけ。他のタブと同じ）

export const SURGE = {
  recentDays: 2, // 「直近」の窓。これより前を「普段」とする
  minRatio: 3, // 直近の1日あたり取引回数 ÷ 普段の1日あたり取引回数
  minTrades: 3, // 直近の取引回数
  minBuyers: 3, // 直近の買い手の人数
  maxTopShare: 0.5, // 直近の販売個数のうち、一番多く買った1人の割合
  // 普段がほぼ0の品（新品・休眠）の倍率が発散しないための下駄（回/日）
  floorPerDay: 0.1,
}
export type SurgeRules = typeof SURGE

// 履歴 API の `entriesToReturn`（`history.ts`）。これに達した品は30日ぶんが入りきっていない（古い側が欠ける）
export const HISTORY_CAP = HISTORY_ENTRY_CAP
const MIN_BASE_DAYS = 3 // 普段の窓がこれより短い品は、普段を測れていないので判定しない

export interface SurgeMetrics {
  recentTrades: number
  recentTradesPerDay: number
  baseTradesPerDay: number
  recentUnits: number
  recentPerDay: number // 個数/日（表示と「勢い」の大きさに使う。倍率には使わない）
  basePerDay: number
  /**
   * 直近の1日あたり取引回数 ÷ 普段（下駄あり）。**個数ではなく回数で数える**: 少数の買い手が数百個ずつ買う
   * 消耗品は個数だけが跳ねるので、個数で見ると「人気」ではなく「大口」を拾う（market-rhythm.mjs と同じ理由）
   */
  ratio: number
  /** 普段の窓に約定が1件も無い（新品か、長く休んでいた品。約定からは区別できない） */
  noBase: boolean
  recentPrice: number // 直近の価格帯（個数で重み付けした中央値）。3件未満は 0
  priceMove: number | null // 直近 ÷ 普段（普段が3件未満なら null）
  buyers: number
  topShare: number
}

/**
 * 約定（`entries`）を、直近と普段に分けて測る。`now` は秒。`quality` を渡すと、その品質の約定だけを測る。
 * **`entries` は品質で絞らずに渡すこと**: 履歴の件数の上限は NQ と HQ をまとめて掛かるので、絞った後の件数では
 * 「上限で切れた品」を見分けられない（NQ 3,000件 + HQ 2,000件の品は、どちらも上限未満に見えて、13日ぶんしか
 * 入っていないのに28日で割ってしまう）。
 * 直近の約定が無い、または普段の窓が短すぎる（履歴が上限で切れた品）なら null。
 */
export function analyzeSurge(
  allEntries: HistoryEntry[],
  { now, quality, recentDays = SURGE.recentDays, windowDays = 30, floorPerDay = SURGE.floorPerDay }:
    { now: number; quality?: 'NQ' | 'HQ'; recentDays?: number; windowDays?: number; floorPerDay?: number }
): SurgeMetrics | null {
  const entries = quality ? allEntries.filter((e) => e.hq === (quality === 'HQ')) : allEntries
  const valid = entries.filter((e) => e.pricePerUnit > 0 && e.timestamp >= now - windowDays * DAY)
  const recentFrom = now - recentDays * DAY
  const recent = valid.filter((e) => e.timestamp >= recentFrom)
  if (!recent.length) return null

  // 件数が上限に達した品は、古い側が欠けている。欠けた窓で「普段」を数えると少なく見えて倍率が膨らむので、
  // 実際に入っている範囲だけを普段の窓にする
  let baseFrom = now - windowDays * DAY
  if (allEntries.length >= HISTORY_CAP) baseFrom = Math.max(baseFrom, Math.min(...allEntries.map((e) => e.timestamp)))
  const baseDays = (recentFrom - baseFrom) / DAY
  if (baseDays < MIN_BASE_DAYS) return null
  const base = valid.filter((e) => e.timestamp >= baseFrom && e.timestamp < recentFrom)

  const units = (es: HistoryEntry[]) => es.reduce((s, e) => s + Math.max(e.quantity || 1, 1), 0)
  const recentUnits = units(recent)
  const baseTradesPerDay = base.length / baseDays
  const recentTradesPerDay = recent.length / recentDays
  const recentPrice = volumeZonePrice(recent)
  const basePrice = volumeZonePrice(base)
  const buyer = buyerStats(recent)
  return {
    recentTrades: recent.length,
    recentTradesPerDay,
    baseTradesPerDay,
    recentUnits,
    recentPerDay: recentUnits / recentDays,
    basePerDay: units(base) / baseDays,
    ratio: recentTradesPerDay / Math.max(baseTradesPerDay, floorPerDay),
    noBase: base.length === 0,
    recentPrice,
    priceMove: recentPrice > 0 && basePrice > 0 ? recentPrice / basePrice : null,
    buyers: buyer?.buyers ?? 0,
    topShare: buyer?.topShare ?? 1,
  }
}

export type SurgeReject = 'trades' | 'buyers' | 'topShare' | 'ratio'

/** 落とす理由（最初に当たったもの）。通れば null。倍率は最後に見る（件数の足りない品の倍率は当てにならない） */
export function surgeReject(m: SurgeMetrics, rules: SurgeRules = SURGE): SurgeReject | null {
  if (m.recentTrades < rules.minTrades) return 'trades'
  if (m.buyers < rules.minBuyers) return 'buyers'
  if (m.topShare > rules.maxTopShare) return 'topShare'
  if (m.ratio < rules.minRatio) return 'ratio'
  return null
}

/**
 * 勢いの大きさ（G/日）= 増えた取引回数/日 × 直近の売値（1回1個として見る）。倍率だけで並べると、1日1回が3回になった
 * だけの安い品が上に来る。**個数ではなく回数で見る**（倍率と同じ理由）: 個数にすると、少数の買い手が数百個ずつ買う
 * 消耗品が1位になる（実測 2026-12-12 / Ramuh: 6人・1日764個のパームシュガーが首位だった）。
 * 1回に複数個売れる品では実際の売上より小さく出るが、並べるための量なので割り切る。
 */
export function surgeValue(m: SurgeMetrics): number {
  return Math.max(m.recentTradesPerDay - m.baseTradesPerDay, 0) * m.recentPrice
}

// ── 1段目: marketshare で候補を選ぶ ────────────────────────────────────────

export interface ShareStat {
  id: number
  units: number // 期間中の販売個数
  trades: number // 期間中の取引回数
  value: number // 流通額（販売個数 × 価格）
  name?: string // 英語名。**アイテム名の辞書（Teamcraft）が新パッチに追いついていないとき**の代わり
}

export interface SurgeCandidate {
  id: number
  /** 直近24時間の販売 ÷ 7日の販売。1/7 なら均等。7日の一覧に載っていない品は null（基準が見えない） */
  share: number | null
  name?: string
}

export const CANDIDATE = {
  minTrades: 3, // 直近24時間の取引回数
  minShare: 0.3, // 均等（1/7 = 0.14）の約2倍。ここを下げるほど候補が増え、履歴の取得が重くなる
  limit: 60, // 履歴を取る上限。10品ごとに1リクエスト
}

/**
 * 直近24時間の一覧（`short`）と7日の一覧（`long`）から、急上昇しているかもしれない品を選ぶ。
 * 一覧はどちらも上位約200件が上限なので、**7日の一覧に載っていない品は「基準が見えない」**
 * （新品か、7日の一覧の下位かは区別できない）。落とさずに候補へ入れる（新アイテムを取りこぼさないため）。
 * 並びは 流通額 ×（割合 ?? 1）。大きく動いたものから `limit` 件。
 */
export function surgeCandidates(
  short: ShareStat[],
  long: ShareStat[],
  { minTrades, minShare, limit } = CANDIDATE
): SurgeCandidate[] {
  const longUnits = new Map<number, number>()
  for (const r of long) longUnits.set(r.id, Math.max(longUnits.get(r.id) ?? 0, r.units))
  const best = new Map<number, ShareStat>() // 同じ品が複数の並びに載っているときは大きいほう
  for (const r of short) {
    const hit = best.get(r.id)
    if (!hit || r.units > hit.units) best.set(r.id, r)
  }
  const out: (SurgeCandidate & { score: number })[] = []
  for (const r of best.values()) {
    if (r.trades < minTrades) continue
    const base = longUnits.get(r.id)
    // 直近24時間の販売は7日の販売に含まれるはずだが、取得の時刻がずれると上回ることがある。1に丸める
    const share = base ? Math.min(r.units / base, 1) : null
    if (share !== null && share < minShare) continue
    out.push({ id: r.id, share, name: r.name, score: r.value * (share ?? 1) })
  }
  return out
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ id, share, name }) => ({ id, share, name }))
}
