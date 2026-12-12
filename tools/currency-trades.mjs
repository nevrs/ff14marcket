#!/usr/bin/env node
//
// Teamcraft の shops.json から「非ギル通貨で買えて、かつ売却できるアイテム」の交換だけを抜き、
// アプリに同梱する src/data/currency-trades.json を作るバッチ。
//
//   node tools/currency-trades.mjs
//   node tools/currency-trades.mjs --selftest
//
// **パッチで交換品が変わったら回し直す。** 出力はリポジトリに入れる（gitignore しない）。
//
// ── なぜ抽出するのか ────────────────────────────────────────────────────
// shops.json は 9MB ある。items.json（9.7MB）と両方を sessionStorage に置くのは quota 的に無理で、
// 毎回ブラウザに落とすのも重い。実測では**必要な部分だけなら 67KB** に落ちる（1/140）。
//
// ── 何を落としているか ──────────────────────────────────────────────────
//   - ギル（id 1）での購入 …… 通貨レートの話ではない
//   - 複数通貨の組み合わせ …… 1通貨あたりのレートが定義できない
//   - 売却できないアイテム …… ギルに換えられないので評価しようがない
//   - 同一内容の重複 …… 同じ交換が複数のNPCに出るため（実測 3,441件 → 2,660件）
//
// ── 何を「通貨」と認めるか ──────────────────────────────────────────────
// shops.json で「支払いに使われている物」はすべて通貨の位置に現れるが、その大半は通貨ではない。
// 2つの条件で落とす（実測 2026-08-16: 266種 → 121種）:
//
//   1. **売買できる物は通貨ではない**（38種）。通貨は稼ぐものであって買うものではない。
//      アルジクラベンダー（交換11件）、ヴォイドマンドレイク（10件）、ポーション、火竜の鱗など、
//      NPC に納品する普通のアイテムがここで落ちる。件数の条件だけでは残ってしまう。
//   2. **交換できる品が1つしかない物は通貨ではない**（134種）。生漆、霊性岩、
//      ミラージュプリズム各種のような、特定の交換に1回使うだけのアイテム。
//
// 2 の代償として、**売れる交換品が1つしかない本物の通貨も落ちる**
// （アナンタ魔金錫貨、ナマズオ小判、ボイジャースポイル等）。1行だけの表になる通貨なので、
// 一覧に並べる価値より選択肢の見通しを採った。
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, '..', 'src', 'data', 'currency-trades.json')
const SHOPS_URL =
  'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json/shops.json'
const MARKETABLE_URL = 'https://universalis.app/api/v2/marketable'
const GIL = 1
const MIN_TRADES = 2 // これ未満しか交換先が無いものは通貨と見なさない

// 上の2条件をすり抜けるが通貨ではないもの。交換先がたまたま2件あるだけの素材・福袋で、
// 規則では拾えないので名指しで落とす。増やすときは「稼いで貯めるものか」で判断すること
const NOT_CURRENCY = new Set([
  10088, // ナナパシの福袋
  22599, // 火竜の鱗
  44869, // 大暗雲のデミマテリア
  47342, // リュクスオイル
])

/**
 * shops から交換を抜く。出力は `{ 通貨ID: [{i:アイテムID, c:必要通貨数, n:個数, hq?:1}] }`。
 * キーを1文字にしているのは、これがそのままアプリのバンドルに入るため
 */
export function extract(shops, marketable) {
  const out = {}
  const seen = new Set()
  for (const shop of shops) {
    for (const t of shop.trades ?? []) {
      if (t.currencies?.length !== 1 || !t.items?.length) continue
      const cur = t.currencies[0]
      if (cur.id === GIL || !(cur.amount > 0)) continue
      const item = t.items[0]
      if (!marketable.has(item.id)) continue

      const amount = item.amount || 1
      const key = `${cur.id}/${cur.amount}/${item.id}/${amount}/${item.hq ? 1 : 0}`
      if (seen.has(key)) continue
      seen.add(key)

      const row = { i: item.id, c: cur.amount, n: amount }
      if (item.hq) row.hq = 1
      ;(out[cur.id] ??= []).push(row)
    }
  }

  // 通貨として認めるかの判定（冒頭の「何を『通貨』と認めるか」参照）。
  // 交換を集め終えてからでないと件数が分からないので、ここでまとめて落とす
  for (const id of Object.keys(out)) {
    const cur = Number(id)
    if (out[id].length < MIN_TRADES || marketable.has(cur) || NOT_CURRENCY.has(cur)) delete out[id]
  }
  return out
}

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
}

function selftest() {
  const shops = [
    {
      trades: [
        // ギルでの購入は落とす
        { currencies: [{ id: 1, amount: 100 }], items: [{ id: 10 }] },
        // 通貨が複数のものは落とす（1通貨あたりのレートが出せない）
        { currencies: [{ id: 2, amount: 5 }, { id: 3, amount: 5 }], items: [{ id: 11 }] },
        // 売却できないものは落とす
        { currencies: [{ id: 2, amount: 5 }], items: [{ id: 99 }] },
        // これは残る
        { currencies: [{ id: 2, amount: 5 }], items: [{ id: 12, amount: 3 }] },
        // HQ 指定つき
        { currencies: [{ id: 2, amount: 8 }], items: [{ id: 13, hq: true }] },
        // 通貨数が0のものは落とす（0除算になる）
        { currencies: [{ id: 2, amount: 0 }], items: [{ id: 12 }] },
        // 交換先が1つしかない通貨は通貨ではない
        { currencies: [{ id: 4, amount: 5 }], items: [{ id: 12 }] },
        // 通貨自身が売買できるなら通貨ではない（件数が足りていても落とす）
        { currencies: [{ id: 10, amount: 5 }], items: [{ id: 12 }] },
        { currencies: [{ id: 10, amount: 7 }], items: [{ id: 13 }] },
        // 名指しの除外も、件数が足りていても落とす
        { currencies: [{ id: 22599, amount: 5 }], items: [{ id: 12 }] },
        { currencies: [{ id: 22599, amount: 7 }], items: [{ id: 13 }] },
      ],
    },
    // 別NPCの同一内容は畳む
    { trades: [{ currencies: [{ id: 2, amount: 5 }], items: [{ id: 12, amount: 3 }] }] },
  ]
  const r = extract(shops, new Set([10, 11, 12, 13]))
  assert(Object.keys(r).length === 1 && r['2'], `通貨2だけ残ること: ${JSON.stringify(r)}`)
  assert(!r['4'], '交換先が1件だけの通貨は落とすこと')
  assert(!r['10'], '売買できる物を通貨として残さないこと')
  assert(!r['22599'], '名指しで除外した物を残さないこと')
  assert(r['2'].length === 2, `重複と不正を落として2件: ${JSON.stringify(r['2'])}`)
  assert(r['2'][0].i === 12 && r['2'][0].c === 5 && r['2'][0].n === 3, JSON.stringify(r['2'][0]))
  assert(r['2'][1].hq === 1, 'HQ 指定を保つこと')
  assert(r['2'][0].hq === undefined, 'HQ でないものに hq を付けないこと')
  console.log('ok')
}

if (process.argv.includes('--selftest')) {
  selftest()
} else {
  const [shops, marketableIds] = await Promise.all([
    fetch(SHOPS_URL).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`shops: ${r.status}`)))),
    fetch(MARKETABLE_URL).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`marketable: ${r.status}`)))),
  ])
  const data = extract(shops, new Set(marketableIds))
  const currencies = Object.keys(data).length
  const trades = Object.values(data).reduce((s, l) => s + l.length, 0)
  if (!trades) throw new Error('交換が0件でした（shops.json の形が変わった可能性）')

  mkdirSync(dirname(OUT), { recursive: true })
  const json = JSON.stringify(data)
  writeFileSync(OUT, json)
  console.log(`通貨 ${currencies} 種 / 交換 ${trades} 件 → ${OUT}`)
  console.log(`  ${Math.round(json.length / 1024)} KB（元の shops.json は ${Math.round(JSON.stringify(shops).length / 1024 / 1024)} MB）`)
}
