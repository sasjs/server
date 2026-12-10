import cookieParser from 'cookie-parser'
import express, { Express } from 'express'
import { mkdtemp, rm } from 'fs/promises'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { tmpdir } from 'os'
import { join } from 'path'
import request from 'supertest'

import { configureExpressSession } from '../../../app-modules'
import User from '../../../model/User'
import Permission from '../../../model/Permission'
import { consumeRetainedTicket } from '../../../retainedSessions/tickets'
import {
  generateAccessToken,
  saveTokensInDB,
  SECRETS,
  RunTimeType
} from '../../../utils'

// This mounts the actual router tree and middleware, including login and the
// /code guard. MongoDB holds users, permissions and bearer records; under Jest
// configureExpressSession uses express-session's in-memory store, not MongoStore.
// No SAS process is started: the configured path is a capability fixture.
const describeOnUnix = process.platform === 'win32' ? describe.skip : describe

describeOnUnix('retained tickets with server authentication', () => {
  let app: Express
  let mongo: MongoMemoryServer
  let root: string
  let userId: string
  let bearer: string
  const username = 'retaineduser'
  const password = 'local-test-password'
  const route = '/SASjsApi/code/retained-session'
  const saved = {
    mode: process.env.MODE,
    apiServerUrl: process.env.API_SERVER_URL,
    sasPath: process.env.SAS_PATH,
    runTimes: process.env.RUN_TIMES,
    admin: process.env.ADMIN_USERNAME,
    cors: process.env.CORS,
    whitelist: process.env.WHITELIST,
    trust: process.env.TRUST_PROXY,
    localLogin: process.env.LOCAL_LOGIN_ENABLED,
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
    process.env.API_SERVER_URL = 'http://server.test'
    process.env.SAS_PATH = '/test/not-a-sas-executable'
    process.env.RUN_TIMES = 'sas'
    process.env.CORS = 'disable'
    delete process.env.TRUST_PROXY
    delete process.env.LOCAL_LOGIN_ENABLED
    delete process.env.ADMIN_USERNAME
    process.secrets = SECRETS
    process.sasLoc = '/test/not-a-sas-executable'
    process.runTimes = [RunTimeType.SAS]
    root = await mkdtemp(join(tmpdir(), 'retained-auth-'))
    process.sasjsRoot = root
    process.driveLoc = join(root, 'drive')
    process.logsLoc = join(root, 'logs')
    mongo = await MongoMemoryServer.create()
    await mongoose.connect(mongo.getUri())
    const user = await User.create({
      username,
      displayName: 'Retained User',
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
    bearer = generateAccessToken({ clientId: 'retained-client', userId })
    await saveTokensInDB(userId, 'retained-client', bearer, 'test-refresh')
    app = express()
    app.use(cookieParser())
    app.use(express.json())
    configureExpressSession(app)
    const { setupRoutes } = await import('../../setupRoutes')
    setupRoutes(app)
  }, 30000)

  afterAll(async () => {
    jest.restoreAllMocks()
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase()
      await mongoose.connection.close()
    }
    if (mongo) await mongo.stop()
    if (root) await rm(root, { recursive: true, force: true })
    for (const [key, value] of Object.entries({
      MODE: saved.mode,
      API_SERVER_URL: saved.apiServerUrl,
      SAS_PATH: saved.sasPath,
      RUN_TIMES: saved.runTimes,
      ADMIN_USERNAME: saved.admin,
      CORS: saved.cors,
      WHITELIST: saved.whitelist,
      TRUST_PROXY: saved.trust,
      LOCAL_LOGIN_ENABLED: saved.localLogin
    })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    process.sasjsRoot = saved.root
    process.driveLoc = saved.drive
    process.logsLoc = saved.logs
    process.sasLoc = saved.sas
    process.nodeLoc = saved.node
    process.runTimes = saved.runtime
    process.secrets = saved.secrets
  })

  const login = async () => {
    const agent = request.agent(app)
    const home = await agent.get('/').expect(200)
    const cookies = home.headers['set-cookie'] as unknown as string[]
    const token = /XSRF-TOKEN=([^;]+)/.exec(cookies.join(';'))?.[1]
    expect(token).toBeTruthy()
    expect(cookies.some((cookie) => cookie.startsWith('connect.sid='))).toBe(
      true
    )
    const response = await agent
      .post('/SASLogon/login')
      .set('x-xsrf-token', token!)
      .send({ username, password })
      .expect(200)
    expect(response.body.loggedIn).toBe(true)
    return { agent, token: token! }
  }

  const post = (agent: ReturnType<typeof request.agent>) =>
    agent
      .post(route)
      .set('Host', 'server.test')
      .set('Origin', 'http://server.test')

  it('refuses a request without a login', async () => {
    await post(request.agent(app)).expect(401)
  })

  it('issues a single-use ticket to a logged-in non-admin with execute grant and CSRF', async () => {
    const { agent, token } = await login()
    const response = await post(agent).set('x-xsrf-token', token).expect(200)
    expect(response.body.ticket).toMatch(/^[a-f0-9]{48}$/)
    const entry = consumeRetainedTicket(response.body.ticket)
    expect(entry?.user.userId).toBe(userId)
    expect(entry?.user.username).toBe(username)
    expect(consumeRetainedTicket(response.body.ticket)).toBeUndefined()
  })

  it.each(['missing', 'invalid', 'other-session'])(
    'refuses a %s CSRF token',
    async (variant) => {
      const { agent } = await login()
      const foreign =
        variant === 'other-session' ? (await login()).token : 'invalid'
      const req = post(agent)
      if (variant !== 'missing') req.set('x-xsrf-token', foreign)
      const response = await req.expect(400)
      expect(response.text).toBe('Invalid CSRF token!')
    }
  )

  it('refuses a logged-in non-admin without an execute grant', async () => {
    const { agent, token } = await login()
    const rule = await Permission.findOneAndDelete({
      user: userId,
      path: '/SASjsApi/code/execute'
    })
    try {
      const response = await post(agent).set('x-xsrf-token', token).expect(403)
      expect(response.text).toBe(
        'You are not permitted to run code on this server.'
      )
    } finally {
      jest.restoreAllMocks()
      if (rule)
        await Permission.create({
          user: rule.user,
          path: rule.path,
          type: rule.type,
          setting: rule.setting
        })
    }
  })

  it('refuses a user deactivated after login', async () => {
    const { agent, token } = await login()
    await User.updateOne({ _id: userId }, { isActive: false })
    try {
      await post(agent).set('x-xsrf-token', token).expect(401)
    } finally {
      await User.updateOne({ _id: userId }, { isActive: true })
    }
  })

  it('enforces the initial admin password gate after login', async () => {
    const { agent, token } = await login()
    process.env.ADMIN_USERNAME = username
    await User.updateOne(
      { _id: userId },
      { isAdmin: true, needsToUpdatePassword: true }
    )
    try {
      const response = await post(agent).set('x-xsrf-token', token).expect(403)
      expect(response.text).toBe('Password update required')
    } finally {
      delete process.env.ADMIN_USERNAME
      await User.updateOne(
        { _id: userId },
        { isAdmin: false, needsToUpdatePassword: false }
      )
    }
  })

  it('refuses a foreign origin despite valid login and CSRF', async () => {
    const { agent, token } = await login()
    const response = await post(agent)
      .set('Origin', 'http://attacker.test')
      .set('x-xsrf-token', token)
      .expect(403)
    expect(response.text).toBe('Forbidden origin')
  })

  it('accepts an explicitly whitelisted cross-origin session', async () => {
    const { agent, token } = await login()
    process.env.CORS = 'enable'
    process.env.WHITELIST = 'https://studio.example.test'
    try {
      const response = await post(agent)
        .set('Origin', 'https://studio.example.test')
        .set('x-xsrf-token', token)
        .expect(200)
      expect(consumeRetainedTicket(response.body.ticket)?.user.userId).toBe(
        userId
      )
    } finally {
      process.env.CORS = 'disable'
      delete process.env.WHITELIST
    }
  })

  it('refuses a valid bearer without a browser login session', async () => {
    // Prove the bearer itself authenticates, rather than passing with a bad token.
    await request(app)
      .get('/SASjsApi/user')
      .auth(bearer, { type: 'bearer' })
      .expect(200)
    await post(request.agent(app)).auth(bearer, { type: 'bearer' }).expect(401)
  })

  it('refuses issuance when SAS is not among configured runtimes', async () => {
    const { agent, token } = await login()
    process.runTimes = [RunTimeType.JS]
    process.nodeLoc = undefined
    try {
      const capability = await agent.get(route).expect(200)
      expect(capability.body).toEqual({
        available: false,
        runtimes: { sas: false, js: false }
      })
      await post(agent).set('x-xsrf-token', token).expect(404)
    } finally {
      process.runTimes = [RunTimeType.SAS]
      process.nodeLoc = saved.node
    }
  })
})
