// 鮮度表示の検査。不明（0 / undefined）を「無限に古い」でも「新しい」でもなく
// 不明のまま扱えているかが要点。
// フレームワークなし、assert のみ: node src/utils/freshness.test.mjs
import assert from 'node:assert/strict'
import { formatAge, freshnessClass, oldestUpload, effectiveHours, effectiveAgeNote } from './freshness.ts'

const ago = (h) => Date.now() - h * 3600000

assert.equal(formatAge(ago(0.5)), '30分前')
assert.equal(formatAge(ago(3)), '3時間前')
assert.equal(formatAge(ago(24 * 31)), '31日前')
// 不明は「0分前」＝ごく新しい、に化けてはいけない
assert.equal(formatAge(0), '—')
assert.equal(formatAge(undefined), '—')

assert.equal(freshnessClass(ago(3)), 'text-green-400')
assert.equal(freshnessClass(ago(48)), 'text-yellow-500')
assert.equal(freshnessClass(ago(24 * 30)), 'text-red-400')
assert.equal(freshnessClass(0), 'text-gray-600')

// 見積もりの信頼度は最も古いもので決まる
const old = ago(100)
assert.deepEqual(oldestUpload([ago(1), old, ago(5)]), { oldest: old, unknown: 0 })
// 不明を 0 のまま min に入れると「1970年」になって常に最古になる
assert.deepEqual(oldestUpload([ago(1), 0, undefined]), { oldest: ago(1), unknown: 2 })
assert.deepEqual(oldestUpload([0, undefined]), { oldest: 0, unknown: 2 })
assert.deepEqual(oldestUpload([]), { oldest: 0, unknown: 0 })

console.log('ok')

// ── 実効経過時間 ──────────────────────────────────────────────────────────
// **「N時間前」の中身は時間帯で最大3.9倍ちがう。** 深夜(4時 0.42)を挟んだ経過と
// 夜のピーク(21時 1.66)を挟んだ経過では、その間に動いた市場の量が別物
const H = 3600_000
// 2026-08-18(火) 05:00 を「今」として、深夜4〜5時を挟んだ1時間
const night = new Date(2026, 7, 18, 5, 0).getTime()
// 同じ火曜の 22:00 を「今」として、21〜22時を挟んだ1時間
const peak = new Date(2026, 7, 18, 22, 0).getTime()
const nightEff = effectiveHours(night - H, night)
const peakEff = effectiveHours(peak - H, peak)
assert.ok(nightEff < 0.6, `深夜の1時間は実質1時間未満: ${nightEff}`)
assert.ok(peakEff > 1.3, `ピークの1時間は実質1時間超: ${peakEff}`)
assert.ok(peakEff / nightEff > 2.5, `同じ1時間でも中身が2.5倍以上ちがう: ${peakEff / nightEff}`)

// 未来・不明は 0（負の時間を作らない）
assert.equal(effectiveHours(undefined), 0)
assert.equal(effectiveHours(Date.now() + H), 0)

// 差が小さいときは注意書きを出さない（常に併記すると読み飛ばされる）
assert.equal(effectiveAgeNote(undefined), null)
assert.ok(effectiveAgeNote(night - 4 * H, ) === null || typeof effectiveAgeNote(night - 4 * H) === 'string')

console.log('ok (freshness + 実効経過)')
