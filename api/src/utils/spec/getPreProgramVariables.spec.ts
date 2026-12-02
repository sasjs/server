import { Request } from 'express'
import { getPreProgramVariables } from '../getPreProgramVariables'

const request = (overrides: Partial<Record<string, unknown>> = {}) =>
  ({
    protocol: 'https',
    get: () => 'sas.example.com',
    headers: {},
    cookies: {},
    ...overrides
  }) as unknown as Request

const ENV = [
  'API_SERVER_URL',
  'HTTP_PORT',
  'HTTPS_PORT',
  'HTTP_BIND_ADDRESS',
  'HTTP_ALLOW_REMOTE',
  'HTTPS_BIND_ADDRESS',
  'CERT_CHAIN',
  'PRIVATE_KEY',
  'PROTOCOL',
  'PORT'
]

describe('getPreProgramVariables', () => {
  const saved: NodeJS.ProcessEnv = {}

  beforeEach(() => {
    ENV.forEach((key) => {
      saved[key] = process.env[key]
      delete process.env[key]
    })
  })

  afterEach(() => {
    ENV.forEach((key) => {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    })
  })

  it('preserves the original escaped path rather than rewritten router paths or query', () => {
    const variables = getPreProgramVariables(
      request({
        originalUrl: '/Proxy/SASJobExecution/a%3Bb/?x=1',
        baseUrl: '/SASjsApi',
        path: '/stp/execute'
      })
    )
    expect(variables.requestPath).toBe('/Proxy/SASJobExecution/a%3Bb/')
    expect(getPreProgramVariables(request()).requestPath).toBeUndefined()
    expect(
      getPreProgramVariables(request({ originalUrl: '' })).requestPath
    ).toBeUndefined()
  })

  it.each([
    [
      'http://proxy.example:8080/Proxy/a%3Bb//%2e%2e/?secret=1',
      '/Proxy/a%3Bb//%2e%2e/'
    ],
    ['http://user:pass@proxy.example//a/../%3F', '//a/../%3F'],
    ['HTTPS://[::1]:443/StoredProgram?secret=1', '/StoredProgram'],
    ['http://proxy.example?secret=1', '/'],
    ['//Proxy/path?secret=1', '//Proxy/path']
  ])(
    'extracts the raw path from request target %s',
    (originalUrl, expected) => {
      expect(getPreProgramVariables(request({ originalUrl })).requestPath).toBe(
        expected
      )
    }
  )

  describe('_sasjs_apiserverurl', () => {
    it('should prefer the plain HTTP listener, whatever the request arrived on', () => {
      process.env.HTTP_PORT = '5000'

      // an https request on the public name: the callback still goes to loopback,
      // so the SAS session never has to trust this server's certificate
      const { localServerUrl } = getPreProgramVariables(request())

      expect(localServerUrl).toEqual('http://127.0.0.1:5000')
    })

    it('should use loopback when the plain listener binds every interface', () => {
      process.env.HTTP_PORT = '5000'
      process.env.HTTP_BIND_ADDRESS = '0.0.0.0'
      process.env.HTTP_ALLOW_REMOTE = 'true'

      expect(getPreProgramVariables(request()).localServerUrl).toEqual(
        'http://127.0.0.1:5000'
      )
    })

    it('should use the interface the plain listener is bound to', () => {
      process.env.HTTP_PORT = '8080'
      process.env.HTTP_BIND_ADDRESS = '192.168.1.5'
      process.env.HTTP_ALLOW_REMOTE = 'true'

      expect(getPreProgramVariables(request()).localServerUrl).toEqual(
        'http://192.168.1.5:8080'
      )
    })

    it('should bracket an IPv6 bind address in the URL', () => {
      process.env.HTTP_PORT = '5000'
      process.env.HTTP_BIND_ADDRESS = '::1'

      // http://::1:5000 is not parseable; the authority needs brackets
      expect(getPreProgramVariables(request()).localServerUrl).toEqual(
        'http://[::1]:5000'
      )
    })

    it('should follow the request when only a TLS listener is enabled', () => {
      process.env.HTTPS_PORT = '443'
      process.env.CERT_CHAIN = './certs/fullchain.pem'
      process.env.PRIVATE_KEY = 'key'

      // a remote program (Viya compute) gets the origin, not loopback
      const { serverUrl, localServerUrl } = getPreProgramVariables(request())

      expect(serverUrl).toEqual('https://sas.example.com')
      expect(localServerUrl).toEqual('https://sas.example.com')
    })

    it('should let API_SERVER_URL override both callbacks', () => {
      process.env.HTTP_PORT = '5000'
      process.env.API_SERVER_URL = 'https://sasjs.internal.example.com'

      const { serverUrl, localServerUrl } = getPreProgramVariables(request())

      expect(serverUrl).toEqual('https://sasjs.internal.example.com')
      expect(localServerUrl).toEqual('https://sasjs.internal.example.com')
    })

    it('should keep the caller identity variables beside the URL', () => {
      process.env.HTTP_PORT = '5000'

      const variables = getPreProgramVariables(
        request({
          user: { username: 'alice', userId: 'u1', displayName: 'Alice' },
          accessToken: 'token',
          cookies: { 'connect.sid': 'sid' }
        })
      )

      expect(variables.username).toEqual('alice')
      expect(variables.displayName).toEqual('Alice')
      expect(variables.httpHeaders).toContain('Authorization: Bearer token')
      expect(variables.httpHeaders).toContain('cookie: connect.sid=sid')
    })
  })
})
