import type {
  UniversalisItem,
  UniversalisMultiResponse,
  UniversalisHistory,
  HistoryEntry,
  PriceLevel,
} from '../types'
import { getCachedPrice, getCachedPrices, setCachedPrice, clearPriceCache, deleteCachedPrices } from './cache'
import { volumeZonePrice } from '../utils/calculations'
import { HISTORY_ENTRY_CAP } from '../utils/history'
import { getHomeWorld } from './marketshare'

const BASE = 'https://universalis.app/api/v2'
const BATCH_SIZE = 100

// 単品表示（素材価格タブ・価格ポップアップ）で取る約定履歴の件数。既定は5件で、
// ボリュームゾーンの標本としては薄い（実測: ミネラルウォーターが5件で200G、50件で91G）
const SINGLE_ITEM_ENTRIES = 50

// ── 取得範囲（ワールド / DC）───────────────────────────────────────────────
//
// Universalis は /{world|dc|region}/ を同じ位置で受ける。ユーザーが選んだ名前を
// そのまま使う。**取得に使うのは `name` だけ。**
// `dc` は WorldSelect が選択状態を保つために持っているだけで、取得には使っていない
// （DC 単位でしか受けない API を叩いていたスキャンタブは 2026-08-15 に撤去した）。
// 取得系の関数に範囲を引数で渡さないこと——タブごとに別の範囲を見る事故が起きる。

export interface Scope {
  name: string // 価格取得に使う名前。ワールド名でも DC 名でもよい
  dc: string // name が属する DC
}

const SCOPE_KEY = 'ff14_scope_v1'
const DEFAULT_SCOPE: Scope = { name: 'Meteor', dc: 'Meteor' } // 従来の固定値

let scope: Scope = (() => {
  try {
    const raw = localStorage.getItem(SCOPE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Scope>
      if (parsed?.name && parsed?.dc) return { name: parsed.name, dc: parsed.dc }
    }
  } catch {
    // 壊れていれば既定に戻す
  }
  return DEFAULT_SCOPE
})()

export function getScope(): Scope {
  return scope
}

export function setScope(next: Scope): void {
  scope = next
  try {
    localStorage.setItem(SCOPE_KEY, JSON.stringify(next))
  } catch {
    // ignore
  }
  clearPriceCache()
}

// ── ワールド / DC 一覧 ─────────────────────────────────────────────────────

export interface DataCenter {
  name: string
  region: string
  worlds: number[] // ワールド ID。名前は worldNames で引く
}

export interface WorldTree {
  dcs: DataCenter[]
  worldNames: Map<number, string>
}

const WORLDS_CACHE_KEY = 'universalis_worlds_v1'

export async function fetchWorldTree(): Promise<WorldTree> {
  try {
    const raw = sessionStorage.getItem(WORLDS_CACHE_KEY)
    if (raw) {
      const c = JSON.parse(raw) as { dcs: DataCenter[]; worlds: [number, string][] }
      return { dcs: c.dcs, worldNames: new Map(c.worlds) }
    }
  } catch {
    // ignore
  }

  const [dcRes, worldRes] = await Promise.all([
    fetch(`${BASE}/data-centers`),
    fetch(`${BASE}/worlds`),
  ])
  if (!dcRes.ok || !worldRes.ok) throw new Error('ワールド一覧の取得に失敗しました')

  const dcs = (await dcRes.json()) as DataCenter[]
  const worlds = (await worldRes.json()) as { id: number; name: string }[]
  const pairs = worlds.map((w) => [w.id, w.name] as [number, string])

  try {
    sessionStorage.setItem(WORLDS_CACHE_KEY, JSON.stringify({ dcs, worlds: pairs }))
  } catch {
    // quota exceeded
  }

  return { dcs, worldNames: new Map(pairs) }
}

/**
 * ワールド名を同期で引く。`fetchWorldTree` が sessionStorage に置いたものを読むだけで、
 * まだ取れていなければ undefined。**表示の補足にしか使わないので、無ければ黙って省く。**
 */
export function cachedWorldName(id: number | undefined): string | undefined {
  if (!id) return undefined
  try {
    const raw = sessionStorage.getItem(WORLDS_CACHE_KEY)
    if (!raw) return undefined
    const c = JSON.parse(raw) as { worlds: [number, string][] }
    return c.worlds.find(([wid]) => wid === id)?.[1]
  } catch {
    return undefined
  }
}

/** 取得範囲に含まれるワールド数。「7/8ワールドしか送信していない」を出すために使う */
export function scopeWorldCount(): number {
  try {
    const raw = sessionStorage.getItem(WORLDS_CACHE_KEY)
    if (!raw) return 0
    const c = JSON.parse(raw) as { dcs: DataCenter[] }
    return c.dcs.find((d) => d.name === scope.name)?.worlds.length ?? 0
  } catch {
    return 0
  }
}

// ── Price fetch ────────────────────────────────────────────────────────────

async function fetchBatch(ids: number[], query = ''): Promise<UniversalisItem[]> {
  const joined = ids.join(',')
  const res = await fetch(`${BASE}/${scope.name}/${joined}${query}`)
  if (!res.ok) throw new Error(`Universalis API error: ${res.status}`)
  const json = (await res.json()) as UniversalisMultiResponse

  // Single item returns the item directly; multiple items returns { items: {...} }
  const items =
    ids.length === 1
      ? [json as unknown as UniversalisItem]
      : Object.values(json.items ?? {})

  // CurrentlyShown の regularSaleVelocity は「取引回数」。aggregated の「販売個数」と
  // 混ざると同じ列で意味が変わるので、出所を値に貼っておく
  for (const item of items) {
    item.velocityUnit = 'trades'
    normalizeCurrentlyShown(item)
  }

  return items
}

// CurrentlyShown は recentHistory に品質つきの約定が新しい順で並ぶ。
// 表の行は品質別なので、それぞれの直近約定をここで取り分けておく。
//
// **平均価格もここで出し直す。** API の `averagePrice*` は生の約定を無加工で平均するので、
// 1件の異常な取引で桁が変わる（実測: ミネラルウォーターで 15,295G / ボリュームゾーンは 91G）。
// 履歴が手元にあるのだから、外れ値を落として個数で重み付けした値のほうが実態に近い。
// 3件未満で判定できないときだけ API の平均を残す。
// 正規化はこの取得層でまとめて行う（listingsCount の上限潰しや velocityUnit と同じ場所）
function normalizeCurrentlyShown(item: UniversalisItem): void {
  const h = item.recentHistory ?? []
  const nq = h.filter((e) => !e.hq)
  const hq = h.filter((e) => e.hq)

  if (nq[0]) item.lastSaleNQ = { price: nq[0].pricePerUnit, timestamp: nq[0].timestamp }
  if (hq[0]) item.lastSaleHQ = { price: hq[0].pricePerUnit, timestamp: hq[0].timestamp }

  // worldUploadTimes は CurrentlyShown ではワールドID をキーにしたオブジェクト、
  // aggregated では配列で返る。形を揃えておかないと、受け取る側が経路ごとに分岐することになる。
  // 「安く買えるワールド」がワールドごとの鮮度に使う
  const raw = (item as unknown as { worldUploadTimes?: Record<string, number> }).worldUploadTimes
  if (raw) {
    item.worldUploads = Object.entries(raw).map(([worldId, timestamp]) => ({
      worldId: Number(worldId),
      timestamp,
    }))
  }

  const vzNQ = volumeZonePrice(nq)
  const vzHQ = volumeZonePrice(hq)
  if (vzNQ > 0) item.averagePriceNQ = vzNQ
  if (vzHQ > 0) item.averagePriceHQ = vzHQ
  if (vzNQ > 0 || vzHQ > 0) item.averagePrice = vzNQ || vzHQ
}

// ── Aggregated fetch ───────────────────────────────────────────────────────
// 集計済みキャッシュだけを返すエンドポイント。個別の出品・売買履歴が不要なら
// 公式ドキュメントも CurrentlyShown より強く推奨している。実測で桁が違う:
//   /meteor/{100件}            → 10秒で 504 Gateway Timeout（5件でも 452KB / 4.4秒）
//   /aggregated/meteor/{100件} → 70KB / 2.5秒
// 出品数（listingsCount）だけは返らない。scoring 側で「不明」として扱っている。

interface AggScope {
  price?: number
  quantity?: number
  timestamp?: number
  worldId?: number // どのワールドの値か。範囲が DC / region のときだけ入る
}

interface AggField {
  world?: AggScope
  dc?: AggScope
  region?: AggScope
}

interface AggQuality {
  minListing?: AggField
  recentPurchase?: AggField
  averageSalePrice?: AggField
  dailySaleVelocity?: AggField
}

interface AggResult {
  itemId: number
  nq?: AggQuality
  hq?: AggQuality
  worldUploadTimes?: { worldId: number; timestamp: number }[]
}

// world が最も自分のワールドに近い。無ければ DC → region の順に落とす
function pick(field?: AggField): AggScope | undefined {
  return field?.world ?? field?.dc ?? field?.region
}

// **どの階層に落ちたかは値と同じくらい重要。** ワールドを指定しても、そのワールドの
// データが無ければ DC の値が黙って返る。実測（2026-08-18 / Ramuh、各120件）では
// dc に落ちた最安の **57% は自分の板に出品が1件も無かった**（出品数の中央値0）。
// world 由来なら 120件すべてに実物の出品があった
function levelOf(field?: AggField): PriceLevel | undefined {
  if (field?.world) return 'world'
  if (field?.dc) return 'dc'
  if (field?.region) return 'region'
  return undefined
}

function toItem(r: AggResult): UniversalisItem {
  const avgNQ = pick(r.nq?.averageSalePrice)?.price ?? 0
  const avgHQ = pick(r.hq?.averageSalePrice)?.price ?? 0
  const minNQ = pick(r.nq?.minListing)?.price ?? 0
  const minHQ = pick(r.hq?.minListing)?.price ?? 0
  // 直近約定は品質ごとに持つ。表の行が品質別なので、混ぜると別品質の値を比べることになる
  const purchaseNQ = pick(r.nq?.recentPurchase)
  const purchaseHQ = pick(r.hq?.recentPurchase)
  const lastSale = (p?: AggScope) =>
    p?.timestamp ? { price: p.price ?? 0, timestamp: Math.floor(p.timestamp / 1000) } : undefined

  // 取得範囲の中で最も新しい送信時刻。範囲内の他のワールドはこれより古いので、
  // 「情報はどんなに新しくてもこれだけ古い」という下限として読むこと
  const uploads = r.worldUploadTimes ?? []
  const lastUploadTime = uploads.length
    ? Math.max(...uploads.map((u) => u.timestamp))
    : 0

  return {
    itemID: r.itemId,
    lastUploadTime,
    minPrice: minNQ || minHQ,
    minPriceNQ: minNQ,
    minPriceHQ: minHQ,
    averagePrice: avgNQ || avgHQ,
    averagePriceNQ: avgNQ,
    averagePriceHQ: avgHQ,
    listings: [],
    // 合算は「アイテムとしての売れ行き」。品質別の判断には下の nq/hq を使う
    regularSaleVelocity:
      (pick(r.nq?.dailySaleVelocity)?.quantity ?? 0) + (pick(r.hq?.dailySaleVelocity)?.quantity ?? 0),
    nqSaleVelocity: pick(r.nq?.dailySaleVelocity)?.quantity ?? 0,
    hqSaleVelocity: pick(r.hq?.dailySaleVelocity)?.quantity ?? 0,
    velocityUnit: 'units', // aggregated の dailySaleVelocity は販売個数
    // aggregated は出品数を返さない。0 を入れると「出品ゼロ」と誤読されるので付けない
    listingsCount: undefined,
    // recentPurchase はミリ秒。scoring は秒で比較するので合わせる。
    // recentHistory は入れない —— aggregated は約定を1件も返さないので、
    // 1件だけ詰めた配列は「履歴」を騙る。品質別の直近約定は下の2つが正本
    lastSaleNQ: lastSale(purchaseNQ),
    lastSaleHQ: lastSale(purchaseHQ),
    // **値の出所。** 「最安 412」だけでは判断できない——どのワールドの、いつの値かで
    // 意味が変わる。DC 全体で見ているとき、最安は自分が売る板とは別のワールドのことが多い
    minWorldNQ: pick(r.nq?.minListing)?.worldId,
    minWorldHQ: pick(r.hq?.minListing)?.worldId,
    minLevel: levelOf(r.nq?.minListing) ?? levelOf(r.hq?.minListing),
    avgLevel: levelOf(r.nq?.averageSalePrice) ?? levelOf(r.hq?.averageSalePrice),
    avgLevelNQ: levelOf(r.nq?.averageSalePrice),
    avgLevelHQ: levelOf(r.hq?.averageSalePrice),
    worldUploads: uploads,
  }
}

const AGG_PASSES = 4 // 初回 + 取り直し3回

/**
 * aggregated を1バッチ取る。**200 でも一部の品が `failedItems` で返る**ので、その分だけ取り直す
 * （実測 2026-12-12 / Ramuh: 9,652件中 2,102件が初回に失敗し、3回目で 0 件になった）。
 * 無視すると、売れている品が「データなし」として黙って消える。最後まで取れなかった ID は `failed` に入れる。
 */
async function fetchAggregatedBatch(
  scopeName: string,
  ids: number[],
  failed?: Set<number>
): Promise<AggResult[]> {
  const results: AggResult[] = []
  let todo = ids
  for (let pass = 0; pass < AGG_PASSES && todo.length; pass++) {
    if (pass) await new Promise((r) => setTimeout(r, 500 * pass))
    const res = await fetch(`${BASE}/aggregated/${scopeName}/${todo.join(',')}`)
    if (!res.ok) {
      if (!pass) throw new Error(`Universalis aggregated API error: ${res.status}`)
      break // 取り直しの失敗は、取れた分を捨てる理由にしない
    }
    const json = (await res.json()) as { results?: AggResult[]; failedItems?: number[] }
    results.push(...(json.results ?? []))
    todo = json.failedItems ?? []
  }
  for (const id of todo) failed?.add(id)
  return results
}

export async function fetchPrices(
  itemIds: number[],
  failed?: Set<number> // 取り直しても取れなかった ID を受け取りたいときに渡す
): Promise<Map<number, UniversalisItem>> {
  const result = new Map<number, UniversalisItem>()
  const { hits, misses } = getCachedPrices(itemIds)

  // Fill from cache
  for (const [id, cached] of hits) {
    result.set(id, cached.data)
  }

  if (misses.length === 0) return result

  // 取引不可アイテム（装備の一部・コレクタブル・支給券など）を先に落とす。
  // 混ぜたまま投げると応答が極端に遅くなり、まとめてタイムアウトする
  const marketable = await fetchMarketableIds()
  const targets = misses.filter((id) => marketable.has(id))
  if (targets.length === 0) return result

  const batches: number[][] = []
  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    batches.push(targets.slice(i, i + BATCH_SIZE))
  }

  const CONCURRENCY = 3
  for (let i = 0; i < batches.length; i += CONCURRENCY) {
    const responses = await Promise.all(
      batches.slice(i, i + CONCURRENCY).map((batch) => fetchAggregatedBatch(scope.name, batch, failed))
    )
    const now = Date.now()
    for (const results of responses) {
      for (const r of results) {
        const item = toItem(r)
        result.set(item.itemID, item)
        setCachedPrice(item.itemID, { data: item, fetchedAt: now })
      }
    }
  }

  return result
}

// 上位候補だけを CurrentlyShown で取り直し、aggregated に無い出品数を埋める。
//
// listingsCount は「全出品数」ではなく `listings` で切り詰めた後の件数を返す
// （listings=5 なら 5、listings=100 なら 100）。判定閾値が 20 なので 50 まで取る。
// 50 は取得できる上限で、100 にすると 504 になる（実測: 10件が listings=50 で
// 186KB / 8.8秒、listings=100 で失敗）。50 に張り付いた値は「50以上」の意味。
export const DETAIL_LISTINGS_CAP = 50

// 10件だと 8.8 秒かかり、504 になる 10 秒の境界に乗って落ちることがある。半分にして余裕を取る
const DETAIL_BATCH_SIZE = 5

export async function fetchPricesDetailed(
  itemIds: number[]
): Promise<Map<number, UniversalisItem>> {
  const result = new Map<number, UniversalisItem>()

  // CurrentlyShown は並列に投げると Universalis が 504 を返す（3本並列で2本落ちるのを実測）。
  // 直列で回し、失敗したバッチは捨てて取れた分だけ返す
  for (let i = 0; i < itemIds.length; i += DETAIL_BATCH_SIZE) {
    const batch = itemIds.slice(i, i + DETAIL_BATCH_SIZE)
    try {
      const items = await fetchBatch(
        batch,
        `?listings=${DETAIL_LISTINGS_CAP}&entries=1`
      )
      // キャッシュには書かない。CurrentlyShown の regularSaleVelocity は取引回数で、
      // aggregated の販売個数と単位が違う。書き戻すと次の検索でこれがヒットして
      // 並べ替えの基準が入れ替わる（呼び出し側が個数を保ったままマージしている）
      for (const item of items) {
        result.set(item.itemID, item)
      }
    } catch {
      // このバッチは諦める。出品数が埋まらないだけで aggregated の結果は残る
    }
  }

  return result
}

/**
 * ホームワールドだけの価格。**売値の見積もりに使う。**
 *
 * ゲームの仕様として **売れるのはホームワールドだけ、買いは DC 内ならどこでも可**。
 * だから買値（素材）は DC 全体でよいが、売値を DC 全体の最安で見るのは間違い——
 * 実測（2026-08-18）ではルテニウムの DC最安 412G は Zeromus の板で、
 * 利用者が売る Ramuh の板は 3,600G だった。競合しない相手の値で自分の売値を決めていたことになる。
 *
 * **範囲を引数で渡す形にはしない**（タブごとに別の範囲を見る事故を防ぐため）。
 * これは「ホームワールド」という設定に紐づいた専用の関数で、ホームワールド未設定なら null を返し、
 * 呼び出し側は従来どおり取得範囲の値を使う。
 */
export async function fetchHomeWorldPrice(itemId: number): Promise<UniversalisItem | null> {
  const world = getHomeWorld()
  if (!world || world === scope.name) return null // 未設定、または既にその範囲で見ている
  const first = (await fetchAggregatedBatch(world, [itemId]).catch(() => []))[0]
  return first ? toItem(first) : null
}

/**
 * ホームワールドの板の価格をまとめて取る。**製作おすすめの売値に使う**（理由は上の
 * `fetchHomeWorldPrice` と同じ: 売れるのはホームワールドだけ）。
 *
 * 範囲を引数で渡す形にはしない（ホームワールドという設定に紐づく専用の関数）。
 * 未設定なら空のマップを返す。**キャッシュしない** —— 価格キャッシュは取得範囲ごとの別物で、
 * ここの値を混ぜると範囲を変えたときに別ワールドの値を返してしまう。
 * 取引不可のアイテムは先に落とす（混ぜると応答が極端に遅くなる）。
 */
export async function fetchHomeWorldPrices(
  itemIds: number[],
  failed?: Set<number>
): Promise<Map<number, UniversalisItem>> {
  const result = new Map<number, UniversalisItem>()
  const world = getHomeWorld()
  if (!world) return result

  const marketable = await fetchMarketableIds()
  const targets = [...new Set(itemIds)].filter((id) => marketable.has(id))
  // 約11,000品を取る「安定・高利益」のために、`fetchPrices` と同じ3本並列にする（礼儀としての上限）
  const batches: number[][] = []
  for (let i = 0; i < targets.length; i += BATCH_SIZE) batches.push(targets.slice(i, i + BATCH_SIZE))
  const CONCURRENCY = 3
  for (let i = 0; i < batches.length; i += CONCURRENCY) {
    const responses = await Promise.all(
      batches.slice(i, i + CONCURRENCY).map((batch) => fetchAggregatedBatch(world, batch, failed))
    )
    for (const results of responses) {
      for (const r of results) {
        const item = toItem(r)
        result.set(item.itemID, item)
      }
    }
  }
  return result
}

/**
 * 価格が空で返った素材だけ取り直す。**`failedItems` に入らずに空の価格で返る品がある**
 * （実測 2026-12-12 / Meteor: 937件中4件）。`fetchPrices` はそれをキャッシュしてしまうので、
 * 捨ててから取り直す。取り直しても空の品は返り値に空のまま入る（呼び出し側が欠損として扱う）。
 */
export async function refetchUnpriced(
  itemIds: number[],
  has: (item: UniversalisItem | undefined) => boolean,
  failed?: Set<number>
): Promise<Map<number, UniversalisItem>> {
  let result = await fetchPrices(itemIds, failed)
  for (let pass = 0; pass < 2; pass++) {
    const empty = itemIds.filter((id) => !has(result.get(id)))
    if (!empty.length) break
    await new Promise((r) => setTimeout(r, 1500))
    deleteCachedPrices(empty)
    const again = await fetchPrices(empty, failed)
    result = new Map([...result, ...again])
  }
  return result
}

export async function fetchPrice(itemId: number): Promise<UniversalisItem> {
  const cached = getCachedPrice(itemId)
  if (cached) return cached.data

  // 平均価格をボリュームゾーンで出し直すので、標本を既定の5件より広く取る。
  // 1アイテムだけなのでコストは小さい（スキャンの10件バッチと違い 504 の壁から遠い）
  const [item] = await fetchBatch([itemId], `?entries=${SINGLE_ITEM_ENTRIES}`)
  setCachedPrice(itemId, { data: item, fetchedAt: Date.now() })
  return item
}

// ── History fetch ──────────────────────────────────────────────────────────

// 常に30日分取得し、クライアント側で期間フィルタ
const HISTORY_FETCH_DAYS = 30

export async function fetchHistory(itemId: number): Promise<HistoryEntry[]> {
  const entriesWithin = HISTORY_FETCH_DAYS * 86400
  const res = await fetch(
    `${BASE}/history/${scope.name}/${itemId}?entriesWithin=${entriesWithin}&entriesToReturn=99999`
  )
  if (!res.ok) throw new Error(`History API error: ${res.status}`)
  const json = (await res.json()) as UniversalisHistory
  return json.entries ?? []
}

const BUYER_HISTORY_DAYS = 7
// 履歴は aggregated より重く、100件まとめると 504 になる。小さく直列で取る
const BUYER_BATCH_SIZE = 10

/**
 * ホームワールドの直近 `days` 日（既定7日）の約定をまとめて取る。
 * 製作おすすめの「買い手の広がり」（7日）と「安定・高利益」（30日）が使う。
 * 失敗したバッチの品は最大3回まで取り直し、それでも取れない品はマップに入れない
 * （呼び出し側は「不明」として扱う。0人とは区別する）。
 */
export async function fetchHomeWorldHistories(
  itemIds: number[],
  days: number = BUYER_HISTORY_DAYS,
  onProgress?: (done: number, total: number) => void
): Promise<Map<number, HistoryEntry[]>> {
  const result = new Map<number, HistoryEntry[]>()
  const world = getHomeWorld()
  if (!world) return result

  let todo = [...new Set(itemIds)]
  for (let pass = 0; pass < 3 && todo.length; pass++) {
    for (let i = 0; i < todo.length; i += BUYER_BATCH_SIZE) {
      const batch = todo.slice(i, i + BUYER_BATCH_SIZE)
      try {
        const res = await fetch(
          `${BASE}/history/${world}/${batch.join(',')}` +
            `?entriesWithin=${days * 86400}&entriesToReturn=${HISTORY_ENTRY_CAP}`
        )
        if (!res.ok) continue
        // 応答の形は件数で変わる（1件ならそのもの、複数なら items の下）
        const json = (await res.json()) as UniversalisHistory & {
          items?: Record<string, UniversalisHistory>
        }
        const histories = batch.length === 1 ? [json] : Object.values(json.items ?? {})
        for (const h of histories) result.set(h.itemID, h.entries ?? [])
      } catch {
        // このバッチは諦めて次の周で取り直す（504 は CORS ヘッダが無く、例外として上がる）
      }
      onProgress?.(result.size, itemIds.length)
    }
    todo = todo.filter((id) => !result.has(id))
  }
  return result
}

/**
 * ホームワールドが属する DC。**買い付け範囲の正本。**
 *
 * **DC をまたいだ売買はできない**ので、「どこで買うか」は価格の取得範囲ではなく
 * ホームワールドの DC で決まる。取得範囲は別の DC を覗いていることがあり
 * （`WorldSelect` は全リージョンの DC を選べる）、それをそのまま買い付け範囲にすると
 * **行けないワールドを勧めることになる。**
 * ホームワールド未設定 / ワールド一覧が未取得のときだけ取得範囲の DC に落とす。
 */
export function getHomeDc(): string {
  const world = getHomeWorld()
  if (!world) return scope.dc
  try {
    const raw = sessionStorage.getItem(WORLDS_CACHE_KEY)
    if (!raw) return scope.dc
    const c = JSON.parse(raw) as { dcs: DataCenter[]; worlds: [number, string][] }
    const id = c.worlds.find(([, name]) => name === world)?.[0]
    return (id ? c.dcs.find((d) => d.worlds.includes(id))?.name : undefined) ?? scope.dc
  } catch {
    return scope.dc
  }
}

/**
 * ホーム DC 全体の約定履歴。**「安く買えるワールド」専用。**
 *
 * ゲームの仕様として **買いは同じ DC の中でしかできない**（売りはさらに狭くホームワールド限定）。
 * だから範囲は取得範囲ではなく `getHomeDc()` で決まる。取得範囲が既にその DC そのものなら
 * null を返し、呼び出し側は手元の履歴をそのまま使う——その場合は追加のリクエストが要らない。
 *
 * **範囲を引数で渡す形にはしない**（タブごとに別の範囲を見る事故を防ぐため）。
 * `fetchHomeWorldPrice` と同じく、用途に紐づいた専用の関数として置く。
 */
export async function fetchDcHistory(itemId: number): Promise<HistoryEntry[] | null> {
  const dc = getHomeDc()
  if (scope.name === dc) return null
  const entriesWithin = HISTORY_FETCH_DAYS * 86400
  const res = await fetch(
    `${BASE}/history/${dc}/${itemId}?entriesWithin=${entriesWithin}&entriesToReturn=99999`
  )
  if (!res.ok) throw new Error(`History API error: ${res.status}`)
  const json = (await res.json()) as UniversalisHistory
  return json.entries ?? []
}

// ── Scan feature helpers ───────────────────────────────────────────────────

const MARKETABLE_CACHE_KEY = 'universalis_marketable'

export async function fetchMarketableIds(): Promise<Set<number>> {
  try {
    const raw = sessionStorage.getItem(MARKETABLE_CACHE_KEY)
    if (raw) return new Set(JSON.parse(raw) as number[])
  } catch { /* ignore */ }

  const res = await fetch(`${BASE}/marketable`)
  if (!res.ok) throw new Error(`Marketable API error: ${res.status}`)
  const ids = (await res.json()) as number[]

  try {
    sessionStorage.setItem(MARKETABLE_CACHE_KEY, JSON.stringify(ids))
  } catch { /* quota exceeded */ }

  return new Set(ids)
}
