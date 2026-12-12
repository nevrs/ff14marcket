export interface ItemHolder {
  retainer: string
  qtyNQ: number
  qtyHQ: number
}

export interface ItemEntry {
  name: string
  qtyNQ: number // 0 = 個数不明
  qtyHQ: number
  // 誰が持っているか。テキスト形式では表現できないので、ブックマークレットや
  // 保存ファイルの JSON から来たときだけ入る。手で編集すると失われる
  holders?: ItemHolder[]
}

// FF14 のアイテム名には HQ 記号（U+E03C）など私用領域の文字が混ざる。
// 残すと HQ 版が NQ とは別名になり、名前→ID の解決に失敗して丸ごと落ちる
const clean = (s: string) => s.replace(/[\uE000-\uF8FF]/g, '').trim()

// HQ 記号そのもの。clean() で落とす**前に**これを見ること。HQ と NQ は同じ ID でも
// 相場が違うので、個数を混ぜると在庫総額が HQ 分まで NQ 価格で計算され、実際より低く出る
export const HQ_MARK = String.fromCharCode(0xe03c)

// Parses item lists pasted from Lodestone (via tools/lodestone-retainer.js) or a ranking page.
// Lodestone: "アイテム名\t189"（個数）
// ランキング:  "アイテム名 アイテム名\t2178件"（名前が2重、件数は所持数ではない）
export function parseItemEntries(input: string): ItemEntry[] {
  const merged = new Map<string, { qtyNQ: number; qtyHQ: number }>()

  for (const raw of input.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('アイテム名')) continue

    const parts = line.split('\t')
    let rawName = parts[0] ?? ''
    let qtyPart = parts[1]?.trim() ?? ''

    // 先頭が連番のみの行は、2列目が名前
    if (/^\d+$/.test(clean(rawName)) && parts.length > 1) {
      rawName = parts[1] ?? ''
      qtyPart = parts[2]?.trim() ?? ''
    }

    const isHQ = rawName.includes(HQ_MARK)
    const namePart = clean(rawName)

    // ランキングページの貼り付けは名前を2回繰り返す。前半と後半が一致するときだけ畳む
    const words = namePart.split(' ')
    const half = Math.floor(words.length / 2)
    let name = namePart
    if (half > 0) {
      const first = words.slice(0, half).join(' ')
      const second = words.slice(half).join(' ')
      if (first === second) name = first
    }
    if (!name) continue

    // 「2178件」のような件数表記は所持数ではないので数えない
    const qty = /^\d+$/.test(qtyPart) ? Number(qtyPart) : 0
    const entry = merged.get(name) ?? { qtyNQ: 0, qtyHQ: 0 }
    if (isHQ) entry.qtyHQ += qty
    else entry.qtyNQ += qty
    merged.set(name, entry)
  }

  return [...merged].map(([name, q]) => ({ name, ...q }))
}

export function resolveItemIds(
  names: string[],
  nameToIdMap: Map<string, number>
): Array<{ name: string; itemId: number | null }> {
  return names.map((name) => ({
    name,
    itemId: nameToIdMap.get(name) ?? null,
  }))
}
