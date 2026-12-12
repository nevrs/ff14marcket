import { useState, useRef, useMemo } from 'react'
import type { ScanResult } from '../types'
import { formatGil, OUTLIER_LOW, OUTLIER_HIGH } from '../utils/calculations'
import { DETAIL_LISTINGS_CAP } from '../services/universalis'
import { formatAge, freshnessClass } from '../utils/freshness'
import { PricePopup } from './PricePopup'

interface Props {
  results: ScanResult[]
  onNavigateToCraft?: (id: number, name: string) => void
  mode?: 'buy' | 'sell' | 'volume' | 'recommend'
}

// Infinity = 捌ける見込みなし。最短の見積もりなので実際はこれより長くかかる
const daysOrDash = (v: number | undefined) =>
  v === undefined || !Number.isFinite(v) ? '—' : v < 1 ? '1日未満' : `${Math.ceil(v)}日`

function formatRelativeTime(unixSec: number): string {
  if (!unixSec) return '—'
  const diffSec = Date.now() / 1000 - unixSec
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}時間前`
  return `${Math.floor(diffSec / 86400)}日前`
}

// 単位はヘッダに (G) として1回だけ出す。セルごとに繰り返すと価格列5本ぶん横幅を食う
const gilOrDash = (v: number) => (v > 0 ? formatGil(v, false) : '—')

// 直近の約定が平均からどれだけ離れているか。行が品質別なので、分母はその行の平均でよい
// （品質を跨いで比べると無意味な比率になるが、行の中に混ざりようがない）。
// 平均が取れていなければ何も出さない（0 との比は意味を持たない）。
//
// **1件だけの標本なので外れ値がそのまま出る。** 実測でミネラルウォーターの直近約定が
// 1,000,000G（平均119G に対して +843343%）だった。これを百分率として並べると相場の変化に
// 見えてしまうので、チャートと同じ基準を外れたものは比率を出さず「外れ値」と表示する
function saleVsAverage(r: ScanResult): { pct: number; outlier: boolean } | null {
  const avg = r.averagePrice
  if (!(r.lastSalePrice > 0) || !(avg > 0)) return null
  const outlier = r.lastSalePrice < avg * OUTLIER_LOW || r.lastSalePrice > avg * OUTLIER_HIGH
  return { pct: (r.lastSalePrice - avg) / avg, outlier }
}

// -1 は未取得。取得上限に張り付いた値は「それ以上」の意味なので +付きで出す
const listingsOrDash = (v: number) =>
  v < 0 ? '—' : v >= DETAIL_LISTINGS_CAP ? `${DETAIL_LISTINGS_CAP}+` : String(v)

const qtyOf = (r: ScanResult) => r.qty ?? 0

// 行は品質別なので、その品質の平均をそのまま掛ければよい
const stockValueOf = (r: ScanResult) => qtyOf(r) * r.averagePrice

// 並べ替え可能な列の定義。`unknown` が真の行は昇順でも降順でも末尾へ送る。
// そうしないと「昇順」の先頭が 0 や未取得だらけになって、列の意味が読めない。
// スプレッドは負の値が正常なので 0 未満を未知扱いにしないこと。
// 持ち主の一覧。全部並べると長いので表示は2体までにして、残りは件数とツールチップで見せる
const HOLDER_PREVIEW = 2
const holderLabel = (h: NonNullable<ScanResult['holders']>[number]) => `${h.retainer} ${h.qty}`
const holdersFull = (r: ScanResult) => (r.holders ?? []).map(holderLabel).join(' / ')

type SortKey =
  | 'name' | 'qty' | 'holders' | 'stock' | 'days' | 'avg' | 'min'
  | 'spread' | 'velocity' | 'listings' | 'lastSale' | 'freshness'

interface Column {
  key: SortKey
  label: (rows: ScanResult[]) => string
  left?: boolean
  get: (r: ScanResult) => number | string
  unknown: (r: ScanResult) => boolean
  only?: 'recommend' // このモードでしか値が入らない列
  help?: string // 「?」に出す説明。吹き出しは横スクロール枠に切られるので title を使う
}

const zero = (v: number) => !(v > 0)

const COLUMNS: Column[] = [
  // 並べ替えは名前→品質の順。同じアイテムの NQ / HQ が隣り合う
  { key: 'name', label: () => 'アイテム名', left: true, get: (r) => `${r.name} ${r.quality}`,
    unknown: () => false,
    help:
      'HQ と NQ は別の行として並びます。同じアイテムでも価格も売れ行きも別物だからです' +
      '（実測: 両方ある銘柄で売れ行きは中央値31.9倍ちがう）。' +
      '名前の上にカーソルを置くと現在の価格が出ます。行をクリックするとクラフト収益タブに移動します。' },
  { key: 'qty', label: () => '所持数', get: qtyOf, unknown: (r) => zero(qtyOf(r)),
    help: 'この品質の所持数。貼り付けたリストに書かれていた個数です。' },
  {
    key: 'holders',
    label: () => '所持リテイナー',
    left: true,
    // 並べ替えは持ち主の数で。多いものほど散らばっていて、統合の候補になる
    get: (r) => r.holders?.length ?? 0,
    unknown: (r) => !r.holders?.length,
    help:
      'この品質を持っているリテイナー。3体以上は「+n」に省略され、カーソルを置くと全部出ます。' +
      '並べ替えると持ち主の多い順になり、複数に散らばっている＝統合の候補が上に来ます。',
  },
  { key: 'stock', label: () => '在庫総額 (G)', get: stockValueOf, unknown: (r) => zero(stockValueOf(r)),
    help:
      '所持数 × 左の代表価格。' +
      '昇順に並べ替えると「1スロット使っているのに価値がない」整理候補になります（1アイテム名＝1スロット）。' },
  {
    key: 'days',
    label: () => '最短消化日数',
    get: (r) => r.daysToSell ?? Infinity,
    unknown: (r) => !Number.isFinite(r.daysToSell ?? Infinity),
    only: 'recommend',
    help:
      '所持数 ÷ 日次販売個数。市場の売れ行きを全部自分が取れた場合の日数なので、' +
      'これは「最短」です。実際は既存の出品と競合するのでもっとかかります。',
  },
  {
    key: 'avg',
    // 同じ列だが中身がデータ源で違う。CurrentlyShown（スキャン）は取得層で出し直した
    // ボリュームゾーン＝個数で重み付けした中央値、aggregated（リスト検索）は向こうが返す平均。
    // 日次販売数の列と同じ理由で、名前で見分けられるようにする
    label: (rows) => (rows[0]?.velocityUnit === 'trades' ? '中央値 (G)' : '平均 (G)'),
    get: (r) => r.averagePrice,
    unknown: (r) => zero(r.averagePrice),
    help:
      '実際に売買が成立した価格（この行の品質）。今出ている出品の価格ではありません。' +
      'スキャンタブは「中央値」——約定履歴から外れ値を落とし、個数で重み付けした中央値を' +
      'こちらで計算しています（1回999個の約定と1個の約定を同じ重みにしないため）。' +
      'Universalis が返す平均は1件の異常な取引で桁が変わるので使っていません' +
      '（実測: ミネラルウォーターで 15,295G。中央値なら 91G で、出品も 80〜91G に集中していました）。' +
      'リスト検索は「平均」——こちらは約定履歴が返らないので出し直せず、Universalis の平均をそのまま出しています。',
  },
  { key: 'min', label: () => '最安 (G)', get: (r) => r.minPrice, unknown: (r) => zero(r.minPrice),
    help: '今マーケットに出ている最も安い出品の価格（この行の品質）。1個だけの投げ売りでもここに出ます。' },
  // 負のスプレッド（最安 > 平均）は実在する。0 未満を捨てないこと
  { key: 'spread', label: () => 'スプレッド', get: (r) => r.marginHeadroom, unknown: (r) => zero(r.averagePrice),
    help:
      '（左の代表価格 − 最安）÷ 代表価格。「今の最安値が、普段の取引価格からどれだけ下に離れているか」です。' +
      'プラスが大きいほど相場より安く買えている＝買って売る余地がある。' +
      '最安値が平均を上回っているとマイナスになります。' +
      'ただし1個だけの極端な投げ売りでも大きく出るので、出品数と直近売買を併せて見てください。' },
  {
    key: 'velocity',
    // 同じ列だが単位が違う。リスト検索は販売個数、スキャンは取引回数
    label: (rows) => (rows[0]?.velocityUnit === 'trades' ? '日次取引数' : '日次販売数(個)'),
    get: (r) => r.velocity,
    unknown: (r) => zero(r.velocity),
    help:
      'リスト検索では1日あたりに売れた「個数」。スキャンタブでは「取引回数」で、単位が違います' +
      '（1回に999個売れるシャード類では2桁以上ずれます）。列名がどちらかを示しています。',
  },
  { key: 'listings', label: () => '出品数', get: (r) => r.listingsCount, unknown: (r) => r.listingsCount < 0,
    help:
      '現在の出品件数＝競合の数。少ないほど売りやすい。' +
      '**これはアイテム全体の件数で、HQ / NQ に分かれていません**（分けるには取得回数が倍になるため）。' +
      'リスト検索では上位30件にだけ取得が走るので、それ以外は「—」（不明）のままです。' +
      '取得上限に張り付いた場合は「50+」＝それ以上あるという意味です。' +
      'スキャンタブは出品数を取得しないので常に「—」です。' },
  { key: 'lastSale', label: () => '直近売買', get: (r) => r.lastSaleTime, unknown: (r) => zero(r.lastSaleTime),
    help:
      '最後に実際に売買が成立した価格と、その時刻。古いほど、表示されている価格が当てになりません。' +
      '横の百分率は左の代表価格（中央値または平均）との差で、プラスなら平均より高く売れた、マイナスなら安く売れたという意味です。' +
      '「今の相場が平均からどちらへ動いているか」の手がかりになります。' +
      'ただし**1件だけの標本**です。平均から極端に離れた取引（投げ売り、ご祝儀価格）は' +
      '相場の変化ではないので、チャートの外れ値除外と同じ基準（平均の1/20未満または10倍超）を' +
      '外れたものは百分率を出さず「外れ値」と表示します。' +
      '日次販売数が少ない行ほど、1件が全体を代表していないと思ってください。',
  },
  { key: 'freshness', label: () => '情報の鮮度', get: (r) => r.lastUploadTime, unknown: (r) => zero(r.lastUploadTime),
    help:
      'この行の価格の裏付けになったデータが、最後にアップロードされた時刻。' +
      'Universalis はゲームから直接読むのではなく、プラグインを入れた利用者が送ったものを集めています。' +
      'つまり「その人が最後にマーケットを開いた時点の状態」であって、今この瞬間の価格ではありません。' +
      '取得範囲の中で最も新しい時刻なので、実際にはこれより古い情報が混ざっています（＝古さの下限）。' +
      '実測では、売れているアイテムほど新しく（日次100個以上で中央値29時間）、' +
      '販売実績のないものは中央値23日でした。数日以上古い行の「最安」「出品数」は当てになりません。',
  },
]

// 説明は title 属性で出す。表が overflow-x-auto の中にあるので、自前の吹き出しは
// 横スクロール枠に切られてしまう。クリックは並べ替えに吸われないよう止める
function HelpMark({ text }: { text: string }) {
  return (
    <span
      title={text}
      onClick={(e) => e.stopPropagation()}
      className="ml-1 px-1 rounded-full border border-gray-600 text-gray-500 text-[10px] cursor-help align-middle"
    >
      ?
    </span>
  )
}

export function ScanResultTable({ results, onNavigateToCraft, mode }: Props) {
  const [hoveredResult, setHoveredResult] = useState<ScanResult | null>(null)
  const [popupPos, setPopupPos] = useState({ x: 0, y: 0 })
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // null のときは呼び出し側（モード）の並び順のまま
  const [sortKey, setSortKey] = useState<SortKey | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  // 降順 → 昇順 → 解除（モードの並びに戻る）の3状態で回す
  function toggleSort(key: SortKey) {
    if (sortKey !== key) {
      setSortKey(key)
      setSortDir(key === 'name' ? 'asc' : 'desc')
    } else if (sortDir === 'desc') {
      setSortDir('asc')
    } else {
      setSortKey(null)
    }
  }

  const verdictHelp =
    mode === 'recommend'
      ? '売却おすすめの理由。「高単価」は単価5万G以上、「大量」は20個以上、「可」はどちらでもないが売れる見込みがあるもの。所持数0・販売実績なし・消化に30日超はいずれも対象外です。'
      : mode === 'sell'
        ? '「売!」は売り時と判定したもの。日次販売数・出品数・直近売買がすべて条件を満たした行に付きます。'
        : mode === 'volume'
          ? '「量!」は大量にさばける候補。日次販売数が多く、直近に取引があるもの。'
          : '「★」は隠れ良品。出品が少なく、平均より安く買えて、直近に売れているもの。出品数が不明のうちは判定を出しません。'

  // 中身が無い列は出さない。**モードではなくデータの有無で決める。**
  // スキャンや候補リスト（所持数のないリスト）では 所持数・在庫総額・所持リテイナー が
  // すべて「—」で埋まるだけなので、そのぶん横幅を返す。実測でスキャンは13列→9列になる
  const hasHolders = useMemo(() => results.some((r) => r.holders?.length), [results])
  const hasQty = useMemo(() => results.some((r) => (r.qty ?? 0) > 0), [results])
  const columns = useMemo(
    () =>
      COLUMNS.filter((c) => {
        if (c.key === 'holders') return hasHolders
        if (c.key === 'qty' || c.key === 'stock') return hasQty
        return !c.only || c.only === mode
      }),
    [mode, hasHolders, hasQty]
  )

  const sorted = useMemo(() => {
    if (!sortKey) return results
    const col = COLUMNS.find((c) => c.key === sortKey)
    if (!col) return results
    // Array.sort は安定なので、同値の行はモードの並び順を保つ
    return [...results].sort((a, b) => {
      const au = col.unknown(a)
      const bu = col.unknown(b)
      if (au !== bu) return au ? 1 : -1 // 不明は方向によらず末尾
      if (au) return 0
      const av = col.get(a)
      const bv = col.get(b)
      const diff =
        typeof av === 'string' ? av.localeCompare(bv as string, 'ja') : av - (bv as number)
      return sortDir === 'asc' ? diff : -diff
    })
  }, [results, sortKey, sortDir])

  function handleRowEnter(r: ScanResult, e: React.MouseEvent) {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    setHoveredResult(r)
    setPopupPos({ x: e.clientX, y: e.clientY })
  }

  function handleLeave() {
    leaveTimer.current = setTimeout(() => setHoveredResult(null), 150)
  }

  if (results.length === 0) {
    return (
      <p className="text-gray-500 text-sm text-center py-6">
        {mode === 'sell' ? '売り時アイテムが見つかりませんでした'
          : mode === 'volume' ? '大量売りアイテムが見つかりませんでした'
          : mode === 'recommend' ? '売却おすすめが見つかりませんでした（所持数つきのリストが要ります）'
          : '隠れ良品が見つかりませんでした'}
      </p>
    )
  }

  return (
    <>
      {/* 列名を縦スクロールで残すには、**この枠自体が縦にも巻き取る**必要がある。
          `overflow-x-auto` は overflow-y も auto として扱われるのでこの div は既に
          スクロール枠になっており、高さを与えないと中の sticky はページのスクロールに
          追随できない（見出しが枠ごと流れて消える）。高さの上限はそのために置いている */}
      <div className="overflow-auto max-h-[75vh]">
        {/* tabular-nums で桁を揃える。等幅でないと列が最大字形ぶんの幅を取る */}
        <table className="w-full text-sm tabular-nums">
          <thead>
            <tr className="text-left text-gray-400">
              {columns.map((c) => (
                <th
                  key={c.key}
                  onClick={() => toggleSort(c.key)}
                  title="クリックで並べ替え（降順 → 昇順 → 解除）"
                  /* 折り返すと単語の途中で切れて見出しがガタつく。
                     表は横スクロールできるので、折り返さず下端で揃える */
                  /* アイテム名は横スクロールしても残す。どの行の数字を見ているか
                     見失わないので、横スクロール自体が使い物になる。
                     列名は縦スクロールで残す。どちらも背景を敷かないと下の行が透けるので
                     card と同じ色を明示する。左上の角は両方に効くので z を一段上に置く。
                     下の境界線は border ではなく inset の影で引く。表は border-collapse
                     なので、sticky したセルの border は巻き取ると消える */
                  className={`sticky top-0 z-20 bg-gray-800 pt-2 pb-2 pr-3 shadow-[inset_0_-1px_0_#374151] font-medium cursor-pointer select-none hover:text-gray-200 whitespace-nowrap align-bottom ${
                    c.left ? '' : 'text-right'
                  } ${c.key === 'name' ? 'left-0 z-30' : ''}`}
                >
                  {c.label(results)}
                  {c.help && <HelpMark text={c.help} />}
                  <span className={sortKey === c.key ? 'text-blue-400' : 'text-gray-700'}>
                    {sortKey === c.key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ' ⇅'}
                  </span>
                </th>
              ))}
              <th className="sticky top-0 z-20 bg-gray-800 pt-2 pb-2 shadow-[inset_0_-1px_0_#374151] font-medium text-center whitespace-nowrap align-bottom">
                判定
                <HelpMark text={verdictHelp} />
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800">
            {sorted.map((r) => (
              <tr
                // 1アイテムが NQ / HQ の2行になるので、ID だけだと key が衝突して
                // 並べ替えのたびに React が行を取り違え、DOM に重複が残る
                key={`${r.itemId}-${r.quality}`}
                className="hover:bg-gray-800/50 cursor-pointer"
                onClick={() => {
                  setHoveredResult(null)
                  onNavigateToCraft?.(r.itemId, r.name)
                }}
              >
                {/* 価格ポップアップはアイテム名の上でだけ出す。行全体に付けると、
                    どのセルを見ていても被さってきて邪魔になる */}
                <td
                  /* ヘッダと同じく貼り付ける。行の hover 色は透過なので、
                     ここだけ不透過にすると色が食い違う。背景は行側に任せず固定色にする */
                  className="py-2 pr-3 text-white font-medium sticky left-0 z-10 bg-gray-800"
                  onMouseEnter={(e) => handleRowEnter(r, e)}
                  onMouseLeave={handleLeave}
                >
                  <span className="underline decoration-dotted decoration-gray-600 underline-offset-4">
                    {r.name}
                  </span>
                  {r.quality === 'HQ' && (
                    <span className="ml-1.5 badge-hq" title="HQ。NQ とは別の市場として別行にしています">
                      HQ
                    </span>
                  )}
                </td>
                {/* 列の出し分けはヘッダ（`columns`）と**同じ条件で**行うこと。
                    片方だけ落とすと本体が左にずれ、別の見出しの下に値が出る */}
                {hasQty && (
                  <td className="py-2 pr-3 text-right text-gray-300">
                    {qtyOf(r) ? qtyOf(r).toLocaleString() : '—'}
                  </td>
                )}
                {hasHolders && (
                  <td className="py-2 pr-3 text-gray-300 text-xs" title={holdersFull(r)}>
                    {r.holders?.length
                      ? r.holders.slice(0, HOLDER_PREVIEW).map(holderLabel).join(' / ') +
                        (r.holders.length > HOLDER_PREVIEW
                          ? ` +${r.holders.length - HOLDER_PREVIEW}`
                          : '')
                      : '—'}
                  </td>
                )}
                {hasQty && (
                  <td className="py-2 pr-3 text-right text-emerald-300">
                    {gilOrDash(stockValueOf(r))}
                  </td>
                )}
                {mode === 'recommend' && (
                  <td className="py-2 pr-3 text-right text-gray-300">
                    {daysOrDash(r.daysToSell)}
                  </td>
                )}
                <td className="py-2 pr-3 text-right text-gray-300">{gilOrDash(r.averagePrice)}</td>
                <td className="py-2 pr-3 text-right text-gray-300">{gilOrDash(r.minPrice)}</td>
                <td className="py-2 pr-3 text-right text-yellow-300">
                  {(r.marginHeadroom * 100).toFixed(1)}%
                </td>
                <td className="py-2 pr-3 text-right text-gray-300">
                  {r.velocity.toFixed(1)}
                </td>
                <td className="py-2 pr-3 text-right text-gray-300">
                  {listingsOrDash(r.listingsCount)}
                </td>
                <td className="py-2 pr-3 text-right text-xs whitespace-nowrap">
                  {r.lastSalePrice > 0 ? (
                    <div className="text-gray-200">
                      {formatGil(r.lastSalePrice)}
                      {(() => {
                        const d = saleVsAverage(r)
                        if (!d) return null
                        // 外れ値は比率にしない。相場が動いた証拠ではなく、1件の異常な取引なので
                        if (d.outlier) return <span className="ml-1 text-gray-500">外れ値</span>
                        // 上下を色で分けるだけ。売り手には高い方が良く買い手には安い方が良いので、
                        // 良し悪しの色（緑赤）は使わない
                        return (
                          <span className={`ml-1 ${d.pct >= 0 ? 'text-amber-300' : 'text-sky-300'}`}>
                            {d.pct >= 0 ? '+' : ''}{(d.pct * 100).toFixed(0)}%
                          </span>
                        )
                      })()}
                    </div>
                  ) : null}
                  <div className="text-gray-500">{formatRelativeTime(r.lastSaleTime)}</div>
                </td>
                <td className={`py-2 pr-3 text-right text-xs ${freshnessClass(r.lastUploadTime)}`}>
                  {formatAge(r.lastUploadTime)}
                </td>
                <td className="py-2 text-center">
                  {!r.isHiddenGem ? (
                    <span className="text-gray-600">—</span>
                  ) : mode === 'recommend' ? (
                    // どちらの理由で上位に来たかを見せる。順位付けは共通の日次回収ギル
                    r.recommendKind === 'unit' ? (
                      <span className="text-fuchsia-400 font-bold">高単価</span>
                    ) : r.recommendKind === 'bulk' ? (
                      <span className="text-cyan-400 font-bold">大量</span>
                    ) : (
                      <span className="text-gray-400">可</span>
                    )
                  ) : mode === 'sell' ? (
                    <span className="text-green-400 font-bold">売!</span>
                  ) : mode === 'volume' ? (
                    <span className="text-cyan-400 font-bold">量!</span>
                  ) : (
                    <span className="text-yellow-400 font-bold">★</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {hoveredResult && (
        <PricePopup
          itemId={hoveredResult.itemId}
          name={hoveredResult.name}
          x={popupPos.x}
          y={popupPos.y}
          onMouseEnter={() => { if (leaveTimer.current) clearTimeout(leaveTimer.current) }}
          onMouseLeave={handleLeave}
          onNavigateToCraft={onNavigateToCraft}
        />
      )}
    </>
  )
}
