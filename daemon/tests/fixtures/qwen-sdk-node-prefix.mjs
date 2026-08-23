import readline from 'node:readline'

const input = readline.createInterface({ input: process.stdin })
input.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type !== 'control_request') return
  process.stdout.write(
    `${JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: message.request_id,
        response: {},
      },
    })}\n`,
    () => {
      input.close()
      process.stdin.unref()
    },
  )
})
