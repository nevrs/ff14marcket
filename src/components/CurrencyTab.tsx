import { useMemo, useState } from 'react'
import type { ItemsMap, UniversalisItem } from '../types'
import { useMultiplePrices } from '../hooks/usePrice'
import { getScope } from '../services/universalis'
import { calculateCraftCost, formatGil, OUTLIER_LOW } from '../utils/calculations'
import { ageHours, formatAge, freshnessClass, oldestUpload, STALE_HOURS } from '../utils/freshness'
import { Spinner } from './Spinner'
import { HelpMark } from './HelpMark'
import trades from '../data/currency-trades.json'
import collectables from '../data/collectable-crafts.json'

// `{ 通貨ID: [{i:アイテムID, c:必要通貨数, n:個数, hq?:1}] }`。
// tools/currency-trades.mjs が Teamcraft の shops.json から作る（9MB → 61KB）
type Trade = { i: number; c: number; n: number; hq?: number }
const TRADES = trades as Record<string, Trade[]>

// その通貨の**稼ぎ方**。`{ 通貨ID: [{i:収集品ID, s:high枚数, g:[[素材ID,個数],...]}] }`。
// tools/collectables.mjs が collectables.json + recipes.json から作る（13MB → 15KB）
type Craft = { i: number; s: number; g: [number, number][] }
const CRAFTS = collectables as unknown as Record<string, Craft[]>

// 出す資格。**どちらも「レートは高いが実際には換金できない」行を弾くためのもの。**
// 日次: レートだけで並べると 7,501万G/通貨1・日次0.6個 のような品が上位を占める（実測）
// 鮮度: 裏付けが1週間より古い価格でレートを名乗らせない
const MIN_VELOCITY = 1
const MAX_AGE_HOURS = STALE_HOURS

interface Row {
  itemId: number
  name: string
  hq: boolean
  currencyAmount: number
  itemAmount: number
  minGil: number // 現在の最安出品 × 個数
  avgGil: number // 平均約定 × 個数
  rate: number // 最安ベース。売るには最安を下回る必要があるので、これが「今の見込み」
  rateAvg: number
  perDay: number // レート × 日次販売数。1日に実現できるギル/通貨1
  velocity: number
  lastUploadTime: number
  // 最安が平均から極端に下に離れている＝投げ売りが1つ刺さっている疑い。
  // レートが実勢より高く見えるので印を出す（チャートと同じ境目を使う）
  dumped: boolean
}

/**
 * その品質の値だけ見る。HQ 指定の交換を NQ の相場で評価しても意味がない。
 *
 * **レートは現在の最安出品で出す。** 平均約定は「普段はこのくらい」であって
 * 「今いくらで捌けるか」ではない。売るには最安を下回る必要があるので、
 * 手取りは最安側に寄る。実測（交換1,630件）で 最安÷平均 は中央値0.57、41%が半分未満。
 * **順位も変わる**（クラフタースクリップ紫貨の1位がビスマスインゴット333 →
 * ダークチェスナット材1,000 に入れ替わった）。
 * 平均も併記するのは、両者の開きがそのまま「叩き売り合戦の激しさ」を表すため
 */
function evaluate(item: UniversalisItem, t: Trade, name: string): Row | null {
  const hq = !!t.hq
  const min = (hq ? item.minPriceHQ : item.minPriceNQ) || 0
  const avg = (hq ? item.averagePriceHQ : item.averagePriceNQ) || 0
  if (!(min > 0) || !(t.c > 0)) return null
  const minGil = min * t.n
  const avgGil = avg * t.n
  const rate = minGil / t.c
  const velocity = (hq ? item.hqSaleVelocity : item.nqSaleVelocity) ?? 0
  return {
    itemId: t.i,
    name,
    hq,
    currencyAmount: t.c,
    itemAmount: t.n,
    minGil,
    avgGil,
    rate,
    rateAvg: avg > 0 ? avgGil / t.c : 0,
    perDay: rate * velocity,
    velocity,
    lastUploadTime: item.lastUploadTime ?? 0,
    dumped: avg > 0 && min < avg * OUTLIER_LOW,
  }
}

// 収集品を納品してその通貨を得るときの原価。**交換品の評価とは向きが逆**で、
// こちらは「1枚いくらで手に入るか」、下の Row は「1枚いくらになるか」。
interface CraftRow {
  itemId: number
  name: string
  scrip: number
  cost: number // 材料費（NQ 素材、1回ぶん）
  perScrip: number // 1枚あたりの原価
  missing: boolean // 素材の価格が1つでも取れていない。0円で最安に化けるので別扱いにする
  lastUploadTime: number // 素材のうち最も古い時刻。見積もりはここまでしか信用できない
}

type SortKey = 'name' | 'need' | 'min' | 'avg' | 'rate' | 'rateAvg' | 'perDay' | 'velocity' | 'fresh'

interface Column {
  key: SortKey
  label: string
  left?: boolean
  get: (r: Row) => number | string
  unknown?: (r: Row) => boolean
  help?: string
}

const COLUMNS: Column[] = [
  { key: 'name', label: '交換品', left: true, get: (r) => `${r.name} ${r.hq ? 'HQ' : 'NQ'}` },
  { key: 'need', label: '必要', get: (r) => r.currencyAmount, help: '1回の交換で要る通貨の数' },
  {
    key: 'min', label: '最安 (G)', get: (r) => r.minGil,
    help: '現在の最安出品 × 個数。売るにはこれを下回る必要があります',
  },
  {
    key: 'avg', label: '平均 (G)', get: (r) => r.avgGil, unknown: (r) => !(r.avgGil > 0),
    help: '平均約定価格 × 個数。「普段はこのくらい」の値で、今の売値ではありません',
  },
  {
    key: 'rate', label: 'レート', get: (r) => r.rate,
    help: '通貨1あたりのギル。最安を基準にした「今の見込み」です',
  },
  {
    key: 'rateAvg', label: 'レート(平均)', get: (r) => r.rateAvg, unknown: (r) => !(r.rateAvg > 0),
    help: '平均約定で売れた場合の通貨1あたりのギル。最安との開きが大きいほど叩き売り合戦が激しい',
  },
  {
    key: 'velocity', label: '日次', get: (r) => r.velocity,
    help: '1日あたりの販売個数（その品質のもの）',
  },
  {
    key: 'perDay', label: '日次換金', get: (r) => r.perDay,
    help:
      'レート × 日次販売数。「通貨1あたり1日でどれだけギルに変えられるか」で、' +
      'レートが高くても売れない品を上に出さないための指標です。既定はこの順です',
  },
  { key: 'fresh', label: '鮮度', get: (r) => r.lastUploadTime, unknown: (r) => !r.lastUploadTime },
]

type CraftSortKey = 'name' | 'scrip' | 'cost' | 'perScrip' | 'fresh'

// 素材の価格が欠けた行は、どの列で並べても末尾へ送る（0円が最安に見えるため）
const CRAFT_COLUMNS: {
  key: CraftSortKey
  label: string
  left?: boolean
  get: (r: CraftRow) => number | string
  help?: string
}[] = [
  { key: 'name', label: '収集品', left: true, get: (r) => r.name },
  {
    key: 'scrip', label: '枚数', get: (r) => r.scrip,
    help: '1回の納品でもらえる枚数。収集価値を最高ランクまで上げた場合の値です',
  },
  {
    key: 'cost', label: '材料費 (G)', get: (r) => r.cost,
    help:
      '素材を全て買った場合の1回ぶんの費用（NQ 素材）。' +
      '単価は最安出品ではなく実勢（平均約定）です——最安は1件ぶんの値で、必要数を買えるとは限らず、' +
      '既に無いことも多いため（実測: 最安12G の素材がゲーム内には存在せず、実際の最安は1,000G でした）',
  },
  {
    key: 'perScrip', label: '1枚あたり (G)', get: (r) => r.perScrip,
    help: '材料費 ÷ 枚数。「スクリップ1枚をギルで買うといくらか」です。既定はこの昇順',
  },
  { key: 'fresh', label: '鮮度', get: (r) => r.lastUploadTime },
]

interface Props {
  items: ItemsMap | null
  onNavigateToCraft?: (id: number, name: string) => void
}

export function CurrencyTab({ items, onNavigateToCraft }: Props) {
  const { prices, loading, error, load } = useMultiplePrices()
  const [currencyId, setCurrencyId] = useState('')
  const [searched, setSearched] = useState('') // 実際に検索した通貨。選択と分けて持つ
  const [sortKey, setSortKey] = useState<SortKey>('perDay')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const [showAll, setShowAll] = useState(false)
  const [craftSort, setCraftSort] = useState<{ key: CraftSortKey; dir: 'asc' | 'desc' }>({
    key: 'perScrip',
    dir: 'asc',
  })
  const [showAllCrafts, setShowAllCrafts] = useState(false)

  const nameOf = (id: number) => items?.[id]?.ja || items?.[id]?.en || `ID:${id}`

  // 通貨を先に選ばせる。**目的が「手持ちの通貨をギルに換えたい」なので、
  // 全通貨を並べる必要がない。** 選んだ通貨のぶんだけ取れば1リクエストで済む
  // （全通貨だと 1,553 アイテム・16リクエスト・約30秒かかる）
  const currencies = useMemo(() => {
    if (!items) return { pinned: [], rest: [] }
    const all = Object.keys(TRADES)
      .map((id) => ({ id, name: nameOf(Number(id)), count: TRADES[id].length }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
    // よく見るものを先頭にまとめる。**名前で拾うこと。**
    // トームストーンはパッチごとに同じアイテムIDのまま名前が変わる（詩学=28 / 数理=48）ので、
    // ID を並べても「現行のもの」にはならない。この形なら新しい貨が増えても勝手に入る
    const isPinned = (name: string) =>
      /^(クラフター|ギャザラー)スクリップ/.test(name) || /トームストーン/.test(name)
    return {
      pinned: all.filter((c) => isPinned(c.name)),
      rest: all.filter((c) => !isPinned(c.name)),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items])

  function handleSearch() {
    if (!currencyId) return
    setSearched(currencyId)
    setShowAll(false)
    setShowAllCrafts(false)
    // **1回の load にまとめること。** load は取得したマップで丸ごと置き換えるので、
    // 交換品と収集品の素材を別々に呼ぶと先に取ったほうが消える
    const ids = new Set(TRADES[currencyId].map((t) => t.i))
    for (const c of CRAFTS[currencyId] ?? []) for (const [id] of c.g) ids.add(id)
    void load([...ids])
  }

  // その通貨の稼ぎ方。素材費 ÷ もらえる枚数で「1枚あたりの原価」を出す
  const craftRows = useMemo((): CraftRow[] => {
    if (!searched || prices.size === 0) return []
    return (CRAFTS[searched] ?? [])
      .map((c) => {
        const ingredients = c.g.map(([id, amount]) => ({ id, amount }))
        const { totalNQCost, breakdown } = calculateCraftCost(ingredients, prices, 1)
        return {
          itemId: c.i,
          name: nameOf(c.i),
          scrip: c.s,
          cost: totalNQCost,
          perScrip: totalNQCost / c.s,
          // 価格の取れない素材は 0 として合算されるため、そのまま並べると欠損行が最安になる
          missing: breakdown.some((b) => !(b.nqUnitPrice > 0)),
          lastUploadTime: oldestUpload(ingredients.map((i) => prices.get(i.id)?.lastUploadTime)).oldest,
        }
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prices, searched, items])

  const sortedCrafts = useMemo(() => {
    const col = CRAFT_COLUMNS.find((c) => c.key === craftSort.key)
    if (!col) return craftRows
    return [...craftRows].sort((a, b) => {
      // 価格の欠けた行は方向によらず末尾。0円のコストを「最安」として先頭に出さない
      if (a.missing !== b.missing) return a.missing ? 1 : -1
      const av = col.get(a)
      const bv = col.get(b)
      const diff =
        typeof av === 'string' ? av.localeCompare(bv as string, 'ja') : av - (bv as number)
      return craftSort.dir === 'asc' ? diff : -diff
    })
  }, [craftRows, craftSort])

  const { rows, hidden } = useMemo(() => {
    if (!searched || prices.size === 0) return { rows: [] as Row[], hidden: 0 }
    const all: Row[] = []
    for (const t of TRADES[searched]) {
      const item = prices.get(t.i)
      if (!item) continue
      const row = evaluate(item, t, nameOf(t.i))
      if (row) all.push(row)
    }
    const ok = all.filter(
      (r) => r.velocity >= MIN_VELOCITY && ageHours(r.lastUploadTime) <= MAX_AGE_HOURS
    )
    return { rows: ok, hidden: all.length - ok.length }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prices, searched, items])

  const sorted = useMemo(() => {
    const col = COLUMNS.find((c) => c.key === sortKey)
    if (!col) return rows
    return [...rows].sort((a, b) => {
      // 不明値は昇順でも降順でも末尾へ。そうしないと昇順の先頭が空欄だらけになる
      const au = col.unknown?.(a) ?? false
      const bu = col.unknown?.(b) ?? false
      if (au !== bu) return au ? 1 : -1
      const av = col.get(a)
      const bv = col.get(b)
      const diff =
        typeof av === 'string' ? av.localeCompare(bv as string, 'ja') : av - (bv as number)
      return sortDir === 'asc' ? diff : -diff
    })
  }, [rows, sortKey, sortDir])

  function toggleSort(key: SortKey) {
    if (key === sortKey) setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
    else {
      setSortKey(key)
      setSortDir(key === 'name' ? 'asc' : 'desc')
    }
  }

  const shown = showAll ? sorted : sorted.slice(0, 20)

  return (
    <div className="space-y-4">
      <div className="card space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <select
            value={currencyId}
            onChange={(e) => setCurrencyId(e.target.value)}
            disabled={!items || loading}
            className="bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm text-gray-200 focus:outline-none focus:border-blue-500 max-w-full"
          >
            <option value="">通貨を選ぶ…</option>
            {[
              { label: 'よく使う', list: currencies.pinned },
              { label: 'その他', list: currencies.rest },
            ].map(({ label, list }) =>
              list.length ? (
                <optgroup key={label} label={label}>
                  {list.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}（{c.count}件）
                    </option>
                  ))}
                </optgroup>
              ) : null
            )}
          </select>
          <button
            onClick={handleSearch}
            disabled={!currencyId || loading}
            className="px-4 py-2 rounded font-medium text-sm bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white transition-colors"
          >
            検索 ({getScope().name})
          </button>
          {loading && <Spinner size="sm" />}
        </div>
        <p className="text-xs text-gray-500">
          その通貨で買えて売却できる交換を、<strong className="text-gray-400">現在の最安出品</strong>で
          評価します。売るには最安を下回る必要があるので、平均約定より実勢に近いためです
          （実測: 最安は平均の中央値0.57倍、41%が半分未満）。
          日次{MIN_VELOCITY}個以上売れていて、価格の裏付けが{MAX_AGE_HOURS / 24}日以内のものだけを出します。
          <br />
          既定は<strong className="text-gray-400">日次換金（レート × 日次販売数）</strong>順です。
          レートだけで並べると売れない高額品が上に来るため。列見出しをクリックすれば並べ替えられます。
          通貨どうしは比べません（入手の手間が違うので横断して並べても意味がないため）。
          {CRAFTS[currencyId] && (
            <>
              <br />
              この通貨は収集品の納品でも手に入るので、
              <strong className="text-gray-400">1枚あたりの原価</strong>も併せて出します（上の表）。
            </>
          )}
        </p>
      </div>

      {error && <div className="card border-red-800 bg-red-900/20 text-red-400 text-sm">{error}</div>}

      {searched && !loading && rows.length === 0 && !error && (
        <p className="text-gray-500 text-sm text-center py-6">
          条件を満たす交換がありませんでした
          {hidden > 0 && `（売れ行きか鮮度で ${hidden} 件を除外）`}
        </p>
      )}

      {/* 稼ぎ方（原価）→ 使い道（レート）の順に並べる */}
      {sortedCrafts.length > 0 && (
        <div className="card">
          <p className="stat-label mb-1">
            {nameOf(Number(searched))} の作り方 — {sortedCrafts.length} 件
          </p>
          <p className="text-xs text-gray-500 mb-3">
            収集品を納品して得る場合の原価です。素材を全て買った場合の費用 ÷ もらえる枚数で、
            <strong className="text-gray-400">下の表のレートを下回っていれば交換で得をする</strong>ことになります。
            枚数は収集価値を最高ランクまで上げた場合の値です。
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm tabular-nums">
              <thead>
                <tr className="text-left text-gray-400 border-b border-gray-700 text-xs">
                  {CRAFT_COLUMNS.map((c) => (
                    <th
                      key={c.key}
                      onClick={() =>
                        setCraftSort((s) =>
                          s.key === c.key
                            ? { key: c.key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
                            : { key: c.key, dir: c.key === 'name' ? 'asc' : 'desc' }
                        )
                      }
                      className={`pb-1 pr-3 font-medium cursor-pointer select-none hover:text-gray-200 whitespace-nowrap ${
                        c.left ? '' : 'text-right'
                      }`}
                    >
                      {c.label}
                      {c.help && <HelpMark text={c.help} />}
                      <span className={craftSort.key === c.key ? 'text-blue-400' : 'text-gray-700'}>
                        {craftSort.key === c.key ? (craftSort.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅'}
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {(showAllCrafts ? sortedCrafts : sortedCrafts.slice(0, 20)).map((r) => (
                  <tr
                    key={r.itemId}
                    className="hover:bg-gray-800/50 cursor-pointer"
                    onClick={() => onNavigateToCraft?.(r.itemId, r.name)}
                  >
                    <td className="py-1.5 pr-3 text-gray-200">{r.name}</td>
                    <td className="py-1.5 pr-3 text-right text-gray-400">{r.scrip.toLocaleString()}</td>
                    <td className="py-1.5 pr-3 text-right text-gray-300">
                      {r.missing ? '—' : formatGil(r.cost, false)}
                    </td>
                    <td className="py-1.5 pr-3 text-right text-emerald-300 font-medium">
                      {r.missing ? (
                        <span
                          className="text-gray-600"
                          title="素材の価格が取得できていないため原価を出せません（0円として合算すると最安に見えてしまうので伏せています）"
                        >
                          —
                        </span>
                      ) : (
                        formatGil(r.perScrip, false)
                      )}
                    </td>
                    <td className={`py-1.5 text-right text-xs ${freshnessClass(r.lastUploadTime)}`}>
                      {formatAge(r.lastUploadTime)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {sortedCrafts.length > 20 && !showAllCrafts && (
            <button
              onClick={() => setShowAllCrafts(true)}
              className="mt-2 text-xs text-blue-400 hover:text-blue-300"
            >
              残り {sortedCrafts.length - 20} 件も表示
            </button>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <div className="card">
          <p className="stat-label mb-3">
            {nameOf(Number(searched))} — {rows.length} 件
            {hidden > 0 && (
              <span className="text-gray-600 normal-case">　売れ行き・鮮度で {hidden} 件を除外</span>
            )}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm tabular-nums">
              <thead>
                <tr className="text-left text-gray-400 border-b border-gray-700 text-xs">
                  {COLUMNS.map((c) => (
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
                    key={`${r.itemId}-${r.hq ? 'HQ' : 'NQ'}-${r.currencyAmount}`}
                    className="hover:bg-gray-800/50 cursor-pointer"
                    onClick={() => onNavigateToCraft?.(r.itemId, r.name)}
                  >
                    <td className="py-1.5 pr-3 text-gray-200">
                      {r.name}
                      {r.itemAmount > 1 && <span className="text-gray-500"> ×{r.itemAmount}</span>}
                      {r.hq && <span className="ml-1.5 badge-hq">HQ</span>}
                    </td>
                    <td className="py-1.5 pr-3 text-right text-gray-400">
                      {r.currencyAmount.toLocaleString()}
                    </td>
                    <td className="py-1.5 pr-3 text-right text-gray-300">
                      {formatGil(r.minGil, false)}
                      {r.dumped && (
                        <span
                          className="ml-1 text-amber-500"
                          title="最安が平均の1/20を下回っています。投げ売りが1つ刺さっているだけの可能性が高く、レートを実勢より低く見せます"
                        >
                          !
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 pr-3 text-right text-gray-500">
                      {r.avgGil > 0 ? formatGil(r.avgGil, false) : '—'}
                    </td>
                    <td className="py-1.5 pr-3 text-right text-emerald-300 font-medium">
                      {formatGil(r.rate, false)}
                    </td>
                    <td className="py-1.5 pr-3 text-right text-gray-500">
                      {r.rateAvg > 0 ? formatGil(r.rateAvg, false) : '—'}
                    </td>
                    <td className="py-1.5 pr-3 text-right text-gray-400">{r.velocity.toFixed(1)}</td>
                    <td className="py-1.5 pr-3 text-right text-cyan-300">
                      {formatGil(r.perDay, false)}
                    </td>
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
              残り {sorted.length - shown.length} 件も表示
            </button>
          )}
        </div>
      )}
    </div>
  )
}
