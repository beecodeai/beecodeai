/**
 * Credential 文件编辑器 — 凭证文件集合的编辑 UI
 *
 * 交互：
 * - 新建文本文件 / 选择文件（读取后自动判断 utf8/base64，可手动切换）
 * - 内容默认折叠，眼睛按钮显示/隐藏
 * - 未保存文件直接移除；已保存文件标记为"保存后删除"，可撤销
 * - 上传同名文件替换现有项
 * - readOnly：隐藏新建/上传/删除/编码切换，保留展示与眼睛切换（任务凭证只读复用）
 *
 * 安全边界：只编辑本地 state，不直接请求内容；内容随页面统一保存提交。
 */
import { Eye, EyeOff, FilePlus2, RotateCcw, Trash2, Upload } from 'lucide-react'
import { useRef } from 'react'
import { toast } from 'sonner'
import { v4 as uuidv4 } from 'uuid'
import { Button, Input, Textarea } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import {
  base64ToBytes,
  bytesToBase64,
  MAX_CREDENTIAL_FILE_BYTES,
  MAX_CREDENTIAL_FILES,
  tryDecodeUtf8,
} from '@/utils/credential-files'

export interface CredentialFileEditorItem {
  /** 本地唯一 key（编辑用；不提交给后端） */
  key: string
  /** 已有文件的数据库 id：参与增量写接口（有 id 改、无 id 按规范化名 upsert） */
  id?: number
  name: string
  /** 初始名字，用于判断是否改名 */
  originalName: string
  contentEncoding: 'utf8' | 'base64'
  content: string
  /** 初始内容，用于判断内容是否改动 */
  originalContent: string
  /** 内容是否已从 reveal 取回；未取回时只展示元数据。 */
  contentLoaded: boolean
  revealed: boolean
  deleted: boolean
  isNew: boolean
}

interface CredentialFilesEditorProps {
  files: CredentialFileEditorItem[]
  onChange: (files: CredentialFileEditorItem[]) => void
  /** 只读模式：隐藏新建/上传/删除/编码切换，保留展示与眼睛切换。 */
  readOnly?: boolean
}

/** 新建一个空文本文件编辑项 */
export function createNewFileEditor(): CredentialFileEditorItem {
  return {
    key: uuidv4(),
    name: '',
    originalName: '',
    contentEncoding: 'utf8',
    content: '',
    originalContent: '',
    contentLoaded: true,
    revealed: true,
    deleted: false,
    isNew: true,
  }
}

/** 从所选文件生成编辑项：UTF-8 可严格解码→文本模式，否则→Base64 模式 */
export async function fileToEditor(file: File): Promise<CredentialFileEditorItem> {
  // 资源边界防御：任何调用方在读取前都必须通过大小检查
  if (file.size > MAX_CREDENTIAL_FILE_BYTES) {
    throw new Error(`文件 ${file.name} 超过 100 KiB 上限`)
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch {
    throw new Error('文件读取失败')
  }
  const text = tryDecodeUtf8(bytes)
  const content = text ?? bytesToBase64(bytes)
  return {
    key: uuidv4(),
    name: file.name,
    originalName: file.name,
    contentEncoding: text !== null ? 'utf8' : 'base64',
    content,
    originalContent: content,
    contentLoaded: true,
    revealed: true,
    deleted: false,
    isNew: true,
  }
}

export function CredentialFilesEditor({
  files,
  onChange,
  readOnly = false,
}: CredentialFilesEditorProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)

  const updateFile = (key: string, patch: Partial<CredentialFileEditorItem>) => {
    onChange(files.map((f) => (f.key === key ? { ...f, ...patch } : f)))
  }

  const toggleEncoding = (key: string) => {
    const f = files.find((x) => x.key === key)
    if (!f) return
    if (f.contentEncoding === 'utf8') {
      // 文本 → base64：编码为原始字节的规范 base64
      updateFile(key, {
        contentEncoding: 'base64',
        content: bytesToBase64(new TextEncoder().encode(f.content)),
      })
    } else {
      // base64 → 文本：解码后必须仍是合法 UTF-8 才允许切换
      let bytes: Uint8Array
      try {
        bytes = base64ToBytes(f.content.replace(/\s+/g, ''))
      } catch {
        toast.error('Base64 格式无效，无法切换为文本模式')
        return
      }
      const text = tryDecodeUtf8(bytes)
      if (text === null) {
        toast.error('该内容不是有效 UTF-8 文本，无法切换为文本模式')
        return
      }
      updateFile(key, { contentEncoding: 'utf8', content: text })
    }
  }

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    // FileList 是跟随 input 变化的活对象，必须在清空 input 前复制。
    const selectedFiles = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (selectedFiles.length === 0) return

    // 读取前完成候选集合：过滤超限、按文件名去重（同名取最后一个）。
    // 绝不在 arrayBuffer 之前累积大量文件内容，超限/超数整体拒绝。
    const candidates: File[] = []
    for (const file of selectedFiles) {
      if (file.size > MAX_CREDENTIAL_FILE_BYTES) {
        toast.error(`文件 ${file.name} 超过 100 KiB 上限`)
        continue
      }
      const idx = candidates.findIndex((f) => f.name === file.name)
      if (idx >= 0) candidates.splice(idx, 1)
      candidates.push(file)
    }
    if (candidates.length === 0) return

    // 数量边界：候选唯一名 + 当前未删除名超过 32 时在读取前拒绝
    const finalNames = new Set(files.filter((f) => !f.deleted).map((f) => f.name))
    for (const file of candidates) finalNames.add(file.name)
    if (finalNames.size > MAX_CREDENTIAL_FILES) {
      toast.error(`文件数量超过 ${MAX_CREDENTIAL_FILES} 个上限`)
      return
    }

    // 通过后才逐个读取内容
    const items: CredentialFileEditorItem[] = []
    try {
      for (const file of candidates) {
        items.push(await fileToEditor(file))
      }
    } catch (error) {
      toast.error(errorText(error))
      return
    }

    // 同名替换现有项（含已标记删除的项）
    onChange([...files.filter((f) => !items.some((i) => i.name === f.name)), ...items])
  }

  const visible = files.filter((f) => !f.deleted)
  const deleted = files.filter((f) => f.deleted)

  const removeFile = (file: CredentialFileEditorItem) => {
    if (file.isNew) {
      onChange(files.filter((f) => f.key !== file.key))
      return
    }
    updateFile(file.key, { deleted: true })
  }

  return (
    <div className="flex flex-col gap-2">
      {!readOnly && (
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onChange([...files, createNewFileEditor()])}
          >
            <FilePlus2 size={14} className="mr-1.5" />
            新建文本文件
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} className="mr-1.5" />
            选择文件
          </Button>
          <input type="file" multiple hidden ref={fileInputRef} onChange={handleUpload} />
        </div>
      )}

      {visible.map((f) => (
        <div key={f.key} className="rounded-lg border border-border p-2 flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Input
              type="text"
              value={f.name}
              onChange={(e) => updateFile(f.key, { name: e.target.value })}
              placeholder="文件名（如 sa.json）"
              className="h-8 font-mono text-sm flex-1"
              autoComplete="off"
              disabled={readOnly}
            />
            {!readOnly && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => toggleEncoding(f.key)}
                title="切换内容编码"
              >
                {f.contentEncoding === 'utf8' ? '文本' : 'Base64'}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => updateFile(f.key, { revealed: !f.revealed })}
              title={f.revealed ? '隐藏内容' : '显示内容'}
            >
              {f.revealed ? <EyeOff size={14} /> : <Eye size={14} />}
            </Button>
            {!readOnly && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => removeFile(f)}
                title="删除"
              >
                <Trash2 size={14} />
              </Button>
            )}
          </div>
          {f.revealed && (
            <Textarea
              value={f.content}
              onChange={(e) => updateFile(f.key, { content: e.target.value })}
              className="h-40 font-mono text-xs resize-none"
              readOnly={readOnly}
              placeholder={
                f.contentEncoding === 'utf8'
                  ? '直接输入文本内容（按 UTF-8 保存）'
                  : '粘贴 Base64 内容（提交时自动去除空白）'
              }
            />
          )}
        </div>
      ))}

      {!readOnly &&
        deleted.map((f) => (
          <div
            key={f.key}
            className="rounded-lg border border-dashed border-border p-2 flex items-center gap-2 text-muted-foreground"
          >
            <span className="flex-1 text-scroll text-sm line-through">
              {f.name || '未命名文件'}（保存后删除）
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => updateFile(f.key, { deleted: false })}
            >
              <RotateCcw size={14} className="mr-1.5" />
              撤销
            </Button>
          </div>
        ))}
    </div>
  )
}
