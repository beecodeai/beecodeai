/**
 * SlashCommandsPanel — Bottom-sheet modal showing available slash commands.
 */

import { RefreshCw, Search, Terminal, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

export interface SlashCommandItem {
  name: string
  description: string
  argumentHint?: string
  aliases?: string[]
}

export interface SlashCommandsPanelProps {
  commands: SlashCommandItem[]
  loading: boolean
  onCommandSelect: (command: string) => void
  onClose: () => void
}

export function SlashCommandsPanel({
  commands,
  loading,
  onCommandSelect,
  onClose,
}: SlashCommandsPanelProps) {
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    if (!query.trim()) return commands
    const q = query.toLowerCase()
    return commands.filter(
      (cmd) =>
        cmd.name.toLowerCase().includes(q) ||
        cmd.description.toLowerCase().includes(q) ||
        cmd.aliases?.some((a) => a.toLowerCase().includes(q)),
    )
  }, [commands, query])

  useEffect(() => {
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = ''
    }
  }, [])

  return (
    <div className="fixed inset-0 z-50 bg-black/40" onClick={onClose}>
      <div
        className="absolute bottom-0 left-0 right-0 bg-background rounded-t-2xl max-h-[60vh] flex flex-col shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search header */}
        <div className="flex items-center gap-2 px-4 py-3 border-b border-border shrink-0">
          <Search size={16} className="text-muted-foreground shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索命令..."
            className="flex-1 text-sm bg-transparent outline-none placeholder:text-muted-foreground text-foreground"
          />
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-full hover:bg-muted active:bg-muted/80 transition-colors shrink-0"
          >
            <X size={18} className="text-muted-foreground" />
          </button>
        </div>

        {/* Command list */}
        <div className="overflow-auto flex-1">
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <RefreshCw size={16} className="text-muted-foreground animate-spin" />
              <span className="ml-2 text-sm text-muted-foreground">加载中...</span>
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-muted-foreground text-sm">
              {commands.length === 0 ? '暂无可用命令' : '没有匹配的命令'}
            </div>
          ) : (
            filtered.map((cmd) => (
              <button
                type="button"
                key={cmd.name}
                onClick={() => {
                  onCommandSelect(cmd.name)
                  onClose()
                }}
                className="w-full text-left px-4 py-3 border-b border-border hover:bg-muted/50 active:bg-muted transition-colors"
              >
                <div className="flex items-center gap-2">
                  <Terminal size={14} className="text-primary shrink-0" />
                  <span className="text-sm font-medium font-mono text-foreground">/{cmd.name}</span>
                  {cmd.argumentHint && (
                    <span className="text-xs text-muted-foreground font-mono">
                      {cmd.argumentHint}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 ml-[22px] text-xs text-muted-foreground">
                  {cmd.description}
                </div>
                {cmd.aliases && cmd.aliases.length > 0 && (
                  <div className="mt-0.5 ml-[22px] flex gap-1.5">
                    {cmd.aliases.map((alias) => (
                      <span
                        key={alias}
                        className="text-[12px] px-1.5 py-0.5 bg-muted text-muted-foreground rounded"
                      >
                        /{alias}
                      </span>
                    ))}
                  </div>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
