#!/usr/bin/env node
//
// 「古い価格はどれだけ外れるか」を測るバッチ（アプリ外）。
//
//   node tools/price-drift.mjs                 # 既定 Meteor
//   node tools/price-drift.mjs Ramuh
//   node tools/price-drift.mjs --selftest
//
// ── 何のために測るのか ──────────────────────────────────────────────────
// アプリは価格の古さを「N時間前」で出しているが、**それが何ギルぶんの誤差なのかを
// 言っていない。** 「23日前」と赤字で出しても、利用者は 23日で価格が2倍ずれるのか
// 5%しかずれないのかを知らない。ここで測るのは
//   「L 時間前に測った代表価格は、今の代表価格から何%ずれているか」
// の分布。これが出れば鮮度を**幅（±X%）**として出せる。
//
// ── 数え方 ──────────────────────────────────────────────────────────────
// 約定履歴を日ごとに畳んで、その日の代表価格 = **個数で重み付けした中央値**を出す
// （アプリの `volumeZonePrice` と同じ作り。1回999個の約定と1個の約定を同列にしない）。
// 外れ値は中央値の 5%未満 / 10倍超を落とす（`OUTLIER_LOW` / `HIGH` と同じ境目）。
// ズレは **log 比の絶対値**で測る。1.5倍と 1/1.5倍を同じ大きさとして扱うため——
// 百分率のまま平均すると上振れだけが効いて必ず「価格は上がる」という結論が出る。
//
// **NQ と HQ は混ぜない。** 同じ ID でも別の市場（実測で販売数が中央値31.9倍ちがう）。
// 既定は NQ のみ。
//
// ── 段構え（履歴は重い）────────────────────────────────────────────────
// 履歴は1件 1〜10MB / 2〜10秒。全件走査は非現実的なので
//   1段目: aggregated（100件/リクエスト）で「取引のあるもの」までふるう
//   2段目: そこから無作為抽出したぶんだけ履歴を取る
// 層別（取引の厚い/薄い）は**履歴を取った後の実測の取引回数で**行う。
// aggregated の `dailySaleVelocity` は個数なので、回数の代わりにならない。
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, '.out')
const CACHE_DIR = join(HERE, '.cache') // 履歴は重いので取り置く（gitignore 済み）
const BASE = 'https://universalis.app/api/v2'

const OUTLIER_LOW = 0.05
const OUTLIER_HIGH = 10
const DAYS = 30 // 履歴の取得範囲
const CANDIDATES = 1200 // 1段目でふるう件数
const SAMPLE = 90 // 2段目で履歴を取る件数
const MIN_TRADES_PER_BUCKET = 2 // その日の代表価格を出すのに要る約定数
const LAGS = [1, 2, 3, 5, 7, 14] // 日

// ── 集計（純関数。--selftest はここだけを見る）─────────────────────────────

export function median(nums) {
  if (!nums.length) return 0
  const s = [...nums].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

export function quantile(nums, q) {
  if (!nums.length) return 0
  const s = [...nums].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]
}

/** 個数で重み付けした中央値。外れ値は落とす（アプリの volumeZonePrice と同じ作り） */
export function volumeMedian(entries) {
  const valid = entries.filter((e) => e.pricePerUnit > 0)
  if (valid.length < MIN_TRADES_PER_BUCKET) return 0
  const med = median(valid.map((e) => e.pricePerUnit))
  const kept = valid.filter(
    (e) => e.pricePerUnit >= med * OUTLIER_LOW && e.pricePerUnit <= med * OUTLIER_HIGH
  )
  if (!kept.length) return 0
  const total = kept.reduce((s, e) => s + (e.quantity || 1), 0)
  let acc = 0
  for (const e of [...kept].sort((a, b) => a.pricePerUnit - b.pricePerUnit)) {
    acc += e.quantity || 1
    if (acc >= total / 2) return e.pricePerUnit
  }
  return kept[kept.length - 1].pricePerUnit
}

/** 約定を「日」に畳む。日の境目は UTC（実行環境で変わらないように） */
export function dailyPrices(entries, { hq = false, now = Date.now() / 1000 } = {}) {
  const buckets = new Map() // 日番号（now を 0 として過去に増える） → entries
  for (const e of entries) {
    if (Boolean(e.hq) !== hq) continue
    if (!(e.pricePerUnit > 0)) continue
    const day = Math.floor((now - e.timestamp) / 86400)
    if (day < 0 || day >= DAYS) continue
    const b = buckets.get(day) ?? []
    b.push(e)
    buckets.set(day, b)
  }
  const out = new Map()
  for (const [day, b] of buckets) {
    const p = volumeMedian(b)
    if (p > 0) out.set(day, { price: p, trades: b.length })
  }
  return out
}

/**
 * 1アイテムぶんのズレ。lag 日だけ離れた日の組を全部使う。
 * 返すのは lag → |log 比| の配列。
 */
export function driftsFor(daily, lags = LAGS) {
  const out = new Map(lags.map((l) => [l, []]))
  for (const [day, a] of daily) {
    for (const lag of lags) {
      const b = daily.get(day + lag)
      if (!b) continue
      out.get(lag).push(Math.abs(Math.log(a.price / b.price)))
    }
  }
  return out
}

/**
 * **推定そのもののノイズ**を測る。同じ日の約定を無作為に2つに割り、
 * それぞれで代表価格を出して食い違いを見る——時間差ゼロなので、
 * ここに出る差は「相場が動いた」ではなく「少ない約定から代表値を出した」ぶん。
 * 経過日数のズレからこれを引かないと、**薄い銘柄のノイズを相場の変動と読み違える。**
 */
export function splitHalfNoise(entries, { hq = false, now = Date.now() / 1000, minTrades = 4, seed = 12345 } = {}) {
  const buckets = new Map()
  for (const e of entries) {
    if (Boolean(e.hq) !== hq || !(e.pricePerUnit > 0)) continue
    const day = Math.floor((now - e.timestamp) / 86400)
    if (day < 0 || day >= DAYS) continue
    if (!buckets.has(day)) buckets.set(day, [])
    buckets.get(day).push(e)
  }
  let s = seed
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  const out = []
  for (const b of buckets.values()) {
    if (b.length < minTrades) continue
    const shuffled = [...b].sort(() => rnd() - 0.5)
    const half = Math.floor(shuffled.length / 2)
    const a = volumeMedian(shuffled.slice(0, half))
    const c = volumeMedian(shuffled.slice(half))
    if (a > 0 && c > 0) out.push(Math.abs(Math.log(a / c)))
  }
  return out
}

// ── 取得 ───────────────────────────────────────────────────────────────

async function getJSON(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

function shuffle(arr, seed = 20260819) {
  // 再現できるように固定シード（実行のたびに標本が変わると比較できない）
  let s = seed
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    const j = s % (i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

async function main(scope) {
  console.log(`範囲: ${scope} / 履歴 ${DAYS}日 / NQ のみ`)

  const marketable = await getJSON(`${BASE}/marketable`)
  const ids = shuffle(marketable).slice(0, CANDIDATES)
  console.log(`1段目: ${ids.length} 件を aggregated でふるう`)

  const alive = []
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100)
    try {
      const r = await getJSON(`${BASE}/aggregated/${scope}/${batch.join(',')}`)
      for (const it of r.results ?? []) {
        const v = it.nq?.dailySaleVelocity?.dc?.quantity ?? it.nq?.dailySaleVelocity?.world?.quantity ?? 0
        if (v > 0.3) alive.push(it.itemId)
      }
    } catch (e) {
      console.log(`  バッチ ${i} 失敗: ${e.message}`)
    }
    process.stdout.write(`\r  ${i + batch.length}/${ids.length} → 取引あり ${alive.length}`)
  }
  console.log(`\n  販売実績あり ${alive.length} 件（${((alive.length / ids.length) * 100).toFixed(0)}%）`)

  const picked = shuffle(alive, 777).slice(0, SAMPLE)
  console.log(`2段目: ${picked.length} 件の履歴を取る（1件 2〜10秒）`)

  const items = []
  for (const [n, id] of picked.entries()) {
    try {
      // 取り置きがあれば使う。分析のやり直しで毎回 7分かけないため
      const cached = join(CACHE_DIR, `drift-${scope}-${id}.json`)
      let entries
      if (existsSync(cached)) {
        entries = JSON.parse(readFileSync(cached, 'utf8'))
      } else {
        const h = await getJSON(`${BASE}/history/${scope}/${id}?entriesWithin=${DAYS * 86400}&entriesToReturn=99999`)
        // 生の履歴は 1〜10MB。要る4項目だけに削ってから置く
        entries = (h.entries ?? []).map((e) => ({
          timestamp: e.timestamp, pricePerUnit: e.pricePerUnit, quantity: e.quantity, hq: e.hq,
        }))
        if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true })
        writeFileSync(cached, JSON.stringify(entries))
      }
      const daily = dailyPrices(entries)
      const nqTrades = entries.filter((e) => !e.hq).length
      items.push({
        id, nqTrades, perDay: nqTrades / DAYS, daily,
        drifts: driftsFor(daily),
        noise: splitHalfNoise(entries),
      })
    } catch (e) {
      console.log(`\n  ${id} 失敗: ${e.message}`)
    }
    process.stdout.write(`\r  ${n + 1}/${picked.length}`)
  }
  console.log('')

  // ── 層別。取引の厚さで3つに割る ────────────────────────────────────────
  const usable = items.filter((it) => [...it.drifts.values()].some((a) => a.length))
  const strata = [
    { name: '厚い（10件/日〜）', test: (it) => it.perDay >= 10 },
    { name: '中（2〜10件/日）', test: (it) => it.perDay >= 2 && it.perDay < 10 },
    { name: '薄い（〜2件/日）', test: (it) => it.perDay < 2 },
  ]

  const report = { scope, days: DAYS, sampled: items.length, usable: usable.length, strata: [] }

  console.log(`\n履歴が取れた ${items.length} 件、ズレが測れた ${usable.length} 件\n`)
  console.log('経過日数ごとの |価格のズレ|（中央値 / 75%tile / 90%tile、n = 日の組）\n')

  for (const st of [{ name: '全体', test: () => true }, ...strata]) {
    const group = usable.filter(st.test)
    if (!group.length) continue
    const rows = []
    console.log(`── ${st.name}（${group.length}件）`)
    for (const lag of LAGS) {
      const all = group.flatMap((it) => it.drifts.get(lag) ?? [])
      if (all.length < 20) {
        console.log(`  ${String(lag).padStart(2)}日: 標本不足（n=${all.length}）`)
        continue
      }
      const pct = (x) => `${((Math.exp(x) - 1) * 100).toFixed(0)}%`
      const row = {
        lag,
        n: all.length,
        p50: Number(median(all).toFixed(4)),
        p75: Number(quantile(all, 0.75).toFixed(4)),
        p90: Number(quantile(all, 0.9).toFixed(4)),
      }
      rows.push(row)
      console.log(
        `  ${String(lag).padStart(2)}日: ±${pct(row.p50).padStart(5)} / ±${pct(row.p75).padStart(5)} / ±${pct(row.p90).padStart(6)}   n=${all.length}`
      )
    }
    // ── ノイズと本当の変動を分ける ────────────────────────────────────────
    // |log比| の中央値 m は、半正規分布なら σ = m / 0.6745 に対応する。
    //   分割半分の差   σ_split ≈ 2 × SE（1日ぶんの代表値の標準誤差）
    //   L日離れた差    σ_lag   ≈ √(2·SE² + D_L²)   D_L = 本当の L日ぶんの変動
    // よって D_L = √(σ_lag² − σ_split²/2)。**これを引かないと、
    // 標本が薄いだけの銘柄が「値動きが激しい」ように見える。**
    const noiseAll = group.flatMap((it) => it.noise ?? [])
    if (noiseAll.length >= 20) {
      const K = 0.6745
      const sSplit = median(noiseAll) / K
      const pct = (sigma) => `${((Math.exp(sigma * K) - 1) * 100).toFixed(0)}%`
      console.log(`  推定ノイズ（同じ日を2つに割った差）: ±${pct(sSplit)}   n=${noiseAll.length}`)
      const parts = []
      for (const r of rows) {
        const sLag = r.p50 / K
        const d2 = sLag * sLag - (sSplit * sSplit) / 2
        parts.push(`${r.lag}日 ${d2 > 0 ? '±' + pct(Math.sqrt(d2)) : 'ノイズ以下'}`)
      }
      console.log(`  ノイズを引いた本当の変動: ${parts.join(' / ')}`)
      report.strata.push({ name: st.name, items: group.length, rows, noise: Number(median(noiseAll).toFixed(4)), noiseN: noiseAll.length })
      continue
    }
    report.strata.push({ name: st.name, items: group.length, rows })
  }

  // 「その日そもそも約定が無い」割合。鮮度の正体はこちらの可能性がある
  console.log('\n約定のあった日の割合（30日中）:')
  for (const st of strata) {
    const group = usable.filter(st.test)
    if (!group.length) continue
    const cov = group.map((it) => it.daily.size / DAYS)
    console.log(`  ${st.name}: 中央値 ${(median(cov) * 100).toFixed(0)}%`)
  }

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true })
  const out = join(OUT_DIR, 'price-drift.json')
  writeFileSync(out, JSON.stringify(report, null, 2))
  console.log(`\n→ ${out}`)
}

// ── 自己検査 ───────────────────────────────────────────────────────────

function selftest() {
  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg)
  }

  // 個数の重みが効く: 1個の 1000G より 100個の 10G が中央を決める
  assert(
    volumeMedian([
      { pricePerUnit: 10, quantity: 100 },
      { pricePerUnit: 1000, quantity: 1 },
      { pricePerUnit: 12, quantity: 1 },
    ]) === 10,
    '個数で重み付けした中央値'
  )

  // 外れ値（1G の譲渡）は落ちる
  assert(
    volumeMedian([
      { pricePerUnit: 100, quantity: 1 },
      { pricePerUnit: 1, quantity: 1 },
      { pricePerUnit: 110, quantity: 1 },
      { pricePerUnit: 105, quantity: 1 },
    ]) >= 100,
    '外れ値を落とす'
  )

  // 標本が足りなければ 0（無理に代表値を出さない）
  assert(volumeMedian([{ pricePerUnit: 100, quantity: 1 }]) === 0, '1件では代表値を出さない')

  // 日への畳み込みと HQ の分離
  const now = 1_800_000_000
  const e = (dayAgo, price, hq = false) => ({
    timestamp: now - dayAgo * 86400 - 3600,
    pricePerUnit: price,
    quantity: 1,
    hq,
  })
  const daily = dailyPrices(
    [e(0, 100), e(0, 102), e(1, 200), e(1, 204), e(1, 9999, true), e(1, 9999, true)],
    { now }
  )
  assert(daily.get(0).price === 100 || daily.get(0).price === 102, '当日の代表値')
  assert(daily.get(1).price < 1000, 'HQ が混ざっていない')

  // ズレは log 比の絶対値。倍と半分が同じ大きさになること
  const d = driftsFor(new Map([[0, { price: 200 }], [1, { price: 100 }]]), [1])
  assert(Math.abs(d.get(1)[0] - Math.log(2)) < 1e-9, '2倍のズレ')
  const d2 = driftsFor(new Map([[0, { price: 100 }], [1, { price: 200 }]]), [1])
  assert(Math.abs(d2.get(1)[0] - d.get(1)[0]) < 1e-9, '上下対称')

  // 組が無い lag は空
  assert(driftsFor(new Map([[0, { price: 100 }]]), [1]).get(1).length === 0, '組が無ければ空')

  // 分割半分: 同じ値ばかりならノイズ 0、約定が少ない日は測らない
  const same = [e(0, 100), e(0, 100), e(0, 100), e(0, 100)]
  assert(splitHalfNoise(same, { now })[0] === 0, '同値ならノイズ0')
  assert(splitHalfNoise([e(0, 100), e(0, 100)], { now }).length === 0, '4件未満は測らない')
  const spread = splitHalfNoise([e(0, 10), e(0, 10), e(0, 1000), e(0, 1000)], { now })
  assert(spread.length === 1 && spread[0] > 1, 'ばらつく日はノイズが出る')

  console.log('ok')
}

const arg = process.argv[2]
if (arg === '--selftest') selftest()
else main(arg ?? 'Meteor').catch((e) => {
  console.error(e)
  process.exit(1)
})
