import { House, Monitor, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'

export function ComputersList() {
  const navigate = useNavigate()
  const computers = useComputerStore((state) => state.computers)
  const [statuses, setStatuses] = useState<
    Record<string, 'checking' | 'online' | 'offline' | 'error'>
  >({})
  useEffect(() => {
    const client = getClient()
    if (!client) return
    let active = true
    setStatuses(Object.fromEntries(computers.map((computer) => [computer.id, 'checking'])))
    for (const computer of computers) {
      void client.computer.status({ computerId: computer.id }).then(
        () => active && setStatuses((value) => ({ ...value, [computer.id]: 'online' })),
        (error) =>
          active &&
          setStatuses((value) => ({
            ...value,
            [computer.id]:
              isSdkError(error) && error.code === 'ComputerOffline' ? 'offline' : 'error',
          })),
      )
    }
    return () => {
      active = false
    }
  }, [computers])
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
                aria-label={`打开电脑 ${computer.displayName}`}
                className="block w-full p-4 text-left"
                onClick={() => navigate(`/computers/${computer.id}`)}
              >
                <div className="flex items-center justify-between gap-3">
                  <p className="font-medium">{computer.displayName}</p>
                  <span
                    className={
                      statuses[computer.id] === 'online'
                        ? 'text-xs font-medium text-emerald-600'
                        : statuses[computer.id] === 'offline'
                          ? 'text-xs font-medium text-muted-foreground'
                          : 'text-xs text-muted-foreground'
                    }
                  >
                    {statuses[computer.id] === 'online'
                      ? '在线'
                      : statuses[computer.id] === 'offline'
                        ? '离线'
                        : statuses[computer.id] === 'error'
                          ? '状态异常'
                          : '检测中…'}
                  </span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{computer.id}</p>
              </button>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
