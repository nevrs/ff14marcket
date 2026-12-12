// どの品質の行を出すかの検査。
// 「HQ の市場データが無いアイテムに HQ 行を作らない」が要点。
// フレームワークなし、assert のみ: node src/utils/scoring.test.mjs
import assert from 'node:assert/strict'
import { qualitiesFor } from './scoring.ts'

const item = (o) => ({ itemID: 1, minPrice: 0, minPriceNQ: 0, minPriceHQ: 0, averagePrice: 0, averagePriceNQ: 0, averagePriceHQ: 0, listings: [], ...o })

// HQ の価格も出品も無いアイテム（クリスタル類）は NQ だけ
assert.deepEqual(qualitiesFor(item({ averagePriceNQ: 41, minPriceNQ: 39 })), ['NQ'])

// **所持数だけでは HQ 行を作らない。** 値付けできず、価格も判定も空の行になるため。
// この個数は呼び出し側が NQ に寄せる
assert.deepEqual(qualitiesFor(item({ averagePriceNQ: 41 }), 50, 3), ['NQ'])

// 市場に HQ があれば出す。約定が無くて出品だけでも出す（実測で44/200件がこの形）
assert.deepEqual(qualitiesFor(item({ averagePriceNQ: 117, averagePriceHQ: 156 })), ['NQ', 'HQ'])
assert.deepEqual(qualitiesFor(item({ averagePriceNQ: 117, minPriceHQ: 62 })), ['NQ', 'HQ'])

// 市場データが何も無くても、一覧から消えないよう NQ の1行は残す
assert.deepEqual(qualitiesFor(item({})), ['NQ'])
assert.deepEqual(qualitiesFor(item({}), 0, 5), ['NQ'])

// HQ しか市場に無いものも拾う（NQ 側は所持数で出る）
assert.deepEqual(qualitiesFor(item({ minPriceHQ: 100 })), ['HQ'])

console.log('ok')
