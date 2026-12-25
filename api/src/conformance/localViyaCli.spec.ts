import { spawn } from 'child_process'
import cookieParser from 'cookie-parser'
import express from 'express'
import { closeSync, constants, openSync, realpathSync } from 'fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import type { Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import request from 'supertest'
import { configureBodyParsers } from '../app-modules'
import { ExecutionController } from '../controllers/internal/Execution'
import { ModeType, RunTimeType, SECRETS } from '../utils'
import { cliEntry } from './cliEntry'

jest.unmock('axios')

const runCli = (args: string[], cwd: string, home: string, timeoutMs = 30000) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    if (process.platform === 'win32') {
      reject(new Error('CLI process-tree timeout is unsupported on Windows'))
      return
    }
    const child = spawn(process.execPath, [cliEntry(), ...args], {
      cwd,
      // A dedicated POSIX process group lets the timeout terminate descendants
      // without signalling Jest's own process group.
      detached: true,
      env: {
        // Allow only OS essentials: CLI config, credentials, proxies and Node hooks
        // must never leak from the invoking environment.
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(
              key.toUpperCase()
            )
          )
        ),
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
    let timedOut = false
    let timeoutError: unknown
    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          // The whole group may already have exited.
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            timeoutError = error
            child.kill('SIGKILL')
          }
        }
      }
      // Descendants may hold inherited pipes open even after the child exits.
      child.stdout.destroy()
      child.stderr.destroy()
    }, timeoutMs)
    child.stdout.on('data', (chunk) => (output += String(chunk)))
    child.stderr.on('data', (chunk) => (output += String(chunk)))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timeoutError) reject(timeoutError)
      else if (timedOut)
        reject(new Error(`CLI timed out after ${timeoutMs}ms: ${output}`))
      else resolve({ code, output })
    })
  })

const testPosix = process.platform === 'win32' ? test.skip : test
// Windows deliberately refuses the runner: killing only the child would leak its
// descendants, while the real CLI acceptance cases require Linux procfs anyway.
testPosix('times out a hanging CLI and reaps it before rejecting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cli-hang-'))
  const previous = process.env.SASJS_CLI_ENTRY
  const entry = join(root, 'hang.js')
  const pidFile = join(root, 'pid')
  try {
    await writeFile(
      entry,
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 1500)`
    )
    process.env.SASJS_CLI_ENTRY = entry
    const start = Date.now()
    await expect(runCli([], root, root, 500)).rejects.toThrow(/timed out/i)
    expect(Date.now() - start).toBeLessThan(2000)
    const pid = Number(await readFile(pidFile, 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow()
  } finally {
    if (previous === undefined) delete process.env.SASJS_CLI_ENTRY
    else process.env.SASJS_CLI_ENTRY = previous
    await rm(root, { recursive: true, force: true })
  }
})

const testLinuxProcessTree = process.platform === 'linux' ? test : test.skip

testLinuxProcessTree(
  'times out a CLI and terminates its descendant process group',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-tree-'))
    const previous = process.env.SASJS_CLI_ENTRY
    const entry = join(root, 'parent.js')
    const parentPid = join(root, 'parent.pid')
    const childPid = join(root, 'child.pid')
    try {
      const childCode = `require('fs').writeFileSync(${JSON.stringify(childPid)}, String(process.pid)); setTimeout(() => {}, 5000)`
      await writeFile(
        entry,
        `require('fs').writeFileSync(${JSON.stringify(parentPid)}, String(process.pid)); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`
      )
      process.env.SASJS_CLI_ENTRY = entry
      await expect(runCli([], root, root, 2000)).rejects.toThrow(/timed out/i)
      const parent = Number(await readFile(parentPid, 'utf8'))
      const child = Number(await readFile(childPid, 'utf8'))
      expect(() => process.kill(parent, 0)).toThrow()
      // An orphan may briefly be a zombie until init reaps it; that is exited,
      // not a surviving process. Poll procfs rather than relying on kill(pid, 0).
      let running = true
      for (let attempt = 0; attempt < 50 && running; attempt++) {
        try {
          const stat = await readFile(`/proc/${child}/stat`, 'utf8')
          running = !/\) [ZX] /.test(stat)
        } catch (error) {
          // a process the kernel reaps mid-read fails the /proc read with ESRCH
          // as well as ENOENT
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'ESRCH') throw error
          running = false
        }
        if (running) await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(running).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.SASJS_CLI_ENTRY
      else process.env.SASJS_CLI_ENTRY = previous
      await rm(root, { recursive: true, force: true })
    }
  }
)

testPosix(
  'isolates CLI configuration and credentials from the parent environment',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-env-'))
    const previous = { ...process.env }
    try {
      const entry = join(root, 'env.js')
      await writeFile(entry, `console.log(JSON.stringify(process.env))`)
      process.env.SASJS_CLI_ENTRY = entry
      Object.assign(process.env, {
        CLIENT: 'inherited',
        SECRET: 'inherited',
        API_SERVER_URL: 'inherited',
        SASJS_SERVER_URL: 'inherited',
        SAS_USERNAME: 'inherited',
        SAS_PASSWORD: 'inherited',
        NODE_OPTIONS: '--no-warnings',
        VERBOSE: 'inherited'
      })
      const result = await runCli([], root, root)
      const env = JSON.parse(result.output)
      for (const key of [
        'CLIENT',
        'SECRET',
        'API_SERVER_URL',
        'SASJS_SERVER_URL',
        'SAS_USERNAME',
        'SAS_PASSWORD',
        'NODE_OPTIONS',
        'VERBOSE'
      ])
        expect(env[key]).toBeUndefined()
      expect(env.ACCESS_TOKEN).toBe('local-fixture')
      expect(env.HOME).toBe(root)
    } finally {
      process.env = previous
      await rm(root, { recursive: true, force: true })
    }
  }
)

const supportsComputeTwin = (() => {
  if (process.platform !== 'linux') return false
  let fd: number | undefined
  try {
    fd = openSync(__filename, constants.O_RDONLY)
    return realpathSync(`/proc/self/fd/${fd}`) === realpathSync(__filename)
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
})()
const describeComputeTwin = supportsComputeTwin ? describe : describe.skip
// Jest displays this reason in the skipped suite title.
describeComputeTwin(
  'real CLI against local Viya JS twin (requires Linux /proc/self/fd)',
  () => {
    let root: string
    let listener: Server
    let project: string
    let home: string
    let origin: string
    let definitionId: string
    let definitionCode: string
    let executeProgramSpy: jest.SpyInstance
    let executeFileSpy: jest.SpyInstance
    beforeEach(() => {
      executeProgramSpy = jest.spyOn(
        ExecutionController.prototype,
        'executeProgram'
      )
      executeFileSpy = jest.spyOn(ExecutionController.prototype, 'executeFile')
    })
    afterEach(() => {
      try {
        const calls = [
          ...executeProgramSpy.mock.calls,
          ...executeFileSpy.mock.calls
        ]
        expect(calls.length).toBeGreaterThan(0)
        for (const [args] of calls) expect(args.runTime).toBe(RunTimeType.JS)
      } finally {
        executeProgramSpy.mockRestore()
        executeFileSpy.mockRestore()
      }
    })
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
      process.logger = {
        info: () => {},
        warn: () => {},
        error: () => {}
      } as any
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
      if (!address || typeof address === 'string')
        throw new Error('no listener')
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
      definitionCode = `%put persisted SAS definition;
data _null_;
  put "hello";
run;`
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
        if (listener) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              listener.closeAllConnections()
              reject(new Error('HTTP listener did not close within 5 seconds'))
            }, 5000)
            listener.close((error) => {
              clearTimeout(timer)
              if (error) reject(error)
              else resolve()
            })
            listener.closeAllConnections()
          })
        }
      } finally {
        try {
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
    })
  }
)
