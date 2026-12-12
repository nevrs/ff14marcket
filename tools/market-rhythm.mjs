#!/usr/bin/env node
//
// 市場の「リズム」を測るバッチ。時間帯・曜日で取引がどれだけ増減するかの係数を出す。
//
//   node tools/market-rhythm.mjs                 # 日本4DC
//   node tools/market-rhythm.mjs Meteor          # DC を指定
//   node tools/market-rhythm.mjs --selftest
//
// 出力: tools/.out/market-rhythm.json（gitignore 済み）と標準出力のグラフ
//
// ── 何のために測るのか ──────────────────────────────────────────────────
// アプリは価格の古さを「N時間前」で出しているが、**同じ6時間でも中身が違う**。
// 深夜の6時間はほとんど取引が無く、夕方の6時間には倍以上通る。
// 「経過時間」を「実効経過（その間にどれだけ市場が動いたか）」に直すための係数がここで出る。
//
// ── 数え方の注意 ────────────────────────────────────────────────────────
// **個数ではなく取引回数で数える。** 個数だと1件の大口（クリスタル9,999個等）が
// 時間帯ひとつを丸ごと支配する。実測で個数集計は14時に1,200個の山を作ったが、
// 回数で数え直すと消えた。
//
// **この曲線は「取引が起きた時刻」そのものではない。** Universalis の履歴は
// プラグイン利用者の送信なので、「板を開いた人が多い時刻」が混ざる。
// ただし**どちらもプレイ時間に連動する**ので、「深夜は市場が動いていない」という
// 結論の向きは変わらない。係数を絶対値として使わず、相対の重みとして使うこと。
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, '.out')
const CACHE_DIR = join(HERE, '.cache')
const BASE = 'https://universalis.app/api/v2'

const JP_DCS = ['Elemental', 'Gaia', 'Mana', 'Meteor']
const DAYS = 30 // 曜日を見るには最低これくらい要る（7日だと1曜日1標本）
const SAMPLE = 15 // 履歴を取るアイテム数。1件 1〜10MB / 2〜10秒かかるので欲張らない

/** 約定を時間帯（JST の 0〜23時）と曜日（0=日）で数える。返すのは回数 */
export function tally(entries, hourly = new Array(24).fill(0), daily = new Array(7).fill(0)) {
  for (const e of entries) {
    const d = new Date(e.timestamp * 1000)
    hourly[d.getHours()]++
    daily[d.getDay()]++
  }
  return { hourly, daily }
}

/** 回数の配列を「平均を1とした係数」に直す */
export function toFactors(counts) {
  const total = counts.reduce((s, n) => s + n, 0)
  if (!total) return counts.map(() => 0)
  const avg = total / counts.length
  return counts.map((n) => Number((n / avg).toFixed(3)))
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

/** その DC でよく売れているアイテムを選ぶ。履歴が薄いものを引くと標本にならない */
async function pickLiquid(dc, ids) {
  const rows = []
  for (let i = 0; i < ids.length; i += 100) {
    const r = await getJSON(`${BASE}/aggregated/${dc}/${ids.slice(i, i + 100).join(',')}`)
    for (const a of r.results ?? []) {
      const v = a.nq?.dailySaleVelocity
      rows.push({ id: a.itemId, vel: (v?.dc ?? v?.world ?? v?.region)?.quantity ?? 0 })
    }
  }
  return rows.sort((a, b) => b.vel - a.vel).slice(0, SAMPLE).map((r) => r.id)
}

function bar(factor, width = 34) {
  return '#'.repeat(Math.max(Math.round(factor * width * 0.6), 0))
}

function selftest() {
  const at = (day, hour) => Math.floor(new Date(2026, 7, 16 + day, hour, 0).getTime() / 1000)
  // 日曜0時に3件、月曜13時に1件
  const { hourly, daily } = tally([
    { timestamp: at(0, 0) }, { timestamp: at(0, 0) }, { timestamp: at(0, 0) },
    { timestamp: at(1, 13) },
  ])
  assert(hourly[0] === 3 && hourly[13] === 1, `時間帯: ${hourly[0]}/${hourly[13]}`)
  assert(daily[0] === 3 && daily[1] === 1, `曜日: ${daily[0]}/${daily[1]}`)
  // 係数は平均を1にする。全部同じなら全部1
  assert(toFactors([2, 2, 2, 2]).every((f) => f === 1), '一様なら全部1')
  assert(toFactors([3, 1])[0] === 1.5 && toFactors([3, 1])[1] === 0.5, '平均を1にすること')
  assert(toFactors([0, 0]).every((f) => f === 0), '全部0なら0（0除算しない）')
  // **個数ではなく回数**。大口1件が時間帯を支配しないことの確認
  const { hourly: h2 } = tally([{ timestamp: at(0, 5) }])
  assert(h2[5] === 1, '1件は1として数える（個数を見ない）')
  console.log('ok')
}

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
}

if (process.argv.includes('--selftest')) {
  selftest()
} else {
  const dcs = process.argv.slice(2).filter((a) => !a.startsWith('-'))
  const targets = dcs.length ? dcs : JP_DCS
  // 母集団は収集品の素材（アプリに同梱済み）。クラフト材は取引が active で偏りが小さい
  const crafts = JSON.parse(readFileSync(join(HERE, '..', 'src', 'data', 'collectable-crafts.json'), 'utf8'))
  const ids = [...new Set(Object.values(crafts).flat().flatMap((c) => c.g.map(([i]) => i)))]

  const out = {}
  for (const dc of targets) {
    const picked = await cached(`rhythm-liquid-${dc}.json`, () => pickLiquid(dc, ids))
    const hourly = new Array(24).fill(0)
    const daily = new Array(7).fill(0)
    let trades = 0
    for (const id of picked) {
      try {
        const h = await getJSON(`${BASE}/history/${dc}/${id}?entriesWithin=${DAYS * 86400}&entriesToReturn=99999`)
        tally(h.entries ?? [], hourly, daily)
        trades += (h.entries ?? []).length
      } catch {
        // 履歴は重い。落ちた分は捨てて残りで測る
      }
    }
    out[dc] = { trades, items: picked.length, hourly: toFactors(hourly), daily: toFactors(daily) }
    console.log(`\n=== ${dc} — ${picked.length}アイテム / ${DAYS}日 / 取引 ${trades.toLocaleString()}件 ===`)
    const hf = out[dc].hourly
    for (let h = 0; h < 24; h++) console.log(`  ${String(h).padStart(2)}時 ${hf[h].toFixed(2).padStart(5)} ${bar(hf[h])}`)
    const names = ['日', '月', '火', '水', '木', '金', '土']
    const df = out[dc].daily
    for (let i = 0; i < 7; i++) console.log(`  ${names[i]}曜 ${df[i].toFixed(2).padStart(5)} ${bar(df[i])}`)
  }

  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(join(OUT_DIR, 'market-rhythm.json'), JSON.stringify(out, null, 1))
  console.log(`\n→ ${join(OUT_DIR, 'market-rhythm.json')}（DC別の生データ）`)

  // **アプリが使うのは DC 平均のほう。** 4DC で形がほぼ一致する（曜日のばらつきは 0.03〜0.15）
  // ので、DC ごとに持つ意味がない。1組だけ同梱する
  const measured = Object.keys(out)
  const avg = (key, i) => Number((measured.reduce((s, d) => s + out[d][key][i], 0) / measured.length).toFixed(3))
  const bundled = {
    measuredAt: new Date().toISOString(),
    dcs: measured,
    days: DAYS,
    trades: measured.reduce((s, d) => s + out[d].trades, 0),
    hourly: [...Array(24)].map((_, h) => avg('hourly', h)),
    daily: [...Array(7)].map((_, i) => avg('daily', i)),
  }
  // **アプリには JSON を同梱せず、この出力を `src/utils/freshness.ts` に貼る。**
  // 検査が Node から素の ESM でそのファイルを読むので、JSON の import は使えない
  console.log('\n── src/utils/freshness.ts に貼る ──')
  console.log(`// 測定: ${measured.join(' / ')} / ${DAYS}日 / ${bundled.trades.toLocaleString()}件の取引回数（${new Date().toISOString().slice(0, 10)}）`)
  console.log('const HOURLY = [')
  for (let h = 0; h < 24; h += 8)
    console.log('  ' + bundled.hourly.slice(h, h + 8).join(', ') + `, // ${h}〜${h + 7}時`)
  console.log(']')
  console.log(`const DAILY = [${bundled.daily.join(', ')}] // 日〜土`)
}
