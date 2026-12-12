import { useState, useCallback } from 'react'
import type { UniversalisItem, HistoryEntry } from '../types'
import { fetchPrice, fetchHistory } from '../services/universalis'
import { calculateDailyVolume } from '../utils/calculations'

interface PriceState {
  item: UniversalisItem | null
  history: HistoryEntry[]
  dailyVolume: number
  loading: boolean
  error: string | null
}

const INITIAL: PriceState = {
  item: null,
  history: [],
  dailyVolume: 0,
  loading: false,
  error: null,
}

export function usePrice() {
  const [state, setState] = useState<PriceState>(INITIAL)

  const load = useCallback(async (itemId: number) => {
    setState((s) => ({ ...s, loading: true, error: null }))
    try {
      const [item, history] = await Promise.all([
        fetchPrice(itemId),
        fetchHistory(itemId),
      ])
      const dailyVolume = calculateDailyVolume(history)
      setState({ item, history, dailyVolume, loading: false, error: null })
    } catch (err) {
      setState((s) => ({
        ...s,
        loading: false,
        error: err instanceof Error ? err.message : '価格データの取得に失敗しました',
      }))
    }
  }, [])

  const reset = useCallback(() => setState(INITIAL), [])

  return { ...state, load, reset }
}

interface MultiplePricesState {
  prices: Map<number, UniversalisItem>
  loading: boolean
  enriching: boolean
  error: string | null
}

import { fetchPrices, fetchPricesDetailed } from '../services/universalis'

const EMPTY: MultiplePricesState = {
  prices: new Map(),
  loading: false,
  enriching: false,
  error: null,
}

export function useMultiplePrices() {
  const [state, setState] = useState<MultiplePricesState>(EMPTY)

  const load = useCallback(async (itemIds: number[]) => {
    setState((s) => ({ ...s, loading: true, error: null }))
    try {
      const prices = await fetchPrices(itemIds)
      setState({ ...EMPTY, prices })
    } catch (err) {
      setState((s) => ({
        ...s,
        loading: false,
        error: err instanceof Error ? err.message : '価格データの取得に失敗しました',
      }))
    }
  }, [])

  // 上位候補だけ CurrentlyShown で取り直して出品数を埋める
  const enrich = useCallback(async (itemIds: number[]) => {
    setState((s) => ({ ...s, enriching: true }))
    try {
      const detailed = await fetchPricesDetailed(itemIds)
      setState((s) => {
        const merged = new Map(s.prices)
        for (const [id, detail] of detailed) {
          const base = s.prices.get(id)
          if (!base) continue // aggregated に無いものを詳細だけで作らない
          // **aggregated 側を正本にし、CurrentlyShown からは出品数だけ貰う。**
          // 逆向き（`...detail` で上書き）にすると価格まで入れ替わり、実測で
          // ミネラルウォーターの平均NQが 95G → 125,100G に化けた（出品の最高値は 158G、
          // 実約定の中央値は 130G）。CurrentlyShown の averagePrice は当てにならない。
          // 販売数の単位も aggregated（個数）と CurrentlyShown（取引回数）で違う。
          merged.set(id, { ...base, listingsCount: detail.listingsCount })
        }
        return { ...s, prices: merged, enriching: false }
      })
    } catch {
      // 詳細は補助情報。取れなくても aggregated の結果はそのまま使える
      setState((s) => ({ ...s, enriching: false }))
    }
  }, [])

  const reset = useCallback(() => setState(EMPTY), [])

  return { ...state, load, enrich, reset }
}
