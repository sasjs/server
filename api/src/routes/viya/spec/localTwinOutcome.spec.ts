import { access, mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import type { Request } from 'express'
import { executeLocalCompute } from '../localCompute'
import { localComputeCode } from '../localJes'
import { ModeType, RunTimeType, SECRETS } from '../../../utils'

it('uses the registered twin header for a synthetic outcome without trusting request fields', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'twin-outcome-'))
  const saved = {
    root: process.sasjsRoot,
    drive: process.driveLoc,
    logs: process.logsLoc,
    secrets: process.secrets,
    runtimes: process.runTimes,
    node: process.nodeLoc,
    logger: process.logger,
    mode: process.env.MODE,
    jobs: process.env.LOCAL_VIYA_JS_JOBS,
    scripts: process.env.LOCAL_VIYA_SCRIPT_MOCKS
  }
  process.sasjsRoot = root
  process.driveLoc = path.join(root, 'drive')
  process.logsLoc = path.join(root, 'logs')
  process.secrets = SECRETS
  process.runTimes = [RunTimeType.JS]
  process.nodeLoc = process.execPath
  process.logger = { info: () => {}, warn: () => {}, error: () => {} } as any
  process.env.MODE = ModeType.Desktop
  process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
    '/fixture/job': '/fixture/twin.js'
  })
  delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
  const req = {
    headers: {},
    cookies: {},
    protocol: 'http',
    get: () => 'localhost',
    user: { isAdmin: true },
    socket: { remoteAddress: '127.0.0.1' }
  } as unknown as Request
  const file = path.join(root, 'drive/files/fixture/twin.js')
  const run = () =>
    executeLocalCompute(req, localComputeCode('/fixture/job'), {
      _program: '/fixture/job',
      state: 'completed',
      jobConditionCode: 0
    })
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      '// SASJS_MOCK_OUTCOME: error 12\nconsole.log("fixture"); _webout = "{}"'
    )
    const result = await run()
    expect(result).toMatchObject({
      state: 'error',
      jobConditionCode: 12,
      webout: '{}'
    })
    expect(result.log).toContain('JS mock (not SAS)')
    expect(result.log).toContain('fixture')
    for (const [directive, state, code] of [
      ['warning 4', 'warning', 4],
      ['completed 0', 'completed', 0],
      ['failed', 'failed', undefined],
      ['error 2147483647', 'error', 2147483647]
    ] as const) {
      await writeFile(
        file,
        `// SASJS_MOCK_OUTCOME: ${directive}\n_webout = "{}"`
      )
      const outcome = await run()
      expect(outcome.state).toBe(state)
      expect(outcome.jobConditionCode).toBe(code)
    }
    const sentinel = path.join(root, 'should-not-run')
    await writeFile(
      file,
      `// SASJS_MOCK_OUTCOME: error 2147483648\nfs.writeFileSync(${JSON.stringify(sentinel)}, "ran"); _webout = "{}"`
    )
    await expect(run()).rejects.toThrow('Invalid local JS mock condition code.')
    await expect(access(sentinel)).rejects.toThrow()
    await writeFile(
      file,
      'console.log("before");\r// SASJS_MOCK_OUTCOME: warning 4\n_webout = "{}"'
    )
    const notFirst = await run()
    expect(notFirst.state).toBeUndefined()
    expect(notFirst.jobConditionCode).toBeUndefined()
    await writeFile(
      file,
      '// SASJS_MOCK_OUTCOME: warning 4\rconsole.log("after");\n_webout = "{}"'
    )
    const notEntireLine = await run()
    expect(notEntireLine.state).toBeUndefined()
    expect(notEntireLine.jobConditionCode).toBeUndefined()
    await writeFile(file, 'console.log("WARNING: just a log"); _webout = "{}"')
    const plain = await run()
    expect(plain.state).toBeUndefined()
    expect(plain.jobConditionCode).toBeUndefined()
    await writeFile(
      file,
      '// SASJS_MOCK_OUTCOME: warning 4\nthrow new Error("crashed")'
    )
    const crashed = await run()
    expect(crashed.state).toBe('failed')
    expect(crashed.jobConditionCode).toBeUndefined()
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{}'
    await expect(run()).rejects.toThrow('Unregistered local script mock.')
    delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    await expect(
      executeLocalCompute(req, 'wrong code', { _program: '/fixture/job' })
    ).rejects.toThrow('invalid registered definition or selector')
  } finally {
    process.sasjsRoot = saved.root
    process.driveLoc = saved.drive
    process.logsLoc = saved.logs
    process.secrets = saved.secrets
    process.runTimes = saved.runtimes
    process.nodeLoc = saved.node
    process.logger = saved.logger
    for (const [key, value] of Object.entries({
      MODE: saved.mode,
      LOCAL_VIYA_JS_JOBS: saved.jobs,
      LOCAL_VIYA_SCRIPT_MOCKS: saved.scripts
    })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
