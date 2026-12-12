import { useEffect, useRef, useState } from 'react'
import { WorldSelect } from './WorldSelect'
import { fetchWorldTree, getScope } from '../services/universalis'
import type { WorldTree } from '../services/universalis'
import { getHomeWorld, setHomeWorld } from '../services/marketshare'
import { loadObservations, clearObservations } from '../services/observationStore'
// ビルド成果物をそのまま埋め込む（`node tools/build-bookmarklet.mjs` が作る）。
// 手で貼り直すと必ず古くなるので、実物を1本だけ持つ
import bookmarkletRaw from '../../tools/lodestone-retainer.bookmarklet.txt?raw'

const bookmarklet = bookmarkletRaw.trim()

export function SettingsTab() {
  const scope = getScope()
  const link = useRef<HTMLAnchorElement>(null)
  const [copied, setCopied] = useState(false)
  const [home, setHome] = useState(getHomeWorld)
  const [tree, setTree] = useState<WorldTree | null>(null)
  const [obsCount, setObsCount] = useState(() => loadObservations().size)

  useEffect(() => {
    fetchWorldTree().then(setTree, () => setTree(null))
  }, [])

  // React は `javascript:` の href を警告し、将来ブロックすると予告している。
  // 属性を直接置けば警告も出ないし、ブックマークバーへのドラッグも効く
  useEffect(() => {
    link.current?.setAttribute('href', bookmarklet)
  }, [])

  async function copy() {
    try {
      await navigator.clipboard.writeText(bookmarklet)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // クリップボードが使えない環境（http 直開き等）では手で拾ってもらう
      const box = document.getElementById('bookmarklet-src') as HTMLTextAreaElement | null
      box?.select()
    }
  }

  return (
    <div className="space-y-4">
      {/* 何ができるかの一覧。仕様は書かない——各タブの列見出しの「?」が詳しい */}
      <div className="card space-y-3">
        <h2 className="text-sm font-bold text-gray-200">このアプリでできること</h2>
        <dl className="text-xs text-gray-400 leading-relaxed space-y-2">
          <div>
            <dt className="text-gray-200">素材価格</dt>
            <dd>アイテム1つを調べる。価格推移のチャートと、直近の売買・出品の状況が出る。</dd>
          </div>
          <div>
            <dt className="text-gray-200">クラフト収益</dt>
            <dd>レシピの材料費と売値を突き合わせて、作って売った場合の利益を出す。</dd>
          </div>
          <div>
            <dt className="text-gray-200">リスト検索</dt>
            <dd>
              アイテム名をまとめて貼って一括で調べる。リテイナーの中身の売り時判定が主な用途。
              見方は4つ（隠れ良品 / 売り時 / 大量売り / 売却おすすめ）で、
              リストに所持数があれば「売却おすすめ」＝1日あたり何ギル回収できるか順に並ぶ。
              ブックマークレットでリテイナーの中身をまるごと持ち込めるほか、
              「取引高から取り込む」で今よく売れているアイテムを相場全体から引いてくることもできる。
              リストはファイルに保存でき、入力欄の内容はこの端末に自動保存される。
            </dd>
          </div>
          <div>
            <dt className="text-gray-200">通貨レート</dt>
            <dd>
              ギル以外の通貨（各種スクリップ、トークン等）の交換品を、通貨1あたり何ギルになるかで並べる。
              手持ちの通貨を何に換えるのが得かを見るためのもの。
            </dd>
          </div>
        </dl>
        <p className="text-xs text-gray-500 leading-relaxed">
          価格は Universalis のデータで、ゲームから直接読んだものではありません。
          プラグインを入れた利用者が最後にマーケットを開いた時点の状態が集まったもので、
          <span className="text-gray-300">今この瞬間の価格ではありません</span>。
          どれだけ古いかは表の「情報の鮮度」列に出ます。
          表の列見出しの「?」に、その列の意味と注意点が書いてあります。
        </p>
      </div>

      <div className="card space-y-3">
        <h2 className="text-sm font-bold text-gray-200">価格の取得範囲</h2>
        <div className="flex items-center gap-3 flex-wrap">
          <WorldSelect />
          <span className="text-xs text-gray-500">現在: {scope.name}</span>
        </div>
        <p className="text-xs text-gray-500 leading-relaxed">
          全てのタブがこの範囲の価格を見る。DC 全体か、その中の1ワールドを選ぶ。
          切り替えるとキャッシュを捨ててページを読み直す。
        </p>
      </div>

      <div className="card space-y-3">
        <h2 className="text-sm font-bold text-gray-200">ホームワールド</h2>
        <select
          value={home}
          onChange={(e) => {
            setHome(e.target.value)
            setHomeWorld(e.target.value)
          }}
          className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200 focus:outline-none focus:border-blue-500"
        >
          <option value="">（未設定）</option>
          {tree?.dcs.map((d) => (
            <optgroup key={d.name} label={`${d.region} / ${d.name}`}>
              {d.worlds
                .map((id) => tree.worldNames.get(id))
                .filter((n): n is string => Boolean(n))
                .sort((a, b) => a.localeCompare(b))
                .map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        <p className="text-xs text-gray-500 leading-relaxed">
          リスト検索の「取引高から取り込む」が使う。Saddlebag はワールド単位でしか受けない（DC 名は 400）ので、
          上の取得範囲とは別に持つ。DC 全体で価格を見ながら母集団は自分のワールドから取る、が普通の使い方。
        </p>
      </div>

      {/* 手入力は消せる場所が要る。持ち主に見えない保存データは、いつか古い前提のまま効く */}
      <div className="card space-y-3">
        <h2 className="text-sm font-bold text-gray-200">自分で入力した価格</h2>
        {obsCount === 0 ? (
          <p className="text-xs text-gray-500 leading-relaxed">
            まだありません。クラフト収益タブで素材の単価を書き換えると、
            入力した時刻とワールドを添えてこの端末に残ります。
          </p>
        ) : (
          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-xs text-gray-300">{obsCount} 件を保存中</span>
            <button
              onClick={() => { clearObservations(); setObsCount(0) }}
              className="px-3 py-1.5 bg-gray-700 hover:bg-gray-600 text-gray-200 text-xs rounded transition-colors"
            >
              すべて削除
            </button>
          </div>
        )}
        <p className="text-xs text-gray-500 leading-relaxed">
          ゲーム内で見た実際の価格です。Universalis の値は
          <strong className="text-gray-400">すべて推定</strong>（プラグイン利用者が最後に板を開いた
          時点のもの）なので、実物を見たならそちらが正解になります。
          <strong className="text-gray-400">取得値を上書きはしません</strong>——
          入力値と取得値を並べて出し、どちらの数字か分かるようにしています。
          価格は古くなるので、入力にも時刻が刻まれます。
        </p>
      </div>

      <div className="card space-y-3">
        <h2 className="text-sm font-bold text-gray-200">リテイナー抽出ブックマークレット</h2>
        <p className="text-xs text-gray-400 leading-relaxed">
          リテイナー所持品の一覧をマーケット検索し、価格などの調査を実行可能にします。
          使い方は以下の通り。
        </p>
        <div className="flex items-center gap-2 flex-wrap">
          <a
            ref={link}
            draggable
            onClick={(e) => e.preventDefault()}
            className="px-3 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded cursor-grab select-none"
            title="ブックマークバーへドラッグして登録"
          >
            ⚔ FF14 リテイナー抽出
          </a>
          <button
            onClick={copy}
            className="px-3 py-2 bg-gray-700 hover:bg-gray-600 text-gray-200 text-sm rounded transition-colors"
          >
            {copied ? 'コピーしました' : 'URL をコピー'}
          </button>
          <span className="text-xs text-gray-500">{bookmarklet.length.toLocaleString()} 文字</span>
        </div>
        <ol className="text-xs text-gray-500 leading-relaxed list-decimal list-inside space-y-1">
          <li>上のボタンをブックマークバーへドラッグ（またはコピーして、新規ブックマークの URL 欄に貼る）</li>
          <li>Lodestone にログインし、リテイナーの「所持品」ページを開く</li>
          <li>登録したブックマークを実行 → 全リテイナーを巡回して、このアプリの「リスト検索」が開く</li>
        </ol>
        <p className="text-xs text-gray-600 leading-relaxed">
          所持品は「ゲーム内で最後にそのリテイナーを開いた時点」のもの。最新の在庫が要るなら、
          先にゲーム内で各リテイナーを開いてから実行すること。
          データが大きすぎる時は JSON ファイルとして落ちるので「ファイルから読込」で開く。
          {/* 送信先はブックマークレット側に固定（本番 URL）。ローカルの dev サーバには飛ばない */}
        </p>
        <textarea
          id="bookmarklet-src"
          readOnly
          value={bookmarklet}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full h-16 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-[10px] text-gray-500 font-mono resize-none"
        />
      </div>
    </div>
  )
}
