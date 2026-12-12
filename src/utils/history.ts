// 約定履歴 API（Universalis の `/history`）に頼む件数の上限。**1か所に置く**: 取得する側（`services/universalis.ts`、
// `tools/steady-premium.mjs`）と、この上限に達した品を見分ける側（`utils/surge.ts`）が同じ値でないと、
// 片方だけ変えたときに「上限で切れた品」の判定が黙って外れる。
// 上限は品質（NQ / HQ）を分けずに掛かる。達した品は、古い側が欠けている。
export const HISTORY_ENTRY_CAP = 5000
