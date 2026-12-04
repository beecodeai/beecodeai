import { cleanup, render } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { useTopLayer } from '@/components/ui/layer-stack'

/**
 * useTopLayer 的契约：最上层按弹层内容的文档顺序判断，后打开的（DOM 里靠后）在上；
 * 判定用 pointerdown 那一刻的快照，触摸延迟到 click 时子弹层可能已经卸载。
 */
function Probe({ name, store }: { name: string; store: Record<string, () => boolean> }) {
  const ref = React.useRef<HTMLDivElement>(null)
  store[name] = useTopLayer(true, ref)
  return <div ref={ref} data-probe={name} />
}

function pressDown() {
  document.dispatchEvent(new Event('pointerdown', { bubbles: true }))
}

afterEach(cleanup)

describe('useTopLayer', () => {
  it('后渲染的弹层在上，先渲染的让位', () => {
    const store: Record<string, () => boolean> = {}
    render(
      <>
        <Probe name="parent" store={store} />
        <Probe name="child" store={store} />
      </>,
    )
    pressDown()
    expect(store.child()).toBe(true)
    expect(store.parent()).toBe(false)
  })

  it('上层卸载后下层成为最上层', () => {
    const store: Record<string, () => boolean> = {}
    const { rerender } = render(
      <>
        <Probe name="parent" store={store} />
        <Probe name="child" store={store} />
      </>,
    )
    rerender(<Probe name="parent" store={store} />)
    pressDown()
    expect(store.parent()).toBe(true)
  })
})
