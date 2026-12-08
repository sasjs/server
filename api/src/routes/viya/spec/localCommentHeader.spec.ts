import type { Request } from 'express'
import { viyaServices } from '../services'
import { RunTimeType } from '../../../utils'

const req = {
  protocol: 'http',
  get: () => 'localhost',
  socket: { remoteAddress: '127.0.0.1' }
} as unknown as Request

test('first-line SAS comment returns a labelled synthetic outcome only in desktop JS mode', async () => {
  const previous = { ...process.env }
  const runtimes = process.runTimes
  try {
    process.env.MODE = 'desktop'
    process.env.LOCAL_VIYA_JS_JOBS = '{}'
    delete process.env.LOCAL_VIYA_SCRIPT_MOCKS
    process.runTimes = [RunTimeType.JS]
    const execute = viyaServices(req).viya!.execute!
    const run = (program: string | string[]) =>
      execute({ program, variables: {} } as any)
    const header =
      ' /* SASJS_MOCK: {"state":"completed","log":"synthetic log"} */'
    expect(await run([header, 'data; run;'])).toEqual({
      state: 'completed',
      log: 'Mock Compute (not SAS)\nsynthetic log'
    })
    expect(
      await run(
        ' /* SASJS_MOCK: {"state":"failed","log":"synthetic fail"} */\r\n%abort;'
      )
    ).toEqual({
      state: 'failed',
      log: 'Mock Compute (not SAS)\nsynthetic fail'
    })
    await expect(run('data; run;')).rejects.toThrow(
      'invalid registered definition'
    )
    await expect(run([header, '   '])).rejects.toThrow()
    await expect(run(' /* SASJS_MOCK: {oops} */\ndata; run;')).rejects.toThrow(
      'Invalid local comment mock.'
    )
    await expect(
      run(' /* SASJS_MOCK: {"state":"completed","log":"x */ y"} */\ndata; run;')
    ).rejects.toThrow()
    const remote = {
      ...req,
      socket: { remoteAddress: '192.0.2.1' }
    } as unknown as Request
    await expect(
      viyaServices(remote).viya!.execute!({
        program: [header, 'data; run;'],
        variables: {}
      } as any)
    ).rejects.toThrow()
    process.runTimes = [RunTimeType.JS, RunTimeType.SAS]
    await expect(run([header, 'data; run;'])).rejects.toThrow()
    process.runTimes = [RunTimeType.JS, RunTimeType.PY]
    await expect(run([header, 'data; run;'])).rejects.toThrow()
    process.runTimes = [RunTimeType.JS]
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{}'
    expect(await run([header, 'data; run;'])).toEqual({
      state: 'failed',
      log: 'Mock Compute (not SAS)\nUnregistered local script mock.'
    })
    process.env.LOCAL_VIYA_SCRIPT_MOCKS = '{'
    expect(await run([header, 'data; run;'])).toEqual({
      state: 'failed',
      log: 'Mock Compute (not SAS)\nInvalid local script mock registry.'
    })
  } finally {
    process.env = previous
    process.runTimes = runtimes
  }
})
