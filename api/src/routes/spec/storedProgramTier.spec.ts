import path from 'path'
import { createFile, deleteFolder } from '@sasjs/utils'
import { Express } from 'express'
import mongoose, { Mongoose } from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import request from 'supertest'

import * as fileUtilModules from '../../utils/file'

const tmpFolder = path.join(process.cwd(), `tmp-tier-${process.pid}`)
const driveFolder = path.join(tmpFolder, 'files')

jest
  .spyOn(fileUtilModules, 'getFilesFolder')
  .mockImplementation(() => driveFolder)
jest
  .spyOn(fileUtilModules, 'getAppStreamConfigPath')
  .mockImplementation(() => path.join(tmpFolder, 'appStreamConfig.json'))

import appPromise from '../../app'
import {
  PermissionController,
  PermissionSettingForRoute,
  PermissionType,
  PrincipalType,
  UserController
} from '../../controllers/'
import { generateAccessToken, saveTokensInDB } from '../../utils'
import { RunTimeType } from '../../utils'

const clientId = 'someclientID'
const appLoc = '/Public/app'

/**
 * `/StoredProgram` stands where `/SASStoredProcess` and `/SASJobExecution`
 * stand, so it speaks the same two parameters they do: `_FILE=` for a file to
 * read, `_program=` for a program to run.
 *
 * What is pinned here is the routing - that `_program=` reaches the operation
 * that executes one (rather than the web shell, which answers every unmatched
 * path with 200), that the method travels, and that naming both parameters is
 * refused instead of silently choosing one. What a run *does* is the STP suite's
 * business.
 */
describe('the StoredProgram tier', () => {
  let app: Express
  let con: Mongoose
  let mongoServer: MongoMemoryServer
  let token: string

  beforeAll(async () => {
    app = await appPromise

    // a tier that runs a program needs a runtime; without one the execute route
    // fails on its own configuration and the test would prove nothing about
    // routing
    process.runTimes = [RunTimeType.JS]

    mongoServer = await MongoMemoryServer.create()
    con = await mongoose.connect(mongoServer.getUri())

    const userController = new UserController()
    await userController.createUser({
      displayName: 'Tier Admin',
      username: 'tierAdmin',
      password: 'adminPassword',
      isAdmin: true,
      isActive: true
    })

    const user = await userController.getUserByUsername(
      { user: { isAdmin: false } } as any,
      'tierAdmin'
    )
    token = generateAccessToken({ clientId, userId: user.uid })
    await saveTokensInDB(user.uid, clientId, token, 'refreshToken')

    await createFile(
      path.join(driveFolder, 'Public', 'app', 'services', 'web', 'main.js'),
      'console.log("streamed")'
    )
  })

  afterAll(async () => {
    await deleteFolder(tmpFolder)
    await con.connection.dropDatabase()
    await con.connection.close()
    await mongoServer.stop()
  })

  it.each(['/StoredProgram', '/SASJobExecution', '/SASJobExecution/'])(
    'routes _program on %s to the operation that runs one, not to the shell',
    async (tier) => {
      // the program is not on the drive, so the run refuses - the point is that
      // the refusal comes from the execute route (a 4xx naming the program) and
      // not from the web router, which answers an unmatched GET with the shell.
      // The estate spelling is the address a Viya build bakes its service links
      // in and cannot rewrite, with or without the trailing slash its own web
      // app spells it with
      const res = await request(app)
        .get(`${tier}?_program=${appLoc}/services/web/not-here`)
        .auth(token, { type: 'bearer' })

      expect(res.status).toEqual(400)
      // the execute route's own words, naming the program it could not find - so
      // the request reached it rather than the web shell
      expect(res.text).toContain(
        'The Program at (/Public/app/services/web/not-here) does not exist.'
      )
    }
  )

  it('rejects repeated program names like the direct API', async () => {
    for (const method of ['get', 'post'] as const) {
      const direct = await request(app)
        [method]('/SASjsApi/stp/execute?_program=/first&_program=/second')
        .auth(token, { type: 'bearer' })
        .expect(400)
      const tier = await request(app)
        [method]('/StoredProgram?_program=/first&%5fPrOgRaM=/second')
        .auth(token, { type: 'bearer' })
        .expect(400)
      expect(tier.text).toBe(direct.text)
    }
  })

  it('rejects mixed-case program and file conflicts on both tiers', async () => {
    for (const tier of ['/StoredProgram', '/SASJobExecution']) {
      const res = await request(app)
        .get(`${tier}?%5fPROGRAM=&_file=${appLoc}/services/web/main.js`)
        .auth(token, { type: 'bearer' })
        .expect(400)
      expect(res.text).toEqual(
        'Exactly one of "_program" and "_FILE" may be given.'
      )
    }
  })

  it('requires authentication for a mixed-case program', async () => {
    await request(app)
      .get(`/StoredProgram?_PROGRAM=${appLoc}/services/web/not-here`)
      .expect(401)
  })

  it.each(['/StoredProgram', '/SASJobExecution'])(
    'carries the method through on %s, so a posted program stays a post',
    async (tier) => {
      // the estate spelling runs a program without an emulated estate too - a
      // server with no Viya emulation still serves a Viya build's POSTs
      const res = await request(app)
        .post(`${tier}?_program=${appLoc}/services/web/not-here`)
        .auth(token, { type: 'bearer' })

      expect(res.status).toEqual(400)
      expect(res.text).toContain('does not exist')
    }
  )

  it.each(['/StoredProgram', '/SASJobExecution'])(
    'refuses a request that names a program and a file at once on %s',
    async (tier) => {
      const res = await request(app)
        .get(
          `${tier}?_program=${appLoc}/services/web/main&_FILE=${appLoc}/services/web/main.js`
        )
        .auth(token, { type: 'bearer' })
        .expect(400)

      expect(res.text).toEqual(
        'Exactly one of "_program" and "_FILE" may be given.'
      )
    }
  )

  it('decides the run on the execute rule, so a caller with no grant runs nothing', async () => {
    // the tier hands the request to the operation, so the operation's rule is
    // the one that decides - inherited rather than re-decided, and asserted here
    // because the tier is a second door to it
    const userController = new UserController()
    await userController.createUser({
      displayName: 'Tier User',
      username: 'tierUser',
      password: 'userPassword',
      isAdmin: false,
      isActive: true
    })

    const user = await userController.getUserByUsername(
      { user: { isAdmin: false } } as any,
      'tierUser'
    )
    const userToken = generateAccessToken({ clientId, userId: user.uid })
    await saveTokensInDB(user.uid, clientId, userToken, 'refreshToken')

    await request(app)
      .get(`/StoredProgram?_PrOgRaM=${appLoc}/services/web/main`)
      .auth(userToken, { type: 'bearer' })
      .expect(401)

    await request(app)
      .get(`/StoredProgram?_program=${appLoc}/services/web/main`)
      .auth(userToken, { type: 'bearer' })
      .expect(401)

    // and the same caller, granted the rule the operation is gated on, reaches
    // the run: the refusal that follows is the program's absence, not the gate
    await new PermissionController().createPermission({
      path: '/SASjsApi/stp/execute',
      type: PermissionType.route,
      setting: PermissionSettingForRoute.grant,
      principalType: PrincipalType.user,
      principalId: user.uid
    })

    const res = await request(app)
      .get(`/StoredProgram?_program=${appLoc}/services/web/not-here`)
      .auth(userToken, { type: 'bearer' })
      .expect(400)

    expect(res.text).toContain('does not exist')
  })

  it('still answers _FILE on the same tier', async () => {
    const res = await request(app)
      .get(`/StoredProgram?_FILE=${appLoc}/services/web/main.js`)
      .auth(token, { type: 'bearer' })
      .expect(200)

    expect(res.headers['content-type']).toContain('javascript')
    expect(res.text).toEqual('console.log("streamed")')
  })
})
