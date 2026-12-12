import { useState, useCallback, useRef } from 'react'
import type { Recipe } from '../types'
import { getSessionRecipes, setSessionRecipes } from '../services/cache'

const RECIPES_URL =
  'https://cdn.jsdelivr.net/gh/ffxiv-teamcraft/ffxiv-teamcraft@staging/libs/data/src/lib/json/recipes.json'

// **取得は1か所にまとめる。** クラフト収益と製作おすすめの両方がレシピを使う。
// 約13MB あり sessionStorage（約5MB）に収まらないので、`getSessionRecipes` のキャッシュは
// 効いていない可能性が高い。タブごとに取りに行くと同じものを二重に落とすため、
// 読み込み済みの値と進行中の取得をモジュールで共有する。
let loaded: Recipe[] | null = null
let inflight: Promise<Recipe[]> | null = null

/** すでに手元にあれば返す（同期）。無ければ null */
export function cachedRecipes(): Recipe[] | null {
  if (loaded) return loaded
  const cached = getSessionRecipes()
  if (cached) loaded = cached
  return loaded
}

export function fetchRecipes(): Promise<Recipe[]> {
  const ready = cachedRecipes()
  if (ready) return Promise.resolve(ready)
  inflight ??= (async () => {
    const res = await fetch(RECIPES_URL)
    if (!res.ok) throw new Error(`recipes.json fetch failed: ${res.status}`)
    const data = (await res.json()) as Recipe[]
    setSessionRecipes(data)
    loaded = data
    return data
  })().finally(() => {
    inflight = null
  })
  return inflight
}

interface UseRecipesResult {
  recipes: Recipe[] | null
  loading: boolean
  error: string | null
  load: () => Promise<void>
}

export function useRecipes(): UseRecipesResult {
  const [recipes, setRecipes] = useState<Recipe[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // ref で「すでにfetch中か」を管理し、useCallback の deps から recipes を除く
  const fetchingRef = useRef(false)

  const load = useCallback(async () => {
    // 手元にあれば読み込み中の表示を出さずに済ませる
    const ready = cachedRecipes()
    if (ready) {
      setRecipes(ready)
      return
    }

    // 二重fetchを防ぐ
    if (fetchingRef.current) return
    fetchingRef.current = true

    setLoading(true)
    setError(null)
    try {
      setRecipes(await fetchRecipes())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'レシピデータの取得に失敗しました')
    } finally {
      setLoading(false)
      fetchingRef.current = false
    }
  }, [])  // deps を空にして安定した関数参照を保持

  return { recipes, loading, error, load }
}

/** 完成品IDでレシピを検索。**同じ完成品に複数のレシピがあるときは先頭の1件**（クラフト収益タブと同じ） */
export function findRecipeByResultId(
  recipes: Recipe[],
  resultId: number
): Recipe | undefined {
  return recipes.find((r) => r.result === resultId)
}

/** クラフト可能なアイテムのIDセット */
export function buildCraftableSet(recipes: Recipe[]): Set<number> {
  return new Set(recipes.map((r) => r.result))
}

/**
 * 完成品ID → 先頭のレシピと、レシピの総数。`findRecipeByResultId` を件数ぶん繰り返す代わりに
 * 一度で引く（先頭を採る規則は同じ）。総数が2以上なら、クラフト収益タブが見ているのとは
 * 別のレシピ（別の職・別の素材）が存在する
 */
export function indexRecipesByResult(
  recipes: Recipe[]
): Map<number, { recipe: Recipe; count: number }> {
  const m = new Map<number, { recipe: Recipe; count: number }>()
  for (const r of recipes) {
    const hit = m.get(r.result)
    if (hit) hit.count++
    else m.set(r.result, { recipe: r, count: 1 })
  }
  return m
}
