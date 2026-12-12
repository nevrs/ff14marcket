// 利用者が自分でゲーム内を見て入力した価格の記録。
//
// ── なぜ別に持つのか ────────────────────────────────────────────────────
// Universalis の値は**すべて推定**（プラグイン利用者が最後に板を開いた時点のスナップショット）で、
// ゲーム内の実物だけが正解データになる。実測で最安12Gの素材がゲーム内には存在せず
// 実際は1,000Gだった、という例がある（`price-calibration.md`）。
//
// **ただし混ぜない。上書きしない。** 出所の違う数字を1つの列に混ぜると、
// 表示中の値がどちらのものか分からなくなる——今日 Universalis の値で苦しんだのは
// まさにそれで、「どのワールドの、いつの値か」が分からなかったせいだった。
// 取得値は取得値として残し、入力値は入力値として並べる。
//
// ── 時刻と出所を必ず持つ ────────────────────────────────────────────────
// Universalis の値に `lastUploadTime` があるのと同じように、入力にも観測時刻を刻む。
// **入力した瞬間に自動で付ける**（利用者に打たせない）。
// 価格は腐るので、古い入力は古いと分かる必要がある。
// どのワールドの板で見たかも持つ——ワールド間で2倍の価格差が実在する（実測）。

export interface PriceObservation {
  price: number
  observedAt: number // ミリ秒。**入力時に自動で刻む**
  world: string // どの板で見た値か
}

const KEY = 'ff14_observations_v1'

/** 保存形の検証。**1件でも壊れていたらその1件だけ捨てる**（全部捨てると入力が消えて驚く） */
export function parse(raw: string | null): Map<number, PriceObservation> {
  const out = new Map<number, PriceObservation>()
  if (!raw) return out
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>
    for (const [id, v] of Object.entries(obj ?? {})) {
      const o = v as Partial<PriceObservation>
      if (!Number.isFinite(Number(id))) continue
      if (!(typeof o?.price === 'number' && o.price > 0)) continue
      if (!(typeof o?.observedAt === 'number' && o.observedAt > 0)) continue
      out.set(Number(id), {
        price: o.price,
        observedAt: o.observedAt,
        world: typeof o.world === 'string' ? o.world : '',
      })
    }
  } catch {
    // 壊れていれば空から始める
  }
  return out
}

export function serialize(map: Map<number, PriceObservation>): string {
  return JSON.stringify(Object.fromEntries(map))
}

export function loadObservations(): Map<number, PriceObservation> {
  try {
    return parse(localStorage.getItem(KEY))
  } catch {
    return new Map()
  }
}

function persist(map: Map<number, PriceObservation>): void {
  try {
    localStorage.setItem(KEY, serialize(map))
  } catch {
    // quota exceeded
  }
}

/** 1件記録する。**時刻はここで打つ**——呼び出し側に渡させると付け忘れる */
export function saveObservation(itemId: number, price: number, world: string): Map<number, PriceObservation> {
  const map = loadObservations()
  map.set(itemId, { price, observedAt: Date.now(), world })
  persist(map)
  return map
}

export function removeObservation(itemId: number): Map<number, PriceObservation> {
  const map = loadObservations()
  map.delete(itemId)
  persist(map)
  return map
}

export function clearObservations(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // ignore
  }
}
