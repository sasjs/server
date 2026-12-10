import cookieParser from 'cookie-parser'
import express, { Express } from 'express'
import { mkdtemp, readdir, rm } from 'fs/promises'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { tmpdir } from 'os'
import { join } from 'path'
import request from 'supertest'

import { configureExpressSession } from '../../../app-modules'
import User from '../../../model/User'
import Permission from '../../../model/Permission'
import { retainedSessionStore } from '../../../retainedSessions/RetainedSessionStore'
import {
  generateAccessToken,
  saveTokensInDB,
  SECRETS,
  RunTimeType
} from '../../../utils'

const describeOnUnix = process.platform === 'win32' ? describe.skip : describe

const waitUntil = async (
  predicate: () => Promise<boolean>,
  timeoutMs = 10000
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code !== 'ESRCH'
  }
}

describeOnUnix('REST UUID retained sessions API', () => {
  let app: Express
  let mongo: MongoMemoryServer
  let root: string
  let bearerAlice: string
  let bearerBob: string
  let bearerNoGrant: string

  const saved = {
    mode: process.env.MODE,
    runTimes: process.env.RUN_TIMES,
    sasPath: process.env.SAS_PATH,
    root: process.sasjsRoot,
    drive: process.driveLoc,
    logs: process.logsLoc,
    sas: process.sasLoc,
    node: process.nodeLoc,
    runtime: process.runTimes,
    secrets: process.secrets
  }

  beforeAll(async () => {
    process.env.MODE = 'server'
    process.env.RUN_TIMES = 'sas,js'
    process.secrets = SECRETS
    process.nodeLoc = process.execPath
    process.sasLoc = join(
      __dirname,
      '../../../retainedSessions/lineModeStandIn.cjs'
    )
    process.env.SAS_PATH = process.sasLoc
    process.runTimes = [RunTimeType.SAS, RunTimeType.JS]

    root = await mkdtemp(join(tmpdir(), 'retained-rest-'))
    process.sasjsRoot = root
    process.driveLoc = join(root, 'drive')
    process.logsLoc = join(root, 'logs')

    mongo = await MongoMemoryServer.create()
    await mongoose.connect(mongo.getUri())

    const createBearerUser = async (
      username: string,
      grantExecute: boolean
    ) => {
      const user = await User.create({
        username,
        displayName: username,
        password: User.hashPassword('local-test-password'),
        isAdmin: false,
        isActive: true,
        needsToUpdatePassword: false
      })
      if (grantExecute) {
        await Permission.create({
          type: 'Route',
          setting: 'Grant',
          path: '/SASjsApi/code/execute',
          user: user._id
        })
      }
      const token = generateAccessToken({
        clientId: `client-${username}`,
        userId: user.uid
      })
      await saveTokensInDB(user.uid, `client-${username}`, token, 'refresh-tok')
      return token
    }

    bearerAlice = await createBearerUser('restalice', true)
    bearerBob = await createBearerUser('restbob', true)
    bearerNoGrant = await createBearerUser('restnogrant', false)

    app = express()
    app.use(cookieParser())
    app.use(express.json())
    configureExpressSession(app)
    const { setupRoutes } = await import('../../setupRoutes')
    setupRoutes(app)
  }, 30000)

  afterEach(async () => {
    await retainedSessionStore.reset()
  })

  afterAll(async () => {
    await retainedSessionStore.reset()
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase()
      await mongoose.connection.close()
    }
    if (mongo) await mongo.stop()
    if (root) await rm(root, { recursive: true, force: true })
    if (saved.mode === undefined) delete process.env.MODE
    else process.env.MODE = saved.mode
    if (saved.runTimes === undefined) delete process.env.RUN_TIMES
    else process.env.RUN_TIMES = saved.runTimes
    if (saved.sasPath === undefined) delete process.env.SAS_PATH
    else process.env.SAS_PATH = saved.sasPath
    process.sasjsRoot = saved.root
    process.driveLoc = saved.drive
    process.logsLoc = saved.logs
    process.sasLoc = saved.sas
    process.nodeLoc = saved.node
    process.runTimes = saved.runtime
    process.secrets = saved.secrets
  })

  it('creates a real JS REPL session via bearer auth, persists state across runs, isolates owners, and reaps on DELETE', async () => {
    const created = await request(app)
      .post('/SASjsApi/code/sessions')
      .set('Authorization', `Bearer ${bearerAlice}`)
      .send({ runtime: 'js' })
      .expect(201)

    const { sessionId } = created.body
    expect(sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(created.body.runtime).toBe('js')
    expect(created.body.state).toBe('live')

    await request(app)
      .post(`/SASjsApi/code/sessions/${sessionId}/run`)
      .set('Authorization', `Bearer ${bearerAlice}`)
      .send({
        code: "globalThis.persisted = 'alpha'; console.log('PID1=' + process.pid)"
      })
      .expect(202)

    let firstLog = ''
    let nextOffsets = { log: 0, print: 0, out: 0 }
    const gotFirst = await waitUntil(async () => {
      const res = await request(app)
        .get(`/SASjsApi/code/sessions/${sessionId}/output`)
        .set('Authorization', `Bearer ${bearerAlice}`)
        .query({
          logOffset: nextOffsets.log,
          printOffset: nextOffsets.print,
          outOffset: nextOffsets.out
        })
        .expect(200)
      firstLog += res.body.log
      nextOffsets = res.body.nextOffsets
      return /PID1=\d+/.test(firstLog)
    })
    expect(gotFirst).toBe(true)
    const pid = Number(firstLog.match(/PID1=(\d+)/)![1])
    expect(isPidAlive(pid)).toBe(true)

    // Foreign user cannot submit, read output, or delete Alice's session
    await request(app)
      .post(`/SASjsApi/code/sessions/${sessionId}/run`)
      .set('Authorization', `Bearer ${bearerBob}`)
      .send({ code: 'console.log("NO")' })
      .expect(404)
    await request(app)
      .get(`/SASjsApi/code/sessions/${sessionId}/output`)
      .set('Authorization', `Bearer ${bearerBob}`)
      .expect(404)
    await request(app)
      .delete(`/SASjsApi/code/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${bearerBob}`)
      .expect(404)

    // Second submission reuses the same Node process and sees persisted state
    await request(app)
      .post(`/SASjsApi/code/sessions/${sessionId}/run`)
      .set('Authorization', `Bearer ${bearerAlice}`)
      .send({
        code: "console.log('VAL2=' + persisted + ':PID2=' + process.pid)"
      })
      .expect(202)

    let secondLog = ''
    const gotSecond = await waitUntil(async () => {
      const res = await request(app)
        .get(`/SASjsApi/code/sessions/${sessionId}/output`)
        .set('Authorization', `Bearer ${bearerAlice}`)
        .query({
          logOffset: nextOffsets.log,
          printOffset: nextOffsets.print,
          outOffset: nextOffsets.out
        })
        .expect(200)
      secondLog += res.body.log
      nextOffsets = res.body.nextOffsets
      return secondLog.includes(`VAL2=alpha:PID2=${pid}`)
    })
    expect(gotSecond).toBe(true)
    expect(secondLog).not.toContain('PID1=')

    // DELETE terminates and reaps the real child process
    const deleted = await request(app)
      .delete(`/SASjsApi/code/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${bearerAlice}`)
      .expect(200)
    expect(deleted.body).toEqual({
      sessionId,
      state: 'ended',
      endReason: 'closed'
    })
    const reaped = await waitUntil(async () => !isPidAlive(pid), 5000)
    expect(reaped).toBe(true)

    await request(app)
      .get(`/SASjsApi/code/sessions/${sessionId}/output`)
      .set('Authorization', `Bearer ${bearerAlice}`)
      .expect(404)
  }, 30000)

  it('enforces authentication, execute permissions, and input validation', async () => {
    await request(app).post('/SASjsApi/code/sessions').send({}).expect(401)

    await request(app)
      .post('/SASjsApi/code/sessions')
      .set('Authorization', `Bearer ${bearerNoGrant}`)
      .send({ runtime: 'js' })
      .expect(403)

    await request(app)
      .post('/SASjsApi/code/sessions')
      .set('Authorization', `Bearer ${bearerAlice}`)
      .send({})
      .expect(400)

    await request(app)
      .post('/SASjsApi/code/sessions')
      .set('Authorization', `Bearer ${bearerAlice}`)
      .send({ runtime: 'py' })
      .expect(400)

    const created = await request(app)
      .post('/SASjsApi/code/sessions')
      .set('Authorization', `Bearer ${bearerAlice}`)
      .send({ runtime: 'js' })
      .expect(201)

    const { sessionId } = created.body

    await request(app)
      .post(`/SASjsApi/code/sessions/${sessionId}/run`)
      .set('Authorization', `Bearer ${bearerAlice}`)
      .send({ code: 123 })
      .expect(400)

    await request(app)
      .get(`/SASjsApi/code/sessions/${sessionId}/output?logOffset=-1`)
      .set('Authorization', `Bearer ${bearerAlice}`)
      .expect(400)

    await request(app)
      .delete(`/SASjsApi/code/sessions/${sessionId}`)
      .set('Authorization', `Bearer ${bearerAlice}`)
      .expect(200)
  }, 20000)

  it('streams log, print, and out from a SAS stand-in and cleans up the session folder on DELETE', async () => {
    const { chmod, mkdir, writeFile } = await import('fs/promises')
    const { dirname } = await import('path')
    const { sysInitCompiledPath } = await import('../../../utils')
    const standIn = join(
      __dirname,
      '../../../retainedSessions/lineModeStandIn.cjs'
    )
    const launcher = join(root, 'sas-standin.sh')
    await writeFile(
      launcher,
      `#!/bin/sh\nexec "${process.execPath}" "${standIn}" "$@"\n`
    )
    await chmod(launcher, 0o755)
    process.sasLoc = launcher
    process.env.SAS_PATH = launcher

    await mkdir(dirname(sysInitCompiledPath), { recursive: true })
    let createdSysInit = false
    try {
      await writeFile(sysInitCompiledPath, '/* init */\n', { flag: 'wx' })
      createdSysInit = true
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err
    }

    try {
      const created = await request(app)
        .post('/SASjsApi/code/sessions')
        .set('Authorization', `Bearer ${bearerAlice}`)
        .send({ runtime: 'sas' })
        .expect(201)
      expect(created.body.runtime).toBe('sas')
      const { sessionId } = created.body

      await request(app)
        .post(`/SASjsApi/code/sessions/${sessionId}/run`)
        .set('Authorization', `Bearer ${bearerAlice}`)
        .send({ code: JSON.stringify({ action: 'record', value: 'one' }) })
        .expect(202)

      let log = ''
      let print = ''
      let out = ''
      let offsets = { log: 0, print: 0, out: 0 }
      const received = await waitUntil(async () => {
        const res = await request(app)
          .get(`/SASjsApi/code/sessions/${sessionId}/output`)
          .set('Authorization', `Bearer ${bearerAlice}`)
          .query({
            logOffset: offsets.log,
            printOffset: offsets.print,
            outOffset: offsets.out
          })
          .expect(200)
        log += res.body.log
        print += res.body.print
        out += res.body.out
        offsets = res.body.nextOffsets
        return (
          log.includes('stand-in-log one') &&
          print.includes('stand-in-record') &&
          out.includes('out:one✓')
        )
      })
      expect(received).toBe(true)

      await request(app)
        .delete(`/SASjsApi/code/sessions/${sessionId}`)
        .set('Authorization', `Bearer ${bearerAlice}`)
        .expect(200)

      const sessionsDir = join(root, 'sessions')
      const remaining = await readdir(sessionsDir).catch(() => [])
      expect(remaining.filter((name) => name.startsWith('retained-'))).toEqual(
        []
      )
    } finally {
      if (createdSysInit) await rm(sysInitCompiledPath, { force: true })
    }
  }, 20000)
})
