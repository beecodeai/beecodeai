/**
 * 安装面板顶部的服务器地址行：一个标签 + 一个下拉框。
 *
 * 每个可选项是一个完整 URL；选中只切界面用的那份配置码与命令，不重新请求服务端。
 * 只有一项时不渲染：没有可选项，命令里本来就带着地址。
 */
import { ChevronDown } from 'lucide-react'
import { useRef, useState } from 'react'
import { PickerModal } from '@/components/picker-modal'

interface ServerAddressRowProps {
  /** 可用的服务器地址（完整 URL），顺序即界面顺序。 */
  addresses: string[]
  /** 当前选中的地址。 */
  value: string
  onSelect(url: string): void
}

export function ServerAddressRow({ addresses, value, onSelect }: ServerAddressRowProps) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  if (addresses.length < 2) return null

  return (
    <div className="border-b border-border">
      <div className="flex items-center gap-2 px-4 py-3">
        <span className="shrink-0 text-sm leading-5 text-muted-foreground">服务器地址</span>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`服务器地址 ${value}，点按更换`}
          aria-haspopup="dialog"
          onClick={() => setPickerOpen(true)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left leading-5 transition-colors hover:bg-muted/60 active:bg-muted"
        >
          <span className="text-scroll font-mono text-sm leading-5 text-foreground">{value}</span>
          <ChevronDown size={14} className="shrink-0 text-muted-foreground" />
        </button>
      </div>

      <PickerModal
        visible={pickerOpen}
        title="服务器地址"
        description="选目标电脑能连上的那个地址。"
        items={addresses.map((url) => ({ id: url, label: url }))}
        selectedId={value}
        anchorRef={triggerRef}
        onClose={() => setPickerOpen(false)}
        onSelect={(item) => {
          setPickerOpen(false)
          onSelect(String(item.id))
        }}
      />
    </div>
  )
}
