---
paths:
  - "tools/**"
---

# tools/ のバッチ（アプリ外）

（AGENTS.md から分割。上の paths のファイルを触ると自動で読み込まれる）

- `tools/currency-trades.mjs` — Teamcraft の `shops.json`（9MB）から「非ギル通貨で買えて売却できる
  交換」だけを抜いて `src/data/currency-trades.json`（61KB）を作る。**出力はリポジトリに同梱**
  （gitignore しない）。パッチで交換品が変わったら回し直す。`--selftest` あり。
  **何を「通貨」と認めるかもここが決める**（アプリ側は選択肢を出すだけ）。
  支払いに使われる物は shops.json では全部通貨の位置に現れるので、2つ落とす:
  **売買できる物**（通貨は稼ぐものであって買うものではない。アルジクラベンダー等38種）と、
  **交換先が1つしかない物**（生漆・ミラージュプリズム等134種）。規則ですり抜ける4種
  （火竜の鱗等）は `NOT_CURRENCY` で名指し。実測で 266種 → 117種。
  交換先の条件の代償として、売れる交換品が1つだけの本物の通貨（アナンタ魔金錫貨等）も落ちる
- `tools/collectables.mjs` — Teamcraft の `collectables.json` + `recipes.json`（13MB）から
  「収集品を納品してクラフタースクリップを得る」ぶんだけを抜いて
  `src/data/collectable-crafts.json`（15KB / 224件）を作る。**出力はリポジトリに同梱**。
  通貨レートタブの「作り方」（1枚あたりの原価）が使う。`--selftest` あり。
  **実行時に recipes.json を取らないこと** — 13MB を通貨タブを開くたびに落とすことになる。
  対象通貨は `SCRIP_CURRENCIES`（紫貨・橙貨）が正本。蒼天街振興券等を足すならここに1行
- `tools/craftprofit.mjs` — Saddlebag の craftsim から「今作って売ると儲かるレシピ」を取るバッチ
  （アプリ外）。`node tools/craftprofit.mjs <ホームワールド名>`。週あたり利益（1回利益 × 週販売数）
  で並べる。**`revenue_home_min_listing` は未出品だと `999999999` を返す番兵**なので実売の
  中央値を使うこと。`--selftest` あり。
  **同じ完成品を別レシピとして複数行返す**（上位400行に25品）。1品1行にしてから数えること。
  **`soldPerWeek` はホームワールドの数字ではなく地域全体に近い**（ホームの14〜39倍、地域の0.9倍）。
  `fetchCraftsim` / `rank` は他のバッチから import できる（直接実行のときだけ CLI が動く）。
  検索条件の正本は `fetchCraftsim`
- `tools/craftable-share.mjs` — 取引高ランキングの上位に製作品がどれだけ残るかを測るバッチ（アプリ外）。
  `node tools/craftable-share.mjs [ワールド名...]`。条件を緩めても行数が増えないこと（約200件が上限）の根拠。
  `APP`（アプリと同じ条件）/ `fetchRows` / `loadRecipes` は import できる。`--selftest` あり。
  レシピは `tools/.cache/recipes.json`（13MB、gitignore 済み）にキャッシュする
- `tools/craft-pool.mjs` — 製作おすすめの母集団を比べる測定バッチ（アプリ外）。
  `node tools/craft-pool.mjs [--top N] [ワールド名...]`。取引高ランキングの製作品（A）と craftsim 上位N件（B）を、
  **アプリと同じ `evaluateCraft`（`src/utils/craftPick.ts`）で**再計算して件数・重なり・日次利益の上位を出す。
  評価ロジックはここに写さない（二重に持つと測定とアプリの数字がずれる）。
  craftsim を見送った根拠（DESIGN.md）はこの出力。Universalis の 504 は2回まで取り直す。`--selftest` あり
- `tools/market-rhythm.mjs` — 時間帯・曜日で取引がどれだけ増減するかの係数を測るバッチ（アプリ外）。
  `node tools/market-rhythm.mjs [DC名...]`。既定は日本4DC。**個数ではなく取引回数で数える**
  （個数だとクリスタルの大口1件が時間帯ひとつを支配する。実測で確認済み）。`--selftest` あり。
  用途は「N時間前」を「実効経過（その間にどれだけ市場が動いたか）」に直すこと
- `tools/world-spread.mjs` — 「ワールド別の安さはどれだけ持続するか」を測るバッチ（アプリ外）。
  `node tools/world-spread.mjs [DC名...] [件数]`。既定は日本4DC・無作為200件。
  **無作為抽出で測ること**——取引の厚いアイテムに絞ると母集団が別物になる（0.39 対 0.365）。
  `src/utils/worldPrices.ts` の `DISCOUNT_RETENTION` の根拠。`--selftest` あり
- `tools/stable-items.mjs` — 長期間ずっと売買が成立しているアイテムを探すバッチ（アプリ外）。
  履歴は1件で 1〜10MB / 2〜10秒かかり全件走査は約65GB・23時間になるので、
  aggregated で絞ってから履歴を取る2段構え。`--selftest` あり。`tools/.cache/` は gitignore
- `tools/steady-premium.mjs` — 値段が高く、価格が揃い、いろいろな人に買われ続ける製作品を探すバッチ（アプリ外）。
  `node tools/steady-premium.mjs [--top N] [--min-price G] [--eye-lv N] [ワールド名]`。`--selftest` あり。
  動機はハイランドブーツ（IL1・原価約5,000G・売値約43,000G）。7日では「買い手12人・価格ほぼ一定」に見えたが、
  30日では売れた日が5日で直近3日に固まっていた（そのため売れた日数を判定に入れた）。
  **判定は `src/utils/steadyPick.ts` が正本**（製作おすすめの「安定・高利益」と同じ関数。ここに写さない）。
  **見た目で買われているかは約定から分からない**ので、観測できる形（買い手の人数と偏り・売れた日数・
  価格の揃い・直近の崩れ）で絞る。★（見た目候補）は「IL が低く素材にならない」だけの推定。
  **売れ行きは `world` 階層のものだけ数える**（aggregated は板に売れ行きが無いと DC・地域の値を黙って返す。
  実測 2026-12-12: 候補152品のうち Ramuh の値だったのは7品）。aggregated は 200 でも `failedItems` を返すので取り直す。
  素材は価格が空で返ることがあり（`failedItems` に入らない）、空のものだけ取り直す。
  HQ の行はレシピLvが `--eye-lv`（既定90）以下なら匠の早業で品質が最大になるので NQ 素材で見る。
  判定値は `RULES` が正本。出力は `tools/.out/steady-premium-<world>.json`（gitignore 済み）。
  **`--snapshot-dir <dir>` で共有データ（`steady-<ワールド>.json`）を書く**（GitHub Actions が毎日回す。
  `.github/workflows/steady-data.yml`）。`RULES` を掛ける前の行で、`collect()` が画面（SteadyPickPanel）と同じ手順
  （先頭のレシピ → 職人の品だけ → ホームの板で足切り → 素材 → 約定履歴30日）を踏む。書く前に `checkSnapshot` が
  取得の欠けを検査し、通らなければ書かずに exit 1（前日のファイルを上書きしない）。
  共有データの足切りは既定のままで、`--min-price` 等との併用は拒否する（アプリが前提にする母集団が変わる）。
  **タイムアウトや取得の失敗で履歴が欠ける日がある**ので、検査の閾値（`GUARD`）は実測（Ramuh 2026-12-12: 1段目 338・427行）の、1段目で約3割・行で約1割に置いてある
