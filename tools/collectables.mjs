#!/usr/bin/env node
//
// Teamcraft の collectables.json / recipes.json から「収集品を納品してスクリップを得る」ぶんだけを
// 抜き、アプリに同梱する src/data/collectable-crafts.json を作るバッチ。
//
//   node tools/collectables.mjs
//   node tools/collectables.mjs --selftest
//
// **パッチで収集品が変わったら回し直す。** 出力はリポジトリに入れる（gitignore しない）。
//
// ── なぜ畳んで同梱するのか ──────────────────────────────────────────────
// 材料の構成が要るので recipes.json（13MB）が必要になるが、通貨レートタブを開くたびに
// これを落とすのは重すぎる。必要なのは収集品224件ぶんの素材IDと個数だけで、**16KB に畳める**。
// クラフト収益タブが実行時に recipes.json を取っているのは、任意の1アイテムの詳細が目的で
// 全件が要るため。こちらは対象が固定なので事前に畳める。
//
// ── 何を持たせるか ──────────────────────────────────────────────────────
// 枚数は**収集価値 high のときの値だけ**。base / mid は使わない（アプリの表示も high 前提）。
// 通貨IDをキーにしているのは currency-trades.json と揃えるため——CurrencyTab が同じ引き方で
// 「その通貨の稼ぎ方（ここ）」と「使い道（交換）」を並べられる。
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, '..', 'src', 'data', 'collectable-crafts.json')
const BASE = 'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json/'

// 対象の通貨。**ここが「どの通貨の稼ぎ方を出すか」の唯一の正本。**
// 蒼天街振興券（28063、184件）なども同じ仕組みで出せるので、要るなら1行足す。
// ギャザラースクリップは採集なので材料費が0になり、コストの比較にならない
const SCRIP_CURRENCIES = [
  33913, // クラフタースクリップ:紫貨
  41784, // クラフタースクリップ:橙貨
]

/**
 * collectables と recipes から `{ 通貨ID: [{i:収集品ID, s:high枚数, g:[[素材ID,個数],...]}] }` を作る。
 * レシピの無い収集品（採集品）はここで落ちる。
 */
export function extract(collectables, recipes, currencies = SCRIP_CURRENCIES) {
  const wanted = new Set(currencies)
  const byResult = new Map(recipes.map((r) => [r.result, r]))
  const out = {}
  for (const [id, c] of Object.entries(collectables)) {
    if (!wanted.has(c.reward)) continue
    const scrip = c.high?.scrip
    if (!(scrip > 0)) continue
    const recipe = byResult.get(Number(id))
    // 採集の収集品にはレシピが無い。材料費が出せないので対象外
    if (!recipe?.ingredients?.length) continue
    ;(out[c.reward] ??= []).push({
      i: Number(id),
      s: scrip,
      g: recipe.ingredients.map((ing) => [ing.id, ing.amount]),
    })
  }
  return out
}

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
}

function selftest() {
  const collectables = {
    // 対象の通貨・レシピあり → 残る
    100: { reward: 33913, base: { scrip: 5 }, high: { scrip: 9 } },
    // 対象外の通貨（ギャザラースクリップ）は落とす
    101: { reward: 33914, high: { scrip: 9 } },
    // レシピが無い（採集品）ものは落とす
    102: { reward: 33913, high: { scrip: 9 } },
    // 枚数が0のものは落とす
    103: { reward: 33913, high: { scrip: 0 } },
  }
  const recipes = [
    { result: 100, ingredients: [{ id: 5, amount: 2 }, { id: 6, amount: 3 }] },
    { result: 103, ingredients: [{ id: 5, amount: 1 }] },
    { result: 999, ingredients: [{ id: 5, amount: 1 }] },
  ]
  const r = extract(collectables, recipes)
  assert(Object.keys(r).length === 1 && r['33913'], `対象通貨だけ残ること: ${JSON.stringify(r)}`)
  assert(r['33913'].length === 1, `レシピ無し・枚数0を落として1件: ${JSON.stringify(r['33913'])}`)
  const row = r['33913'][0]
  assert(row.i === 100 && row.s === 9, `high の枚数を採ること: ${JSON.stringify(row)}`)
  assert(JSON.stringify(row.g) === '[[5,2],[6,3]]', `素材と個数を保つこと: ${JSON.stringify(row.g)}`)
  console.log('ok')
}

if (process.argv.includes('--selftest')) {
  selftest()
} else {
  const get = (name) =>
    fetch(BASE + name).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${name}: ${r.status}`))))
  const [collectables, recipes] = await Promise.all([get('collectables.json'), get('recipes.json')])

  const data = extract(collectables, recipes)
  const total = Object.values(data).reduce((s, l) => s + l.length, 0)
  if (!total) throw new Error('収集品が0件でした（collectables.json の形が変わった可能性）')

  mkdirSync(dirname(OUT), { recursive: true })
  const json = JSON.stringify(data)
  writeFileSync(OUT, json)
  console.log(`通貨 ${Object.keys(data).length} 種 / 収集品 ${total} 件 → ${OUT}`)
  for (const [cur, list] of Object.entries(data)) console.log(`  通貨 ${cur}: ${list.length} 件`)
  console.log(`  ${Math.round(json.length / 1024)} KB`)
}
