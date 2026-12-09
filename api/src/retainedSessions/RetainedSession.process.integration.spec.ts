import express from 'express'
import session from 'express-session'
import cookieParser from 'cookie-parser'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import User from '../model/User'
import Permission from '../model/Permission'
import { createServer, Server } from 'http'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import WebSocket from 'ws'
import router from '../routes/api/code'
import { RetainedSessionSockets } from './RetainedSessionSockets'

// The fixture is a Node stdin/stdout stand-in, not SAS. Only the compiled-init
// location is redirected; the real router, ticket store, socket manager and
// session controller are exercised. Authentication is injected, not tested.
let root: string
jest.mock('../utils/file', () => {
  const actual = jest.requireActual('../utils/file')
  Object.defineProperty(actual, 'sysInitCompiledPath', {
    get: () => path.join(root, 'sysinit.sas')
  })
  return actual
})

type Frame = { type: string; text?: string; reason?: string; exitCode?: number }
type Client = { ws: WebSocket; frames: Frame[] }
const waitFor = async (
  check: () => boolean | Promise<boolean>,
  label: string
) => {
  const deadline = Date.now() + 4000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const exists = async (p: string) =>
  fs.stat(p).then(
    () => true,
    (error) => {
      if (error.code === 'ENOENT') return false
      throw error
    }
  )
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}
const bounded = async <T>(promise: Promise<T>, label: string): Promise<T> => {
  let timer: NodeJS.Timeout
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 4000)
      })
    ])
  } finally {
    clearTimeout(timer!)
  }
}

// The production capability is deliberately Unix-only.
const describeUnix = process.platform === 'win32' ? describe.skip : describe

describeUnix(
  'retained sockets with a real Node line-mode stand-in (not SAS)',
  () => {
    let server: Server
    let sockets: RetainedSessionSockets
    let origin: string
    let clients: WebSocket[]
    let mongo: MongoMemoryServer
    let sessionCookie: string
    let fixtureUser: any
    const saved = {
      mode: process.env.MODE,
      cors: process.env.CORS,
      trust: process.env.TRUST_PROXY,
      sas: process.sasLoc,
      runtimes: process.runTimes,
      root: process.sasjsRoot,
      drive: process.driveLoc
    }

    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-process-'))
      await fs.writeFile(
        path.join(root, 'sysinit.sas'),
        '/* test compiled init */'
      )
      // Copy the fixture into an executable with this Node's exact interpreter.
      const source = await fs.readFile(
        path.join(__dirname, 'lineModeStandIn.cjs'),
        'utf8'
      )
      const executable = path.join(root, 'node-line-mode-stand-in')
      await fs.writeFile(executable, `#!${process.execPath}\n${source}`, {
        mode: 0o755
      })
      process.env.MODE = 'server'
      process.env.CORS = 'disable'
      delete process.env.TRUST_PROXY
      process.sasLoc = executable
      process.runTimes = ['sas'] as typeof process.runTimes
      process.sasjsRoot = root
      process.driveLoc = path.join(root, 'drive')
      clients = []
      mongo = await MongoMemoryServer.create()
      await mongoose.connect(mongo.getUri())
      const dbUser = await User.create({
        username: 'fixture',
        password: 'fixture-password',
        displayName: 'Fixture',
        isAdmin: true,
        isActive: true,
        needsToUpdatePassword: false
      })
      fixtureUser = {
        userId: dbUser.uid,
        username: dbUser.username,
        displayName: dbUser.displayName,
        isAdmin: true,
        isActive: true
      }
      const app = express()
      app.use(cookieParser())
      app.use(
        session({
          secret: 'fixture-secret',
          resave: false,
          saveUninitialized: false
        })
      )
      app.post('/login', (req, res) => {
        req.session.loggedIn = true
        req.session.user = req.headers['x-test-switch']
          ? { ...fixtureUser, userId: 'different' }
          : fixtureUser
        res.sendStatus(200)
      })
      app.use((req, _res, next) => {
        req.user = req.session.user
        next()
      })
      app.use('/SASjsApi/code', router)
      server = createServer(app)
      sockets = new RetainedSessionSockets([server])
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      origin = `http://127.0.0.1:${(server.address() as any).port}`
      const login = await fetch(`${origin}/login`, { method: 'POST' })
      sessionCookie = login.headers.get('set-cookie')!.split(';')[0]
    })

    afterEach(async () => {
      // Last-resort kill for failed assertions or deliberate mutation runs. The
      // marker is written by the child itself in this test's private directory.
      for (const ws of clients) ws.terminate()
      const sessions = path.join(root, 'sessions')
      const folders = await fs.readdir(sessions).catch(() => [] as string[])
      for (const folder of folders) {
        const marker = path.join(sessions, folder, 'stand-in.pid')
        const pid = Number(await fs.readFile(marker, 'utf8').catch(() => '0'))
        if (pid > 0 && alive(pid)) {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            /* already gone */
          }
        }
      }
      if (sockets)
        await bounded(sockets.drain(), 'test cleanup drain').catch(() => {})
      if (server)
        await bounded(
          new Promise<void>((resolve) => server.close(() => resolve())),
          'server close'
        )
      await mongoose.disconnect()
      if (mongo) await mongo.stop()
      await fs.rm(root, { recursive: true, force: true })
      for (const [key, value] of Object.entries({
        MODE: saved.mode,
        CORS: saved.cors,
        TRUST_PROXY: saved.trust
      })) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      process.sasLoc = saved.sas
      process.runTimes = saved.runtimes
      process.sasjsRoot = saved.root
      process.driveLoc = saved.drive
    })

    const issue = async () => {
      const response = await bounded(
        fetch(`${origin}/SASjsApi/code/retained-session`, {
          method: 'POST',
          headers: { Origin: origin, Cookie: sessionCookie }
        }),
        'ticket request'
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as { ticket: string }
      expect(body.ticket).toMatch(/^[a-f0-9]{48}$/)
      return body.ticket
    }
    const connect = async (ticket: string): Promise<Client> => {
      const ws = new WebSocket(
        `${origin.replace('http:', 'ws:')}/SASjsApi/code/session?ticket=${ticket}`,
        { origin, headers: { cookie: sessionCookie } }
      )
      clients.push(ws)
      const frames: Frame[] = []
      ws.on('message', (data) => frames.push(JSON.parse(data.toString())))
      await bounded(
        new Promise<void>((resolve, reject) => {
          ws.once('open', resolve)
          ws.once('error', reject)
        }),
        'socket open'
      )
      return { ws, frames }
    }
    const text = (client: Client, type: string) =>
      client.frames
        .filter((f) => f.type === type)
        .map((f) => f.text || '')
        .join('')
    const run = (client: Client, message: object) =>
      client.ws.send(
        JSON.stringify({ type: 'run', code: JSON.stringify(message) })
      )
    const ready = async (client: Client) => {
      await waitFor(
        () => /stand-in-ready \d+/.test(text(client, 'print')),
        'stand-in ready'
      )
      const pid = Number(/stand-in-ready (\d+)/.exec(text(client, 'print'))![1])
      const sessions = path.join(root, 'sessions')
      const folders = await fs.readdir(sessions)
      expect(folders).toHaveLength(1)
      const folder = path.join(sessions, folders[0])
      expect(
        Number(await fs.readFile(path.join(folder, 'stand-in.pid'), 'utf8'))
      ).toBe(pid)
      expect(alive(pid)).toBe(true)
      return { pid, folder }
    }

    it('rejects a revoked execute grant on a real upgrade', async () => {
      await User.updateOne({ _id: fixtureUser.userId }, { isAdmin: false })
      fixtureUser.isAdmin = false
      await fetch(`${origin}/login`, {
        method: 'POST',
        headers: { Cookie: sessionCookie }
      })
      await Permission.create({
        type: 'Route',
        setting: 'Grant',
        path: '/SASjsApi/code/execute',
        user: fixtureUser.userId
      })
      const ticket = await issue()
      await Permission.deleteMany({ user: fixtureUser.userId })
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `${origin.replace('http:', 'ws:')}/SASjsApi/code/session?ticket=${ticket}`,
          { origin, headers: { cookie: sessionCookie } }
        )
        clients.push(ws)
        ws.once('open', () => {
          ws.terminate()
          resolve(101)
        })
        ws.once('unexpected-response', (_req, response) => {
          response.resume()
          resolve(response.statusCode!)
        })
        ws.once('error', reject)
      })
      expect(status).toBe(401)
    })

    it.each([
      'deactivated',
      'demoted',
      'renamed',
      'session-replaced',
      'wrong-cookie'
    ])('rejects upgrade after %s', async (change) => {
      const ticket = await issue()
      if (change === 'deactivated')
        await User.updateOne({ _id: fixtureUser.userId }, { isActive: false })
      if (change === 'demoted')
        await User.updateOne({ _id: fixtureUser.userId }, { isAdmin: false })
      if (change === 'renamed')
        await User.updateOne(
          { _id: fixtureUser.userId },
          { username: 'different' }
        )
      if (change === 'session-replaced') {
        await fetch(`${origin}/login`, {
          method: 'POST',
          headers: { Cookie: sessionCookie, 'x-test-switch': 'yes' }
        })
      }
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `${origin.replace('http:', 'ws:')}/SASjsApi/code/session?ticket=${ticket}`,
          {
            origin,
            headers: {
              cookie:
                change === 'wrong-cookie' ? 'connect.sid=wrong' : sessionCookie
            }
          }
        )
        clients.push(ws)
        ws.once('open', () => {
          ws.terminate()
          resolve(101)
        })
        ws.once('unexpected-response', (_req, response) => {
          response.resume()
          resolve(response.statusCode!)
        })
        ws.once('error', reject)
      })
      expect(status).toBe(401)
    })

    it('retains one real process across two submissions, streams output, rejects replay and reaps on exit', async () => {
      const ticket = await issue()
      const client = await connect(ticket)
      const { pid, folder } = await ready(client)
      const replay = new WebSocket(
        `${origin.replace('http:', 'ws:')}/SASjsApi/code/session?ticket=${ticket}`,
        { origin, headers: { cookie: sessionCookie } }
      )
      clients.push(replay)
      const status = await bounded(
        new Promise<number>((resolve, reject) => {
          replay.once('unexpected-response', (_req, response) => {
            response.resume()
            resolve(response.statusCode!)
          })
          replay.once('open', () => reject(new Error('ticket replay accepted')))
          replay.once('error', reject)
        }),
        'replay refusal'
      )
      expect(status).toBe(401)
      run(client, { action: 'record', value: 'first' })
      await waitFor(
        () =>
          text(client, 'out').includes('out:first✓\n') &&
          text(client, 'print').includes(`stand-in-record ${pid} 1 first`) &&
          text(client, 'log').includes('stand-in-log first'),
        'first streamed submission'
      )
      expect(alive(pid)).toBe(true)
      expect(client.frames.some((frame) => frame.type === 'ended')).toBe(false)
      run(client, { action: 'record', value: 'second' })
      await waitFor(
        () =>
          text(client, 'out').includes('out:second✓\n') &&
          text(client, 'print').includes(`stand-in-record ${pid} 2 second`) &&
          text(client, 'log').includes('stand-in-log second'),
        'second streamed submission'
      )
      expect(alive(pid)).toBe(true)
      run(client, { action: 'exit' })
      await waitFor(
        () => client.frames.some((frame) => frame.type === 'ended'),
        'child exit frame'
      )
      expect(text(client, 'out')).toBe('out:first✓\nout:second✓\nout:final\n')
      expect(client.frames[client.frames.length - 1]).toEqual({
        type: 'ended',
        reason: 'exited',
        exitCode: 0
      })
      await waitFor(
        async () => !alive(pid) && !(await exists(folder)),
        'exit process and folder cleanup'
      )
    })

    it('reaps the process and removes its folder when the socket closes', async () => {
      const client = await connect(await issue())
      const { pid, folder } = await ready(client)
      client.ws.close()
      await waitFor(
        async () => !alive(pid) && !(await exists(folder)),
        'socket-close cleanup'
      )
    })

    it('awaits process and folder cleanup during shutdown', async () => {
      const client = await connect(await issue())
      const { pid, folder } = await ready(client)
      await bounded(sockets.drain(), 'shutdown drain')
      expect(alive(pid)).toBe(false)
      expect(await exists(folder)).toBe(false)
      await waitFor(
        () => client.frames.some((frame) => frame.type === 'ended'),
        'shutdown ended frame'
      )
      expect(client.frames).toContainEqual({
        type: 'ended',
        reason: 'shutdown'
      })
    })
  }
)
