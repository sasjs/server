import cookieParser from 'cookie-parser'
import express from 'express'
import { createServer, Server } from 'http'
import { mkdtemp, readFile, rm } from 'fs/promises'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { tmpdir } from 'os'
import { join } from 'path'
import request from 'supertest'
import WebSocket from 'ws'
import { configureExpressSession } from '../app-modules'
import User from '../model/User'
import Permission from '../model/Permission'
import { RunTimeType, SECRETS } from '../utils'
import { RetainedSessionSockets } from './RetainedSessionSockets'

const describeUnix = process.platform === 'win32' ? describe.skip : describe

describeUnix('retained socket live authorization', () => {
  const env = { ...process.env }
  const saved = {
    root: process.sasjsRoot,
    drive: process.driveLoc,
    logs: process.logsLoc,
    node: process.nodeLoc,
    runtimes: process.runTimes,
    secrets: process.secrets
  }
  let mongo: MongoMemoryServer
  let server: Server
  let sockets: RetainedSessionSockets
  let root: string
  let userId: string
  let origin: string
  const username = 'retaineduser'
  const password = 'local-test-password'

  beforeAll(async () => {
    process.env.MODE = 'server'
    process.env.CORS = 'disable'
    delete process.env.TRUST_PROXY
    delete process.env.API_SERVER_URL
    delete process.env.LOCAL_LOGIN_ENABLED
    delete process.env.ADMIN_USERNAME
    process.secrets = SECRETS
    process.nodeLoc = process.execPath
    process.runTimes = [RunTimeType.JS]
    root = await mkdtemp(join(tmpdir(), 'retained-socket-security-'))
    process.sasjsRoot = root
    process.driveLoc = join(root, 'drive')
    process.logsLoc = join(root, 'logs')
    mongo = await MongoMemoryServer.create()
    await mongoose.connect(mongo.getUri())
    const user = await User.create({
      username,
      displayName: 'Socket User',
      password: User.hashPassword(password),
      isAdmin: false,
      isActive: true,
      needsToUpdatePassword: false
    })
    userId = user.uid
    await Permission.create({
      type: 'Route',
      setting: 'Grant',
      path: '/SASjsApi/code/execute',
      user: user._id
    })
    const app = express()
    app.use(cookieParser())
    app.use(express.json())
    configureExpressSession(app)
    const { setupRoutes } = await import('../routes/setupRoutes')
    setupRoutes(app)
    server = createServer(app)
    sockets = new RetainedSessionSockets([server])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as any).port}`
  }, 30000)

  afterAll(async () => {
    if (sockets) await sockets.drain()
    if (server)
      await new Promise<void>((resolve) => server.close(() => resolve()))
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase()
      await mongoose.connection.close()
    }
    if (mongo) await mongo.stop()
    if (root) await rm(root, { recursive: true, force: true })
    process.env = env
    process.sasjsRoot = saved.root
    process.driveLoc = saved.drive
    process.logsLoc = saved.logs
    process.nodeLoc = saved.node
    process.runTimes = saved.runtimes
    process.secrets = saved.secrets
  }, 30000)

  const open = async () => {
    const agent = request.agent(server)
    const home = await agent.get('/').expect(200)
    const token = /XSRF-TOKEN=([^;]+)/.exec(
      (home.headers['set-cookie'] as unknown as string[]).join(';')
    )![1]
    const login = await agent
      .post('/SASLogon/login')
      .set('x-xsrf-token', token)
      .send({ username, password })
      .expect(200)
    expect(login.body.loggedIn).toBe(true)
    const cookie = (login.headers['set-cookie'] as unknown as string[])
      .find((c) => c.startsWith('connect.sid='))!
      .split(';')[0]
    const issued = await agent
      .post('/SASjsApi/code/retained-session')
      .set('Origin', origin)
      .set('x-xsrf-token', token)
      .send({ runtime: 'js' })
      .expect(200)
    const ws = new WebSocket(
      `${origin.replace('http:', 'ws:')}/SASjsApi/code/session?ticket=${issued.body.ticket}`,
      { origin, headers: { cookie } }
    )
    let log = ''
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString())
      if (frame.type === 'log') log += frame.text
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    const baseline = join(root, `baseline-${Date.now()}-${Math.random()}`)
    ws.send(
      JSON.stringify({
        type: 'run',
        code: `require('fs').writeFileSync(${JSON.stringify(baseline)}, String(process.pid))`
      })
    )
    const deadline = Date.now() + 5000
    let pid = 0
    while (!pid && Date.now() < deadline) {
      pid = Number(await readFile(baseline, 'utf8').catch(() => '0'))
      if (!pid) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(pid).toBeGreaterThan(0)
    return { agent, ws, pid, log: () => log }
  }

  it('continues after the single-use ticket TTL while the login remains valid', async () => {
    const { ws } = await open()
    const marker = join(root, 'after-ticket-ttl')
    const realNow = Date.now
    const clock = jest
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + 61000)
    try {
      ws.send(
        JSON.stringify({
          type: 'run',
          code: `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`
        })
      )
      let contents = ''
      const deadline = realNow() + 5000
      while (!contents && realNow() < deadline) {
        contents = await readFile(marker, 'utf8').catch(() => '')
        if (!contents) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(contents).toBe('ok')
    } finally {
      clock.mockRestore()
      ws.terminate()
    }
  }, 15000)

  it.each(['logout', 'grant removal'])(
    'stops streaming without further input after %s',
    async (revocation) => {
      const { agent, ws, pid, log } = await open()
      try {
        ws.send(
          JSON.stringify({
            type: 'run',
            code: "setInterval(() => console.log('live-output'), 25)"
          })
        )
        const deadline = Date.now() + 3000
        while (!log().includes('live-output') && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10))
        expect(log()).toContain('live-output')
        const closed = new Promise<boolean>((resolve) =>
          ws.once('close', () => resolve(true))
        )
        if (revocation === 'logout')
          await agent.get('/SASLogon/logout').expect(200)
        else
          await Permission.deleteMany({
            user: userId,
            path: '/SASjsApi/code/execute'
          })
        const didClose = await Promise.race([
          closed,
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 7000)
          )
        ])
        expect(didClose).toBe(true)
        const afterClose = log()
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(log()).toBe(afterClose)
        const exitDeadline = Date.now() + 3000
        let alive = true
        while (alive && Date.now() < exitDeadline) {
          try {
            process.kill(pid, 0)
            await new Promise((resolve) => setTimeout(resolve, 10))
          } catch {
            alive = false
          }
        }
        expect(alive).toBe(false)
      } finally {
        ws.terminate()
        if (revocation === 'grant removal')
          await Permission.create({
            type: 'Route',
            setting: 'Grant',
            path: '/SASjsApi/code/execute',
            user: userId
          })
      }
    },
    15000
  )

  it('rejects a submission if logout happens while its user lookup is in flight', async () => {
    const { agent, ws } = await open()
    const marker = join(root, 'revoked-during-lookup')
    let release!: () => void
    let began!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      began = resolve
    })
    const original = User.findOne.bind(User)
    const lookup = jest.spyOn(User, 'findOne').mockImplementation(((
      ...args: any[]
    ) => {
      const query = (original as any)(...args)
      return (async () => {
        const user = await query
        began()
        await gate
        return user
      })() as any
    }) as any)
    try {
      const closed = new Promise<void>((resolve) =>
        ws.once('close', () => resolve())
      )
      ws.send(
        JSON.stringify({
          type: 'run',
          code: `require('fs').writeFileSync(${JSON.stringify(marker)}, 'EXECUTED')`
        })
      )
      await started
      await agent.get('/SASLogon/logout').expect(200)
      release()
      await Promise.race([
        closed,
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error('socket remained open')), 2000)
        )
      ])
      expect(await readFile(marker, 'utf8').catch(() => '')).toBe('')
    } finally {
      release()
      lookup.mockRestore()
      ws.terminate()
    }
  }, 15000)

  it('ends when the database identity changes after the socket opens', async () => {
    const { ws } = await open()
    const marker = join(root, 'changed-identity')
    try {
      await User.updateOne({ _id: userId }, { username: 'renameduser' })
      const closed = new Promise<void>((resolve) =>
        ws.once('close', () => resolve())
      )
      ws.send(
        JSON.stringify({
          type: 'run',
          code: `require('fs').writeFileSync(${JSON.stringify(marker)}, 'EXECUTED')`
        })
      )
      await closed
      expect(await readFile(marker, 'utf8').catch(() => '')).toBe('')
    } finally {
      ws.terminate()
      await User.updateOne({ _id: userId }, { username })
    }
  }, 15000)

  it.each(['logout', 'deactivation', 'grant removal'])(
    'stops the real REPL and rejects code after %s',
    async (revocation) => {
      const { agent, ws, pid } = await open()
      const marker = join(root, `revoked-${revocation.replace(/ /g, '-')}`)
      try {
        if (revocation === 'logout')
          await agent.get('/SASLogon/logout').expect(200)
        if (revocation === 'deactivation')
          await User.updateOne({ _id: userId }, { isActive: false })
        if (revocation === 'grant removal')
          await Permission.deleteMany({
            user: userId,
            path: '/SASjsApi/code/execute'
          })
        const closed = new Promise<boolean>((resolve) =>
          ws.once('close', () => resolve(true))
        )
        ws.send(
          JSON.stringify({
            type: 'run',
            code: `require('fs').writeFileSync(${JSON.stringify(marker)}, 'EXECUTED')`
          })
        )
        const didClose = await Promise.race([
          closed,
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(false), 1500)
          )
        ])
        const contents = await readFile(marker, 'utf8').catch(() => '')
        expect(contents).toBe('')
        expect(didClose).toBe(true)
        const deadline = Date.now() + 5000
        let alive = true
        while (alive && Date.now() < deadline) {
          try {
            process.kill(pid, 0)
            await new Promise((resolve) => setTimeout(resolve, 10))
          } catch {
            alive = false
          }
        }
        expect(alive).toBe(false)
      } finally {
        ws.terminate()
        await User.updateOne({ _id: userId }, { isActive: true })
        if (revocation === 'grant removal')
          await Permission.create({
            type: 'Route',
            setting: 'Grant',
            path: '/SASjsApi/code/execute',
            user: userId
          })
      }
    },
    15000
  )
})
