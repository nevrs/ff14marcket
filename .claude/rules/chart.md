---
paths:
  - "src/components/CombinedPriceChart.tsx"
  - "src/components/PriceTab.tsx"
  - "src/utils/calculations.ts"
  - "src/components/ScanResultTable.tsx"
---

# チャートと「直近売買」

（AGENTS.md から分割。上の paths のファイルを触ると自動で読み込まれる）

- チャートは外れ値（1G の贈与、極端な投げ売り）を意図的に除外している。「データが欠けている」ではない。
  **境目は `calculations.ts` の `OUTLIER_LOW` / `OUTLIER_HIGH` が唯一の正本**で、チャートと
  表の「直近売買」の両方が使う。片方だけ変えると「チャートには出ないのに表には出る」ずれ方をする。
- **「直近売買」の価格は1件だけの標本。** 平均との差を百分率で出しているが、外れ値がそのまま入る
  （実測: ミネラルウォーターの直近約定が 1,000,000G。平均119G に対して +843343%）。
  上の境目を外れたものは百分率を出さず「外れ値」と表示する。この潰しを外すと、
  1件の異常な取引が相場の変化に見える。
  **比較する平均は NQ / HQ を合わせること。** `recentPurchase` は NQ が無いと HQ に落ちるので、
  `lastSaleHQ` を見て分母を選ぶ。混ぜると無意味な比率になる。
