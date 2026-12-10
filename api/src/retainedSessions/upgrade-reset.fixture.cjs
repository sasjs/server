// Separate process: an unhandled socket error must fail the test, not Jest itself.
require('ts-node/register/transpile-only')
const { randomBytes } = require('crypto')
const { createServer } = require('http')
const { connect } = require('net')
const ticketsPath = require.resolve('./tickets.ts')
let begin
let release
const started = new Promise((resolve) => {
  begin = resolve
})
const gate = new Promise((resolve) => {
  release = resolve
})
require.cache[ticketsPath] = {
  id: ticketsPath,
  filename: ticketsPath,
  loaded: true,
  exports: {
    retainedOriginAllowed: () => true,
    consumeRetainedTicket: () => ({ runtime: 'sas' }),
    retainedSessionsAvailable: () => true,
    validateRetainedTicket: () => {
      begin()
      return gate
    }
  }
}
let sessions = 0
const sessionPath = require.resolve('./RetainedSession.ts')
require.cache[sessionPath] = {
  id: sessionPath,
  filename: sessionPath,
  loaded: true,
  exports: {
    RetainedSession: class {
      constructor() {
        sessions++
      }
      start() {
        return Promise.resolve()
      }
      finish() {
        return Promise.resolve()
      }
    }
  }
}
const { RetainedSessionSockets } = require('./RetainedSessionSockets.ts')
const server = createServer()
let accepted
const serverClosed = new Promise((resolve) => {
  server.once('connection', (socket) => {
    accepted = socket
    socket.once('close', resolve)
  })
})
const manager = new RetainedSessionSockets([server])
server.listen(0, '127.0.0.1', async () => {
  const address = server.address()
  if (address.address !== '127.0.0.1') throw new Error('not loopback')
  const socket = connect(address.port, '127.0.0.1', () => {
    socket.write(
      `GET /SASjsApi/code/session?ticket=test HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`
    )
  })
  socket.on('error', () => {})
  await started
  if (!accepted || accepted.remoteAddress !== '127.0.0.1')
    throw new Error('no loopback server socket')
  socket.resetAndDestroy()
  // Wait for the actual server-side close, but let the assertion run if a
  // regression leaves the connection open.
  await Promise.race([
    serverClosed,
    new Promise((resolve) => setTimeout(resolve, 100))
  ])
  release(true)
  await new Promise((resolve) => setTimeout(resolve, 50))
  await manager.drain()
  await new Promise((resolve) => server.close(resolve))
  // The mutant deliberately leaves the client open until the server shuts it.
  socket.destroy()
  if (!accepted.destroyed || !socket.destroyed || server.listening)
    throw new Error('server resources remain open')
  if (sessions !== 0) {
    console.error(`unexpected sessions started: ${sessions}`)
    process.exitCode = 2
  } else {
    if (accepted.listenerCount('error') !== 0)
      throw new Error('temporary error listener remains')
    console.log('reset survived; no session started')
  }
})
setTimeout(() => {
  console.error('fixture timed out')
  process.exit(3)
}, 3000).unref()
