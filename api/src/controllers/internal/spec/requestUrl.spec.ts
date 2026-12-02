import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import {
  createJSProgram,
  createPythonProgram,
  createRProgram,
  createSASProgram,
  createViyaSASProgram
} from '..'

describe('request URL in generated programs', () => {
  let dir: string
  const pre: any = {
    username: 'test',
    userId: 'id',
    displayName: 'Test',
    serverUrl: 'http://localhost'
  }
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'request-url-'))
    ;(process as any).driveLoc = dir
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const generate = async (runtime: string, requestPath?: string) => {
    const context = { ...pre, requestPath }
    const vars: any = { _URL: 'forged', _url: 'also-forged' }
    const session: any = { path: dir }
    const paths = [
      path.join(dir, 'webout'),
      path.join(dir, 'headers'),
      path.join(dir, 'token')
    ]
    if (runtime === 'sas')
      return createSASProgram(
        '',
        context,
        vars,
        session,
        paths[0],
        paths[1],
        paths[2]
      )
    if (runtime === 'viya') return createViyaSASProgram('', context, vars)
    if (runtime === 'js')
      return createJSProgram(
        '_webout = JSON.stringify({url: typeof _URL === "undefined" ? null : _URL})',
        context,
        vars,
        session,
        paths[0],
        paths[1],
        paths[2]
      )
    if (runtime === 'py')
      return createPythonProgram(
        'import json\nopen(_WEBOUT, "w").write(json.dumps(globals().get("_URL")))',
        context,
        vars,
        session,
        paths[0],
        paths[1],
        paths[2]
      )
    return createRProgram(
      '',
      context,
      vars,
      session,
      paths[0],
      paths[1],
      paths[2]
    )
  }

  it.each(['js', 'py'])(
    '%s executes with an inert, exact path and no shadowing',
    async (runtime) => {
      const requestPath = '/path/";process.exit(99);\\%25&name'
      const program = await generate(runtime, requestPath)
      const file = path.join(dir, `run.${runtime}`)
      writeFileSync(file, program)
      execFileSync(runtime === 'js' ? process.execPath : 'python3', [file])
      const value = JSON.parse(readFileSync(path.join(dir, 'webout'), 'utf8'))
      expect(runtime === 'js' ? value.url : value).toBe(requestPath)
    }
  )

  it.each(['sas', 'viya'])(
    '%s masks the path and ignores case-insensitive parameter impostors',
    async (runtime) => {
      const program = await generate(runtime, '/a/%25&x;\'"(p)')
      expect(program).toContain('%let _URL=%nrstr(/a/%%25&x;%\'%"%(p%));')
      expect(program).not.toMatch(/%let _url=.*forged/i)
      expect(program).toContain('%let _sasjs_apipath=/SASjsApi/stp/execute;')
    }
  )

  it('emits R as a safe literal with R identifier spelling', async () => {
    const program = await generate('r', '/path/"\\%25')
    expect(program).toContain('._URL <- "/path/\\"\\\\%25"')
    expect(program).not.toMatch(/\._url\s*<-.*forged/i)
  })

  it.each(['sas', 'viya', 'js', 'py', 'r'])(
    '%s leaves _URL absent when the path is unknown, even if supplied as a parameter',
    async (runtime) => {
      const program = await generate(runtime)
      if (runtime === 'js' || runtime === 'py') {
        const file = path.join(dir, `absent.${runtime}`)
        writeFileSync(file, program)
        execFileSync(runtime === 'js' ? process.execPath : 'python3', [file])
        const value = JSON.parse(readFileSync(path.join(dir, 'webout'), 'utf8'))
        expect(runtime === 'js' ? value.url : value).toBeNull()
      } else {
        expect(program).not.toMatch(
          runtime === 'r' ? /\._url\s*<-/i : /%let _url=/i
        )
      }
    }
  )
})
