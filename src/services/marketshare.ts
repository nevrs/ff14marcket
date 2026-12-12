import type { ItemsMap } from '../types'
import type { ItemEntry } from '../utils/parseItemList'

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
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: world,
      time_period: TIME_PERIOD_HOURS,
      sales_amount: MIN_SALES,
      average_price: MIN_AVG_PRICE,
      filters: [0], // 0 = 全カテゴリ
      sort_by: SORT_BY,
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
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('該当が0件でした')
  return rows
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
