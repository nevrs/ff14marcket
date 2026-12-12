#!/usr/bin/env node
//
// 「取引高 × 製作益」機能の母集団を比べる測定バッチ（アプリ外）。
//
//   node tools/craft-pool.mjs [ワールド名...]          # 既定: Ramuh
//   node tools/craft-pool.mjs --top 300 Ramuh          # B 側で再計算する上位件数（既定 100）
//   node tools/craft-pool.mjs --selftest
//
// 比べるもの:
//   A = marketshare（取引高ランキング）のうち、レシピのある品       … 案1の母集団
//   B = craftsim が返す候補を「週利益」順に並べた上位N件            … 案2の母集団
// **どちらも、価格と利益はアプリと同じ基準で出し直す。** 評価そのものは
// `src/utils/craftPick.ts` の `evaluateCraft`（製作おすすめタブと同じ関数）で、ここには写していない。
//   素材  = DC の実勢（aggregated の平均約定）
//   売値  = ホームワールドの板の実勢
//   行    = 品質別（NQ は NQ 素材、HQ は HQ 素材の原価）。売れていない品質は出さない
//   欠損  = 素材の価格が1つでも取れなければ原価を出さない
//   外れ値 = 平均が最安・直近約定のどちらとも合わない品は順位に入れない（290M の件）
//   ホーム板に平均約定が無く DC の値に落ちたものは「ホーム板なし」
//
// 出力するのは件数と順位だけ。**Saddlebag の数字は使わない**（候補を決めるためだけに使い、
// 利益はアプリ基準で出し直す。出所を混ぜない原則）。ただし craftsim の1回利益との比は
// 「Saddlebag の見積もりがどれだけ楽観か」を測るために並べて出す。
import { fetchCraftsim, rank } from './craftprofit.mjs'
import { APP, fetchRows, loadRecipes } from './craftable-share.mjs'
import { evaluateCraft } from '../src/utils/craftPick.ts'

const BASE = 'https://universalis.app/api/v2'
const UA = 'ff14marcket/0.1 (personal tool)'
const BATCH = 100 // アプリの BATCH_SIZE と同じ。Universalis への礼儀として上げない
const MIN_VELOCITY = 1 // 日次1個。通貨レートタブの足切りと同じ

// ── アプリの `toItem` と同じ読み方 ─────────────────────────────────────────
// world が最も自分のワールドに近い。無ければ DC → region の順に落とす
const pick = (f) => f?.world ?? f?.dc ?? f?.region
const levelOf = (f) => (f?.world ? 'world' : f?.dc ? 'dc' : f?.region ? 'region' : undefined)

export function aggToItem(r) {
  const avgNQ = pick(r.nq?.averageSalePrice)?.price ?? 0
  const avgHQ = pick(r.hq?.averageSalePrice)?.price ?? 0
  const minNQ = pick(r.nq?.minListing)?.price ?? 0
  const minHQ = pick(r.hq?.minListing)?.price ?? 0
  return {
    itemID: r.itemId,
    minPrice: minNQ || minHQ,
    minPriceNQ: minNQ,
    minPriceHQ: minHQ,
    averagePrice: avgNQ || avgHQ,
    averagePriceNQ: avgNQ,
    averagePriceHQ: avgHQ,
    nqSaleVelocity: pick(r.nq?.dailySaleVelocity)?.quantity ?? 0, // 販売個数 / 日
    hqSaleVelocity: pick(r.hq?.dailySaleVelocity)?.quantity ?? 0,
    // アプリの `toItem` と同じ名前で持つ（`evaluateCraft` がそのまま読めるように）。
    // 階層は品質ごと: 製作装備は HQ しか売れないことが多く、NQ の板が空なのは普通
    avgLevelNQ: levelOf(r.nq?.averageSalePrice),
    avgLevelHQ: levelOf(r.hq?.averageSalePrice),
    // 直近約定。平均が他の証拠と合うかの検査に使う
    lastSaleNQ: lastSale(pick(r.nq?.recentPurchase)),
    lastSaleHQ: lastSale(pick(r.hq?.recentPurchase)),
    // 週販売数（NQ+HQ の個数）を階層ごとに。**階層を落とさず生で持つ**——craftsim の週販売数が
    // どの階層の数字かを突き止めるため（`pick` だと world に何も無いとき DC の値が混ざる）
    weekWorld: weekly(r, 'world'),
    weekDC: weekly(r, 'dc'),
    weekRegion: weekly(r, 'region'),
  }
}

// アプリの `toItem` の `lastSale` と同じ: 時刻があるときだけ持ち、ミリ秒を秒に直す
const lastSale = (p) =>
  p?.timestamp ? { price: p.price ?? 0, timestamp: Math.floor(p.timestamp / 1000) } : undefined

const weekly = (r, scope) =>
  ((r.nq?.dailySaleVelocity?.[scope]?.quantity ?? 0) + (r.hq?.dailySaleVelocity?.[scope]?.quantity ?? 0)) * 7

/** アプリの `evaluateCraft` を呼び、この集計が使う形（best = 日次利益が最大の品質の行）にする */
export function evaluate(recipe, home, mats) {
  const e = evaluateCraft(recipe, home, mats)
  if (e.status !== 'ok') return { status: e.status }
  const rows = e.rows.map((r) => ({ ...r, q: r.quality, vel: r.velocity }))
  return { status: 'ok', rows, best: rows.reduce((a, b) => (b.daily > a.daily ? b : a)) }
}

export function median(xs) {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const quantile = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN
}

/** 先に出てきた行を残して、同じ id の行を落とす（入力は優先したい順に並んでいること） */
export function uniqueById(list, idOf) {
  const seen = new Set()
  return list.filter((x) => {
    const id = idOf(x)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/**
 * A と B を1品1行にまとめる。出どころは src（'A' / 'B' / 'AB'）。
 * **同じ側の重複で 'AB' にしないこと。** 以前は B の重複行（別レシピ）を「A にもある」と数えて
 * A の件数を水増しし、出どころの内訳も汚していた
 */
export function mergeCandidates(A, B) {
  const m = new Map()
  for (const x of A) if (!m.has(x.id)) m.set(x.id, { ...x, src: 'A' })
  for (const x of B) {
    const p = m.get(x.id)
    if (!p) m.set(x.id, { ...x, src: 'B' })
    else if (!p.src.includes('B')) m.set(x.id, { ...p, ...x, src: 'AB' })
  }
  return m
}

// ── 取得 ───────────────────────────────────────────────────────────────────
async function getJson(url, attempt = 1) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } })
  // Universalis は 504 を返すことがある（実測。件数や混み具合による）。2回まで待って取り直す
  if (res.status >= 500 && attempt < 3) {
    await new Promise((r) => setTimeout(r, 3000 * attempt))
    return getJson(url, attempt + 1)
  }
  if (!res.ok) throw new Error(`${url.slice(0, 120)}…: HTTP ${res.status}`)
  return res.json()
}

/** ワールド → DC。素材は DC で見る（買いは DC 内どこでも可）ので要る */
async function dcOf(world, cache = {}) {
  cache.dcs ??= await getJson(`${BASE}/data-centers`)
  cache.worlds ??= await getJson(`${BASE}/worlds`)
  const id = cache.worlds.find((w) => w.name === world)?.id
  const dc = cache.dcs.find((d) => d.worlds.includes(id))?.name
  if (!dc) throw new Error(`ワールドが見つかりません: ${world}`)
  return dc
}

/** aggregated を取る。取引不可は先に落とす（アプリの `fetchPrices` と同じ） */
async function fetchAggregated(scopeName, ids, marketable) {
  const targets = [...new Set(ids)].filter((id) => marketable.has(id))
  const out = new Map()
  for (let i = 0; i < targets.length; i += BATCH) {
    const json = await getJson(`${BASE}/aggregated/${scopeName}/${targets.slice(i, i + BATCH).join(',')}`)
    for (const r of json.results ?? []) out.set(r.itemId, aggToItem(r))
  }
  return out
}

// ── 集計 ───────────────────────────────────────────────────────────────────
const gil = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '—')

function tally(evals) {
  const c = { ok: 0, 'no-home': 0, 'no-cost': 0, 'no-trade': 0, suspect: 0 }
  let profitable = 0
  let active = 0
  for (const e of evals) {
    c[e.status]++
    if (e.status === 'ok' && e.best.daily > 0) {
      profitable++
      if (e.best.vel >= MIN_VELOCITY) active++
    }
  }
  return { ...c, profitable, active, n: evals.length }
}

const tallyLine = (t) =>
  `${String(t.n).padStart(4)}件 → 計算可 ${t.ok} / ホーム板なし ${t['no-home']} / 取引なし ${t['no-trade']} / 平均が外れ値 ${t.suspect} / 原価不明 ${t['no-cost']}` +
  ` ／ 黒字 ${t.profitable}（うち日次${MIN_VELOCITY}個以上 ${t.active}）`

function assert(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exit(1) }
}

function selftest() {
  const mk = (avgNQ, avgHQ, extra = {}) => ({
    itemID: 1, minPrice: avgNQ, minPriceNQ: avgNQ, minPriceHQ: avgHQ,
    averagePrice: avgNQ || avgHQ, averagePriceNQ: avgNQ, averagePriceHQ: avgHQ,
    nqSaleVelocity: 0, hqSaleVelocity: 0, avgLevelNQ: 'world', avgLevelHQ: 'world', ...extra,
  })
  const recipe = { yields: 2, ingredients: [{ id: 10, amount: 4 }] } // 素材 4個 ÷ 2個できる
  const mats = new Map([[10, mk(50, 80)]])

  // aggregated の読み方: world を優先し、無ければ dc。その階層は品質ごとに残す
  const item = aggToItem({
    itemId: 7,
    nq: { averageSalePrice: { dc: { price: 100 } }, dailySaleVelocity: { dc: { quantity: 3 } } },
    hq: {
      averageSalePrice: { world: { price: 200 } }, dailySaleVelocity: { world: { quantity: 1 } },
      recentPurchase: { world: { price: 190, timestamp: 1 } },
    },
  })
  assert(item.averagePriceNQ === 100 && item.averagePriceHQ === 200, '価格の読み出し')
  assert(item.avgLevelNQ === 'dc' && item.avgLevelHQ === 'world', '階層は品質ごと（NQ だけ dc に落ちても HQ は world）')
  assert(item.nqSaleVelocity === 3 && item.hqSaleVelocity === 1, '販売個数')
  assert(item.lastSaleHQ?.price === 190 && item.lastSaleNQ === undefined, '直近約定')
  assert(item.weekWorld === 7 && item.weekDC === 21 && item.weekRegion === 0, `週販売数は階層を落とさず生で持つ: ${item.weekWorld}/${item.weekDC}/${item.weekRegion}`)

  // 評価そのもの（外れ値・HQ だけ売れる品・素材欠損）の検査は src/utils/craftPick.test.mjs が持つ。
  // ここで見るのは、この集計が使う形（best = 日次利益が最大の品質の行）への包みだけ
  const e1 = evaluate(recipe, mk(0, 1000, { hqSaleVelocity: 5 }), mats)
  assert(e1.status === 'ok' && e1.rows.length === 1 && e1.best.q === 'HQ' && e1.best.vel === 5, 'HQ だけ売れる')
  const e2 = evaluate(recipe, mk(500, 600, { nqSaleVelocity: 100, hqSaleVelocity: 1 }), mats)
  assert(e2.rows.length === 2 && e2.best.q === 'NQ', '両方売れるなら日次利益が大きいほうを best に')
  const e5 = evaluate(recipe, mk(0, 48_415_832, { hqSaleVelocity: 1.7, minPriceHQ: 98_997, lastSaleHQ: { price: 98_997, timestamp: 1 } }), mats)
  assert(e5.status === 'suspect' && e5.best === undefined, '外れ値は best を持たない')
  const e3 = evaluate(recipe, mk(10, 0, { nqSaleVelocity: 9 }), mats)
  assert(e3.status === 'ok' && e3.best.daily < 0, '赤字は日次利益が負（status は ok のまま。黒字かは集計側で数える）')
  const t = tally([e1, e2, e3, { status: 'no-cost' }, e5])
  assert(t.n === 5 && t.ok === 3 && t['no-cost'] === 1 && t.suspect === 1 && t.profitable === 2 && t.active === 2, `集計: ${JSON.stringify(t)}`)
  assert(median([3, 1, 2]) === 2 && median([1, 2, 3, 4]) === 2.5, '中央値')

  // 母集団の合成。craftsim の重複行（別レシピ）を「A にもある品」と数えないこと（実際に起きたバグ）
  const dupB = uniqueById([{ id: 5, w: 9 }, { id: 5, w: 1 }, { id: 6, w: 3 }], (x) => x.id)
  assert(dupB.length === 2 && dupB[0].w === 9, '先に出た行（週利益の高い行）を残す')
  const merged = mergeCandidates([{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }, { id: 3 }, { id: 5 }])
  assert([...merged.values()].map((x) => `${x.id}${x.src}`).join() === '1A,2AB,3B,5B', `出どころ: ${[...merged.values()].map((x) => x.id + x.src)}`)
  const twiceInB = mergeCandidates([{ id: 7 }], [{ id: 8 }, { id: 8 }])
  assert(twiceInB.get(8).src === 'B', 'B の重複で AB にしない')
  assert(mergeCandidates([{ id: 7 }, { id: 7 }], []).size === 1, 'A の重複も1行')
  console.log('ok')
}

// ── 実行 ───────────────────────────────────────────────────────────────────
if (process.argv.includes('--selftest')) {
  selftest()
} else {
  const args = process.argv.slice(2)
  let TOP = 100
  const worlds = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--top') TOP = Number(args[++i])
    else if (!args[i].startsWith('-')) worlds.push(args[i])
  }
  if (!worlds.length) worlds.push('Ramuh')
  if (!(TOP > 0)) throw new Error('--top には正の整数を')

  const recipes = await loadRecipes()
  const firstRecipe = new Map() // アプリの findRecipeByResultId と同じ「先頭の1件」
  for (const r of recipes) if (!firstRecipe.has(r.result)) firstRecipe.set(r.result, r)
  const marketable = new Set(await getJson(`${BASE}/marketable`))
  const dcCache = {}

  for (const world of worlds) {
    const dc = await dcOf(world, dcCache)
    console.log(`■ ${world}（素材は ${dc} / 売値は ${world} の板）`)

    // A: 取引高ランキングの製作品
    const rowsA = await fetchRows(world, APP)
    const A = uniqueById(
      rowsA.filter((r) => firstRecipe.has(Number(r.itemID))).map((r) => ({ id: Number(r.itemID), name: r.name })),
      (x) => x.id
    )
    // B: craftsim の週利益上位。**craftsim は同じ完成品を複数行で返す**（別レシピ。実測: 上位400行に25品）。
    // 週利益の高い行だけ残して1品1行にする。しないと上位N件が N品にならず、重なりも二重に数える
    const data = await fetchCraftsim(world)
    const rankedB = uniqueById(rank(data), (r) => r.itemID)
    const B = rankedB.slice(0, TOP).map((r) => ({
      id: r.itemID, name: r.name, craftProfit: r.profit, craftYields: r.yields, craftWeekly: r.soldPerWeek,
    }))

    const idsA = new Set(A.map((x) => x.id))
    const overlapAll = rankedB.filter((r) => idsA.has(r.itemID)).length
    const overlapTop = B.filter((x) => idsA.has(x.id)).length

    const cand = mergeCandidates(A, B) // 評価対象は A ∪ B。出どころは src に残す
    const withRecipe = [...cand.values()].filter((x) => firstRecipe.has(x.id))
    const noRecipe = cand.size - withRecipe.length

    const matIds = withRecipe.flatMap((x) => firstRecipe.get(x.id).ingredients.map((i) => i.id))
    const [homeMap, matMap] = await Promise.all([
      fetchAggregated(world, withRecipe.map((x) => x.id), marketable),
      fetchAggregated(dc, matIds, marketable),
    ])

    for (const x of withRecipe) {
      x.recipe = firstRecipe.get(x.id)
      x.ev = evaluate(x.recipe, homeMap.get(x.id), matMap)
    }

    const evA = withRecipe.filter((x) => x.src.includes('A')).map((x) => x.ev)
    const evB = withRecipe.filter((x) => x.src.includes('B')).map((x) => x.ev)
    console.log(`  A 取引高ランキング（製作品）${tallyLine(tally(evA))}`)
    console.log(`  B craftsim 上位${String(B.length).padEnd(3)}（総数 ${data.length}）${tallyLine(tally(evB))}`)
    console.log(`  重なり: B 総数 ∩ A = ${overlapAll}/${A.length}   B 上位${B.length} ∩ A = ${overlapTop}`)
    if (noRecipe) console.log(`  レシピ無し（Teamcraft に無い）: ${noRecipe} 件は評価から除外`)

    // Saddlebag の見積もりはどれだけ楽観か（B の計算可のみ）
    const bOk = withRecipe.filter((x) => x.src.includes('B') && x.ev.status === 'ok')
    if (bOk.length) {
      const ratios = bOk.filter((x) => x.craftProfit > 0).map((x) => x.ev.best.perCraft / x.craftProfit)
      const lost = bOk.filter((x) => x.ev.best.daily <= 0).length
      const yieldsMismatch = bOk.filter((x) => x.craftYields !== (x.recipe.yields ?? 1)).length
      console.log(
        `  craftsim の1回利益 → アプリ基準 の比: 中央値 ${median(ratios).toFixed(2)}` +
        `（25%tile ${quantile(ratios, 0.25).toFixed(2)} / 75%tile ${quantile(ratios, 0.75).toFixed(2)}）` +
        ` ／ アプリ基準で赤字 ${lost}/${bOk.length} ／ レシピの個数不一致 ${yieldsMismatch}`
      )
    }

    // craftsim の「週販売数」はどの階層の数字か。**売れるのはホームワールドだけ**なので、
    // 地域の数字を「取引高」として使うとホームで捌ける量を過大に見積もる
    const ratioOf = (key) =>
      B.map((x) => {
        const w = homeMap.get(x.id)?.[key]
        return w > 0 && x.craftWeekly > 0 ? x.craftWeekly / w : NaN
      }).filter(Number.isFinite)
    const [rW, rD, rR] = [ratioOf('weekWorld'), ratioOf('weekDC'), ratioOf('weekRegion')]
    const near = (xs) => xs.filter((v) => v >= 0.5 && v <= 2).length
    console.log(
      `  craftsim の週販売数 ÷ 実測の週販売数（中央値 / 0.5〜2倍に収まる件数）: ` +
      `${world} ${median(rW).toFixed(1)}倍 (${near(rW)}/${rW.length}) ／ ${dc} ${median(rD).toFixed(1)}倍 (${near(rD)}/${rD.length})` +
      ` ／ 地域 ${median(rR).toFixed(1)}倍 (${near(rR)}/${rR.length})`
    )

    // 合わせて日次利益順に並べたとき、どちらの母集団から来るか
    const ranked = withRecipe
      .filter((x) => x.ev.status === 'ok' && x.ev.best.daily > 0 && x.ev.best.vel >= MIN_VELOCITY)
      .sort((a, b) => b.ev.best.daily - a.ev.best.daily)
    const top = ranked.slice(0, 20)
    const bySrc = (s) => top.filter((x) => x.src === s).length
    console.log(`\n  日次利益の上位20（A∪B・アプリ基準）の出どころ: A のみ ${bySrc('A')} / 両方 ${bySrc('AB')} / B のみ ${bySrc('B')}`)
    console.log('  ' + '品名'.padEnd(34) + ' 出所    日次利益  売れ行き/日   1個利益  品質')
    for (const x of ranked.slice(0, 10)) {
      const b = x.ev.best
      console.log(
        '  ' + x.name.slice(0, 32).padEnd(34) + ' ' + x.src.padEnd(3) +
        gil(b.daily).padStart(12) + String(Math.round(b.vel * 10) / 10).padStart(11) +
        gil(b.profit).padStart(10) + '  ' + b.q
      )
    }
    console.log()
  }
}
