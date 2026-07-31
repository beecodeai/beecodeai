import { ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'

interface ProvisioningHeaderProps {
  title: string
  onBack: () => void
  backDisabled?: boolean
  rightAction?: React.ReactNode
}

export function ProvisioningHeader({
  title,
  onBack,
  backDisabled = false,
  rightAction,
}: ProvisioningHeaderProps) {
  return (
    <header className="grid min-h-14 shrink-0 grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] items-center border-b border-border bg-background px-2">
      <Button
        variant="ghost"
        size="icon"
        aria-label="返回"
        disabled={backDisabled}
        onClick={onBack}
      >
        <ChevronLeft aria-hidden="true" size={22} />
      </Button>
      <h1 className="truncate text-center text-[17px] font-semibold">{title}</h1>
      <div className="flex justify-end">{rightAction}</div>
    </header>
  )
}
