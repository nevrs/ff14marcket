#!/usr/bin/env node
//
// 「最安出品はいつ信用できるのか」を大量サンプルで測るバッチ。
//
//   node tools/listing-truth.mjs                 # Meteor / 3000件
//   node tools/listing-truth.mjs Mana 5000
//   node tools/listing-truth.mjs Meteor 3000 --il=100- --hq   # 装備を HQ で見る
//   node tools/listing-truth.mjs --selftest
//
// **母集団を指定できるようにしてあるのは、素材と装備で市場の性質が違うため。**
// IL 100 未満（素材・消耗品）は取引の100%が NQ、IL 100 以上（装備）は 2/3〜9割が HQ
// （実測 2026-08-18）。既定の「全件・NQ」で測ると、装備の実態は見えない。
//
// 出力: tools/.out/listing-truth-<DC>.json（gitignore 済み）
//
// ── 正解データをどこから取るか ──────────────────────────────────────────
// ゲーム内の板は利用者のスクリーンショットからしか取れず、数件が限界（price-calibration.md）。
// **代わりに Universalis 自身の約定履歴を正解に使う。** 「最安出品」は予測であり、
// 「実際にいくらで売買が成立したか」は事実なので、両者のズレを何千件でも測れる。
//
// ── 何を出すのか ────────────────────────────────────────────────────────
// 最安÷平均約定 の分布と、**それが何で説明できるか**（販売数・鮮度・価格帯で層別する）。
// 「どの条件なら最安を信じてよいか」が分かれば、予測ではなく**適用範囲**の話にできる。
//
// ランダム抽出なのは、母集団を偏らせないため。クラフト素材だけ、売れ筋だけ、で測ると
// 「よく売れるものは正確」という当たり前の結論しか出ない。
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, '.out')
const BASE = 'https://universalis.app/api/v2'
const BATCH = 100 // Universalis への礼儀としての上限。速度目的で上げない

/**
 * 分位点。空配列は 0 を返す。**補間しない**（偶数件のときは下側を採る）。
 * 数千件の分布を見るのが目的なので、1件ぶんの差は問題にならない
 */
export function quantile(sorted, p) {
  if (!sorted.length) return 0
  return sorted[Math.min(Math.floor((sorted.length - 1) * p), sorted.length - 1)]
}

/** 層ごとに「最安÷平均」の中央値と件数を出す。層の切り方は呼び出し側が決める */
export function summarize(rows, bucketOf) {
  const buckets = new Map()
  for (const r of rows) {
    const k = bucketOf(r)
    if (!buckets.has(k)) buckets.set(k, [])
    buckets.get(k).push(r.ratio)
  }
  const out = []
  for (const [k, list] of buckets) {
    const s = [...list].sort((a, b) => a - b)
    out.push({ bucket: k, n: s.length, median: quantile(s, 0.5), p10: quantile(s, 0.1), p90: quantile(s, 0.9) })
  }
  return out
}

/** ランダムに n 件選ぶ（母集団を偏らせないため。先頭から取ると ID 順＝実装順になる） */
export function sample(ids, n) {
  const a = [...ids]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a.slice(0, n)
}

const pick = (f) => f?.world ?? f?.dc ?? f?.region

/**
 * その値がどの階層から来たか。**ワールド範囲で問い合わせても、そのワールドのデータが無ければ
 * DC の値が黙って返る**（実測 2026-08-18: ゲイラキラーは Ramuh の約定30日0件なのに
 * 「Ramuh の平均 9,440」を返した。実際の Ramuh 相場は 2,900）。
 * 画面上は区別が付かないので、まず「どれくらい起きているか」を数える。
 */
export function level(f) {
  if (f?.world) return 'world'
  if (f?.dc) return 'dc'
  if (f?.region) return 'region'
  return 'none'
}

async function getJSON(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return res.json()
}

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
}

function selftest() {
  assert(quantile([1, 2, 3, 4, 5], 0.5) === 3, '中央値')
  assert(quantile([], 0.5) === 0, '空なら0')
  assert(sample([1, 2, 3, 4, 5], 3).length === 3, '件数どおり抜くこと')
  assert(new Set(sample([1, 2, 3, 4, 5], 5)).size === 5, '重複しないこと')
  const rows = [
    { ratio: 0.1, vel: 0 }, { ratio: 0.3, vel: 0 }, { ratio: 0.9, vel: 50 },
  ]
  const s = summarize(rows, (r) => (r.vel > 0 ? '売れている' : '売れていない'))
  const dead = s.find((x) => x.bucket === '売れていない')
  // 偶数件は下側を採る（補間しない）ので 0.1
  assert(dead.n === 2 && dead.median === 0.1, `層別: ${JSON.stringify(dead)}`)
  assert(s.find((x) => x.bucket === '売れている').n === 1, '層が混ざらないこと')
  console.log('ok')
}

if (process.argv.includes('--selftest')) {
  selftest()
} else {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('-'))
  const flags = process.argv.slice(2).filter((a) => a.startsWith('-'))
  const dc = args[0] || 'Meteor'
  const want = Number(args[1] || 3000)
  const hq = flags.includes('--hq')
  // --il=100-  /  --il=-99  /  --il=690-779
  const ilFlag = flags.find((f) => f.startsWith('--il='))?.slice(5)
  const [ilMin, ilMax] = ilFlag
    ? ilFlag.split('-').map((s) => (s === '' ? null : Number(s)))
    : [null, null]

  let marketable = await getJSON(`${BASE}/marketable`)
  if (ilFlag) {
    const ilvls = await getJSON(
      'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json/ilvls.json'
    )
    marketable = marketable.filter((id) => {
      const il = ilvls[id] ?? 0
      return (ilMin === null || il >= ilMin) && (ilMax === null || il <= ilMax)
    })
  }
  const ids = sample(marketable, want)
  const q = hq ? 'HQ' : 'NQ'
  console.log(
    `${dc} / 母集団 ${marketable.length.toLocaleString()} 件` +
      `${ilFlag ? `（IL ${ilFlag}）` : ''} からランダムに ${ids.length.toLocaleString()} 件 / ${q} で集計`
  )

  const rows = []
  let noPrice = 0
  for (let i = 0; i < ids.length; i += BATCH) {
    try {
      const r = await getJSON(`${BASE}/aggregated/${dc}/${ids.slice(i, i + BATCH).join(',')}`)
      for (const a of r.results ?? []) {
        const side = hq ? a.hq : a.nq
        const min = pick(side?.minListing)?.price ?? 0
        const avg = pick(side?.averageSalePrice)?.price ?? 0
        const vel = pick(side?.dailySaleVelocity)?.quantity ?? 0
        const up = (a.worldUploadTimes ?? []).map((u) => u.timestamp)
        if (!(min > 0) || !(avg > 0)) { noPrice++; continue }
        rows.push({
          id: a.itemId,
          ratio: min / avg,
          vel,
          avg,
          worlds: up.length,
          ageH: up.length ? (Date.now() - Math.max(...up)) / 3600000 : Infinity,
          // どの階層の値か。ワールド範囲で問い合わせたときだけ意味がある
          minLevel: level(side?.minListing),
          avgLevel: level(side?.averageSalePrice),
        })
      }
    } catch (e) {
      console.error('  バッチ失敗', i, e.message)
    }
    process.stdout.write(`\r  取得 ${Math.min(i + BATCH, ids.length)}/${ids.length}`)
  }
  console.log(`\n価格の付いた ${rows.length.toLocaleString()} 件で集計（値なし ${noPrice.toLocaleString()} 件）`)

  const sorted = rows.map((r) => r.ratio).sort((a, b) => a - b)
  const f = (x) => x.toFixed(2)
  console.log('\n最安出品 ÷ 平均約定 の分布')
  console.log(`  10% ${f(quantile(sorted, 0.1))} / 25% ${f(quantile(sorted, 0.25))} / 中央 ${f(quantile(sorted, 0.5))} / 75% ${f(quantile(sorted, 0.75))} / 90% ${f(quantile(sorted, 0.9))}`)
  const dump = rows.filter((r) => r.ratio < 0.05).length
  console.log(`  捨て値疑い（平均の1/20未満） ${dump.toLocaleString()} 件 = ${(dump / rows.length * 100).toFixed(1)}%`)

  const show = (title, buckets) => {
    console.log(`\n${title}`)
    for (const b of buckets.sort((a, b) => String(a.bucket).localeCompare(String(b.bucket))))
      console.log(`  ${String(b.bucket).padEnd(14)} n=${String(b.n).padStart(5)}  中央 ${f(b.median)}  (10% ${f(b.p10)} / 90% ${f(b.p90)})`)
  }
  show('日次販売数で層別', summarize(rows, (r) =>
    r.vel === 0 ? 'a 実績なし' : r.vel < 1 ? 'b 1未満' : r.vel < 10 ? 'c 1〜10' : r.vel < 100 ? 'd 10〜100' : 'e 100以上'))
  show('鮮度で層別', summarize(rows, (r) =>
    !Number.isFinite(r.ageH) ? 'e 不明' : r.ageH < 6 ? 'a 6時間未満' : r.ageH < 24 ? 'b 1日未満' : r.ageH < 72 ? 'c 3日未満' : 'd 3日以上'))
  show('価格帯で層別', summarize(rows, (r) =>
    r.avg < 100 ? 'a 100G未満' : r.avg < 1000 ? 'b 1千G未満' : r.avg < 10000 ? 'c 1万G未満' : 'd 1万G以上'))
  show('送信ワールド数で層別', summarize(rows, (r) => `${String(r.worlds).padStart(2)}ワールド`))

  // ワールド範囲で問い合わせたときだけ意味がある集計。**「そのワールドの値」に見えて
  // DC の値が返っていることがどれくらいあるか**
  const levels = new Map()
  for (const r of rows) {
    const k = `最安=${r.minLevel} / 平均=${r.avgLevel}`
    levels.set(k, (levels.get(k) ?? 0) + 1)
  }
  if (levels.size > 1) {
    console.log('\n値の出所（ワールド範囲で問い合わせた場合のみ意味がある）')
    for (const [k, n] of [...levels].sort((a, b) => b[1] - a[1]))
      console.log(`  ${k.padEnd(28)} ${String(n).padStart(5)} 件 (${(n / rows.length * 100).toFixed(1)}%)`)
    const fellBack = rows.filter((r) => r.avgLevel !== 'world' || r.minLevel !== 'world')
    console.log(`  → どちらかが DC/region 由来: ${fellBack.length} 件 (${(fellBack.length / rows.length * 100).toFixed(1)}%)`)
    show('平均の出所で層別（最安÷平均）', summarize(rows, (r) => `平均=${r.avgLevel}`))
    show('売れ行き × フォールバック', summarize(rows, (r) =>
      `${r.vel < 1 ? '薄い' : r.vel < 10 ? '中' : '厚い'} / ${r.avgLevel === 'world' ? '自W' : 'DC流用'}`))
  }

  mkdirSync(OUT_DIR, { recursive: true })
  const out = join(OUT_DIR, `listing-truth-${dc}${ilFlag ? "-il" + ilFlag : ""}${hq ? "-hq" : ""}.json`)
  writeFileSync(out, JSON.stringify({ dc, at: new Date().toISOString(), rows }, null, 0))
  console.log(`\n→ ${out}`)
}
