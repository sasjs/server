import { spawn } from 'child_process'
import { randomBytes } from 'crypto'
import { createServer, Server } from 'http'
import { connect, Socket } from 'net'
import { join } from 'path'
import express from 'express'
import { listen } from '../listen'
import WebSocket from 'ws'
import { RetainedSessionSockets } from './RetainedSessionSockets'
import { RetainedSession } from './RetainedSession'
import { validateRetainedTicket } from './tickets'

jest.mock('./tickets', () => ({
  retainedOriginAllowed: jest.fn(() => true),
  consumeRetainedTicket: jest.fn(() => ({ runtime: 'sas' })),
  retainedSessionsAvailable: jest.fn(() => true),
  validateRetainedTicket: jest.fn()
}))
jest.mock('./RetainedSession', () => ({
  RetainedSession: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    finish: jest.fn().mockResolvedValue(undefined)
  }))
}))

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (predicate: () => boolean, ms = 1000) => {
  const deadline = Date.now() + ms
  while (!predicate() && Date.now() < deadline) await pause(10)
  return predicate()
}

describe('initial upgrade authorization lifecycle (loopback)', () => {
  let server: Server
  let manager: RetainedSessionSockets
  let port: number
  let accepted: Socket[]
  let clients: Socket[]
  let release: (value: boolean) => void
  let calls: number

  beforeEach(async () => {
    jest.clearAllMocks()
    calls = 0
    const gate = new Promise<boolean>((resolve) => {
      release = resolve
    })
    ;(validateRetainedTicket as jest.Mock).mockImplementation(() => {
      calls++
      return gate
    })
    accepted = []
    clients = []
    server = createServer()
    server.on('connection', (socket) => accepted.push(socket))
    manager = new RetainedSessionSockets([server])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as any).port
  })

  afterEach(async () => {
    release(false)
    await manager.drain()
    clients.forEach((socket) => socket.destroy())
    accepted.forEach((socket) => socket.destroy())
    await new Promise<void>((resolve) => server.close(() => resolve()))
    expect(server.listening).toBe(false)
    expect(clients.every((socket) => socket.destroyed)).toBe(true)
    expect(accepted.every((socket) => socket.destroyed)).toBe(true)
  })

  const request = () => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `GET /SASjsApi/code/session?ticket=test HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`
      )
    })
    clients.push(socket)
    let response = ''
    let ended = false
    let closed = false
    socket.on('data', (data) => {
      response += data.toString()
    })
    socket.on('end', () => {
      ended = true
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      closed = true
    })
    return {
      socket,
      response: () => response,
      ended: () => ended,
      closed: () => closed
    }
  }

  it('survives a real TCP reset without spawning after validation', async () => {
    const child = spawn(
      process.execPath,
      [join(__dirname, 'upgrade-reset.fixture.cjs')],
      {
        cwd: join(__dirname, '../..'),
        env: process.env
      }
    )
    let output = ''
    child.stdout.on('data', (data) => {
      output += data
    })
    child.stderr.on('data', (data) => {
      output += data
    })
    const exit = await new Promise<number | null>((resolve) =>
      child.on('close', resolve)
    )
    expect({ exit, output }).toEqual({
      exit: 0,
      output: 'reset survived; no session started\n'
    })
  }, 10000)

  it('closes all concurrent pending upgrades during drain and ignores late authorization', async () => {
    const pending = Array.from({ length: 8 }, () => request())
    expect(await until(() => calls === pending.length)).toBe(true)
    expect(accepted).toHaveLength(pending.length)
    for (const socket of accepted) {
      expect(socket.localAddress).toBe('127.0.0.1')
      expect(socket.remoteAddress).toBe('127.0.0.1')
    }
    await manager.drain()
    release(true)
    const closed = await until(() => pending.every((item) => item.closed()))
    await pause(50)
    expect(RetainedSession).not.toHaveBeenCalled()
    expect(closed).toBe(true)
    for (const socket of accepted) expect(socket.listenerCount('error')).toBe(0)
  })

  it('bounds initial authorization and rejects a later success', async () => {
    const pending = request()
    expect(await until(() => calls === 1)).toBe(true)
    const closed = await until(() => pending.closed(), 16500)
    release(true)
    await pause(50)
    expect(closed).toBe(true)
    expect(RetainedSession).not.toHaveBeenCalled()
    expect(accepted[0].listenerCount('error')).toBe(0)
  }, 20000)

  it('hands a validated socket to ws without leaving the temporary listeners', async () => {
    const baseline = (socket: Socket) => ({
      end: socket.listenerCount('end'),
      error: socket.listenerCount('error'),
      close: socket.listenerCount('close')
    })
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/SASjsApi/code/session?ticket=test`
    )
    ws.on('error', () => {})
    expect(await until(() => calls === 1)).toBe(true)
    const pendingErrorListeners = accepted[0].listeners('error')
    const pendingEndListeners = accepted[0].listeners('end')
    const pendingCloseListeners = accepted[0].listeners('close')
    release(true)
    expect(await until(() => ws.readyState === WebSocket.OPEN)).toBe(true)
    for (const listener of pendingErrorListeners)
      expect(accepted[0].listeners('error')).not.toContain(listener)
    // The TCP socket has its own end listener before the temporary one.
    expect(accepted[0].listeners('end')).not.toContain(
      pendingEndListeners[pendingEndListeners.length - 1]
    )
    expect(accepted[0].listeners('close')).not.toContain(
      pendingCloseListeners[pendingCloseListeners.length - 1]
    )
    const counts = baseline(accepted[0])
    expect(counts.error).toBe(1)
    expect(counts.end).toBe(2)
    expect(counts.close).toBe(1)
    const closed = new Promise<void>((resolve) =>
      ws.once('close', () => resolve())
    )
    ws.terminate()
    await closed
    expect(await until(() => accepted[0].destroyed)).toBe(true)
  })

  it('running listener close shuts down pending upgrades promptly', async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const availablePort = (probe.address() as any).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const running = await listen(express(), {
      httpPort: availablePort,
      httpsPort: 0,
      httpBindAddress: '127.0.0.1'
    })
    const pending = connect(availablePort, '127.0.0.1', () => {
      pending.write(
        `GET /SASjsApi/code/session?ticket=test HTTP/1.1\r\nHost: 127.0.0.1:${availablePort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`
      )
    })
    pending.on('error', () => {})
    let closed = false
    pending.on('close', () => {
      closed = true
    })
    try {
      expect(await until(() => calls === 1)).toBe(true)
      let finished = false
      const shutdown = running.close().then(() => {
        finished = true
      })
      expect(await until(() => finished && closed, 1500)).toBe(true)
      release(true)
      await shutdown
      await pause(50)
      expect(RetainedSession).not.toHaveBeenCalled()
    } finally {
      pending.destroy()
      release(false)
      await running.close()
    }
  })

  it('fails closed on a rejected authorization and cleans the socket', async () => {
    ;(validateRetainedTicket as jest.Mock).mockImplementationOnce(() => {
      calls++
      return Promise.reject(new Error('store unavailable'))
    })
    const pending = request()
    expect(await until(() => pending.closed())).toBe(true)
    expect(pending.ended()).toBe(true)
    expect(pending.response()).toContain('401 Unauthorized')
    expect(RetainedSession).not.toHaveBeenCalled()
    expect(accepted[0].listenerCount('error')).toBe(0)
  })

  it('cleans up a normal disconnect during authorization and ignores late success', async () => {
    const pending = request()
    expect(await until(() => calls === 1)).toBe(true)
    pending.socket.end()
    expect(await until(() => accepted[0].destroyed)).toBe(true)
    release(true)
    await pause(50)
    expect(RetainedSession).not.toHaveBeenCalled()
    expect(accepted[0].listenerCount('error')).toBe(0)
  })
})
