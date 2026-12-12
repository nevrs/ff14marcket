// Universalis の価格は「今の実価格」ではなく、プラグイン利用者が最後にマーケットを
// 開いた時点の状態。どれだけ古いかはアイテムの人気で大きく変わる（実測: 日次100個以上
// 売れるものは中央値29時間、販売実績なしは560時間）ので、一律の注意書きではなく
// 個別に出す。ここはその表示に必要な最小限の共通部分。

// 何時間前までを信用するかの目安。上記の実測分布に合わせた
const FRESH_HOURS = 24
export const STALE_HOURS = 24 * 7

/** 経過時間（時間）。0 / undefined は不明なので Infinity を返す */
export function ageHours(tsMs: number | undefined): number {
  return tsMs ? (Date.now() - tsMs) / 3600000 : Infinity
}

/** ミリ秒のタイムスタンプ → 「3時間前」。不明は「—」 */
export function formatAge(tsMs: number | undefined): string {
  const h = ageHours(tsMs)
  if (!Number.isFinite(h)) return '—'
  if (h < 1) return `${Math.max(Math.floor(h * 60), 0)}分前`
  if (h < 24) return `${Math.floor(h)}時間前`
  return `${Math.floor(h / 24)}日前`
}

export function freshnessClass(tsMs: number | undefined): string {
  const h = ageHours(tsMs)
  if (!Number.isFinite(h)) return 'text-gray-600'
  return h <= FRESH_HOURS ? 'text-green-400' : h <= STALE_HOURS ? 'text-yellow-500' : 'text-red-400'
}

// ── 実効経過時間 ───────────────────────────────────────────────────────────
//
// **「6時間前」の中身は時間帯で最大3.9倍ちがう。** 深夜4〜8時はほとんど取引が無く、
// 21〜23時は平均の1.5〜1.66倍が通る（実測: 日本4DC・30日・215,443件の取引回数）。
// 同じ「6時間前」でも、深夜を挟んだものはまだ相場が動いていない可能性が高く、
// 夜のピークを挟んだものは既に別の相場になっている。
//
// **値は `node tools/market-rhythm.mjs` の出力をここに貼る。** JSON を import しないのは、
// 検査（`*.test.mjs`）が Node から素の ESM としてこのファイルを読むため——
// JSON の import には import attributes が要り、そこで落ちる。
// パッチや人口分布が変わったら測り直して貼り替える。
//
// **価格そのものの補正には使わないこと。** 実効経過 × 販売数で「最安がもう無いか」を
// 予測するモデルは実測で外れた（入力の販売数と在庫が同じ欠測から作られているため。
// price-calibration.md 参照）。ここで使ってよいのは「鮮度の読み替え」まで。
//
// 測定: 日本4DC / 30日 / 215,443件の取引回数（2026-08-18）
const HOURLY = [
  1.413, 1.12, 0.798, 0.531, 0.424, 0.452, 0.524, 0.611, // 0〜7時
  0.675, 0.777, 0.867, 0.921, 0.929, 1.106, 1.072, 0.998, // 8〜15時
  0.972, 1.163, 1.098, 1.325, 1.406, 1.663, 1.54, 1.615, // 16〜23時
]
const DAILY = [1.35, 1.206, 0.934, 0.915, 0.86, 0.687, 1.047] // 日〜土

/**
 * 経過時間を「その間にどれだけ市場が動いたか」に換算した時間数。
 * 1時間ずつ刻んで、時間帯係数 × 曜日係数 を足す。
 */
export function effectiveHours(tsMs: number | undefined, now = Date.now()): number {
  if (!tsMs || tsMs >= now) return 0
  let sum = 0
  // 極端に古いものを1時間ずつ回すと無駄なので、30日で打ち切る（それ以上は誤差の意味がない）
  const from = Math.max(tsMs, now - 30 * 24 * 3600_000)
  for (let t = from; t < now; t += 3600_000) {
    const d = new Date(t)
    sum += HOURLY[d.getHours()] * DAILY[d.getDay()]
  }
  return sum
}

/**
 * 実時間と実効時間が大きく食い違うときだけ、その旨の短い文を返す。
 * **±25%以内なら何も言わない** —— 常に併記すると読み飛ばされる。
 */
export function effectiveAgeNote(tsMs: number | undefined): string | null {
  const actual = ageHours(tsMs)
  if (!Number.isFinite(actual) || actual < 1) return null
  const eff = effectiveHours(tsMs)
  if (!eff) return null
  const ratio = eff / actual
  if (ratio > 0.75 && ratio < 1.33) return null
  const label = eff < 24 ? `${eff.toFixed(1)}時間` : `${(eff / 24).toFixed(1)}日`
  return ratio < 1
    ? `取引の少ない時間帯を挟んでいるので、実質 ${label}相当の動きしかありません`
    : `取引の多い時間帯を挟んでいるので、実質 ${label}相当は動いています`
}

/**
 * 複数の値を組み合わせた見積もり（クラフトの素材コスト等）の信頼度。
 * **最も古いものが全体を決める**ので、平均や最新ではなく最古を返す。
 * 不明なものは「古い」とは言えないので最古の計算には入れず、件数だけ返す。
 */
export function oldestUpload(times: (number | undefined)[]): {
  oldest: number // 0 = 全部不明
  unknown: number
} {
  const known = times.filter((t): t is number => !!t)
  return {
    oldest: known.length ? Math.min(...known) : 0,
    unknown: times.length - known.length,
  }
}
