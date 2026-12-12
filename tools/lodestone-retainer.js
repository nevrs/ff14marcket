// Lodestone のリテイナー所持品を全リテイナー分まとめて抜き、ff14marcket で開くブックマークレット。
//
// 使い方:
//   1. Lodestone にログインし、リテイナーの「所持品」ページを開く
//      (https://jp.finalfantasyxiv.com/lodestone/character/<charId>/retainer/<retainerId>/baggage/)
//   2. このブックマークレットを実行 → 全リテイナーを巡回し、ff14marcket が新しいタブで開いて検索まで走る
//
// 同一オリジンの fetch なのでログインセッションの Cookie がそのまま効き、CORS も起きない。
// 逆に言えば Lodestone のページ上でしか動かない。
//
// ── リテイナー名の取り方（重要）─────────────────────────────────────────
// **サイドバーのリンクテキストから引いてはいけない。** 現在開いているリテイナーだけは
// 言語切替（日本語 / English (UK) / …）とマーケット・ベンチャーのリンクが同じ hash を持つため、
// 素直に hash→テキストで引くと「日本語」が名前になる（実測）。しかも全部 `/` で終わるので
// URL でも区別できない。
// 各 baggage ページの **最初の h3** がそのページのリテイナー名なので、そちらを使う。
// ページごとに fetch する構造なので、これで全員分が同じ手順で取れる。
//
// ── 受け渡し ────────────────────────────────────────────────────────────
// URL の hash に JSON を載せる（アプリの保存ファイルと同じ形式なので、解析経路が1本で済む）。
// 実測で 45.6 万文字の hash が 1,276 件を無損失で往復するのを確認済み（持ち主つき）。
// それでも上限に近づく場合だけ JSON ファイルとして落とし、アプリの「ファイルから読込」に回す。
//
// ── minify ──────────────────────────────────────────────────────────────
//   node tools/build-bookmarklet.mjs   → lodestone-retainer.bookmarklet.txt

javascript: (async () => {
  const APP = 'https://ff14marcket.vercel.app/'
  const HQ = String.fromCharCode(0xe03c)
  // ソースに不可視文字を埋めないよう、範囲は文字列から組み立てる
  const PUA = new RegExp('[\uE000-\uF8FF]', 'g')
  const MAX_URL = 1800000 // Chrome の URL 上限は約 2MB

  if (!/^\/lodestone\/character\/\d+\/retainer\//.test(location.pathname)) {
    alert('リテイナーの所持品ページで実行してください')
    return
  }

  // リテイナーの URL を正規化して集める。リンクは /baggage/ で終わるとは限らない
  const urls = [
    ...new Set(
      [...document.querySelectorAll('a[href*="/retainer/"]')]
        .map((a) => a.getAttribute('href'))
        .filter((h) => h && h.startsWith('/'))
        .map((h) => (h.match(/^\/lodestone\/character\/\d+\/retainer\/[^/]+\//) || [])[0])
        .filter(Boolean)
        .map((base) => base + 'baggage/')
    ),
  ]
  if (!urls.length) {
    alert('リテイナーが見つかりませんでした')
    return
  }

  const byName = new Map() // アイテム名 → { qtyNQ, qtyHQ, holders: Map<リテイナー名, {qtyNQ,qtyHQ}> }
  const pua = new Map() // 私用領域の文字 → 出現数。HQ 記号の正体を確かめるため
  const perRetainer = []

  for (const url of urls) {
    // ponytail: 逐次取得。リテイナーは高々十数体なので並列化しない（Lodestone への礼儀）
    const doc = new DOMParser().parseFromString(await (await fetch(url)).text(), 'text/html')
    const retainer = (doc.querySelector('h3')?.textContent || '').trim() || url.split('/')[5]
    let rows = 0

    for (const li of doc.querySelectorAll('li.sys_item_row')) {
      const raw = (li.querySelector('.db-tooltip__item__name')?.textContent || '').trim()
      if (!raw) continue

      for (const ch of raw) {
        const c = ch.codePointAt(0)
        if (c >= 0xe000 && c <= 0xf8ff) pua.set(c, (pua.get(c) || 0) + 1)
      }

      const isHQ = raw.includes(HQ)
      // 記号を残すと HQ 版が NQ と別名になり、名前→ID の解決に失敗して丸ごと落ちる
      const name = raw.replace(PUA, '').trim()
      if (!name) continue

      const qty = Number(li.dataset.stack) || 1
      const e = byName.get(name) || { qtyNQ: 0, qtyHQ: 0, holders: new Map() }
      const h = e.holders.get(retainer) || { qtyNQ: 0, qtyHQ: 0 }
      if (isHQ) {
        e.qtyHQ += qty
        h.qtyHQ += qty
      } else {
        e.qtyNQ += qty
        h.qtyNQ += qty
      }
      e.holders.set(retainer, h)
      byName.set(name, e)
      rows++
    }
    perRetainer.push(`  ${retainer}: ${rows} 件`)
  }

  const entries = [...byName].map(([name, e]) => ({
    name,
    qtyNQ: e.qtyNQ,
    qtyHQ: e.qtyHQ,
    holders: [...e.holders].map(([retainer, q]) => ({ retainer, qtyNQ: q.qtyNQ, qtyHQ: q.qtyHQ })),
  }))
  const json = JSON.stringify({
    version: 1,
    savedAt: new Date().toISOString(),
    scope: '',
    entries,
  })
  const link = APP + '#retainer=' + encodeURIComponent(json)

  // HQ 記号がそもそも名前に含まれるのかを実データで確かめるための出力。
  // U+E03C が 0 件なら、HQ は名前のテキストには現れていない（別の手段が要る）
  const puaLines = [...pua]
    .sort((a, b) => b[1] - a[1])
    .map(([c, n]) => `  U+${c.toString(16).toUpperCase()} : ${n} 件${c === 0xe03c ? '  ← HQ 記号' : ''}`)

  const summary = [
    `リテイナー ${urls.length} 体 / ユニーク ${entries.length} 件`,
    `HQ 判定された件数: ${entries.filter((e) => e.qtyHQ > 0).length}`,
    '',
    '=== リテイナー別 ===',
    ...perRetainer,
    '',
    '=== 名前に含まれていた私用領域の文字 ===',
    ...(puaLines.length ? puaLines : ['  なし']),
    '',
    `JSON ${json.length} 文字 / URL ${link.length} 文字`,
  ].join('\n')

  const box = document.createElement('textarea')
  box.value = summary
  box.style.cssText =
    'position:fixed;z-index:2147483647;top:5%;left:5%;width:90%;height:70%;font:12px/1.5 monospace;padding:12px;background:#111;color:#eee;border:2px solid #888'
  document.body.append(box)
  box.focus()
  box.select()

  if (link.length <= MAX_URL) {
    open(link)
  } else {
    // URL に載らない量。ファイルにしてアプリの「ファイルから読込」に回す
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
    a.download = 'ff14-retainer.json'
    a.click()
    URL.revokeObjectURL(a.href)
    alert('データが大きいので JSON ファイルとして保存しました。\nff14marcket の「ファイルから読込」で開いてください。')
  }
})()
