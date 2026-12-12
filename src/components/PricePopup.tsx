import { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { usePrice } from '../hooks/usePrice'
import { CombinedPriceChart } from './CombinedPriceChart'
import { formatGil, calculateDailyStatistics } from '../utils/calculations'

interface Props {
  itemId: number
  name: string
  x: number
  y: number
  onMouseEnter: () => void
  onMouseLeave: () => void
  // 渡されたときだけ「クラフト収益を見る」を出す。レシピの有無はここでは判定しない
  // （レシピ一覧の読み込みが要る）。無いアイテムは移動先が「レシピが見つかりません」と出す
  onNavigateToCraft?: (id: number, name: string) => void
}

function StatCard({ label, quality, value }: { label: string; quality: 'NQ' | 'HQ'; value: string }) {
  return (
    <div className="bg-gray-700 rounded p-2 flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        {quality === 'NQ' ? <span className="badge-nq">NQ</span> : <span className="badge-hq">HQ</span>}
        <span className="stat-label text-xs">{label}</span>
      </div>
      <span className="text-yellow-300 font-semibold text-sm">{value}</span>
    </div>
  )
}

export function PricePopup({
  itemId,
  name,
  x,
  y,
  onMouseEnter,
  onMouseLeave,
  onNavigateToCraft,
}: Props) {
  const [chartDays, setChartDays] = useState<7 | 14 | 30>(7)
  const [chartHQ, setChartHQ] = useState(false)
  const [showDaily, setShowDaily] = useState(true)
  const [showTrades, setShowTrades] = useState(false)
  const { item, history, dailyVolume, loading, load } = usePrice()

  useEffect(() => {
    void load(itemId)
  }, [itemId, load])

  const avgNQ = item?.averagePriceNQ ?? 0
  const avgHQ = item?.averagePriceHQ ?? 0
  const minNQ = item?.minPriceNQ ?? item?.minPrice ?? 0
  const minHQ = item?.minPriceHQ ?? 0
  const hasHQ = avgHQ > 0
  // 値の作り方がデータ源で違う。CurrentlyShown はこちらで出し直した中央値（ボリュームゾーン）だが、
  // 共有キャッシュ経由で aggregated の平均が来ることもある。velocityUnit で見分ける
  const priceLabel = item?.velocityUnit === 'trades' ? '中央値' : '平均価格'
  const hasHQHistory = history.some((e) => e.hq)
  const dailyStats = calculateDailyStatistics(history, chartDays, hasHQHistory ? chartHQ : false)

  const val = (n: number) => loading ? '...' : formatGil(n)

  // 幅は画面に収める。固定 370px のままだと iPhone（375px）で右端が切れて
  // HQ の列が読めなくなる（実測）。位置も両端でクランプして画面外に出さない
  const MARGIN = 12
  const NOMINAL_HEIGHT = 460 // チャート込みのおおよその高さ。実際はこれより伸びることがある
  const width = Math.min(370, window.innerWidth - MARGIN * 2)
  const top = Math.max(MARGIN, Math.min(y + 10, window.innerHeight - NOMINAL_HEIGHT - MARGIN))
  const left = Math.max(
    MARGIN,
    Math.min(x > window.innerWidth / 2 ? x - width - 20 : x + 20, window.innerWidth - width - MARGIN)
  )
  // **表示位置から下に残っている分**が上限。100vh 基準にすると、下寄りに出たときに
  // はみ出す（実測 iPhone: top=340 で中身が490px あり、画面外に 30px 出ていた）
  const maxHeight = window.innerHeight - top - MARGIN

  return createPortal(
    <div
      style={{
        position: 'fixed',
        top,
        left,
        zIndex: 9999,
        width,
        maxHeight,
        overflowY: 'auto',
      }}
      className="bg-gray-800 border border-gray-600 rounded-lg shadow-2xl p-4 space-y-3"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-bold text-white truncate flex-1">{name}</h3>
        {onNavigateToCraft && (
          <button
            onClick={() => onNavigateToCraft(itemId, name)}
            className="shrink-0 px-2 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition-colors"
            title="このアイテムを作った場合の予想利益をクラフト収益タブで開きます"
          >
            クラフト収益 →
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <StatCard label="現在最安値" quality="NQ" value={val(minNQ)} />
        <StatCard label="現在最安値" quality="HQ" value={hasHQ ? val(minHQ) : '—'} />
        <StatCard label={priceLabel} quality="NQ" value={val(avgNQ)} />
        <StatCard label={priceLabel} quality="HQ" value={hasHQ ? val(avgHQ) : '—'} />
      </div>

      <div className="flex items-center justify-between text-xs text-gray-400">
        <span>1日あたり取引量</span>
        <span className="text-white font-semibold">
          {dailyVolume > 0 ? `${dailyVolume.toLocaleString()} 個` : loading ? '...' : '—'}
        </span>
      </div>

      <div className="space-y-2">
        <div className="flex gap-1.5 flex-wrap">
          {/* 日次/成立 独立トグル */}
          <button
            onClick={() => setShowDaily((v) => !v)}
            className={`px-2 py-0.5 rounded-md text-xs font-semibold transition-colors ${showDaily ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-400 hover:text-white'}`}
          >日次</button>
          <button
            onClick={() => setShowTrades((v) => !v)}
            className={`px-2 py-0.5 rounded-md text-xs font-semibold transition-colors ${showTrades ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-400 hover:text-white'}`}
          >成立</button>

          {/* NQ/HQ トグル: 日次ONかつHQデータがある場合のみ */}
          {showDaily && hasHQHistory && (
            <div className="flex gap-0.5 bg-gray-700 rounded-lg p-0.5">
              <button
                onClick={() => setChartHQ(false)}
                className={`px-2 py-0.5 rounded-md text-xs font-semibold transition-colors ${!chartHQ ? 'bg-gray-500 text-white' : 'text-gray-400 hover:text-white'}`}
              >NQ</button>
              <button
                onClick={() => setChartHQ(true)}
                className={`px-2 py-0.5 rounded-md text-xs font-semibold transition-colors ${chartHQ ? 'bg-yellow-600 text-white' : 'text-gray-400 hover:text-white'}`}
              >HQ</button>
            </div>
          )}

          {/* 日数 トグル */}
          <div className="flex gap-0.5 bg-gray-700 rounded-lg p-0.5 ml-auto">
            {([7, 14, 30] as const).map((d) => (
              <button
                key={d}
                onClick={() => setChartDays(d)}
                className={`px-2 py-0.5 rounded-md text-xs font-semibold transition-colors ${chartDays === d ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white'}`}
              >{d}日</button>
            ))}
          </div>
        </div>

        {loading ? (
          <div className="h-[220px] flex items-center justify-center text-gray-500 text-xs">読込中...</div>
        ) : (
          <CombinedPriceChart
            dailyStats={dailyStats}
            entries={history}
            showDaily={showDaily}
            showTrades={showTrades}
            days={chartDays}
          />
        )}
      </div>
    </div>,
    document.body
  )
}
