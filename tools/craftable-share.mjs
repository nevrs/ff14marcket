#!/usr/bin/env node
//
// 「取引高ランキングの上位に、製作できる品はどれだけ残るか」を測るバッチ（アプリ外）。
//
//   node tools/craftable-share.mjs [ワールド名...]   # 既定: Ramuh
//   node tools/craftable-share.mjs --selftest
//
// 目的: 「取引高が高く、製作益の高いアイテムを探す」機能の母集団を
//   A) marketshare（取引高ランキング）→ レシピのある品だけ残す
//   B) craftsim（製作に絞った候補）
// のどちらにするかを決める材料。A が成り立つには、上位に製作品が十分残らなければならない。
//
// 測るのは**件数と割合だけ**。価格・利益はここでは見ない（それは母集団が決まってからの話）。
// 出所の二重化を避けるため、アプリと同じ条件（`src/services/marketshare.ts` の定数）で取る。
// **条件を変えたいときは、ここではなくあちらが正本**。ここにある `PROBES` は
// 「条件を緩めたら母集団が増えるか」を見るための測定専用で、アプリの条件ではない。
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CACHE_DIR = join(HERE, '.cache')
const RECIPES_URL =
  'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json/recipes.json'
const API = 'https://api.saddlebagexchange.com/api/ffxivmarketshare'
const UA = 'ff14marcket/0.1 (personal tool)'

// アプリの条件（marketshare.ts と同じ）。これが基準線
export const APP = { time_period: 168, sales_amount: 2, average_price: 100, sort_by: 'marketValue' }
// 条件を緩めたら母集団が増えるか。応答が約200行で頭打ちかどうかを見る。
// **API が受ける範囲は決まっている**（実測 2026-12-06）: 平均価格は 10G 以上、期間は 168時間以内。
// 外れると 200 で `{"exception": "..."}` が返る（HTTP エラーではない）ので、`fetchRows` が理由ごと投げる
const PROBES = [
  { label: 'アプリと同じ', ...APP },
  { label: '販売1件以上', ...APP, sales_amount: 1 },
  { label: '平均10G以上', ...APP, average_price: 10 },
  { label: '期間72時間', ...APP, time_period: 72 },
  { label: '販売数順', ...APP, sort_by: 'quantitySold' },
]
const CUTS = [50, 100, 200] // 上位N件での残り方

/**
 * rows: marketshare の行（itemID は文字列で来る）、recipes: Teamcraft のレシピ。
 * 完成品IDでレシピを引き、上位N件ごとに「製作品の数」を数える。
 */
export function measure(rows, recipes) {
  const perResult = new Map()
  for (const r of recipes) perResult.set(r.result, (perResult.get(r.result) ?? 0) + 1)

  const flags = rows.map((r) => perResult.has(Number(r.itemID)))
  const multi = rows.filter((r) => (perResult.get(Number(r.itemID)) ?? 0) > 1).length
  const cuts = {}
  for (const n of CUTS) {
    const top = flags.slice(0, n)
    cuts[n] = { of: top.length, craftable: top.filter(Boolean).length }
  }
  return {
    total: rows.length,
    craftable: flags.filter(Boolean).length,
    multiRecipe: multi, // 同じ完成品に複数レシピ。アプリは先頭の1件しか見ない
    cuts,
    names: rows.filter((_, i) => flags[i]).map((r) => r.name),
  }
}

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
}

function selftest() {
  const recipes = [
    { result: 10 }, { result: 20 }, { result: 20 }, // 20 は複数レシピ
  ]
  const rows = [
    { itemID: '10', name: 'a' }, // 製作品
    { itemID: '99', name: 'b' }, // 製作品ではない（itemID は文字列で来る）
    { itemID: '20', name: 'c' }, // 製作品・複数レシピ
  ]
  const m = measure(rows, recipes)
  assert(m.total === 3, '総数')
  assert(m.craftable === 2, `製作品は2件: ${m.craftable}`)
  assert(m.multiRecipe === 1, '複数レシピは1件')
  assert(m.cuts[50].of === 3 && m.cuts[50].craftable === 2, '上位N件が総数を超えても壊れない')
  assert(m.names.join() === 'a,c', '製作品の名前')
  console.log('ok')
}

export async function loadRecipes() {
  mkdirSync(CACHE_DIR, { recursive: true })
  const path = join(CACHE_DIR, 'recipes.json') // stable-items と同じ置き場。13MB なので毎回は取らない
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
  const res = await fetch(RECIPES_URL)
  if (!res.ok) throw new Error(`recipes.json: HTTP ${res.status}`)
  const text = await res.text()
  writeFileSync(path, text)
  return JSON.parse(text)
}

export async function fetchRows(world, probe) {
  const { label: _label, ...cond } = probe
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ server: world, filters: [0], ...cond }),
  })
  if (!res.ok) throw new Error(`marketshare ${world}: HTTP ${res.status}`)
  const json = await res.json()
  // 条件違反やワールド名の誤りは 200 + exception で来る。黙って 0 行にすると「母集団が空」と読み違える
  if (json?.exception) throw new Error(`marketshare ${world}: ${json.exception}`)
  if (!Array.isArray(json?.data)) throw new Error(`marketshare ${world}: 想定外の応答 ${JSON.stringify(json).slice(0, 120)}`)
  return json.data
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(0)}%` : '—')

// 直接実行されたときだけ CLI として動く。import されたときは何もしない
const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])

if (!isMain) {
  // import（`tools/craft-pool.mjs` が条件と取得関数を借りる）
} else if (process.argv.includes('--selftest')) {
  selftest()
} else {
  const worlds = process.argv.slice(2).filter((a) => !a.startsWith('-'))
  if (!worlds.length) worlds.push('Ramuh')
  const recipes = await loadRecipes()
  console.log(`レシピ ${recipes.length} 件\n`)

  for (const world of worlds) {
    console.log(`■ ${world}`)
    for (const probe of PROBES) {
      const rows = await fetchRows(world, probe)
      const m = measure(rows, recipes)
      const cutText = CUTS.filter((n) => n <= m.total || n === CUTS[0])
        .map((n) => `上位${n}=${m.cuts[n].craftable}/${m.cuts[n].of}(${pct(m.cuts[n].craftable, m.cuts[n].of)})`)
        .join('  ')
      console.log(
        `  ${probe.label.padEnd(18)} 行=${String(m.total).padStart(4)}  製作品=${String(m.craftable).padStart(3)}` +
        `(${pct(m.craftable, m.total)})  複数レシピ=${m.multiRecipe}  ${cutText}`
      )
      if (probe.label === 'アプリと同じ') {
        console.log(`    製作品の例: ${m.names.slice(0, 12).join(' / ')}`)
      }
    }
    console.log()
  }
}
