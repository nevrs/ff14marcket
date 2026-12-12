import { useMemo, useState } from 'react'
import type { ItemsMap, Quality } from '../types'
import { getHomeWorld, fetchMarketshareStats } from '../services/marketshare'
import { fetchHomeWorldHistories } from '../services/universalis'
import { cachedRecipes, fetchRecipes } from '../hooks/useRecipes'
import {
  analyzeSurge, surgeCandidates, surgeReject, surgeValue, SURGE,
  type SurgeMetrics, type SurgeReject, type SurgeRules,
} from '../utils/surge'
import { formatGil } from '../utils/calculations'
import { formatAge } from '../utils/freshness'
import { Spinner } from './Spinner'
import { HelpMark } from './HelpMark'
import { NumField } from './NumField'

// 「急に売れ出した品」を探す。メジャーアップデート直後の新アイテムや、価格が動き出した品を、任意の時点で見るための道具。
// **「安定・高利益」（SteadyPickPanel）の逆側**: あちらは数日に固まった流行を外し、こちらはそれを拾う。
// 拾うのは短期の動きで、続く保証はない（おすすめとは呼ばない。DESIGN.md「急上昇」）。
//
// 流れ（utils/surge.ts）:
//   1. Saddlebag の marketshare を「直近24時間」と「直近7日」で引き、24時間の販売が7日に占める割合で候補を最大60品に絞る。
//      ここは何を見るかを選ぶだけで、数字は画面に出さない
//   2. 候補のホームワールドの約定履歴30日を取り、直近2日と普段（その前の28日）を取引回数で比べる
// 母集団は全アイテム（製作できない品も含む）。製作できる品には印を付ける。
// ボタンで取りに行く。自動取得しないこと（App は全タブを常時マウントするので、起動のたびに外部 API を叩くことになる）。

const DEFAULT_RULES: SurgeRules = SURGE

interface Row {
  id: number
  name: string
  quality: Quality
  m: SurgeMetrics
  craftable: boolean | null // レシピを取れなかったときは null（不明）
  value: number
}

interface Result {
  rows: Row[]
  shortCount: number // 直近24時間の一覧の件数（流通額順 + 販売数順）
  longCount: number // 7日の一覧
  candidates: number // 履歴を取った品
  noHistory: number // 履歴が取れなかった品
  world: string
  at: number // ミリ秒
}

type SortKey = 'name' | 'value' | 'ratio' | 'recent' | 'base' | 'price' | 'move' | 'buyers' | 'top'

interface Column {
  key: SortKey
  label: string
  left?: boolean
  get: (r: Row) => number | string
  help?: string
}

const COLUMNS: Column[] = [
  { key: 'name', label: '品', left: true, get: (r) => `${r.name} ${r.quality}` },
  {
    key: 'value', label: '勢い (G/日)', get: (r) => r.value,
    help: '（直近の取引回数/日 − 普段の取引回数/日）× 直近の売値。1回1個として見た**増えた売上の大きさ**で、既定はこの順です。倍率だけで並べると、安い品の「1日1回が3回」が上に来ます。個数は使いません（少数の買い手が数百個ずつ買う消耗品が首位になるため）',
  },
  {
    key: 'ratio', label: '倍率', get: (r) => (r.m.noBase ? Infinity : r.m.ratio),
    help: '直近の1日あたり取引**回数** ÷ 普段の1日あたり取引回数。個数ではなく回数で見るのは、少数の買い手が数百個ずつ買う消耗品を「人気」と読まないため。「新」は普段の28日に約定が1件もない品（新アイテム、または長く休んでいた品。約定からは区別できません）',
  },
  { key: 'recent', label: '直近 (回/日)', get: (r) => r.m.recentTradesPerDay, help: '直近2日の取引回数 ÷ 2' },
  { key: 'base', label: '普段 (回/日)', get: (r) => r.m.baseTradesPerDay, help: '直近2日より前の取引回数 ÷ 日数（最大28日）' },
  { key: 'price', label: '直近の売値 (G)', get: (r) => r.m.recentPrice, help: '直近2日の約定の中央値（個数で重み付け）。ホームワールド・その品質' },
  {
    key: 'move', label: '価格の変化', get: (r) => r.m.priceMove ?? 1,
    help: '直近の売値 ÷ 普段の売値。1より大きいほど値上がり。普段の約定が3件未満の品は「—」',
  },
  { key: 'buyers', label: '買い手', get: (r) => r.m.buyers, help: '直近2日にこの品質を買った人数。名前は表示しません' },
  { key: 'top', label: '最大の割合', get: (r) => r.m.topShare, help: '直近2日の販売個数のうち、一番多く買った1人の割合' },
]

const REASON_LABEL: Record<SurgeReject, string> = {
  trades: '直近の取引が少ない',
  buyers: '買い手が少ない',
  topShare: '1人の割合が大きい',
  ratio: '倍率が足りない',
}

interface Props {
  items: ItemsMap | null
  onNavigateToCraft?: (id: number, name: string) => void
}

export function SurgePanel({ items, onNavigateToCraft }: Props) {
  const [phase, setPhase] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [rules, setRules] = useState<SurgeRules>(DEFAULT_RULES)
  const [onlyCraftable, setOnlyCraftable] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>('value')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [showAll, setShowAll] = useState(false)

  const home = getHomeWorld()
  const running = phase !== null

  async function handleSearch() {
    const world = getHomeWorld()
    if (!world) {
      setError('設定タブでホームワールドを選んでください（取引の一覧も約定の履歴も、ホームワールドで見ます）')
      return
    }
    setError(null)
    setResult(null)
    setShowAll(false)
    try {
      setPhase('取引の勢いを調べています（直近24時間 / 7日）…')
      // 直列（Saddlebag への礼儀）。1回に約200件が上限なので、流通額順と販売数順を重ねる
      const short = await fetchMarketshareStats(world, 24)
      const long = await fetchMarketshareStats(world, 168)
      const cands = surgeCandidates(short, long)
      if (!cands.length) throw new Error('候補がありませんでした（直近24時間に動いた品がまだ少ない可能性があります）')
      const names = new Map(cands.map((c) => [c.id, c.name]))

      const hist = await fetchHomeWorldHistories(
        cands.map((c) => c.id), 30,
        (done, total) => setPhase(`約定履歴30日を取得中… ${done} / ${total}`)
      )

      // 製作できる品の印。**取れなくても結果は出す**（印が付かないだけ）。約13MB だが他のタブと取得を共有する
      setPhase('レシピを確認中…')
      let craftable: Set<number> | null = null
      try {
        const recipes = cachedRecipes() ?? (await fetchRecipes())
        craftable = new Set(recipes.filter((r) => (r.job ?? 0) >= 8 && (r.job ?? 0) <= 15).map((r) => r.result))
      } catch {
        // 不明のまま
      }

      const now = Math.floor(Date.now() / 1000)
      const rows: Row[] = []
      let noHistory = 0
      for (const c of cands) {
        const entries = hist.get(c.id)
        if (!entries) { noHistory++; continue }
        const name = items?.[c.id]?.ja || items?.[c.id]?.en || names.get(c.id) || `ID:${c.id}`
        for (const quality of ['NQ', 'HQ'] as Quality[]) {
          const m = analyzeSurge(entries.filter((e) => e.hq === (quality === 'HQ')), { now })
          if (!m) continue
          rows.push({
            id: c.id, name, quality, m, value: surgeValue(m),
            craftable: craftable ? craftable.has(c.id) : null,
          })
        }
      }
      setResult({
        rows, shortCount: short.length, longCount: long.length, candidates: cands.length,
        noHistory, world, at: Date.now(),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPhase(null)
    }
  }

  // 閾値は取得とは別に毎回掛け直す（画面の入力で動かせる）
  const evaluated = useMemo(() => {
    const rows: Row[] = []
    const rejected: Partial<Record<SurgeReject, number>> = {}
    let notCraftable = 0
    for (const r of result?.rows ?? []) {
      const why = surgeReject(r.m, rules)
      if (why) { rejected[why] = (rejected[why] ?? 0) + 1; continue }
      if (onlyCraftable && r.craftable !== true) { notCraftable++; continue }
      rows.push(r)
    }
    return { rows, rejected, notCraftable }
  }, [result, rules, onlyCraftable])

  const sorted = useMemo(() => {
    const col = COLUMNS.find((c) => c.key === sortKey)
    if (!col) return evaluated.rows
    return [...evaluated.rows].sort((a, b) => {
      const av = col.get(a)
      const bv = col.get(b)
      const diff = typeof av === 'string' ? av.localeCompare(bv as string, 'ja') : av - (bv as number)
      // Infinity - Infinity は NaN になる（「新」同士は並びを変えない）
      return (Number.isNaN(diff) ? 0 : diff) * (sortDir === 'asc' ? 1 : -1)
    })
  }, [evaluated, sortKey, sortDir])

  function toggleSort(key: SortKey) {
    if (key === sortKey) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
    else {
      setSortKey(key)
      setSortDir(key === 'name' ? 'asc' : 'desc')
    }
  }

  const shown = showAll ? sorted : sorted.slice(0, 30)
  const setRule = (key: keyof SurgeRules, value: number) => setRules((r) => ({ ...r, [key]: value }))

  return (
    <div className="space-y-4">
      <div className="card space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={handleSearch}
            disabled={!items || running}
            className="px-4 py-2 rounded font-medium text-sm bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white transition-colors"
          >
            急上昇を調べる（{home || 'ホームワールド未設定'}）
          </button>
          {phase && (
            <span className="flex items-center gap-2 text-xs text-gray-400">
              <Spinner size="sm" />
              {phase}
            </span>
          )}
        </div>
        <p className="text-xs text-gray-500">
          <strong className="text-gray-400">直近{SURGE.recentDays}日の取引が、普段（その前の28日）より急に増えた品</strong>を探します。
          メジャーアップデート直後の新アイテムや、価格が動き出した品を、好きなときに見るためのものです。
          <strong className="text-gray-400">短期の動きで、続く保証はありません</strong>
          （数日に固まった流行は「安定・高利益」では外しているので、こちらが拾います）。
          <br />
          取引高（24時間と7日）で候補を最大60品に絞り、ホームワールドの約定履歴30日で測り直します。数十秒で終わります。
          製作できない品も含みます（製作できる品には印が付きます）。
          名前が英語で出る、「製作可」が付かない場合は、アイテム名やレシピのデータがまだ新パッチに追いついていません。
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-400">
          <NumField label="倍率" unit="倍以上" value={rules.minRatio} onChange={(v) => setRule('minRatio', v)} />
          <NumField label="直近の取引" unit="回以上" value={rules.minTrades} onChange={(v) => setRule('minTrades', v)} />
          <NumField label="買い手" unit="人以上" value={rules.minBuyers} onChange={(v) => setRule('minBuyers', v)} />
          <NumField
            label="最大の買い手の割合" unit="%以下" value={Math.round(rules.maxTopShare * 100)}
            onChange={(v) => setRule('maxTopShare', v / 100)}
          />
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={onlyCraftable} onChange={(e) => setOnlyCraftable(e.target.checked)} />
            製作できる品だけ
          </label>
          <button
            onClick={() => { setRules(DEFAULT_RULES); setOnlyCraftable(false) }}
            className="text-blue-400 hover:text-blue-300"
          >
            初期値に戻す
          </button>
        </div>
        {!home && (
          <p className="text-xs text-amber-600/90">設定タブでホームワールドを選んでください。取引の一覧も約定の履歴も、ホームワールドで見ます。</p>
        )}
      </div>

      {error && <div className="card border-red-800 bg-red-900/20 text-red-400 text-sm">{error}</div>}

      {result && (
        <div className="card space-y-2">
          <p className="stat-label">
            {sorted.length} 行
            <span className="text-gray-600 normal-case">
              {'　'}取引高の一覧（24時間 {result.shortCount} / 7日 {result.longCount}）→ 候補 {result.candidates} 品
              ／ 売値・取引: {result.world}（ホームワールド）／ 取得 {formatAge(result.at)}
            </span>
          </p>
          <p className="text-xs text-gray-600">
            除外（品）: 約定履歴が取れない {result.noHistory}
            {'　'}除外（品質別の行）:{' '}
            {(Object.keys(REASON_LABEL) as SurgeReject[]).map((k) => `${REASON_LABEL[k]} ${evaluated.rejected[k] ?? 0}`).join(' ／ ')}
            {onlyCraftable && ` ／ 製作できない ${evaluated.notCraftable}`}
          </p>

          {sorted.length === 0 ? (
            <p className="text-gray-500 text-sm text-center py-6">
              条件を満たす品がありませんでした。急に動いた品が無い時期もあります。上の条件をゆるめてみてください。
            </p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead>
                    <tr className="text-left text-gray-400 border-b border-gray-700 text-xs">
                      {COLUMNS.map((c) => (
                        <th
                          key={c.key}
                          onClick={() => toggleSort(c.key)}
                          className={`pb-1 pr-3 font-medium cursor-pointer select-none hover:text-gray-200 whitespace-nowrap ${c.left ? '' : 'text-right'}`}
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
                        key={`${r.id}-${r.quality}`}
                        className={`hover:bg-gray-800/50 ${r.craftable ? 'cursor-pointer' : ''}`}
                        onClick={() => r.craftable && onNavigateToCraft?.(r.id, r.name)}
                      >
                        <td className="py-1.5 pr-3 text-gray-200">
                          {r.name}
                          <span className={`ml-1.5 ${r.quality === 'HQ' ? 'badge-hq' : 'badge-nq'}`}>{r.quality}</span>
                          {r.craftable && (
                            <span className="ml-1.5 text-xs text-emerald-500/90" title="製作できます。行をクリックするとクラフト収益タブで原価を見られます">
                              製作可
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-cyan-300 font-medium">{formatGil(r.value, false)}</td>
                        <td className="py-1.5 pr-3 text-right text-amber-300">
                          {r.m.noBase ? (
                            <span title="普段の28日に約定が1件もありません（新アイテム、または長く休んでいた品）">新</span>
                          ) : (
                            `×${r.m.ratio.toFixed(1)}`
                          )}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-gray-200">{r.m.recentTradesPerDay.toFixed(1)}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-500">{r.m.baseTradesPerDay.toFixed(2)}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{formatGil(r.m.recentPrice, false)}</td>
                        <td className={`py-1.5 pr-3 text-right ${moveClass(r.m.priceMove)}`}>
                          {r.m.priceMove === null ? '—' : `×${r.m.priceMove.toFixed(2)}`}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{r.m.buyers}</td>
                        <td className="py-1.5 text-right text-gray-400">{Math.round(r.m.topShare * 100)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {sorted.length > shown.length && (
                <button onClick={() => setShowAll(true)} className="mt-2 text-xs text-blue-400 hover:text-blue-300">
                  残り {sorted.length - shown.length} 行も表示
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** 値上がりは黄、値下がりは赤み。小さな動き（±10%）は目立たせない */
function moveClass(move: number | null): string {
  if (move === null || (move >= 0.9 && move <= 1.1)) return 'text-gray-500'
  return move > 1 ? 'text-amber-400' : 'text-red-300/80'
}
