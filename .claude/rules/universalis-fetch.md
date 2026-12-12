---
paths:
  - "src/services/universalis.ts"
  - "src/services/cache.ts"
  - "src/hooks/usePrice.ts"
  - "src/components/PricePopup.tsx"
  - "src/components/ScanResultTable.tsx"
  - "src/utils/calculations.ts"
---

# Universalis からの取得・キャッシュ・応答の正規化

（AGENTS.md から分割。上の paths のファイルを触ると自動で読み込まれる）

- **取得範囲は `universalis.ts` の `scope`（`{name, dc}`）が唯一の正本。** ヘッダの
  `WorldSelect` が localStorage 経由で設定する。`name` は価格取得用（ワールド名でも DC 名でもよい）、
  `dc` は `WorldSelect` が選択状態を保つためだけに持っていて、**取得には使っていない**
  （DC 単位でしか受けない API を叩いていたスキャンタブは 2026-08-15 に撤去した）。
  **取得系の関数に範囲を引数で渡さないこと。** 渡せるようにするとタブごとに
  別の範囲を見る事故が起きる（以前 `fetchPricesDC(ids, dc)` がそうなっていた）。
  範囲を変えたら `clearPriceCache()` が要る。価格は範囲ごとに違う。
- **Universalis の応答形は件数で変わる。** 1件なら item を直接返し、複数なら `{ items: {...} }` で返す。
  `fetchBatch` がこの分岐を持つ。新しい取得関数を足す時は必ず同じ分岐を入れる。
- **sessionStorage のキャッシュキーは、データ形が変わったら版数を上げること**
  （`ff14_recipes_v2` の `v2` がそれ。上げ忘れると古い形のキャッシュを読み続けて壊れる）。
- **`fetchPrices`（リスト検索）は aggregated エンドポイントを使う。CurrentlyShown に戻さないこと。**
  `/{world}/{ids}` は1アイテム約90KB を返し、100件では Universalis 側が 10 秒で 504 を返す（実測）。
  `/aggregated/{world}/{ids}` なら同じ100件が 70KB / 2.5秒。公式ドキュメントも
  「個別の出品・売買履歴が要らないなら aggregated を強く推奨」としている。
  代償は **出品数（listingsCount）が返らない**こと。scoring では `-1`＝不明として扱い、表示は `—`。
- **`listingsCount` は全出品数ではない。`listings` パラメータで切り詰めた後の件数が返る**
  （`?listings=5` なら 5、`?listings=100` なら 100、`?listings=0` なら 0）。実測で確認済み。
  対策として **上限に張り付いた値は `-1`（不明）に潰してから返す**（`ScanResultTable.tsx` の
  `listingsOrDash` と、`universalis.ts` の `DETAIL_LISTINGS_CAP`）。上限未満の値だけが実数として信用できるので、
  「出品数 <= 20」のような判定は実数が取れたものにだけ効く。
  この潰しを外すと判定が常に真に戻る。リスト検索側は `?listings=50`（上限。100 は 504）で取り、
  50 は「50以上」として `50+` 表示。
- **CurrentlyShown の `averagePrice*` は生の約定を無加工で平均するので、そのまま使わない。**
  1件の異常な取引で桁が変わる（実測 2026-08-15: ミネラルウォーターで 15,295G。
  同じ履歴100件は 最安3 / 中央値180 / 最高1,000,000 で、その1件が平均を押し上げていた）。
  **対策として取得層の `normalizeCurrentlyShown` が `volumeZonePrice` で出し直す**
  ——外れ値（チャートと同じ `OUTLIER_LOW`/`HIGH`）を落とし、**個数で重み付けした中央値**を採る。
  個数の重みは、1回999個の約定と1個の約定を同じ扱いにしないため（シャード類で3桁違う）。
  標本が3件未満のときだけ API の平均を残す。**標本数の判定は外れ値を落とす前に行うこと**
  （後で数えると、3件中1件が外れ値のときに残り2件の正常な約定まで捨てる）。
  実測の効き: 15,295G → 200G（5件）→ 91G（50件）。出品は 80〜91G に集中していた。
  普通のアイテムでは元の平均とほぼ一致する（42→44 / 41→44 / 125→100）ので、壊れた行だけが直る。
  単品表示は `SINGLE_ITEM_ENTRIES` で標本を広げてある（コストは 34KB→41KB）。
- **`enrich` が CurrentlyShown から取り込んでよいのは `listingsCount` だけ。**
  `{...detail}` で上書きする書き方に戻さないこと。平均価格は上のとおり出し直しているが、
  **集計範囲も窓も違う**ため混ぜれば基準が入れ替わる。
  販売数の単位も両者で違う（個数 / 取引回数）。上書きすると在庫総額もスプレッドも一緒に壊れ、
  しかも enrich の対象は上位30件なので**一番目立つ行だけが壊れる**。aggregated 側を正本にすること。
  なお `PricePopup` は共有キャッシュ経由で aggregated の値を見るため、この不整合が起きると
  「ポップアップと表で同じ項目の数字が違う」形で表面化する。
- **CurrentlyShown は1リクエストあたり10件・直列が上限。** 10件×3本を同時に投げると2本が 504（実測）。
  並列でなくても件数を増やせば落ちる（実測 Meteor / `listings=5&entries=5`: 5件 3.6秒・10件 4.3秒で 200、
  **20件以上は 10 秒で 504**）。`fetchPricesDetailed`（`DETAIL_BATCH_SIZE` = 5）は直列で、
  失敗バッチを捨てて取れた分だけ返す。速度目的で並列化・増量しないこと。
  **504 の応答には CORS ヘッダが付かない**ので、ブラウザ側は status を読めず
  `TypeError: Failed to fetch` になる。この文言が出たら 504 を疑うこと。
- **鮮度は `UniversalisItem.lastUploadTime`（ミリ秒、0 = 不明）に載せて表に出すこと。**
  aggregated は `worldUploadTimes` の最大値、CurrentlyShown は `lastUploadTime` をそのまま使う。
  **取得範囲の中で最も新しい時刻なので「古さの下限」**であって、範囲内の他ワールドはもっと古い。
  行ごとに23日〜3時間とばらつくので、一律の注意書きでは役に立たない。列で出すこと。
- **Universalis に投げる前に `fetchMarketableIds()` で取引不可アイテムを落とすこと。**
  混ぜたまま投げると応答が極端に遅くなる。倉庫の中身には装備・コレクタブル・支給券が大量に混ざる。
  **ただし落とした件数と名前は必ず画面に出すこと**（`ItemListScanner` の `untradable`）。
  装備名は items.json で正常に ID へ解決できるため「ID不明のためスキップ」には出ない。
  黙って落とすと利用者からは取得漏れに見える（実測: リテイナー10体・1,278件を貼って
  「他リテイナー分が取れていない」と誤診された。抽出側は正常だった）。
- **バッチ100件・同時実行3本は Universalis への礼儀としての上限。** 速度目的で上げない。
- 履歴は常に30日分を取得してクライアント側で期間フィルタする（`HISTORY_FETCH_DAYS`）。
  期間を変えても API 呼び出しは増えない。
- **aggregated は 200 でも一部を `failedItems` で返す。** `fetchAggregatedBatch` がその分だけ取り直す
  （実測 2026-12-12: 9,652件中 2,102件が初回に失敗、3回目で0件）。aggregated を直接 `fetch` する
  経路を足さないこと。`tools/` では `steady-premium.mjs` だけが取り直す（他のバッチは取り直さない）。
