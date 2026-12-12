import { useState, useEffect, useMemo, useRef } from 'react'
import type { ItemsMap, Recipe, HistoryEntry } from '../types'
import { SearchInput } from './SearchInput'
import { Spinner } from './Spinner'
import { useMultiplePrices } from '../hooks/usePrice'
import { useRecipes, findRecipeByResultId, buildCraftableSet } from '../hooks/useRecipes'
import { calculateCraftCost, formatGil, listingOrMarket } from '../utils/calculations'
import { robustAverage } from '../utils/craftPick'
import {
  fetchHistory, fetchHomeWorldPrice, cachedWorldName, scopeWorldCount, getScope,
} from '../services/universalis'
import type { UniversalisItem } from '../types'
import { getHomeWorld } from '../services/marketshare'
import { loadObservations, saveObservation, removeObservation } from '../services/observationStore'
import { calculateDailyVolume, calculateDailyStatistics } from '../utils/calculations'
import { formatAge, freshnessClass, oldestUpload, effectiveAgeNote } from '../utils/freshness'
import { PricePopup } from './PricePopup'
import { CombinedPriceChart } from './CombinedPriceChart'

interface CraftTabProps {
  items: ItemsMap | null
  itemsLoading: boolean
  preselect?: { id: number; name: string } | null
  onPreselected?: () => void
}

export function CraftTab({ items, itemsLoading, preselect, onPreselected }: CraftTabProps) {
  const [selectedItemId, setSelectedItemId] = useState<number | null>(null)
  const [selectedName, setSelectedName] = useState('')
  const [selectedRecipe, setSelectedRecipe] = useState<Recipe | null>(null)
  const [finishedDailyVolume, setFinishedDailyVolume] = useState<number | null>(null)
  // 売値はホームワールドの板で見る（売れるのはそこだけ）。未設定なら null で、取得範囲の値に戻る
  const [homeItem, setHomeItem] = useState<UniversalisItem | null>(null)
  const [finishedHistory, setFinishedHistory] = useState<HistoryEntry[]>([])
  const [showDaily, setShowDaily] = useState(true)
  const [showTrades, setShowTrades] = useState(false)
  const [chartDays, setChartDays] = useState<7 | 14 | 30>(7)
  const [chartHQ, setChartHQ] = useState(false)

  const [hoveredIngId, setHoveredIngId] = useState<number | null>(null)
  const [hoveredIngName, setHoveredIngName] = useState('')
  const [ingPopupPos, setIngPopupPos] = useState({ x: 0, y: 0 })
  const ingLeaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  function handleIngEnter(id: number, name: string, e: React.MouseEvent) {
    if (ingLeaveTimer.current) clearTimeout(ingLeaveTimer.current)
    setHoveredIngId(id)
    setHoveredIngName(name)
    setIngPopupPos({ x: e.clientX, y: e.clientY })
  }
  function handleIngLeave() {
    ingLeaveTimer.current = setTimeout(() => setHoveredIngId(null), 150)
  }

  const { recipes, loading: recipesLoading, error: recipesError, load: loadRecipes } = useRecipes()
  const { prices, loading: pricesLoading, error: pricesError, load: loadPrices } = useMultiplePrices()

  useEffect(() => { void loadRecipes() }, [loadRecipes])

  const prevPreselectId = useRef<number | null>(null)
  useEffect(() => {
    if (!preselect || !recipes) return
    if (prevPreselectId.current === preselect.id) return
    prevPreselectId.current = preselect.id
    void handleSelect(String(preselect.id), preselect.name)
    onPreselected?.()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preselect, recipes])

  const craftableSet = useMemo(
    () => (recipes ? buildCraftableSet(recipes) : new Set<number>()),
    [recipes]
  )

  async function handleSelect(id: string, name: string) {
    const numId = Number(id)
    setSelectedItemId(numId)
    setSelectedName(name)
    setSelectedRecipe(null)
    setFinishedDailyVolume(null)
    setFinishedHistory([])
    setHomeItem(null)
    // 売値だけはホームワールドで取り直す。1アイテムぶんの追加リクエストで済む
    void fetchHomeWorldPrice(numId).then(setHomeItem, () => setHomeItem(null))

    if (!recipes) return
    const recipe = findRecipeByResultId(recipes, numId)
    if (!recipe) return
    setSelectedRecipe(recipe)

    const allIds = [numId, ...recipe.ingredients.map((i) => i.id)]
    void loadPrices(allIds)

    try {
      const hist = await fetchHistory(numId)
      setFinishedDailyVolume(calculateDailyVolume(hist))
      setFinishedHistory(hist)
    } catch { /* non-critical */ }
  }

  // 素材の単価をユーザーが上書きできる。**表示されている値が実態と合わないことがあるため**
  // （最安が捨て値だったり、別ワールドの値だったり、板が薄くて必要数を買うと単価が上がったり）。
  // 「実際にいくらで買えるか」を知っているのは利用者なので、その値で検算できるようにする。
  //
  // **入力は観測時刻つきで残す**（`observationStore`）。Universalis の値に `lastUploadTime` が
  // あるのと同じで、時刻が無い価格は使い物にならない。取得値を上書きはせず、別の値として並べる
  const [observations, setObservations] = useState(loadObservations)
  const overrides = useMemo(
    () => new Map([...observations].map(([id, o]) => [id, o.price])),
    [observations]
  )

  function setOverride(itemId: number, price: number | null) {
    setObservations(
      price === null || !(price > 0)
        ? removeObservation(itemId)
        : saveObservation(itemId, price, getHomeWorld() || getScope().name)
    )
  }

  // 上書きされた素材だけ差し替えた価格表。**NQ / HQ の両方に同じ値を入れる** ——
  // 利用者が入れるのは「自分がこの素材を手に入れられる値段」であって、品質別の相場ではない
  const effectivePrices = useMemo(() => {
    if (!overrides.size) return prices
    const m = new Map(prices)
    for (const [id, price] of overrides) {
      const base = m.get(id)
      // **上書きするのは実勢だけ。最安はそのまま残す** ——「今その板にいくらの出品があるか」は
      // 利用者の入力とは別の事実で、両方見えているほうが判断できる
      m.set(id, {
        ...(base ?? { itemID: id, listings: [], minPrice: 0, minPriceNQ: 0, minPriceHQ: 0 }),
        averagePrice: price, averagePriceNQ: price, averagePriceHQ: price,
      } as UniversalisItem)
    }
    return m
  }, [prices, overrides])

  const costResult = useMemo(() => {
    if (!selectedRecipe || effectivePrices.size === 0) return null
    return calculateCraftCost(
      selectedRecipe.ingredients,
      effectivePrices,
      selectedRecipe.yields ?? 1
    )
  }, [selectedRecipe, effectivePrices])

  const hasHQHistory = useMemo(() => finishedHistory.some((e) => e.hq), [finishedHistory])
  const dailyStats = useMemo(
    () => calculateDailyStatistics(finishedHistory, chartDays, hasHQHistory ? chartHQ : false),
    [finishedHistory, chartDays, chartHQ, hasHQHistory]
  )

  // 見積もりは最も古い入力までしか信用できない。完成品の売値もこの判断に入る
  const estimateAge = useMemo(() => {
    if (!selectedRecipe) return null
    const ids = [selectedItemId, ...selectedRecipe.ingredients.map((i) => i.id)]
    return oldestUpload(ids.map((id) => (id ? prices.get(id)?.lastUploadTime : undefined)))
  }, [selectedRecipe, selectedItemId, prices])

  const finishedItem = selectedItemId ? prices.get(selectedItemId) : null
  // **売値はホームワールドの板から。** 売れるのはホームワールドだけなので、
  // DC 全体の最安（別ワールドの出品）と競合することはない。未設定なら従来どおり取得範囲の値
  const sellSource = homeItem ?? finishedItem

  // **平均が外れ値に引かれていたら、約定履歴から出し直した値に替える。** aggregated の平均は
  // 約定1件で桁が変わる（実測 2026-12-06 / Ramuh: 290,000,000G の1件でワールド平均が 4,841万G、
  // 実際の相場は約99,000G）。最安・直近約定のどちらも平均と食い違うときだけ疑う（`avgIsSuspect`）。
  // 履歴は取得範囲のもの。売値はホームワールドの板なので、DC 範囲で取っていれば `worldName` で
  // ホームに絞る（ワールド範囲なら worldName は付かず、全件がその板の約定）。
  // 出し直せない（3件未満）ときは 0 が返り、下で「実勢なし」として最安出品に落ちる。
  // **最安は品質ごとに NQ は NQ だけ見る**（`minPrice` は NQ || HQ の合成で、品質が混ざる）
  const board = homeItem ? getHomeWorld() : ''
  const tradesOf = (hq: boolean) =>
    finishedHistory.filter((e) => e.hq === hq && (!board || !e.worldName || e.worldName === board))
  const robustNQ = robustAverage(
    sellSource?.averagePriceNQ || 0, sellSource?.minPriceNQ || 0,
    sellSource?.lastSaleNQ?.price ?? 0, tradesOf(false)
  )
  const robustHQ = robustAverage(
    sellSource?.averagePriceHQ || 0, sellSource?.minPriceHQ || 0,
    sellSource?.lastSaleHQ?.price ?? 0, tradesOf(true)
  )
  // 疑わしい平均は使わない。**最安の「捨て値」判定にも渡さないこと**:
  // `listingOrMarket` は最安が平均の1/20を下回ると平均のほうを採るので、外れ値で膨らんだ平均を渡すと
  // 正しい最安（98,997G）が「捨て値」にされ、参考行にまで 4,841万G が出る
  const marketNQ = robustNQ.suspect ? robustNQ.price : (sellSource?.averagePriceNQ || 0)
  const marketHQ = robustHQ.suspect ? robustHQ.price : (sellSource?.averagePriceHQ || 0)

  // 最安出品を使う（売るには下回る必要がある）。ただし**投げ売り1件が刺さった最安は実在しない**
  // ので、平均から極端に離れていれば実勢に落とす
  const sell = listingOrMarket(
    sellSource ? (sellSource.minPriceNQ || sellSource.minPrice || 0) : 0,
    marketNQ
  )
  const sellHQPrice = listingOrMarket(
    sellSource?.minPriceHQ || 0,
    marketHQ
  )
  // **利益は実勢（平均約定）で出す。** 実測（n=251）で、実際に成立した価格を当てるのは
  // 最安より約定中央値のほうで、誤差は 0.4倍・74%の確率で勝つ（出品16件以上の場合）。
  // 「売るには最安を下回る必要がある」は**速さ**の話であって、**手に入る額**の話ではない。
  // 最安は参考として併記する（今その板がいくらで詰まっているかは別の情報）
  const sellNQ = marketNQ || sell.price
  const sellHQ = marketHQ || sellHQPrice.price

  // その品質が実際に取引されているか。**製作装備では NQ が売れない**（実測: IL770帯で
  // 取引の100%が HQ、NQ の取引ゼロが50%）。売れない品質の利益を出しても意味がない
  const nqTraded = !((sellSource?.nqSaleVelocity ?? 0) === 0 && (sellSource?.hqSaleVelocity ?? 0) > 0)
  const hqTraded = !((sellSource?.hqSaleVelocity ?? 0) === 0 && (sellSource?.nqSaleVelocity ?? 0) > 0)

  // 2×2: 素材NQ/HQ × 完成品NQ/HQ
  const profit = (sell: number, cost: number) =>
    sell > 0 && costResult ? sell - cost : null
  const p_nqMat_nqSell = costResult ? profit(sellNQ, costResult.totalNQCost) : null
  const p_nqMat_hqSell = costResult ? profit(sellHQ, costResult.totalNQCost) : null
  const p_hqMat_nqSell = costResult ? profit(sellNQ, costResult.totalHQCost) : null
  const p_hqMat_hqSell = costResult ? profit(sellHQ, costResult.totalHQCost) : null

  const loading = recipesLoading || pricesLoading
  const error = recipesError || pricesError

  return (
    <div className="space-y-4">
      {/* Search */}
      <div className="card">
        <h2 className="text-sm font-semibold text-gray-300 mb-3">クラフトアイテム検索</h2>
        {recipesLoading ? (
          <div className="flex items-center gap-2 text-gray-400 text-sm py-2">
            <Spinner size="sm" />
            <span>レシピデータを読み込み中...</span>
          </div>
        ) : (
          <SearchInput
            items={items}
            itemsLoading={itemsLoading}
            onSelect={handleSelect}
            placeholder="クラフト可能なアイテム名を入力"
            filterIds={craftableSet}
          />
        )}
        {recipes && (
          <p className="mt-1.5 text-xs text-gray-500">
            {craftableSet.size.toLocaleString()} 件のクラフト可能アイテム
          </p>
        )}
      </div>

      {error && (
        <div className="card border-red-800 bg-red-900/20 text-red-400 text-sm">
          エラー: {error}
        </div>
      )}

      {!recipesLoading && pricesLoading && (
        <div className="card flex items-center justify-center gap-3 py-10">
          <Spinner />
          <span className="text-gray-400">価格データを取得中...</span>
        </div>
      )}

      {selectedItemId && !selectedRecipe && !loading && (
        <div className="card text-gray-400 text-sm">
          このアイテムのレシピが見つかりませんでした。
        </div>
      )}

      {!loading && selectedRecipe && costResult && (
        <>
          {/* Header */}
          <div
            className="cursor-pointer"
            onMouseEnter={(e) => handleIngEnter(selectedItemId!, selectedName, e)}
            onMouseLeave={handleIngLeave}
          >
            <h2 className="text-base font-bold text-white">{selectedName}</h2>
            <p className="text-xs text-gray-400 mt-0.5">
              {selectedRecipe.yields > 1 ? `× ${selectedRecipe.yields} 個制作` : '× 1 個制作'}
              　1日あたり取引量：{finishedDailyVolume !== null ? `${finishedDailyVolume.toLocaleString()} 個` : '—'}
            </p>
          </div>

          {/* 完成品価格推移 */}
          <div className="card">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">
                完成品 価格推移
              </h3>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowDaily((v) => !v)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${showDaily ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-400 hover:text-white'}`}
                >日次</button>
                <button
                  onClick={() => setShowTrades((v) => !v)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${showTrades ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-400 hover:text-white'}`}
                >成立</button>
                {showDaily && hasHQHistory && (
                  <div className="flex gap-0.5 bg-gray-700 rounded-lg p-0.5">
                    <button
                      onClick={() => setChartHQ(false)}
                      className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${!chartHQ ? 'bg-gray-500 text-white' : 'text-gray-400 hover:text-white'}`}
                    >NQ</button>
                    <button
                      onClick={() => setChartHQ(true)}
                      className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${chartHQ ? 'bg-yellow-600 text-white' : 'text-gray-400 hover:text-white'}`}
                    >HQ</button>
                  </div>
                )}
                <div className="flex gap-0.5 bg-gray-700 rounded-lg p-0.5">
                  {([7, 14, 30] as const).map((d) => (
                    <button
                      key={d}
                      onClick={() => setChartDays(d)}
                      className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${chartDays === d ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white'}`}
                    >{d}日</button>
                  ))}
                </div>
              </div>
            </div>
            <CombinedPriceChart
              dailyStats={dailyStats}
              entries={finishedHistory}
              showDaily={showDaily}
              showTrades={showTrades}
              days={chartDays}
            />
          </div>

          {/* 粗利益 2×2 マトリクス */}
          <div className="card overflow-x-auto">
            <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-1">
              予想粗利益（完成品の実勢 − 素材コスト / 個）
            </h3>
            {/* 売値と買値で基準が違うのは意図的。売るには最安を下回る必要があり、
                買うときは実勢を払う。同じ「最安」で両側を見ると利益が二重に甘くなる */}
            {/* **どの板の値なのかを出す。** 売れるのはホームワールドだけ、買いは DC 内どこでも可
                なので、売値と買値は別の板を見るのが正しい。
                欠測（送信していないワールド）も同時に出す——数字が当てにならない理由の大半がこれ */}
            <p className="text-xs text-gray-500 mb-2 flex flex-wrap gap-x-4 gap-y-1">
              {/* **ホームワールドを指定しても、そのワールドのデータが無ければ DC の値が返る。**
                  実測（各120件）で、DC に落ちた最安は 57% が「自分の板に出品ゼロ」だった＝
                  売値として使えない。world 由来なら 120件すべてに実物の出品があった */}
              <span>
                売値の板:{' '}
                <strong className="text-gray-400">
                  {homeItem ? `${getHomeWorld()}（ホームワールド）` : `${getScope().name}（取得範囲）`}
                </strong>
                {homeItem && homeItem.minLevel !== 'world' && (
                  <span
                    className="ml-1 text-amber-600/80"
                    title="このワールドの出品情報が無いため、データセンター全体の値が返っています。実測ではこの状態の57%で、自分の板に出品が1件もありませんでした（＝この値では売り買いできない）"
                  >
                    ※このワールドのデータが無く、DC の値です
                  </span>
                )}
              </span>
              <span>
                素材の板: <strong className="text-gray-400">{getScope().name}</strong>
                <span className="text-gray-600">（買いは DC 内どこでも可）</span>
              </span>
              {!homeItem && (
                <span className="text-amber-600/80">
                  売れるのはホームワールドだけです。設定タブで選ぶとその板で見積もります
                </span>
              )}
              {(() => {
                const total = scopeWorldCount()
                const sent = finishedItem?.worldUploads?.length ?? 0
                if (total <= 1 || !sent) return null
                return (
                  <span
                    className={sent < total ? 'text-amber-600/80' : ''}
                    title="Universalis はプラグイン利用者の送信で成り立っています。送信のないワールドは、価格が古いのではなく情報そのものがありません"
                  >
                    送信のあるワールド {sent}/{total}
                    {sent < total && '（残りは情報なし）'}
                  </span>
                )
              })()}
            </p>
            <p className="text-xs text-gray-500 mb-2">
              素材も売値も<strong className="text-gray-400">実勢（平均約定）</strong>で計算しています。
              最安出品は1件ぶんの値で必要数を買えるとは限らず、実測でも最安12G の素材がゲーム内には無く
              実際は1,000G でした。売値側も、実際に成立した価格を当てるのは実勢のほうです
              （実測 n=251 で誤差は最安の0.4倍）。
            </p>
            {/* 見積もりの信頼度。Universalis は実価格ではなく利用者の送信なので、
                一番古い素材が全体の当てにならなさを決める */}
            {estimateAge && (
              <p
                className="text-xs text-gray-500 mb-3"
                title="Universalis はゲームから直接読むのではなく、プラグインを入れた利用者が送ったデータを集めています。この見積もりは、使った価格のうち最も古いものより新しくはなりません。"
              >
                この見積もりで最も古いデータ:{' '}
                <span className={freshnessClass(estimateAge.oldest)}>
                  {formatAge(estimateAge.oldest)}
                </span>
                {/* **「N時間前」の中身は時間帯で最大3.9倍ちがう。** 深夜を挟んだ6時間と
                    夜のピークを挟んだ6時間では、その間に動いた相場の量が別物 */}
                {effectiveAgeNote(estimateAge.oldest) && (
                  <span className="text-gray-600">　{effectiveAgeNote(estimateAge.oldest)}</span>
                )}
                {estimateAge.unknown > 0 && (
                  <span className="text-gray-600">　（取得時刻不明 {estimateAge.unknown} 件）</span>
                )}
              </p>
            )}
            <table className="w-full text-sm min-w-[320px]">
              <thead>
                <tr className="text-xs text-gray-400 border-b border-gray-700">
                  <th className="text-left pb-2 pr-4">素材コスト</th>
                  <th className="text-right pb-2 pr-4">
                    <span className="badge-nq">NQ</span> 完成品売値
                  </th>
                  <th className="text-right pb-2">
                    <span className="badge-hq">HQ</span> 完成品売値
                  </th>
                </tr>
              </thead>
              <tbody>
                {/* 完成品売値ヘッダー行 */}
                {/* 実勢を主、最安を参考として2行出す。**利益は実勢で計算している** */}
                <tr className="border-b border-gray-700/30 text-xs">
                  <td className="py-1 pr-4 text-gray-300" title="実際に売買が成立している価格。実測でこちらのほうが「いくら手に入るか」をよく当てる（誤差は最安の0.4倍）ので、下の利益はこの値で計算しています">
                    実勢（この値で計算）
                  </td>
                  {[
                    { price: sellNQ, traded: nqTraded, robust: robustNQ },
                    { price: sellHQ, traded: hqTraded, robust: robustHQ },
                  ].map((s, i) => (
                    <td key={i} className={`text-right font-mono text-yellow-400 ${i === 0 ? 'pr-4' : ''}`}>
                      {formatGil(s.price)}
                      {!s.traded && (
                        <span
                          className="ml-1 text-amber-500 font-sans"
                          title="この品質は取引されていません（もう一方の品質だけが売れています）。製作装備では NQ が売れないことが多く、実測では IL770帯の取引の100%が HQ でした"
                        >
                          取引なし
                        </span>
                      )}
                      {s.robust.suspect && (
                        <span
                          className="ml-1 text-amber-500 font-sans"
                          title={
                            `平均約定 ${Math.round(s.robust.original).toLocaleString()}G が、最安出品・直近の約定のどちらとも食い違っています` +
                            '（約定が1件だけ桁違いに高い等で、平均が引かれた疑い）。' +
                            (s.robust.price > 0
                              ? `代わりに、直近30日の約定から外れ値を除いた値（${Math.round(s.robust.price).toLocaleString()}G）を使っています。`
                              : '代わりにできる約定履歴が足りない（3件未満）ため、現在の最安出品を売値にしています。')
                          }
                        >
                          外れ値
                        </span>
                      )}
                    </td>
                  ))}
                </tr>
                <tr className="border-b border-gray-700/30 text-xs text-gray-500">
                  <td className="py-1 pr-4" title="今その板に出ている最も安い出品。売るにはこれを下回る必要がありますが、それは「早く売れるか」の話で、「いくら手に入るか」ではありません">
                    最安値（参考）
                  </td>
                  {[sell, sellHQPrice].map((s, i) => (
                    <td key={i} className={`text-right font-mono text-gray-500 ${i === 0 ? 'pr-4' : ''}`}>
                      {formatGil(s.price)}
                      {s.dumped && (
                        <span
                          className="ml-1 text-amber-600/80 font-sans"
                          title="最安出品が平均の1/20を下回っています。すでに売れて残っていない値であることが多いので、実勢に置き換えて表示しています"
                        >
                          捨て値
                        </span>
                      )}
                    </td>
                  ))}
                </tr>
                {/* 全NQ素材行 */}
                <tr className="border-b border-gray-700/30">
                  <td className="py-2.5 pr-4">
                    <div className="text-xs text-gray-400">全<span className="badge-nq mx-1">NQ</span>素材</div>
                    <div className="font-mono text-red-400 text-xs mt-0.5">{formatGil(costResult.totalNQCost)}</div>
                  </td>
                  <td className="text-right pr-4">
                    <ProfitValue value={p_nqMat_nqSell} />
                  </td>
                  <td className="text-right">
                    <ProfitValue value={p_nqMat_hqSell} />
                  </td>
                </tr>
                {/* 全HQ素材行 */}
                <tr>
                  <td className="py-2.5 pr-4">
                    <div className="text-xs text-gray-400">全<span className="badge-hq mx-1">HQ</span>素材</div>
                    <div className="font-mono text-red-400 text-xs mt-0.5">{formatGil(costResult.totalHQCost)}</div>
                  </td>
                  <td className="text-right pr-4">
                    <ProfitValue value={p_hqMat_nqSell} />
                  </td>
                  <td className="text-right">
                    <ProfitValue value={p_hqMat_hqSell} />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          {/* 素材テーブル */}
          <div className="card overflow-x-auto">
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
              <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">
                必要素材
              </h3>
              {/* 表示価格が実態と合わないことはある（捨て値・別ワールド・板が薄い）。
                  実際に買える値段を知っているのは利用者なので、その値で検算できるようにする */}
              <span className="text-xs text-gray-500">
                {(() => {
                  const used = selectedRecipe?.ingredients.filter((i) => observations.has(i.id)) ?? []
                  if (!used.length) {
                    return '実勢の単価はクリックで書き換えられます（入力時刻つきでこの端末に保存されます）'
                  }
                  const oldest = Math.min(...used.map((i) => observations.get(i.id)!.observedAt))
                  return (
                    <>
                      <span className="text-blue-300">{used.length} 件が手入力</span>
                      <span className="text-gray-600">（最も古い入力: {formatAge(oldest)}）</span>
                      <button
                        onClick={() => {
                          let next = observations
                          for (const i of used) next = removeObservation(i.id)
                          setObservations(next)
                        }}
                        className="ml-2 text-blue-400 hover:text-blue-300 underline"
                      >
                        取得値に戻す
                      </button>
                    </>
                  )
                })()}
              </span>
            </div>
            <table className="w-full text-sm min-w-[480px]">
              <thead>
                <tr className="text-gray-400 text-xs border-b border-gray-700">
                  <th className="text-left pb-2 pr-3">素材名</th>
                  <th className="text-right pb-2 pr-3">必要数</th>
                  <th
                    className="text-right pb-2 pr-3"
                    title="実際に売買が成立している価格（実勢）。下に出ている最安出品ではなくこちらで合計します。最安は1件ぶんの値で、必要数を買えるとは限らず、既に無いことも多いためです"
                  >
                    <span className="badge-nq">NQ</span> 実勢
                  </th>
                  <th className="text-right pb-2 pr-3">
                    <span className="badge-hq">HQ</span> 実勢
                  </th>
                  <th className="text-right pb-2 pr-3">NQ 小計</th>
                  <th className="text-right pb-2 pr-3">HQ 小計</th>
                  <th className="text-right pb-2" title="この素材の価格が最後にアップロードされた時刻">
                    鮮度
                  </th>
                </tr>
              </thead>
              <tbody>
                {costResult.breakdown.map((row) => {
                  const name = items?.[row.id]
                  const hasHQ = row.hqUnitPrice > 0 && row.hqUnitPrice !== row.nqUnitPrice
                  return (
                    <tr
                      key={row.id}
                      className="border-b border-gray-700/50 hover:bg-gray-700/30 transition-colors cursor-pointer"
                      onMouseEnter={(e) => {
                        const n = items?.[row.id]?.ja || items?.[row.id]?.en || `ID:${row.id}`
                        handleIngEnter(row.id, n, e)
                      }}
                      onMouseLeave={handleIngLeave}
                    >
                      <td className="py-2 pr-3">
                        <span className="text-gray-200">{name?.ja || name?.en || `ID:${row.id}`}</span>
                        <span className="block text-xs text-gray-500">{name?.en}</span>
                      </td>
                      <td className="text-right pr-3 text-gray-300">× {row.amount}</td>
                      {/* 合計に使うのは実勢。最安は「今そこに1件だけ安いものがあるか」の参考。
                          **単価は手で書き換えられる** —— 実際に買える値段を知っているのは利用者 */}
                      <td className="text-right pr-3 font-mono text-gray-200">
                        <input
                          type="text"
                          inputMode="numeric"
                          value={
                            overrides.has(row.id)
                              ? String(overrides.get(row.id))
                              : row.nqUnitPrice > 0 ? String(Math.round(row.nqUnitPrice)) : ''
                          }
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => {
                            const raw = e.target.value.replace(/[^\d]/g, '')
                            setOverride(row.id, raw === '' ? null : Number(raw))
                          }}
                          placeholder="—"
                          title="実際に買える単価が分かっているなら、ここを書き換えると合計と利益に反映されます。入力した時刻とワールドを添えて、この端末に保存されます"
                          className={`w-20 bg-transparent text-right font-mono rounded px-1 focus:outline-none focus:bg-gray-900 focus:ring-1 focus:ring-blue-500 ${
                            overrides.has(row.id)
                              ? 'text-blue-300 bg-blue-950/40 ring-1 ring-blue-800'
                              : 'text-gray-200 hover:bg-gray-700/50'
                          }`}
                        />
                        {/* **入力しても取得値は消さない。** 出所の違う数字を混ぜないための併記 */}
                        {(() => {
                          const obs = observations.get(row.id)
                          const src = minSource(prices.get(row.id), false)
                          const apiPrice = prices.get(row.id)?.averagePriceNQ || 0
                          if (obs) {
                            return (
                              <span
                                className="block text-xs text-blue-400/70"
                                title={`あなたが ${new Date(obs.observedAt).toLocaleString('ja-JP')} に${obs.world ? ` ${obs.world} の板で` : ''}入力した値です。取得値は ${apiPrice ? Math.round(apiPrice).toLocaleString() + 'G' : '無し'}`}
                              >
                                入力 {formatAge(obs.observedAt)}
                                {apiPrice > 0 && (
                                  <span className="text-gray-600"> / 取得値 {Math.round(apiPrice).toLocaleString()}</span>
                                )}
                              </span>
                            )
                          }
                          if (!(row.nqMinPrice > 0)) return null
                          return (
                            <span
                              className="block text-xs text-gray-500"
                              title={src
                                ? `現在の最安出品（1件ぶん）。${src.world} の板の値で、そのワールドの最終送信は ${src.age}`
                                : '現在の最安出品（1件ぶん）'}
                            >
                              最安 {row.nqMinPrice.toLocaleString()}
                              {src && <span className="text-gray-600"> ({src.world})</span>}
                            </span>
                          )
                        })()}
                      </td>
                      <td className={`text-right pr-3 font-mono ${hasHQ ? 'text-yellow-300' : 'text-gray-500'}`}>
                        {row.hqUnitPrice > 0 ? Math.round(row.hqUnitPrice).toLocaleString() : '—'}
                        {row.hqMinPrice > 0 && (
                          <span className="block text-xs text-gray-500" title="現在の最安出品（1件ぶん）">
                            最安 {row.hqMinPrice.toLocaleString()}
                          </span>
                        )}
                      </td>
                      {/* 実勢は平均なので小数が出る。表では丸めて出す（合計は丸めない値で計算済み） */}
                      <td className="text-right pr-3 font-mono text-gray-300">
                        {row.nqSubtotal > 0 ? Math.round(row.nqSubtotal).toLocaleString() : '—'}
                      </td>
                      <td className={`text-right pr-3 font-mono ${hasHQ ? 'text-yellow-200' : 'text-gray-500'}`}>
                        {row.hqSubtotal > 0 ? Math.round(row.hqSubtotal).toLocaleString() : '—'}
                      </td>
                      <td className={`text-right text-xs ${freshnessClass(prices.get(row.id)?.lastUploadTime)}`}>
                        {formatAge(prices.get(row.id)?.lastUploadTime)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-gray-600 font-semibold text-xs">
                  <td colSpan={4} className="pt-2 text-gray-300">
                    合計コスト（1個あたり）
                    {selectedRecipe.yields > 1 && (
                      <span className="text-gray-500 ml-1">÷ {selectedRecipe.yields}</span>
                    )}
                  </td>
                  <td className="text-right pt-2 font-mono text-red-400">
                    {formatGil(costResult.totalNQCost)}
                  </td>
                  <td className="text-right pt-2 pr-3 font-mono text-yellow-400">
                    {formatGil(costResult.totalHQCost)}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
      {hoveredIngId !== null && (
        <PricePopup
          itemId={hoveredIngId}
          name={hoveredIngName}
          x={ingPopupPos.x}
          y={ingPopupPos.y}
          onMouseEnter={() => { if (ingLeaveTimer.current) clearTimeout(ingLeaveTimer.current) }}
          onMouseLeave={handleIngLeave}
          // 素材そのものを作ったほうが安いか、をこのタブ内で見に行ける
          onNavigateToCraft={(id, n) => {
            setHoveredIngId(null)
            void handleSelect(String(id), n)
          }}
        />
      )}
    </div>
  )
}

// 最安がどのワールドの、いつの値か。**DC 全体で見ているときは、これが分からないと判断できない**
// （実測: DC最安 412G は別ワールドの2.5日前の出品で、自分の板は 3,600G だった）
function minSource(item: UniversalisItem | undefined, hq: boolean): { world: string; age: string } | null {
  const wid = hq ? item?.minWorldHQ : item?.minWorldNQ
  const world = cachedWorldName(wid)
  if (!world) return null
  const up = item?.worldUploads?.find((u) => u.worldId === wid)?.timestamp
  return { world, age: formatAge(up) }
}

function ProfitValue({ value }: { value: number | null }) {
  if (value === null) return <span className="text-gray-600 font-mono text-sm">—</span>
  const isPositive = value >= 0
  return (
    <span className={`font-mono font-semibold text-sm ${isPositive ? 'text-green-400' : 'text-red-400'}`}>
      {isPositive ? '+' : ''}{Math.round(value).toLocaleString('ja-JP')} G
    </span>
  )
}
