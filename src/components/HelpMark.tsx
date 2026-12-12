// 列見出しの横に出す「?」。ホバーで説明を出す。見出しのクリック（並べ替え）を邪魔しない
export function HelpMark({ text }: { text: string }) {
  return (
    <span
      title={text}
      onClick={(e) => e.stopPropagation()}
      className="ml-1 px-1 rounded-full border border-gray-600 text-gray-500 text-[10px] cursor-help align-middle"
    >
      ?
    </span>
  )
}
