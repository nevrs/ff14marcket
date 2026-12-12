#!/usr/bin/env node
//
// 「ワールド別の安さはどれだけ持続するか」を測るバッチ（アプリ外）。
//
//   node tools/world-spread.mjs                # 日本4DC・無作為200件
//   node tools/world-spread.mjs Meteor 300
//   node tools/world-spread.mjs --selftest
//
// ── 何のために測るのか ──────────────────────────────────────────────────
// 素材価格タブの「安く買えるワールド」は、過去30日の約定中央値でワールドを並べる。
// **観測した割引をそのまま「これだけ安く買える」と読ませると楽観になる。**
// 前の期間で安く見えたぶんの一部は、次の期間には平均へ戻る（選択バイアス）。
// ここで測るのはその残り方 —— `src/utils/worldPrices.ts` の `DISCOUNT_RETENTION` の根拠。
//
// ── 数え方 ──────────────────────────────────────────────────────────────
// 30日の履歴を前半15日と後半15日に割り、ワールドごとに
//   x = ln(前半のそのワールドの中央値 ÷ 前半の DC 中央値)
//   y = ln(後半のそのワールドの中央値 ÷ 後半の DC 中央値)
// を作る。**残り方は原点を通る最小二乗の傾き k = Σxy / Σx²。**
// 「観測した x が与えられたとき y をどう予想するか」の係数そのものなので、
// 相関係数や比の中央値ではなくこれを使う（比の中央値は x≈0 で発散する）。
//
// 中央値は `volumeMedian`（アプリの `volumeZonePrice` と同じ作り）。
// **個数で重み付けし、中央値の 5%未満 / 10倍超を落とす。**
// 1G の贈与や 999個の大口に中央値を動かされないようにするため。
//
// ── 注意 ────────────────────────────────────────────────────────────────
// **推定窓は15日で、アプリが見るのは30日。** 窓が長いほど中央値の揺れは小さく、
// 回帰の減衰（regression dilution）も小さくなるので、**アプリでの実際の残り方は
// ここで出る k と同じかやや上**。`DISCOUNT_RETENTION` はその向きに寄せてある。
//
// **無作為抽出で測ること。** 取引の厚いアイテムだけで測ると母集団が別物になる
// （実測 2026-08-25: 約定60件以上に絞ると 0.39、無作為では 0.365）。
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, '.out')
const CACHE_DIR = join(HERE, '.cache')
const BASE = 'https://universalis.app/api/v2'

const JP_DCS = ['Elemental', 'Gaia', 'Mana', 'Meteor']
const DAYS = 30
const CONCURRENCY = 3 // Universalis への礼儀。速度目的で上げない
const SEED = 20260825 // 抽出を再現できるように固定する

export function median(nums) {
  if (!nums.length) return 0
  const s = [...nums].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** アプリの `volumeZonePrice` と同じ: 外れ値を落として個数で重み付けした中央値 */
export function volumeMedian(entries) {
  const valid = entries.filter((e) => e.pricePerUnit > 0)
  if (valid.length < 3) return 0
  const m0 = median(valid.map((e) => e.pricePerUnit))
  const clean = valid.filter((e) => e.pricePerUnit >= m0 * 0.05 && e.pricePerUnit <= m0 * 10)
  if (!clean.length) return 0
  const sorted = [...clean].sort((a, b) => a.pricePerUnit - b.pricePerUnit)
  const total = sorted.reduce((s, e) => s + Math.max(e.quantity || 1, 1), 0)
  let acc = 0
  for (const e of sorted) {
    acc += Math.max(e.quantity || 1, 1)
    if (acc >= total / 2) return e.pricePerUnit
  }
  return sorted[sorted.length - 1].pricePerUnit
}

/**
 * 1アイテムの履歴から (x, y) の組を作る。ワールド名の無い履歴（ワールド範囲で取ったもの）は
 * 割れないので空を返す。前半・後半のどちらかが `minSide` 件に満たないワールドは捨てる。
 */
export function worldDeviations(entries, { hq = false, now = Date.now() / 1000, minSide = 3 } = {}) {
  const mid = now - (DAYS / 2) * 86400
  const target = entries.filter((e) => Boolean(e.hq) === hq && e.pricePerUnit > 0 && e.worldName)
  const dcEarly = volumeMedian(target.filter((e) => e.timestamp < mid))
  const dcLate = volumeMedian(target.filter((e) => e.timestamp >= mid))
  if (!dcEarly || !dcLate) return []

  const byWorld = new Map()
  for (const e of target) {
    const list = byWorld.get(e.worldName)
    if (list) list.push(e)
    else byWorld.set(e.worldName, [e])
  }
  const out = []
  for (const xs of byWorld.values()) {
    const early = xs.filter((e) => e.timestamp < mid)
    const late = xs.filter((e) => e.timestamp >= mid)
    if (early.length < minSide || late.length < minSide) continue
    const me = volumeMedian(early)
    const ml = volumeMedian(late)
    if (!me || !ml) continue
    out.push({ n: early.length, x: Math.log(me / dcEarly), y: Math.log(ml / dcLate) })
  }
  return out
}

/** 原点を通る最小二乗の傾き。組が無い / x が全部 0 なら 0 */
export function retention(pairs) {
  const den = pairs.reduce((s, p) => s + p.x * p.x, 0)
  return den > 0 ? pairs.reduce((s, p) => s + p.x * p.y, 0) / den : 0
}

/** ブートストラップの 90% 区間。`rnd` を差し替えれば再現できる */
export function retentionInterval(pairs, { rounds = 400, rnd = Math.random } = {}) {
  const ks = []
  for (let b = 0; b < rounds; b++) {
    const sample = []
    for (let i = 0; i < pairs.length; i++) sample.push(pairs[(rnd() * pairs.length) | 0])
    const k = retention(sample)
    if (k) ks.push(k)
  }
  ks.sort((a, b) => a - b)
  return ks.length ? [ks[(ks.length * 0.05) | 0], ks[(ks.length * 0.95) | 0]] : [0, 0]
}

/**
 * 時間帯ごとの価格の偏り。時間帯別の ln(価格 ÷ そのアイテムの中央値) の中央値を返す。
 * **畳む前の分布に時間帯の癖があるかを見るためのもの。**
 * 取引「回数」の時間帯偏りは `market-rhythm.mjs` の担当で、こちらは価格そのもの。
 */
export function hourlyPriceBias(perItemEntries) {
  const byHour = Array.from({ length: 24 }, () => [])
  for (const entries of perItemEntries) {
    const med = volumeMedian(entries)
    if (!med) continue
    for (const e of entries) {
      if (e.pricePerUnit < med * 0.05 || e.pricePerUnit > med * 10) continue
      byHour[new Date(e.timestamp * 1000).getHours()].push(Math.log(e.pricePerUnit / med))
    }
  }
  return byHour.map((ds) => ({ bias: median(ds), n: ds.length }))
}

// ── 取得 ───────────────────────────────────────────────────────────────────

function makeRng(seed) {
  let s = seed
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
}

async function getJSON(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return res.json()
}

function cached(name, produce) {
  mkdirSync(CACHE_DIR, { recursive: true })
  const path = join(CACHE_DIR, name)
  if (existsSync(path)) return Promise.resolve(JSON.parse(readFileSync(path, 'utf8')))
  return produce().then((data) => {
    writeFileSync(path, JSON.stringify(data))
    return data
  })
}

async function main() {
  const args = process.argv.slice(2)
  const dcs = args.filter((a) => !/^\d+$/.test(a))
  const sample = Number(args.find((a) => /^\d+$/.test(a)) ?? 200)
  const targets = dcs.length ? dcs : JP_DCS

  const marketable = await cached('marketable.json', () => getJSON(`${BASE}/marketable`))
  const rnd = makeRng(SEED)
  const picked = [...marketable].sort(() => rnd() - 0.5).slice(0, sample)

  console.log(`${targets.join(' / ')} × 無作為 ${picked.length}件（seed ${SEED}）を ${DAYS}日ぶん\n`)

  const pairs = []
  const perItem = []
  const jobs = targets.flatMap((dc) => picked.map((id) => [dc, id]))
  let done = 0
  let withHistory = 0

  for (let i = 0; i < jobs.length; i += CONCURRENCY) {
    await Promise.all(
      jobs.slice(i, i + CONCURRENCY).map(async ([dc, id]) => {
        try {
          const json = await getJSON(
            `${BASE}/history/${dc}/${id}?entriesWithin=${DAYS * 86400}&entriesToReturn=99999`
          )
          const nq = (json.entries ?? []).filter((e) => !e.hq && e.pricePerUnit > 0)
          if (nq.length < 6) return
          withHistory++
          perItem.push(nq)
          pairs.push(...worldDeviations(nq))
        } catch {
          // この1件は諦める。全体の傾向を測るバッチなので欠測は害にならない
        } finally {
          done++
          if (done % 40 === 0) process.stdout.write(`\r  ${done}/${jobs.length}`)
        }
      })
    )
  }
  console.log(`\r  履歴が取れた ${withHistory} / ${jobs.length}、ワールド組 ${pairs.length}\n`)

  // ── 厚さ別。**アプリが見るのは30日ぶんなので、前半15日の件数を2倍にして表示する** ──
  const buckets = [[3, 5], [5, 8], [8, 15], [15, 30], [30, 60], [60, Infinity]]
  const rows = []
  console.log('30日窓での約定件数（＝アプリが見る件数）別、偏りの残り方')
  console.log('  30日換算     組数   傾き k [90%区間]      符号一致')
  for (const [lo, hi] of buckets) {
    const g = pairs.filter((p) => p.n >= lo && p.n < hi)
    const label = `${lo * 2}〜${hi === Infinity ? '' : hi * 2}件`
    if (g.length < 20) {
      console.log(`  ${label.padStart(9)}  ${String(g.length).padStart(5)}   （組数不足）`)
      continue
    }
    const k = retention(g)
    const [c1, c2] = retentionInterval(g)
    // **符号の一致は |x| が十分あるものだけで数える。** 価格が離散なので x がちょうど 0 の
    // 組が多く、混ぜると一致率が不当に下がる
    const sg = g.filter((p) => Math.abs(p.x) > 0.05)
    const agree = sg.length ? sg.filter((p) => Math.sign(p.x) === Math.sign(p.y)).length / sg.length : 0
    rows.push({ label, pairs: g.length, k, ci: [c1, c2], agree })
    console.log(
      `  ${label.padStart(9)}  ${String(g.length).padStart(5)}   ${k.toFixed(3)} [${c1.toFixed(2)}, ${c2.toFixed(2)}]` +
        `    ${(agree * 100).toFixed(0)}% (n=${sg.length})`
    )
  }
  const kAll = retention(pairs)
  const ciAll = retentionInterval(pairs)
  console.log(`  ${'全体'.padStart(9)}  ${String(pairs.length).padStart(5)}   ${kAll.toFixed(3)} [${ciAll[0].toFixed(2)}, ${ciAll[1].toFixed(2)}]`)

  // ── 時間帯 ───────────────────────────────────────────────────────────────
  const hourly = hourlyPriceBias(perItem)
  console.log('\n時間帯ごとの価格の偏り  ln(価格 ÷ アイテム中央値) の中央値')
  console.log('  ' + hourly.map((h, i) => `${i}:${h.bias.toFixed(3)}`).join('  '))
  const worst = hourly.reduce((a, b) => (Math.abs(b.bias) > Math.abs(a.bias) ? b : a))
  console.log(`  最大の偏り ${worst.bias.toFixed(3)} = ${((Math.exp(Math.abs(worst.bias)) - 1) * 100).toFixed(1)}%`)

  mkdirSync(OUT_DIR, { recursive: true })
  const out = {
    measuredAt: new Date().toISOString(),
    dcs: targets,
    sample: picked.length,
    pairs: pairs.length,
    overall: { k: kAll, ci: ciAll },
    buckets: rows,
    hourly,
  }
  writeFileSync(join(OUT_DIR, 'world-spread.json'), JSON.stringify(out, null, 2))
  console.log(`\n→ ${join(OUT_DIR, 'world-spread.json')}`)
}

// ── 自己検査 ───────────────────────────────────────────────────────────────

function selftest() {
  const assert = (cond, msg) => {
    if (!cond) {
      console.error(`NG: ${msg}`)
      process.exitCode = 1
    } else console.log(`ok: ${msg}`)
  }
  const now = 1_800_000_000
  const at = (daysAgo) => now - daysAgo * 86400
  const t = (worldName, price, n, daysAgo) =>
    Array.from({ length: n }, (_, i) => ({
      hq: false, pricePerUnit: price, quantity: 1, timestamp: at(daysAgo) - i * 60, worldName,
    }))

  // 個数の重み付け: 1個×9件の 100G より 999個1件の 10G が中央値を取る
  assert(
    volumeMedian([...t('A', 100, 9, 1), { hq: false, pricePerUnit: 10, quantity: 999, timestamp: at(1), worldName: 'A' }]) === 10,
    'volumeMedian は個数で重み付けする'
  )
  // 外れ値: 1G の贈与は中央値を動かさない
  assert(
    volumeMedian([...t('A', 100, 9, 1), { hq: false, pricePerUnit: 1, quantity: 1, timestamp: at(1), worldName: 'A' }]) === 100,
    'volumeMedian は極端な安値を落とす'
  )

  // 完全に持続する偏り → k = 1
  const stable = [
    ...t('Cheap', 50, 10, 20), ...t('Cheap', 50, 10, 5),
    ...t('Mid', 100, 10, 20), ...t('Mid', 100, 10, 5),
    ...t('High', 200, 10, 20), ...t('High', 200, 10, 5),
  ]
  const kStable = retention(worldDeviations(stable, { now }))
  assert(Math.abs(kStable - 1) < 1e-9, `持続する偏りは k=1（実際 ${kStable.toFixed(3)}）`)

  // 後半で全ワールドが横並びに戻る → k = 0
  const revert = [
    ...t('Cheap', 50, 10, 20), ...t('Cheap', 100, 10, 5),
    ...t('Mid', 100, 10, 20), ...t('Mid', 100, 10, 5),
    ...t('High', 200, 10, 20), ...t('High', 100, 10, 5),
  ]
  const kRevert = retention(worldDeviations(revert, { now }))
  assert(Math.abs(kRevert) < 1e-9, `完全に戻るなら k=0（実際 ${kRevert.toFixed(3)}）`)

  // 片側だけ標本が足りないワールドは組を作らない
  const thin = [
    ...t('Cheap', 50, 10, 20), ...t('Cheap', 50, 2, 5),
    ...t('Mid', 100, 10, 20), ...t('Mid', 100, 10, 5),
  ]
  assert(worldDeviations(thin, { now }).length === 1, '前半か後半が薄いワールドは捨てる')

  // ワールド名が無ければ割れない
  assert(
    worldDeviations(stable.map(({ worldName, ...e }) => e), { now }).length === 0,
    'worldName の無い履歴は組を作らない'
  )

  // 時間帯の偏り: 価格が一定なら全時間帯 0
  const flat = hourlyPriceBias([t('A', 100, 48, 1)])
  assert(flat.every((h) => h.bias === 0), '価格が一定なら時間帯の偏りは 0')
}

if (process.argv.includes('--selftest')) selftest()
else await main()
