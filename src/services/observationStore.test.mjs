// 手入力価格の記録の検査。**時刻が必ず刻まれること**と、壊れた保存データで
// 全部を失わないことが要点。localStorage を触る関数は呼ばないので Node でそのまま動く。
// フレームワークなし、assert のみ: node src/services/observationStore.test.mjs
import assert from 'node:assert/strict'
import { parse, serialize } from './observationStore.ts'

// 往復
const map = new Map([
  [1, { price: 1200, observedAt: 1787000000000, world: 'Ramuh' }],
  [2, { price: 50, observedAt: 1787000000001, world: 'Ramuh' }],
])
assert.deepEqual(parse(serialize(map)), map)

// 空・null は空の Map（例外にしない）
assert.equal(parse(null).size, 0)
assert.equal(parse('').size, 0)
assert.equal(parse('こわれた JSON').size, 0)

// **壊れた1件だけを捨てる。** 全部捨てると入力がまるごと消えて驚く
const partly = JSON.stringify({
  1: { price: 1200, observedAt: 1787000000000, world: 'Ramuh' },
  2: { price: 0, observedAt: 1787000000000 }, // 価格が0
  3: { price: 300 }, // 時刻が無い
  4: { price: 300, observedAt: 'いつか' }, // 時刻が数値でない
  notanumber: { price: 300, observedAt: 1787000000000 },
})
const kept = parse(partly)
assert.equal(kept.size, 1, `壊れた4件を捨てて1件残ること: ${[...kept.keys()]}`)
assert.equal(kept.get(1).price, 1200)

// world は欠けていても受ける（古い記録との互換）。空文字に落とす
const noWorld = parse(JSON.stringify({ 5: { price: 10, observedAt: 1787000000000 } }))
assert.equal(noWorld.get(5).world, '')

console.log('ok')
