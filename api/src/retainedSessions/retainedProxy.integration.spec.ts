import express from 'express'
import cookieParser from 'cookie-parser'
import { createServer, request, Server } from 'http'
import { AddressInfo } from 'net'
import WebSocket from 'ws'
import router from '../routes/api/code'
import { RetainedSessionSockets } from './RetainedSessionSockets'

jest.mock('../utils/desktopAutoExec', () => ({
  getUserAutoExec: async () => ''
}))
jest.mock('./RetainedSession', () => ({
  RetainedSession: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    run: jest.fn(),
    finish: jest.fn().mockResolvedValue(undefined)
  }))
}))

const publicOrigin = 'https://studio.example'
const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as AddressInfo).port)
    )
  )
const close = (server: Server) =>
  new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )

describe('retained tickets behind a sanitizing reverse proxy', () => {
  let backend: Server
  let proxy: Server
  let sockets: RetainedSessionSockets
  let backendPort: number
  let proxyPort: number
  const saved = { ...process.env }
  const sas = process.sasLoc
  const runtimes = process.runTimes

  beforeEach(async () => {
    process.env.MODE = 'desktop'
    process.env.CORS = 'disable'
    process.env.TRUST_PROXY = 'loopback'
    delete process.env.API_SERVER_URL
    process.sasLoc = '/not-used'
    process.runTimes = ['sas'] as typeof process.runTimes
    const app = express()
    app.use(cookieParser())
    app.use((req, _res, next) => {
      req.user = {
        userId: 'proxy-test',
        username: 'proxy-test',
        isAdmin: true
      } as any
      next()
    })
    app.use('/SASjsApi/code', router)
    backend = createServer(app)
    sockets = new RetainedSessionSockets([backend])
    backendPort = await listen(backend)

    // Simulates an edge that accepts only studio.example and replaces, never
    // appends, client-supplied forwarded headers on both requests and upgrades.
    proxy = createServer((req, res) => {
      if (req.headers.host !== 'studio.example')
        return void res.writeHead(400).end()
      const upstream = request(
        {
          host: '127.0.0.1',
          port: backendPort,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${backendPort}`,
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'studio.example'
          }
        },
        (response) => {
          res.writeHead(response.statusCode!, response.headers)
          response.pipe(res)
        }
      )
      req.pipe(upstream)
    })
    proxy.on('upgrade', (req, socket, head) => {
      if (req.headers.host !== 'studio.example') return void socket.destroy()
      const upstream = request({
        host: '127.0.0.1',
        port: backendPort,
        path: req.url,
        headers: {
          ...req.headers,
          host: `127.0.0.1:${backendPort}`,
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'studio.example'
        }
      })
      upstream.on('upgrade', (response, peer, peerHead) => {
        socket.write(
          `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n` +
            response.rawHeaders.reduce(
              (s, v, i, a) => (i % 2 ? s : `${s}${v}: ${a[i + 1]}\r\n`),
              ''
            ) +
            '\r\n'
        )
        if (head.length) peer.write(head)
        if (peerHead.length) socket.write(peerHead)
        peer.pipe(socket).pipe(peer)
      })
      upstream.on('response', (response) => {
        socket.write(
          `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\nConnection: close\r\n\r\n`
        )
        socket.destroy()
        response.resume()
      })
      upstream.end()
    })
    proxyPort = await listen(proxy)
  })
  afterEach(async () => {
    await sockets.drain()
    await close(proxy)
    await close(backend)
    process.env = { ...saved }
    process.sasLoc = sas
    process.runTimes = runtimes
  })

  const post = (port: number, headers: Record<string, string | string[]>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/SASjsApi/code/retained-session',
          method: 'POST',
          headers
        },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => resolve({ status: res.statusCode!, body }))
        }
      )
      req.on('error', reject)
      req.end()
    })
  const connect = (
    ticket: string,
    origin = publicOrigin,
    headers: Record<string, string> = {},
    port = proxyPort
  ) =>
    new Promise<{ status: number; ws?: WebSocket }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/SASjsApi/code/session?ticket=${ticket}`,
        { origin, headers: { host: 'studio.example', ...headers } }
      )
      ws.once('open', () => resolve({ status: 101, ws }))
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        resolve({ status: res.statusCode! })
      })
      ws.once('error', reject)
    })

  it('accepts a real ticket POST and its matching WebSocket through the proxy', async () => {
    process.env.API_SERVER_URL = 'http://internal.example:5000'
    const upgradeBeforeTicket = await connect('invalid')
    const issued = await post(proxyPort, {
      host: 'studio.example',
      origin: publicOrigin
    })
    // Both decisions must pass the same origin check; the first then fails on ticket.
    expect({
      post: issued.status,
      upgrade: upgradeBeforeTicket.status,
      body: issued.status === 200 ? '' : issued.body
    }).toEqual({ post: 200, upgrade: 401, body: '' })
    const { ticket } = JSON.parse(issued.body)
    expect(ticket).toMatch(/^[a-f0-9]{48}$/)
    const result = await connect(ticket)
    expect(result.status).toBe(101)
    result.ws!.terminate()
  })

  it('ignores client-forged forwarding at the sanitizing proxy on POST and upgrade', async () => {
    const forged = {
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'http'
    }
    const evil = 'http://evil.example'
    expect(
      (
        await post(proxyPort, {
          host: 'studio.example',
          origin: evil,
          ...forged
        })
      ).status
    ).toBe(403)
    expect((await connect('invalid', evil, forged)).status).toBe(403)
    const issued = await post(proxyPort, {
      host: 'studio.example',
      origin: publicOrigin,
      ...forged
    })
    expect(issued.status).toBe(200)
    const { ticket } = JSON.parse(issued.body)
    const result = await connect(ticket, publicOrigin, forged)
    expect(result.status).toBe(101)
    result.ws!.terminate()
    expect(
      (await post(proxyPort, { host: 'evil.example', origin: evil, ...forged }))
        .status
    ).toBe(400)
  })

  it('rejects scheme and port mismatches unless the client origin is explicitly whitelisted', async () => {
    for (const origin of [
      'http://studio.example',
      'https://studio.example:444'
    ]) {
      expect(
        (await post(proxyPort, { host: 'studio.example', origin })).status
      ).toBe(403)
      expect((await connect('invalid', origin)).status).toBe(403)
    }
    process.env.CORS = 'enable'
    process.env.WHITELIST = 'https://client.example'
    const issued = await post(proxyPort, {
      host: 'studio.example',
      origin: 'https://client.example'
    })
    expect(issued.status).toBe(200)
    const { ticket } = JSON.parse(issued.body)
    // Origin binding still applies even when both origins are independently allowed.
    expect((await connect(ticket, publicOrigin)).status).toBe(401)
    const second = await post(proxyPort, {
      host: 'studio.example',
      origin: 'https://client.example'
    })
    const result = await connect(
      JSON.parse(second.body).ticket,
      'https://client.example'
    )
    expect(result.status).toBe(101)
    result.ws!.terminate()
  })

  it('requires explicit configuration for a direct hostname without weakening rebinding checks', async () => {
    delete process.env.TRUST_PROXY
    const host = `service.example:${backendPort}`
    const origin = `http://${host}`
    expect((await post(backendPort, { host, origin })).status).toBe(403)
    expect(
      (await connect('invalid', origin, { host }, backendPort)).status
    ).toBe(403)
    process.env.API_SERVER_URL = origin
    const issued = await post(backendPort, { host, origin })
    expect(issued.status).toBe(200)
    const result = await connect(
      JSON.parse(issued.body).ticket,
      origin,
      { host },
      backendPort
    )
    expect(result.status).toBe(101)
    result.ws!.terminate()
    const evil = {
      host: `evil.example:${backendPort}`,
      origin: `http://evil.example:${backendPort}`
    }
    expect((await post(backendPort, evil)).status).toBe(403)
    expect(
      (await connect('invalid', evil.origin, { host: evil.host }, backendPort))
        .status
    ).toBe(403)
  })

  it('rejects untrusted forwarded headers and direct DNS rebinding for POST and upgrade', async () => {
    process.env.TRUST_PROXY = '10.0.0.0/8'
    const forwarded = {
      host: `127.0.0.1:${backendPort}`,
      origin: publicOrigin,
      'x-forwarded-host': 'studio.example',
      'x-forwarded-proto': 'https'
    }
    expect((await post(backendPort, forwarded)).status).toBe(403)
    expect(
      (await connect('invalid', publicOrigin, forwarded, backendPort)).status
    ).toBe(403)
    const rebinding = { host: 'evil.example', origin: 'http://evil.example' }
    expect((await post(backendPort, rebinding)).status).toBe(403)
    expect(
      (await connect('invalid', rebinding.origin, rebinding, backendPort))
        .status
    ).toBe(403)
  })

  it('rejects incomplete and non-canonical forwarded pairs from the trusted peer', async () => {
    const cases: Record<string, string>[] = [
      { 'x-forwarded-proto': 'https' },
      { 'x-forwarded-host': 'studio.example' },
      {
        'x-forwarded-proto': 'https,http',
        'x-forwarded-host': 'studio.example'
      },
      {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'studio.example,evil.example'
      },
      { 'x-forwarded-proto': 'HTTPS', 'x-forwarded-host': 'studio.example' },
      { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'STUDIO.example' },
      {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'studio.example:443'
      },
      {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'evil@studio.example'
      }
    ]
    for (const forwarded of cases) {
      const headers = {
        host: `127.0.0.1:${backendPort}`,
        origin: publicOrigin,
        ...forwarded
      }
      expect((await post(backendPort, headers)).status).toBe(403)
      expect(
        (await connect('invalid', publicOrigin, headers, backendPort)).status
      ).toBe(403)
    }
  })

  it('rejects duplicate forwarded header fields from the trusted peer', async () => {
    const common = { host: `127.0.0.1:${backendPort}`, origin: publicOrigin }
    for (const headers of [
      {
        ...common,
        'x-forwarded-proto': ['https', 'https'],
        'x-forwarded-host': 'studio.example'
      },
      {
        ...common,
        'x-forwarded-proto': 'https',
        'x-forwarded-host': ['studio.example', 'studio.example']
      }
    ])
      expect((await post(backendPort, headers)).status).toBe(403)
  })
})
