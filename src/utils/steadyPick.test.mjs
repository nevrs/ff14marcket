// 実行: node src/utils/steadyPick.test.mjs
import assert from 'node:assert/strict'
import {
  analyze, rejectReason, costsOf, evaluateRow, parseSnapshot, screenQuality, RULES, DAY,
  SNAPSHOT_VERSION,
} from './steadyPick.ts'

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
assert.deepEqual(costsOf(rc(80), mats), { costNQ: 200, costHQ: 600 }, '素材は NQ / HQ の両方を出す')
assert.deepEqual(costsOf({ yields: 2, ingredients: [{ id: 1, amount: 2 }] }, mats), { costNQ: 100, costHQ: 300 }, '1回の生産個数で割る')
const dear = { ...m, median: 5000 } // 売値が高ければ、原価200でも利益の足切り（2000G）を越える
const row = (lvl, quality) => ({ quality, lvl, costNQ: 200, costHQ: 600, m: dear })
assert.equal(evaluateRow(row(80, 'HQ'), RULES, 90).cost, 200, '匠の早業の範囲: NQ 素材')
assert.equal(evaluateRow(row(95, 'HQ'), RULES, 90).cost, 600, '範囲外: HQ 素材')
assert.equal(evaluateRow(row(95, 'NQ'), RULES, 90).cost, 200, 'NQ はいつも NQ 素材')
assert.equal(evaluateRow(row(95, 'HQ'), RULES, 100).cost, 200, '上限を上げれば NQ 素材に変わる')
const ev = evaluateRow(row(80, 'HQ'), RULES, 90)
assert.equal(ev.profit, 5000 * 0.95 - 200, '利益 = 中央値 ×（1 − 手数料）− 原価')
assert.equal(ev.why, null)
assert.equal(evaluateRow({ ...row(80, 'HQ'), costNQ: 4000 }, RULES, 90).why, 'profit', '利益が足りなければ理由が付く')

// 共有データ: 往復でき、形が違えば捨てる
const good = {
  v: SNAPSHOT_VERSION, world: 'Ramuh', dc: 'Mana', at: 1_700_000_000,
  recipes: 11000, screened: 400, noCost: 3, noHistory: 2, failed: 0,
  rows: [{ id: 5, quality: 'HQ', job: 9, lvl: 80, costNQ: 200, costHQ: 600.5, other: false, m }],
}
assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(good))), good, '正しい形はそのまま通る')
assert.equal(parseSnapshot({ ...good, rows: [] }).rows.length, 0, '行が0でも形としては正しい')
const withDrift = { ...good, rows: [{ ...good.rows[0], m: { ...m, drift: null } }] }
assert.equal(parseSnapshot(withDrift).rows[0].m.drift, null, 'drift は null を許す')
const broken = (patch) => () => parseSnapshot({ ...good, ...patch })
const brokenRow = (patch) => () => parseSnapshot({ ...good, rows: [{ ...good.rows[0], ...patch }] })
const brokenMetric = (patch) => brokenRow({ m: { ...m, ...patch } })
assert.throws(() => parseSnapshot(null), /形が想定と違います/)
assert.throws(() => parseSnapshot('x'), /形が想定と違います/)
assert.throws(broken({ v: 2 }), /版/, '知らない版は読まない')
assert.throws(broken({ world: '' }), /world/)
assert.throws(broken({ at: Number.NaN }), /at/)
assert.throws(broken({ screened: -1 }), /screened/)
assert.throws(broken({ rows: {} }), /rows/)
assert.throws(brokenRow({ quality: 'XX' }), /quality/)
assert.throws(brokenRow({ id: 1.5 }), /id/)
assert.throws(brokenRow({ costNQ: Number.NaN }), /cost/)
assert.throws(brokenRow({ other: 0 }), /other/)
assert.throws(brokenMetric({ median: 0 }), /median/, '売値が0以下の行は壊れている')
assert.throws(brokenMetric({ topShare: 1.2 }), /topShare/)
assert.throws(brokenMetric({ units: undefined }), /units/)
assert.throws(brokenMetric({ drift: 'x' }), /drift/)
assert.throws(() => parseSnapshot({ ...good, rows: [good.rows[0], null] }), /rows\[1\]/, '1行でも壊れていれば全体を捨てる')
assert.throws(() => parseSnapshot({ ...good, rows: [good.rows[0], good.rows[0]] }), /重複/, '同じ品・品質の行は弾く')
assert.equal(parseSnapshot({ ...good, rows: [good.rows[0], { ...good.rows[0], quality: 'NQ' }] }).rows.length, 2, '品質が違えば別の行')

// 1段目: ホーム階層（world）の値だけ数える
const item = (o) => ({ avgLevelNQ: 'world', averagePriceNQ: 5000, nqSaleVelocity: 2, ...o })
assert.equal(screenQuality(item({}), 'NQ'), true)
assert.equal(screenQuality(item({ avgLevelNQ: 'dc' }), 'NQ'), false, 'DC の値に落ちた品は通さない')
assert.equal(screenQuality(item({ averagePriceNQ: 1500 }), 'NQ'), false, '安い品は対象外')
assert.equal(screenQuality(item({ nqSaleVelocity: 0.1 }), 'NQ'), false, '売れなさすぎ')
assert.equal(screenQuality(item({ nqSaleVelocity: 80 }), 'NQ'), false, '大量消費品は対象外')
assert.equal(screenQuality(item({}), 'HQ'), false, 'HQ の板が無ければ HQ では通さない')

console.log('ok')
