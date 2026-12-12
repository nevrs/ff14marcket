// tools/*.js → tools/*.bookmarklet.txt
//
//   node tools/build-bookmarklet.mjs
//
// 手で圧縮すると必ず壊れるので、Vite が持っている esbuild にやらせる。
// `javascript:` はラベル構文として有効だが、未使用ラベルは minify で落ちうるので
// 先に外して後から付け直す。
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'

const HERE = dirname(fileURLToPath(import.meta.url))
const NAMES = ['lodestone-retainer']

for (const name of NAMES) {
  const source = readFileSync(join(HERE, `${name}.js`), 'utf8')
  const start = source.indexOf('javascript:')
  if (start < 0) throw new Error(`${name}: javascript: が見つかりません`)

  const body = source.slice(start + 'javascript:'.length)
  const { code } = await transform(body, { minify: true, target: 'es2020' })

  // ブックマークの URL 欄は1行しか受けない。ただし**改行を削ってはいけない**。
  // esbuild は `"\n"` を「バッククォート内の実際の改行」に縮めるので（2バイト→1バイト）、
  // 削ると文字列の中身が消える。実際 `join("\n")` が `join(``)` になっていて、
  // Lodestone 側のサマリーが全行つながって出ていた。
  // `javascript:` URL はブラウザがパーセントデコードしてから実行するので、逃がせば残る。
  // `%` を先に潰さないと、コード中の `%` が別の文字に化ける
  const oneLine = code
    .trim()
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
  if (/[\r\n]/.test(oneLine)) throw new Error(`${name}: 改行が残っています`)

  const out = join(HERE, `${name}.bookmarklet.txt`)
  writeFileSync(out, 'javascript:' + oneLine + '\n')
  console.log(`${out}\n  ${source.length} → ${oneLine.length} 文字`)
}
