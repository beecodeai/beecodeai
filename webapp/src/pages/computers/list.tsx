import { House, Monitor, Plus } from 'lucide-react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useComputerStore } from '@/services/computer-store'

export function ComputersList() {
  const navigate = useNavigate()
  const computers = useComputerStore((state) => state.computers)
  return (
    <PageLayout>
      <PageHeader
        title="电脑"
        backButton
        rightAction={
          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              aria-label="进入首页"
              onClick={() => navigate('/home')}
            >
              <House size={20} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label="添加电脑"
              onClick={() => navigate('/computers/create')}
            >
              <Plus size={20} />
            </Button>
          </div>
        }
      />
      <div className="flex-1 overflow-auto p-4">
        {computers.length === 0 ? (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-center">
            <Monitor size={40} className="text-muted-foreground" />
            <p className="font-medium">还没有电脑</p>
            <p className="text-sm text-muted-foreground">添加电脑后会获得安装命令</p>
            <Button onClick={() => navigate('/computers/create')}>添加电脑</Button>
          </div>
        ) : (
          <div className="divide-y divide-border rounded-xl border">
            {computers.map((computer) => (
              <button
                type="button"
                key={computer.id}
                className="block w-full p-4 text-left"
                onClick={() => navigate(`/computers/${computer.id}`)}
              >
                <p className="font-medium">{computer.display_name}</p>
                <p className="mt-1 text-xs text-muted-foreground">{computer.id}</p>
              </button>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
