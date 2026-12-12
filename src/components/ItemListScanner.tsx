import { useState, useMemo, useEffect, useRef } from 'react'
import type { ItemsMap, ScanResult } from '../types'
import { useMultiplePrices } from '../hooks/usePrice'
import { fetchMarketableIds, getScope } from '../services/universalis'
import {
  loadDraft, saveDraft, toFile, toText, parseFile, parseHandoff, fileName,
} from '../services/itemListStore'
import type { ItemEntry } from '../utils/parseItemList'
import {
  filterAndScore,
  filterAndScoreSell,
  filterAndScoreVolume,
  filterAndScoreRecommend,
  qualitiesFor,
} from '../utils/scoring'
import { parseItemEntries, resolveItemIds } from '../utils/parseItemList'
import { fetchMarketshare, toEntries, getHomeWorld } from '../services/marketshare'
import { ScanResultTable } from './ScanResultTable'
import { Spinner } from './Spinner'

// aggregated は出品数を返さないので、並べ替えた上位だけ CurrentlyShown で取り直す。
// 全件やると Universalis が 504 を返す（CLAUDE.md「固有の罠」参照）。
// 10件ごとに約9秒かかり直列でしか投げられないので、30件で30秒弱が上限
const TOP_DETAIL_COUNT = 30

// 除外リストに並べる名前の数。倉庫を丸ごと貼ると数百件になり、全部並べると読めない
const NAME_PREVIEW = 30

// 外から受け取ったリストをどのモードで開くか。リテイナーの在庫なら売り時判定から始めるが、
// 所持数の無い候補リスト（取引高ランキング等）では保有額も消化日数も出ず
// 「売却おすすめ」が全件0点になるので、数量が1つでもあるときだけ在庫視点にする
const modeForEntries = (entries: ItemEntry[]) =>
  entries.some((e) => e.qtyNQ > 0 || e.qtyHQ > 0) ? 'recommend' : 'volume'

interface ItemListScannerProps {
  items: ItemsMap | null
  itemsLoading: boolean
  onNavigateToCraft?: (id: number, name: string) => void
}

export function ItemListScanner({ items, itemsLoading, onNavigateToCraft }: ItemListScannerProps) {
  // 前回貼った内容を復元する。ワールドを切り替えるとページを読み直すので、
  // これが無いと切り替えのたびにリストが消える。
  // 持ち主はテキストに書けないので、構造化データも一緒に復元する
  const [draft] = useState(loadDraft)
  const [inputText, setInputText] = useState(draft.text)
  const [importError, setImportError] = useState<string | null>(null)
  // JSON 由来の解析済みデータ。テキストは holders を表現できないので、JSON で来たときは
  // テキストを経由せずこちらを使う。手で編集されたら null に戻して持ち主情報は諦める
  const [jsonEntries, setJsonEntries] = useState<ItemEntry[] | null>(draft.entries)
  const fileInput = useRef<HTMLInputElement>(null)
  const [skipped, setSkipped] = useState<string[]>([])
  const [untradable, setUntradable] = useState<string[]>([])
  const [idToName, setIdToName] = useState(new Map<number, string>())
  const [idToQty, setIdToQty] = useState(
    new Map<number, { qtyNQ: number; qtyHQ: number; holders?: ItemEntry['holders'] }>()
  )
  const [scanMode, setScanMode] = useState<'buy' | 'sell' | 'volume' | 'recommend'>('buy')

  const {
    prices,
    loading: pricesLoading,
    enriching,
    error: pricesError,
    load: loadPrices,
    enrich,
    reset,
  } = useMultiplePrices()

  // 詳細取得は並べ替えごとに1回だけ。詳細が入ると score が下がって順位が落ち、
  // 繰り上がった別のアイテムがまた対象になる——を繰り返すと全件取得に発散する
  const enrichRequested = useRef(false)

  // name → id map built from items.json (same data as PriceTab/CraftTab)
  const nameToIdMap = useMemo(() => {
    const m = new Map<string, number>()
    if (items) {
      for (const [id, d] of Object.entries(items)) {
        if (d.ja) m.set(d.ja, Number(id))
        if (d.en) m.set(d.en, Number(id))
      }
    }
    return m
  }, [items])

  // Compute results when prices arrive
  const results = useMemo((): ScanResult[] => {
    if (prices.size === 0) return []
    const scoreFn =
      scanMode === 'sell' ? filterAndScoreSell :
      scanMode === 'volume' ? filterAndScoreVolume :
      filterAndScore
    const scanResults: ScanResult[] = []
    for (const [id, item] of prices.entries()) {
      const name = idToName.get(id) ?? `ID:${id}`
      const q = idToQty.get(id)
      // HQ と NQ は別の市場なので別の行にする。所持数も持ち主もその品質の分だけ載せる
      const qualities = qualitiesFor(item, q?.qtyNQ, q?.qtyHQ)
      // HQ の市場データが無い＝HQ が存在しないアイテム。リストが HQ と言っていても
      // 値付けできないので行は作らず、**個数は NQ に寄せて総数を保つ**（黙って捨てない）
      const foldHQ = !qualities.includes('HQ')
      for (const quality of qualities) {
        const qty =
          quality === 'HQ'
            ? (q?.qtyHQ ?? 0)
            : (q?.qtyNQ ?? 0) + (foldHQ ? (q?.qtyHQ ?? 0) : 0)
        // 売却おすすめだけは保有量がスコアに入るので、他とシグネチャが違う
        const scored =
          scanMode === 'recommend'
            ? filterAndScoreRecommend(item, name, quality, qty)
            : scoreFn(item, name, quality)
        const holders = q?.holders
          ?.map((h) => ({
            retainer: h.retainer,
            qty: quality === 'HQ' ? h.qtyHQ : h.qtyNQ + (foldHQ ? h.qtyHQ : 0),
          }))
          .filter((h) => h.qty > 0)
        scanResults.push({
          ...scored,
          qty: q ? qty : undefined,
          holders: holders?.length ? holders : undefined,
        })
      }
    }
    return scanMode === 'buy'
      ? scanResults.sort((a, b) => b.marginHeadroom - a.marginHeadroom)
      : scanResults.sort((a, b) => b.score - a.score)
  }, [prices, idToName, idToQty, scanMode])

  // ブックマークレット（tools/lodestone-retainer.js）が #retainer=... を付けて開く。
  // 読み終えたら hash は消す（リロードで再検索が走らないように）
  const [autoSearch, setAutoSearch] = useState(false)
  useEffect(() => {
    const prefix = '#retainer='
    if (!location.hash.startsWith(prefix)) return
    try {
      // 新しいブックマークレットは JSON（持ち主つき）、古いものは名前<TAB>個数のテキストを送る
      const entries = parseHandoff(decodeURIComponent(location.hash.slice(prefix.length)))
      setJsonEntries(entries)
      setInputText(toText(entries))
      setScanMode(modeForEntries(entries))
      setAutoSearch(true)
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '受け取ったデータを読めませんでした')
    }
    history.replaceState(null, '', location.pathname + location.search)
  }, [])

  // 名前→ID の解決に items が要るので、揃うまで待ってから検索する
  useEffect(() => {
    if (!autoSearch || !items || !inputText.trim()) return
    setAutoSearch(false)
    void handleSearch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSearch, items, inputText])

  // 打つたびに書くのは無駄なので落ち着いてから保存する。
  // テキストと構造化データは必ず一緒に書く（片方だけだと復元時に食い違う）
  useEffect(() => {
    const t = setTimeout(() => saveDraft(inputText, jsonEntries), 500)
    return () => clearTimeout(t)
  }, [inputText, jsonEntries])

  // 相場全体から「今動いているもの」を母集団として取り込む。
  // 入ってくるのは名前だけなので、あとは貼り付けたリストと同じ経路（値は Universalis から）
  const [msLoading, setMsLoading] = useState(false)
  async function handleMarketshare() {
    const world = getHomeWorld()
    if (!world) {
      setImportError('設定タブでホームワールドを選んでください（ワールド単位でしか取れません）')
      return
    }
    setImportError(null)
    setMsLoading(true)
    try {
      const entries = toEntries(await fetchMarketshare(world), items)
      setJsonEntries(entries)
      setInputText(toText(entries))
      setScanMode(modeForEntries(entries))
      setAutoSearch(true)
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err))
    } finally {
      setMsLoading(false)
    }
  }

  function handleExport() {
    const entries = jsonEntries ?? parseItemEntries(inputText)
    const json = JSON.stringify(toFile(entries, getScope().name), null, 1)
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = fileName(getScope().name)
    a.click()
    URL.revokeObjectURL(url)
  }

  async function handleImport(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    e.target.value = '' // 同じファイルを続けて選べるようにしておく
    if (!f) return
    setImportError(null)
    try {
      const entries = parseFile(JSON.parse(await f.text()))
      setJsonEntries(entries)
      setInputText(toText(entries))
      setScanMode(modeForEntries(entries))
      setAutoSearch(true) // アイテムDBが揃ってから検索が走る
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '読み込みに失敗しました')
    }
  }

  // 並べ替えを切り替えたら、その順序での上位を取り直す
  useEffect(() => {
    enrichRequested.current = false
  }, [scanMode])

  // 並べ替え結果の上位だけ、出品数を埋めに行く
  useEffect(() => {
    if (enrichRequested.current || results.length === 0) return
    // 1アイテムが NQ / HQ の2行になることがあるので、取得対象は ID で畳む
    const pending = [
      ...new Set(
        results
          .slice(0, TOP_DETAIL_COUNT)
          .filter((r) => r.listingsCount < 0)
          .map((r) => r.itemId)
      ),
    ]
    if (pending.length === 0) return
    enrichRequested.current = true
    void enrich(pending)
  }, [results, enrich])

  async function handleSearch() {
    if (!inputText.trim()) return

    // JSON 由来なら解析済みのものを使う。テキストに落とすと holders が消える
    const entries = jsonEntries ?? parseItemEntries(inputText)
    const qtyByName = new Map(
      entries.map((e) => [e.name, { qtyNQ: e.qtyNQ, qtyHQ: e.qtyHQ, holders: e.holders }])
    )
    const resolved = resolveItemIds(entries.map((e) => e.name), nameToIdMap)

    const unknown = resolved.filter((r) => r.itemId === null).map((r) => r.name)
    setSkipped(unknown)

    const valid = resolved.filter((r): r is { name: string; itemId: number } => r.itemId !== null)
    if (valid.length === 0) return

    // 取引不可アイテムは fetchPrices 側でも落とすが、そこで落とすと結果から黙って
    // 消えるだけで理由が残らない。装備名は items.json で正常に ID へ解決できるので
    // 「ID不明のためスキップ」にも出ず、利用者からは取得漏れに見える。
    // 倉庫の中身は装備が大半を占める（実測: リテイナー10体 1,278件の大部分）ので、
    // ここで分類を確定させて画面に出す。
    let priceable = valid
    try {
      const marketable = await fetchMarketableIds()
      priceable = valid.filter((r) => marketable.has(r.itemId))
      setUntradable(valid.filter((r) => !marketable.has(r.itemId)).map((r) => r.name))
    } catch {
      // 一覧が取れなければ分類しない。落とす判断は fetchPrices 側の filter に委ねる
      setUntradable([])
    }
    if (priceable.length === 0) {
      reset() // 前回の結果が残ると「全件取引不可」だと分からない
      return
    }

    const ids = priceable.map((r) => r.itemId)
    setIdToName(new Map(priceable.map((r) => [r.itemId, r.name])))
    setIdToQty(
      new Map(priceable.map((r) => [r.itemId, qtyByName.get(r.name) ?? { qtyNQ: 0, qtyHQ: 0 }]))
    )
    reset()
    enrichRequested.current = false
    void loadPrices(ids)
  }

  return (
    <div className="space-y-4">
      <div className="card space-y-4">
        <div className="flex items-center gap-3">
          <div className="flex gap-1">
            {([
              { key: 'buy', label: '買い時' },
              { key: 'sell', label: '売り時' },
              { key: 'volume', label: '大量売り' },
              { key: 'recommend', label: '売却おすすめ' },
            ] as const).map(({ key, label }) => (
              <button
                key={key}
                onClick={() => setScanMode(key)}
                className={`px-3 py-1.5 rounded text-sm font-medium transition-colors ${
                  scanMode === key
                    ? 'bg-blue-600 text-white'
                    : 'bg-gray-700 text-gray-400 hover:bg-gray-600'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <p className="stat-label mb-2">
            アイテム名リスト（データベースサイト等からコピー＆ペースト）
          </p>
          {itemsLoading && (
            <div className="flex items-center gap-2 text-sm text-gray-400 mb-2">
              <Spinner size="sm" />
              アイテムデータ読込中...
            </div>
          )}
          <textarea
            value={inputText}
            onChange={(e) => {
              setInputText(e.target.value)
              setJsonEntries(null) // 手で編集したら持ち主情報は表現できないので捨てる
            }}
            placeholder={'アイテム名  アイテム名\t件数\n（1行1アイテム、アイテム名が2重になっていても自動解析します）'}
            className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-sm text-gray-200 placeholder-gray-600 focus:outline-none focus:border-blue-500 resize-none"
            style={{ height: '200px' }}
          />
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={handleSearch}
            disabled={pricesLoading || itemsLoading || !inputText.trim()}
            className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium rounded transition-colors"
          >
            {pricesLoading && <Spinner size="sm" />}
            {pricesLoading ? '検索中...' : `検索 (${getScope().name})`}
          </button>

          {/* バックエンドが無いので、保存先はブラウザとローカルのファイルだけ。
              入力欄の内容は自動で localStorage に残る。ファイルはその持ち出し用 */}
          <button
            onClick={handleExport}
            disabled={!inputText.trim()}
            className="px-3 py-2 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed text-gray-200 text-sm rounded transition-colors"
            title="今のリストを JSON ファイルに書き出す（HQ/NQ の個数を分けて保持）"
          >
            ファイルに保存
          </button>
          <button
            onClick={() => fileInput.current?.click()}
            className="px-3 py-2 bg-gray-700 hover:bg-gray-600 text-gray-200 text-sm rounded transition-colors"
            title="保存した JSON を読み込んで検索する"
          >
            ファイルから読込
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            onChange={handleImport}
            className="hidden"
          />
          {/* 相場全体の母集団。運んでくるのは名前だけで、値は Universalis から取り直す */}
          <button
            onClick={handleMarketshare}
            disabled={msLoading || itemsLoading}
            className="flex items-center gap-2 px-3 py-2 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed text-gray-200 text-sm rounded transition-colors"
            title="直近7日に流通額の大きかったアイテムを Saddlebag Exchange から取り込む（ホームワールド単位）"
          >
            {msLoading && <Spinner size="sm" />}
            取引高から取り込む
          </button>

          <span className="text-xs text-gray-500">入力内容はこの端末に自動保存されます</span>
        </div>

        {importError && (
          <p className="text-red-400 text-xs">読み込めませんでした: {importError}</p>
        )}
      </div>

      {pricesError && (
        <div className="card border-red-800 bg-red-900/20 text-red-400 text-sm">
          {pricesError}
        </div>
      )}

      {skipped.length > 0 && (
        <div className="card border-yellow-800 bg-yellow-900/10">
          <p className="text-yellow-400 text-xs mb-1">ID不明のためスキップ（{skipped.length}件）</p>
          <p className="text-gray-500 text-xs">
            {skipped.slice(0, NAME_PREVIEW).join('、')}
            {skipped.length > NAME_PREVIEW && ` …他 ${skipped.length - NAME_PREVIEW} 件`}
          </p>
        </div>
      )}

      {untradable.length > 0 && (
        <div className="card border-gray-700 bg-gray-800/40">
          <p className="text-gray-400 text-xs mb-1">
            取引不可のため除外（{untradable.length}件） — 装備・コレクタブル・支給券など
          </p>
          <p className="text-gray-600 text-xs">
            {untradable.slice(0, NAME_PREVIEW).join('、')}
            {untradable.length > NAME_PREVIEW && ` …他 ${untradable.length - NAME_PREVIEW} 件`}
          </p>
        </div>
      )}

      {results.length > 0 && (
        <div className="card">
          <p className="stat-label mb-3 flex items-center gap-2">
            {scanMode === 'buy'
              ? `検索結果 ${results.length} 件（スプレッド降順）`
              : scanMode === 'sell'
              ? `売り時候補 ${results.length} 件（日次販売数 降順）`
              : scanMode === 'volume'
              ? `大量売り候補 ${results.length} 件（日次Gil降順）`
              : `売却おすすめ ${results.length} 件（日次回収ギル降順 / 在庫総額を昇順にすると整理候補）`}
            {enriching && (
              <>
                <Spinner size="sm" />
                <span className="text-gray-500 text-xs normal-case">
                  上位{TOP_DETAIL_COUNT}件の出品数を取得中…
                </span>
              </>
            )}
          </p>
          <ScanResultTable results={results} onNavigateToCraft={onNavigateToCraft} mode={scanMode} />
        </div>
      )}
    </div>
  )
}
