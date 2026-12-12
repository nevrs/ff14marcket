import type { ItemsMap } from '../types'
import type { ItemEntry } from '../utils/parseItemList'
import type { ShareStat } from '../utils/surge'

// Saddlebag Exchange の marketshare（「今どれが動いているか」の全アイテム横断ランキング）。
// **Universalis 以外の外部 API を叩くのはこのファイルだけ。**
//
// 運ぶのは**何を見るか（アイテム名か ID）だけ**。価格・販売数・鮮度はアプリが Universalis から取り直す。
// 二重の出所を混ぜると、表示中の数字がどちらのものか分からなくなる。
//
// ── 同一オリジン経由なのはなぜか ─────────────────────────────────────────
// api.saddlebagexchange.com は `Access-Control-Allow-Origin` を返さない
// （実測 2026-08-16。プリフライトを起こさない simple request でも弾かれる）ので、
// ブラウザから直接は叩けない。`/api/marketshare` に投げ、
// dev は vite.config.ts の `server.proxy`、本番は vercel.json の rewrite が転送する。
// **両方を揃えて直すこと。片方だけ直すと dev か本番のどちらかでだけ落ちる。**
const ENDPOINT = '/api/marketshare'

// 検索条件。**ここが唯一の正本**（同じ条件を持っていたバッチは 2026-08-16 に削除した）
const TIME_PERIOD_HOURS = 168 // 7日
const MIN_SALES = 2 // これ未満しか売れていないものは母集団に入れない
const MIN_AVG_PRICE = 100 // 1G の贈与や端数を落とす
const SORT_BY = 'marketValue' // 流通額（販売数 × 価格）

// ホームワールド。marketshare はワールド単位でしか受けず、DC 名は API が 400 で弾く。
// 価格の取得範囲（`Scope`）とは別物——DC 全体で価格を見ながら、
// 母集団は自分のワールドから取る、という組み合わせが普通にありうる
const HOME_WORLD_KEY = 'ff14_home_world_v1'

export function getHomeWorld(): string {
  try {
    return localStorage.getItem(HOME_WORLD_KEY) ?? ''
  } catch {
    return ''
  }
}

export function setHomeWorld(world: string): void {
  try {
    localStorage.setItem(HOME_WORLD_KEY, world)
  } catch {
    // ignore
  }
}

export interface MarketshareRow {
  itemID: number | string
  name: string
}

// **この API が返すのは上位約200件まで**で、条件を緩めても増えない（実測 2026-12-06、4ワールド）。
// 受け付ける範囲も決まっていて、平均価格は 10G 以上、期間は 168時間以内。外れると HTTP エラーではなく
// 200 で `{"exception": "..."}` が返る（`fetchMarketshare` の「該当が0件」に化ける）

export async function fetchMarketshare(world: string): Promise<MarketshareRow[]> {
  const rows = await postMarketshare(world, TIME_PERIOD_HOURS, SORT_BY)
  if (!rows || rows.length === 0) throw new Error('該当が0件でした')
  return rows as unknown as MarketshareRow[]
}

/** 1回の問い合わせ。**ワールド名だけ受ける**（DC 名は 400）。0件でも例外にはしない。`data` が配列でなければ null */
async function postMarketshare(
  world: string,
  hours: number,
  sortBy: 'marketValue' | 'quantitySold'
): Promise<Record<string, unknown>[] | null> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: world,
      time_period: hours,
      sales_amount: MIN_SALES,
      average_price: MIN_AVG_PRICE,
      filters: [0], // 0 = 全カテゴリ
      sort_by: sortBy,
    }),
  })
  if (!res.ok) {
    // DC 名を渡すとここで 400 になる
    throw new Error(`HTTP ${res.status}（ワールド名を確認してください）`)
  }
  const json = await res.json()
  // 条件違反は 200 + exception で来る。「0件」と読み違えないよう理由ごと投げる
  if (json?.exception) throw new Error(String(json.exception))
  const rows = json?.data
  return Array.isArray(rows) ? rows : null
}

/**
 * 「急上昇」の1段目に使う、期間ごとの販売の一覧（`utils/surge.ts` の `surgeCandidates`）。
 * **何を見るかを選ぶためだけに使う**。ここで得た数字は画面に出さない（出す数字は Universalis の約定履歴から出し直す）。
 * 期間は1〜168時間。1回に約200件が上限なので、流通額順と販売数順の2つを取って重ねる
 * （流通額順だけだと値段の低い大量販売品が、販売数順だけだと高額品が落ちる）。
 */
export async function fetchMarketshareStats(world: string, hours: number): Promise<ShareStat[]> {
  const out: ShareStat[] = []
  // Saddlebag への礼儀として直列に投げる
  for (const sortBy of ['marketValue', 'quantitySold'] as const) {
    const rows = await postMarketshare(world, hours, sortBy)
    if (!rows) throw new Error('想定外の応答でした')
    for (const r of rows) {
      const id = Number(r.itemID)
      const units = Number(r.quantitySold)
      const trades = Number(r.purchaseAmount)
      const value = Number(r.marketValue)
      if (![id, units, trades, value].every(Number.isFinite)) continue
      out.push({ id, units, trades, value, name: typeof r.name === 'string' ? r.name : undefined })
    }
  }
  return out
}

/** 応答をアイテム ID の並びにする。順位（流通額順）を保ち、重複は落とす */
export function marketshareIds(rows: MarketshareRow[]): number[] {
  const seen = new Set<number>()
  const ids: number[] = []
  for (const r of rows) {
    const id = Number(r.itemID)
    if (!Number.isFinite(id) || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/** 応答をリスト検索の入力に変換する。日本語名が引ければそちらを使う */
export function toEntries(rows: MarketshareRow[], items: ItemsMap | null): ItemEntry[] {
  const seen = new Set<string>()
  const entries: ItemEntry[] = []
  for (const r of rows) {
    const name = items?.[String(r.itemID)]?.ja || r.name
    if (!name || seen.has(name)) continue
    seen.add(name)
    // 所持数は無い。`modeForEntries` がこれを見て「大量売り」で開く
    entries.push({ name, qtyNQ: 0, qtyHQ: 0 })
  }
  return entries
}
