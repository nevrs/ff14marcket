# ff14marcket

FF14 のマーケットボード価格ツール。Universalis API から価格・取引履歴を取り、価格推移チャート・
製作利益計算・保有リストの売却判定を出す React SPA。個人利用。

## 構成

Vite + React 18 + TypeScript + Tailwind + recharts。バックエンドなし、全てブラウザで完結する。
（例外に見えるもの: 「安定・高利益」の共有データは GitHub Actions が毎日つくった静的ファイルを読むだけで、
サーバーも DB も無い。下の `steadySnapshot.ts` と DESIGN.md「共有データ」）

- `src/services/universalis.ts` — Universalis API アクセス層。**Universalis を叩くのはここだけ。**
- `src/services/marketshare.ts` — Saddlebag の marketshare（相場全体の母集団）。
  **Universalis 以外の外部 API を叩くのはここだけ。** リスト検索の「取引高から取り込む」と、急上昇の候補選び
  （`fetchMarketshareStats`。期間は24時間と7日）が使う。
  ホームワールド（`ff14_home_world_v1`）もここが持つ。**価格の取得範囲とは別の設定にすること** —
  marketshare はワールド単位でしか受けず DC 名は 400 になるので、
  DC 全体で価格を見ながら母集団は自分のワールドから取る、が普通の使い方になる
- `src/services/steadySnapshot.ts` — 「安定・高利益」の共有データ（`data` ブランチの JSON）を読む。
  共有データの置き場（GitHub の `data` ブランチ）を読むのはここだけ。形が違えば捨てる（`parseSnapshot`）
- `src/services/cache.ts` — キャッシュ層（価格＝インメモリ / items・recipes＝sessionStorage）
- `src/services/itemListStore.ts` — リスト検索の入力の保存。入力欄は localStorage に自動保存し、
  ファイル入出力は構造化 JSON（HQ/NQ の個数を分けて持つ）。検査: `node src/services/itemListStore.test.mjs`
- 製作おすすめタブ（`src/components/CraftPickTab.tsx` / `src/utils/craftPick.ts`）— 取引高ランキング
  （上の marketshare）のうち製作できる品を、日次利益順に並べる。候補だけ marketshare から取り、
  価格と利益は Universalis から取り直す。罠は `.claude/rules/craft-pick.md`
- 製作おすすめタブの2つ目のモード「安定・高利益」（`src/components/SteadyPickPanel.tsx` / `src/utils/steadyPick.ts`）—
  全製作品を、ホームの約定履歴30日（売れた日数・買い手の広がり・価格の揃い）で判定する。毎日 GitHub Actions が
  回した結果（共有データ）を読むか、端末で自分で取得する。罠は `.claude/rules/craft-pick.md`
- 製作おすすめタブの3つ目のモード「急上昇」（`src/components/SurgePanel.tsx` / `src/utils/surge.ts`）— 直近2日の取引が普段より
  急に増えた品を、任意の時点で探す（パッチ直後の新アイテム・価格の動き用）。**撤去したスキャンタブの復活ではない**
  （母集団は実際の販売数で選ぶ marketshare）。短期の動きでおすすめではない。DESIGN.md「急上昇」
- `src/hooks/*` — データ取得と状態。`src/components/*` — UI。`src/utils/*` — 計算・スコアリング・パース
- `tools/*.mjs` — アプリ外のバッチ群（通貨・収集品の抽出、craftprofit、craft-pool、craftable-share、
  market-rhythm、world-spread、stable-items、steady-premium）。詳細と罠は `.claude/rules/tools.md`（tools/ を触ると読み込まれる）
- `tools/lodestone-retainer.js` — Lodestone のリテイナー所持品を抜くブックマークレット。詳細は `.claude/rules/bookmarklet.md`

## 実行方法

```
npm install
npm run dev      # http://localhost:5173
npm run build
```

## 固有の罠

ファイル別の罠は `.claude/rules/*.md` に分けてある（`paths:` のファイルを触ると自動で読み込まれる）。
ここに残すのは、どのファイルを触るときにも効くものだけ。

- **スキャンタブは 2026-08-15 に撤去した。復活させないこと。** 候補にしていた
  `most-recently-updated` は「その DC で今いちばん活発な銘柄」で、出品数は実測 33〜100 件。
  出品の少なさを条件にする判定はこの母集団では通らず、残った「大量売り」も
  **売却に使える銘柄がほとんど出なかった**（利用者の実使用での判断）。
  トレンドを見る用途はリスト検索の「取引高から取り込む」（Saddlebag の marketshare）が置き換える。
  こちらは閲覧数ではなく実売で並び、母集団としての的中率も高い（DESIGN.md 参照）。
- **Universalis の価格は「実際の現在価格」ではない。** ゲームから直接読めるものではなく、
  マーケット情報送信プラグインを入れた利用者が**最後にマーケットを開いた時点の状態**が集まっている。
  実態を見るにはゲーム内か公式のサポートアプリを見るしかない。したがって
  **「今この瞬間の在庫と価格」を前提にする機能（他ワールドで仕入れて売るセドリ等）は成立しない。**
  実測（2026-08-15）: 価格差の大きい候補10件の最安ワールドは 21時間〜31.7日前のデータで、
  1時間以内のものは皆無。全体でも 82% が24時間超。
  **鮮度はアイテムの人気に強く依存する。** 無作為200件で、日次100個以上売れるものは中央値29時間、
  販売実績なしのものは560時間（23日）。**79%はDC全体で販売実績ゼロ。**
  裏を返すと**「需要の高い大量消費アイテム」の需要は十分な精度で測れている**
  （ファイアクリスタルは単一ワールドで7日間に214件、約定間隔の中央値6.3分）。
  精度が高いのは多くの人が見ているからで、そこは競合も多く価格差が均されている。
  **精度と旨味が逆相関している**ので、仕入れ側より在庫側（売却おすすめ）に賭けるのが筋。
- **ゲーム内の実売価格が届いたら `price-calibration.md` に足す。** 利用者が随時送ってくる。
  Universalis 由来の値は全部推定なので、**実測がアプリの正しさを測る唯一の物差し**になる。
  1件で基準を動かさず、同じ向きのズレが積み上がってから動かすこと。
- **外部から持ち込むのは「何を見るか」（母集団）だけ。価格・販売数・鮮度はアプリが
  Universalis から取り直す。** 二重の出所を混ぜると、表示中の数字がどちらのものか分からなくなる。
  marketshare は価格も販売数も返ってくるが、`toEntries` が渡すのはアイテム名だけにしてある。

## デプロイ

**デプロイが反映されたかはフッタで見る。** `build 2026/08/15 18:35 · 6190870` の形で
ビルド時刻（見る人のローカル時刻）と短縮コミットが出る。`vite.config.ts` の `define` が
`__BUILD_TIME__` / `__COMMIT__` を埋める。コミットは Vercel の `VERCEL_GIT_COMMIT_SHA`、
無ければ `git rev-parse`、それも無ければ `local`。
**手で書く版数を復活させないこと** —— 実際に package.json が `0.1.0` のままフッタだけ
`v0.4.0` になっていて、どちらも当てにならなかった。

**公開先は Vercel だけ**（`ff14marcket.vercel.app`）。`vercel.json` が SPA rewrites を持つ。
`.vercel` は gitignore でローカルリンクのみ。`vite.config.ts` の `base: '/'` はこれに合っている。

GitHub Pages 経路は 2026-08-14 に撤去した（経緯と復活させる場合の手順は DESIGN.md）。
