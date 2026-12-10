import { randomUUID } from 'crypto'
import type { PreProgramVars, RequestUser } from '../types'
import {
  EndReason,
  RetainedFrame,
  RetainedOutputSink,
  RetainedSession
} from './RetainedSession'
import { RetainedJavaScriptSession } from './RetainedJavaScriptSession'
import type { RetainedTicket } from './tickets'

export const MAX_RETAINED_SESSIONS = 64
export const MAX_STREAM_CHARS = 2 * 1024 * 1024
export const MAX_RUN_CODE_BYTES = 1024 * 1024
export const ENDED_RETENTION_MS = 5 * 60 * 1000

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type RetainedRuntime = 'sas' | 'js'
export type RetainedSessionState = 'live' | 'ended'

export interface RetainedSessionOffsets {
  log: number
  print: number
  out: number
}

export interface RetainedSessionTruncated {
  log: boolean
  print: boolean
  out: boolean
}

export interface RetainedSessionCreated {
  sessionId: string
  runtime: RetainedRuntime
  state: RetainedSessionState
}

export interface RetainedSessionRunAccepted {
  sessionId: string
  state: RetainedSessionState
}

export interface RetainedSessionOutput {
  sessionId: string
  runtime: RetainedRuntime
  state: RetainedSessionState
  log: string
  print: string
  out: string
  nextOffsets: RetainedSessionOffsets
  truncated: RetainedSessionTruncated
  endReason: EndReason | null
  exitCode: number | null
}

export interface RetainedSessionDeleted {
  sessionId: string
  state: 'ended'
  endReason: EndReason
}

export type StoreResult<T> =
  ({ ok: true } & T) | { ok: false; status: number; message: string }

interface RetainedProcess {
  start(
    ticket: RetainedTicket,
    target: RetainedOutputSink,
    onEnd?: () => void
  ): Promise<void>
  run(code: string): void
  finish(reason: EndReason, exitCode?: number): Promise<void>
  readonly reason: EndReason | undefined
}

class StreamBuffer {
  private baseOffset = 0
  private text = ''

  constructor(private readonly maxChars: number) {}

  append(chunk: string) {
    if (!chunk) return
    this.text += chunk
    if (this.text.length > this.maxChars) {
      const drop = this.text.length - this.maxChars
      this.text = this.text.slice(drop)
      this.baseOffset += drop
    }
  }

  read(offset: number): {
    text: string
    nextOffset: number
    truncated: boolean
  } {
    const end = this.baseOffset + this.text.length
    const truncated = offset < this.baseOffset
    const effective = Math.max(offset, this.baseOffset)
    return {
      text:
        effective >= end ? '' : this.text.slice(effective - this.baseOffset),
      nextOffset: end,
      truncated
    }
  }
}

interface SessionRecord {
  id: string
  runtime: RetainedRuntime
  ownerId: string
  state: RetainedSessionState
  endReason: EndReason | undefined
  exitCode: number | undefined
  session: RetainedProcess
  log: StreamBuffer
  print: StreamBuffer
  out: StreamBuffer
  subscribers: Set<(frame: RetainedFrame) => void>
  ending: Promise<void> | undefined
  retentionTimer: NodeJS.Timeout | undefined
}

export interface RetainedSessionStoreOptions {
  maxSessions?: number
  maxStreamChars?: number
  endedRetentionMs?: number
  createProcess?: (runtime: RetainedRuntime) => RetainedProcess
}

/**
 * UUID-keyed registry wrapping RetainedSession and RetainedJavaScriptSession.
 *
 * Collects log, listing, and webout output in bounded append-only buffers so
 * REST callers, CLI tools, or emulation layers can submit code and pull updates
 * on demand, while also allowing live subscribers to receive frames as they
 * arrive.
 */
export class RetainedSessionStore {
  private records = new Map<string, SessionRecord>()
  private pending = new Set<Promise<void>>()
  private stopping = false
  private draining: Promise<void> | undefined
  private teardownFailed = false

  private readonly maxSessions: number
  private readonly maxStreamChars: number
  private readonly endedRetentionMs: number
  private readonly createProcess: (runtime: RetainedRuntime) => RetainedProcess

  constructor(options: RetainedSessionStoreOptions = {}) {
    this.maxSessions = options.maxSessions ?? MAX_RETAINED_SESSIONS
    this.maxStreamChars = options.maxStreamChars ?? MAX_STREAM_CHARS
    this.endedRetentionMs = options.endedRetentionMs ?? ENDED_RETENTION_MS
    this.createProcess =
      options.createProcess ??
      ((runtime) =>
        runtime === 'js'
          ? new RetainedJavaScriptSession()
          : new RetainedSession())
  }

  private liveCount(): number {
    let count = 0
    this.records.forEach((record) => {
      if (record.state === 'live') count++
    })
    return count
  }

  private lookup(
    sessionId: string,
    user: RequestUser
  ): SessionRecord | undefined {
    if (!UUID_RE.test(sessionId)) return undefined
    const record = this.records.get(sessionId)
    if (!record || record.ownerId !== user.userId) return undefined
    return record
  }

  private scheduleRetention(record: SessionRecord) {
    if (record.retentionTimer || this.stopping) return
    record.retentionTimer = setTimeout(() => {
      record.retentionTimer = undefined
      this.records.delete(record.id)
    }, this.endedRetentionMs)
    record.retentionTimer.unref?.()
  }

  private markEnded(
    record: SessionRecord,
    reason?: EndReason,
    exitCode?: number
  ) {
    record.state = 'ended'
    if (reason !== undefined && record.endReason === undefined)
      record.endReason = reason
    if (exitCode !== undefined && record.exitCode === undefined)
      record.exitCode = exitCode
    record.subscribers.clear()
    this.scheduleRetention(record)
  }

  private finishRecord(
    record: SessionRecord,
    reason: EndReason
  ): Promise<void> {
    if (record.ending) return record.ending
    const ending = Promise.resolve()
      .then(() => record.session.finish(reason))
      .catch(() => {
        this.teardownFailed = true
      })
      .finally(() => {
        this.markEnded(record, record.session.reason ?? reason)
        this.pending.delete(ending)
      })
    record.ending = ending
    this.pending.add(ending)
    return ending
  }

  create(input: {
    runtime: RetainedRuntime
    user: RequestUser
    preProgramVariables: PreProgramVars
    userAutoExec: string
  }): StoreResult<RetainedSessionCreated> {
    if (this.stopping) {
      return {
        ok: false,
        status: 503,
        message: 'Server is shutting down.'
      }
    }
    if (this.liveCount() >= this.maxSessions) {
      return {
        ok: false,
        status: 503,
        message: 'Too many active retained sessions.'
      }
    }

    const id = randomUUID()
    const session = this.createProcess(input.runtime)
    const record: SessionRecord = {
      id,
      runtime: input.runtime,
      ownerId: input.user.userId,
      state: 'live',
      endReason: undefined,
      exitCode: undefined,
      session,
      log: new StreamBuffer(this.maxStreamChars),
      print: new StreamBuffer(this.maxStreamChars),
      out: new StreamBuffer(this.maxStreamChars),
      subscribers: new Set(),
      ending: undefined,
      retentionTimer: undefined
    }

    const sink: RetainedOutputSink = {
      send: (frame) => {
        if (frame.type === 'log' && frame.text) record.log.append(frame.text)
        else if (frame.type === 'print' && frame.text)
          record.print.append(frame.text)
        else if (frame.type === 'out' && frame.text)
          record.out.append(frame.text)
        else if (frame.type === 'ended')
          this.markEnded(record, frame.reason, frame.exitCode)

        record.subscribers.forEach((listener) => {
          try {
            listener(frame)
          } catch {
            /* isolate subscriber errors */
          }
        })
        return true
      },
      close: () => {
        this.markEnded(record, record.session.reason ?? 'closed')
      }
    }

    const ticket: RetainedTicket = {
      user: input.user,
      origin: '',
      runtime: input.runtime,
      preProgramVariables: input.preProgramVariables,
      userAutoExec: input.userAutoExec,
      expiresAt: Number.POSITIVE_INFINITY
    }

    this.records.set(id, record)
    void session
      .start(ticket, sink, () => {
        void this.finishRecord(record, record.session.reason ?? 'closed')
      })
      .catch(() => {
        void this.finishRecord(record, 'exited')
      })

    return { ok: true, sessionId: id, runtime: input.runtime, state: 'live' }
  }

  submit(
    sessionId: string,
    user: RequestUser,
    code: string
  ): StoreResult<RetainedSessionRunAccepted> {
    const record = this.lookup(sessionId, user)
    if (!record) {
      return { ok: false, status: 404, message: 'Retained session not found.' }
    }
    if (record.state !== 'live' || record.ending) {
      return { ok: false, status: 409, message: 'Retained session has ended.' }
    }
    if (Buffer.byteLength(code) > MAX_RUN_CODE_BYTES) {
      return { ok: false, status: 413, message: 'Code payload is too large.' }
    }
    record.session.run(code)
    return { ok: true, sessionId: record.id, state: 'live' }
  }

  readOutput(
    sessionId: string,
    user: RequestUser,
    offsets: Partial<RetainedSessionOffsets> = {}
  ): StoreResult<RetainedSessionOutput> {
    const record = this.lookup(sessionId, user)
    if (!record) {
      return { ok: false, status: 404, message: 'Retained session not found.' }
    }
    const log = record.log.read(offsets.log ?? 0)
    const print = record.print.read(offsets.print ?? 0)
    const out = record.out.read(offsets.out ?? 0)
    return {
      ok: true,
      sessionId: record.id,
      runtime: record.runtime,
      state: record.state,
      log: log.text,
      print: print.text,
      out: out.text,
      nextOffsets: {
        log: log.nextOffset,
        print: print.nextOffset,
        out: out.nextOffset
      },
      truncated: {
        log: log.truncated,
        print: print.truncated,
        out: out.truncated
      },
      endReason: record.endReason ?? null,
      exitCode: record.exitCode ?? null
    }
  }

  subscribe(
    sessionId: string,
    user: RequestUser,
    listener: (frame: RetainedFrame) => void
  ): (() => void) | undefined {
    const record = this.lookup(sessionId, user)
    if (!record || record.state !== 'live') return undefined
    record.subscribers.add(listener)
    return () => {
      record.subscribers.delete(listener)
    }
  }

  async terminate(
    sessionId: string,
    user: RequestUser
  ): Promise<StoreResult<RetainedSessionDeleted>> {
    const record = this.lookup(sessionId, user)
    if (!record) {
      return { ok: false, status: 404, message: 'Retained session not found.' }
    }
    if (record.retentionTimer) {
      clearTimeout(record.retentionTimer)
      record.retentionTimer = undefined
    }
    await this.finishRecord(record, 'closed')
    this.records.delete(record.id)
    return {
      ok: true,
      sessionId: record.id,
      state: 'ended',
      endReason: record.endReason ?? 'closed'
    }
  }

  /** Stop accepting new sessions and wait for every process and folder cleanup. */
  drain(): Promise<void> {
    if (this.draining) return this.draining
    this.stopping = true
    this.records.forEach((record) => {
      if (record.retentionTimer) {
        clearTimeout(record.retentionTimer)
        record.retentionTimer = undefined
      }
      if (record.state === 'live' || record.ending) {
        void this.finishRecord(record, 'shutdown')
      }
    })
    this.draining = (async () => {
      while (this.pending.size) await Promise.all(Array.from(this.pending))
      this.records.clear()
      if (this.teardownFailed)
        throw new Error('Retained session teardown failed')
    })()
    return this.draining
  }

  /** Test helper: drains active sessions and re-arms the singleton store. */
  async reset(): Promise<void> {
    await this.drain().catch(() => {})
    this.stopping = false
    this.draining = undefined
    this.teardownFailed = false
  }
}

export const retainedSessionStore = new RetainedSessionStore()
