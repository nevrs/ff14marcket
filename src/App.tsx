import { useState } from 'react'
import { useItems } from './hooks/useItems'
import { PriceTab } from './components/PriceTab'
import { CraftTab } from './components/CraftTab'
import { CraftPickTab } from './components/CraftPickTab'
import { ItemListScanner } from './components/ItemListScanner'
import { CurrencyTab } from './components/CurrencyTab'
import { SettingsTab } from './components/SettingsTab'
import { Spinner } from './components/Spinner'
import { WorldSelect } from './components/WorldSelect'

type TabId = 'price' | 'craft' | 'craftpick' | 'list' | 'currency' | 'settings'

// ビルドは Vercel（UTC）で走るので、見る人の時刻に直して出す。
// 壊れた値でも画面を落とさないよう、読めなければ生のまま見せる
const buildTimeLabel = (() => {
  const d = new Date(__BUILD_TIME__)
  return isNaN(d.getTime())
    ? __BUILD_TIME__
    : d.toLocaleString('ja-JP', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit',
      })
})()

const TABS: { id: TabId; label: string }[] = [
  { id: 'price', label: '素材価格' },
  { id: 'craft', label: 'クラフト収益' },
  { id: 'craftpick', label: '製作おすすめ' },
  { id: 'list', label: 'リスト検索' },
  { id: 'currency', label: '通貨レート' },
  { id: 'settings', label: '設定とヘルプ' },
]

export default function App() {
  // ブックマークレットから #retainer=... 付きで開かれたらリスト検索を出す
  const [activeTab, setActiveTab] = useState<TabId>(
    location.hash.startsWith('#retainer=') ? 'list' : 'price'
  )
  const [craftPreselect, setCraftPreselect] = useState<{ id: number; name: string } | null>(null)
  const { items, loading: itemsLoading, error: itemsError } = useItems()

  function navigateToCraft(id: number, name: string) {
    setCraftPreselect({ id, name })
    setActiveTab('craft')
  }

  return (
    <div className="min-h-screen bg-gray-950">
      {/* Header */}
      <header className="bg-gray-900 border-b border-gray-800 sticky top-0 z-40">
        {/* 幅の狭い画面ではタイトルが3行に折れて画面を食うので、縮めて省略する */}
        <div className="max-w-7xl mx-auto px-4 py-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xl font-bold text-blue-400 shrink-0">⚔</span>
            <h1 className="text-lg font-bold text-white tracking-tight truncate hidden sm:block">
              FF14 マーケット チェッカー
            </h1>
            <h1 className="text-base font-bold text-white tracking-tight shrink-0 sm:hidden">
              FF14
            </h1>
            <WorldSelect />
          </div>
          {itemsLoading && (
            <div className="flex items-center gap-2 text-xs text-gray-400">
              <Spinner size="sm" />
              <span className="hidden sm:inline">アイテムDB読込中...</span>
            </div>
          )}
        </div>

        {/* Tabs */}
        {/* 折り返すと1タブが2行になって縦を食う。横スクロールに逃がす */}
        <div className="max-w-7xl mx-auto px-4 flex gap-1 overflow-x-auto">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`tab-btn whitespace-nowrap shrink-0 ${activeTab === tab.id ? 'tab-btn-active' : 'tab-btn-inactive'}`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      {/* Items load error banner */}
      {itemsError && (
        <div className="max-w-7xl mx-auto px-4 mt-4">
          <div className="card border-red-800 bg-red-900/20 text-red-400 text-sm">
            アイテムデータの取得に失敗しました: {itemsError}
          </div>
        </div>
      )}

      {/* Items loading skeleton */}
      {itemsLoading && (
        <div className="max-w-7xl mx-auto px-4 mt-4">
          <div className="card animate-pulse">
            <div className="h-4 bg-gray-700 rounded w-48 mb-3" />
            <div className="h-10 bg-gray-700 rounded" />
          </div>
        </div>
      )}

      {/* Main content — 全タブを常時マウントし CSS で切り替え（状態を保持するため） */}
      <main className="max-w-7xl mx-auto px-4 py-6">
        <div className={activeTab === 'price' ? '' : 'hidden'}>
          <PriceTab items={items} itemsLoading={itemsLoading} />
        </div>
        <div className={activeTab === 'craft' ? '' : 'hidden'}>
          <CraftTab
            items={items}
            itemsLoading={itemsLoading}
            preselect={craftPreselect}
            onPreselected={() => setCraftPreselect(null)}
          />
        </div>
        <div className={activeTab === 'craftpick' ? '' : 'hidden'}>
          <CraftPickTab items={items} onNavigateToCraft={navigateToCraft} />
        </div>
        <div className={activeTab === 'list' ? '' : 'hidden'}>
          <ItemListScanner items={items} itemsLoading={itemsLoading} onNavigateToCraft={navigateToCraft} />
        </div>
        <div className={activeTab === 'currency' ? '' : 'hidden'}>
          <CurrencyTab items={items} onNavigateToCraft={navigateToCraft} />
        </div>
        <div className={activeTab === 'settings' ? '' : 'hidden'}>
          <SettingsTab />
        </div>
      </main>

      {/* Footer */}
      <footer className="max-w-7xl mx-auto px-4 py-8 text-center text-xs text-gray-600 space-y-1">
        <div>
          価格データ: <a href="https://universalis.app" target="_blank" rel="noopener noreferrer" className="hover:text-gray-400 underline">Universalis</a>
          　アイテムDB: <a href="https://ffxivteamcraft.com" target="_blank" rel="noopener noreferrer" className="hover:text-gray-400 underline">FFXIV Teamcraft</a>
        </div>
        {/* デプロイが反映されているかを目視で確かめるための表示。
            手で書く版数は放置されて嘘になるので、ビルド時に埋めた値をそのまま出す */}
        <div className="text-gray-700" title={`ビルド: ${__BUILD_TIME__}`}>
          build {buildTimeLabel} · {__COMMIT__}
        </div>
      </footer>
    </div>
  )
}
