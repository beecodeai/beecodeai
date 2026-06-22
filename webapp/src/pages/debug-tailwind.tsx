/**
 * Tailwind v4 调试页面
 *
 * 验证各种工具类是否正常生效
 */
export function DebugTailwind() {
  return (
    <div className="p-8 space-y-8" style={{ backgroundColor: '#f0f0f0' }}>
      <h1 className="text-2xl font-bold">Tailwind v4 调试</h1>

      {/* 测试 1: padding-inline (px-*) */}
      <section>
        <h2 className="text-lg font-semibold mb-2">1. padding-inline (px-4)</h2>
        <div className="px-4 py-2 bg-blue-200">
          <div className="bg-white">px-4 py-2 应该左右有16px内边距</div>
        </div>
        <div
          style={{
            paddingLeft: 16,
            paddingRight: 16,
            paddingTop: 8,
            paddingBottom: 8,
            backgroundColor: '#bfdbfe',
          }}
        >
          <div style={{ backgroundColor: 'white' }}>内联样式 paddingLeft/Right 对比</div>
        </div>
      </section>

      {/* 测试 2: space-y */}
      <section>
        <h2 className="text-lg font-semibold mb-2">2. space-y-3</h2>
        <div className="space-y-3">
          <div className="bg-red-200">Item 1 (space-y-3 应该和 Item 2 有 12px 间距)</div>
          <div className="bg-red-200">Item 2</div>
          <div className="bg-red-200">Item 3</div>
        </div>
      </section>

      {/* 测试 3: margin */}
      <section>
        <h2 className="text-lg font-semibold mb-2">3. margin (mt-4)</h2>
        <div className="bg-green-200">上面的元素</div>
        <div className="mt-4 bg-green-300">mt-4 应该和上面有 16px 间距</div>
      </section>

      {/* 测试 4: 颜色 */}
      <section>
        <h2 className="text-lg font-semibold mb-2">4. 颜色 (bg-slate-100)</h2>
        <div className="bg-slate-100 p-4">bg-slate-100 应该显示浅灰色</div>
        <div className="bg-white p-4 border border-slate-200">bg-white + border-slate-200</div>
      </section>

      {/* 测试 5: 圆角 */}
      <section>
        <h2 className="text-lg font-semibold mb-2">5. 圆角 (rounded-2xl)</h2>
        <div className="rounded-2xl bg-purple-200 p-4">rounded-2xl 应该有 16px 圆角</div>
      </section>

      {/* 测试 6: CSS 变量 */}
      <section>
        <h2 className="text-lg font-semibold mb-2">6. CSS 变量</h2>
        <div
          className="p-4"
          style={{
            backgroundColor: 'var(--color-slate-200, #f00)',
            paddingInline: 'calc(var(--spacing, 4px) * 4)',
          }}
        >
          测试 CSS 变量: --color-slate-200 和 --spacing
        </div>
      </section>

      {/* 测试 7: flex gap */}
      <section>
        <h2 className="text-lg font-semibold mb-2">7. flex gap (gap-4)</h2>
        <div className="flex gap-4">
          <div className="bg-yellow-200 p-2">A</div>
          <div className="bg-yellow-200 p-2">B</div>
          <div className="bg-yellow-200 p-2">C</div>
        </div>
      </section>

      {/* 测试 8: 字体大小 */}
      <section>
        <h2 className="text-lg font-semibold mb-2">8. 字体大小</h2>
        <p className="text-xs">text-xs (12px)</p>
        <p className="text-sm">text-sm (14px)</p>
        <p className="text-base">text-base (16px)</p>
        <p className="text-lg">text-lg (18px)</p>
        <p className="text-xl">text-xl (20px)</p>
      </section>
    </div>
  )
}
