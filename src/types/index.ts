export interface ItemData {
  en: string
  ja: string
}

export type ItemsMap = Record<string, ItemData>

export interface RecipeIngredient {
  id: number
  amount: number
}

export interface Recipe {
  id: number
  result: number       // 完成品アイテムID（JSONのフィールド名は "result"）
  yields: number
  ingredients: RecipeIngredient[]
  job?: number
  lvl?: number
}

// Universalis current price response
export interface UniversalisListing {
  pricePerUnit: number
  quantity: number
  hq: boolean
  worldName?: string
}

export type VelocityUnit = 'units' | 'trades'

// HQ と NQ は同じ ID でも別の市場。価格も売れ行きも違うので、表では別の行として扱う
// （実測: 両方ある33銘柄で販売数の開きは中央値31.9倍、最大423倍）
export type Quality = 'NQ' | 'HQ'

/** 価格がどの範囲の集計から来たか。'world' 以外は、指定した範囲のデータが無くて落ちた結果 */
export type PriceLevel = 'world' | 'dc' | 'region'

export interface UniversalisItem {
  itemID: number
  minPrice: number
  minPriceNQ: number
  minPriceHQ: number
  averagePrice: number
  averagePriceNQ: number
  averagePriceHQ: number
  listings: UniversalisListing[]
  // Scan feature fields (present when fetched with ?listings=5&entries=5)
  regularSaleVelocity?: number
  // 品質別の売れ行きと直近約定。**表の行はこちらを使う。**
  // CurrentlyShown は nqSaleVelocity / hqSaleVelocity をそのまま返し、aggregated は
  // nq / hq それぞれに dailySaleVelocity と recentPurchase を持っている。
  // 合算値（regularSaleVelocity）を品質別の判断に使うと、片方の売れ行きでもう片方を測ることになる
  nqSaleVelocity?: number
  hqSaleVelocity?: number
  lastSaleNQ?: { price: number; timestamp: number }
  lastSaleHQ?: { price: number; timestamp: number }
  // regularSaleVelocity の単位。aggregated は販売個数、CurrentlyShown は取引回数。
  // 同じ数字に見えて桁が違う（実測: 同一アイテムで 1,174回 対 341,000個）
  velocityUnit?: VelocityUnit
  listingsCount?: number
  // CurrentlyShown が返す直近の約定（新しい順）。品質別の直近約定と平均価格の出し直しに使う。
  // aggregated は約定を返さないので、そちらでは空
  recentHistory?: HistoryEntry[]
  // このアイテムの情報が最後にアップロードされた時刻（ミリ秒）。0 / undefined = 不明。
  // Universalis はプラグイン利用者の送信で成り立っているので、ここが古いほど価格は
  // 「その時点の状態」でしかない。実測: 無作為200件で、販売実績のあるものは中央値
  // 29〜87時間、実績なしのものは 560時間（23日）
  lastUploadTime?: number
  // ── 情報がどこまで欠けているか ───────────────────────────────────────────
  // **`lastUploadTime` だけでは「誰の、いつの値か」が分からない。** 取得範囲が DC 全体だと
  // 最安は8ワールドで一番安いワールドの値になり、そのワールドの送信が何日も前ということがある
  // （実測 2026-08-18: ルテニウムの DC最安 412G は Zeromus の2.5日前の出品。
  // 利用者のいる Ramuh の実物は 3,600G だった）。判断の材料として、値の出所を持ち回る。
  minWorldNQ?: number // 最安出品があるワールドの ID（範囲がワールド単体なら省略）
  minWorldHQ?: number
  // **その値がどの階層から来たか。** ワールドを指定して問い合わせても、そのワールドのデータが
  // 無ければ DC / region の値が黙って返る。実測（2026-08-18 / Ramuh、各120件）:
  //   world 由来 → 自分の板に出品がある **100%**（出品数の中央値7）
  //   dc 由来    → 自分の板が**空**なのが 57%（出品数の中央値0）＝そもそも買えない値
  //   region 由来 → 空が 35%
  // ワールド範囲で問い合わせたときだけ意味を持つ（DC 範囲なら常に 'dc'）
  minLevel?: PriceLevel
  avgLevel?: PriceLevel
  // 平均約定の階層を**品質ごとに**持つ（`avgLevel` は NQ ?? HQ の合成）。製作装備は HQ しか
  // 売れないことが多く、NQ の板が空でも HQ は自分の板に約定がある。合成の値で判定すると、
  // HQ が売れている品まで「自分の板にデータが無い」として落とす（実測 2026-12-06: B 側で誤判定が大量に出た）
  avgLevelNQ?: PriceLevel
  avgLevelHQ?: PriceLevel
  // 範囲内の各ワールドの最終送信時刻。「何ワールド中いくつが送信しているか」＝欠測の量が出る
  worldUploads?: { worldId: number; timestamp: number }[]
}

// 表の1行 = 1アイテムの1品質。HQ と NQ は別の行になる
export interface ScanResult {
  itemId: number
  name: string
  quality: Quality
  averagePrice: number // この品質の平均取引価格
  minPrice: number // この品質の現在最安出品
  marginHeadroom: number
  // **アイテム全体の出品数で、品質別ではない。** 品質で分けるには hq= を付けた
  // 追加のリクエストが要り、取得回数が倍になる（判定には使っていないので分けていない）
  listingsCount: number
  velocity: number // この品質の売れ行き
  velocityUnit: VelocityUnit
  lastSaleTime: number
  // 直近に実際に成立した価格（この品質のもの）。0 = 不明。表示中の平均と比べて相場が
  // 動いているかを見る。**1件だけの標本**なので、外れ値がそのまま出ることに注意
  lastSalePrice: number
  // データが最後にアップロードされた時刻（ミリ秒）。0 = 不明
  lastUploadTime: number
  score: number
  isHiddenGem: boolean
  // リスト検索で所持数付きのリストを渡したときだけ入る（この品質の所持数）
  qty?: number
  // 誰が持っているか。ブックマークレット / 保存ファイルの JSON 由来のときだけ入る
  holders?: { retainer: string; qty: number }[]
  // 売却おすすめモードでだけ入る。所持数 ÷ 日次販売個数の**最短**見積もり
  // （既存の出品と競合するので実際はもっとかかる）。Infinity = 捌ける見込みなし
  daysToSell?: number
  recommendKind?: 'bulk' | 'unit' | null
}

export interface UniversalisMultiResponse {
  items: Record<string, UniversalisItem>
  // also returned when fetching a single item directly
  itemID?: number
  minPrice?: number
  minPriceNQ?: number
  minPriceHQ?: number
  averagePrice?: number
  averagePriceNQ?: number
  averagePriceHQ?: number
  listings?: UniversalisListing[]
}

// Universalis history
export interface HistoryEntry {
  hq: boolean
  pricePerUnit: number
  quantity: number
  timestamp: number
  // DC / region 範囲で取ったときだけ入る（ワールド範囲では返らない）。
  // 「このアイテムが安く買えるワールド」（`utils/worldPrices.ts`）が使う唯一の手がかり
  worldName?: string
  // 約定の買い手。人数と偏りを数えるためだけに使う（名前は画面に出さない）
  buyerName?: string
}

export interface UniversalisHistory {
  itemID: number
  entries: HistoryEntry[]
}

// Computed daily stat
export interface DailyStat {
  date: string     // "YYYY-MM-DD"
  low: number
  high: number
  avg: number
  volume: number
}

// Cached price entry (with expiry)
export interface CachedPrice {
  data: UniversalisItem
  fetchedAt: number
}
