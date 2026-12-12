#!/usr/bin/env node
//
// 長期間ずっと売買が成立しているアイテムを探すバッチ。
//
//   node tools/stable-items.mjs            # 収集して2種類のランキングを出す
//   node tools/stable-items.mjs --selftest # 集計ロジックの自己検査だけ
//
// 環境変数: SCOPE=Meteor MONTHS=24 TOP=300 MIN_PRICE=500 MIN_VELOCITY=1
//
// ── なぜ段構えなのか（実測）──────────────────────────────────────────────
// 履歴は1アイテムで 1〜10MB / 2〜10秒かかる。全16,843件を総当たりすると
// 約65GB・23時間になって現実的でない。そこで
//   1段目: aggregated（100件/リクエスト）で全件をふるいにかけ、
//          日次ギル流量（販売個数 × 平均取引価格）の上位だけ残す
//   2段目: 残ったものにだけ長期履歴を取り、月次で集計する
// という順にする。TOP=300 なら 2段目は概ね 30〜40 分。
//
// ── なぜ月次中央値なのか ──────────────────────────────────────────────
// 生の約定価格には 1G の譲渡や投げ売りが混ざる（CLAUDE.md がチャートで
// 外れ値を落としているのと同じ理由）。月ごとに中央値を取ってから、その
// 中央値の散らばりを見る。パッチでの一段跳ねは maxMoM が拾う。
//
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = join(HERE, '.cache')
const BASE = 'https://universalis.app/api/v2'
const NAMES_URL =
  'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json/items.json'

const cfg = {
  scope: process.env.SCOPE ?? 'Meteor',
  months: Number(process.env.MONTHS ?? 24),
  top: Number(process.env.TOP ?? 300),
  minPrice: Number(process.env.MIN_PRICE ?? 500),
  minVelocity: Number(process.env.MIN_VELOCITY ?? 1),
}

// ── 集計（純関数。self-test はここだけを見る）─────────────────────────────

export function median(nums) {
  if (!nums.length) return 0
  const s = [...nums].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** UTC の年月キー。ローカル時刻を使うと実行環境で境界がずれる */
export function monthKey(tsSec) {
  const d = new Date(tsSec * 1000)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/**
 * 約定履歴を月次に畳んで安定性の指標を出す。
 * hq を指定すると HQ / NQ を分けて見る（同じ ID でも別の市場なので混ぜない）。
 */
export function summarize(entries, { months, hq = null, now = Date.now() / 1000 }) {
  const from = now - months * 30.44 * 86400
  const buckets = new Map() // 年月 → { prices[], qty }

  for (const e of entries) {
    if (e.timestamp < from) continue
    if (hq !== null && Boolean(e.hq) !== hq) continue
    if (!(e.pricePerUnit > 0)) continue
    const k = monthKey(e.timestamp)
    const b = buckets.get(k) ?? { prices: [], qty: 0, count: 0 }
    b.prices.push(e.pricePerUnit)
    b.qty += e.quantity || 1
    b.count++
    buckets.set(k, b)
  }

  const keys = [...buckets.keys()].sort()
  if (!keys.length) {
    return { monthsCovered: 0, monthsExpected: months, cv: null, maxMoM: null,
             minMonthlyGil: 0, minMonthlyCount: 0, medianPrice: 0, totalCount: 0 }
  }

  const medians = keys.map((k) => median(buckets.get(k).prices))
  const mean = medians.reduce((a, b) => a + b, 0) / medians.length
  const variance = medians.reduce((a, b) => a + (b - mean) ** 2, 0) / medians.length
  const cv = mean > 0 ? Math.sqrt(variance) / mean : null

  // 月をまたぐ一段の跳ね。CV は緩やかな変化に鈍いので別に見る
  let maxMoM = 0
  for (let i = 1; i < medians.length; i++) {
    if (medians[i - 1] > 0) {
      maxMoM = Math.max(maxMoM, Math.abs(medians[i] / medians[i - 1] - 1))
    }
  }

  // 「最低でも毎月これだけは流れている」量。収入源としてはこれが効く
  const monthlyGil = keys.map((k, i) => buckets.get(k).qty * medians[i])
  const monthlyCount = keys.map((k) => buckets.get(k).count)

  return {
    monthsCovered: keys.length,
    monthsExpected: months,
    cv,
    maxMoM,
    minMonthlyGil: Math.min(...monthlyGil),
    minMonthlyCount: Math.min(...monthlyCount),
    medianPrice: median(medians),
    totalCount: monthlyCount.reduce((a, b) => a + b, 0),
  }
}

// ── ここから下は取得と出力 ────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getJSON(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url)
      if (res.ok) return res.json()
      if (res.status === 404) return null
      throw new Error(`HTTP ${res.status}`)
    } catch (e) {
      if (i === tries - 1) throw e
      await sleep(2000 * (i + 1)) // Universalis が詰まっているときは素直に待つ
    }
  }
}

function cached(name, produce) {
  mkdirSync(CACHE_DIR, { recursive: true })
  const path = join(CACHE_DIR, name)
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
  return produce().then((data) => {
    writeFileSync(path, JSON.stringify(data))
    return data
  })
}

async function stage1Screen() {
  const [marketable, names] = await Promise.all([
    getJSON(`${BASE}/marketable`),
    cached('teamcraft-names.json', () => getJSON(NAMES_URL)),
  ])

  const rows = []
  const pick = (f) => f?.world ?? f?.dc ?? f?.region
  console.log(`1段目: ${marketable.length} 件を aggregated でふるいにかける`)

  for (let i = 0; i < marketable.length; i += 100) {
    const batch = marketable.slice(i, i + 100)
    const j = await getJSON(`${BASE}/aggregated/${cfg.scope}/${batch.join(',')}`)
    for (const r of j?.results ?? []) {
      const velocity = pick(r.nq?.dailySaleVelocity)?.quantity ?? 0
      const price = pick(r.nq?.averageSalePrice)?.price ?? 0
      if (velocity < cfg.minVelocity || price < cfg.minPrice) continue
      rows.push({ id: r.itemId, name: names[r.itemId]?.ja ?? `ID:${r.itemId}`,
                  velocity, price, dailyGil: velocity * price })
    }
    process.stdout.write(`\r  ${Math.min(i + 100, marketable.length)}/${marketable.length}`)
  }

  rows.sort((a, b) => b.dailyGil - a.dailyGil)
  console.log(`\n  条件を満たした ${rows.length} 件のうち上位 ${cfg.top} 件を精査する`)
  return rows.slice(0, cfg.top)
}

async function stage2History(candidates) {
  const path = join(CACHE_DIR, `metrics-${cfg.scope}-${cfg.months}m.json`)
  const done = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const within = Math.round(cfg.months * 30.44 * 86400)

  console.log(`2段目: ${cfg.months}ヶ月の履歴を取る（済 ${Object.keys(done).length} 件は飛ばす）`)
  for (const [n, c] of candidates.entries()) {
    if (done[c.id]) continue
    // entriesWithin を省くと約7日分しか返らない。必ず渡すこと
    const j = await getJSON(
      `${BASE}/history/${cfg.scope}/${c.id}?entriesWithin=${within}&entriesToReturn=99999`
    )
    const entries = j?.entries ?? []
    done[c.id] = {
      ...c,
      nq: summarize(entries, { months: cfg.months, hq: false }),
      hq: summarize(entries, { months: cfg.months, hq: true }),
    }
    writeFileSync(path, JSON.stringify(done)) // 途中で止めても再開できるように毎回書く
    process.stdout.write(`\r  ${n + 1}/${candidates.length}  ${c.name}          `)
    await sleep(250) // Universalis への礼儀
  }
  console.log()
  return Object.values(done)
}

const gil = (n) => Math.round(n).toLocaleString('ja-JP')
const pct = (n) => (n === null ? '—' : (n * 100).toFixed(1) + '%')

// 継続しているだけでは「安定」ではない。実測で、月次中央値が 2G と 400万G の間を
// 行き来する（CV 121%・最大月次変動 3028%）操作された銘柄が継続条件だけは満たして
// 上位に紛れ込んだ。両方のランキングで値動きの上限を設ける。
const INCOME_MAX_CV = 0.35 // 収入源: ある程度の変動は許すが、乱高下は落とす
const BENCH_MAX_CV = 0.25 // 基準銘柄: より厳しく
const BENCH_MAX_MOM = 0.5 // 一段跳ねが 50% を超えるものは基準にならない
const BENCH_MIN_COUNT = 10 // 薄商いも基準にならない

function report(rows) {
  // 全期間で1ヶ月も欠けていないものだけを土俵に乗せる
  const full = rows.filter((r) => r.nq.monthsCovered >= cfg.months - 1 && r.nq.minMonthlyCount > 0)
  console.log(`\n継続条件を満たした: ${full.length} / ${rows.length} 件\n`)

  const show = (title, list, cols) => {
    console.log(`■ ${title}`)
    console.log(cols.header)
    for (const r of list.slice(0, 25)) console.log(cols.row(r))
    console.log()
  }

  show(
    `安定収入源（毎月これだけは確実に流れている、の多い順 / CV≤${INCOME_MAX_CV}）`,
    full
      .filter((r) => r.nq.cv !== null && r.nq.cv <= INCOME_MAX_CV)
      .sort((a, b) => b.nq.minMonthlyGil - a.nq.minMonthlyGil),
    {
      header: '  最低月商        中央値      CV     最大月次変動  アイテム',
      row: (r) =>
        `  ${gil(r.nq.minMonthlyGil).padStart(12)}  ${gil(r.nq.medianPrice).padStart(9)}  ` +
        `${pct(r.nq.cv).padStart(6)}  ${pct(r.nq.maxMoM).padStart(11)}  ${r.name}`,
    }
  )

  show(
    '相場の基準銘柄（月次中央値のブレが小さい順）',
    full
      .filter(
        (r) =>
          r.nq.minMonthlyCount >= BENCH_MIN_COUNT &&
          r.nq.cv !== null &&
          r.nq.cv <= BENCH_MAX_CV &&
          r.nq.maxMoM <= BENCH_MAX_MOM
      )
      .sort((a, b) => a.nq.cv - b.nq.cv),
    {
      header: '  CV      最大月次変動  中央値      最低月取引数  アイテム',
      row: (r) =>
        `  ${pct(r.nq.cv).padStart(6)}  ${pct(r.nq.maxMoM).padStart(11)}  ` +
        `${gil(r.nq.medianPrice).padStart(9)}  ${String(r.nq.minMonthlyCount).padStart(12)}  ${r.name}`,
    }
  )

  const csv = join(CACHE_DIR, `stable-items-${cfg.scope}.csv`)
  writeFileSync(
    csv,
    'id,name,medianPrice,cv,maxMoM,minMonthlyGil,minMonthlyCount,monthsCovered,dailyGil\n' +
      full
        .map((r) =>
          [r.id, `"${r.name}"`, Math.round(r.nq.medianPrice), r.nq.cv?.toFixed(4) ?? '',
           r.nq.maxMoM?.toFixed(4) ?? '', Math.round(r.nq.minMonthlyGil),
           r.nq.minMonthlyCount, r.nq.monthsCovered, Math.round(r.dailyGil)].join(',')
        )
        .join('\n')
  )
  console.log(`全件CSV: ${csv}`)
}

function selftest() {
  const assert = (cond, msg) => {
    if (!cond) throw new Error('self-test 失敗: ' + msg)
  }
  const now = Date.UTC(2026, 0, 15) / 1000
  const mk = (monthsAgo, price, hq = false, quantity = 1) => ({
    timestamp: now - monthsAgo * 30.44 * 86400, pricePerUnit: price, hq, quantity,
  })

  assert(median([3, 1, 2]) === 2, 'median 奇数')
  assert(median([4, 1, 2, 3]) === 2.5, 'median 偶数')
  assert(median([]) === 0, 'median 空')

  // 値動きゼロ・毎月成立 → CV も maxMoM も 0
  const flat = []
  for (let m = 0; m < 3; m++) for (let i = 0; i < 5; i++) flat.push(mk(m, 100))
  const f = summarize(flat, { months: 3, hq: false, now })
  assert(f.monthsCovered === 3, `flat の月数 ${f.monthsCovered}`)
  assert(f.cv === 0, `flat の CV ${f.cv}`)
  assert(f.maxMoM === 0, `flat の maxMoM ${f.maxMoM}`)
  assert(f.minMonthlyCount === 5, `flat の最低取引数 ${f.minMonthlyCount}`)
  assert(f.minMonthlyGil === 500, `flat の最低月商 ${f.minMonthlyGil}`)

  // 1Gの投げ売りが1件混ざっても中央値は動かない（外れ値耐性）
  const withOutlier = [...flat, mk(0, 1)]
  assert(summarize(withOutlier, { months: 3, hq: false, now }).medianPrice === 100, '外れ値耐性')

  // 一段跳ね（100 → 200）は maxMoM が拾う
  const step = []
  for (let i = 0; i < 5; i++) step.push(mk(1, 100), mk(0, 200))
  const s = summarize(step, { months: 2, hq: false, now })
  assert(Math.abs(s.maxMoM - 1) < 1e-9, `段差 maxMoM ${s.maxMoM}`)

  // HQ と NQ は混ぜない
  const mixed = [mk(0, 100, false), mk(0, 100, false), mk(0, 900, true)]
  assert(summarize(mixed, { months: 1, hq: false, now }).medianPrice === 100, 'NQ 抽出')
  assert(summarize(mixed, { months: 1, hq: true, now }).medianPrice === 900, 'HQ 抽出')

  // 窓の外は数えない
  assert(summarize([mk(10, 100)], { months: 3, hq: false, now }).monthsCovered === 0, '窓外の除外')

  console.log('ok')
}

if (process.argv.includes('--selftest')) {
  selftest()
} else {
  const candidates = await stage1Screen()
  const rows = await stage2History(candidates)
  report(rows)
}
