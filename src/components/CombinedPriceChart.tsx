import {
  ComposedChart,
  Bar,
  Line,
  Scatter,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts'
import type { DailyStat, HistoryEntry } from '../types'
import { filterOutlierEntries } from '../utils/calculations'

interface Props {
  dailyStats: DailyStat[]
  entries: HistoryEntry[]
  showDaily: boolean
  showTrades: boolean
  days: number
}

function fmt(ms: number): string {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function formatK(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(0)}k`
  return String(v)
}

export function CombinedPriceChart({ dailyStats, entries, showDaily, showTrades, days }: Props) {
  if (!showDaily && !showTrades) {
    return (
      <div className="flex items-center justify-center h-[220px] text-gray-500 text-sm">
        表示するデータを選択してください
      </div>
    )
  }

  const now = Date.now()
  const cutoffMs = now - days * 86400 * 1000

  const dailyData = dailyStats.map((d) => ({
    ts: new Date(d.date + 'T12:00:00').getTime(),
    low: d.low,
    avg: d.avg,
    high: d.high,
    volume: d.volume,
  }))

  const periodEntries = entries.filter((e) => e.timestamp * 1000 >= cutoffMs)
  const cleanEntries = filterOutlierEntries(periodEntries)

  const nqData = cleanEntries
    .filter((e) => !e.hq)
    .map((e) => ({ ts: e.timestamp * 1000, price: e.pricePerUnit }))

  const hqData = cleanEntries
    .filter((e) => e.hq)
    .map((e) => ({ ts: e.timestamp * 1000, price: e.pricePerUnit }))

  const hasData =
    (showDaily && dailyData.length > 0) ||
    (showTrades && (nqData.length > 0 || hqData.length > 0))

  if (!hasData) {
    return (
      <div className="flex items-center justify-center h-[220px] text-gray-500 text-sm">
        履歴データなし
      </div>
    )
  }

  return (
    <ResponsiveContainer width="100%" height={220}>
      <ComposedChart
        data={dailyData}
        margin={{ top: 4, right: 8, left: 8, bottom: 0 }}
      >
        <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
        <XAxis
          dataKey="ts"
          type="number"
          scale="time"
          domain={[cutoffMs, now]}
          tickFormatter={fmt}
          tick={{ fill: '#9ca3af', fontSize: 11 }}
        />
        <YAxis
          yAxisId="price"
          tickFormatter={formatK}
          tick={{ fill: '#9ca3af', fontSize: 11 }}
          width={52}
        />
        <YAxis
          yAxisId="volume"
          orientation="right"
          tickFormatter={formatK}
          tick={{ fill: '#9ca3af', fontSize: 11 }}
          width={40}
        />
        <Tooltip
          contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 6 }}
          labelStyle={{ color: '#e5e7eb' }}
          labelFormatter={(v) => fmt(Number(v))}
          formatter={(value: number, name: string) => {
            if (name === '取引量') return [value.toLocaleString(), name]
            if (name === 'price') return [value.toLocaleString() + ' G', '成立価格']
            return [value.toLocaleString() + ' G', name]
          }}
        />
        {showDaily && (
          <Bar yAxisId="volume" dataKey="volume" name="取引量" fill="#4b5563" opacity={0.6} />
        )}
        {showDaily && (
          <Line yAxisId="price" type="monotone" dataKey="low" name="安値" stroke="#60a5fa" dot={false} strokeWidth={1.5} />
        )}
        {showDaily && (
          <Line yAxisId="price" type="monotone" dataKey="avg" name="平均" stroke="#a78bfa" dot={false} strokeWidth={2} strokeDasharray="4 2" />
        )}
        {showDaily && (
          <Line yAxisId="price" type="monotone" dataKey="high" name="高値" stroke="#f87171" dot={false} strokeWidth={1.5} />
        )}
        {showTrades && nqData.length > 0 && (
          <Scatter yAxisId="price" name="NQ" data={nqData} dataKey="price" fill="#60a5fa" opacity={0.7} r={3} />
        )}
        {showTrades && hqData.length > 0 && (
          <Scatter yAxisId="price" name="HQ" data={hqData} dataKey="price" fill="#fbbf24" opacity={0.7} r={3} />
        )}
      </ComposedChart>
    </ResponsiveContainer>
  )
}
