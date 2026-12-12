import { parseSnapshot, type SteadySnapshot } from '../utils/steadyPick'

// 「安定・高利益」の共有データ（毎日 GitHub Actions がつくる。tools/steady-premium.mjs と
// .github/workflows/steady-data.yml）を読む。**この共有データの置き場を読むのはここだけ**
// （API ではなく静的ファイル。レシピ・アイテム名の JSON を読む hooks/useRecipes.ts・useItems.ts とは別物）。
//
// 置き場は `data` ブランチ（毎回1コミットに作り直す孤立ブランチ。main の履歴を太らせない）。
// raw.githubusercontent.com は CORS を許し、約5分キャッシュされる。jsDelivr にしなかったのは、
// ブランチ指定のキャッシュが最大12時間残り、毎日更新の鮮度を損なうため。

const BASE = 'https://raw.githubusercontent.com/nevrs/ff14marcket/data'

/** そのワールドの共有データがまだ無い（404）。壊れているのとは区別する */
export class SnapshotMissing extends Error {
  constructor(world: string) {
    super(`${world} の共有データはまだありません`)
    this.name = 'SnapshotMissing'
  }
}

export async function fetchSteadySnapshot(world: string): Promise<SteadySnapshot> {
  const res = await fetch(`${BASE}/steady-${encodeURIComponent(world)}.json`)
  if (res.status === 404) throw new SnapshotMissing(world)
  if (!res.ok) throw new Error(`共有データの取得に失敗しました（HTTP ${res.status}）`)
  const snap = parseSnapshot(await res.json())
  // 別のワールドのファイルを読んでいたら、売値の根拠が違う。黙って表示しない
  if (snap.world !== world) throw new Error(`共有データのワールドが違います（${snap.world} / 期待: ${world}）`)
  return snap
}
