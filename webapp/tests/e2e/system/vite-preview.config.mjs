const target = process.env.BEECODEAI_ACCEPTANCE_SERVER_URL
if (!target) throw new Error('BEECODEAI_ACCEPTANCE_SERVER_URL is required')

export default {
  preview: {
    proxy: {
      '/api': {
        target,
        changeOrigin: true,
        ws: true,
      },
      // 与生产同源一致：/dl 制品下载由 Server 提供，验收环境也代理到 Server。
      '/dl': {
        target,
        changeOrigin: true,
      },
    },
  },
}
