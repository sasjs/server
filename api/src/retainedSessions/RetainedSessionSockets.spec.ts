import { connect as connectTcp, Socket } from 'net'
import { createServer, Server } from 'http'
import WebSocket from 'ws'
import { RetainedSessionSockets } from './RetainedSessionSockets'
import type { RetainedTicket } from './tickets'
import { consumeRetainedTicket, validateRetainedTicket } from './tickets'
import { RetainedSession } from './RetainedSession'

jest.mock('./tickets', () => ({
  ...jest.requireActual('./tickets'),
  consumeRetainedTicket: jest.fn(() => ({ user: {}, origin: 'placeholder' })),
  validateRetainedTicket: jest.fn(async () => true),
  retainedSessionsAvailable: jest.fn(() => true)
}))
jest.mock('./RetainedSession', () => ({
  RetainedSession: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    run: jest.fn(),
    finish: jest.fn().mockResolvedValue(undefined)
  }))
}))

describe('retained-session HTTP upgrades', () => {
  let server: Server
  let sockets: RetainedSessionSockets
  let port: number
  let accepted: Set<Socket>
  const original = { ...process.env }

  beforeEach(async () => {
    jest.clearAllMocks()
    process.env.CORS = 'enable'
    process.env.WHITELIST = ''
    delete process.env.TRUST_PROXY
    server = createServer()
    accepted = new Set()
    server.on('connection', (socket) => {
      accepted.add(socket)
      socket.once('close', () => accepted.delete(socket))
    })
    sockets = new RetainedSessionSockets([server])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as any).port
  })
  afterEach(async () => {
    await sockets.drain().catch(() => {})
    accepted.forEach((socket) => socket.destroy())
    await new Promise<void>((resolve) => server.close(() => resolve()))
    process.env = { ...original }
  })

  const connect = (origin?: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; ws?: WebSocket }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/SASjsApi/code/session?ticket=test`,
        { origin, headers }
      )
      ws.once('open', () => resolve({ status: 101, ws }))
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        resolve({ status: res.statusCode! })
      })
      ws.once('error', reject)
    })

  it('closes an unhandled upgrade without interfering with another listener', async () => {
    const raw = (path: string) =>
      new Promise<{ closed: boolean; data: string }>((resolve, reject) => {
        const socket = connectTcp(port, '127.0.0.1')
        let data = ''
        const timer = setTimeout(() => {
          socket.destroy()
          resolve({ closed: false, data })
        }, 1500)
        socket.on('connect', () =>
          socket.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
          )
        )
        socket.on('data', (chunk) => {
          data += chunk.toString()
        })
        socket.on('close', () => {
          clearTimeout(timer)
          resolve({ closed: true, data })
        })
        socket.on('error', (error) => {
          clearTimeout(timer)
          socket.destroy()
          reject(error)
        })
      })
    const unhandled = await raw('/unhandled')
    server.on('upgrade', (req, socket) => {
      if (req.url === '/other')
        socket.end('HTTP/1.1 418 Other\r\nConnection: close\r\n\r\n')
    })
    const handled = await raw('/other')
    expect(unhandled.closed).toBe(true)
    expect(handled.data).toContain('418 Other')
  })

  it('accepts the same HTTP origin even when CORS is enabled', async () => {
    const result = await connect(`http://127.0.0.1:${port}`)
    expect(result.status).toBe(101)
    result.ws!.terminate()
  })

  it('accepts the actual IPv4 listener origin on an IPv6 wildcard listener', async () => {
    const wildcard = createServer()
    const manager = new RetainedSessionSockets([wildcard])
    await new Promise<void>((resolve) => wildcard.listen(0, '::', resolve))
    try {
      const wildcardPort = (wildcard.address() as any).port
      const origin = `http://127.0.0.1:${wildcardPort}`
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${wildcardPort}/SASjsApi/code/session?ticket=test`,
          { origin }
        )
        ws.once('open', () => {
          ws.terminate()
          resolve(101)
        })
        ws.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode!)
        })
        ws.once('error', reject)
      })
      expect(status).toBe(101)
    } finally {
      await manager.drain()
      await new Promise<void>((resolve) => wildcard.close(() => resolve()))
    }
  })

  it('accepts only configured CORS origins and respects proxy trust', async () => {
    process.env.WHITELIST = 'https://studio.example'
    let result = await connect('https://studio.example')
    expect(result.status).toBe(101)
    result.ws!.terminate()
    process.env.CORS = 'disable'
    expect((await connect('https://studio.example')).status).toBe(403)
    const headers = {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'studio.example'
    }
    expect((await connect('https://studio.example', headers)).status).toBe(403)
    process.env.TRUST_PROXY = 'loopback'
    process.env.API_SERVER_URL = 'https://studio.example'
    result = await connect('https://studio.example', headers)
    expect(result.status).toBe(101)
    result.ws!.terminate()
  })

  it('rejects an attacker-chosen Host even when it matches Origin', async () => {
    process.env.CORS = 'disable'
    expect(
      (await connect('http://attacker.example', { host: 'attacker.example' }))
        .status
    ).toBe(403)
  })

  it('rejects an untrusted forwarded authority even when it matches Origin', async () => {
    process.env.TRUST_PROXY = '10.0.0.0/8'
    process.env.CORS = 'disable'
    expect(
      (
        await connect('https://attacker.example', {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'attacker.example'
        })
      ).status
    ).toBe(403)
  })

  it('rejects malformed host and malformed origins', async () => {
    for (const [origin, host] of [
      ['http://evil.test', 'evil.test@127.0.0.1'],
      ['null', `127.0.0.1:${port}`],
      ['http://evil.test/path', `127.0.0.1:${port}`]
    ]) {
      expect((await connect(origin, { host })).status).toBe(403)
    }
  })

  it('rejects missing Origin before consuming the ticket', async () => {
    expect((await connect()).status).toBe(403)
    expect(consumeRetainedTicket).not.toHaveBeenCalled()
  })

  it('closes frames larger than one MiB', async () => {
    const result = await connect(`http://127.0.0.1:${port}`)
    const closed = new Promise<number>((resolve) =>
      result.ws!.once('close', resolve)
    )
    result.ws!.send('x'.repeat(1024 * 1024 + 1))
    expect(
      await Promise.race([
        closed,
        new Promise<number>((resolve) => setTimeout(() => resolve(0), 250))
      ])
    ).toBe(1009)
    result.ws!.terminate()
  })

  it('ignores null, malformed and binary messages but accepts a text run frame', async () => {
    const result = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    result.ws!.send('null')
    result.ws!.send('not-json')
    result.ws!.send(Buffer.from('{"type":"run","code":"binary"}'))
    result.ws!.send(JSON.stringify({ type: 'run', code: 'data _null_; run;' }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(instance.run).toHaveBeenCalledTimes(1)
    expect(instance.run).toHaveBeenCalledWith('data _null_; run;')
    result.ws!.terminate()
  })

  it('rechecks desktop origin without imposing the consumed ticket TTL', async () => {
    const actual = jest.requireActual<typeof import('./tickets')>('./tickets')
    const mock = validateRetainedTicket as jest.Mock
    const origin = `http://127.0.0.1:${port}`
    const ticket = {
      user: {},
      origin,
      expiresAt: Date.now() - 1
    } as RetainedTicket
    const previousMode = process.env.MODE
    process.env.MODE = 'desktop'
    try {
      mock.mockImplementationOnce(async () => true)
      mock.mockImplementation(actual.validateRetainedTicket)
      ;(consumeRetainedTicket as jest.Mock).mockReturnValueOnce(ticket)
      const result = await connect(origin)
      const instance = (RetainedSession as jest.Mock).mock.results[0].value
      result.ws!.send(JSON.stringify({ type: 'run', code: 'desktop' }))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(instance.run).toHaveBeenCalledWith('desktop')
      result.ws!.terminate()
    } finally {
      process.env.MODE = previousMode
      mock.mockImplementation(async () => true)
    }
  })

  it('serializes gated authorization in frame order and rechecks each frame', async () => {
    let release!: (valid: boolean) => void
    let began!: () => void
    const started = new Promise<void>((resolve) => {
      began = resolve
    })
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const result = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    ;(validateRetainedTicket as jest.Mock).mockImplementationOnce(() => {
      began()
      return gate
    })
    result.ws!.send(JSON.stringify({ type: 'run', code: 'first' }))
    result.ws!.send(JSON.stringify({ type: 'run', code: 'second' }))
    await started
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(instance.run).not.toHaveBeenCalled()
    expect(validateRetainedTicket).toHaveBeenCalledTimes(2) // upgrade + first
    release(true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(instance.run.mock.calls).toEqual([['first'], ['second']])
    expect(validateRetainedTicket).toHaveBeenCalledTimes(3)
    result.ws!.terminate()
  })

  it('does not execute queued code when the socket closes during authorization', async () => {
    let release!: (valid: boolean) => void
    let began!: () => void
    const started = new Promise<void>((resolve) => {
      began = resolve
    })
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const result = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    ;(validateRetainedTicket as jest.Mock).mockImplementationOnce(() => {
      began()
      return gate
    })
    result.ws!.send(JSON.stringify({ type: 'run', code: 'never' }))
    await started
    result.ws!.terminate()
    await new Promise((resolve) => setTimeout(resolve, 30))
    release(true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(instance.run).not.toHaveBeenCalled()
    expect(instance.finish).toHaveBeenCalledWith('closed')
  })

  it('fails closed when a live authorization rejects', async () => {
    const result = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    ;(validateRetainedTicket as jest.Mock).mockRejectedValueOnce(
      new Error('store unavailable')
    )
    const closed = new Promise<void>((resolve) =>
      result.ws!.once('close', () => resolve())
    )
    result.ws!.send(JSON.stringify({ type: 'run', code: 'never' }))
    await closed
    expect(instance.run).not.toHaveBeenCalled()
    expect(instance.finish).toHaveBeenCalledWith('closed')
  })

  it('bounds the authorization backlog and ends the process', async () => {
    let release!: (valid: boolean) => void
    let began!: () => void
    const started = new Promise<void>((resolve) => {
      began = resolve
    })
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    const result = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    ;(validateRetainedTicket as jest.Mock).mockImplementationOnce(() => {
      began()
      return gate
    })
    const closed = new Promise<void>((resolve) =>
      result.ws!.once('close', () => resolve())
    )
    result.ws!.send(JSON.stringify({ type: 'run', code: 'x'.repeat(600000) }))
    await started
    result.ws!.send(JSON.stringify({ type: 'run', code: 'x'.repeat(600000) }))
    await closed
    release(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect(instance.run).not.toHaveBeenCalled()
    expect(instance.finish).toHaveBeenCalledWith('closed')
  })

  it('coalesces a gated periodic check with input and stops checks after close', async () => {
    const result = await connect(`http://127.0.0.1:${port}`)
    let release!: (valid: boolean) => void
    let began!: () => void
    const started = new Promise<void>((resolve) => {
      began = resolve
    })
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    ;(validateRetainedTicket as jest.Mock).mockImplementationOnce(() => {
      began()
      return gate
    })
    try {
      await started
      result.ws!.send(JSON.stringify({ type: 'run', code: 'waiting' }))
      await new Promise((resolve) => setTimeout(resolve, 5200))
      expect(validateRetainedTicket).toHaveBeenCalledTimes(2) // upgrade + one in-flight check
      const closed = new Promise<void>((resolve) =>
        result.ws!.once('close', () => resolve())
      )
      result.ws!.terminate()
      await closed
      release(true)
      await new Promise((resolve) => setTimeout(resolve, 5200))
      expect(validateRetainedTicket).toHaveBeenCalledTimes(2)
      const instance = (RetainedSession as jest.Mock).mock.results[0].value
      expect(instance.run).not.toHaveBeenCalled()
      expect(instance.finish).toHaveBeenCalledWith('closed')
    } finally {
      release(true)
      result.ws!.terminate()
    }
  }, 20000)

  it('closes and tears down a session whose startup rejects', async () => {
    ;(RetainedSession as jest.Mock).mockImplementationOnce(() => ({
      start: jest.fn().mockRejectedValue(new Error('startup failed')),
      run: jest.fn(),
      finish: jest.fn().mockResolvedValue(undefined)
    }))
    const result = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(instance.finish).toHaveBeenCalledWith('closed')
    result.ws!.terminate()
  })

  it('reports teardown failures to drain', async () => {
    const result = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    instance.finish.mockRejectedValue(new Error('teardown failed'))
    await expect(sockets.drain()).rejects.toThrow('teardown failed')
    result.ws!.terminate()
  })

  it('waits for a session already closing when drain starts', async () => {
    let release!: () => void
    const teardown = new Promise<void>((resolve) => {
      release = resolve
    })
    const connected = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    instance.finish.mockReturnValue(teardown)
    connected.ws!.terminate()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(instance.finish).toHaveBeenCalledWith('closed')
    let done = false
    const draining = sockets.drain()
    expect(sockets.drain()).toBe(draining)
    const watched = draining.then(() => {
      done = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    const early = done
    release()
    await watched
    expect(early).toBe(false)
  })

  it('drain blocks upgrades and waits for asynchronous session teardown', async () => {
    let release!: () => void
    const teardown = new Promise<void>((resolve) => {
      release = resolve
    })
    const connected = await connect(`http://127.0.0.1:${port}`)
    const instance = (RetainedSession as jest.Mock).mock.results[0].value
    instance.finish.mockReturnValue(teardown)
    let done = false
    const draining = sockets.drain()
    expect(sockets.drain()).toBe(draining)
    const watched = draining.then(() => {
      done = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    const early = done
    release()
    await watched
    const status = await connect(`http://127.0.0.1:${port}`)
    status.ws?.terminate()
    connected.ws!.terminate()
    expect(early).toBe(false)
    expect(status.status).toBe(503)
    expect(instance.finish).toHaveBeenCalledWith('shutdown')
  })

  it('rejects an HTTPS Origin on a direct HTTP listener', async () => {
    expect((await connect(`https://127.0.0.1:${port}`)).status).toBe(403)
    expect(consumeRetainedTicket).not.toHaveBeenCalled()
  })
})
