import { createHash } from 'crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import type { Request } from 'express'
import { RunTimeType, SECRETS } from '../../../utils'
import { viyaServices } from '../services'
import { localComputeCode } from '../localJes'
import { ExecutionController } from '../../../controllers/internal'

test('a SAS comment on its own line selects a registered JS twin with dynamic input', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'comment-twin-'))
  const saved = {
    root: process.sasjsRoot,
    drive: process.driveLoc,
    logs: process.logsLoc,
    secrets: process.secrets,
    runtimes: process.runTimes,
    node: process.nodeLoc,
    logger: process.logger,
    env: { ...process.env }
  }
  process.sasjsRoot = root
  process.driveLoc = path.join(root, 'drive')
  process.logsLoc = path.join(root, 'logs')
  process.secrets = SECRETS
  process.runTimes = [RunTimeType.JS]
  process.nodeLoc = process.execPath
  process.logger = { info: () => {}, warn: () => {}, error: () => {} } as any
  process.env.MODE = 'desktop'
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
  try {
    const file = path.join(root, 'drive/files/fixture/twin.js')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      '// SASJS_MOCK_OUTCOME: warning 4\nconsole.log("input=" + value); _webout = JSON.stringify({value, program: _program})'
    )
    const execute = viyaServices(req).viya!.execute!
    for (const value of ['alpha', 'beta']) {
      const result = await execute({
        program: ['/* SASJS_MOCK: /fixture/job */', '%abort;'],
        variables: { value, _program: '/other/data' }
      } as any)
      expect(result).toMatchObject({
        state: 'warning',
        jobConditionCode: 4,
        webout: JSON.stringify({ value, program: '/other/data' })
      })
      expect(result.log).toContain(`input=${value}`)
      expect(result.log).toContain('JS mock (not SAS)')
    }
    const run = (program: string, variables: Record<string, unknown> = {}) =>
      execute({ program, variables } as any)
    const standalone = await run(' /* SASJS_MOCK: /fixture/job */', {
      _program: '/other/data',
      value: 'standalone'
    })
    expect(standalone).toMatchObject({
      state: 'warning',
      jobConditionCode: 4,
      webout: JSON.stringify({ value: 'standalone', program: '/other/data' })
    })
    const crlf = await run(' /* SASJS_MOCK: /fixture/job */\r\n%abort;', {
      _program: '/other/data',
      value: 'crlf'
    })
    expect(crlf).toMatchObject({ state: 'warning', jobConditionCode: 4 })
    // Position is not part of the contract: a client that compiles before
    // submitting cannot keep the directive first, because the compiler drops
    // comments that precede the first statement and keeps the ones that follow.
    for (const [name, program] of [
      ['second line', '/* other */\n/* SASJS_MOCK: /fixture/job */\n%abort;'],
      [
        'after the program',
        'data;\n  do x=1 to 100;\n  output;\n  end;\nrun;\n/* SASJS_MOCK: /fixture/job */\n'
      ],
      ['later line, CRLF', '%abort;\r\n/* SASJS_MOCK: /fixture/job */\r\n'],
      ['indented', '  /* SASJS_MOCK: /fixture/job */  \n%abort;']
    ] as const) {
      const moved = await run(program, {
        _program: '/other/data',
        value: name
      })
      expect(moved).toMatchObject({
        state: 'warning',
        jobConditionCode: 4,
        webout: JSON.stringify({ value: name, program: '/other/data' })
      })
    }
    const code = '/* SASJS_MOCK: /fixture/job */\n%abort;'
    for (const invalid of [
      '/* SASJS_MOCK: /fixture/missing */\n%abort;',
      '/* SASJS_MOCK: constructor */\n%abort;',
      '/* SASJS_MOCK: /fixture/../job */\n%abort;',
      // the first directive is the one that is selected
      '/* SASJS_MOCK: /fixture/missing */\n/* SASJS_MOCK: /fixture/job */\n%abort;',
      // no directive at all
      '%abort;',
      // a comment with anything after it on the same line is not a directive
      '/* SASJS_MOCK: /fixture/job */ trailing\n%abort;'
    ])
      await expect(run(invalid, { _program: '/fixture/job' })).rejects.toThrow()
    const remote = {
      ...req,
      socket: { remoteAddress: '192.0.2.1' }
    } as unknown as Request
    await expect(
      viyaServices(remote).viya!.execute!({
        program: code,
        variables: {}
      } as any)
    ).rejects.toThrow()
    process.runTimes = [RunTimeType.JS, RunTimeType.SAS]
    await expect(run(code)).rejects.toThrow()
    process.runTimes = [RunTimeType.JS, RunTimeType.PY]
    await expect(run(code)).rejects.toThrow()
    process.runTimes = [RunTimeType.JS]
    const named = await run(localComputeCode('/fixture/job'), {
      _program: '/fixture/job',
      value: 'named'
    })
    expect(named).toMatchObject({
      state: 'warning',
      jobConditionCode: 4,
      webout: JSON.stringify({ value: 'named', program: '/fixture/job' })
    })
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{}'
    expect(await run(code)).toEqual({
      state: 'failed',
      log: 'Mock Compute (not SAS)\nUnregistered local script mock.'
    })
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = JSON.stringify({
      [createHash('sha256').update(code).digest('hex')]: {
        state: 'error',
        log: 'exact',
        jobConditionCode: 7
      }
    })
    expect(await run(code)).toEqual({
      state: 'error',
      log: 'Mock Compute (not SAS)\nexact',
      jobConditionCode: 7
    })
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{'
    expect(await run(code)).toEqual({
      state: 'failed',
      log: 'Mock Compute (not SAS)\nInvalid local script mock registry.'
    })
    delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    await writeFile(
      file,
      '// SASJS_MOCK_OUTCOME: warning 4\nthrow new Error("crash")'
    )
    const crashed = await run(code)
    expect(crashed.state).toBe('failed')
    expect(crashed.jobConditionCode).toBeUndefined()
    process.env.MODE = 'server'
    const controller = jest
      .spyOn(ExecutionController.prototype, 'executeProgram')
      .mockResolvedValue({ result: Buffer.from('sas'), log: 'sas log' } as any)
    try {
      expect(await run(code)).toEqual({ webout: 'sas', log: 'sas log' })
      expect(controller).toHaveBeenCalledWith(
        expect.objectContaining({ program: code, runTime: RunTimeType.SAS })
      )
    } finally {
      controller.mockRestore()
    }
  } finally {
    process.sasjsRoot = saved.root
    process.driveLoc = saved.drive
    process.logsLoc = saved.logs
    process.secrets = saved.secrets
    process.runTimes = saved.runtimes
    process.nodeLoc = saved.node
    process.logger = saved.logger
    process.env = saved.env
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
