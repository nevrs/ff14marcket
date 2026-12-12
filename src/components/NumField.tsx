// 数値の入力欄（ラベル + 入力 + 単位）。製作おすすめの各モードの絞り込みで使う
export function NumField(props: {
  label: string
  unit: string
  value: number
  onChange: (v: number) => void
  width?: string
}) {
  return (
    <label className="flex items-center gap-1.5">
      {props.label}
      <input
        type="number"
        min={0}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
        className={`${props.width ?? 'w-16'} bg-gray-900 border border-gray-700 rounded px-1.5 py-0.5 text-right text-gray-200`}
      />
      {props.unit}
    </label>
  )
}
