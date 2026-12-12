#!/usr/bin/env node
//
// 「値段が高く、安定して、いろいろな人に買われ続ける製作品」を探すバッチ（アプリ外）。
//
//   node tools/steady-premium.mjs [ワールド名]            # 既定: Ramuh
//   node tools/steady-premium.mjs --top 40 --min-price 3000 Ramuh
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
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRecipes } from './craftable-share.mjs'
import { SALE_TAX } from '../src/utils/craftPick.ts'
import { analyze, rejectReason, costFor, RULES, SCREEN, DAY } from '../src/utils/steadyPick.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = join(HERE, '.cache')
const OUT_DIR = join(HERE, '.out')
const BASE = 'https://universalis.app/api/v2'
const UA = 'ff14marcket/0.1 (personal tool)'
const DATA = 'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json'
const COSMETIC_MAX_ILVL = 10 // ★ の条件

// 判定（`RULES` / `analyze` / `rejectReason` / `costFor`）は src/utils/steadyPick.ts が正本。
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

/** aggregated を取る。`failedItems` は取り直す（最大 `passes` 回） */
async function fetchAggregated(scope, ids, marketable, passes = 5) {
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
          `${BASE}/history/${world}/${batch.join(',')}?entriesWithin=${days * DAY}&entriesToReturn=5000`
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

// ── 実行 ─────────────────────────────────────────────────────────────────

const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '—')

async function main(argv) {
  const opt = { top: 30, ...SCREEN, eyeLv: 90, days: 30 }
  let world = 'Ramuh'
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--top') opt.top = Number(argv[++i])
    else if (a === '--min-price') opt.minPrice = Number(argv[++i])
    else if (a === '--max-velocity') opt.maxVelocity = Number(argv[++i])
    else if (a === '--min-velocity') opt.minVelocity = Number(argv[++i])
    else if (a === '--eye-lv') opt.eyeLv = Number(argv[++i])
    else if (!a.startsWith('-')) world = a
  }

  const [recipes, names, ilvls, marketableList, dc] = await Promise.all([
    loadRecipes(),
    cached('teamcraft-names.json', () => getJson(`${DATA}/items.json`)),
    cached('teamcraft-ilvls.json', () => getJson(`${DATA}/ilvls.json`)),
    getJson(`${BASE}/marketable`),
    dcOf(world),
  ])
  const marketable = new Set(marketableList)
  const first = new Map() // アプリと同じく、同じ完成品の先頭のレシピ
  const usedAsIngredient = new Map()
  for (const r of recipes) {
    if (r.job < 8 || r.job > 15) continue
    if (!first.has(r.result)) first.set(r.result, r)
    for (const i of r.ingredients) usedAsIngredient.set(i.id, (usedAsIngredient.get(i.id) ?? 0) + 1)
  }
  console.error(`${world}（素材は ${dc}）: 製作品 ${first.size} 件`)

  // 1段目: ホームの板（world 階層）で、売値が高く売れ行きが多すぎない品だけ残す
  const home = await fetchAggregated(world, [...first.keys()], marketable)
  const screened = []
  for (const [id, r] of home) {
    const quals = ['nq', 'hq'].filter((q) => {
      const v = r[q]?.dailySaleVelocity?.world?.quantity ?? 0
      const p = r[q]?.averageSalePrice?.world?.price ?? 0
      return v >= opt.minVelocity && v <= opt.maxVelocity && p >= opt.minPrice
    })
    if (quals.length) screened.push(id)
  }
  console.error(`1段目で ${screened.length} 件に絞った`)

  // 素材。価格が空で返る品は `failedItems` に入らないことがあるので、空のものだけ取り直す
  const matIds = [...new Set(screened.flatMap((id) => first.get(id).ingredients.map((i) => i.id)))]
  const matRaw = await fetchAggregated(dc, matIds, marketable)
  for (let k = 0; k < 2; k++) {
    const empty = matIds.filter((id) => marketable.has(id) && !avgPrice(matRaw.get(id)))
    if (!empty.length) break
    await sleep(3000)
    for (const [id, r] of await fetchAggregated(dc, empty, marketable)) matRaw.set(id, r)
  }
  const mats = new Map([...matRaw].map(([id, r]) => [id, toMat(r)]))

  // 2段目: 約定履歴（ホーム・直近 `days` 日）
  const hist = await fetchHistories(world, screened, opt.days)
  const now = Math.floor(Date.now() / 1000)

  const dropped = {}
  const rows = []
  for (const id of screened) {
    const recipe = first.get(id)
    if (recipe.ingredients.some((i) => !(mats.get(i.id)?.averagePrice || mats.get(i.id)?.minPrice))) {
      dropped.noCost = (dropped.noCost ?? 0) + 1
      continue
    }
    for (const quality of ['NQ', 'HQ']) {
      const es = (hist.get(id) ?? []).filter((e) => e.hq === (quality === 'HQ'))
      const m = analyze(es, { now, days: opt.days })
      if (!m || m.median < opt.minPrice) continue
      const cost = costFor(recipe, mats, quality, opt.eyeLv)
      const profit = m.median * (1 - SALE_TAX) - cost
      const why = rejectReason(m, profit)
      if (why) { dropped[why] = (dropped[why] ?? 0) + 1; continue }
      const il = ilvls[id]
      const used = usedAsIngredient.get(id) ?? 0
      rows.push({
        id, name: names[id]?.ja ?? `ID:${id}`, quality, job: recipe.job, lv: recipe.lvl, il, used,
        cosmetic: il !== undefined && il <= COSMETIC_MAX_ILVL && used === 0,
        median: m.median, p10: m.p10, cost: Math.round(cost), profit: Math.round(profit),
        units: m.units, buyers: m.buyers, topShare: m.topShare, activeDays: m.activeDays, drift: m.drift,
        monthProfit: Math.round(profit * m.units),
      })
    }
  }
  rows.sort((a, b) => b.monthProfit - a.monthProfit)

  console.log(`■ ${world} 直近${opt.days}日 / 通った ${rows.length} 行 / 落とした理由: ${JSON.stringify(dropped)}`)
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
  writeFileSync(join(OUT_DIR, `steady-premium-${world}.json`), JSON.stringify({ at: now, opt, rules: RULES, dropped, rows }, null, 1))
}

// ── 自己検査 ─────────────────────────────────────────────────────────────
// 判定ロジックの検査は src/utils/steadyPick.test.mjs が持つ（ここには写さない）

if (process.argv.includes('--selftest')) {
  await import('../src/utils/steadyPick.test.mjs')
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
