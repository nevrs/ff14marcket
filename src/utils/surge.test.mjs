// 実行: node src/utils/surge.test.mjs
import assert from 'node:assert/strict'
import { analyzeSurge, surgeReject, surgeValue, surgeCandidates, SURGE, HISTORY_CAP } from './surge.ts'
import { DAY } from './steadyPick.ts'

const now = 100 * DAY
const e = (daysAgo, price, buyerName, quantity = 1) =>
  ({ hq: true, pricePerUnit: price, quantity, timestamp: now - daysAgo * DAY, buyerName })

// 毎日1個ずつ別の人が買う（普段）。直近の窓（2日）に入る分も含めて 30 日
const usual = Array.from({ length: 30 }, (_, i) => e(i + 0.5, 1000, `u${i}`))
const steady = analyzeSurge(usual, { now })
assert.equal(steady.recentTrades, 2)
assert.ok(Math.abs(steady.ratio - 1) < 0.1, `変わらなければ倍率は約1: ${steady.ratio}`)
assert.equal(surgeReject(steady), 'trades', '直近の取引が2件だけなら件数で落ちる')
assert.equal(surgeReject({ ...steady, recentTrades: 5, buyers: 5, topShare: 0.2 }), 'ratio', '倍率が足りなければ落ちる')

// 急上昇: 普段は1日1個、直近2日で16個（10人）
const surge = [
  ...Array.from({ length: 28 }, (_, i) => e(i + 2.5, 1000, `u${i}`)),
  ...Array.from({ length: 16 }, (_, i) => e(0.1 + i * 0.1, 1500, `r${i % 10}`)),
]
const sm = analyzeSurge(surge, { now })
assert.equal(sm.recentUnits, 16)
assert.equal(sm.recentPerDay, 8)
assert.ok(Math.abs(sm.basePerDay - 1) < 1e-9, '普段は1日1個')
assert.ok(Math.abs(sm.baseTradesPerDay - 1) < 1e-9, '普段は1日1回')
assert.ok(Math.abs(sm.ratio - 8) < 1e-9)
assert.equal(sm.buyers, 10)
assert.equal(sm.noBase, false)
assert.ok(Math.abs(sm.priceMove - 1.5) < 1e-9, '価格も1.5倍')
assert.equal(surgeReject(sm), null, '急上昇は通る')
assert.ok(surgeValue(sm) > 0)
assert.equal(surgeValue(sm), (8 - 1) * 1500, '勢い = 増えた取引回数/日 × 直近の価格')

// 新アイテム: 普段の窓に約定が無い。倍率は下駄で発散しない
const fresh = Array.from({ length: 8 }, (_, i) => e(0.2 + i * 0.2, 90000, `n${i}`))
const fm = analyzeSurge(fresh, { now })
assert.equal(fm.noBase, true, '普段が無い品は印を付ける')
assert.equal(fm.priceMove, null, '普段が無いので価格の変化は出せない')
assert.equal(fm.ratio, 4 / SURGE.floorPerDay, '倍率は下駄で割る')
assert.equal(surgeReject(fm), null, '新品でも件数・買い手が揃えば通る')

// 1人の大量買いは急上昇ではない
const whale = [e(0.5, 1000, 'w', 40), e(0.6, 1000, 'a'), e(0.7, 1000, 'b'), e(0.8, 1000, 'c'), ...usual.slice(2)]
assert.equal(surgeReject(analyzeSurge(whale, { now })), 'topShare')
// 個数だけが跳ねる大口は、取引回数で見れば急上昇ではない（普段1日1回 → 直近も1日1.5回、1回あたり100個）
const bulk = [
  ...Array.from({ length: 28 }, (_, i) => e(i + 2.5, 500, `u${i}`)),
  e(0.3, 500, 'a', 100), e(0.9, 500, 'b', 100), e(1.4, 500, 'c', 100),
]
const bm = analyzeSurge(bulk, { now })
assert.ok(bm.recentPerDay / bm.basePerDay > 30, '個数は30倍以上に跳ねている')
assert.equal(bm.ratio, 1.5, '回数の倍率は1.5')
assert.equal(surgeReject(bm), 'ratio', '大口の消耗品を急上昇と読まない')
assert.ok(surgeValue(bm) <= 0.5 * 500, '大口の消耗品は個数が跳ねても勢いは小さい（回数で見る）')
// 買い手が足りない（同じ2人が繰り返し買う）
const pair = Array.from({ length: 8 }, (_, i) => e(0.1 + i * 0.2, 1000, i % 2 ? 'a' : 'b'))
assert.equal(surgeReject(analyzeSurge(pair, { now })), 'buyers')

// 直近の約定が無ければ null。窓の外（30日より前）は数えない
assert.equal(analyzeSurge(usual.filter((x) => x.timestamp < now - 3 * DAY), { now }), null)
assert.equal(analyzeSurge([e(31, 1000, 'x')], { now }), null)

// 履歴が上限で切れた品（古い側が欠ける）は、普段を測れないので判定しない
const capped = Array.from({ length: HISTORY_CAP }, (_, i) => e((i / HISTORY_CAP) * 4, 1000, `c${i % 50}`))
assert.equal(analyzeSurge(capped, { now }), null, '4日ぶんしか入っていない品は普段が短すぎる')
// 上限に達していても、普段の窓が十分あれば測れる（欠けた範囲を数えずに倍率を出す）
const cappedLong = Array.from({ length: HISTORY_CAP }, (_, i) => e((i / HISTORY_CAP) * 20, 1000, `c${i % 50}`))
const cm = analyzeSurge(cappedLong, { now })
assert.ok(cm && cm.ratio > 0.8 && cm.ratio < 1.2, `一様に売れていれば倍率は約1: ${cm?.ratio}`)

// 上限は NQ と HQ をまとめて掛かる: 品質で絞ると上限未満に見えても、絞る前の件数で判定する
//   HQ は直近2日に8件 + 13日前までに普段、NQ は同じ時期に別の品が売れている。合計で上限ちょうど。
const mixed = [
  ...Array.from({ length: 2000 }, (_, i) => ({ ...e(2.5 + (i / 2000) * 10.5, 1000, `h${i % 40}`), hq: true })),
  ...Array.from({ length: 8 }, (_, i) => ({ ...e(0.1 + i * 0.2, 1000, `r${i}`), hq: true })),
  ...Array.from({ length: HISTORY_CAP - 2008 }, (_, i) => ({ ...e(0.1 + (i / (HISTORY_CAP - 2008)) * 12.9, 500, `n${i % 40}`), hq: false })),
]
assert.equal(mixed.length, HISTORY_CAP)
assert.ok(mixed.filter((x) => x.hq).length < HISTORY_CAP, '品質で絞ると上限未満に見える')
const mm = analyzeSurge(mixed, { now, quality: 'HQ' })
// 13日ぶんしか入っていない → 普段の窓は約11日。28日で割ると 2000/28 = 71回/日 ではなく 2000/10.5 = 190回/日
assert.ok(mm && mm.baseTradesPerDay > 150, `入っている範囲で割る: ${mm?.baseTradesPerDay}`)
assert.ok(mm.ratio < 1, `普段のほうが多い品は急上昇にならない: ${mm.ratio}`)

// 閾値は渡し直せる
assert.equal(surgeReject(sm, { ...SURGE, minRatio: 9 }), 'ratio')

// ── 1段目 ──
const st = (id, units, trades = units, value = units * 1000) => ({ id, units, trades, value, name: `item${id}` })
const cand = surgeCandidates(
  [st(1, 8), st(2, 1, 1), st(3, 5), st(4, 6), st(5, 9)],
  [st(1, 10), st(2, 1), st(3, 50), st(5, 9)],
  { minTrades: 3, minShare: 0.3, limit: 10 }
)
const byId = Object.fromEntries(cand.map((c) => [c.id, c.share]))
assert.equal(byId[1], 0.8, '24時間で7日の大半 → 候補')
assert.equal(cand.find((c) => c.id === 4).name, 'item4', '名前を運ぶ（辞書に無い新アイテムの表示用）')
assert.equal(2 in byId, false, '取引が少ない品は外す')
assert.equal(3 in byId, false, '7日の販売に比べて直近が小さい品は外す（5/50 = 0.1）')
assert.equal(byId[4], null, '7日の一覧に無い品は基準が見えないので落とさない')
assert.equal(byId[5], 1, '直近が7日を上回っても割合は1まで')
// 流通額 ×（割合 ?? 1）の降順
assert.deepEqual(cand.map((c) => c.id), [5, 1, 4], '9000×1 > 8000×0.8 > 6000×1')
assert.equal(surgeCandidates([st(1, 8), st(4, 6), st(5, 9)], [], { minTrades: 3, minShare: 0.3, limit: 2 }).length, 2, '件数の上限')
// 同じ品が流通額順と販売数順の両方に載っても1件
assert.equal(surgeCandidates([st(1, 8), st(1, 8)], [st(1, 10)]).length, 1)

console.log('ok')
