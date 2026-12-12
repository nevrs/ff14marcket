// 製作おすすめ（取引高 × 製作益）の計算の検査。要点は4つ:
//   1. 平均が外れ値に引かれた品を順位に入れないこと（実測: 290,000,000G の約定1件で平均が 4,841万G）
//   2. ただし最安だけが捨て値のときは、平均のほうを信じること（ルテニウム 12G / 平均 972G）
//   3. HQ しか売れない品を、NQ の板が空だからといって落とさないこと
//   4. 素材の価格が欠けた品は原価を出さないこと（0円として合算されて最安に化ける）
// フレームワークなし、assert のみ: node src/utils/craftPick.test.mjs
import assert from 'node:assert/strict'
import { avgIsSuspect, evaluateCraft, robustAverage, buyerStats, matchFilter, ownDaily } from './craftPick.ts'

const mk = (avgNQ, avgHQ, extra = {}) => ({
  itemID: 1, minPrice: avgNQ, minPriceNQ: avgNQ, minPriceHQ: avgHQ,
  averagePrice: avgNQ || avgHQ, averagePriceNQ: avgNQ, averagePriceHQ: avgHQ,
  listings: [], nqSaleVelocity: 0, hqSaleVelocity: 0,
  avgLevelNQ: 'world', avgLevelHQ: 'world', ...extra,
})
const recipe = { id: 1, result: 1, yields: 2, ingredients: [{ id: 10, amount: 4 }] } // 素材4個で2個できる
const mats = new Map([[10, mk(50, 80)]])

// ── 平均の検査 ─────────────────────────────────────────────────────────────
assert.ok(avgIsSuspect(48_415_832, 98_997, 98_997), '最安も直近約定も合わない平均は疑う')
assert.ok(!avgIsSuspect(972, 12, 1000), '最安だけ合わないなら平均は正しい（捨て値は最安のほう）')
assert.ok(!avgIsSuspect(5000, 0, 0), '証拠が無ければ疑わない')
assert.ok(!avgIsSuspect(100, 90, 0), '合っている')
assert.ok(avgIsSuspect(100, 5000), '平均が低すぎる側も疑う（証拠が10倍超）')
assert.ok(!avgIsSuspect(0, 100, 100), '平均が無いものは検査の対象外')

// ── 外れ値に引かれた平均の出し直し（クラフト収益タブ）──────────────────────
{
  const t = (price, quantity = 1) => ({ hq: true, pricePerUnit: price, quantity, timestamp: 1 })
  // 実測の再現: 約 99,000G の約定が並ぶ中に 290,000,000G が1件
  const trades = [
    ...[98_997, 98_999, 98_999, 98_999, 98_998, 97_029, 97_027, 97_028, 97_020, 97_020].map((p) => t(p)),
    t(290_000_000),
  ]
  const r = robustAverage(48_415_832, 98_997, 98_997, trades)
  assert.equal(r.suspect, true)
  assert.equal(r.original, 48_415_832, '元の平均を残す')
  assert.ok(r.price >= 97_000 && r.price <= 99_000, `外れ値を除いたボリュームゾーン: ${r.price}`)

  // 疑わしくなければ平均をそのまま使う（履歴は見ない）
  const ok = robustAverage(100_000, 98_997, 98_997, trades)
  assert.deepEqual(ok, { price: 100_000, suspect: false, original: 100_000 })
  // 最安だけが食い違うなら平均を信じる（ルテニウム: 最安 12G は捨て値）
  assert.equal(robustAverage(972, 12, 1000, []).suspect, false)

  // 約定が3件未満で出し直せないときは 0。呼び出し側が「実勢なし」として最安に落とす
  const thin = robustAverage(48_415_832, 98_997, 98_997, [t(98_997), t(290_000_000)])
  assert.equal(thin.suspect, true)
  assert.equal(thin.price, 0, '標本不足なら外れ値の平均を使わず 0')
}

// ── HQ だけ売れる ─────────────────────────────────────────────────────────
{
  const e = evaluateCraft(recipe, mk(0, 1000, { hqSaleVelocity: 5 }), mats)
  assert.equal(e.status, 'ok')
  assert.equal(e.rows.length, 1)
  assert.equal(e.rows[0].quality, 'HQ')
  assert.equal(e.rows[0].cost, 160, 'HQ は HQ 素材の原価: 80×4÷2')
  assert.equal(e.rows[0].profit, 840)
  assert.equal(e.rows[0].daily, 4200)
  assert.equal(e.rows[0].perCraft, 1680, '1回の製作 = 2個ぶん')
}
// NQ の板は DC に落ちている（空）。それでも HQ がホームで売れているなら評価する
{
  const e = evaluateCraft(recipe, mk(0, 1000, { avgLevelNQ: 'dc', hqSaleVelocity: 2 }), mats)
  assert.equal(e.status, 'ok', 'HQ だけ売れる品を NQ の板で落とさない')
  assert.deepEqual(e.rows.map((r) => r.quality), ['HQ'])
}

// ── 両方売れる → 品質ごとに別の行（NQ は NQ 素材、HQ は HQ 素材） ─────────
{
  const e = evaluateCraft(recipe, mk(500, 600, { nqSaleVelocity: 100, hqSaleVelocity: 1 }), mats)
  assert.equal(e.rows.length, 2)
  const nq = e.rows.find((r) => r.quality === 'NQ')
  const hq = e.rows.find((r) => r.quality === 'HQ')
  assert.equal(nq.cost, 100, 'NQ 素材: 50×4÷2')
  assert.equal(hq.cost, 160, 'HQ 素材: 80×4÷2')
  assert.equal(nq.daily, 40000)
  assert.equal(hq.daily, 440)
}

// ── 弾くもの ───────────────────────────────────────────────────────────────
assert.equal(evaluateCraft(recipe, mk(500, 600), mats).status, 'no-trade', '売れ行き0')
assert.equal(evaluateCraft(recipe, null, mats).status, 'no-home', '板が無い')
assert.equal(
  evaluateCraft(recipe, mk(500, 0, { avgLevelNQ: 'dc', avgLevelHQ: undefined, nqSaleVelocity: 9 }), mats).status,
  'no-home', 'DC に落ちた値は売れる値ではない'
)
// 素材欠損: calculateCraftCost は 0 円として合算するので、そのまま並べると最安に化ける
assert.equal(
  evaluateCraft(recipe, mk(500, 600, { nqSaleVelocity: 9 }), new Map()).status,
  'no-cost', '素材が1つも無い'
)
assert.equal(
  evaluateCraft(
    { ...recipe, ingredients: [{ id: 10, amount: 1 }, { id: 11, amount: 1 }] },
    mk(500, 600, { nqSaleVelocity: 9 }), mats
  ).status,
  'no-cost', '素材の一部だけ欠けても原価を出さない'
)

// ── 290M の件 / ルテニウムの件 ────────────────────────────────────────────
{
  // 平均 4,841万G。最安も直近約定も約 99,000G → 順位に入れない
  const e = evaluateCraft(
    recipe,
    mk(0, 48_415_832, { hqSaleVelocity: 1.7, minPriceHQ: 98_997, lastSaleHQ: { price: 98_997, timestamp: 1 } }),
    mats
  )
  assert.equal(e.status, 'suspect')
  assert.equal(e.rows.length, 0)
}
{
  // 最安 12G は捨て値で、平均 972G が正しい（直近約定 1,000G が平均に合う）。落とさない
  const e = evaluateCraft(
    recipe,
    mk(972, 0, { minPriceNQ: 12, lastSaleNQ: { price: 1000, timestamp: 1 }, nqSaleVelocity: 5 }),
    mats
  )
  assert.equal(e.status, 'ok')
  assert.equal(e.rows[0].sell, 972)
}
{
  // 片方の品質だけ外れ値のときは、もう片方は残す
  const e = evaluateCraft(
    recipe,
    mk(500, 48_415_832, {
      nqSaleVelocity: 3, hqSaleVelocity: 1.7,
      minPriceHQ: 98_997, lastSaleHQ: { price: 98_997, timestamp: 1 },
    }),
    mats
  )
  assert.equal(e.status, 'ok')
  assert.deepEqual(e.rows.map((r) => r.quality), ['NQ'], '外れ値の HQ だけを落とす')
}

{
  // NQ の出品が無く、合成の minPrice に HQ の最安（NQ 平均の16倍）が入っている。
  // それを NQ の照合に使って NQ を外れ値扱いにしないこと（品質を混ぜない）
  const e = evaluateCraft(
    recipe,
    mk(500, 8000, { nqSaleVelocity: 3, minPriceNQ: 0, minPrice: 8000, minPriceHQ: 8000 }),
    mats
  )
  assert.equal(e.status, 'ok', 'HQ の最安で NQ を疑わない')
  assert.deepEqual(e.rows.map((r) => r.quality), ['NQ'])
}

// ── 赤字は日次利益が負（status は ok のまま。黒字かどうかは呼び出し側が決める）──
{
  const e = evaluateCraft(recipe, mk(10, 0, { nqSaleVelocity: 9 }), mats)
  assert.equal(e.status, 'ok')
  assert.ok(e.rows[0].daily < 0)
}

// ── 買い手の広がりと絞り込み ──
{
  const t = (buyerName, quantity) => ({ hq: false, pricePerUnit: 1, quantity, timestamp: 1, buyerName })
  assert.deepEqual(buyerStats([t('a', 3), t('a', 3), t('b', 2)]), { buyers: 2, topShare: 0.75 })
  assert.equal(buyerStats([t(undefined, 5)]), null, '買い手名が無ければ不明')
  const f = { minVelocity: 20, minMargin: 30, minBuyers: 5, maxTopShare: 40 }
  const row = { velocity: 30, profit: 40, sell: 100, buyer: { buyers: 10, topShare: 0.2 } }
  assert.equal(matchFilter(row, f), 'ok')
  assert.equal(matchFilter({ ...row, velocity: 19 }, f), 'out')
  assert.equal(matchFilter({ ...row, profit: 29 }, f), 'out')
  assert.equal(matchFilter({ ...row, buyer: { buyers: 4, topShare: 0.2 } }, f), 'out')
  assert.equal(matchFilter({ ...row, buyer: { buyers: 10, topShare: 0.59 } }, f), 'out')
  assert.equal(matchFilter({ ...row, buyer: null }, f), 'unknown')
  assert.equal(matchFilter({ ...row, buyer: null }, { ...f, minBuyers: 0, maxTopShare: 100 }), 'ok')
}

assert.equal(ownDaily({ sell: 1000, cost: 450, velocity: 100 }, 10), 5000, '手数料を引いてから取り分を掛ける')

console.log('ok')
