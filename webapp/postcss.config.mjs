import autoprefixer from 'autoprefixer'
import tailwindcss from 'tailwindcss'

/**
 * @videojs/react 的皮肤 CSS 用原生级联层（`@layer base {...}`）。Tailwind v3 的 PostCSS 插件会把
 * 这些 at-rule 误当成自己的指令并直接报错；这里只在 node_modules 的 CSS 里把层解开，保持原有顺序。
 *
 * 顺带解决兼容性：Chrome 99 以下的 WebView 不支持 `@layer`，会丢弃整段规则——播放器皮肤正好
 * 全是这么写的（这一点与 Tailwind 版本无关，见任务 44746 的调研结论）。
 */
function flattenVendorLayers() {
  return {
    postcssPlugin: 'flatten-vendor-layers',
    Once(root, { result }) {
      const from = result.opts.from ?? ''
      if (!from.includes('node_modules')) return
      root.walkAtRules('layer', (atRule) => {
        // `@layer a, b;` 这种只声明顺序的语句没有子节点，直接删掉
        if (atRule.nodes) atRule.replaceWith(atRule.nodes)
        else atRule.remove()
      })
    },
  }
}
flattenVendorLayers.postcss = true

export default {
  plugins: [flattenVendorLayers(), tailwindcss(), autoprefixer()],
}
