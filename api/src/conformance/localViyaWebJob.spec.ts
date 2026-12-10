import express from 'express'
import cookieParser from 'cookie-parser'
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  copyFile,
  readdir,
  unlink,
  readFile,
  rename,
  symlink
} from 'fs/promises'
import { spawn } from 'child_process'
import { tmpdir } from 'os'
import { join } from 'path'
import { Server, request as httpRequest } from 'http'
import request from 'supertest'
import SASjs from '@sasjs/adapter/node'
import { ServerType } from '@sasjs/utils/types'
import { configureBodyParsers } from '../app-modules'
import { ModeType, RunTimeType, SECRETS } from '../utils'
import { getSessionController } from '../controllers/internal/Session'
import { ExecutionController } from '../controllers/internal/Execution'
import { SessionState } from '../types'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { UserController } from '../controllers'
import { generateAccessToken, saveTokensInDB } from '../utils'
import * as authorization from '../middlewares/authorize'

jest.unmock('axios')

const mockContext = 'SASjs Mock context'

describe('local Viya web jobs', () => {
  let root: string
  let app: express.Express
  let listener: Server
  const saved = {
    root: process.sasjsRoot,
    drive: process.driveLoc,
    logs: process.logsLoc,
    secrets: process.secrets,
    runtimes: process.runTimes,
    node: process.nodeLoc,
    logger: process.logger,
    mode: process.env.MODE,
    emulate: process.env.EMULATE_VIYA
  }
  const trace: {
    method: string
    url: string
    status?: number
    contentType?: string
    contentLength?: string
  }[] = []
  let onResponseClose: (() => void) | undefined
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'local-viya-'))
    process.sasjsRoot = root
    process.driveLoc = join(root, 'drive')
    process.logsLoc = join(root, 'logs')
    process.secrets = SECRETS
    process.runTimes = [RunTimeType.JS]
    process.nodeLoc = process.execPath
    process.logger = { info: () => {}, warn: () => {}, error: () => {} } as any
    process.env.MODE = ModeType.Desktop
    process.env.EMULATE_VIYA = 'true'
    const folder = join(root, 'drive/files/Public/bridge')
    await mkdir(folder, { recursive: true })
    await mkdir(join(root, 'uploads'), { recursive: true })
    await writeFile(
      join(folder, 'capture.js'),
      `_webout = JSON.stringify({program: _program, tables: typeof sasjs_tables === 'undefined' ? null : sasjs_tables, data: typeof sasjs1data === 'undefined' ? null : sasjs1data, count: _WEBIN_FILE_COUNT, upload: _WEBIN_FILE_COUNT ? fs.readFileSync(_WEBIN_FILEREF1, 'utf8') : null})`
    )
    app = express()
    app.use((req, res, next) => {
      const entry = {
        method: req.method,
        url: req.originalUrl,
        status: 0,
        contentType: req.headers['content-type'],
        contentLength: req.headers['content-length']
      }
      trace.push(entry)
      res.once('close', () => onResponseClose?.())
      res.once('finish', () => {
        entry.status = res.statusCode
      })
      next()
    })
    app.use(cookieParser())
    configureBodyParsers(app)
    const { setupRoutes } = await import('../routes/setupRoutes')
    setupRoutes(app)
    listener = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => listener.once('listening', resolve))
  })
  afterAll(async () => {
    if (listener)
      await new Promise<void>((resolve) => listener.close(() => resolve()))
    if (root) await rm(root, { recursive: true, force: true })
    process.sasjsRoot = saved.root
    process.driveLoc = saved.drive
    process.logsLoc = saved.logs
    process.secrets = saved.secrets
    process.runTimes = saved.runtimes
    process.nodeLoc = saved.node
    process.logger = saved.logger
    if (saved.mode === undefined) delete process.env.MODE
    else process.env.MODE = saved.mode
    if (saved.emulate === undefined) delete process.env.EMULATE_VIYA
    else process.env.EMULATE_VIYA = saved.emulate
  })
  it('runs an explicitly enabled registered task twin and rejects an unknown task', async () => {
    const previousJobs = process.env.LOCAL_VIYA_JS_JOBS
    try {
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        '/Public/bridge/task': '/Public/bridge/capture.js'
      })
      const response = await request(listener)
        .post(
          '/SASJobExecution/?_program=/Public/bridge/task&_executionTasks=true'
        )
        .field('sasjs_tables', 'table1')
        .field('sasjs1data', 'col:$char8.\r\nhello\r\n')
        .expect(200)
      expect(JSON.parse(response.text)).toMatchObject({
        program: '/Public/bridge/task',
        tables: 'table1',
        data: 'col:$char8.\r\nhello\r\n'
      })
      const uploaded = await request(listener)
        .post(
          '/SASJobExecution/?_program=/Public/bridge/task&_executionTasks=true'
        )
        .attach(
          'table1',
          Buffer.from('col:$char8.\r\nhello;\r\n'),
          'table1.csv'
        )
        .expect(200)
      expect(JSON.parse(uploaded.text)).toMatchObject({
        program: '/Public/bridge/task',
        count: 1,
        upload: 'col:$char8.\r\nhello;\r\n'
      })
      await request(listener)
        .post(
          '/SASJobExecution/?_program=/Public/bridge/capture&_executionTasks=true'
        )
        .expect(400)
      await request(listener)
        .post('/SASJobExecution/?_program=constructor&_executionTasks=true')
        .expect(400)
      await request(listener)
        .post(
          '/SASJobExecution/?_program=/Public/bridge/task&_executionTasks=true&_executionTasks=true'
        )
        .expect(400)
      delete process.env.LOCAL_VIYA_JS_JOBS
      await request(listener)
        .post(
          '/SASJobExecution/?_program=/Public/bridge/task&_executionTasks=true'
        )
        .expect(400)
    } finally {
      if (previousJobs === undefined) delete process.env.LOCAL_VIYA_JS_JOBS
      else process.env.LOCAL_VIYA_JS_JOBS = previousJobs
    }
  })

  it.each(['', '&_debug=128'])(
    'returns HTTP 400 when a registered task twin crashes (debug query: %s)',
    async (debug) => {
      const previousJobs = process.env.LOCAL_VIYA_JS_JOBS
      try {
        await writeFile(
          join(root, 'drive/files/Public/bridge/crash.js'),
          `throw new Error('task fixture crash')`
        )
        process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
          '/Public/bridge/task': '/Public/bridge/crash.js'
        })
        const response = await request(listener)
          .post(
            `/SASJobExecution/?_program=/Public/bridge/task&_executionTasks=true${debug}`
          )
          .expect(400)
        expect(response.text).not.toContain('task fixture crash')
      } finally {
        if (previousJobs === undefined) delete process.env.LOCAL_VIYA_JS_JOBS
        else process.env.LOCAL_VIYA_JS_JOBS = previousJobs
      }
    }
  )

  it('preserves regular STP crash responses', async () => {
    await writeFile(
      join(root, 'drive/files/Public/bridge/regular-crash.js'),
      `throw new Error('regular STP fixture crash')`
    )
    const response = await request(listener)
      .post('/SASjsApi/stp/execute?_program=/Public/bridge/regular-crash')
      .expect(200)
    expect(response.text).toContain('regular STP fixture crash')
  })

  it('returns parseable debug output for an enabled task twin', async () => {
    const previousJobs = process.env.LOCAL_VIYA_JS_JOBS
    try {
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        '/Public/bridge/task': '/Public/bridge/capture.js'
      })
      const response = await request(listener)
        .post(
          '/SASJobExecution/?_program=/Public/bridge/task&_executionTasks=true&_debug=128'
        )
        .field('sasjs1data', '</script><script>evil()</script>')
        .expect(200)
      expect(response.headers['content-type']).toMatch(/text\/html/)
      const match = /src=(\/SASJobExecution\/\?_fileid=[^ >]+)/.exec(
        response.text
      )
      expect(match).not.toBeNull()
      const webout = await request(listener).get(match![1]).expect(200)
      expect(JSON.parse(webout.text).data).toBe(
        '</script><script>evil()</script>'
      )
      expect(response.text).not.toContain('<script>evil()</script>')
      const bodyDebug = await request(listener)
        .post(
          '/SASJobExecution/?_program=/Public/bridge/task&_executionTasks=true'
        )
        .field('_debug', '128')
        .field('sasjs1data', 'from-body')
        .expect(200)
      expect(bodyDebug.headers['content-type']).toMatch(/text\/html/)
      await request(listener)
        .post('/SASJobExecution/?_program=/Public/bridge/capture')
        .field('_debug', '128')
        .expect(400)
    } finally {
      if (previousJobs === undefined) delete process.env.LOCAL_VIYA_JS_JOBS
      else process.env.LOCAL_VIYA_JS_JOBS = previousJobs
    }
  })

  it('exposes only a labelled mock SYSJOBID in the registered desktop mock', async () => {
    const previous = process.env.LOCAL_VIYA_JS_JOBS
    try {
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        '/Public/bridge/capture': '/Public/bridge/capture.js'
      })
      const contexts = await request(listener)
        .get('/compute/contexts')
        .expect(200)
      const session = await request(listener)
        .post(`/compute/contexts/${contexts.body.items[0].id}/sessions`)
        .send({})
        .expect(201)
      const base = `/compute/sessions/${session.body.id}/variables`
      const first = await request(listener).get(`${base}/SYSJOBID`).expect(200)
      const again = await request(listener).get(`${base}/SYSJOBID`).expect(200)
      expect(first.body.value).toBe(`mock-${session.body.id}`)
      expect(again.body.value).toBe(first.body.value)
      await request(listener).get(`${base}/OTHER`).expect(501)
      delete process.env.LOCAL_VIYA_JS_JOBS
      await request(listener).get(`${base}/SYSJOBID`).expect(501)
    } finally {
      if (previous === undefined) delete process.env.LOCAL_VIYA_JS_JOBS
      else process.env.LOCAL_VIYA_JS_JOBS = previous
    }
  })

  it.each(['js', 'sas'])(
    'abandons a %s trigger reservation when its resolved program disappears',
    async (runtime) => {
      const runTime = runtime === 'js' ? RunTimeType.JS : RunTimeType.SAS
      const programPath = join(
        root,
        `drive/files/Public/bridge/vanish.${runtime}`
      )
      await writeFile(programPath, 'test')
      const controller = getSessionController(runTime) as any
      const oldRuntimes = process.runTimes
      process.runTimes = [runTime]
      let child: ReturnType<typeof spawn> | undefined
      let reserved: any
      let readySpy: jest.SpyInstance | undefined
      if (runtime === 'sas') {
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore'
        })
        reserved = {
          id: `parked-${Date.now()}`,
          path: join(root, 'sessions', `parked-${Date.now()}`),
          owner: 'test',
          state: SessionState.pending,
          pid: child.pid,
          creationTimeStamp: String(Date.now()),
          deathTimeStamp: String(Date.now() + 60000)
        }
        await mkdir(reserved.path, { recursive: true })
        controller.sessions.push(reserved)
        readySpy = jest
          .spyOn(controller, 'getReadySessions')
          .mockReturnValue([reserved, reserved, reserved])
      }
      const original = controller.getSession.bind(controller)
      const spy = jest
        .spyOn(controller, 'getSession')
        .mockImplementation(async (username: unknown) => {
          reserved = await original(username)
          await unlink(programPath)
          return reserved
        })
      try {
        const res = await request(app).post(
          '/SASjsApi/stp/trigger?_program=/Public/bridge/vanish.' + runtime
        )
        expect(res.status).toBe(400)
        expect(JSON.stringify(res.body)).not.toContain(programPath)
        expect(reserved.state).toBe(SessionState.failed)
        if (child)
          expect(child.exitCode !== null || child.signalCode !== null).toBe(
            true
          )
        else {
          reserved.deathTimeStamp = String(Date.now() + 20)
          controller.scheduleSessionDestroy(reserved)
          await new Promise((resolve) => setTimeout(resolve, 250))
          expect(controller.getSessionById(reserved.id)).toBeUndefined()
          await expect(readdir(reserved.path)).rejects.toMatchObject({
            code: 'ENOENT'
          })
        }
      } finally {
        spy.mockRestore()
        readySpy?.mockRestore()
        process.runTimes = oldRuntimes
        if (child && child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
      }
    }
  )

  it.each(['web', 'native', 'compute'])(
    'isolates concurrent JES and %s requests at the shared pool',
    async (route) => {
      const folder = join(root, 'drive/files/Public/bridge')
      await writeFile(
        join(folder, 'jes-race.js'),
        `_webout = JSON.stringify({origin: 'JES'})`
      )
      await writeFile(
        join(folder, 'other-race.js'),
        `_webout = JSON.stringify({origin: 'OTHER'})`
      )
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        '/Public/bridge/jes-race': '/Public/bridge/jes-race.js',
        '/Public/bridge/other-race': '/Public/bridge/other-race.js'
      })
      let compute: SASjs | undefined
      if (route === 'compute') {
        const address = listener.address()
        if (!address || typeof address === 'string')
          throw new Error('listener unavailable')
        compute = new SASjs({
          serverUrl: `http://127.0.0.1:${address.port}`,
          serverType: ServerType.SasViya,
          appLoc: '/Public/bridge',
          contextName: mockContext,
          useComputeApi: true
        })
        await compute.request('other-race', null)
      }
      const controller = getSessionController(RunTimeType.JS) as any
      await controller.createSession('test')
      const original = controller.getSession.bind(controller)
      let release!: () => void
      let arrived!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const both = new Promise<void>((resolve) => {
        arrived = resolve
      })
      const ids: string[] = []
      const spy = jest
        .spyOn(controller, 'getSession')
        .mockImplementation(async (username: unknown) => {
          const session = await original(username)
          ids.push(session.id)
          if (ids.length === 2) arrived()
          await gate
          return session
        })
      try {
        const selector = '/Public/bridge/jes-race'
        const jes = request(app)
          .post('/jobExecution/jobs')
          .send({
            jobDefinition: { id: Buffer.from(selector).toString('base64url') },
            arguments: { _program: selector, _webin_file_count: '0' }
          })
          .then((response) => response)
        const other: Promise<any> = compute
          ? compute.request('other-race', null)
          : request(app)
              .post(
                `${route === 'web' ? '/SASJobExecution/' : '/StoredProgram'}?_program=/Public/bridge/other-race`
              )
              .field('input', 'test')
              .then((response) => response)
        await Promise.race([
          both,
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error('acquisitions did not arrive')),
              10000
            ).unref()
          )
        ])
        release()
        const [jesResponse, otherResponse] = await Promise.all([jes, other])
        expect(new Set(ids).size).toBe(2)
        expect(jesResponse.status).toBe(201)
        if (route !== 'compute') expect(otherResponse.status).toBe(200)
        const result = await request(app)
          .get(`/jobExecution/jobs/${jesResponse.body.id}/result/content`)
          .expect(200)
        expect(JSON.parse(result.text)).toEqual({ origin: 'JES' })
        expect(
          route === 'compute' ? otherResponse : JSON.parse(otherResponse.text)
        ).toEqual({ origin: 'OTHER' })
      } finally {
        release()
        spy.mockRestore()
        delete process.env.LOCAL_VIYA_JS_JOBS
      }
    },
    30000
  )
  it.each([
    ['nonempty', false],
    ['empty', true]
  ])(
    'uses a deployed %s definition with its registered JS twin for web, Compute and JES',
    async (_kind, empty) => {
      const folderPath = join(root, 'drive/files/Public/bridge')
      let recordPath = ''
      const marker = join(root, 'must-not-run-sas')
      const definition = {
        name: 'capture',
        code: empty ? '' : `%put never execute;\nx 'touch ${marker}';\nrun;`,
        type: 'Compute',
        parameters: [],
        links: []
      }
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        '/Public/bridge/capture': '/Public/bridge/capture.js'
      })
      const execution = jest.spyOn(
        ExecutionController.prototype,
        'executeProgram'
      )
      try {
        const address = listener.address()
        if (!address || typeof address === 'string')
          throw new Error('listener unavailable')
        const folder = await request(app)
          .get('/folders/folders/@item?path=/Public/bridge')
          .expect(200)
        const created = await request(app)
          .post(
            `/jobDefinitions/definitions?parentFolderUri=${encodeURIComponent(`/folders/folders/${folder.body.id}`)}`
          )
          .send(definition)
          .expect(201)
        const definitionId = created.body.id
        recordPath = join(folderPath, `.sasjs-viya-job-${definitionId}.json`)
        const members = await request(app)
          .get(`/folders/folders/${folder.body.id}/members`)
          .expect(200)
        expect(
          members.body.items.filter((item: any) => item.name === 'capture')
        ).toHaveLength(1)
        const original = await request(app)
          .get(`/jobDefinitions/definitions/${definitionId}`)
          .expect(200)
        expect(original.body).toEqual(created.body)
        process.env.LOCAL_VIYA_JS_JOBS = '{}'
        try {
          await request(app)
            .post(
              `/SASJobExecution/?_job=/jobDefinitions/definitions/${definitionId}`
            )
            .expect(400)
        } finally {
          process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
            '/Public/bridge/capture': '/Public/bridge/capture.js'
          })
        }
        const pair = `__program=/Public/bridge/capture&_job=/jobDefinitions/definitions/${definitionId}`
        const twinPath = join(folderPath, 'capture.js')
        const twinBefore = await readFile(twinPath, 'utf8')
        await writeFile(
          twinPath,
          `_webout = JSON.stringify({ program: _program, passed: typeof __program === 'undefined' ? null : __program })`
        )
        for (const [extra, passed] of [
          ['', null],
          ['&__program=ordinary-pass-through', 'ordinary-pass-through'],
          ['&__program=/Public/bridge/unrelated', '/Public/bridge/unrelated']
        ]) {
          const result = await request(app)
            .post(
              `/SASJobExecution/?_job=/jobDefinitions/definitions/${definitionId}${extra}`
            )
            .expect(200)
          expect(JSON.parse(result.text)).toEqual({
            program: '/Public/bridge/capture',
            passed
          })
        }
        await writeFile(twinPath, twinBefore)
        execution.mockClear()
        for (const invalid of [
          `__program=/Public/bridge/capture&_job=/jobDefinitions/definitions/wrong`,
          `${pair}&_job=/jobDefinitions/definitions/duplicate`,
          `${pair}&_program=/Public/bridge/capture`,
          `${pair}&_executionTasks=true`
        ])
          await request(app).post(`/SASJobExecution/?${invalid}`).expect(400)
        for (const field of ['_job', '_program'])
          await request(app)
            .post(`/SASJobExecution/?${pair}`)
            .field(field, 'spoof')
            .expect(400)
        for (const denied of [
          '/SASjsApi/drive/file',
          '/SASjsApi/drive/fileTree',
          '/SASjsApi/drive/folder',
          '/SASjsApi/stp/execute'
        ]) {
          const access = jest
            .spyOn(authorization, 'hasRoutePermission')
            .mockImplementation(async (req) => req.url !== denied)
          try {
            await request(app).post(`/SASJobExecution/?${pair}`).expect(401)
          } finally {
            access.mockRestore()
          }
        }
        const backup = `${twinPath}.backup`
        const outside = join(root, 'outside.js')
        await writeFile(outside, `_webout = JSON.stringify({ escaped: true })`)
        await rename(twinPath, backup)
        try {
          await request(app).post(`/SASJobExecution/?${pair}`).expect(400)
          await symlink(outside, twinPath)
          await request(app).post(`/SASJobExecution/?${pair}`).expect(400)
        } finally {
          await rm(twinPath, { force: true })
          await rename(backup, twinPath)
        }
        expect(execution).not.toHaveBeenCalled()
        const recordBefore = await readFile(recordPath, 'utf8')
        for (const useComputeApi of [undefined, true, false]) {
          const client = new SASjs({
            serverUrl: `http://127.0.0.1:${address.port}`,
            serverType: ServerType.SasViya,
            appLoc: '/Public/bridge',
            contextName: mockContext,
            debug: true,
            useComputeApi
          })
          for (const value of ['alpha', 'beta', 'file;upload']) {
            trace.length = 0
            const response: any = await client.request(
              'capture',
              { input: [{ value }] },
              {},
              undefined,
              undefined,
              ['log']
            )
            const output = useComputeApi === true ? response : response.result
            expect(output.program).toBe('/Public/bridge/capture')
            expect(
              useComputeApi === false || value.includes(';')
                ? output.upload
                : output.data
            ).toContain(value)
            const log =
              useComputeApi === true
                ? client.getSasRequests().slice(-1)[0].logFile
                : response.log
            expect(log).toContain('JS mock (not SAS)')
            if (useComputeApi === undefined)
              expect(
                trace.some(
                  (entry) =>
                    entry.method === 'POST' &&
                    entry.url.includes('__program=') &&
                    entry.url.includes('_job=')
                )
              ).toBe(true)
          }
        }
        expect(await readFile(recordPath, 'utf8')).toBe(recordBefore)
        expect(
          (
            await request(app)
              .get(`/jobDefinitions/definitions/${definitionId}`)
              .expect(200)
          ).body
        ).toEqual(original.body)
        expect(execution).toHaveBeenCalled()
        expect(
          execution.mock.calls.every(
            ([args]) => args.runTime === RunTimeType.JS
          )
        ).toBe(true)
        await expect(readdir(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        execution.mockRestore()
        delete process.env.LOCAL_VIYA_JS_JOBS
        if (recordPath) await unlink(recordPath)
      }
    },
    30000
  )
  it('uses the registered synthetic definition with the actual web adapter', async () => {
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/capture': '/Public/bridge/capture.js'
    })
    try {
      delete process.env.LOCAL_VIYA_JS_JOBS
      await request(app)
        .post(
          `/SASJobExecution/?_job=/jobDefinitions/definitions/${Buffer.from('/Public/bridge/capture').toString('base64url')}`
        )
        .expect(404)
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        '/Public/bridge/capture': '/Public/bridge/capture.js'
      })
      const address = listener.address()
      if (!address || typeof address === 'string')
        throw new Error('listener unavailable')
      const client = new SASjs({
        serverUrl: `http://127.0.0.1:${address.port}`,
        serverType: ServerType.SasViya,
        appLoc: '/Public/bridge'
      })
      await writeFile(
        join(root, 'drive/files/Public/bridge/body-param.js'),
        `_webout = JSON.stringify({passed: __program})`
      )
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        '/Public/bridge/capture': '/Public/bridge/capture.js',
        '/Public/bridge/body-param': '/Public/bridge/body-param.js'
      })
      const bodyParam = await request(app)
        .post(
          `/SASJobExecution/?_job=/jobDefinitions/definitions/${Buffer.from('/Public/bridge/body-param').toString('base64url')}`
        )
        .field('__program', 'body-pass-through')
        .expect(200)
      expect(JSON.parse(bodyParam.text)).toEqual({
        passed: 'body-pass-through'
      })
      for (const value of ['first', 'second']) {
        const result: any = await client.request('capture', {
          input: [{ value }]
        })
        expect(result.program).toBe('/Public/bridge/capture')
        expect(result.data).toContain(value)
      }
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
      await rm(join(root, 'drive/files/Public/bridge/body-param.js'), {
        force: true
      })
    }
  }, 30000)
  it('runs registered compute mock with inline data and refuses altered code', async () => {
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/capture': '/Public/bridge/capture.js'
    })
    try {
      const address = listener.address()
      if (!address || typeof address === 'string')
        throw new Error('listener unavailable')
      const client = new SASjs({
        serverUrl: `http://127.0.0.1:${address.port}`,
        serverType: ServerType.SasViya,
        appLoc: '/Public/bridge',
        contextName: mockContext,
        useComputeApi: true,
        debug: true
      })
      const response: any = await client.request(
        'capture',
        { input: [{ value: 'alpha' }] },
        {},
        undefined,
        undefined,
        ['log']
      )
      expect(response.data).toContain('alpha')
      expect(client.getSasRequests()[0].logFile).toContain('JS mock (not SAS)')
      const folder = await request(app)
        .get('/folders/folders/@item?path=/Public/bridge')
        .expect(200)
      const members = await request(app)
        .get(`/folders/folders/${folder.body.id}/members?limit=500`)
        .expect(200)
      const definition = members.body.items.find(
        (item: any) => item.name === 'capture'
      )
      expect(definition.code).toBeTruthy()
      const uploaded: any = await client.request('capture', {
        input: [{ value: 'alpha;beta' }]
      })
      expect(uploaded.upload).toContain('alpha;beta')
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  }, 30000)
  it.each([
    ['log,results', 'log,results'],
    ['LOG', 'LOG'],
    [131, '131'],
    ['131', '131'],
    [undefined, '0']
  ])(
    'hands a Compute _DEBUG of %j to the twin as %j',
    async (sent, seen) => {
      const selector = '/Public/bridge/keyword-compute'
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        [selector]: '/Public/bridge/keyword-compute.js'
      })
      await writeFile(
        join(root, 'drive/files/Public/bridge/keyword-compute.js'),
        `_webout = JSON.stringify({ debug: String(_debug) })`
      )
      const { localComputeCode } = await import('../routes/viya/localJes')
      try {
        const contexts = await request(listener)
          .get('/compute/contexts')
          .expect(200)
        const session = await request(listener)
          .post(`/compute/contexts/${contexts.body.items[0].id}/sessions`)
          .send({})
          .expect(201)
        const base = `/compute/sessions/${session.body.id}`
        const submitted = await request(listener)
          .post(`${base}/jobs`)
          .send({
            code: [localComputeCode(selector)],
            variables: {
              _program: selector,
              ...(sent === undefined ? {} : { _DEBUG: sent })
            }
          })
          .expect(201)
        let state = ''
        for (
          let attempt = 0;
          attempt < 100 && state !== 'completed';
          attempt++
        ) {
          const current = await request(listener)
            .get(`${base}/jobs/${submitted.body.id}/state`)
            .expect(200)
          state = current.text.replace(/"/g, '')
          if (state === 'failed' || state === 'error') break
          if (state !== 'completed')
            await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(state).toBe('completed')
        const webout = await request(listener)
          .get(`${base}/filerefs/_webout/content`)
          .expect(200)
        expect(JSON.parse(webout.text)).toEqual({ debug: seen })
      } finally {
        delete process.env.LOCAL_VIYA_JS_JOBS
      }
    },
    30000
  )
  it('runs a comment-selected dynamic twin over Compute HTTP and adapter', async () => {
    const selector = '/Public/bridge/script-twin'
    const previous = process.env.LOCAL_VIYA_JS_JOBS
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      [selector]: '/Public/bridge/script-twin.js'
    })
    await writeFile(
      join(root, 'drive/files/Public/bridge/script-twin.js'),
      '// SASJS_MOCK_OUTCOME: warning 4\nconst observed = typeof value === "undefined" ? "adapter" : value; console.log("input=" + observed); _webout = JSON.stringify({value: observed})'
    )
    const code = ['/* SASJS_MOCK: /Public/bridge/script-twin */', '%abort;']
    try {
      const contexts = await request(listener)
        .get('/compute/contexts')
        .expect(200)
      const session = await request(listener)
        .post(`/compute/contexts/${contexts.body.items[0].id}/sessions`)
        .send({})
        .expect(201)
      const base = `/compute/sessions/${session.body.id}`
      for (const value of ['alpha', 'beta']) {
        const submitted = await request(listener)
          .post(`${base}/jobs`)
          .send({ code, variables: { value } })
          .expect(201)
        let job: any
        for (let i = 0; i < 100; i++) {
          job = (
            await request(listener)
              .get(`${base}/jobs/${submitted.body.id}`)
              .expect(200)
          ).body
          if (['warning', 'completed', 'error', 'failed'].includes(job.state))
            break
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(job).toMatchObject({ state: 'warning', jobConditionCode: 4 })
        const webout = await request(listener)
          .get(`${base}/filerefs/_webout/content`)
          .expect(200)
        expect(JSON.parse(webout.text)).toEqual({ value })
        const log = await request(listener)
          .get(`${base}/jobs/${submitted.body.id}/log`)
          .expect(200)
        expect(JSON.stringify(log.body)).toContain(`input=${value}`)
      }
      const address = listener.address() as import('net').AddressInfo
      const client = new SASjs({
        serverUrl: `http://127.0.0.1:${address.port}`,
        serverType: ServerType.SasViya,
        contextName: mockContext
      })
      const result = await client.executeScript({
        linesOfCode: code,
        fileName: 'dynamic',
        contextName: mockContext
      })
      expect(result.job).toMatchObject({
        state: 'warning',
        jobConditionCode: 4
      })
      const adapterBase = `/compute/sessions/${result.job.sessionId}`
      const adapterWebout = await request(listener)
        .get(`${adapterBase}/filerefs/_webout/content`)
        .expect(200)
      expect(JSON.parse(adapterWebout.text)).toEqual({ value: 'adapter' })
      const adapterLog = await request(listener)
        .get(`${adapterBase}/jobs/${result.job.id}/log`)
        .expect(200)
      expect(JSON.stringify(adapterLog.body)).toContain('input=adapter')
    } finally {
      if (previous === undefined) delete process.env.LOCAL_VIYA_JS_JOBS
      else process.env.LOCAL_VIYA_JS_JOBS = previous
    }
  }, 30000)
  it('propagates a registered twin outcome through the pinned Compute API', async () => {
    const selector = '/Public/bridge/outcome'
    const previous = process.env.LOCAL_VIYA_JS_JOBS
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      [selector]: '/Public/bridge/outcome.js'
    })
    await writeFile(
      join(root, 'drive/files/Public/bridge/outcome.js'),
      '// SASJS_MOCK_OUTCOME: warning 4\n_webout = "{}"'
    )
    try {
      const { localComputeCode } = await import('../routes/viya/localJes')
      const contexts = await request(listener)
        .get('/compute/contexts')
        .expect(200)
      const session = await request(listener)
        .post(`/compute/contexts/${contexts.body.items[0].id}/sessions`)
        .send({})
        .expect(201)
      const base = `/compute/sessions/${session.body.id}`
      const submitted = await request(listener)
        .post(`${base}/jobs`)
        .send({
          code: [localComputeCode(selector)],
          variables: { _program: selector }
        })
        .expect(201)
      let job: any
      for (let i = 0; i < 100; i++) {
        job = (
          await request(listener)
            .get(`${base}/jobs/${submitted.body.id}`)
            .expect(200)
        ).body
        if (['warning', 'completed', 'error', 'failed'].includes(job.state))
          break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(job).toMatchObject({ state: 'warning', jobConditionCode: 4 })
    } finally {
      if (previous === undefined) delete process.env.LOCAL_VIYA_JS_JOBS
      else process.env.LOCAL_VIYA_JS_JOBS = previous
    }
  }, 30000)
  it('fails a Compute job whose _DEBUG is neither a level nor a keyword list, without running the twin', async () => {
    const { executeLocalCompute } = await import('../routes/viya/localCompute')
    const { localComputeCode } = await import('../routes/viya/localJes')
    const selector = '/Public/bridge/capture'
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      [selector]: '/Public/bridge/capture.js'
    })
    const executeSpy = jest.spyOn(
      ExecutionController.prototype,
      'executeProgram'
    )
    try {
      for (const debug of ['log;x', 'log,', '12abc', {}, ['log']])
        await expect(
          executeLocalCompute(
            {} as express.Request,
            [localComputeCode(selector)],
            { _program: selector, _DEBUG: debug }
          )
        ).rejects.toThrow('Invalid local mock debug level.')
      expect(executeSpy).not.toHaveBeenCalled()
    } finally {
      executeSpy.mockRestore()
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  })
  it('answers an explicitly registered exact script with a labelled fixture log and rejects changes', async () => {
    const { createHash } = await import('crypto')
    const code = 'data;\n  put "fixture";\nrun;'
    const digest = createHash('sha256').update(code).digest('hex')
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = JSON.stringify({
      [digest]: { state: 'completed', log: 'fixture behavior' }
    })
    const marker = join(root, 'unexpected-code-execution')
    const modified = `${code}\nx 'touch ${marker}';`
    const req = {
      get: () => 'localhost',
      headers: {},
      cookies: {},
      protocol: 'http',
      socket: { remoteAddress: '127.0.0.1' }
    } as unknown as express.Request
    try {
      const { viyaServices } = await import('../routes/viya/services')
      const execute = viyaServices(req).viya!.execute!
      const answer = await execute({
        program: code.split('\n'),
        sessionId: 'test'
      })
      expect(answer.log).toBe('Mock Compute (not SAS)\nfixture behavior')
      await expect(
        execute({ program: modified.split('\n'), sessionId: 'test' })
      ).resolves.toEqual({
        state: 'failed',
        log: 'Mock Compute (not SAS)\nUnregistered local script mock.'
      })
      await expect(
        (await import('fs/promises')).stat(marker)
      ).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(
        viyaServices({
          ...req,
          socket: { remoteAddress: '192.0.2.1' }
        } as express.Request).viya!.execute!({
          program: code,
          sessionId: 'test'
        })
      ).resolves.toEqual({
        state: 'failed',
        log: 'Mock Compute (not SAS)\nLocal script mock requires a loopback desktop client.'
      })
    } finally {
      delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  })
  it('fails closed for invalid registry and non-desktop mode', async () => {
    const { executeLocalCompute } = await import('../routes/viya/localCompute')
    const req = { socket: { remoteAddress: '127.0.0.1' } } as express.Request
    try {
      process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{'
      await expect(executeLocalCompute(req, 'x', {})).rejects.toThrow()
      process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{}'
      process.env.MODE = ModeType.Server
      await expect(executeLocalCompute(req, 'x', {})).rejects.toThrow()
    } finally {
      process.env.MODE = ModeType.Desktop
      delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    }
  })
  it.each([undefined, null, '', 'running', 1])(
    'fails closed for unsupported or missing fixture state %p',
    async (state) => {
      const { createHash } = await import('crypto')
      const { executeLocalCompute } =
        await import('../routes/viya/localCompute')
      const code = 'registered script'
      const digest = createHash('sha256').update(code).digest('hex')
      process.env.LOCAL_VIYA_SCRIPT_MOCKS = JSON.stringify({
        [digest]: { state, log: 'must not succeed' }
      })
      try {
        const req = {
          socket: { remoteAddress: '127.0.0.1' }
        } as express.Request
        await expect(executeLocalCompute(req, code, {})).rejects.toThrow()
      } finally {
        delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
      }
    }
  )
  it('returns an explicit completed state through Compute without interpreting its log', async () => {
    const { createHash } = await import('crypto')
    const code = 'fixture success'
    const digest = createHash('sha256').update(code).digest('hex')
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = JSON.stringify({
      [digest]: { state: 'completed', log: 'fixture success' }
    })
    try {
      const contexts = await request(listener)
        .get('/compute/contexts')
        .expect(200)
      const session = await request(listener)
        .post(`/compute/contexts/${contexts.body.items[0].id}/sessions`)
        .send({})
        .expect(201)
      const submitted = await request(listener)
        .post(`/compute/sessions/${session.body.id}/jobs`)
        .send({ code })
        .expect(201)
      const path = `/compute/sessions/${session.body.id}/jobs/${submitted.body.id}`
      const state = await request(listener).get(`${path}/state`).expect(200)
      expect(state.text.replace(/"/g, '')).toBe('completed')
      const log = await request(listener).get(`${path}/log/content`).expect(200)
      expect(log.body.items.map((item: any) => item.line)).toEqual([
        'Mock Compute (not SAS)',
        'fixture success'
      ])
    } finally {
      delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    }
  })
  it('routes the fixture failed state and its log through Compute', async () => {
    const { createHash } = await import('crypto')
    const code = 'fixture failure'
    const digest = createHash('sha256').update(code).digest('hex')
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = JSON.stringify({
      [digest]: { state: 'failed', log: 'ERROR: explicit failure fixture' }
    })
    try {
      const contexts = await request(listener)
        .get('/compute/contexts')
        .expect(200)
      const session = await request(listener)
        .post(`/compute/contexts/${contexts.body.items[0].id}/sessions`)
        .send({})
        .expect(201)
      const submitted = await request(listener)
        .post(`/compute/sessions/${session.body.id}/jobs`)
        .send({ code: [code] })
        .expect(201)
      const path = `/compute/sessions/${session.body.id}/jobs/${submitted.body.id}`
      const state = await request(listener).get(`${path}/state`).expect(200)
      expect(state.text.replace(/"/g, '')).toBe('failed')
      const log = await request(listener).get(`${path}/log/content`).expect(200)
      expect(log.body.items.map((item: any) => item.line)).toEqual([
        'Mock Compute (not SAS)',
        'ERROR: explicit failure fixture'
      ])
    } finally {
      delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    }
  })
  it('fails missing and empty code through the mounted Compute dispatcher even when the empty digest is registered', async () => {
    const { createHash } = await import('crypto')
    const digest = createHash('sha256').update('').digest('hex')
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = JSON.stringify({
      [digest]: { state: 'completed', log: 'must not run' }
    })
    try {
      const contexts = await request(listener)
        .get('/compute/contexts')
        .expect(200)
      const session = await request(listener)
        .post(`/compute/contexts/${contexts.body.items[0].id}/sessions`)
        .send({})
        .expect(201)
      for (const body of [{}, { code: '' }, { code: [] }, { code: [''] }]) {
        const submitted = await request(listener)
          .post(`/compute/sessions/${session.body.id}/jobs`)
          .send(body)
          .expect(201)
        const path = `/compute/sessions/${session.body.id}/jobs/${submitted.body.id}`
        let state = ''
        for (let i = 0; i < 50; i++) {
          const response = await request(listener)
            .get(`${path}/state`)
            .expect(200)
          state = response.text.replace(/"/g, '')
          if (state !== 'running') break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(state).toBe('failed')
        const log = await request(listener)
          .get(`${path}/log/content`)
          .expect(200)
        expect(JSON.stringify(log.body)).not.toContain('must not run')
      }
    } finally {
      delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    }
  })
  it('rejects malformed code rather than matching the empty fixture', async () => {
    const { createHash } = await import('crypto')
    const { executeLocalCompute } = await import('../routes/viya/localCompute')
    const digest = createHash('sha256').update('').digest('hex')
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = JSON.stringify({
      [digest]: { state: 'completed', log: 'empty' }
    })
    try {
      const req = { socket: { remoteAddress: '127.0.0.1' } } as express.Request
      await expect(executeLocalCompute(req, [123] as any, {})).rejects.toThrow()
    } finally {
      delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    }
  })
  it('does not fall through to JS twins when script mocks are enabled', async () => {
    const { executeLocalCompute } = await import('../routes/viya/localCompute')
    const { localComputeCode } = await import('../routes/viya/localJes')
    const marker = join(root, 'script-mock-fallback-executed')
    await writeFile(
      join(root, 'drive/files/Public/bridge/fallback.js'),
      `fs.writeFileSync(${JSON.stringify(marker)}, 'ran')`
    )
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/fallback': '/Public/bridge/fallback.js'
    })
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{}'
    try {
      const req = {
        socket: { remoteAddress: '127.0.0.1' },
        headers: {},
        cookies: {},
        get: () => 'localhost',
        protocol: 'http'
      } as unknown as express.Request
      await expect(
        executeLocalCompute(
          req,
          [localComputeCode('/Public/bridge/fallback')],
          {
            _program: '/Public/bridge/fallback'
          }
        )
      ).rejects.toThrow()
      const fs = await import('fs/promises')
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
      delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    }
  })
  it('refuses a Compute twin when procfs is unavailable', async () => {
    const { executeLocalCompute } = await import('../routes/viya/localCompute')
    const { localComputeCode } = await import('../routes/viya/localJes')
    const fs = require('fs/promises') as typeof import('fs/promises')
    const originalRealpath = fs.realpath
    const realpathSpy = jest.spyOn(fs, 'realpath').mockImplementation((async (
      path: any,
      ...args: any[]
    ) => {
      if (String(path).startsWith('/proc/self/fd/')) {
        const error = new Error('procfs unavailable') as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      }
      return (originalRealpath as any)(path, ...args)
    }) as typeof fs.realpath)
    const executeSpy = jest.spyOn(
      ExecutionController.prototype,
      'executeProgram'
    )
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/capture': '/Public/bridge/capture.js'
    })
    try {
      await expect(
        executeLocalCompute(
          {} as express.Request,
          [localComputeCode('/Public/bridge/capture')],
          {
            _program: '/Public/bridge/capture'
          }
        )
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(executeSpy).not.toHaveBeenCalled()
    } finally {
      realpathSpy.mockRestore()
      executeSpy.mockRestore()
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  })
  it('never executes altered code, mismatched selectors, missing uploads, or an escaped twin', async () => {
    const { executeLocalCompute } = await import('../routes/viya/localCompute')
    const { localComputeCode } = await import('../routes/viya/localJes')
    const fs = await import('fs/promises')
    const marker = join(root, 'executed')
    const folder = join(root, 'drive/files/Public/bridge')
    await writeFile(
      join(folder, 'guard.js'),
      `fs.writeFileSync(${JSON.stringify(marker)}, 'ran')`
    )
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/guard': '/Public/bridge/guard.js',
      '/Public/bridge/escape': '/Public/bridge/link.js'
    })
    const req = {} as express.Request
    const code = localComputeCode('/Public/bridge/guard')
    try {
      await expect(
        executeLocalCompute(req, [code, `x`], {
          _program: '/Public/bridge/guard'
        })
      ).rejects.toThrow()
      await expect(
        executeLocalCompute(req, [code], { _program: '/Public/bridge/other' })
      ).rejects.toThrow()
      await expect(
        executeLocalCompute(req, [code], {
          _program: '/Public/bridge/guard',
          _webin_file_count: 1,
          _webin_fileuri1: '/files/files/aaaaaaaa',
          _webin_name1: 'areas'
        })
      ).rejects.toThrow()
      const outside = join(root, 'outside.js')
      await writeFile(
        outside,
        `fs.writeFileSync(${JSON.stringify(marker)}, 'escaped')`
      )
      await fs.symlink(outside, join(folder, 'link.js'))
      await expect(
        executeLocalCompute(req, [localComputeCode('/Public/bridge/escape')], {
          _program: '/Public/bridge/escape'
        })
      ).rejects.toThrow()
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  })
  it('discovers an explicitly registered local JS JES definition', async () => {
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/capture': '/Public/bridge/capture.js'
    })
    try {
      const folder = await request(app)
        .get('/folders/folders/@item?path=/Public/bridge')
        .expect(200)
      const members = await request(app)
        .get(`/folders/folders/${folder.body.id}/members?limit=500`)
        .expect(200)
      const job = members.body.items.find(
        (item: any) => item.name === 'capture'
      )
      expect(
        job.links.find((link: any) => link.rel === 'getResource').href
      ).toMatch(/^\/jobDefinitions\/definitions\//)
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  })
  it('executes registered JES JS jobs with adapter tables and logs', async () => {
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/capture': '/Public/bridge/capture.js'
    })
    try {
      const address = listener.address()
      if (!address || typeof address === 'string')
        throw new Error('listener unavailable')
      const client = new SASjs({
        serverUrl: `http://127.0.0.1:${address.port}`,
        serverType: ServerType.SasViya,
        appLoc: '/Public/bridge',
        useComputeApi: false,
        debug: true
      })
      const result: any = await client.request(
        'capture',
        { input: [{ value: 'hello' }] },
        {},
        undefined,
        undefined,
        ['log']
      )
      expect(result.result.program).toBe('/Public/bridge/capture')
      expect(result.result.count).toBe(1)
      expect(result.result.upload).toContain('hello')
      expect(typeof result.log).toBe('string')
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  }, 30000)
  it('passes JES string arguments safely alongside uploaded tables', async () => {
    const selector = '/Public/bridge/arguments'
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      [selector]: '/Public/bridge/arguments.js'
    })
    await writeFile(
      join(root, 'drive/files/Public/bridge/arguments.js'),
      `_webout = JSON.stringify({ region: typeof region === 'undefined' ? null : region, special: typeof special === 'undefined' ? null : special, program: _program, debug: _debug, count: _WEBIN_FILE_COUNT, upload: fs.readFileSync(_WEBIN_FILEREF1, 'utf8') })`
    )
    try {
      const upload = await request(app)
        .post('/files/files')
        .set('Content-Type', 'application/json')
        .send('value:$char8.\nhello')
        .expect(201)
      const submitted = await request(app)
        .post('/jobExecution/jobs?_action=wait')
        .send({
          jobDefinition: { id: Buffer.from(selector).toString('base64url') },
          arguments: {
            _program: selector,
            _DEBUG: '131',
            _webin_file_count: '1',
            _webin_fileuri1: `/files/files/${upload.body.id}`,
            _webin_name1: 'input',
            region: 'Adak',
            special: 'quote " backtick ` and ${notCode}\\nnext'
          }
        })
        .expect(201)
      const output = await request(app)
        .get(`/jobExecution/jobs/${submitted.body.id}/result/content`)
        .expect(200)
      expect(JSON.parse(output.text)).toEqual({
        region: 'Adak',
        special: 'quote " backtick ` and ${notCode}\\nnext',
        program: selector,
        debug: '131',
        count: 1,
        upload: 'value:$char8.\nhello'
      })
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  }, 30000)
  // Viya's _DEBUG is a number or a comma-separated list of keywords
  // (`_debug=log,results`), and a job reads it as text either way.
  it.each(['log,results', 'LOG', 'fields, time'])(
    'hands a JES keyword _DEBUG to the job as sent: %s',
    async (debug) => {
      const selector = '/Public/bridge/keyword-jes'
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        [selector]: '/Public/bridge/keyword-jes.js'
      })
      await writeFile(
        join(root, 'drive/files/Public/bridge/keyword-jes.js'),
        `_webout = JSON.stringify({ debug: _debug })`
      )
      try {
        const submitted = await request(app)
          .post('/jobExecution/jobs?_action=wait')
          .send({
            jobDefinition: { id: Buffer.from(selector).toString('base64url') },
            arguments: { _program: selector, _DEBUG: debug }
          })
          .expect(201)
        const output = await request(app)
          .get(`/jobExecution/jobs/${submitted.body.id}/result/content`)
          .expect(200)
        expect(JSON.parse(output.text)).toEqual({ debug })
      } finally {
        delete process.env.LOCAL_VIYA_JS_JOBS
      }
    },
    30000
  )
  it.each(['', '1e3', '-1', 'log,', ',log', '12abc', 'log;x'])(
    'refuses a JES _DEBUG that is neither a level nor a keyword list: %j',
    async (debug) => {
      const selector = '/Public/bridge/capture'
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        [selector]: '/Public/bridge/capture.js'
      })
      try {
        const refused = await request(app)
          .post('/jobExecution/jobs')
          .send({
            jobDefinition: { id: Buffer.from(selector).toString('base64url') },
            arguments: { _program: selector, _DEBUG: debug }
          })
          .expect(400)
        expect(refused.text).toBe('Invalid local mock debug level.')
      } finally {
        delete process.env.LOCAL_VIYA_JS_JOBS
      }
    }
  )
  it.each([
    { region: { nested: 'Adak' } },
    { 'bad-name': 'Adak' },
    { _webin_filename1: 'spoof' },
    { _PROGRAM: '/Public/bridge/other' }
  ])(
    'rejects unsupported JES arguments rather than dropping them: %j',
    async (extra) => {
      const selector = '/Public/bridge/capture'
      process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
        [selector]: '/Public/bridge/capture.js'
      })
      try {
        await request(app)
          .post('/jobExecution/jobs')
          .send({
            jobDefinition: { id: Buffer.from(selector).toString('base64url') },
            arguments: { _program: selector, _webin_file_count: '0', ...extra }
          })
          .expect(400)
      } finally {
        delete process.env.LOCAL_VIYA_JS_JOBS
      }
    }
  )
  it.each(['web', 'jes', 'compute'])(
    'does not claim arbitrary adapter request config reaches %s',
    async (mode) => {
      const selector = '/Public/bridge/config-argument'
      await writeFile(
        join(root, 'drive/files/Public/bridge/config-argument.js'),
        `_webout = JSON.stringify({region: typeof region === 'undefined' ? null : region})`
      )
      if (mode !== 'web')
        process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
          [selector]: '/Public/bridge/config-argument.js'
        })
      try {
        const address = listener.address()
        if (!address || typeof address === 'string')
          throw new Error('listener unavailable')
        const client = new SASjs({
          serverUrl: `http://127.0.0.1:${address.port}`,
          serverType: ServerType.SasViya,
          appLoc: '/Public/bridge',
          contextName: mockContext,
          ...(mode === 'web' ? {} : { useComputeApi: mode === 'compute' })
        })
        const result = await client.request('config-argument', null, {
          region: 'Adak'
        })
        expect(result.region).toBeNull()
      } finally {
        delete process.env.LOCAL_VIYA_JS_JOBS
      }
    },
    30000
  )
  it('refuses an unregistered selector and reports a failed JS twin', async () => {
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/broken': '/Public/bridge/broken.js'
    })
    await writeFile(
      join(root, 'drive/files/Public/bridge/broken.js'),
      `throw new Error('mock failure')`
    )
    try {
      await request(app)
        .post('/jobExecution/jobs')
        .send({
          jobDefinition: { id: 'spoof' },
          arguments: {
            _program: '/Public/bridge/capture',
            _webin_file_count: '0'
          }
        })
        .expect(400)
      const address = listener.address()
      if (!address || typeof address === 'string')
        throw new Error('listener unavailable')
      const client = new SASjs({
        serverUrl: `http://127.0.0.1:${address.port}`,
        serverType: ServerType.SasViya,
        appLoc: '/Public/bridge',
        useComputeApi: false,
        debug: true
      })
      await expect(client.request('broken', null)).rejects.toBeDefined()
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  }, 30000)
  it('keeps raw mock uploads opt-in and rejects malformed registrations', async () => {
    delete process.env.LOCAL_VIYA_JS_JOBS
    await request(app)
      .post('/files/files')
      .set('Content-Type', 'application/json')
      .send('"raw"')
      .expect(400)
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/escape': '/Public/bridge/../capture.js',
      '/Public/bridge/sas': '/Public/bridge/capture.sas'
    })
    try {
      const folder = await request(app)
        .get('/folders/folders/@item?path=/Public/bridge')
        .expect(200)
      const members = await request(app)
        .get(`/folders/folders/${folder.body.id}/members?limit=500`)
        .expect(200)
      expect(
        members.body.items.some((item: any) => item.type === 'jobDefinition')
      ).toBe(false)
      await request(app)
        .post('/jobExecution/jobs')
        .send({
          jobDefinition: { id: 'x' },
          arguments: { _program: '/Public/bridge/escape' }
        })
        .expect(400)
    } finally {
      delete process.env.LOCAL_VIYA_JS_JOBS
    }
  })
  it('executes a fresh adapter null, inline and file request', async () => {
    const address = listener.address()
    if (!address || typeof address === 'string')
      throw new Error('listener unavailable')
    const run = async (data: any) => {
      const client = new SASjs({
        serverUrl: `http://127.0.0.1:${address.port}`,
        serverType: ServerType.SasViya,
        appLoc: '/Public/bridge',
        debug: false
      })
      trace.length = 0
      const result = await client.request('capture', data)
      expect(trace.map((x) => x.method)).toEqual(['GET', 'GET', 'POST'])
      expect(
        trace.every((x) => x.status && x.status >= 200 && x.status < 300)
      ).toBe(true)
      return result
    }
    const empty = await run(null)
    expect(trace[2].contentType).toMatch(/^multipart\/form-data;\s*boundary=/i)
    expect(trace[2].contentLength).toBe('0')
    expect(empty.program).toBe('/Public/bridge/capture')
    expect(empty.count).toBe(0)
    const inline = await run({ input: [{ value: 'alpha' }] })
    expect(inline.tables).toBe('input')
    expect(inline.data).toContain('alpha')
    const file = await run({ input: [{ value: 'alpha;beta' }] })
    expect(file.count).toBe(1)
    expect(file.upload).toContain('alpha;beta')
  }, 30000)
  it('returns a JS twin result and log to the unchanged Viya web adapter in debug mode', async () => {
    const folder = join(root, 'drive/files/Public/bridge')
    await writeFile(
      join(folder, 'debug.js'),
      `_webout = JSON.stringify({message: 'debug result', debug: _debug, data: typeof sasjs1data === 'undefined' ? null : sasjs1data, upload: _WEBIN_FILE_COUNT ? fs.readFileSync(_WEBIN_FILEREF1, 'utf8') : null}); console.log('debug twin log')`
    )
    const address = listener.address()
    if (!address || typeof address === 'string')
      throw new Error('listener unavailable')
    const client = new SASjs({
      serverUrl: `http://127.0.0.1:${address.port}`,
      serverType: ServerType.SasViya,
      appLoc: '/Public/bridge',
      debug: true
    })
    const run = async (data: any) => {
      trace.length = 0
      const response: any = await client.request(
        'debug',
        data,
        {},
        undefined,
        undefined,
        ['log']
      )
      expect(response.result.message).toBe('debug result')
      expect(String(response.result.debug)).toBe('131')
      if (data?.input?.[0]?.value === 'inline')
        expect(response.result.data).toContain('inline')
      if (data?.input?.[0]?.value === 'file;upload')
        expect(response.result.upload).toContain('file;upload')
      expect(response.log).toContain('debug twin log')
      expect(trace.slice(-2).map((x) => x.method)).toEqual(['POST', 'GET'])
      expect(trace[trace.length - 1].url).toMatch(
        /^\/SASJobExecution\/\?_fileid=/
      )
      expect(trace.every((x) => x.status === 200)).toBe(true)
    }
    await run(null)
    await run({ input: [{ value: 'inline' }] })
    await run({ input: [{ value: 'file;upload' }] })
  }, 30000)
  it('isolates debug output links and escapes the JS log in the HTML page', async () => {
    const folder = join(root, 'drive/files/Public/bridge')
    await writeFile(
      join(folder, 'escape.js'),
      `_webout = JSON.stringify({value: typeof input === 'undefined' ? '' : input}); console.log('<script>alert(1)</script>')`
    )
    const run = (value: string) =>
      request(app)
        .post('/SASJobExecution/?_program=/Public/bridge/escape&_debug=131')
        .field('input', value)
    const [first, second] = await Promise.all([run('first'), run('second')])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(first.text).not.toContain('<script>alert(1)</script>')
    expect(first.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    const url = (body: string) => {
      const match = body.match(/src=(\/SASJobExecution\/\?_fileid=[^ >]+)/)
      if (!match) throw new Error('Missing captured-style iframe')
      return match[1]
    }
    expect(url(first.text)).not.toBe(url(second.text))
    const firstContent = await request(app).get(url(first.text)).expect(200)
    const secondContent = await request(app).get(url(second.text)).expect(200)
    expect(JSON.parse(firstContent.text)).toEqual({ value: 'first' })
    expect(JSON.parse(secondContent.text)).toEqual({ value: 'second' })
    expect(firstContent.headers['x-sasjs-emulated']).toBeDefined()
    await request(app)
      .get(`${url(first.text)}&_program=ignored`)
      .expect(400)
    process.env.MODE = ModeType.Server
    try {
      await request(app).get(url(first.text)).expect(404)
    } finally {
      process.env.MODE = ModeType.Desktop
    }
    process.env.EMULATE_VIYA = 'false'
    try {
      await request(app).get(url(first.text)).expect(404)
    } finally {
      process.env.EMULATE_VIYA = 'true'
    }
  }, 30000)
  it.each(['log', 'LOG,results', 'fields, log'])(
    'answers a web-job keyword _debug that asks for the log like 131: %s',
    async (debug) => {
      const folder = join(root, 'drive/files/Public/bridge')
      await writeFile(
        join(folder, 'keyword-web.js'),
        `_webout = JSON.stringify({debug: _debug}); console.log('keyword twin log')`
      )
      const target = '/SASJobExecution/?_program=/Public/bridge/keyword-web'
      const numeric = await request(app).post(`${target}&_debug=131`)
      const iframe = (body: string) => {
        const match = body.match(/src=(\/SASJobExecution\/\?_fileid=[^ >]+)/)
        if (!match) throw new Error('Missing captured-style iframe')
        return match[1]
      }
      for (const send of [
        () =>
          request(app).post(`${target}&_debug=${encodeURIComponent(debug)}`),
        () => request(app).post(target).field('_debug', debug)
      ]) {
        const page = await send()
        expect(page.status).toBe(200)
        expect(page.headers['content-type']).toBe(
          numeric.headers['content-type']
        )
        expect(page.text).toContain('keyword twin log')
        // the same page as 131: the log differs (it echoes the program, with
        // its _debug value and session folder) and so does the stored output's id
        const frame = (body: string) =>
          body
            .replace(/<pre>[\s\S]*<\/pre>/, '<pre></pre>')
            .replace(/_fileid=[^ >]+/, '_fileid=')
        expect(frame(page.text)).toBe(frame(numeric.text))
        expect(frame(page.text)).toContain('<pre></pre>')
        expect(frame(page.text)).toContain('<iframe')
        // the job reads the keyword list as text, as it does on JES and Compute
        const content = await request(app).get(iframe(page.text)).expect(200)
        expect(JSON.parse(content.text)).toEqual({ debug })
        const expected = await request(app)
          .get(iframe(numeric.text))
          .expect(200)
        expect(JSON.parse(expected.text)).toEqual({ debug: '131' })
        expect(content.headers['content-type']).toBe(
          expected.headers['content-type']
        )
      }
    },
    30000
  )
  it('runs a web-job keyword _debug without the log keyword as a plain run', async () => {
    const folder = join(root, 'drive/files/Public/bridge')
    await writeFile(
      join(folder, 'keyword-web.js'),
      `_webout = JSON.stringify({debug: _debug}); console.log('keyword twin log')`
    )
    const target = '/SASJobExecution/?_program=/Public/bridge/keyword-web'
    const plain = await request(app).post(target).expect(200)
    for (const mode of [ModeType.Desktop, ModeType.Server]) {
      process.env.MODE = mode
      try {
        const response = await request(app).post(`${target}&_debug=fields,time`)
        if (mode === ModeType.Server) {
          // server mode has its own authentication ahead of the run; all this
          // pins is that the debug value is not what refuses the request
          expect(response.text).not.toBe('Unsupported Viya web-job request.')
          continue
        }
        expect(response.status).toBe(200)
        expect(response.headers['content-type']).toBe(
          plain.headers['content-type']
        )
        expect(response.text).not.toContain('keyword twin log')
        expect(JSON.parse(response.text)).toEqual({ debug: 'fields,time' })
      } finally {
        process.env.MODE = ModeType.Desktop
      }
    }
  }, 30000)
  it('refuses a keyword _debug that asks for the log outside desktop, and malformed lists', async () => {
    const target = '/SASJobExecution/?_program=/Public/bridge/capture'
    for (const debug of ['log;x', 'log,', '12abc']) {
      const refused = await request(app)
        .post(`${target}&_debug=${encodeURIComponent(debug)}`)
        .expect(400)
      expect(refused.text).toBe('Unsupported Viya web-job request.')
      await request(app).post(target).field('_debug', debug).expect(400)
    }
    process.env.MODE = ModeType.Server
    try {
      const refused = await request(app)
        .post(`${target}&_debug=log,results`)
        .expect(400)
      expect(refused.text).toBe('Unsupported Viya web-job request.')
    } finally {
      process.env.MODE = ModeType.Desktop
    }
  })
  it('rejects unsupported debug levels, body selectors and debug outside desktop', async () => {
    const target = '/SASJobExecution/?_program=/Public/bridge/capture'
    await request(app).post(`${target}&_debug=128`).expect(400)
    await request(app).post(target).field('_debug', '128').expect(400)
    await request(app)
      .post(target)
      .attach('_debug', Buffer.from('131'), 'debug.txt')
      .expect(400)
    process.env.MODE = ModeType.Server
    try {
      await request(app).post(`${target}&_debug=131`).expect(400)
    } finally {
      process.env.MODE = ModeType.Desktop
    }
  })
  it('runs the unchanged seed appinit JS twin with a fresh adapter', async () => {
    const folder = join(
      root,
      'drive/files/Public/app/react-seed-app/services/common'
    )
    await mkdir(folder, { recursive: true })
    for (const file of ['appinit.js', 'springs.json', 'mock-sas-log.json'])
      await copyFile(
        join(__dirname, '../../fixtures/viya-web-job-seed', file),
        join(folder, file)
      )
    const address = listener.address()
    if (!address || typeof address === 'string')
      throw new Error('listener unavailable')
    const client = new SASjs({
      serverUrl: `http://127.0.0.1:${address.port}`,
      serverType: ServerType.SasViya,
      appLoc: '/Public/app/react-seed-app',
      debug: false
    })
    trace.length = 0
    const result = await client.request('services/common/appinit', null)
    expect(result.areas).toHaveLength(197)
    expect(result.areas.some((row: any) => row.AREA === 'Adak')).toBe(true)
    expect(trace.map((x) => x.method)).toEqual(['GET', 'GET', 'POST'])
    expect(
      trace.every((x) => x.status && x.status >= 200 && x.status < 300)
    ).toBe(true)
  }, 30000)
  it('keeps server authentication ahead of execution', async () => {
    const mongo = await MongoMemoryServer.create()
    await mongoose.connect(mongo.getUri())
    process.env.MODE = ModeType.Server
    const controller = getSessionController(RunTimeType.JS) as any
    const spy = jest.spyOn(controller, 'getSession')
    try {
      await request(app)
        .post('/SASJobExecution/?_program=/Public/bridge/capture')
        .expect(401)
      const user = await new UserController().createUser({
        displayName: 'Unprivileged',
        username: 'bridge-user',
        password: 'synthetic-password',
        isAdmin: false,
        isActive: true
      })
      const token = generateAccessToken({
        clientId: 'bridge-test',
        userId: user.uid
      })
      await saveTokensInDB(user.uid, 'bridge-test', token, 'synthetic-refresh')
      await request(app)
        .post('/SASJobExecution/?_program=/Public/bridge/capture')
        .auth(token, { type: 'bearer' })
        .expect(401)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
      process.env.MODE = ModeType.Desktop
      await mongoose.disconnect()
      await mongo.stop()
    }
  })
  it('does not forward web jobs when emulation is off and retains native POST', async () => {
    process.env.EMULATE_VIYA = 'false'
    try {
      // emulation off: the estate's spelling still runs a program, but as the
      // tier's own native run - the multipart input is processed (a web job
      // would discard it) and the answer carries no emulated-estate marker
      const estate = await request(app)
        .post('/SASJobExecution/?_program=/Public/bridge/capture')
        .field('sasjs_tables', 'input')
        .field('sasjs1data', 'native')
      expect(estate.status).toBe(200)
      expect(JSON.parse(estate.text).data).toBe('native')
      expect(estate.headers['x-sasjs-emulated']).toBeUndefined()
      const native = await request(app)
        .post('/StoredProgram?_program=/Public/bridge/capture')
        .field('sasjs_tables', 'input')
        .field('sasjs1data', 'native')
      expect(native.status).toBe(200)
      expect(JSON.parse(native.text).data).toBe('native')
    } finally {
      process.env.EMULATE_VIYA = 'true'
    }
  })
  it.each(
    ['/SASJobExecution/', '/StoredProgram', '/SASjsApi/stp/execute'].flatMap(
      (route) => [
        {
          route,
          type: 'multipart/form-data; boundary=abc; nonsense',
          empty: false
        },
        {
          route,
          type: 'multipart/form-data; boundary=abc; charset="broken',
          empty: false
        },
        {
          route,
          type: 'multipart/form-data; boundary=abc; nonsense',
          empty: true
        }
      ]
    )
  )(
    'rejects malformed multipart header $type (empty=$empty) on $route',
    async ({ route, type, empty }) => {
      const marker = join(root, 'multipart-executed')
      await rm(marker, { force: true })
      await writeFile(
        join(root, 'drive/files/Public/bridge/multipart-guard.js'),
        `fs.writeFileSync(${JSON.stringify(marker)}, 'executed'); _webout = '{}'`
      )
      const payload =
        '--abc\r\nContent-Disposition: form-data; name="input"; filename="input.csv"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--abc--\r\n'
      const controller = getSessionController(RunTimeType.JS) as any
      const spy = jest.spyOn(controller, 'getSession')
      try {
        const response = await request(app)
          .post(`${route}?_program=/Public/bridge/multipart-guard`)
          .set('Content-Type', type)
          .send(empty ? '' : payload)
        expect(response.status).toBe(400)
        await expect(
          import('fs/promises').then((fs) => fs.stat(marker))
        ).rejects.toMatchObject({ code: 'ENOENT' })
        expect(spy).not.toHaveBeenCalled()
      } finally {
        spy.mockRestore()
        await rm(marker, { force: true })
      }
    }
  )
  it.each(['/SASJobExecution/', '/StoredProgram', '/SASjsApi/stp/execute'])(
    'delivers a file with quoted multipart parameters on %s',
    async (route) => {
      const payload =
        '--abc\r\nContent-Disposition: form-data; name="input"; filename="input.csv"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--abc--\r\n'
      for (const type of [
        'multipart/form-data; boundary="abc"; note="a;b"',
        'multipart/form-data; note="a\\\"b"; boundary=abc'
      ]) {
        const response = await request(app)
          .post(`${route}?_program=/Public/bridge/capture`)
          .set('Content-Type', type)
          .send(payload)
        expect(response.status).toBe(200)
        expect(JSON.parse(response.text)).toMatchObject({
          count: 1,
          upload: 'hello'
        })
      }
    }
  )
  it('cleans up a reservation after malformed multipart', async () => {
    const controller = getSessionController(RunTimeType.JS) as any
    const spy = jest.spyOn(controller, 'getSession')
    await request(app)
      .post('/SASJobExecution/?_program=/Public/bridge/capture')
      .set('Content-Type', 'multipart/form-data; boundary=bad')
      .send('--bad\r\n')
      .expect(400)
    expect(spy).toHaveBeenCalledTimes(1)
    const session = await spy.mock.results[0].value
    expect(session.state).not.toBe(SessionState.running)
    spy.mockRestore()
  })
  it('rejects a zero-byte multipart request without a boundary', async () => {
    const controller = getSessionController(RunTimeType.JS) as any
    const spy = jest.spyOn(controller, 'getSession')
    try {
      await request(app)
        .post('/SASJobExecution/?_program=/Public/bridge/capture')
        .set('Content-Type', 'multipart/form-data; charset=utf-8')
        .set('Content-Length', '0')
        .expect(400)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
  it('releases a JS reservation if the uploader disconnects', async () => {
    const controller = getSessionController(RunTimeType.JS) as any
    const spy = jest.spyOn(controller, 'getSession')
    const address = listener.address()
    if (!address || typeof address === 'string')
      throw new Error('listener unavailable')
    try {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port: address.port,
          path: '/SASJobExecution/?_program=/Public/bridge/capture',
          method: 'POST',
          headers: {
            'Content-Type': 'multipart/form-data; boundary=test',
            'Content-Length': '10000'
          }
        })
        req.on('error', () => resolve())
        req.on('response', () => reject(new Error('unexpected response')))
        req.write(
          '--test\r\nContent-Disposition: form-data; name="input"; filename="input.csv"\r\nContent-Type: text/csv\r\n\r\npartial'
        )
        const interval = setInterval(() => {
          if (spy.mock.results.length) {
            clearInterval(interval)
            req.destroy()
          }
        }, 10)
      })
      const session = await spy.mock.results[0].value
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(session.state).not.toBe(SessionState.running)
      expect(
        (await readdir(session.path)).filter((name) =>
          name.startsWith('req_file_')
        )
      ).toEqual([])
    } finally {
      spy.mockRestore()
    }
  }, 30000)
  it('releases a reservation when the response closes after a complete upload', async () => {
    const controller = getSessionController(RunTimeType.JS) as any
    const executeSpy = jest.spyOn(ExecutionController.prototype, 'executeFile')
    const original = controller.getSession.bind(controller)
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const serverClosed = new Promise<void>((resolve) => {
      onResponseClose = resolve
    })
    let session: any
    const spy = jest
      .spyOn(controller, 'getSession')
      .mockImplementation(async (username: unknown) => {
        session = await original(username)
        entered()
        await gate
        return session
      })
    const address = listener.address()
    if (!address || typeof address === 'string')
      throw new Error('listener unavailable')
    try {
      const req = httpRequest({
        host: '127.0.0.1',
        port: address.port,
        path: '/SASJobExecution/?_program=/Public/bridge/capture',
        method: 'POST',
        headers: { 'Content-Length': '0' }
      })
      const closed = new Promise<void>((resolve) =>
        req.on('error', () => resolve())
      )
      req.end()
      await started
      req.destroy()
      await closed
      await serverClosed
      release()
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(session.state).not.toBe(SessionState.running)
      expect(executeSpy).not.toHaveBeenCalled()
    } finally {
      release()
      onResponseClose = undefined
      spy.mockRestore()
      executeSpy.mockRestore()
    }
  }, 30000)
  it('removes uploaded parts and releases the session when a body selector is refused', async () => {
    const controller = getSessionController(RunTimeType.JS) as any
    const spy = jest.spyOn(controller, 'getSession')
    try {
      await request(app)
        .post('/SASJobExecution/?_program=/Public/bridge/capture')
        .attach('input', Buffer.from('sensitive'), 'input.csv')
        .field('_program', '/Public/bridge/other')
        .expect(400)
      const session = await spy.mock.results[0].value
      expect(session.state).not.toBe(SessionState.running)
      expect(
        (await readdir(session.path)).filter((name) =>
          name.startsWith('req_file_')
        )
      ).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
})
