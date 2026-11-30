import { spawn } from 'child_process'
import cookieParser from 'cookie-parser'
import express from 'express'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import type { Server } from 'http'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import request from 'supertest'
import { configureBodyParsers } from '../app-modules'
import { ModeType, RunTimeType, SECRETS } from '../utils'

jest.unmock('axios')

const cliEntry = () =>
  process.env.SASJS_CLI_ENTRY ||
  join(dirname(require.resolve('@sasjs/cli/package.json')), 'build/index.js')

const runCli = (args: string[], cwd: string, home: string) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry(), ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        NO_PROXY: '*',
        no_proxy: '*',
        NO_COLOR: '1',
        // Opaque fixtures accepted by desktop mode, not an authentication test.
        ACCESS_TOKEN: 'local-fixture',
        REFRESH_TOKEN: 'local-fixture'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += String(chunk)))
    child.stderr.on('data', (chunk) => (output += String(chunk)))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
  })

describe('real CLI against local Viya JS twin', () => {
  let root: string
  let listener: Server
  let project: string
  let home: string
  let origin: string
  let definitionId: string
  let definitionCode: string
  const selector = '/Public/bridge/capture'
  const saved = {
    root: process.sasjsRoot,
    drive: process.driveLoc,
    logs: process.logsLoc,
    secrets: process.secrets,
    runtimes: process.runTimes,
    node: process.nodeLoc,
    logger: process.logger,
    mode: process.env.MODE,
    emulate: process.env.EMULATE_VIYA,
    registry: process.env.LOCAL_VIYA_JS_JOBS,
    scripts: process.env.LOCAL_VIYA_SCRIPT_MOCKS
  }
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'viya-cli-twin-'))
    project = join(root, 'project')
    home = join(root, 'home')
    process.sasjsRoot = root
    process.driveLoc = join(root, 'drive')
    process.logsLoc = join(root, 'logs')
    process.secrets = SECRETS
    process.runTimes = [RunTimeType.JS]
    process.nodeLoc = process.execPath
    process.logger = { info: () => {}, warn: () => {}, error: () => {} } as any
    process.env.MODE = ModeType.Desktop
    process.env.EMULATE_VIYA = 'true'
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      [selector]: '/Public/bridge/capture.js'
    })
    delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    const folder = join(root, 'drive/files/Public/bridge')
    await mkdir(folder, { recursive: true })
    await mkdir(join(root, 'uploads'), { recursive: true })
    await mkdir(join(project, 'sasjs'), { recursive: true })
    await mkdir(home, { recursive: true })
    await writeFile(
      join(folder, 'capture.js'),
      `_webout = JSON.stringify({program: _program, data: typeof sasjs1data === 'undefined' ? null : sasjs1data, count: _WEBIN_FILE_COUNT, upload: _WEBIN_FILE_COUNT ? fs.readFileSync(_WEBIN_FILEREF1, 'utf8') : null, input: typeof input === 'undefined' ? null : input}); console.log('CLI_ACCEPTANCE_JS_TWIN', typeof input === 'undefined' ? '' : input)`
    )
    const app = express()
    app.use(cookieParser())
    configureBodyParsers(app)
    const { setupRoutes } = await import('../routes/setupRoutes')
    await setupRoutes(app)
    listener = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => listener.once('listening', resolve))
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('no listener')
    origin = `http://127.0.0.1:${address.port}`
    await writeFile(
      join(project, 'sasjs/sasjsconfig.json'),
      JSON.stringify({
        defaultTarget: 'viya',
        targets: [
          {
            name: 'viya',
            serverType: 'SASVIYA',
            serverUrl: origin,
            appLoc: '/Public/bridge',
            contextName: 'SASjs Mock context'
          }
        ]
      })
    )
    const parent = await request(listener)
      .get('/folders/folders/@item?path=/Public/bridge')
      .expect(200)
    definitionCode = `%put never execute;\nx 'touch "${join(root, 'sas-sentinel')}"';\nrun;`
    const created = await request(listener)
      .post(
        `/jobDefinitions/definitions?parentFolderUri=${encodeURIComponent(`/folders/folders/${parent.body.id}`)}`
      )
      .send({
        name: 'capture',
        type: 'Compute',
        code: definitionCode,
        parameters: [],
        links: []
      })
      .expect(201)
    definitionId = created.body.id
  })

  afterAll(async () => {
    try {
      if (listener)
        await new Promise<void>((resolve) => listener.close(() => resolve()))
      if (root) await rm(root, { recursive: true, force: true })
    } finally {
      process.sasjsRoot = saved.root
      process.driveLoc = saved.drive
      process.logsLoc = saved.logs
      process.secrets = saved.secrets
      process.runTimes = saved.runtimes
      process.nodeLoc = saved.node
      process.logger = saved.logger
      restore('MODE', saved.mode)
      restore('EMULATE_VIYA', saved.emulate)
      restore('LOCAL_VIYA_JS_JOBS', saved.registry)
      restore('LOCAL_VIYA_SCRIPT_MOCKS', saved.scripts)
    }
  })

  it.each([
    ['inline', 'alpha', 0, 'data'],
    ['upload', 'semi;colon', 1, 'upload']
  ] as const)(
    'executes a CLI request with %s data through Compute',
    async (kind, value, count, field) => {
      const source = `${kind}.json`
      await writeFile(
        join(project, source),
        JSON.stringify({ input: [{ value }] })
      )
      const result = await runCli(
        [
          'request',
          selector,
          '-t',
          'viya',
          '-d',
          source,
          '-l',
          `${kind}.log`,
          '-o',
          `${kind}-output.json`
        ],
        project,
        home
      )
      expect({
        code: result.code,
        output: result.code === 0 ? '' : result.output
      }).toEqual({ code: 0, output: '' })
      const response = JSON.parse(
        await readFile(join(project, `${kind}-output.json`), 'utf8')
      )
      expect(response.program).toBe(selector)
      expect(response.count).toBe(count)
      expect(response[field]).toContain(value)
      const log = await readFile(join(project, `${kind}.log`), 'utf8')
      expect(log).toContain('JS mock (not SAS)')
      expect(log).toContain('CLI_ACCEPTANCE_JS_TWIN')
      await expect(stat(join(root, 'sas-sentinel'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    }
  )

  it('executes a persisted job through the CLI without executing its SAS', async () => {
    await writeFile(
      join(project, 'job.json'),
      JSON.stringify({ macroVars: { input: 'job-hello' } })
    )
    const result = await runCli(
      [
        'job',
        'execute',
        selector,
        '-t',
        'viya',
        '-s',
        'job.json',
        '-w',
        '-l',
        'job.log',
        '-o',
        'job-output.json'
      ],
      project,
      home
    )
    expect({
      code: result.code,
      output: result.code === 0 ? '' : result.output
    }).toEqual({ code: 0, output: '' })
    const job = JSON.parse(
      await readFile(join(project, 'job-output.json'), 'utf8')
    )
    expect(job).toMatchObject({ state: 'completed', jobConditionCode: 0 })
    const log = await readFile(join(project, 'job.log'), 'utf8')
    expect(log).toContain('JS mock (not SAS)')
    expect(log).toContain('CLI_ACCEPTANCE_JS_TWIN')
    expect(log).toContain('job-hello')
    const definition = await request(listener)
      .get(`/jobDefinitions/definitions/${definitionId}`)
      .expect(200)
    expect(definition.body.code).toBe(definitionCode)
    await expect(stat(join(root, 'sas-sentinel'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })
})
