#!/usr/bin/env node
//
// Saddlebag Exchange の craftsim から「今作って売ると儲かるレシピ」を取るバッチ。
//
//   node tools/craftprofit.mjs <ホームワールド名>   # 例: node tools/craftprofit.mjs Ramuh
//   node tools/craftprofit.mjs --selftest
//
// 出力: 画面にランキング、tools/.out/craftprofit-<ワールド>.json（gitignore 済み）
//
// ── 罠（実測 2026-08-15）────────────────────────────────────────────────
// **`revenue_home_min_listing` はホームに出品が無いと 999999999 を返す。**
// `profitEst` がこれを引き継ぐので、素直に利益順に並べると先頭がこの値で埋まる。
// ここでは実売の中央値（`revenue_median`）を使い、センチネルは弾く。
// `soldPerWeek` も複数アイテムがぴったり 2000 に張り付いていて、上限で切られている疑いがある
// （＝週販売数が大きいものどうしの比較は当てにならない）。
//
// ── 指標を1本にする理由 ─────────────────────────────────────────────────
// 「1回あたり利益が大きい」と「たくさん売れる」は別物に見えて、掛ければ1本に収まる。
// 実測: 1回利益の首位は Lattice Window Seat（455,589G/回・週販194）だが、
// 週利益の首位は Synthetic Dark Matter Alpha（60,513G/回・週販2000）で週1.21億G。
// アプリの「売却おすすめ」が日次回収ギル1本で並べているのと同じ考え方。
//
// ── アプリのクラフト収益タブと数字が合わないのは正常 ──────────────────────
// 基準が違う。実測（ゼルコバ材、2026-08-15）:
//   ここ    原価 631（素材の中央値） 売上 899（実売の中央値）      → +268G
//   アプリ  原価 270（素材の最安値） 売上 100（完成品の最安出品）  → -170G
// アプリは「素材を最安で買い、完成品を今の最安値に合わせて叩き売る」という最も悲観的な取り方、
// こちらは「どちらも普通に取引されている値」。**どちらが正しいかではなく、別の問いの答え。**
// 実際に売り抜けるかを見るならアプリ側、相場として儲かる構造かを見るならこちら。
//
// ── アプリとの分担 ──────────────────────────────────────────────────────
// **このバッチが出すのは候補（何を見るか）まで。** 価格の裏取りはアプリのクラフト収益タブが
// Universalis から取り直して行う。Saddlebag の数字は Universalis 由来で集計は1日1回更新なので、
// そのまま利益額として信じない（DESIGN.md「Saddlebag をどう位置づけるか」）。
// JSON には名前しか入れない。
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, '.out')
const API = 'https://api.saddlebagexchange.com/api/v2/craftsim'
const UA = 'ff14marcket/0.1 (personal tool)'

// 応答が「値なし」を表すために使う番兵。素通しすると利益が無限大になる
const SENTINEL = 999999999

// 検索条件。緩めると件数が増えるが、雑音（週に数個しか売れないもの）も増える
const SALES_PER_WEEK_MIN = 10 // これ未満しか売れないレシピは候補にしない
const MEDIAN_SALE_PRICE_MIN = 1000 // 単価が安すぎるものは利益が誤差に埋もれる
const MAX_MATERIAL_COST = 1_000_000 // 原価がこれを超えるものは資金拘束が大きすぎる
const TOP = 100 // JSON に書き出す件数。アプリ側の取得は100件で1リクエスト

/** 番兵と欠損を落として、1回あたり利益と週あたり利益を付ける */
export function rank(rows) {
  const out = []
  for (const r of rows) {
    const cost = r.costEst?.material_median_cost
    const rev = r.revenueEst?.revenue_median
    if (!(cost > 0) || cost >= SENTINEL) continue
    if (!(rev > 0) || rev >= SENTINEL) continue
    // 1回のクラフトで yieldsPerCraft 個できる。原価はその1回ぶん
    const profit = rev * (r.yieldsPerCraft || 1) - cost
    if (!(profit > 0)) continue
    out.push({
      itemID: r.itemID,
      name: r.itemName,
      profit,
      yields: r.yieldsPerCraft || 1,
      soldPerWeek: r.soldPerWeek || 0,
      weekly: profit * (r.soldPerWeek || 0),
    })
  }
  return out.sort((a, b) => b.weekly - a.weekly)
}

/** アプリの保存ファイルと同じ形。所持数は無いので 0 */
export function toFile(ranked) {
  const seen = new Set()
  const entries = []
  for (const r of ranked) {
    if (!r.name || seen.has(r.name)) continue
    seen.add(r.name)
    entries.push({ name: r.name, qtyNQ: 0, qtyHQ: 0 })
  }
  return { version: 1, savedAt: new Date().toISOString(), scope: '', entries }
}

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
}

function selftest() {
  const rows = [
    // 番兵。これを通すと利益が9億になって先頭を占める
    { itemID: 1, itemName: '番兵', yieldsPerCraft: 1, costEst: { material_median_cost: 100 }, revenueEst: { revenue_median: SENTINEL }, soldPerWeek: 5 },
    // 原価側の欠損
    { itemID: 2, itemName: '原価なし', yieldsPerCraft: 1, costEst: {}, revenueEst: { revenue_median: 500 }, soldPerWeek: 5 },
    // 赤字
    { itemID: 3, itemName: '赤字', yieldsPerCraft: 1, costEst: { material_median_cost: 900 }, revenueEst: { revenue_median: 500 }, soldPerWeek: 99 },
    // 1回利益は小さいが数が出る
    { itemID: 4, itemName: '薄利多売', yieldsPerCraft: 1, costEst: { material_median_cost: 100 }, revenueEst: { revenue_median: 200 }, soldPerWeek: 1000 },
    // 1回利益は大きいが数が出ない
    { itemID: 5, itemName: '高単価', yieldsPerCraft: 1, costEst: { material_median_cost: 1000 }, revenueEst: { revenue_median: 6000 }, soldPerWeek: 10 },
    // 3個できるレシピ。原価は1回ぶん
    { itemID: 6, itemName: '複数生産', yieldsPerCraft: 3, costEst: { material_median_cost: 300 }, revenueEst: { revenue_median: 200 }, soldPerWeek: 10 },
  ]
  const r = rank(rows)
  assert(!r.some((x) => x.name === '番兵'), '番兵を落とすこと')
  assert(!r.some((x) => x.name === '原価なし'), '欠損を落とすこと')
  assert(!r.some((x) => x.name === '赤字'), '赤字を落とすこと')
  assert(r[0].name === '薄利多売', `週利益で並べること: ${JSON.stringify(r.map((x) => x.name))}`)
  assert(r.find((x) => x.name === '高単価').profit === 5000, '1回利益 = 売値×個数 − 原価')
  assert(r.find((x) => x.name === '複数生産').profit === 300, '複数生産は yieldsPerCraft を掛ける')
  assert(r.find((x) => x.name === '複数生産').yields === 3 && r.find((x) => x.name === '高単価').yields === 1, 'yields を出力に残す')
  assert(toFile(r).entries.every((e) => e.qtyNQ === 0 && e.qtyHQ === 0), '個数は0')
  console.log('ok')
}

/**
 * craftsim の生の行を返す。**検索条件の正本はここ**（他のバッチから import して使う。
 * `tools/craft-pool.mjs` が候補の母集団を測るのに使っている）。
 */
export async function fetchCraftsim(server) {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({
      home_server: server,
      cost_metric: 'material_median_cost',
      // 出品の最安ではなく実売の中央値。最安はホーム未出品で番兵になる
      revenue_metric: 'revenue_median',
      sales_per_week: SALES_PER_WEEK_MIN,
      median_sale_price: MEDIAN_SALE_PRICE_MIN,
      max_material_cost: MAX_MATERIAL_COST,
      filters: [0], // 0 = 全カテゴリ
      jobs: [0], // 0 = 全職
      stars: -1,
      lvl_lower_limit: 0,
      lvl_upper_limit: 100,
      yields: -1,
      hide_expert_recipes: true,
    }),
  })
  if (!res.ok) throw new Error(`craftsim: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
  const json = await res.json()
  // 条件違反は 200 + exception で来ることがある（marketshare で確認済みの挙動）。0件と区別する
  if (json?.exception) throw new Error(`craftsim: ${json.exception}`)
  return json.data ?? []
}

// 直接実行されたときだけ CLI として動く。import されたときは何もしない
const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])

if (process.argv.includes('--selftest')) {
  if (isMain) selftest()
} else if (isMain) {
  const server = process.argv[2]
  if (!server || server.startsWith('-')) {
    console.error('使い方: node tools/craftprofit.mjs <ホームワールド名>   例: node tools/craftprofit.mjs Ramuh')
    console.error('  ワールド名のみ。DC 名は API 側が弾く')
    process.exit(1)
  }

  const data = await fetchCraftsim(server)
  const ranked = rank(data)
  if (!ranked.length) throw new Error('候補が0件でした（条件が厳しすぎるか、応答の形が変わった）')

  const gil = (n) => Math.round(n).toLocaleString()
  console.log(`${server} / craftsim ${data.length} 件 → 黒字 ${ranked.length} 件\n`)
  console.log('週あたり利益の上位（1回利益 × 週販売数）')
  for (const r of ranked.slice(0, 15)) {
    console.log(
      '  ' + r.name.slice(0, 32).padEnd(34) +
      ' 1回=' + gil(r.profit).padStart(10) +
      ' 週販=' + String(r.soldPerWeek).padStart(5) +
      ' 週=' + gil(r.weekly).padStart(13)
    )
  }

  mkdirSync(OUT_DIR, { recursive: true })
  const file = toFile(ranked.slice(0, TOP))
  const out = join(OUT_DIR, `craftprofit-${server}.json`)
  writeFileSync(out, JSON.stringify(file, null, 1))
  console.log(`\n上位 ${file.entries.length} 件 → ${out}`)
  console.log('アプリの「ファイルから読込」で市場側を、クラフト収益タブで原価を裏取りしてください。')
}
