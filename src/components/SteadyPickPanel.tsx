import { useMemo, useState } from 'react'
import type { ItemsMap, Quality, UniversalisItem } from '../types'
import { getHomeWorld } from '../services/marketshare'
import { fetchSteadySnapshot, SnapshotMissing } from '../services/steadySnapshot'
import {
  fetchHomeWorldPrices, fetchHomeWorldHistories, refetchUnpriced, getScope,
} from '../services/universalis'
import { fetchRecipes, indexRecipesByResult } from '../hooks/useRecipes'
import { SALE_TAX } from '../utils/craftPick'
import {
  analyze, evaluateRow, costsOf, screenQuality, RULES, SCREEN, SNAPSHOT_STALE_SEC,
  type Rules, type RejectReason, type SteadyRow,
} from '../utils/steadyPick'
import { formatGil } from '../utils/calculations'
import { formatAge } from '../utils/freshness'
import { Spinner } from './Spinner'
import { HelpMark } from './HelpMark'

// 「安定して売れ、利益が大きい」製作品を探す。**日次の売れ行き順（製作おすすめ）とは母集団も物差しも別。**
//
// 母集団: 全製作品（約11,000件）→ ホームの板で「売値2,000G以上・日次0.3〜30個」だけ残す（約400件）
//         → ホームの約定履歴30日を取って判定する。取引高ランキングは使わない: ランキングは流通額順の
//         上位約200件で、値段が高く数が少ない品（今回見つけたい品）はそもそも載らない。
// 物差し: 売れた日数・買い手の広がり・価格の揃い・直近の崩れ（`utils/steadyPick.ts`）。
//         数日に固まった流行（ハイランドブーツ: 30日で売れたのは5日、直近の3日間に集中）と、
//         1人の大量買いに支えられた売れ行きを外す。
// 並びは月の儲け（1個利益 × 30日の販売個数）。**自分の取り分ではなく市場全体の額**。
//
// 取得は2通り。どちらも自動では取りに行かない（App は全タブを常時マウントするので、起動のたびに叩くことになる）。
//   - 共有データ: 毎日 GitHub Actions が同じ判定を回して置いたファイル（tools/steady-premium.mjs）。数十KBで、即座に出る。
//     **`RULES` を掛ける前**の行なので、閾値と匠の早業の入力は端末側で効く。複数の端末が同じ結果を見る。
//   - 自分で取得: 画面で同じ手順を回す。重い（aggregated 約100本 + 素材 + 履歴約40本・数分）が、今の板の値で見られる。

const JOBS: Record<number, string> = {
  8: '木工', 9: '鍛冶', 10: '甲冑', 11: '彫金', 12: '革', 13: '裁縫', 14: '錬金', 15: '調理',
}
const DEFAULT_EYE_LV = 90 // Lv100 のクラフターが匠の早業を使える最大のレシピLv

interface Candidate extends SteadyRow {
  name: string
}

interface Result {
  candidates: Candidate[]
  recipesTotal: number // ホームの板を調べた製作品
  screened: number // 1段目を通った品
  noCost: number // 素材の価格が取れない品
  noHistory: number // 履歴が取れなかった品
  failed: number // 取り直しても価格が取れなかった品（ホームの板 + 素材）
  world: string
  scope: string // 素材の価格の範囲
  at: number // 取得した時刻（ミリ秒）
  source: 'shared' | 'live'
}

type SortKey = 'name' | 'month' | 'profit' | 'sell' | 'cost' | 'units' | 'buyers' | 'top' | 'days' | 'drift'

interface Row extends Candidate {
  cost: number
  profit: number
  month: number
}

interface Column {
  key: SortKey
  label: string
  left?: boolean
  get: (r: Row) => number | string
  help?: string
}

const COLUMNS: Column[] = [
  { key: 'name', label: '完成品', left: true, get: (r) => `${r.name} ${r.quality}` },
  {
    key: 'month', label: '月の儲け (G)', get: (r) => r.month,
    help: '1個利益 × 直近30日の販売個数。**市場全体の額**で、自分の取り分ではありません。既定はこの順です',
  },
  {
    key: 'profit', label: '1個利益 (G)', get: (r) => r.profit,
    help: `売値（約定の中央値）× ${1 - SALE_TAX}（手数料${SALE_TAX * 100}%を引く）− 原価`,
  },
  {
    key: 'sell', label: '売値 (G)', get: (r) => r.m.median,
    help: '直近30日の約定の中央値（ホームワールド・その品質）。平均は約定1件で桁が変わるので使いません',
  },
  {
    key: 'cost', label: '原価 (G)', get: (r) => r.cost,
    help: '素材の実勢の合計 ÷ 1回で作れる個数。匠の早業が使えるレシピのHQは、NQ 素材で見ています（上の入力）',
  },
  { key: 'units', label: '30日の個数', get: (r) => r.m.units, help: '直近30日の販売個数（ホームワールド・その品質）' },
  { key: 'buyers', label: '買い手', get: (r) => r.m.buyers, help: '直近30日にこの品質を買った人数。名前は表示しません' },
  {
    key: 'top', label: '最大の割合', get: (r) => r.m.topShare,
    help: '販売個数のうち、一番多く買った1人が占める割合。大きいほど1人の大量買いに支えられています',
  },
  {
    key: 'days', label: '売れた日', get: (r) => r.m.activeDays,
    help: '30日のうち約定があった日数。少ないと、数日に固まった一時的な流行の可能性があります',
  },
  {
    key: 'drift', label: '直近/30日', get: (r) => r.m.drift ?? 1,
    help: '直近7日の中央値 ÷ 30日の中央値。1より小さいほど最近下がっています。直近の約定が3件未満なら見ません',
  },
]

const REASON_LABEL: Record<RejectReason, string> = {
  profit: '利益が足りない',
  units: '30日の個数が少ない',
  buyers: '買い手が少ない',
  topShare: '1人の割合が大きい',
  days: '売れた日が少ない',
  spread: '価格がばらつく',
  drift: '直近で下落',
}

interface Props {
  items: ItemsMap | null
  onNavigateToCraft?: (id: number, name: string) => void
}

export function SteadyPickPanel({ items, onNavigateToCraft }: Props) {
  const [phase, setPhase] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [rules, setRules] = useState<Rules>(RULES)
  const [eyeLv, setEyeLv] = useState(DEFAULT_EYE_LV)
  const [sortKey, setSortKey] = useState<SortKey>('month')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [showAll, setShowAll] = useState(false)

  const home = getHomeWorld()
  const running = phase !== null
  const nameOf = (id: number) => items?.[id]?.ja || items?.[id]?.en || `ID:${id}`

  async function handleShared() {
    const world = getHomeWorld()
    if (!world) {
      setError('設定タブでホームワールドを選んでください（売れ行きはホームワールドの約定で見ます）')
      return
    }
    setError(null)
    setResult(null)
    setShowAll(false)
    try {
      setPhase('共有データを取得中…')
      const snap = await fetchSteadySnapshot(world)
      setResult({
        candidates: snap.rows.map((r) => ({ ...r, name: nameOf(r.id) })),
        recipesTotal: snap.recipes, screened: snap.screened, noCost: snap.noCost, noHistory: snap.noHistory,
        failed: snap.failed, world: snap.world, scope: snap.dc, at: snap.at * 1000, source: 'shared',
      })
    } catch (err) {
      setError(
        err instanceof SnapshotMissing
          ? `${err.message}。「自分で最新を取得」なら、この端末で同じ判定を回せます（数分かかります）`
          : err instanceof Error ? err.message : String(err)
      )
    } finally {
      setPhase(null)
    }
  }

  async function handleSearch() {
    const world = getHomeWorld()
    if (!world) {
      setError('設定タブでホームワールドを選んでください（売れ行きはホームワールドの約定で見ます）')
      return
    }
    setError(null)
    setResult(null)
    setShowAll(false)
    try {
      setPhase('レシピを取得中…')
      // 約13MB。製作おすすめ・クラフト収益タブと取得を共有するので、2回目以降は待たない
      const index = indexRecipesByResult(await fetchRecipes())
      // 職人のレシピだけ（FC工房などの job 0 は対象外）。同じ完成品は先頭の1件（他のタブと同じ）
      const targets = [...index].filter(([, v]) => (v.recipe.job ?? 0) >= 8 && (v.recipe.job ?? 0) <= 15)

      setPhase(`ホームの板を調べています（製作品 ${targets.length.toLocaleString()} 件・数分かかります）…`)
      const failed = new Set<number>()
      const homePrices = await fetchHomeWorldPrices(targets.map(([id]) => id), failed)
      const screened = targets.filter(([id]) => {
        const it = homePrices.get(id)
        return it && (screenQuality(it, 'NQ') || screenQuality(it, 'HQ'))
      })
      if (!screened.length) throw new Error('1段目を通る品がありませんでした（ホームの板の売れ行きが取れていない可能性があります）')

      setPhase(`素材の価格を取得中…（${screened.length} 品）`)
      const matIds = [...new Set(screened.flatMap(([, v]) => v.recipe.ingredients.map((i) => i.id)))]
      const hasPrice = (m?: UniversalisItem) => !!(m && (m.averagePrice || m.minPrice))
      const mats = await refetchUnpriced(matIds, hasPrice, failed)

      const hist = await fetchHomeWorldHistories(
        screened.map(([id]) => id), 30,
        (done, total) => setPhase(`約定履歴30日を取得中… ${done} / ${total}`)
      )

      const now = Math.floor(Date.now() / 1000)
      const candidates: Candidate[] = []
      let noCost = 0
      let noHistory = 0
      for (const [id, { recipe, count }] of screened) {
        const entries = hist.get(id)
        if (!entries) { noHistory++; continue }
        if (recipe.ingredients.some((i) => !hasPrice(mats.get(i.id)))) { noCost++; continue }
        for (const quality of ['NQ', 'HQ'] as Quality[]) {
          const m = analyze(entries.filter((e) => e.hq === (quality === 'HQ')), { now })
          if (!m || m.median < SCREEN.minPrice) continue
          candidates.push({
            id, name: nameOf(id), quality, job: recipe.job ?? 0, lvl: recipe.lvl ?? 0,
            ...costsOf(recipe, mats), m, other: count > 1,
          })
        }
      }
      setResult({
        candidates, recipesTotal: targets.length, screened: screened.length, noCost, noHistory,
        failed: failed.size, world, scope: getScope().name, at: Date.now(), source: 'live',
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPhase(null)
    }
  }

  // 匠の早業の上限（入力）で原価が変わるので、取得とは別に毎回出し直す
  const evaluated = useMemo(() => {
    const rows: Row[] = []
    const rejected: Partial<Record<RejectReason, number>> = {}
    for (const c of result?.candidates ?? []) {
      const { cost, profit, why } = evaluateRow(c, rules, eyeLv)
      if (why) { rejected[why] = (rejected[why] ?? 0) + 1; continue }
      rows.push({ ...c, cost, profit, month: profit * c.m.units })
    }
    return { rows, rejected }
  }, [result, rules, eyeLv])

  const sorted = useMemo(() => {
    const col = COLUMNS.find((c) => c.key === sortKey)
    if (!col) return evaluated.rows
    return [...evaluated.rows].sort((a, b) => {
      const av = col.get(a)
      const bv = col.get(b)
      const diff = typeof av === 'string' ? av.localeCompare(bv as string, 'ja') : av - (bv as number)
      return sortDir === 'asc' ? diff : -diff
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
  const setRule = (key: keyof Rules, value: number) => setRules((r) => ({ ...r, [key]: value }))

  return (
    <div className="space-y-4">
      <div className="card space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={handleShared}
            disabled={!items || running}
            className="px-4 py-2 rounded font-medium text-sm bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white transition-colors"
          >
            共有データで見る（{home || 'ホームワールド未設定'}）
          </button>
          <button
            onClick={handleSearch}
            disabled={!items || running}
            className="px-3 py-2 rounded text-sm bg-gray-800 hover:bg-gray-700 border border-gray-700 disabled:opacity-50 text-gray-200 transition-colors"
          >
            自分で最新を取得（数分）
          </button>
          {phase && (
            <span className="flex items-center gap-2 text-xs text-gray-400">
              <Spinner size="sm" />
              {phase}
            </span>
          )}
        </div>
        <p className="text-xs text-gray-500">
          全製作品のうち、ホームワールドで<strong className="text-gray-400">値段が高く（{SCREEN.minPrice.toLocaleString()}G以上）、
          売れすぎない（日次{SCREEN.minVelocity}〜{SCREEN.maxVelocity}個）</strong>品を、
          <strong className="text-gray-400">直近30日の約定</strong>で判定します。
          売れた日数・買い手の広がり・価格の揃い・直近の崩れを見て、<strong className="text-gray-400">数日に固まった流行や、
          1人の大量買いに支えられた売れ行きを外します</strong>。売値は約定の中央値です。
          <br />
          <strong className="text-gray-400">共有データ</strong>は毎日1回、全端末に共通の判定結果を置いたものです（すぐ出ます。素材はホームワールドのDCの実勢）。
          <strong className="text-gray-400">自分で最新を取得</strong>は、この端末で同じ判定を回します（<strong className="text-gray-400">数分かかり</strong>、
          素材は取得範囲（{getScope().name}）の実勢）。取引高ランキングは使いません（値段が高く数が少ない品は、流通額順の上位に載らないため）。
          結果は取り直すまで残ります。
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-gray-400">
          <NumField label="買い手" unit="人以上" value={rules.minBuyers} onChange={(v) => setRule('minBuyers', v)} />
          <NumField
            label="最大の買い手の割合" unit="%以下" value={Math.round(rules.maxTopShare * 100)}
            onChange={(v) => setRule('maxTopShare', v / 100)}
          />
          <NumField label="売れた日" unit="日以上（30日中）" value={rules.minActiveDays} onChange={(v) => setRule('minActiveDays', v)} />
          <NumField label="1個利益" unit="G以上" value={rules.minProfit} onChange={(v) => setRule('minProfit', v)} width="w-20" />
          <NumField label="匠の早業が使える最大のレシピLv" unit="" value={eyeLv} onChange={setEyeLv} />
          <button onClick={() => { setRules(RULES); setEyeLv(DEFAULT_EYE_LV) }} className="text-blue-400 hover:text-blue-300">
            初期値に戻す
          </button>
        </div>
        {!home && (
          <p className="text-xs text-amber-600/90">設定タブでホームワールドを選んでください。売れ行きはホームワールドの約定で見ます。</p>
        )}
      </div>

      {error && <div className="card border-red-800 bg-red-900/20 text-red-400 text-sm">{error}</div>}

      {result && (
        <div className="card space-y-2">
          <p className="stat-label">
            {sorted.length} 行
            <span className="text-gray-600 normal-case">
              {'　'}製作品 {result.recipesTotal.toLocaleString()} 件 → 1段目を通過 {result.screened} 件
              ／ 売値: {result.world}（ホームワールド）・素材: {result.scope}
              ／ {result.source === 'shared' ? '共有データ' : 'この端末で取得'} {formatAge(result.at)}
            </span>
          </p>
          {result.source === 'shared' && Date.now() - result.at > SNAPSHOT_STALE_SEC * 1000 && (
            <p className="text-xs text-amber-600/90">
              共有データが古くなっています（毎日更新のはずが止まっている可能性があります）。「自分で最新を取得」で、この端末から取り直せます。
            </p>
          )}
          <p className="text-xs text-gray-600">
            除外（品）: 素材の価格が取れない {result.noCost} ／ 約定履歴が取れない {result.noHistory}
            {'　'}除外（品質別の行）:{' '}
            {(Object.keys(REASON_LABEL) as RejectReason[]).map((k) => `${REASON_LABEL[k]} ${evaluated.rejected[k] ?? 0}`).join(' ／ ')}
          </p>
          {result.failed > 0 && (
            <p className="text-xs text-amber-600/90">
              {result.failed} 品の価格が取り直しても取得できませんでした。その分は件数に混ざっています。
              {result.source === 'live' ? 'もう一度探すと取れることがあります。' : '翌日の更新か、「自分で最新を取得」で取れることがあります。'}
            </p>
          )}

          {sorted.length === 0 ? (
            <p className="text-gray-500 text-sm text-center py-6">条件を満たす品がありませんでした。上の条件をゆるめてみてください。</p>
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
                        className="hover:bg-gray-800/50 cursor-pointer"
                        onClick={() => onNavigateToCraft?.(r.id, r.name)}
                      >
                        <td className="py-1.5 pr-3 text-gray-200">
                          {r.name}
                          <span className={`ml-1.5 ${r.quality === 'HQ' ? 'badge-hq' : 'badge-nq'}`}>{r.quality}</span>
                          <span className="ml-1.5 text-xs text-gray-500">{JOBS[r.job] ?? r.job} Lv{r.lvl}</span>
                          {r.other && (
                            <span
                              className="ml-1.5 text-xs text-amber-600/80"
                              title="この完成品には別のレシピ（別の職・別の素材）があります。ここで使ったのは先頭の1件で、クラフト収益タブと同じです"
                            >
                              別レシピあり
                            </span>
                          )}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-cyan-300 font-medium">{formatGil(r.month, false)}</td>
                        <td className="py-1.5 pr-3 text-right text-emerald-300">{formatGil(r.profit, false)}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{formatGil(r.m.median, false)}</td>
                        <td className="py-1.5 pr-3 text-right text-red-300/80">{formatGil(r.cost, false)}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-400">{r.m.units}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-300">{r.m.buyers}</td>
                        <td className="py-1.5 pr-3 text-right text-gray-400">{Math.round(r.m.topShare * 100)}%</td>
                        <td className="py-1.5 pr-3 text-right text-gray-400">{r.m.activeDays}</td>
                        <td className={`py-1.5 text-right text-xs ${r.m.drift !== null && r.m.drift < 0.95 ? 'text-amber-500' : 'text-gray-500'}`}>
                          {r.m.drift === null ? '—' : r.m.drift.toFixed(2)}
                        </td>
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

function NumField(props: {
  label: string
  unit: string
  value: number
  onChange: (v: number) => void
  width?: string
}) {
  return (
    <label className="flex items-center gap-1.5">
      {props.label}
      <input
        type="number"
        min={0}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
        className={`${props.width ?? 'w-16'} bg-gray-900 border border-gray-700 rounded px-1.5 py-0.5 text-right text-gray-200`}
      />
      {props.unit}
    </label>
  )
}
