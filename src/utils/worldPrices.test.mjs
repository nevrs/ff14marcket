// 「安く買えるワールド」の検査。要点は3つ:
//   1. 1〜2件しか約定の無いワールドが「最安」として先頭に来ないこと
//   2. 品質を混ぜないこと（HQ と NQ は別の市場）
//   3. 観測した割引をそのまま出さないこと（実測で約4割しか残らない）
// フレームワークなし、assert のみ: node src/utils/worldPrices.test.mjs
import assert from 'node:assert/strict'
import { worldPriceRows, MIN_TRADES, DISCOUNT_RETENTION } from './worldPrices.ts'

const now = Math.floor(Date.now() / 1000)
// price のワールドに n 件の約定を作る
const trades = (worldName, price, n, hq = false) =>
  Array.from({ length: n }, (_, i) => ({
    hq, pricePerUnit: price, quantity: 1, timestamp: now - i * 3600, worldName,
  }))

// ── 1. 標本不足は末尾へ ──────────────────────────────────────────────────
{
  const entries = [
    ...trades('Cheap', 80, 20),
    ...trades('Normal', 100, 20),
    ...trades('Fluke', 5, 2), // たまたま安く売れただけの2件
  ]
  const { rows, dcPrice } = worldPriceRows(entries, { hq: false })
  assert.equal(rows[0].world, 'Cheap', '標本の足りるワールドの中で最安が先頭')
  assert.equal(rows.at(-1).world, 'Fluke', '2件しかないワールドは末尾')
  assert.equal(rows.at(-1).thin, true)
  assert.equal(rows.at(-1).price, 0, '標本不足のワールドは価格を出さない')
  assert.ok(dcPrice === 80 || dcPrice === 100, `DC中央値は実在の約定値: ${dcPrice}`)
  // 境目そのもの: MIN_TRADES ちょうどは通る
  const { rows: edge } = worldPriceRows(
    [...trades('A', 100, 20), ...trades('Edge', 50, MIN_TRADES)], { hq: false }
  )
  assert.equal(edge[0].world, 'Edge')
  assert.equal(edge[0].thin, false)
}

// ── 2. 品質を混ぜない ────────────────────────────────────────────────────
{
  const entries = [
    ...trades('A', 100, 20, false),
    ...trades('A', 5000, 20, true),
    ...trades('B', 200, 20, false),
  ]
  const nq = worldPriceRows(entries, { hq: false })
  assert.equal(nq.rows[0].world, 'A')
  assert.equal(nq.rows[0].price, 100, 'NQ の行に HQ の約定が混ざっていない')
  const hq = worldPriceRows(entries, { hq: true })
  assert.equal(hq.rows.length, 1, 'HQ の約定があるのは A だけ')
  assert.equal(hq.rows[0].price, 5000)
}

// ── 3. 割引は縮めて出す ──────────────────────────────────────────────────
{
  const { rows, dcPrice } = worldPriceRows(
    [...trades('Cheap', 50, 20), ...trades('Mid', 100, 20), ...trades('High', 200, 20)],
    { hq: false }
  )
  assert.equal(dcPrice, 100)
  const cheap = rows[0]
  assert.equal(cheap.ratio, 0.5, '観測した比はそのまま持つ')
  // 期待値は 1 に寄せる: 1 + (0.5 - 1) * 0.4 = 0.8
  assert.equal(cheap.expectedRatio, 1 + (0.5 - 1) * DISCOUNT_RETENTION)
  assert.ok(cheap.expectedRatio > cheap.ratio, '期待値は観測より控えめ')
  // 高い側にも同じ縮みが掛かる（安い側だけ都合よく縮めない）
  const high = rows.find((r) => r.world === 'High')
  assert.ok(high.ratio > 1 && high.expectedRatio < high.ratio)
}

// ── ワールド範囲の履歴では比較にならない ────────────────────────────────
{
  const bare = [{ hq: false, pricePerUnit: 100, quantity: 1, timestamp: now }]
  const { rows, worldCount } = worldPriceRows(bare)
  assert.equal(worldCount, 0, 'worldName の無い履歴は行を作らない')
  assert.equal(rows.length, 0)
}

// ── 出品だけのワールドも行にする ────────────────────────────────────────
{
  const { rows } = worldPriceRows([...trades('A', 100, 20)], {
    hq: false,
    listings: [
      { pricePerUnit: 60, quantity: 3, hq: false, worldName: 'B' },
      { pricePerUnit: 90, quantity: 1, hq: false, worldName: 'B' },
      { pricePerUnit: 1, quantity: 1, hq: true, worldName: 'B' }, // 品質違いは数えない
    ],
    uploads: { A: 1000, B: 2000 },
  })
  const b = rows.find((r) => r.world === 'B')
  assert.equal(b.thin, true, '約定が無いので相場は不明')
  assert.equal(b.minListing, 60)
  assert.equal(b.listingCount, 2, 'HQ の出品を NQ の件数に混ぜない')
  assert.equal(b.upload, 2000)
  assert.equal(rows.find((r) => r.world === 'A').minListing, 0, '出品の無いワールドは 0')
}

console.log('worldPrices.test.mjs: すべて通過')
