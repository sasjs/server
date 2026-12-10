import { RetainedFrame, RetainedOutputSink } from './RetainedSession'
import { RetainedSessionStore } from './RetainedSessionStore'
import type { PreProgramVars, RequestUser } from '../types'

const preProgramVariables: PreProgramVars = {
  username: 'alice',
  userId: 'user-a',
  displayName: 'Alice',
  serverUrl: 'http://localhost',
  localServerUrl: 'http://127.0.0.1:5000',
  httpHeaders: []
}

const userA: RequestUser = {
  clientId: 'client-a',
  userId: 'user-a',
  username: 'alice',
  displayName: 'Alice',
  isAdmin: false,
  isActive: true,
  needsToUpdatePassword: false
}

const userB: RequestUser = {
  clientId: 'client-b',
  userId: 'user-b',
  username: 'bob',
  displayName: 'Bob',
  isAdmin: false,
  isActive: true,
  needsToUpdatePassword: false
}

const createFakeProcess = (options?: { failFinish?: boolean }) => {
  let sink: RetainedOutputSink | undefined
  let onEnd: (() => void) | undefined
  let endReason: 'exited' | 'idle' | 'closed' | 'shutdown' | undefined
  const runs: string[] = []
  let finishCalls = 0

  const proc = {
    start: jest.fn(
      async (_ticket, target: RetainedOutputSink, cb?: () => void) => {
        sink = target
        onEnd = cb
      }
    ),
    run: jest.fn((code: string) => {
      runs.push(code)
    }),
    finish: jest.fn(
      async (
        reason: 'exited' | 'idle' | 'closed' | 'shutdown',
        exitCode?: number
      ) => {
        finishCalls++
        endReason = reason
        if (options?.failFinish) throw new Error('teardown failed')
        sink?.send({
          type: 'ended',
          reason,
          ...(exitCode !== undefined ? { exitCode } : {})
        })
        sink?.close()
        onEnd?.()
      }
    ),
    get reason() {
      return endReason
    },
    emit(frame: RetainedFrame) {
      sink?.send(frame)
    },
    runs,
    finishCalls: () => finishCalls
  }
  return proc
}

describe('RetainedSessionStore', () => {
  it('buffers log, print, and out incrementally by offset and notifies subscribers', async () => {
    const fake = createFakeProcess()
    const store = new RetainedSessionStore({ createProcess: () => fake })

    const created = store.create({
      runtime: 'sas',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )

    const frames: RetainedFrame[] = []
    const unsub = store.subscribe(created.sessionId, userA, (f) =>
      frames.push(f)
    )
    expect(unsub).toBeDefined()

    const submitted = store.submit(created.sessionId, userA, '%put one;')
    expect(submitted).toEqual({
      ok: true,
      sessionId: created.sessionId,
      state: 'live'
    })
    expect(fake.runs).toEqual(['%put one;'])

    fake.emit({ type: 'log', text: 'LOG1\n' })
    fake.emit({ type: 'print', text: 'PRINT1\n' })
    fake.emit({ type: 'out', text: 'OUT1\n' })

    const first = store.readOutput(created.sessionId, userA)
    expect(first).toEqual({
      ok: true,
      sessionId: created.sessionId,
      runtime: 'sas',
      state: 'live',
      log: 'LOG1\n',
      print: 'PRINT1\n',
      out: 'OUT1\n',
      nextOffsets: { log: 5, print: 7, out: 5 },
      truncated: { log: false, print: false, out: false },
      endReason: null,
      exitCode: null
    })

    fake.emit({ type: 'log', text: 'LOG2\n' })
    const second = store.readOutput(
      created.sessionId,
      userA,
      first.ok ? first.nextOffsets : {}
    )
    expect(second).toMatchObject({
      ok: true,
      log: 'LOG2\n',
      print: '',
      out: '',
      nextOffsets: { log: 10, print: 7, out: 5 },
      truncated: { log: false, print: false, out: false }
    })
    expect(frames).toHaveLength(4)

    unsub?.()
    await store.terminate(created.sessionId, userA)
    expect(store.readOutput(created.sessionId, userA)).toEqual({
      ok: false,
      status: 404,
      message: 'Retained session not found.'
    })
  })

  it('bounds buffer growth and marks stale offsets as truncated', async () => {
    const fake = createFakeProcess()
    const store = new RetainedSessionStore({
      maxStreamChars: 10,
      createProcess: () => fake
    })
    const created = store.create({
      runtime: 'js',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    if (!created.ok) throw new Error('expected ok')

    fake.emit({ type: 'log', text: '0123456789abcdef' })
    const read = store.readOutput(created.sessionId, userA, { log: 0 })
    expect(read).toMatchObject({
      ok: true,
      log: '6789abcdef',
      nextOffsets: { log: 16 },
      truncated: { log: true, print: false, out: false }
    })

    const tail = store.readOutput(created.sessionId, userA, { log: 16 })
    expect(tail).toMatchObject({
      ok: true,
      log: '',
      nextOffsets: { log: 16 },
      truncated: { log: false, print: false, out: false }
    })

    await store.drain()
  })

  it('isolates sessions by owner and returns 404 for foreign or invalid IDs', async () => {
    const fake = createFakeProcess()
    const store = new RetainedSessionStore({ createProcess: () => fake })
    const created = store.create({
      runtime: 'sas',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    if (!created.ok) throw new Error('expected ok')

    expect(store.submit(created.sessionId, userB, '%put no;')).toMatchObject({
      ok: false,
      status: 404
    })
    expect(store.readOutput(created.sessionId, userB)).toMatchObject({
      ok: false,
      status: 404
    })
    expect(store.subscribe(created.sessionId, userB, () => {})).toBeUndefined()
    expect(await store.terminate(created.sessionId, userB)).toMatchObject({
      ok: false,
      status: 404
    })
    expect(store.readOutput('not-a-uuid', userA)).toMatchObject({
      ok: false,
      status: 404
    })

    await store.drain()
  })

  it('retains ended output briefly, rejects new runs with 409, and enforces caps', async () => {
    const fakes = [createFakeProcess(), createFakeProcess()]
    let idx = 0
    const store = new RetainedSessionStore({
      maxSessions: 1,
      endedRetentionMs: 50,
      createProcess: () => fakes[idx++]
    })

    const first = store.create({
      runtime: 'sas',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    if (!first.ok) throw new Error('expected first')

    // Live cap reached
    expect(
      store.create({
        runtime: 'sas',
        user: userA,
        preProgramVariables,
        userAutoExec: ''
      })
    ).toMatchObject({ ok: false, status: 503 })

    // Oversized run rejected
    expect(
      store.submit(first.sessionId, userA, 'x'.repeat(1024 * 1024 + 1))
    ).toMatchObject({ ok: false, status: 413 })

    // Natural exit keeps final output readable until retention expires
    fakes[0].emit({ type: 'log', text: 'FINAL' })
    fakes[0].emit({ type: 'ended', reason: 'exited', exitCode: 0 })

    expect(store.submit(first.sessionId, userA, '%put late;')).toMatchObject({
      ok: false,
      status: 409
    })
    expect(store.readOutput(first.sessionId, userA)).toMatchObject({
      ok: true,
      state: 'ended',
      log: 'FINAL',
      endReason: 'exited',
      exitCode: 0
    })

    // Slot is free now that the first session ended
    const second = store.create({
      runtime: 'js',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    expect(second.ok).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(store.readOutput(first.sessionId, userA)).toMatchObject({
      ok: false,
      status: 404
    })

    await store.drain()
  })

  it('drains all active sessions with shutdown and surfaces teardown failures', async () => {
    const failing = createFakeProcess({ failFinish: true })
    const store = new RetainedSessionStore({ createProcess: () => failing })
    const created = store.create({
      runtime: 'sas',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    expect(created.ok).toBe(true)

    await expect(store.drain()).rejects.toThrow(
      'Retained session teardown failed'
    )
    expect(failing.finish).toHaveBeenCalledWith('shutdown')
    expect(
      store.create({
        runtime: 'sas',
        user: userA,
        preProgramVariables,
        userAutoExec: ''
      })
    ).toMatchObject({ ok: false, status: 503 })
  })

  it('lists sessions per owner, caps ended records, and replays buffered output on subscribe', async () => {
    const fakes: ReturnType<typeof createFakeProcess>[] = []
    const store = new RetainedSessionStore({
      maxSessions: 2,
      endedRetentionMs: 60_000,
      createProcess: () => {
        const fake = createFakeProcess()
        fakes.push(fake)
        return fake
      }
    })

    const a1 = store.create({
      runtime: 'js',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    const b1 = store.create({
      runtime: 'sas',
      user: userB,
      preProgramVariables,
      userAutoExec: ''
    })
    if (!a1.ok || !b1.ok) throw new Error('expected ok')

    expect(store.list(userA)).toEqual([
      { sessionId: a1.sessionId, runtime: 'js', state: 'live' }
    ])
    expect(store.list(userB)).toEqual([
      { sessionId: b1.sessionId, runtime: 'sas', state: 'live' }
    ])

    // Emit before subscribing, then attach with replay: true
    fakes[0].emit({ type: 'log', text: 'EARLY\n' })
    const frames: RetainedFrame[] = []
    const unsub = store.subscribe(a1.sessionId, userA, (f) => frames.push(f), {
      replay: true
    })
    expect(unsub).toBeDefined()
    fakes[0].emit({ type: 'log', text: 'LIVE\n' })
    expect(frames).toEqual([
      { type: 'log', text: 'EARLY\n' },
      { type: 'log', text: 'LIVE\n' }
    ])

    // Ending a1, b1, and a2 exceeds maxSessions=2 ended records -> evicts a1
    fakes[0].emit({ type: 'ended', reason: 'exited', exitCode: 0 })
    fakes[1].emit({ type: 'ended', reason: 'exited', exitCode: 0 })

    const a2 = store.create({
      runtime: 'js',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    if (!a2.ok) throw new Error('expected ok')
    fakes[2].emit({ type: 'ended', reason: 'exited', exitCode: 0 })

    // Oldest ended record (a1) was evicted; a2 remains readable
    expect(store.readOutput(a1.sessionId, userA)).toMatchObject({
      ok: false,
      status: 404
    })
    expect(store.readOutput(a2.sessionId, userA)).toMatchObject({
      ok: true,
      state: 'ended'
    })

    // Terminate notifies live subscribers even if process.finish does not emit
    const a3 = store.create({
      runtime: 'js',
      user: userA,
      preProgramVariables,
      userAutoExec: ''
    })
    if (!a3.ok) throw new Error('expected ok')
    const subFrames: RetainedFrame[] = []
    store.subscribe(a3.sessionId, userA, (f) => subFrames.push(f))
    await store.terminate(a3.sessionId, userA, 'closed')
    expect(subFrames).toEqual([{ type: 'ended', reason: 'closed' }])

    await store.drain()
  })
})
