#!/usr/bin/env node
//
// 「値段が高く、安定して、いろいろな人に買われ続ける製作品」を探すバッチ（アプリ外）。
//
//   node tools/steady-premium.mjs [ワールド名]            # 既定: Ramuh
//   node tools/steady-premium.mjs --top 40 --min-price 3000 Ramuh
//   node tools/steady-premium.mjs --snapshot-dir out Ramuh      # 共有データ（steady-Ramuh.json）を書く
//   node tools/steady-premium.mjs --selftest
//
// 動機: ハイランドブーツ（アイテムレベル1・原価約5,000G・売値約43,000G）のように、**性能ではなく
// 見た目などで買われていそうな品**が他にもあるかを探す。ハイランドブーツ自身は7日では「買い手12人・
// 価格ほぼ一定」に見えたが、30日では売れた日が5日で直近3日に固まっていた（だから売れた日数を見る）。
// 「見た目で買われる」ことは約定からは直接分からないので、**観測できる形**で絞る:
//   - 値段が高い（`--min-price`）が、販売個数は多くない（`--max-velocity`）
//   - 約定の価格が揃っている / 買い手が広く散らばる / 30日のうち何日も売れている（数日に固まった流行を外す）
//     / 直近7日の価格が崩れていない。**値は src/utils/steadyPick.ts の `RULES` が正本**
// 見た目候補（★）は「アイテムレベルが低く、ほかの製作の素材にもならない」品への印。**推定であって
// 装備かどうかのデータは見ていない**（家具・食材も該当しうる）。
//
// 売値・販売数はホームワールドの約定履歴から（`world` 階層だけ。aggregated は板に売れ行きが無いと
// DC や地域の値を黙って返すので、画面の判定と同じく `world` のものだけを数える）。
// 原価はホームの DC の素材の実勢。HQ の行は、レシピLvが `--eye-lv` 以下なら匠の早業で
// 品質を最大にできるので NQ 素材で見る（それより上は HQ 素材）。
// aggregated は 200 でも一部を `failedItems` で返すので、その分は取り直す（実測 2026-12-12）。
//
// 共有データ（`--snapshot-dir`）: GitHub Actions（.github/workflows/steady-data.yml）が毎日これを回し、
// **`RULES` を掛ける前**の行（1段目を通った品の約定指標と原価）を `data` ブランチへ置く。アプリは
// それを読んで閾値だけ端末側で掛ける（`src/services/steadySnapshot.ts`）。**書く前に検査し（`checkSnapshot`）、
// 取得が欠けた日の出力で前日の良いデータを上書きしない。**
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRecipes } from './craftable-share.mjs'
import { HISTORY_ENTRY_CAP } from '../src/utils/history.ts'
import {
  analyze, evaluateRow, costsOf, parseSnapshot, RULES, SCREEN, DAY, SNAPSHOT_VERSION,
} from '../src/utils/steadyPick.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = join(HERE, '.cache')
const OUT_DIR = join(HERE, '.out')
const BASE = 'https://universalis.app/api/v2'
const UA = 'ff14marcket/0.1 (personal tool)'
const DATA = 'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json'
const COSMETIC_MAX_ILVL = 10 // ★ の条件

// 判定（`RULES` / `analyze` / `rejectReason` / `evaluateRow` / `costsOf`）は src/utils/steadyPick.ts が正本。
// 製作おすすめタブの「安定・高利益」と同じ関数を使う（二重に持つと、画面とこの出力の数字がずれる）

// ── 取得 ─────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getJson(url, attempt = 1) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } })
  if (res.status >= 500 && attempt < 4) {
    await sleep(3000 * attempt) // Universalis の 504 は待てば通る
    return getJson(url, attempt + 1)
  }
  if (!res.ok) throw new Error(`${url.slice(0, 110)}…: HTTP ${res.status}`)
  return res.json()
}

function cached(name, produce) {
  mkdirSync(CACHE_DIR, { recursive: true })
  const path = join(CACHE_DIR, name)
  if (existsSync(path)) return Promise.resolve(JSON.parse(readFileSync(path, 'utf8')))
  return produce().then((d) => (writeFileSync(path, JSON.stringify(d)), d))
}

/** aggregated を取る。`failedItems` は取り直す（最大 `passes` 回）。取り直しても取れなかった品は `failed` に入れる */
async function fetchAggregated(scope, ids, marketable, passes = 5, failed = new Set()) {
  const out = new Map()
  let todo = [...new Set(ids)].filter((id) => marketable.has(id))
  for (let pass = 1; pass <= passes && todo.length; pass++) {
    const miss = []
    for (let i = 0; i < todo.length; i += 100) {
      const j = await getJson(`${BASE}/aggregated/${scope}/${todo.slice(i, i + 100).join(',')}`)
      for (const r of j.results ?? []) out.set(r.itemId, r)
      miss.push(...(j.failedItems ?? []))
    }
    console.error(`  aggregated ${scope} pass ${pass}: ${todo.length} 件 → 失敗 ${miss.length}`)
    todo = miss
    if (todo.length) await sleep(1500)
  }
  for (const id of todo) failed.add(id)
  return out
}

const pick = (f) => f?.world ?? f?.dc ?? f?.region
const avgPrice = (r) => pick(r?.nq?.averageSalePrice)?.price || pick(r?.hq?.averageSalePrice)?.price || 0

/** 素材の UniversalisItem 風の値（`calculateCraftCost` が読む4項目だけ） */
function toMat(r) {
  const avgNQ = pick(r.nq?.averageSalePrice)?.price ?? 0
  const avgHQ = pick(r.hq?.averageSalePrice)?.price ?? 0
  const minNQ = pick(r.nq?.minListing)?.price ?? 0
  const minHQ = pick(r.hq?.minListing)?.price ?? 0
  return {
    minPrice: minNQ || minHQ, minPriceNQ: minNQ, minPriceHQ: minHQ,
    averagePrice: avgNQ || avgHQ, averagePriceNQ: avgNQ, averagePriceHQ: avgHQ,
  }
}

async function fetchHistories(world, ids, days) {
  const out = new Map()
  let todo = [...ids]
  for (let pass = 1; pass <= 3 && todo.length; pass++) {
    for (let i = 0; i < todo.length; i += 10) {
      const batch = todo.slice(i, i + 10)
      try {
        const j = await getJson(
          `${BASE}/history/${world}/${batch.join(',')}?entriesWithin=${days * DAY}&entriesToReturn=${HISTORY_ENTRY_CAP}`
        )
        for (const h of batch.length === 1 ? [j] : Object.values(j.items ?? {})) out.set(h.itemID, h.entries ?? [])
      } catch (e) {
        console.error(`  history バッチ失敗: ${e.message}`)
      }
    }
    todo = todo.filter((id) => !out.has(id))
    console.error(`  history pass ${pass}: 未取得 ${todo.length}`)
  }
  return out
}

async function dcOf(world) {
  const [dcs, worlds] = await Promise.all([getJson(`${BASE}/data-centers`), getJson(`${BASE}/worlds`)])
  const id = worlds.find((w) => w.name === world)?.id
  const dc = dcs.find((d) => d.worlds.includes(id))?.name
  if (!dc) throw new Error(`ワールドが見つかりません: ${world}`)
  return dc
}

// ── 収集（判定の前まで）──────────────────────────────────────────────────────

const round = (x, digits) => Math.round(x * 10 ** digits) / 10 ** digits

/** 指標の丸め。共有データの大きさを抑える（値段は整数、比率は4桁、原価は小数2桁） */
const roundMetrics = (m) => ({
  units: m.units, trades: m.trades, median: Math.round(m.median), p10: Math.round(m.p10),
  spread: round(m.spread, 4), activeDays: m.activeDays,
  drift: m.drift === null ? null : round(m.drift, 4),
  buyers: m.buyers, topShare: round(m.topShare, 4),
})

/**
 * 1ワールドぶんを集める。**`RULES` は掛けない**（閾値は画面で動かせるので、掛ける前の行を返す）。
 * 画面（SteadyPickPanel）と同じ手順: 先頭のレシピ → 職人の品だけ → ホームの板で足切り → 素材 → 約定履歴 30日。
 * 返す `snapshot` は共有データそのもの（`parseSnapshot` を通る形）。
 */
export async function collect(world, opt = {}, log = console.error) {
  const { minVelocity, maxVelocity, minPrice } = { ...SCREEN, ...opt }
  const days = opt.days ?? 30
  const [recipes, marketableList, dc] = await Promise.all([loadRecipes(), getJson(`${BASE}/marketable`), dcOf(world)])
  const marketable = new Set(marketableList)

  // アプリと同じく「同じ完成品の先頭のレシピ」を採ってから職人の品だけに絞る
  // （職で絞ってから先頭を採ると、先頭が職人でない完成品で別のレシピを拾ってしまう）
  const index = new Map()
  const usedAsIngredient = new Map()
  for (const r of recipes) {
    const hit = index.get(r.result)
    if (hit) hit.count++
    else index.set(r.result, { recipe: r, count: 1 })
    if (r.job >= 8 && r.job <= 15) for (const i of r.ingredients) usedAsIngredient.set(i.id, (usedAsIngredient.get(i.id) ?? 0) + 1)
  }
  const targets = [...index].filter(([, v]) => v.recipe.job >= 8 && v.recipe.job <= 15)
  log(`${world}（素材は ${dc}）: 製作品 ${targets.length} 件`)

  // 1段目: ホームの板（world 階層）で、売値が高く売れ行きが多すぎない品だけ残す
  const failedHome = new Set()
  const home = await fetchAggregated(world, targets.map(([id]) => id), marketable, 5, failedHome)
  const screened = targets.filter(([id]) => {
    const r = home.get(id)
    return ['nq', 'hq'].some((q) => {
      const v = r?.[q]?.dailySaleVelocity?.world?.quantity ?? 0
      const p = r?.[q]?.averageSalePrice?.world?.price ?? 0
      return v >= minVelocity && v <= maxVelocity && p >= minPrice
    })
  })
  log(`1段目で ${screened.length} 件に絞った`)

  // 素材。価格が空で返る品は `failedItems` に入らないことがあるので、空のものだけ取り直す
  const matIds = [...new Set(screened.flatMap(([, v]) => v.recipe.ingredients.map((i) => i.id)))]
  const failedMat = new Set()
  const matRaw = await fetchAggregated(dc, matIds, marketable, 5, failedMat)
  for (let k = 0; k < 2; k++) {
    const empty = matIds.filter((id) => marketable.has(id) && !avgPrice(matRaw.get(id)))
    if (!empty.length) break
    await sleep(3000)
    for (const [id, r] of await fetchAggregated(dc, empty, marketable, 5, failedMat)) matRaw.set(id, r)
  }
  const mats = new Map([...matRaw].map(([id, r]) => [id, toMat(r)]))
  const hasPrice = (id) => !!(mats.get(id)?.averagePrice || mats.get(id)?.minPrice)

  // 2段目: 約定履歴（ホーム・直近 `days` 日）
  const hist = await fetchHistories(world, screened.map(([id]) => id), days)
  const at = Math.floor(Date.now() / 1000)

  let noCost = 0
  let noHistory = 0
  const rows = []
  for (const [id, { recipe, count }] of screened) {
    const entries = hist.get(id)
    if (!entries) { noHistory++; continue }
    if (recipe.ingredients.some((i) => !hasPrice(i.id))) { noCost++; continue }
    const { costNQ, costHQ } = costsOf(recipe, mats)
    for (const quality of ['NQ', 'HQ']) {
      const m = analyze(entries.filter((e) => e.hq === (quality === 'HQ')), { now: at, days })
      if (!m || m.median < minPrice) continue
      rows.push({
        id, quality, job: recipe.job, lvl: recipe.lvl ?? 0,
        costNQ: round(costNQ, 2), costHQ: round(costHQ, 2), other: count > 1, m: roundMetrics(m),
      })
    }
  }
  const snapshot = {
    v: SNAPSHOT_VERSION, world, dc, at, recipes: targets.length, screened: screened.length,
    noCost, noHistory, failed: failedHome.size + [...failedMat].filter((id) => !hasPrice(id)).length, rows,
  }
  return { snapshot, usedAsIngredient }
}

// ── 共有データの検査 ─────────────────────────────────────────────────────

// 取得が欠けた日（Universalis の不調など）の出力で、前日の良いデータを上書きしないための足切り。
// 実測 2026-12-12 / Ramuh: 製作品 11,342 → 1段目 338 → 427行（別の日の画面取得では1段目 393）。
// 足切りは実測の約3割（1段目）・約1割（行）で、市場の日ごとの変動では越えず、取得が壊れた日は確実に越える
export const GUARD = {
  minScreened: 100, // 1段目を通った品
  minRows: 50, // 判定前の行（品質別）
  maxNoHistoryShare: 0.2, // 約定履歴が取れなかった品 ÷ 1段目を通った品
  maxNoCostShare: 0.3, // 素材の価格が取れない品 ÷ 1段目を通った品
  maxFailedShare: 0.05, // 取り直しても取れなかった品 ÷ 製作品
}

/** 書いてよくない理由の一覧。空なら書いてよい */
export function checkSnapshot(s, guard = GUARD) {
  const why = []
  if (s.screened < guard.minScreened) why.push(`1段目を通った品が少ない（${s.screened} < ${guard.minScreened}）`)
  if (s.rows.length < guard.minRows) why.push(`行が少ない（${s.rows.length} < ${guard.minRows}）`)
  if (s.noHistory > s.screened * guard.maxNoHistoryShare) why.push(`約定履歴が取れなかった品が多い（${s.noHistory} / ${s.screened}）`)
  if (s.noCost > s.screened * guard.maxNoCostShare) why.push(`素材の価格が取れない品が多い（${s.noCost} / ${s.screened}）`)
  if (s.failed > s.recipes * guard.maxFailedShare) why.push(`価格が取れなかった品が多い（${s.failed} / ${s.recipes}）`)
  try {
    parseSnapshot(JSON.parse(JSON.stringify(s))) // アプリが読めない形なら配らない
  } catch (e) {
    why.push(e.message)
  }
  return why
}

// ── 実行 ─────────────────────────────────────────────────────────────────

const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '—')

async function printTable(snapshot, usedAsIngredient, opt) {
  const [names, ilvls] = await Promise.all([
    cached('teamcraft-names.json', () => getJson(`${DATA}/items.json`)),
    cached('teamcraft-ilvls.json', () => getJson(`${DATA}/ilvls.json`)),
  ])
  const dropped = {}
  const rows = []
  for (const r of snapshot.rows) {
    const { cost, profit, why } = evaluateRow(r, RULES, opt.eyeLv)
    if (why) { dropped[why] = (dropped[why] ?? 0) + 1; continue }
    const il = ilvls[r.id]
    const used = usedAsIngredient.get(r.id) ?? 0
    rows.push({
      id: r.id, name: names[r.id]?.ja ?? `ID:${r.id}`, quality: r.quality, job: r.job, lv: r.lvl, il, used,
      cosmetic: il !== undefined && il <= COSMETIC_MAX_ILVL && used === 0,
      median: r.m.median, p10: r.m.p10, cost: Math.round(cost), profit: Math.round(profit),
      units: r.m.units, buyers: r.m.buyers, topShare: r.m.topShare, activeDays: r.m.activeDays, drift: r.m.drift,
      monthProfit: Math.round(profit * r.m.units),
    })
  }
  rows.sort((a, b) => b.monthProfit - a.monthProfit)

  console.log(`■ ${snapshot.world} 直近${opt.days}日 / 通った ${rows.length} 行 / 落とした理由: ${JSON.stringify(dropped)}`)
  console.log('  ★=見た目候補（IL≤' + COSMETIC_MAX_ILVL + ' かつ素材にならない。推定）')
  console.log('  品名                         質  職/Lv  IL  素材用途  中央値   下位10%  原価    利益   個数  買い手 最大%  売れた日 直近/30日')
  for (const r of rows.slice(0, opt.top)) {
    console.log(
      '  ' + (r.cosmetic ? '★' : ' ') + r.name.slice(0, 22).padEnd(24) + r.quality.padEnd(3) +
      `${r.job}/${r.lv}`.padStart(6) + String(r.il ?? '?').padStart(5) + String(r.used).padStart(6) +
      fmt(r.median).padStart(9) + fmt(r.p10).padStart(9) + fmt(r.cost).padStart(8) + fmt(r.profit).padStart(8) +
      String(r.units).padStart(6) + String(r.buyers).padStart(6) + `${Math.round(r.topShare * 100)}%`.padStart(6) +
      String(r.activeDays).padStart(6) + (r.drift === null ? '   —' : r.drift.toFixed(2).padStart(7))
    )
  }
  mkdirSync(OUT_DIR, { recursive: true })
  writeFileSync(
    join(OUT_DIR, `steady-premium-${snapshot.world}.json`),
    JSON.stringify({ at: snapshot.at, opt, rules: RULES, dropped, rows }, null, 1)
  )
}

async function main(argv) {
  const opt = { top: 30, ...SCREEN, eyeLv: 90, days: 30 }
  const worlds = []
  let snapshotDir = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--top') opt.top = Number(argv[++i])
    else if (a === '--min-price') opt.minPrice = Number(argv[++i])
    else if (a === '--max-velocity') opt.maxVelocity = Number(argv[++i])
    else if (a === '--min-velocity') opt.minVelocity = Number(argv[++i])
    else if (a === '--eye-lv') opt.eyeLv = Number(argv[++i])
    else if (a === '--snapshot-dir') snapshotDir = argv[++i]
    else if (!a.startsWith('-')) worlds.push(a)
  }
  if (!worlds.length) worlds.push('Ramuh')
  // 共有データを書くときは表を出さない（名前の取得も要らない）。`--top` を明示したときだけ出す
  if (snapshotDir && !argv.includes('--top')) opt.top = 0
  // 共有データは既定の足切りで集める。変えると、アプリ側が前提にしている母集団と食い違う
  if (snapshotDir && ['--min-price', '--max-velocity', '--min-velocity'].some((f) => argv.includes(f))) {
    throw new Error('--snapshot-dir と足切りの指定（--min-price 等）は併用できません（共有データの母集団が変わります）')
  }

  let bad = 0
  for (const world of worlds) {
    const { snapshot, usedAsIngredient } = await collect(world, opt)
    console.error(
      `${world}: 行 ${snapshot.rows.length} / 1段目 ${snapshot.screened} / 素材なし ${snapshot.noCost} / ` +
      `履歴なし ${snapshot.noHistory} / 価格失敗 ${snapshot.failed}`
    )
    if (opt.top > 0) await printTable(snapshot, usedAsIngredient, opt)
    if (!snapshotDir) continue
    const why = checkSnapshot(snapshot)
    if (why.length) {
      bad++
      console.error(`✗ ${world}: 共有データを書きません\n  - ${why.join('\n  - ')}`)
      continue
    }
    mkdirSync(snapshotDir, { recursive: true })
    const path = join(snapshotDir, `steady-${world}.json`)
    writeFileSync(path, JSON.stringify(snapshot))
    console.error(`✓ ${path}（${Math.round(JSON.stringify(snapshot).length / 1024)} KB）`)
  }
  if (bad) process.exitCode = 1 // 1ワールドでも欠ければ失敗にする（CI が公開を止める）
}

// ── 自己検査 ─────────────────────────────────────────────────────────────
// 判定ロジックの検査は src/utils/steadyPick.test.mjs が持つ（ここには写さない）。
// ここで検査するのは、共有データを書いてよいかの足切りだけ

async function selftest() {
  await import('../src/utils/steadyPick.test.mjs')
  const assert = (await import('node:assert/strict')).default
  const m = { units: 12, trades: 12, median: 5000, p10: 4900, spread: 0.98, activeDays: 12, drift: 1, buyers: 12, topShare: 0.1 }
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, quality: 'HQ', job: 9, lvl: 80, costNQ: 100, costHQ: 200, other: false, m }))
  const ok = { v: SNAPSHOT_VERSION, world: 'Ramuh', dc: 'Mana', at: 1_700_000_000, recipes: 11000, screened: 400, noCost: 3, noHistory: 2, failed: 4, rows }
  assert.deepEqual(checkSnapshot(ok), [], '正常な出力は書いてよい')
  assert.equal(checkSnapshot({ ...ok, screened: 20 }).length, 1, '1段目が少なければ止める')
  assert.equal(checkSnapshot({ ...ok, rows: rows.slice(0, 10) }).length, 1, '行が少なければ止める')
  assert.equal(checkSnapshot({ ...ok, noHistory: 200 }).length, 1, '履歴が取れていなければ止める')
  assert.equal(checkSnapshot({ ...ok, noCost: 300 }).length, 1, '素材の価格が取れていなければ止める')
  assert.equal(checkSnapshot({ ...ok, failed: 900 }).length, 1, '価格の取得失敗が多ければ止める')
  assert.ok(checkSnapshot({ ...ok, rows: [{ ...rows[0], quality: 'XX' }, ...rows] }).length >= 1, 'アプリが読めない形は配らない')
  // 丸めても検査を通る（共有データの形のまま）
  assert.deepEqual(roundMetrics({ ...m, median: 5000.4, spread: 0.123456, drift: null, topShare: 1 / 3 }).drift, null)
  assert.equal(roundMetrics({ ...m, spread: 0.123456 }).spread, 0.1235)
  console.log('ok (steady-premium)')
}

if (process.argv.includes('--selftest')) {
  await selftest()
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
