// 日別集計の切れ目が「見る人の真夜中」であることの検査。
// toISOString() に戻すと日本では 09:00 が日境になり、ここが落ちる。
// フレームワークなし、assert のみ: node src/utils/calculations.test.mjs
import assert from 'node:assert/strict'
import {
  calculateDailyStatistics, filterOutlierEntries, volumeZonePrice, calculateCraftCost,
  listingOrMarket,
} from './calculations.ts'

// ローカル時刻の 00:30 と 23:30。UTC 基準で刻むと別の日に振り分けられる
const at = (y, m, d, h, min) => Math.floor(new Date(y, m - 1, d, h, min).getTime() / 1000)
const entries = [
  { timestamp: at(2026, 8, 14, 0, 30), pricePerUnit: 100, quantity: 1, hq: false },
  { timestamp: at(2026, 8, 14, 23, 30), pricePerUnit: 100, quantity: 1, hq: false },
]
const stats = calculateDailyStatistics(entries, 3650)
assert.equal(stats.length, 1, '同じ日の 00:30 と 23:30 は1日にまとまること')
assert.equal(stats[0].date, '2026-08-14')
assert.equal(stats[0].volume, 2)

// 外れ値（1G の贈与、極端な投げ売り）は意図的に落とす。中央値の5%未満・10倍超が対象
const withOutliers = [1, 100, 100, 100, 5000].map((p, i) => ({
  timestamp: at(2026, 8, 14, 12, i),
  pricePerUnit: p,
  quantity: 1,
  hq: false,
}))
assert.deepEqual(
  filterOutlierEntries(withOutliers).map((e) => e.pricePerUnit),
  [100, 100, 100]
)
// 3件未満は標本が足りないので判定しない
assert.equal(filterOutlierEntries(withOutliers.slice(0, 2)).length, 2)

// ── ボリュームゾーン ──────────────────────────────────────────────────────
const sale = (pricePerUnit, quantity = 1) => ({
  timestamp: at(2026, 8, 14, 12, 0),
  pricePerUnit,
  quantity,
  hq: false,
})

// 1件の異常な取引に引きずられないこと。単純平均なら 200,150 になる
assert.equal(volumeZonePrice([sale(180), sale(180), sale(190), sale(1000000)]), 180)

// 個数で重み付けする。999個が5G で売れているなら、1個だけの500G は代表値ではない
assert.equal(volumeZonePrice([sale(5, 999), sale(6, 999), sale(500, 1)]), 5)
// 重みを無視すると中央値は 6 になる（＝重み付けが効いていることの確認）
assert.notEqual(volumeZonePrice([sale(5, 999), sale(6, 999), sale(500, 1)]), 6)

// 3件未満は判定できないので 0（＝API の平均を残す合図）
assert.equal(volumeZonePrice([sale(180), sale(1000000)]), 0)
assert.equal(volumeZonePrice([]), 0)

// quantity が 0 や欠損でも 1個として数え、0 除算にしない
assert.equal(volumeZonePrice([sale(10, 0), sale(10, 0), sale(10, 0)]), 10)

// ── 素材コスト ────────────────────────────────────────────────────────────
// **買値は実勢（平均約定）。最安出品ではない。** 実測値をそのまま使う:
// ルテニウムインゴットの最安出品 12G はゲーム内に存在せず、実際の最安は 1,000G だった
// （平均約定 972G）。最安で計算すると材料費が80分の1になる
const ruthenium = {
  itemID: 43998,
  minPriceNQ: 12,
  averagePriceNQ: 972,
  minPriceHQ: 414,
  averagePriceHQ: 2470,
}
const cost = calculateCraftCost([{ id: 43998, amount: 2 }], new Map([[43998, ruthenium]]), 1)
assert.equal(cost.totalNQCost, 1944, '投げ売り1件ではなく平均約定で見積もること')
assert.equal(cost.totalHQCost, 4940)
assert.equal(cost.breakdown[0].nqMinPrice, 12, '最安は参考として残すこと')

// 平均が取れないものは最安に落とす（合計を 0 にしない）
const noAverage = { itemID: 1, minPriceNQ: 300, averagePriceNQ: 0 }
assert.equal(
  calculateCraftCost([{ id: 1, amount: 1 }], new Map([[1, noAverage]]), 1).totalNQCost,
  300
)

// yields で割る。2個できるレシピの1個あたりは半分
assert.equal(
  calculateCraftCost([{ id: 43998, amount: 2 }], new Map([[43998, ruthenium]]), 2).totalNQCost,
  972
)

// ── 売値に使う最安 ────────────────────────────────────────────────────────
// 実在しない最安（ルテニウムインゴットの12G / 平均972G）は実勢に落とす
assert.deepEqual(listingOrMarket(12, 972), { price: 972, dumped: true })
// 普通の最安はそのまま。平均を下回っていても、それは通常の値付け
assert.deepEqual(listingOrMarket(950, 1020), { price: 950, dumped: false })
// 片方しか無いときは在るほうを使い、投げ売り判定はしない
assert.deepEqual(listingOrMarket(0, 1020), { price: 1020, dumped: false })
assert.deepEqual(listingOrMarket(950, 0), { price: 950, dumped: false })
assert.deepEqual(listingOrMarket(0, 0), { price: 0, dumped: false })

console.log('ok')
