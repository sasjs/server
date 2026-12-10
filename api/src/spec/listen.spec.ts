import { randomBytes } from 'crypto'
import express from 'express'
import session from 'express-session'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { createServer, Server } from 'http'
import { AddressInfo, createConnection } from 'net'
import WebSocket from 'ws'
import { listen } from '../listen'
import { ListenerConfig } from '../utils/resolveListeners'
import { RetainedSessionSockets } from '../retainedSessions/RetainedSessionSockets'
import { issueRetainedTicket } from '../retainedSessions/tickets'
import User from '../model/User'
import cookieParser from 'cookie-parser'
import { RunTimeType } from '../utils'

jest.mock('../retainedSessions/RetainedSession', () => ({
  RetainedSession: jest.fn().mockImplementation(() => {
    let socket: WebSocket
    return {
      start: jest.fn((_ticket, ws) => {
        socket = ws
        return Promise.resolve()
      }),
      run: jest.fn(),
      finish: jest.fn(() => {
        socket.close()
        return Promise.resolve()
      })
    }
  })
}))

const app = express()

app.get('/probe', (_req, res) => res.status(200).send('ok'))

app.get('/slow', (_req, res) => {
  setTimeout(() => res.status(200).send('done'), 150)
})

const config = (port: number): ListenerConfig => ({
  httpPort: port,
  httpsPort: 0,
  httpBindAddress: '127.0.0.1'
})

const get = (port: number, path = '/probe') =>
  fetch(`http://127.0.0.1:${port}${path}`)

/**
 * A port the OS is not using right now. Fixed port numbers make the suite fail at
 * bind - "could not bind" - when a parallel run or a stray process holds one,
 * which reads as a code failure rather than a collision.
 */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe: Server = createServer()

    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })

describe('listen', () => {
  it('should serve the app on the plain HTTP port', async () => {
    const port = await freePort()
    const listeners = await listen(app, config(port))

    try {
      expect(listeners.servers).toHaveLength(1)
      expect(listeners.description).toEqual(`http on 127.0.0.1:${port}`)

      const res = await get(port)

      expect(res.status).toEqual(200)
      expect(await res.text()).toEqual('ok')
    } finally {
      await listeners.close()
    }
  })

  it('should stop serving once closed', async () => {
    const port = await freePort()
    const listeners = await listen(app, config(port))

    await listeners.close()

    await expect(get(port)).rejects.toThrow()
  })

  it('should let a request in flight finish before closing', async () => {
    const port = await freePort()
    const listeners = await listen(app, config(port))

    const inFlight = get(port, '/slow')

    // give the request time to reach the handler, then shut down under it
    await new Promise((resolve) => setTimeout(resolve, 50))
    await listeners.close()

    const res = await inFlight

    expect(res.status).toEqual(200)
    expect(await res.text()).toEqual('done')
  })

  it('drains an open retained socket as part of close and waits for it', async () => {
    const saved = {
      mode: process.env.MODE,
      cors: process.env.CORS,
      trust: process.env.TRUST_PROXY,
      sas: process.sasLoc,
      runtimes: process.runTimes
    }
    let mongo: MongoMemoryServer | undefined
    let listeners: Awaited<ReturnType<typeof listen>> | undefined
    let ws: WebSocket | undefined
    let release = () => {}
    let restoreDrain = () => {}
    try {
      process.env.MODE = 'server'
      process.env.CORS = 'disable'
      delete process.env.TRUST_PROXY
      process.sasLoc = '/not-used'
      process.runTimes = [RunTimeType.SAS]
      mongo = await MongoMemoryServer.create()
      await mongoose.connect(mongo.getUri())
      const user = await User.create({
        username: 'listenerfixture',
        displayName: 'Listener Fixture',
        password: 'fixture-password',
        isAdmin: true,
        isActive: true,
        needsToUpdatePassword: false
      })
      const identity = {
        userId: user.uid,
        clientId: 'listener-fixture',
        username: user.username,
        displayName: user.displayName,
        isAdmin: true,
        isActive: true,
        needsToUpdatePassword: false
      }
      const testApp = express()
      testApp.use(cookieParser(), express.json())
      testApp.use(
        session({
          secret: 'listener-fixture',
          resave: false,
          saveUninitialized: false
        })
      )
      testApp.post('/login', (req, res) => {
        req.session.loggedIn = true
        req.session.user = identity
        res.sendStatus(200)
      })
      testApp.post('/ticket', async (req, res) => {
        req.user = req.session.user
        const result = await issueRetainedTicket(req)
        if (!result.ok) return res.status(result.status).send(result.message)
        return res.json(result)
      })
      const port = await freePort()
      listeners = await listen(testApp, config(port))
      const origin = `http://127.0.0.1:${port}`
      const login = await fetch(`${origin}/login`, { method: 'POST' })
      expect(login.status).toBe(200)
      const cookie = login.headers.get('set-cookie')?.split(';')[0]
      expect(cookie).toMatch(/^connect\.sid=/)
      const issued = await fetch(`${origin}/ticket`, {
        method: 'POST',
        headers: { Origin: origin, Cookie: cookie! }
      })
      expect(issued.status).toBe(200)
      const { ticket } = (await issued.json()) as { ticket: string }
      expect(ticket).toMatch(/^[a-f0-9]{48}$/)
      ws = new WebSocket(
        `ws://127.0.0.1:${port}/SASjsApi/code/session?ticket=${ticket}`,
        { origin, headers: { Cookie: cookie! } }
      )
      // Keep an error listener through cleanup, including a failed handshake.
      ws.on('error', () => {})
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', resolve)
        ws!.once('error', reject)
      })

      const originalDrain = RetainedSessionSockets.prototype.drain
      const gate = new Promise<void>((resolve) => (release = resolve))
      const drain = jest
        .spyOn(RetainedSessionSockets.prototype, 'drain')
        .mockImplementation(async function (this: RetainedSessionSockets) {
          await originalDrain.call(this)
          await gate
        })
      restoreDrain = () => drain.mockRestore()
      let closed = false
      const closing = listeners.close().then(() => (closed = true))
      const concurrentClose = listeners.close()
      expect(drain).toHaveBeenCalledTimes(1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(closed).toBe(false)
      expect(ws.readyState).toBe(WebSocket.CLOSED)
      release()
      await Promise.all([closing, concurrentClose])
      expect(drain).toHaveBeenCalledTimes(1)
    } finally {
      release()
      ws?.terminate()
      restoreDrain()
      if (listeners) await listeners.close()
      await mongoose.disconnect()
      if (mongo) await mongo.stop()
      if (saved.mode === undefined) delete process.env.MODE
      else process.env.MODE = saved.mode
      if (saved.cors === undefined) delete process.env.CORS
      else process.env.CORS = saved.cors
      if (saved.trust === undefined) delete process.env.TRUST_PROXY
      else process.env.TRUST_PROXY = saved.trust
      process.sasLoc = saved.sas
      process.runTimes = saved.runtimes
    }
  }, 30000)

  it('waits for in-flight HTTP even if retained teardown fails', async () => {
    let respond!: () => void
    let received!: () => void
    const requestReceived = new Promise<void>((resolve) => (received = resolve))
    const testApp = express().get('/held', (_req, res) => {
      respond = () => res.send('done')
      received()
    })
    const port = await freePort()
    const listeners = await listen(testApp, config(port))
    const response = get(port, '/held')
    await requestReceived
    const originalDrain = RetainedSessionSockets.prototype.drain
    const drain = jest
      .spyOn(RetainedSessionSockets.prototype, 'drain')
      .mockImplementation(async function (this: RetainedSessionSockets) {
        await originalDrain.call(this)
        throw new Error('teardown failed')
      })
    let settled = false
    let responded = false
    try {
      const closing = listeners.close().then(
        () => ({ error: undefined }),
        (error: Error) => ({ error })
      )
      void closing.then(() => (settled = true))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(settled).toBe(false)
      respond()
      responded = true
      expect(await (await response).text()).toBe('done')
      expect((await closing).error?.message).toBe('teardown failed')
    } finally {
      if (!responded) respond()
      drain.mockRestore()
    }
  })

  it('rejects an upgrade sent on an existing connection during shutdown', async () => {
    const port = await freePort()
    const listeners = await listen(app, config(port))
    const received = new Promise<void>((resolve) => {
      listeners.servers[0].once('connection', (accepted) => {
        accepted.once('data', () => resolve())
      })
    })
    const socket = createConnection({ port, host: '127.0.0.1' })
    let bytes = ''
    socket.on('data', (data) => (bytes += data.toString()))
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    // Keep the parser waiting on incomplete headers so closeIdleConnections
    // cannot remove the connection before the shutdown race is exercised.
    socket.write('GET /SASjsApi/code/session?ticket=test HTTP/1.1\r\n')
    await received
    const closing = listeners.close()
    socket.write(
      `Host: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\n' +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(bytes).toContain('503 Service Unavailable')
    } finally {
      socket.destroy()
      await closing
    }
  })

  it('should reject, naming the variable, when the port is already taken', async () => {
    const port = await freePort()
    const first = await listen(app, config(port))

    try {
      await expect(listen(app, config(port))).rejects.toThrow(
        `HTTP_PORT could not bind port ${port}`
      )
    } finally {
      await first.close()
    }
  })
})
