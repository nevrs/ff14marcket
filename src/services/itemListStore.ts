// 拡張子を明示しているのは、このモジュールを Node から素の ESM として読めるようにするため
// （itemListStore.test.mjs）。Node は拡張子なしの相対 import を解決しない。
// tsconfig の allowImportingTsExtensions が有効なので tsc も Vite もこの形を受ける。消さないこと。
import { parseItemEntries, HQ_MARK } from '../utils/parseItemList.ts'
import type { ItemEntry, ItemHolder } from '../utils/parseItemList.ts'

// リスト検索に貼った内容の保存と読み出し。
//
// バックエンドが無いので、置き場所はブラウザとローカルのファイルだけ。
// 在庫データを外に出さずに済むので、この用途にはむしろ都合がよい。
//
// 保存の形は2つある:
//   - localStorage: 生のテキストのまま。表示中のものをそのまま復元するのが目的で、
//     解析を挟むと編集途中の行が消えてしまう
//   - ファイル: 構造化した JSON。HQ/NQ を分けて持てるし、後で差分を取れる

const LIST_KEY = 'ff14_item_list_v1'
const ENTRIES_KEY = 'ff14_item_entries_v1'

export interface Draft {
  text: string
  entries: ItemEntry[] | null
}

// テキストと構造化データの両方を残す。**テキストだけだと持ち主（holders）が
// 表現できず、リロードのたびに所持リテイナーが消える。**
// 逆に構造化データだけにすると、編集途中の行が解析で消えてしまう。
export function loadDraft(): Draft {
  let text = ''
  let entries: ItemEntry[] | null = null
  try {
    text = localStorage.getItem(LIST_KEY) ?? ''
  } catch {
    // ignore
  }
  try {
    const raw = localStorage.getItem(ENTRIES_KEY)
    // 自分で書いたものでも、版が変わっていたり壊れていれば捨てる
    if (raw) entries = parseFile(JSON.parse(raw))
  } catch {
    entries = null
  }
  return { text, entries }
}

export function saveDraft(text: string, entries: ItemEntry[] | null): void {
  try {
    localStorage.setItem(LIST_KEY, text)
    // 片方だけ残すとテキストと持ち主が食い違う。無いときは消す
    if (entries) localStorage.setItem(ENTRIES_KEY, JSON.stringify({ version: 1, entries }))
    else localStorage.removeItem(ENTRIES_KEY)
  } catch {
    // quota exceeded
  }
}

// ── ファイル入出力（純関数。localStorage も DOM も触らない）───────────────

export interface ItemListFile {
  version: 1
  savedAt: string
  scope: string
  entries: ItemEntry[]
}

// entries を受けるのはテキストではなく解析済みの側。テキストは holders を表現できないので、
// ここで parseItemEntries を呼ぶと保存のたびに持ち主が消える
export function toFile(entries: ItemEntry[], scope: string): ItemListFile {
  return { version: 1, savedAt: new Date().toISOString(), scope, entries }
}

/** ブックマークレットからの受け渡し。新しい JSON でも旧来のテキストでも受ける */
export function parseHandoff(raw: string): ItemEntry[] {
  return raw.trimStart().startsWith('{') ? parseFile(JSON.parse(raw)) : parseItemEntries(raw)
}

/**
 * 読み込んだ JSON をテキストに戻す。既存の parseItemEntries がそのまま食える形にして、
 * 解析経路を2本持たない。HQ は記号を復元することで NQ と別に数えられる。
 */
export function toText(entries: ItemEntry[]): string {
  const lines: string[] = []
  for (const e of entries) {
    if (e.qtyNQ > 0) lines.push(`${e.name}\t${e.qtyNQ}`)
    if (e.qtyHQ > 0) lines.push(`${HQ_MARK}${e.name}\t${e.qtyHQ}`)
    if (e.qtyNQ === 0 && e.qtyHQ === 0) lines.push(e.name) // 個数不明はそのまま
  }
  return lines.join('\n')
}

const MAX_ENTRIES = 50000 // リテイナー全部でも 1,300 件程度。桁違いのものは弾く
const MAX_NAME = 200
const MAX_HOLDERS = 100 // リテイナーは最大でも十数体

function parseHolders(raw: unknown, where: string): ItemHolder[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new Error(`${where} の holders が配列ではありません`)
  if (raw.length > MAX_HOLDERS) throw new Error(`${where} の holders が多すぎます`)
  return raw.map((h) => {
    const retainer = (h as ItemHolder)?.retainer
    const qtyNQ = (h as ItemHolder)?.qtyNQ
    const qtyHQ = (h as ItemHolder)?.qtyHQ
    if (typeof retainer !== 'string' || !retainer || retainer.length > MAX_NAME)
      throw new Error(`${where} の holders に不正な retainer があります`)
    if (!Number.isFinite(qtyNQ) || !Number.isFinite(qtyHQ) || qtyNQ < 0 || qtyHQ < 0)
      throw new Error(`${where} の holders（${retainer}）の個数が不正です`)
    return { retainer, qtyNQ, qtyHQ }
  })
}

/**
 * 外部ファイル由来なので信用しない。形が違えば全部捨てる。
 * 壊れた1行を黙って飛ばすと「一部だけ読めた」状態になって原因が分からなくなるため、
 * 部分的な救済はしない。
 */
export function parseFile(raw: unknown): ItemEntry[] {
  if (typeof raw !== 'object' || raw === null) throw new Error('JSON の形式が違います')
  const file = raw as Partial<ItemListFile>
  if (!Array.isArray(file.entries)) throw new Error('entries がありません')
  if (file.entries.length > MAX_ENTRIES) throw new Error(`件数が多すぎます（${file.entries.length}）`)

  return file.entries.map((e, i) => {
    const name = (e as ItemEntry)?.name
    const qtyNQ = (e as ItemEntry)?.qtyNQ
    const qtyHQ = (e as ItemEntry)?.qtyHQ
    if (typeof name !== 'string' || !name || name.length > MAX_NAME)
      throw new Error(`${i + 1} 件目の name が不正です`)
    if (!Number.isFinite(qtyNQ) || !Number.isFinite(qtyHQ) || qtyNQ < 0 || qtyHQ < 0)
      throw new Error(`${i + 1} 件目（${name}）の個数が不正です`)
    const holders = parseHolders((e as ItemEntry)?.holders, `${i + 1} 件目（${name}）`)
    return holders ? { name, qtyNQ, qtyHQ, holders } : { name, qtyNQ, qtyHQ }
  })
}

export function fileName(scope: string): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(
    d.getDate()
  ).padStart(2, '0')}`
  return `ff14-items-${scope}-${stamp}.json`
}
