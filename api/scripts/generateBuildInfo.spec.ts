import fs from 'fs'

jest.mock('./downloadMacros', () => ({
  resolvedReleaseFile: '/fixture/resolved.json'
}))

describe('generated build info macro source', () => {
  const originalRead = fs.readFileSync
  let output: string
  let record: string | undefined
  let current: string

  const generate = () => {
    output = ''
    jest.isolateModules(() => require('./generateBuildInfo'))
    return output
  }

  beforeEach(() => {
    record = undefined
    current = ''
    process.env.SASJS_SERVER_VERSION = 'v-test'
    process.env.SASJS_SERVER_GIT_HASH = 'abcdef0'
    process.env.SASJS_SERVER_BUILD_DATE = '2026-01-01T00:00:00Z'
    jest.spyOn(fs, 'readFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...args: any[]
    ) => {
      const name = String(file)
      if (name === '/fixture/resolved.json') {
        if (record === undefined) throw new Error('missing record')
        return record
      }
      if (name.endsWith('buildInfo.generated.ts')) return current
      if (name.endsWith('@sasjs/core/package.json')) return '{"version":"test"}'
      return (originalRead as any)(file, ...args)
    }) as typeof fs.readFileSync)
    jest.spyOn(fs, 'writeFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView
    ) => {
      if (String(file).endsWith('buildInfo.generated.ts')) output = String(data)
    }) as typeof fs.writeFileSync)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    delete process.env.SASJS_SERVER_VERSION
    delete process.env.SASJS_SERVER_GIT_HASH
    delete process.env.SASJS_SERVER_BUILD_DATE
  })

  it.each(['latest', 'pinned', 'pinned-fallback'])(
    'preserves a recorded %s source',
    (source) => {
      record = JSON.stringify({ tag: '20261111', sha256: 'abc', source })
      expect(generate()).toContain(`source: "${source}"`)
    }
  )

  it('uses unknown when a record has no provenance', () => {
    record = JSON.stringify({ tag: '20261111', sha256: 'abc' })
    expect(generate()).toContain('source: "unknown"')
  })

  it('uses unknown when no record exists', () => {
    expect(generate()).toContain('source: "unknown"')
  })

  it('rewrites an otherwise unchanged build when the source changed', () => {
    record = JSON.stringify({
      tag: '20261111',
      sha256: 'abc',
      source: 'latest'
    })
    current =
      'version: "v-test", gitHash: "abcdef0", coreVersion: "test", release: "20261111", sha256: "abc", source: "pinned"'
    expect(generate()).toContain('source: "latest"')
  })
})
