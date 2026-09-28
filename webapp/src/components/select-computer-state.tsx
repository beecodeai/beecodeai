import { Button } from '@/components/ui'

interface SelectComputerStateProps {
  /** 为什么需要选择电脑（按页面区分文案）。 */
  description: string
  onSelect: () => void
}

/** 已有多台电脑但尚未选择时的空态：给一句说明 + 主动选择入口。 */
export function SelectComputerState({ description, onSelect }: SelectComputerStateProps) {
  return (
    <div className="rounded-2xl bg-background px-6 py-12 text-center shadow-sm">
      <p className="text-base font-medium text-foreground">请选择电脑</p>
      <p className="mt-2 max-w-xs mx-auto text-sm leading-6 text-muted-foreground">{description}</p>
      <Button className="mt-5" size="sm" onClick={onSelect}>
        选择电脑
      </Button>
    </div>
  )
}
