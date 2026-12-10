import type WebSocket from 'ws'
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import type { RetainedTicket } from './tickets'
import { RetainedJavaScriptSession } from './RetainedJavaScriptSession'

type Frame = { type: string; text?: string; reason?: string; exitCode?: number }
// The transport is a fake; the Node REPL and its pipes are real.
class Socket {
  OPEN = 1
  readyState = 1
  bufferedAmount = 0
  frames: Frame[] = []
  send(text: string) {
    this.frames.push(JSON.parse(text))
  }
  close() {
    this.readyState = 3
  }
  get log() {
    return this.frames
      .filter((f) => f.type === 'log')
      .map((f) => f.text)
      .join('')
  }
}
const waitFor = async (predicate: () => boolean) => {
  const end = Date.now() + 5000
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for output')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const ticket = {} as RetainedTicket

const describeUnix = process.platform === 'win32' ? describe.skip : describe
const itLinux = process.platform === 'linux' ? it : it.skip

describeUnix('real retained JavaScript REPL, fake WebSocket', () => {
  const saved = process.nodeLoc
  const sessions: RetainedJavaScriptSession[] = []
  beforeEach(() => {
    process.nodeLoc = process.execPath
  })
  afterEach(async () => {
    await Promise.all(
      sessions
        .splice(0)
        .map((session) => session.finish('shutdown').catch(() => {}))
    )
    process.nodeLoc = saved
  })
  it('queues early input, handles multiline code, exceptions, stderr and asynchronous output', async () => {
    const session = new RetainedJavaScriptSession()
    sessions.push(session)
    const ws = new Socket()
    const started = session.start(ticket, ws as unknown as WebSocket)
    session.run('function add(a, b) {\n  return a + b\n}')
    session.run('console.log("multiline=" + add(2, 3))')
    session.run('throw new Error("intentional-error")')
    session.run(
      'console.error("stderr-test"); setTimeout(() => console.log("delayed-test"), 50)'
    )
    await started
    await waitFor(() =>
      ['multiline=5', 'intentional-error', 'stderr-test', 'delayed-test'].every(
        (s) => ws.log.includes(s)
      )
    )
    expect(ws.frames.every((f) => f.type === 'log')).toBe(true)
  })
  it('isolates separate processes and reports explicit exit once', async () => {
    const a = new RetainedJavaScriptSession()
    const b = new RetainedJavaScriptSession()
    sessions.push(a, b)
    const aw = new Socket()
    const bw = new Socket()
    let ended = 0
    await Promise.all([
      a.start(ticket, aw as unknown as WebSocket, () => {
        ended++
      }),
      b.start(ticket, bw as unknown as WebSocket)
    ])
    a.run('globalThis.onlyInA = 99; console.log("pid=" + process.pid)')
    b.run('console.log("other=" + typeof onlyInA + " pid=" + process.pid)')
    await waitFor(
      () => /pid=\d+/.test(aw.log) && /other=undefined pid=\d+/.test(bw.log)
    )
    expect(/pid=(\d+)/.exec(aw.log)![1]).not.toBe(/pid=(\d+)/.exec(bw.log)![1])
    a.run('process.exit(7)')
    await waitFor(() => aw.frames.some((f) => f.type === 'ended'))
    expect(aw.frames.filter((f) => f.type === 'ended')).toEqual([
      { type: 'ended', reason: 'exited', exitCode: 7 }
    ])
    expect(ended).toBe(1)
    expect(b.reason).toBeUndefined()
  })
  it('ends on inactivity and resets the timer on output', async () => {
    const session = new RetainedJavaScriptSession({ idleMs: 180 })
    sessions.push(session)
    const ws = new Socket()
    await session.start(ticket, ws as unknown as WebSocket)
    session.run('setTimeout(() => console.log("late-output"), 100)')
    await waitFor(() => ws.log.includes('late-output'))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(session.reason).toBeUndefined()
    await waitFor(() => session.reason === 'idle')
    await session.finish('idle')
    expect(ws.frames).toContainEqual({ type: 'ended', reason: 'idle' })
  })
  it('terminates overloaded input or a slow output peer', async () => {
    const a = new RetainedJavaScriptSession()
    const b = new RetainedJavaScriptSession()
    sessions.push(a, b)
    const aw = new Socket()
    const bw = new Socket()
    await Promise.all([
      a.start(ticket, aw as unknown as WebSocket),
      b.start(ticket, bw as unknown as WebSocket)
    ])
    a.run('x'.repeat(1024 * 1024))
    bw.bufferedAmount = 1024 * 1024
    b.run('console.log("overloaded")')
    await waitFor(() => a.reason === 'closed' && b.reason === 'closed')
    await Promise.all([a.finish('closed'), b.finish('closed')])
  })
  it('can close before startup without spawning', async () => {
    const session = new RetainedJavaScriptSession()
    sessions.push(session)
    const ws = new Socket()
    const started = session.start(ticket, ws as unknown as WebSocket)
    const stopped = session.finish('closed')
    await Promise.all([started, stopped])
    expect(ws.frames).toEqual([{ type: 'ended', reason: 'closed' }])
  })
  itLinux(
    'kills a SIGTERM-resistant descendant even after the REPL exits',
    async () => {
      const session = new RetainedJavaScriptSession({ killDelayMs: 100 })
      sessions.push(session)
      const ws = new Socket()
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-retained-'))
      const marker = path.join(dir, 'descendant.pid')
      let pid = 0
      try {
        await session.start(ticket, ws as unknown as WebSocket)
        const childCode = `process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000)`
        session.run(
          `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'inherit'}); console.log('child-started')`
        )
        const deadline = Date.now() + 5000
        while (!pid) {
          pid = Number(await fs.readFile(marker, 'utf8').catch(() => '0'))
          if (Date.now() > deadline) throw new Error('descendant did not start')
          if (!pid) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        session.run('process.exit(0)')
        await waitFor(() => ws.frames.some((f) => f.type === 'ended'))
        const end = Date.now() + 2000
        let status = ''
        do {
          status = await fs
            .readFile(`/proc/${pid}/stat`, 'utf8')
            .catch(() => '')
          if (!status || /^\d+ \(.*\) Z /.test(status)) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        } while (Date.now() < end)
        expect(!status || /^\d+ \(.*\) Z /.test(status)).toBe(true)
      } finally {
        if (pid) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            /* gone */
          }
        }
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  )
  itLinux(
    'kills a detached-from-pipes descendant when the REPL exits',
    async () => {
      const session = new RetainedJavaScriptSession({ killDelayMs: 100 })
      sessions.push(session)
      const ws = new Socket()
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-retained-'))
      const marker = path.join(dir, 'descendant.pid')
      let pid = 0
      try {
        await session.start(ticket, ws as unknown as WebSocket)
        const childCode = `process.on('SIGTERM',()=>{});require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000)`
        session.run(
          `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore'}); console.log('child-started')`
        )
        const deadline = Date.now() + 5000
        while (!pid) {
          pid = Number(await fs.readFile(marker, 'utf8').catch(() => '0'))
          if (Date.now() > deadline) throw new Error('descendant did not start')
          if (!pid) await new Promise((resolve) => setTimeout(resolve, 10))
        }
        session.run('process.exit(0)')
        await waitFor(() => ws.frames.some((f) => f.type === 'ended'))
        const end = Date.now() + 2000
        let status = ''
        do {
          status = await fs
            .readFile(`/proc/${pid}/stat`, 'utf8')
            .catch(() => '')
          if (!status || /^\d+ \(.*\) Z /.test(status)) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        } while (Date.now() < end)
        expect(!status || /^\d+ \(.*\) Z /.test(status)).toBe(true)
      } finally {
        if (pid) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            /* gone */
          }
        }
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  )
  it('reports a missing Node executable without exposing its path', async () => {
    process.nodeLoc = '/definitely/not/a/real/node-binary'
    const session = new RetainedJavaScriptSession()
    sessions.push(session)
    const ws = new Socket()
    await session.start(ticket, ws as unknown as WebSocket)
    await waitFor(() => ws.frames.some((f) => f.type === 'ended'))
    expect(ws.frames).toContainEqual({
      type: 'ended',
      reason: 'exited',
      exitCode: 1
    })
    expect(ws.log).not.toContain(process.nodeLoc)
  })
  it('bounds teardown when a detached child holds the REPL pipes', async () => {
    const session = new RetainedJavaScriptSession({
      killDelayMs: 50,
      closeTimeoutMs: 250
    })
    sessions.push(session)
    const ws = new Socket()
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-retained-escape-'))
    const marker = path.join(dir, 'pid')
    let pid = 0
    try {
      await session.start(ticket, ws as unknown as WebSocket)
      const childCode = `require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000)`
      session.run(
        `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{detached:true,stdio:'inherit'}).unref()`
      )
      const deadline = Date.now() + 5000
      while (!pid) {
        pid = Number(await fs.readFile(marker, 'utf8').catch(() => '0'))
        if (Date.now() > deadline)
          throw new Error('escaped child did not start')
        if (!pid) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await expect(session.finish('closed')).rejects.toThrow('close timed out')
    } finally {
      if (pid) {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          /* gone */
        }
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
  it('retains variables between separate stdin submissions without injecting markers', async () => {
    const session = new RetainedJavaScriptSession()
    sessions.push(session)
    const ws = new Socket()
    await session.start(ticket, ws as unknown as WebSocket)
    session.run('let retainedNumber = 41')
    await waitFor(() => ws.log.includes('undefined'))
    session.run('console.log("answer=" + (retainedNumber + 1))')
    await waitFor(() => ws.log.includes('answer=42'))
    expect(ws.frames.every((f) => f.type === 'log')).toBe(true)
    expect(ws.frames.some((f) => f.type === 'ended')).toBe(false)
  })
})
