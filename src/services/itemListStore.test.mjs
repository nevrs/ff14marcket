// node src/services/itemListStore.test.mjs
//
// ファイルの往復で HQ/NQ の個数が失われないことと、外部ファイルを信用しないことの検査。
// localStorage を触る関数は呼ばないので Node でそのまま動く。
import assert from 'node:assert/strict'
import { toFile, toText, parseFile, parseHandoff } from './itemListStore.ts'
import { parseItemEntries, HQ_MARK } from '../utils/parseItemList.ts'

// ── 往復 ─────────────────────────────────────────────────────────────────
const original = `ミスリルインゴット\t5\n${HQ_MARK}ミスリルインゴット\t3\n木材\t10\nよく分からない物`
const file = toFile(parseItemEntries(original), 'Meteor')

assert.equal(file.version, 1)
assert.equal(file.scope, 'Meteor')
assert.deepEqual(file.entries, [
  { name: 'ミスリルインゴット', qtyNQ: 5, qtyHQ: 3 },
  { name: '木材', qtyNQ: 10, qtyHQ: 0 },
  { name: 'よく分からない物', qtyNQ: 0, qtyHQ: 0 },
])

// JSON を通してから戻しても個数が変わらないこと（ここが壊れると HQ が NQ に化ける）
const roundTripped = parseItemEntries(toText(parseFile(JSON.parse(JSON.stringify(file)))))
assert.deepEqual(roundTripped, file.entries, 'ファイル往復で個数が変わった')

// HQ 記号が復元されていること
assert.ok(toText(file.entries).includes(`${HQ_MARK}ミスリルインゴット\t3`), 'HQ 記号が復元されない')

// ── 外部ファイルは信用しない ──────────────────────────────────────────────
const rejects = (input, why) =>
  assert.throws(() => parseFile(input), undefined, `受け入れてはいけない: ${why}`)

rejects(null, 'null')
rejects('文字列', '文字列')
rejects(42, '数値')
rejects({}, 'entries なし')
rejects({ entries: 'いろいろ' }, 'entries が配列でない')
rejects({ entries: [{ qtyNQ: 1, qtyHQ: 0 }] }, 'name なし')
rejects({ entries: [{ name: '', qtyNQ: 1, qtyHQ: 0 }] }, 'name が空')
rejects({ entries: [{ name: 'x', qtyNQ: -1, qtyHQ: 0 }] }, '負の個数')
rejects({ entries: [{ name: 'x', qtyNQ: NaN, qtyHQ: 0 }] }, 'NaN')
rejects({ entries: [{ name: 'x', qtyNQ: '5', qtyHQ: 0 }] }, '数値でない個数')
rejects({ entries: [{ name: 'x'.repeat(201), qtyNQ: 1, qtyHQ: 0 }] }, '長すぎる名前')
rejects({ entries: Array(50001).fill({ name: 'x', qtyNQ: 1, qtyHQ: 0 }) }, '件数が多すぎる')

// 正常なものは通る
assert.deepEqual(parseFile({ entries: [{ name: '木材', qtyNQ: 0, qtyHQ: 2 }] }), [
  { name: '木材', qtyNQ: 0, qtyHQ: 2 },
])

// ── 所持リテイナー ────────────────────────────────────────────────────────
const withHolders = {
  version: 1,
  savedAt: '2026-08-14T00:00:00Z',
  scope: 'Meteor',
  entries: [
    {
      name: 'ミスリルインゴット',
      qtyNQ: 5,
      qtyHQ: 3,
      holders: [
        { retainer: 'Retainer A', qtyNQ: 5, qtyHQ: 0 },
        { retainer: 'Retainer B', qtyNQ: 0, qtyHQ: 3 },
      ],
    },
    { name: '木材', qtyNQ: 1, qtyHQ: 0 }, // holders なしも混在してよい
  ],
}

// 保存 → JSON → 読込 で持ち主が消えないこと
const back = parseFile(JSON.parse(JSON.stringify(toFile(parseFile(withHolders), 'Meteor'))))
assert.deepEqual(back, withHolders.entries, '往復で holders が変わった')
assert.equal(back[1].holders, undefined, 'holders なしの項目に holders が生えた')

// holders も検証する。壊れていればファイルごと捨てる
rejects({ entries: [{ name: 'x', qtyNQ: 1, qtyHQ: 0, holders: 'Retainer A' }] }, 'holders が配列でない')
rejects(
  { entries: [{ name: 'x', qtyNQ: 1, qtyHQ: 0, holders: [{ qtyNQ: 1, qtyHQ: 0 }] }] },
  'retainer 名なし'
)
rejects(
  { entries: [{ name: 'x', qtyNQ: 1, qtyHQ: 0, holders: [{ retainer: 'F', qtyNQ: -1, qtyHQ: 0 }] }] },
  'holders の個数が負'
)
rejects(
  {
    entries: [
      { name: 'x', qtyNQ: 1, qtyHQ: 0, holders: Array(101).fill({ retainer: 'F', qtyNQ: 1, qtyHQ: 0 }) },
    ],
  },
  'holders が多すぎる'
)

// ── ブックマークレットからの受け渡し ──────────────────────────────────────
// 新形式（JSON、持ち主つき）
assert.deepEqual(parseHandoff(JSON.stringify(withHolders)), withHolders.entries)
// 旧形式（名前 TAB 個数）も受け続ける。古いブックマークレットが登録されたままのことがある
assert.deepEqual(parseHandoff('木材\t3'), [{ name: '木材', qtyNQ: 3, qtyHQ: 0 }])
// 前後の空白があっても JSON と判別できること
assert.deepEqual(parseHandoff(`\n  ${JSON.stringify(withHolders)}`), withHolders.entries)

console.log('ok')
