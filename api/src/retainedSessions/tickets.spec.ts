import express from 'express'
import session from 'express-session'
import cookieParser from 'cookie-parser'
import request from 'supertest'
import { createServer } from 'http'
import WebSocket from 'ws'
import { RetainedSessionSockets } from './RetainedSessionSockets'
import { consumeRetainedTicket, issueRetainedTicket } from './tickets'
import User from '../model/User'
import { getGrantedRoutes } from '../utils/routeAccess'

jest.mock('./RetainedSession', () => ({
  RetainedSession: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    finish: jest.fn().mockResolvedValue(undefined)
  }))
}))

jest.mock('../model/User', () => ({
  __esModule: true,
  default: { findOne: jest.fn() }
}))
jest.mock('../utils/routeAccess', () => ({ getGrantedRoutes: jest.fn() }))

jest.mock('../utils/getPreProgramVariables', () => ({
  getPreProgramVariables: () => ({})
}))
jest.mock('../utils/desktopAutoExec', () => ({
  getUserAutoExec: async () => ''
}))

const app = express()
app.use(express.json())
app.post('/ticket', (req, res, next) => {
  req.user = {
    userId: 'u',
    username: 'user',
    displayName: 'User',
    isAdmin: req.headers['x-test-admin'] !== 'false'
  } as any
  if (req.headers['x-test-session'] === 'yes') {
    req.session = { loggedIn: true, user: req.user } as any
    req.sessionID = 'fixture'
    req.sessionStore = {} as any
  }
  issueRetainedTicket(req).then(
    (result) => res.status(result.ok ? 200 : result.status).json(result),
    next
  )
})

describe('ticket issuance', () => {
  const env = { ...process.env }
  const originalSas = process.sasLoc
  const originalRunTimes = process.runTimes
  beforeEach(() => {
    process.env.MODE = 'desktop'
    process.env.CORS = 'disable'
    process.env.API_SERVER_URL = 'http://server.test'
    process.sasLoc = '/test/sas'
    process.runTimes = ['sas'] as any
  })
  afterAll(() => {
    process.env = env
    process.sasLoc = originalSas
    process.runTimes = originalRunTimes
  })

  it('rejects a real upgrade from a different allowed origin than the issuing origin', async () => {
    process.env.CORS = 'enable'
    process.env.WHITELIST = 'https://one.example https://two.example'
    const issued = await request(app)
      .post('/ticket')
      .set('Host', 'server.test')
      .set('Origin', 'https://one.example')
      .expect(200)
    const server = createServer()
    const sockets = new RetainedSessionSockets([server])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as any).port
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/SASjsApi/code/session?ticket=${issued.body.ticket}`,
          { origin: 'https://two.example' }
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
      expect(status).toBe(401)
    } finally {
      await sockets.drain()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('rejects a real upgrade after the issuing session is destroyed', async () => {
    process.env.MODE = 'server'
    const fixture = express()
    fixture.use(cookieParser())
    fixture.use(
      session({
        secret: 'test-secret',
        resave: false,
        saveUninitialized: false
      })
    )
    fixture.post('/login', (req, res) => {
      req.session.loggedIn = true
      req.session.user = {
        userId: 'u',
        username: 'user',
        isAdmin: true,
        isActive: true
      } as any
      res.sendStatus(200)
    })
    fixture.post('/ticket', (req, res, next) => {
      req.user = req.session.user
      issueRetainedTicket(req).then(
        (result) => res.status(result.ok ? 200 : result.status).json(result),
        next
      )
    })
    fixture.post('/logout', (req, res) =>
      req.session.destroy(() => res.sendStatus(200))
    )
    const agent = request.agent(fixture)
    const login = await agent.post('/login').expect(200)
    const cookie = (
      login.headers['set-cookie'] as unknown as string[]
    )[0].split(';')[0]
    const issued = await agent
      .post('/ticket')
      .set('Host', 'server.test')
      .set('Origin', 'http://server.test')
      .expect(200)
    await agent.post('/logout').expect(200)
    const server = createServer()
    const sockets = new RetainedSessionSockets([server])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as any).port
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/SASjsApi/code/session?ticket=${issued.body.ticket}`,
          {
            origin: 'http://server.test',
            headers: { host: 'server.test', cookie }
          }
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
      expect(status).toBe(401)
    } finally {
      await sockets.drain()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('starts the selected JS runtime over a real ticket and WebSocket', async () => {
    const previousNode = process.nodeLoc
    process.nodeLoc = process.execPath
    process.runTimes = ['js'] as any
    const server = createServer(app)
    const sockets = new RetainedSessionSockets([server])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const origin = `http://127.0.0.1:${(server.address() as any).port}`
      const issued = await request(server)
        .post('/ticket')
        .set('Origin', origin)
        .send({ runtime: 'js' })
        .expect(200)
      const ws = new WebSocket(
        `${origin.replace('http:', 'ws:')}/SASjsApi/code/session?ticket=${issued.body.ticket}`,
        { origin }
      )
      const output = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('JS output timeout')),
          5000
        )
        ws.on('open', () =>
          ws.send(
            JSON.stringify({
              type: 'run',
              code: 'console.log("retained-js-proof-7d4")'
            })
          )
        )
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString())
          if (
            frame.type === 'log' &&
            frame.text.includes('retained-js-proof-7d4')
          ) {
            clearTimeout(timer)
            resolve(frame.text)
          }
        })
        ws.on('error', reject)
      })
      expect(output).toContain('retained-js-proof-7d4')
      ws.terminate()
    } finally {
      await sockets.drain()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      process.nodeLoc = previousNode
    }
  }, 15000)

  it('refuses an unsupported runtime in the ticket request', async () => {
    process.env.API_SERVER_URL = 'http://server.test'
    const res = await request(app)
      .post('/ticket')
      .set('Host', 'server.test')
      .set('Origin', 'http://server.test')
      .send({ runtime: 'python' })
    expect(res.status).toBe(400)
  })

  it('fails closed at the bounded number of outstanding tickets', async () => {
    const issued: string[] = []
    for (let i = 0; i < 1024; i++) {
      const res = await request(app)
        .post('/ticket')
        .set('Host', 'server.test')
        .set('Origin', 'http://server.test')
      expect(res.status).toBe(200)
      issued.push(res.body.ticket)
    }
    const overflow = await request(app)
      .post('/ticket')
      .set('Host', 'server.test')
      .set('Origin', 'http://server.test')
    issued.forEach(consumeRetainedTicket)
    expect(overflow.status).toBe(503)
  }, 30000)

  it('issues 192-bit single-use tickets that expire', async () => {
    const post = () =>
      request(app)
        .post('/ticket')
        .set('Host', 'server.test')
        .set('Origin', 'http://server.test')
    const first = await post()
    expect(first.status).toBe(200)
    expect(first.body.ticket).toMatch(/^[a-f0-9]{48}$/)
    expect(consumeRetainedTicket(first.body.ticket)).toBeDefined()
    expect(consumeRetainedTicket(first.body.ticket)).toBeUndefined()
    const second = await post()
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 60000)
    expect(consumeRetainedTicket(second.body.ticket)).toBeUndefined()
    clock.mockRestore()
  })

  it('checks the execute grant for server-mode non-admins', async () => {
    process.env.MODE = 'server'
    ;(User.findOne as jest.Mock).mockResolvedValue({ _id: 'u' })
    const post = () =>
      request(app)
        .post('/ticket')
        .set('Host', 'server.test')
        .set('Origin', 'http://server.test')
        .set('x-test-session', 'yes')
        .set('Cookie', 'connect.sid=fixture')
        .set('x-test-admin', 'false')
    ;(getGrantedRoutes as jest.Mock).mockResolvedValue([])
    expect((await post()).status).toBe(403)
    ;(getGrantedRoutes as jest.Mock).mockResolvedValue([
      '/SASjsApi/code/execute'
    ])
    const allowed = await post()
    expect(allowed.status).toBe(200)
    consumeRetainedTicket(allowed.body.ticket)
  })

  it('refuses server-mode ticket issuance without a logged-in session even for an admin identity', async () => {
    process.env.MODE = 'server'
    const res = await request(app)
      .post('/ticket')
      .set('Host', 'server.test')
      .set('Origin', 'http://server.test')
    expect(res.status).toBe(401)
  })

  it('refuses desktop POSTs from a foreign origin', async () => {
    const res = await request(app)
      .post('/ticket')
      .set('Host', 'server.test')
      .set('Origin', 'http://evil.test')
    expect(res.status).toBe(403)
  })
})
