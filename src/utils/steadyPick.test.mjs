// 実行: node src/utils/steadyPick.test.mjs
import assert from 'node:assert/strict'
import { analyze, rejectReason, costFor, screenQuality, RULES, DAY } from './steadyPick.ts'

const now = 100 * DAY
const t = (daysAgo, price, buyerName, quantity = 1) =>
  ({ hq: true, pricePerUnit: price, quantity, timestamp: now - daysAgo * DAY, buyerName })

// 2日おきに別の人が買う: 通る
const steady = Array.from({ length: 12 }, (_, i) => t(i * 2 + 0.5, 1000, `b${i}`))
const m = analyze(steady, { now })
assert.equal(m.units, 12)
assert.equal(m.buyers, 12)
assert.equal(m.activeDays, 12)
assert.equal(m.median, 1000)
assert.equal(rejectReason(m, 3000), null, '安定していれば通る')
assert.equal(rejectReason(m, 100), 'profit', '利益が足りない')

// 同じ日に固まった一時的な流行（ハイランドブーツの形）: 売れた日数で落ちる
const burst = Array.from({ length: 12 }, (_, i) => t(3 + i * 0.01, 1000, `b${i}`))
assert.equal(rejectReason(analyze(burst, { now }), 3000), 'days', '1日に固まった流行は落ちる')

// 1人が大半を買う
const whale = [t(1, 1000, 'w', 50), ...Array.from({ length: 9 }, (_, i) => t(2 + i * 2, 1000, `b${i}`))]
assert.equal(rejectReason(analyze(whale, { now }), 3000), 'topShare', '1人の大量買いは落ちる')

// 価格がばらつく（3/12 が安値）/ 直近で崩れた
const noisy = steady.map((e, i) => ({ ...e, pricePerUnit: i % 4 === 0 ? 300 : 1000 }))
assert.equal(rejectReason(analyze(noisy, { now }), 3000), 'spread', 'ばらつく価格は落ちる')
const falling = steady.map((e) => (e.timestamp > now - 7 * DAY ? { ...e, pricePerUnit: 800 } : e)) // 20% の下落（ばらつき判定には掛からない大きさ）
const fm = analyze(falling, { now })
assert.ok(fm.drift !== null && fm.drift < RULES.minDrift, '直近の下落を拾う')
assert.equal(rejectReason(fm, 3000), 'drift')
assert.equal(analyze(steady.filter((e) => e.timestamp < now - 7 * DAY), { now }).drift, null, '直近が少なければ不明')
assert.equal(analyze([], { now }), null, '約定なしは null')
assert.equal(analyze([t(40, 1000, 'a')], { now, days: 30 }), null, '窓の外の約定は数えない')

// 閾値は渡し直せる（画面の入力）
assert.equal(rejectReason(m, 3000, { ...RULES, minBuyers: 13 }), 'buyers')

// 原価: レシピLvが閾値以下の HQ は NQ 素材
const mats = new Map([[1, { averagePrice: 100, averagePriceNQ: 100, averagePriceHQ: 300, minPrice: 90, minPriceNQ: 90, minPriceHQ: 250 }]])
const rc = (lvl) => ({ lvl, yields: 1, ingredients: [{ id: 1, amount: 2 }] })
assert.equal(costFor(rc(80), mats, 'HQ', 90), 200, '匠の早業の範囲: NQ 素材')
assert.equal(costFor(rc(95), mats, 'HQ', 90), 600, '範囲外: HQ 素材')
assert.equal(costFor(rc(95), mats, 'NQ', 90), 200, 'NQ はいつも NQ 素材')

// 1段目: ホーム階層（world）の値だけ数える
const item = (o) => ({ avgLevelNQ: 'world', averagePriceNQ: 5000, nqSaleVelocity: 2, ...o })
assert.equal(screenQuality(item({}), 'NQ'), true)
assert.equal(screenQuality(item({ avgLevelNQ: 'dc' }), 'NQ'), false, 'DC の値に落ちた品は通さない')
assert.equal(screenQuality(item({ averagePriceNQ: 1500 }), 'NQ'), false, '安い品は対象外')
assert.equal(screenQuality(item({ nqSaleVelocity: 0.1 }), 'NQ'), false, '売れなさすぎ')
assert.equal(screenQuality(item({ nqSaleVelocity: 80 }), 'NQ'), false, '大量消費品は対象外')
assert.equal(screenQuality(item({}), 'HQ'), false, 'HQ の板が無ければ HQ では通さない')

console.log('ok')
