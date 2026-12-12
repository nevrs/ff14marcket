import { useEffect, useState } from 'react'
import { fetchWorldTree, getScope, setScope } from '../services/universalis'
import type { WorldTree } from '../services/universalis'

// 取得範囲の切り替え。DC 全体か、その中の1ワールドかを選ぶ。
//
// 切り替えたらページを丸ごと読み直す。価格・スキャン結果・チャートが各タブの
// state に散っていて、範囲だけ変えると古い範囲の数字が残ったまま表示され続ける。
// 全部に無効化を配線するより、リロード1行のほうが確実で短い。
export function WorldSelect() {
  const [tree, setTree] = useState<WorldTree | null>(null)
  const [error, setError] = useState(false)
  const scope = getScope()

  useEffect(() => {
    fetchWorldTree().then(setTree, () => setError(true))
  }, [])

  if (error) return <span className="text-xs text-gray-500">{scope.name}</span>
  if (!tree) return <span className="text-xs text-gray-500">{scope.name}…</span>

  // リージョンごとに DC をまとめる。日本が先頭に来るように並べ替える
  const regions = [...new Set(tree.dcs.map((d) => d.region))].sort((a, b) =>
    a === 'Japan' ? -1 : b === 'Japan' ? 1 : a.localeCompare(b)
  )

  return (
    <select
      value={`${scope.name}|${scope.dc}`}
      onChange={(e) => {
        const [name, dc] = e.target.value.split('|')
        if (name === scope.name && dc === scope.dc) return
        setScope({ name, dc })
        location.reload()
      }}
      className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200 focus:outline-none focus:border-blue-500"
      title="価格の取得範囲"
    >
      {regions.map((region) =>
        tree.dcs
          .filter((d) => d.region === region)
          .map((d) => (
            <optgroup key={d.name} label={`${region} / ${d.name}`}>
              <option value={`${d.name}|${d.name}`}>{d.name}（DC全体）</option>
              {d.worlds
                .map((id) => tree.worldNames.get(id))
                .filter((n): n is string => Boolean(n))
                .sort((a, b) => a.localeCompare(b))
                .map((n) => (
                  <option key={n} value={`${n}|${d.name}`}>
                    {n}
                  </option>
                ))}
            </optgroup>
          ))
      )}
    </select>
  )
}
