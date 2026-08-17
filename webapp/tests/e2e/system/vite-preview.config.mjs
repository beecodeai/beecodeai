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
    },
  },
}
