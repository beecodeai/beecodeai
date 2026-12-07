/**
 * 内联图片标注状态机：评论输入区与创建任务层共用的那部分行为。
 *
 * 这里只测状态机本身（打开 / 取消 / 完成 / 删节点 / Esc），界面外壳由各自页面的测试覆盖。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { forwardRef, useImperativeHandle, useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ImageAnnotation, type ImageAnnotationHandle } from '@/components/tasks/image-annotation'
import type { TaskMessageEditorRef } from '@/components/tasks/task-message-editor'
import { useImageAnnotation } from '@/components/tasks/use-image-annotation'

const fakeAnnotation = vi.hoisted(() => ({
  toBlob: vi.fn(async () => new Blob(['x'], { type: 'image/jpeg' })),
  undo: vi.fn(() => 0),
}))

vi.mock('@/components/tasks/image-annotation', () => ({
  ImageAnnotation: forwardRef<ImageAnnotationHandle>(function FakeAnnotation(_, ref) {
    useImperativeHandle(ref, () => ({ undo: fakeAnnotation.undo, toBlob: fakeAnnotation.toBlob }))
    return null
  }),
}))

interface FakeEditor {
  replaceInlineImage: ReturnType<typeof vi.fn>
  removeAttachment: ReturnType<typeof vi.fn>
  uploadPendingImage: ReturnType<typeof vi.fn>
  ensureReadyImage: ReturnType<typeof vi.fn>
}

function makeEditor(): FakeEditor {
  return {
    replaceInlineImage: vi.fn(async () => true),
    removeAttachment: vi.fn(),
    uploadPendingImage: vi.fn(async () => true),
    ensureReadyImage: vi.fn(() => ({ key: 'ensured-key', created: true })),
  }
}

function Harness({ editor }: { editor: FakeEditor }) {
  const editorRef = useRef<TaskMessageEditorRef | null>(editor as unknown as TaskMessageEditorRef)
  const annotation = useImageAnnotation(editorRef)
  return (
    <div>
      <ImageAnnotation
        ref={annotation.annotationRef}
        src="blob:annotation"
        title=""
        onClose={() => undefined}
        onStrokeCountChange={() => undefined}
      />
      <button
        type="button"
        onClick={() => annotation.openFromNode({ key: 'k1', src: 'blob:1', name: 'shot.png' })}
      >
        点图
      </button>
      <button
        type="button"
        onClick={() => annotation.openPending({ key: 'p1', src: 'blob:2', name: 'pending.png' })}
      >
        截图
      </button>
      <button type="button" onClick={() => annotation.setStrokes(1)}>
        加一笔
      </button>
      <button type="button" onClick={() => void annotation.done()}>
        完成
      </button>
      <button type="button" onClick={annotation.cancel}>
        取消
      </button>
      <button type="button" onClick={() => annotation.handleNodeRemoved('not-opened')}>
        删别的节点
      </button>
      <button
        type="button"
        onClick={() => annotation.handleNodeRemoved(annotation.target?.key ?? '')}
      >
        删当前节点
      </button>
      <span data-testid="target">{annotation.target?.name ?? '-'}</span>
    </div>
  )
}

describe('useImageAnnotation', () => {
  beforeEach(() => {
    fakeAnnotation.toBlob.mockClear()
    fakeAnnotation.undo.mockClear()
  })

  it('点图打开标注；0 笔完成只关闭，不上传替换', async () => {
    const editor = makeEditor()
    render(<Harness editor={editor} />)

    fireEvent.click(screen.getByRole('button', { name: '点图' }))
    expect(screen.getByTestId('target')).toHaveTextContent('shot.png')

    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await waitFor(() => expect(screen.getByTestId('target')).toHaveTextContent('-'))
    expect(editor.replaceInlineImage).not.toHaveBeenCalled()
    expect(fakeAnnotation.toBlob).not.toHaveBeenCalled()
  })

  it('画过笔画后完成：生成「-标注」图并替换节点', async () => {
    const editor = makeEditor()
    render(<Harness editor={editor} />)
    fireEvent.click(screen.getByRole('button', { name: '点图' }))
    fireEvent.click(screen.getByRole('button', { name: '加一笔' }))

    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await waitFor(() => expect(editor.replaceInlineImage).toHaveBeenCalledTimes(1))
    const [key, file] = editor.replaceInlineImage.mock.calls[0] as [string, File]
    expect(key).toBe('k1')
    expect(file.name).toBe('shot-标注.jpg')
    await waitFor(() => expect(screen.getByTestId('target')).toHaveTextContent('-'))
  })

  it('取消时只撤回本次新建的节点；普通节点保留', async () => {
    const editor = makeEditor()
    render(<Harness editor={editor} />)

    fireEvent.click(screen.getByRole('button', { name: '点图' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(editor.removeAttachment).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '截图' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(editor.removeAttachment).toHaveBeenCalledWith('p1')
  })

  it('截图 pending 图 0 笔完成走 uploadPendingImage，不新建附件', async () => {
    const editor = makeEditor()
    render(<Harness editor={editor} />)
    fireEvent.click(screen.getByRole('button', { name: '截图' }))

    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    await waitFor(() => expect(editor.uploadPendingImage).toHaveBeenCalledTimes(1))
    expect(editor.replaceInlineImage).not.toHaveBeenCalled()
  })

  it('删除正在标注的节点会直接关闭；删别的节点不影响', async () => {
    const editor = makeEditor()
    render(<Harness editor={editor} />)
    fireEvent.click(screen.getByRole('button', { name: '点图' }))

    fireEvent.click(screen.getByRole('button', { name: '删别的节点' }))
    expect(screen.getByTestId('target')).toHaveTextContent('shot.png')

    fireEvent.click(screen.getByRole('button', { name: '删当前节点' }))
    expect(screen.getByTestId('target')).toHaveTextContent('-')
  })

  it('Esc 关闭标注', async () => {
    const editor = makeEditor()
    render(<Harness editor={editor} />)
    fireEvent.click(screen.getByRole('button', { name: '点图' }))
    expect(screen.getByTestId('target')).toHaveTextContent('shot.png')

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.getByTestId('target')).toHaveTextContent('-'))
  })
})
