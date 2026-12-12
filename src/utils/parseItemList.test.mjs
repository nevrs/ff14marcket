// node src/utils/parseItemList.test.mjs
//
// HQ と NQ の個数分離は、壊れても画面上は「在庫総額が少し安い」だけで出るので
// 気づきにくい。ここだけは実行できる検査を残しておく。
import assert from 'node:assert/strict'
import { parseItemEntries } from './parseItemList.ts'

const HQ = String.fromCharCode(0xe03c)
const one = (input) => {
  const r = parseItemEntries(input)
  assert.equal(r.length, 1, `1件を期待したが ${r.length} 件: ${JSON.stringify(r)}`)
  return r[0]
}

// Lodestone 形式（名前 TAB 個数）
assert.deepEqual(one('ミスリルインゴット\t5'), {
  name: 'ミスリルインゴット', qtyNQ: 5, qtyHQ: 0,
})

// HQ 記号つきは HQ 側に積む。名前からは記号を落とす（落とさないと ID 解決に失敗する）
assert.deepEqual(one(`${HQ}ミスリルインゴット\t3`), {
  name: 'ミスリルインゴット', qtyNQ: 0, qtyHQ: 3,
})

// 同じアイテムの HQ と NQ は 1 行にまとめるが、個数は分けたまま持つ
assert.deepEqual(one(`ミスリルインゴット\t5\n${HQ}ミスリルインゴット\t3`), {
  name: 'ミスリルインゴット', qtyNQ: 5, qtyHQ: 3,
})

// 先頭が連番の行は 2 列目が名前。HQ 判定もそちらを見る
assert.deepEqual(one(`1\t${HQ}ミスリルインゴット\t2`), {
  name: 'ミスリルインゴット', qtyNQ: 0, qtyHQ: 2,
})

// ランキングページの貼り付けは名前を 2 回繰り返す。「2178件」は所持数ではないので数えない
assert.deepEqual(one('鉄鉱 鉄鉱\t2178件'), { name: '鉄鉱', qtyNQ: 0, qtyHQ: 0 })

// ヘッダ行と空行は無視する
assert.deepEqual(parseItemEntries('アイテム名\t個数\n\n木材\t1'), [
  { name: '木材', qtyNQ: 1, qtyHQ: 0 },
])

// 個数欄が無い行は 0（個数不明）
assert.deepEqual(one('木材'), { name: '木材', qtyNQ: 0, qtyHQ: 0 })

console.log('ok')
