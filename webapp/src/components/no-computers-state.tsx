import { useNavigate } from 'react-router'
import { Button } from '@/components/ui'

/** 个人视角下没有任何电脑时的空态：明确提示，并给出添加入口。 */
export function NoComputersState() {
  const navigate = useNavigate()
  return (
    <div className="rounded-2xl bg-background px-6 py-10 text-center shadow-sm">
      <p className="text-sm font-medium text-foreground">你还没有电脑</p>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        添加电脑并安装 Daemon 后，这里会显示你的数据
      </p>
      <Button className="mt-4" onClick={() => navigate('/computers')}>
        去添加电脑
      </Button>
    </div>
  )
}
