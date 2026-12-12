import { useMemo, useState } from 'react'
import type { ItemsMap, Quality } from '../types'
import { fetchMarketshare, marketshareIds, getHomeWorld } from '../services/marketshare'
import { fetchPrices, fetchHomeWorldPrices, fetchHomeWorldHistories, getScope } from '../services/universalis'
import { fetchRecipes, indexRecipesByResult } from '../hooks/useRecipes'
import { evaluateCraft, buyerStats, matchFilter, ownDaily, SALE_TAX, type BuyerStats, type PickFilter } from '../utils/craftPick'
import { formatGil } from '../utils/calculations'
import { ageHours, formatAge, freshnessClass, oldestUpload, STALE_HOURS } from '../utils/freshness'
import { Spinner } from './Spinner'
import { HelpMark } from './HelpMark'
import { SteadyPickPanel } from './SteadyPickPanel'
import { SurgePanel } from './SurgePanel'

// 「取引高が高く、製作益の高いアイテム」を探す。
//
// 流れ: 取引高ランキング（ホームワールド・7日・流通額順）→ レシピのある品だけ残す
//       → 価格を Universalis から取り直して利益を出す。**外部から持ち込むのは「何を見るか」だけ。**
// 並びの既定は**自分の儲け/日（手数料を引いた利益 × 売れる個数 × 取り分）1本**。取引高と益を別モードに分けない
// （売却おすすめ・通貨レートと同じ理由。どちらか片方で並べると、売れない高額品か薄利の大量品が上に来る）。
//
// 候補は約80件（ランキングは上位約200件が上限で、そのうち製作品が約4割。実測 2026-12-06 / 4ワールド）。
// 母集団を広げる手として craftsim も測ったが見送った（週販売数がホームワールドの数字ではなく
// 地域全体のもので、中央値で14〜39倍に膨らむ。日次利益の上位20に入る craftsim だけの品は80枠中1つ）。
// 経緯と数字は DESIGN.md。

// 出す資格。通貨レートタブと同じ考え方
const MIN_VELOCITY = 1 // 日次1個未満は、利益が出ても日に1個も捌けない
const MAX_AGE_HOURS = STALE_HOURS // 見積もりの最も古い入力が、これより古ければ出さない

interface PickRow {
  itemId: number
  name: string
  quality: Quality
  sell: number
  cost: number
  profit: number
  velocity: number
  daily: number
  lastUploadTime: number // 売値と素材のうち最も古い時刻。見積もりはここまでしか信用できない
  otherRecipes: boolean // 同じ完成品に別のレシピがある。ここで使ったのは先頭の1件（クラフト収益タブと同じ）
  buyer: BuyerStats | null // 直近7日の買い手（ホームワールド・その品質）。取れなければ null
}

interface Excluded {
  noHome: number // 品。ホームの板に平均約定が無い
  noTrade: number // 品。ホームの板では売れていない
  suspect: string[] // 品。平均が外れ値に引かれている疑い
  noCost: string[] // 品。素材の価格が取れない
  loss: number // 品質別の行。赤字
  slow: number // 品質別の行。日次販売が足切り未満
  stale: number // 品質別の行。データが古い、または不明
}

interface Result {
  rows: PickRow[]
  excluded: Excluded
  failed: number // 取り直しても価格が取れなかった品（完成品と素材）
  candidates: number // 取引高ランキングのうち、レシピのある品
  ranked: number // 取引高ランキングの件数
  world: string // 売値の板
  scope: string // 素材の板
  at: number
}

type SortKey =
  | 'name' | 'own' | 'daily' | 'velocity' | 'profit' | 'margin' | 'buyers' | 'topShare' | 'sell' | 'cost' | 'fresh'

const DEFAULT_SHARE = 10 // 市場の販売数のうち自分が取れると仮定する割合（%）。実測ではなく仮定

const DEFAULT_FILTER: PickFilter = { minVelocity: 20, minMargin: 30, minBuyers: 5, maxTopShare: 40 }

const FILTER_FIELDS: { key: keyof PickFilter; label: string; unit: string }[] = [
  { key: 'minVelocity', label: '売れ行き/日', unit: '個以上' },
  { key: 'minMargin', label: '利益率', unit: '%以上' },
  { key: 'minBuyers', label: '買い手', unit: '人以上' },
  { key: 'maxTopShare', label: '最大の買い手の割合', unit: '%以下' },
]

interface Column {
  key: SortKey
  label: string
  left?: boolean
  get: (r: PickRow) => number | string
  unknown?: (r: PickRow) => boolean
  help?: string
}

const columnsFor = (share: number): Column[] => [
  { key: 'name', label: '完成品', left: true, get: (r) => `${r.name} ${r.quality}` },
  {
    key: 'own', label: '自分の儲け/日 (G)', get: (r) => ownDaily(r, share),
    help:
      `（売値 × ${1 - SALE_TAX} − 原価） × 1日の販売個数 × 自分の取り分${share}%。` +
      '取り分は仮定で、手数料を引いた額です。製作の手間は入っていません',
  },
  {
    key: 'daily', label: '日次利益 (G)', get: (r) => r.daily,
    help:
      '1個あたり利益 × 1日に売れる個数（ホームワールド・その品質）。取引高と益を別々に並べず、' +
      '掛けた1本で並べます。益が大きくても売れない品、売れても薄利の品が上に来ないようにするためで、既定はこの順です',
  },
  {
    key: 'velocity', label: '売れ行き/日', get: (r) => r.velocity,
    help: '1日あたりの販売個数（ホームワールドの板、その品質）',
  },
  {
    key: 'profit', label: '1個利益 (G)', get: (r) => r.profit,
    help: '売値 − 原価。売値も素材も実勢（平均約定）で、最安出品ではありません',
  },
  {
    key: 'margin', label: '利益率', get: (r) => r.profit / r.sell,
    help: '1個利益 ÷ 売値',
  },
  {
    key: 'buyers', label: '買い手', get: (r) => r.buyer?.buyers ?? 0, unknown: (r) => !r.buyer,
    help: '直近7日にこの品質を買った人数（ホームワールド）。多いほど、1人が抜けても売れ行きと価格が保たれます',
  },
  {
    key: 'topShare', label: '最大の割合', get: (r) => r.buyer?.topShare ?? 0, unknown: (r) => !r.buyer,
    help: '直近7日の販売個数のうち、一番多く買った1人が占める割合。大きいほど1人の大量買いに支えられています',
  },
  {
    key: 'sell', label: '売値 (G)', get: (r) => r.sell,
    help: 'ホームワールドの板の実勢（平均約定）。売れるのはホームワールドだけなので、DC 全体の値は使いません',
  },
  {
    key: 'cost', label: '原価 (G)', get: (r) => r.cost,
    help: '素材の実勢の合計 ÷ 1回で作れる個数。NQ の行は NQ 素材、HQ の行は HQ 素材で見ています',
  },
  {
    key: 'fresh', label: '鮮度', get: (r) => r.lastUploadTime, unknown: (r) => !r.lastUploadTime,
    help: '売値と素材のうち最も古いデータの経過時間。この見積もりは、これより新しくはなりません',
  },
]

interface Props {
  items: ItemsMap | null
  onNavigateToCraft?: (id: number, name: string) => void
}

export function CraftPickTab({ items, onNavigateToCraft }: Props) {
  const [phase, setPhase] = useState<'idle' | 'ranking' | 'prices' | 'buyers'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [sortKey, setSortKey] = useState<SortKey>('own')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [mode, setMode] = useState<'ranking' | 'steady' | 'surge'>('ranking')
  const [showAll, setShowAll] = useState(false)
  const [filter, setFilter] = useState<PickFilter>(DEFAULT_FILTER)
  const [share, setShare] = useState(DEFAULT_SHARE)
  const columns = useMemo(() => columnsFor(share), [share])

  const running = phase !== 'idle'
  const home = getHomeWorld()
  const nameOf = (id: number) => items?.[id]?.ja || items?.[id]?.en || `ID:${id}`

  async function handleSearch() {
    const world = getHomeWorld()
    if (!world) {
      setError('設定タブでホームワールドを選んでください（取引高ランキングはワールド単位でしか取れません）')
      return
    }
    setError(null)
    setResult(null)
    setShowAll(false)
    setPhase('ranking')
    try {
      const ranking = marketshareIds(await fetchMarketshare(world))
      // 約13MB。クラフト収益タブと取得を共有するので、2回目以降は待たない
      const index = indexRecipesByResult(await fetchRecipes())
      const candidates = ranking.filter((id) => index.has(id))
      if (!candidates.length) throw new Error('取引高ランキングに製作できる品がありませんでした')

      setPhase('prices')
      const materialIds = new Set<number>()
      for (const id of candidates) for (const i of index.get(id)!.recipe.ingredients) materialIds.add(i.id)
      // 売値はホームワールドの板、素材は取得範囲（クラフト収益タブと同じ分担）
      const failed = new Set<number>()
      const [homePrices, mats] = await Promise.all([
        fetchHomeWorldPrices(candidates, failed),
        fetchPrices([...materialIds], failed),
      ])

      const rows: PickRow[] = []
      const ex: Excluded = { noHome: 0, noTrade: 0, suspect: [], noCost: [], loss: 0, slow: 0, stale: 0 }
      for (const id of candidates) {
        const { recipe, count } = index.get(id)!
        const name = nameOf(id)
        const home = homePrices.get(id)
        const ev = evaluateCraft(recipe, home, mats)
        if (ev.status === 'no-home') { ex.noHome++; continue }
        if (ev.status === 'no-trade') { ex.noTrade++; continue }
        if (ev.status === 'suspect') { ex.suspect.push(name); continue }
        if (ev.status === 'no-cost') { ex.noCost.push(name); continue }

        // 見積もりは最も古い入力までしか信用できない（クラフト収益タブと同じ見方）
        const { oldest } = oldestUpload([
          home?.lastUploadTime,
          ...recipe.ingredients.map((i) => mats.get(i.id)?.lastUploadTime),
        ])
        for (const r of ev.rows) {
          if (!(r.profit > 0)) { ex.loss++; continue }
          if (r.velocity < MIN_VELOCITY) { ex.slow++; continue }
          if (ageHours(oldest) > MAX_AGE_HOURS) { ex.stale++; continue }
          rows.push({
            itemId: id, name, quality: r.quality, sell: r.sell, cost: r.cost, profit: r.profit,
            velocity: r.velocity, daily: r.daily, lastUploadTime: oldest, otherRecipes: count > 1,
            buyer: null,
          })
        }
      }
      setPhase('buyers')
      const histories = await fetchHomeWorldHistories([...new Set(rows.map((r) => r.itemId))])
      for (const r of rows) {
        const trades = histories.get(r.itemId)?.filter((e) => e.hq === (r.quality === 'HQ'))
        r.buyer = trades ? buyerStats(trades) : null
      }
      setResult({
        rows, excluded: ex, failed: failed.size, candidates: candidates.length, ranked: ranking.length,
        world, scope: getScope().name, at: Date.now(),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPhase('idle')
    }
  }

  const filtered = useMemo(() => {
    const rows: PickRow[] = []
    let out = 0
    let unknown = 0
    for (const r of result?.rows ?? []) {
      const m = matchFilter(r, filter)
      if (m === 'ok') rows.push(r)
      else if (m === 'out') out++
      else unknown++
    }
    return { rows, out, unknown }
  }, [result, filter])

  const sorted = useMemo(() => {
    const col = columns.find((c) => c.key === sortKey)
    if (!col) return filtered.rows
    return [...filtered.rows].sort((a, b) => {
      // 不明値は昇順でも降順でも末尾へ
      const au = col.unknown?.(a) ?? false
      const bu = col.unknown?.(b) ?? false
      if (au !== bu) return au ? 1 : -1
      const av = col.get(a)
      const bv = col.get(b)
      const diff =
        typeof av === 'string' ? av.localeCompare(bv as string, 'ja') : av - (bv as number)
      return sortDir === 'asc' ? diff : -diff
    })
  }, [filtered, columns, sortKey, sortDir])

  function toggleSort(key: SortKey) {
    if (key === sortKey) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
    else {
      setSortKey(key)
      setSortDir(key === 'name' ? 'asc' : 'desc')
    }
  }

  const shown = showAll ? sorted : sorted.slice(0, 20)
  const ex = result?.excluded

  return (
    <div className="space-y-4">
      {/* どれも取得はボタン。切り替えても結果は消えない（全部を常時マウントして隠す） */}
      <div className="flex flex-wrap gap-0.5 bg-gray-800 rounded-lg p-0.5 w-fit max-w-full">
        {([
          ['ranking', '売れ行き順（取引高ランキング）'],
          ['steady', '安定・高利益（全製作品・30日）'],
          ['surge', '急上昇（直近2日・全品）'],
        ] as const).map(
          ([id, label]) => (
            <button
              key={id}
              onClick={() => setMode(id)}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                mode === id ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          )
        )}
      </div>
      <div className={mode === 'steady' ? '' : 'hidden'}>
        <SteadyPickPanel items={items} onNavigateToCraft={onNavigateToCraft} />
      </div>
      <div className={mode === 'surge' ? '' : 'hidden'}>
        <SurgePanel items={items} onNavigateToCraft={onNavigateToCraft} />
      </div>
      <div className={`space-y-4 ${mode === 'ranking' ? '' : 'hidden'}`}>
      <div className="card space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={handleSearch}
            disabled={!items || running}
            className="px-4 py-2 rounded font-medium text-sm bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white transition-colors"
          >
            探す（{home || 'ホームワールド未設定'}）
          </button>
          {running && (
            <span className="flex items-center gap-2 text-xs text-gray-400">
              <Spinner size="sm" />
              {phase === 'ranking'
                ? '取引高ランキングとレシピを取得中…'
                : phase === 'prices' ? '価格を取得中…' : '買い手の人数を調べています…'}
            </span>
          )}
        </div>
        <p className="text-xs text-gray-500">
          ホームワールドの<strong className="text-gray-400">取引高ランキング</strong>（直近7日・流通額順）に載った品のうち、
          レシピのあるものを、<strong className="text-gray-400">自分の儲け/日（手数料を引いた利益 × 1日に売れる個数 × 取り分）</strong>の順に並べます。
          売値は<strong className="text-gray-400">ホームワールドの板</strong>、素材は
          <strong className="text-gray-400">取得範囲（{getScope().name}）</strong>の、どちらも実勢（平均約定）です。
          <br />
          ランキングは約200件が上限で、製作品はその約4割（約80件）です。「探す」たびに最新の取引高で取り直します。
          行をクリックすると、クラフト収益タブで素材ごとの内訳を見られます（素材の単価を実際の買値に書き換えて検算できます）。
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-400">
          {FILTER_FIELDS.map((f) => (
            <label key={f.key} className="flex items-center gap-1.5">
              {f.label}
              <input
                type="number"
                min={0}
                value={filter[f.key]}
                onChange={(e) => setFilter((v) => ({ ...v, [f.key]: Number(e.target.value) }))}
                className="w-16 bg-gray-900 border border-gray-700 rounded px-1.5 py-0.5 text-right text-gray-200"
              />
              {f.unit}
            </label>
          ))}
          <label className="flex items-center gap-1.5">
            自分の取り分
            <input
              type="number"
              min={0}
              max={100}
              value={share}
              onChange={(e) => setShare(Number(e.target.value))}
              className="w-16 bg-gray-900 border border-gray-700 rounded px-1.5 py-0.5 text-right text-gray-200"
            />
            %
          </label>
          <button
            onClick={() => setFilter({ minVelocity: 0, minMargin: 0, minBuyers: 0, maxTopShare: 100 })}
            className="text-blue-400 hover:text-blue-300"
          >
            絞り込みを外す
          </button>
        </div>
        {!home && (
          <p className="text-xs text-amber-600/90">
            設定タブでホームワールドを選んでください。取引高ランキングはワールド単位でしか取れません。
          </p>
        )}
      </div>

      {error && <div className="card border-red-800 bg-red-900/20 text-red-400 text-sm">{error}</div>}

      {result && ex && (
        <div className="card space-y-2">
          <p className="stat-label">
            {sorted.length} 行
            <span className="text-gray-600 normal-case">
              {'　'}ランキング {result.ranked} 件 → 製作品 {result.candidates} 件
              ／ 売値: {result.world}（ホームワールド）・素材: {result.scope}
              ／ 取得 {formatAge(result.at)}
            </span>
          </p>

          {/* 落とした件数は必ず出す。黙って落とすと、利用者からは取得漏れに見える */}
          <p className="text-xs text-gray-600">
            除外（品）: ホームの板に売れ行きなし {ex.noHome + ex.noTrade}
            ／ 平均が外れ値 {ex.suspect.length}
            ／ 素材の価格が取れない {ex.noCost.length}
            {'　'}除外（品質別の行）: 赤字 {ex.loss} ／ 日次{MIN_VELOCITY}個未満 {ex.slow}
            ／ データが{MAX_AGE_HOURS / 24}日より古い・不明 {ex.stale}
            {'　'}絞り込みで非表示の行: 条件外 {filtered.out} ／ 買い手が確認できない {filtered.unknown}
          </p>
          {result.failed > 0 && (
            <p className="text-xs text-amber-600/90">
              {result.failed} 品の価格が取得できませんでした。その分は上の件数に混ざっています。もう一度「探す」と取れることがあります。
            </p>
          )}
          {(ex.suspect.length > 0 || ex.noCost.length > 0) && (
            <details className="text-xs text-gray-600">
              <summary className="cursor-pointer hover:text-gray-400">外れ値・素材欠損で外した品</summary>
              {ex.suspect.length > 0 && (
                <p className="mt-1">
                  <span className="text-gray-500">平均が外れ値に引かれている疑い</span>
                  （最安出品も直近の約定も平均と食い違うので、桁違いの約定が1件混ざっている可能性が高い）:{' '}
                  {ex.suspect.join('、')}
                </p>
              )}
              {ex.noCost.length > 0 && (
                <p className="mt-1">
                  <span className="text-gray-500">素材の価格が取れない</span>
                  （0円として合算すると最安に見えてしまうので伏せています）: {ex.noCost.join('、')}
                </p>
              )}
            </details>
          )}

          {sorted.length === 0 ? (
            <p className="text-gray-500 text-sm text-center py-6">条件を満たす品がありませんでした</p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead>
                    <tr className="text-left text-gray-400 border-b border-gray-700 text-xs">
                      {columns.map((c) => (
                        <th
                          key={c.key}
                          onClick={() => toggleSort(c.key)}
                          className={`pb-1 pr-3 font-medium cursor-pointer select-none hover:text-gray-200 whitespace-nowrap ${
                            c.left ? '' : 'text-right'
                          }`}
                        >
                          {c.label}
                          {c.help && <HelpMark text={c.help} />}
                          <span className={sortKey === c.key ? 'text-blue-400' : 'text-gray-700'}>
                            {sortKey === c.key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ' ⇅'}
                          </span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-800">
                    {shown.map((r) => (
                      <tr
                        key={`${r.itemId}-${r.quality}`}
                        className="hover:bg-gray-800/50 cursor-pointer"
                        onClick={() => onNavigateToCraft?.(r.itemId, r.name)}
                      >
                        <td className="py-1.5 pr-3 text-gray-200">
                          {r.name}
                          <span className={`ml-1.5 ${r.quality === 'HQ' ? 'badge-hq' : 'badge-nq'}`}>{r.quality}</span>
                          {r.otherRecipes && (
                            <span
                              className="ml-1.5 text-xs text-amber-600/80"
                              title="この完成品には別のレシピ（別の職・別の素材）があります。ここで使ったのは先頭の1件で、クラフト収益タブと同じです。別のレシピのほうが安く作れる可能性があります"
                            >
                              別レシピあり
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-cyan-300 font-medium">
                          {formatGil(ownDaily(r, share), false)}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-gray-400">
                          {formatGil(r.daily, false)}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-gray-400">{r.velocity.toFixed(1)}</td>
                        <td className="py-1.5 pr-3 text-right text-emerald-300">{formatGil(r.profit, false)}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">
                          {Math.round((r.profit / r.sell) * 100)}%
                        </td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{r.buyer ? r.buyer.buyers : '—'}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-400">
                          {r.buyer ? `${Math.round(r.buyer.topShare * 100)}%` : '—'}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{formatGil(r.sell, false)}</td>
                        <td className="py-1.5 pr-3 text-right text-red-300/80">{formatGil(r.cost, false)}</td>
                        <td className={`py-1.5 text-right text-xs ${freshnessClass(r.lastUploadTime)}`}>
                          {formatAge(r.lastUploadTime)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {sorted.length > shown.length && (
                <button
                  onClick={() => setShowAll(true)}
                  className="mt-2 text-xs text-blue-400 hover:text-blue-300"
                >
                  残り {sorted.length - shown.length} 行も表示
                </button>
              )}
            </>
          )}
        </div>
      )}
      </div>
    </div>
  )
}
