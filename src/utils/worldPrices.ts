import type { HistoryEntry, UniversalisListing } from '../types'
import { volumeZonePrice } from './calculations.ts'

// ── 「このアイテムが安く買えるワールド」───────────────────────────────────
//
// **現在の最安出品でワールドを選ばないこと。** それはスナップショットで、
// 実測では価格差の大きい候補の最安ワールドは 21時間〜31.7日前のデータだった
// （DESIGN.md「ワールド間セドリ」）。飛んだ時点で残っている保証がない。
//
// 代わりに**約定履歴のワールド別中央値**で見る。「今そこに安い出品がある」ではなく
// 「そのワールドでは普段この値段で取引が成立している」という、鮮度に依存しない量。
// 買いは DC 内ならどのワールドでもできるので、これは実行可能な判断になる
// （売りはホームワールド限定なので、セドリはこの機能の射程外）。
//
// **実測（2026-08-25、`node tools/world-spread.mjs`。日本4DC・無作為200件・ワールド組1,330）**:
// 30日の履歴を前半15日と後半15日に割り、ワールドごとに DC 中央値からの隔たりを対数で取って、
// 前半 x が後半 y にどれだけ残るかを回帰の傾き（k = Σxy/Σx²）で測った。
//
//   残り方 k = 0.365（90%区間 0.30〜0.43）／ 安い・高いの向きが当たるのは 6割前後
//
// **観測した割引の 4割弱しか残らない。** 残りは選択バイアス——前半のノイズでたまたま
// 安く見えたぶんが平均に戻る。**観測値をそのまま「これだけ安く買える」と読ませないこと。**
// 2.5倍の楽観になる。
//
// **標本の厚さでは変わらない**（当初の予想は外れた）。30日で6〜10件のワールドも
// 120件超のワールドも k は 0.22〜0.61 の範囲に散らばるだけで、90%区間が重なり、
// 件数に対する傾きは出なかった。薄いほど中央値は揺れるが、薄いアイテムほど
// ワールド間の本当の差も大きいので、両者が相殺していると読める。
// **したがって縮みは件数によらず一定でよい。** 件数の関数にしないこと（根拠が無い）。
//
// **時間帯も効かない。** 取引の「回数」は時間帯で最大3.9倍違うが（`freshness.ts` の
// `HOURLY`）、**価格そのものの時間帯偏りは実測で ln 比 0.1 未満**＝ほぼ平坦だった。
// 30日ぶんを畳んだ中央値には現れない。時間帯が効くのは「今出ている最安がまだ残っているか」
// の側で、そこは鮮度表示の担当。

/**
 * 中央値を出すのに要求する最低約定件数。これ未満は順位に混ぜず末尾へ送る。
 * 上の実測は30日で6件のワールドから測れているが、そこが下限に近い
 * （1〜2件の中央値は、たまたま安く売れた1件が「安いワールド」に化ける）。
 */
export const MIN_TRADES = 8

/**
 * 観測した割引がどれだけ残るか。上の実測 0.365（90%区間 0.30〜0.43）に対して、
 * **推定窓の違いのぶんだけ上に寄せた値。** 測定は15日窓、アプリが見るのは30日窓で、
 * 窓が長いほど中央値の揺れが小さく回帰の減衰も小さいので、実際の残り方は測定値以上になる。
 */
export const DISCOUNT_RETENTION = 0.4

export interface WorldPriceRow {
  world: string
  /** そのワールドの約定中央値（個数重み・外れ値除去済み）。0 = 標本不足で出せない */
  price: number
  /** DC 全体の中央値に対する比。1未満なら安い。0 = 比較できない */
  ratio: number
  /** 縮みを織り込んだ「実際に期待できる」比。表に出すのはこちら */
  expectedRatio: number
  trades: number
  units: number
  /** 直近約定の時刻（秒）。0 = 不明 */
  lastSale: number
  /** 現在の最安出品。0 = 出品なし / 未取得 */
  minListing: number
  listingCount: number
  /** そのワールドの最終送信時刻（ミリ秒）。0 = 不明 */
  upload: number
  /** 標本不足。価格は出さず末尾に送る */
  thin: boolean
}

export interface WorldPrices {
  /** DC 全体の約定中央値。比の分母 */
  dcPrice: number
  rows: WorldPriceRow[]
  /** 履歴に現れたワールド数。1 なら DC 全体の履歴ではない（比較にならない） */
  worldCount: number
}

interface Options {
  /** true=HQのみ / false=NQのみ / undefined=両方。品質を混ぜると別の市場を平均することになる */
  hq?: boolean
  listings?: UniversalisListing[]
  /** ワールド名 → 最終送信時刻（ミリ秒） */
  uploads?: Record<string, number>
}

/**
 * DC 範囲の約定履歴をワールド別に畳んで、安い順に並べる。
 * **安い順だが、標本不足（`MIN_TRADES` 未満）は末尾。** 1〜2件の約定で出した中央値が
 * 先頭に来ると、たまたま安く売られた1件が「安いワールド」に化ける。
 */
export function worldPriceRows(entries: HistoryEntry[], opts: Options = {}): WorldPrices {
  const { hq, listings = [], uploads = {} } = opts
  const target = hq === undefined ? entries : entries.filter((e) => e.hq === hq)

  const byWorld = new Map<string, HistoryEntry[]>()
  for (const e of target) {
    if (!e.worldName) continue // ワールド範囲で取った履歴。ワールド別に割れない
    const list = byWorld.get(e.worldName)
    if (list) list.push(e)
    else byWorld.set(e.worldName, [e])
  }

  const dcPrice = volumeZonePrice(target)

  const listingsByWorld = new Map<string, UniversalisListing[]>()
  for (const l of listings) {
    if (!l.worldName) continue
    if (hq !== undefined && l.hq !== hq) continue
    const list = listingsByWorld.get(l.worldName)
    if (list) list.push(l)
    else listingsByWorld.set(l.worldName, [l])
  }

  // 出品しか無いワールドも行として出す。「相場は不明だが今は出ている」は情報になる
  const worlds = new Set([...byWorld.keys(), ...listingsByWorld.keys()])

  const rows: WorldPriceRow[] = []
  for (const world of worlds) {
    const es = byWorld.get(world) ?? []
    const ls = listingsByWorld.get(world) ?? []
    const price = es.length >= MIN_TRADES ? volumeZonePrice(es) : 0
    const ratio = price && dcPrice ? price / dcPrice : 0
    rows.push({
      world,
      price,
      ratio,
      // 1 からの隔たりを縮める。安い側だけでなく高い側も同じ縮みが掛かる
      expectedRatio: ratio ? 1 + (ratio - 1) * DISCOUNT_RETENTION : 0,
      trades: es.length,
      units: es.reduce((s, e) => s + Math.max(e.quantity || 1, 1), 0),
      lastSale: es.reduce((m, e) => Math.max(m, e.timestamp), 0),
      minListing: ls.length ? Math.min(...ls.map((l) => l.pricePerUnit)) : 0,
      listingCount: ls.length,
      upload: uploads[world] ?? 0,
      thin: price === 0,
    })
  }

  // 標本の足りる行を安い順に。足りない行は末尾で、まだ標本の多いほうを先に
  rows.sort((a, b) => {
    if (a.thin !== b.thin) return a.thin ? 1 : -1
    return a.thin ? b.trades - a.trades : a.price - b.price
  })

  return { dcPrice, rows, worldCount: byWorld.size }
}
