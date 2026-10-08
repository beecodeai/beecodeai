import { ArrowLeft } from 'lucide-react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'

interface PageHeaderProps {
  title: string
  backButton?: boolean | string
  backButtonReplace?: boolean
  beforeBack?: () => Promise<boolean>
  rightAction?: React.ReactNode
  className?: string
}

export function PageHeader({
  title,
  backButton,
  backButtonReplace,
  beforeBack,
  rightAction,
  className,
}: PageHeaderProps) {
  const navigate = useNavigate()

  const handleBack = async () => {
    if (beforeBack && !(await beforeBack())) return
    if (typeof backButton === 'string') {
      if (backButtonReplace) navigate(backButton, { replace: true })
      else navigate(backButton)
    } else {
      navigate(-1)
    }
  }

  return (
    <header
      className={cn(
        'flex items-center gap-3 px-4 py-3 border-b border-border shrink-0 bg-background',
        className,
      )}
    >
      {backButton && (
        <Button variant="ghost" size="icon" aria-label="返回" onClick={() => void handleBack()}>
          <ArrowLeft size={20} />
        </Button>
      )}
      <h1 className="min-w-0 text-scroll text-lg font-bold text-foreground">{title}</h1>
      {rightAction && <div className="ml-auto">{rightAction}</div>}
    </header>
  )
}
