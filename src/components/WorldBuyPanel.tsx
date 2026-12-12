import { useState, useEffect, useMemo } from 'react'
import type { HistoryEntry, UniversalisListing } from '../types'
import { worldPriceRows, MIN_TRADES } from '../utils/worldPrices'
import { fetchDcHistory, getScope, getHomeDc, cachedWorldName } from '../services/universalis'
import { getHomeWorld } from '../services/marketshare'
import { formatGil } from '../utils/calculations'
import { formatAge, freshnessClass } from '../utils/freshness'
import { Spinner } from './Spinner'

// 「このアイテムはどのワールドで買うと安いか」。
//
// **買いは同じ DC の中でしかできない。** だから範囲はホームワールドの DC（`getHomeDc()`）で
// 決まり、価格の取得範囲とは無関係——取得範囲は別の DC を覗いていることがあり、
// それに従うと**行けないワールドを勧めることになる。**
// 判定は現在の出品ではなく**約定履歴のワールド別中央値**——出品は送信が古く、飛んだ時点で
// 残っている保証がない（DESIGN.md「ワールド間セドリ」）。履歴なら「そのワールドでは普段
// この値段で成立している」という、鮮度に依存しない量になる。
// 表示は `worldPrices.ts`（縮みの根拠もそこ）。

interface Props {
  itemId: number
  /** 取得範囲が DC のときだけワールド名が入っている。入っていなければ DC 分を取り直す */
  history: HistoryEntry[]
  listings: UniversalisListing[]
  worldUploads?: { worldId: number; timestamp: number }[]
  /** 上のチャートで見ている品質に合わせる。HQ と NQ は別の市場なので混ぜない */
  hq: boolean
}

export function WorldBuyPanel({ itemId, history, listings, worldUploads, hq }: Props) {
  const scope = getScope()
  // 買い付け範囲はホーム DC。取得範囲がちょうどその DC なら、履歴も出品も手元にある
  const homeDc = getHomeDc()
  const scopeIsDc = scope.name === homeDc
  const homeWorld = getHomeWorld()

  const [dcHistory, setDcHistory] = useState<HistoryEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 取得範囲がワールド単体のときだけ、DC 全体の履歴を1本追加で取る。
  // DC 範囲で見ているときは手元の履歴がそのまま使えるので追加リクエストはゼロ
  useEffect(() => {
    setDcHistory(null)
    setError(null)
    if (scopeIsDc) return
    let alive = true
    setLoading(true)
    fetchDcHistory(itemId)
      .then((entries) => { if (alive) setDcHistory(entries) })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : 'DC 全体の履歴の取得に失敗しました')
      })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [itemId, scopeIsDc])

  const entries = scopeIsDc ? history : dcHistory ?? []
  // 出品と鮮度は DC 範囲で取ったときしか手元に無い。無ければ列を空にする（取り直さない）
  const uploads = useMemo(() => {
    const map: Record<string, number> = {}
    if (!scopeIsDc) return map
    for (const u of worldUploads ?? []) {
      const name = cachedWorldName(u.worldId)
      if (name) map[name] = u.timestamp
    }
    return map
  }, [worldUploads, scopeIsDc])

  const { dcPrice, rows, worldCount } = useMemo(
    () => worldPriceRows(entries, { hq, listings: scopeIsDc ? listings : [], uploads }),
    [entries, hq, listings, uploads, scopeIsDc]
  )

  const quality = hq ? <span className="badge-hq">HQ</span> : <span className="badge-nq">NQ</span>
  const best = rows.find((r) => !r.thin && r.expectedRatio < 1)

  return (
    <div className="card">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">
          安く買えるワールド
        </h3>
        <div className="flex items-center gap-2">
          {quality}
          <span className="text-xs text-gray-500">{homeDc} · 過去30日の約定</span>
        </div>
      </div>

      {loading && (
        <div className="flex items-center gap-3 py-6 text-gray-400 text-sm">
          <Spinner size="sm" />
          <span>{homeDc} 全体の取引履歴を取得中...</span>
        </div>
      )}

      {error && <p className="text-sm text-red-400">エラー: {error}</p>}

      {!loading && !error && worldCount < 2 && (
        <p className="text-sm text-gray-500">
          {homeDc} 内で約定の記録があるワールドが1つ以下です。比較できません。
        </p>
      )}

      {!loading && !error && worldCount >= 2 && (
        <>
          {best ? (
            <p className="text-sm text-gray-300 mb-3">
              <span className="font-semibold text-white">{best.world}</span> が最安。
              DC の相場より{' '}
              <span className="font-semibold text-green-400">
                {Math.round((1 - best.expectedRatio) * 100)}% 安い
              </span>{' '}
              見込みです（過去30日の中央値 {formatGil(best.price)} / DC 全体 {formatGil(dcPrice)}）。
            </p>
          ) : (
            <p className="text-sm text-gray-400 mb-3">
              DC の相場（{formatGil(dcPrice)}）より目立って安いワールドはありません。
            </p>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-gray-400 text-xs border-b border-gray-700">
                  <th className="text-left pb-2 pr-4">ワールド</th>
                  <th className="text-right pb-2 pr-4">相場</th>
                  <th className="text-right pb-2 pr-4">DC比</th>
                  <th className="text-right pb-2 pr-4">約定</th>
                  <th className="text-right pb-2 pr-4">現在最安</th>
                  <th className="text-right pb-2">出品の鮮度</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.world} className="border-b border-gray-700/50 hover:bg-gray-700/30 transition-colors">
                    <td className={`py-1.5 pr-4 ${r.thin ? 'text-gray-500' : 'text-white'}`}>{r.world}</td>
                    <td className="text-right pr-4 font-mono text-yellow-300">
                      {r.thin ? <span className="text-gray-600">標本不足</span> : r.price.toLocaleString()}
                    </td>
                    <td className="text-right pr-4 font-mono">
                      {r.thin ? (
                        <span className="text-gray-600">—</span>
                      ) : (
                        <span className={r.expectedRatio < 1 ? 'text-green-400' : 'text-gray-400'}>
                          {r.expectedRatio < 1 ? '' : '+'}
                          {Math.round((r.expectedRatio - 1) * 100)}%
                        </span>
                      )}
                    </td>
                    <td className="text-right pr-4 text-gray-400">{r.trades}件</td>
                    <td className="text-right pr-4 font-mono text-gray-300">
                      {r.minListing ? r.minListing.toLocaleString() : <span className="text-gray-600">—</span>}
                    </td>
                    <td className={`text-right ${freshnessClass(r.upload)}`}>{formatAge(r.upload)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* **観測した割引をそのまま出さないための注記。** 実測の根拠は worldPrices.ts */}
          <p className="text-xs text-gray-500 mt-3 leading-relaxed">
            「DC比」は過去30日の約定中央値から出し、<strong className="text-gray-400">実測どおりに縮めた</strong>値です。
            日本4DC・無作為200件（ワールド組 1,330）で測ると、観測した偏りのうち次の期間まで
            残るのは 0.37倍（90%区間 0.30〜0.43）、安い / 高いの向きが当たるのは 6割前後でした。
            観測値をそのまま出すと 2.5倍の楽観になります。
            この比率は<strong className="text-gray-400">約定件数を変えても変わらなかった</strong>ので、
            取引の薄いアイテムにも同じ縮みを当てています。時間帯による価格の偏りも実測でほぼゼロでした
            （偏るのは取引の回数だけ）。
            約定 {MIN_TRADES} 件未満のワールドは中央値が当てにならないので順位に入れていません。
            {!scopeIsDc && `　価格の取得範囲（${scope.name}）とは別に ${homeDc} 全体で見ています。「現在最安」と「鮮度」はそのぶん取っていません。`}
            {!homeWorld && '　ホームワールドが未設定なので取得範囲の DC で見ています（設定タブで指定できます）。'}
          </p>
        </>
      )}
    </div>
  )
}
