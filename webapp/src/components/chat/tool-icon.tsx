/**
 * ToolIcon — 根据工具名称显示对应图标
 */
import {
  Brain,
  Code2,
  FilePen,
  FilePlus,
  FileText,
  FolderSearch,
  Globe,
  Terminal,
  TextSearch,
  Wrench,
} from 'lucide-react'

interface ToolIconProps {
  toolName: string
  size?: number
  className?: string
}

export function ToolIcon({ toolName, ...props }: ToolIconProps) {
  switch (toolName) {
    case 'Bash':
      return <Terminal {...props} />
    case 'Read':
      return <FileText {...props} />
    case 'Edit':
      return <FilePen {...props} />
    case 'Write':
      return <FilePlus {...props} />
    case 'Glob':
      return <FolderSearch {...props} />
    case 'Grep':
      return <TextSearch {...props} />
    case 'Agent':
      return <Brain {...props} />
    case 'WebSearch':
      return <Globe {...props} />
    case 'WebFetch':
      return <Globe {...props} />
    case 'run_code':
    case 'codemode':
      return <Code2 {...props} />
    default:
      return <Wrench {...props} />
  }
}
