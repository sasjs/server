import { spawn, ChildProcessWithoutNullStreams } from 'child_process'
import type WebSocket from 'ws'
import type { RetainedTicket } from './tickets'
import type {
  EndReason,
  RetainedFrame,
  RetainedTarget
} from './RetainedSession'

const isWebSocketTarget = (target: RetainedTarget): target is WebSocket =>
  typeof (target as WebSocket).readyState === 'number'

const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const MAX_BUFFER_BYTES = 1024 * 1024
const KILL_DELAY_MS = 1000

/**
 * A real Node interactive REPL, not a SAS interpreter or a one-shot JS service.
 * Code has the host user's full privileges. Only expose it behind an explicit,
 * trusted-runtime capability and the existing ticket/origin/authorization gate.
 * The caller owns socket close/error handling and must call finish, as for SAS.
 * Neither ticket SAS variables nor _webout bindings are installed. Node REPL
 * prompts, expression results, multiline parsing and errors are ordinary logs;
 * there is no per-submission completion signal. This module does not select a
 * runtime or register a route. Process-group teardown is Unix-only and is not a
 * sandbox: code can create a new session/process group and escape termination.
 * A child that keeps the pipes open after escaping makes finish reject on its
 * bounded close timeout. Observe the returned promise and surface that failure.
 * Integration: select this engine explicitly for trusted JS runtime tickets,
 * keep the socket manager's origin/auth, close/error, heartbeat and drain hooks,
 * and advertise JS separately from SAS; never silently fall back between them.
 * No Node startup options or environment variables are sanitized by this module.
 */
export class RetainedJavaScriptSession {
  private child: ChildProcessWithoutNullStreams | undefined
  private childClosed: Promise<number | null> | undefined
  private target: RetainedTarget | undefined
  private onEnd: (() => void) | undefined
  private starting: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private ended = false
  private endReason: EndReason | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private pending: string[] = []
  private pendingBytes = 0
  private outputBlocked = false

  // Override durations only for isolated tests; production uses the defaults.
  constructor(
    private readonly options: {
      idleMs?: number
      killDelayMs?: number
      closeTimeoutMs?: number
    } = {}
  ) {}

  start(
    _ticket: RetainedTicket,
    target: RetainedTarget,
    onEnd?: () => void
  ): Promise<void> {
    if (this.starting) return this.starting
    this.target = target
    this.onEnd = onEnd
    this.starting = Promise.resolve()
      .then(() => {
        if (this.ended) return
        if (process.platform === 'win32' || !process.nodeLoc)
          throw new Error('JavaScript runtime unavailable')
        const child = spawn(process.nodeLoc, ['--interactive'], {
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
        this.child = child
        let spawnFailed = false
        this.childClosed = new Promise((resolve) => {
          child.on('close', (code) => resolve(code))
        })
        child.on('error', () => {
          spawnFailed = true
          this.send({
            type: 'log',
            text: '\nJavaScript process failed to start.\n'
          })
        })
        child.on('exit', (code) => {
          void this.finish('exited', code ?? 1).catch(() => {})
        })
        child.on('close', (code) => {
          void this.finish('exited', spawnFailed ? 1 : (code ?? 1)).catch(
            () => {}
          )
        })
        child.stdin.on('error', () => {
          void this.finish('closed').catch(() => {})
        })
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (text: string) =>
          this.send({ type: 'log', text })
        )
        child.stderr.on('data', (text: string) =>
          this.send({ type: 'log', text })
        )
        for (const text of this.pending) child.stdin.write(text)
        this.pending = []
        this.pendingBytes = 0
        this.armIdle()
      })
      .catch(() => {
        this.send({
          type: 'log',
          text: '\nJavaScript session failed to start.\n'
        })
        void this.finish('exited', 1).catch(() => {})
      })
    return this.starting
  }

  run(code: string) {
    if (this.ended) return
    const text = `${code}\n`
    if (
      Buffer.byteLength(text) +
        (this.child?.stdin.writableLength ?? this.pendingBytes) >
      MAX_BUFFER_BYTES
    ) {
      void this.finish('closed').catch(() => {})
      return
    }
    if (!this.child) {
      this.pending.push(text)
      this.pendingBytes += Buffer.byteLength(text)
    } else if (this.child.stdin.writable) {
      this.child.stdin.write(text)
    }
    this.armIdle()
  }

  private send(frame: RetainedFrame) {
    const target = this.target
    if (this.outputBlocked || !target) return
    if (isWebSocketTarget(target)) {
      if (target.readyState !== target.OPEN) return
      if (frame.type === 'log') this.armIdle()
      const encoded = JSON.stringify(frame)
      if (
        target.bufferedAmount + Buffer.byteLength(encoded) >
        MAX_BUFFER_BYTES
      ) {
        this.outputBlocked = true
        void this.finish('closed').catch(() => {})
        return
      }
      try {
        target.send(encoded, (error) => {
          if (error) {
            this.outputBlocked = true
            void this.finish('closed').catch(() => {})
          }
        })
      } catch {
        this.outputBlocked = true
        void this.finish('closed').catch(() => {})
      }
      return
    }
    if (frame.type === 'log') this.armIdle()
    try {
      if (!target.send(frame)) {
        this.outputBlocked = true
        void this.finish('closed').catch(() => {})
      }
    } catch {
      this.outputBlocked = true
      void this.finish('closed').catch(() => {})
    }
  }

  private armIdle() {
    if (this.ended) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      void this.finish('idle').catch(() => {})
    }, this.options.idleMs ?? IDLE_TIMEOUT_MS)
    this.idleTimer.unref?.()
  }

  finish(reason: EndReason, exitCode?: number): Promise<void> {
    if (this.stopping) return this.stopping
    this.ended = true
    this.endReason = reason
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.pending = []
    this.pendingBytes = 0
    this.stopping = Promise.resolve().then(async () => {
      await this.starting
      const child = this.child
      let escalation: Promise<void> | undefined
      if (child) {
        const signal = (sig: NodeJS.Signals) => {
          try {
            if (child.pid) process.kill(-child.pid, sig)
            else child.kill(sig)
          } catch {
            /* already gone */
          }
        }
        // Group members can survive the REPL even when they have closed its pipes.
        signal('SIGTERM')
        escalation = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            signal('SIGKILL')
            resolve()
          }, this.options.killDelayMs ?? KILL_DELAY_MS)
          void this.childClosed?.then(() => {
            try {
              if (child.pid) process.kill(-child.pid, 0)
              else throw new Error('no process group')
            } catch {
              clearTimeout(timer)
              resolve()
            }
          })
        })
      }
      let closeTimer: NodeJS.Timeout | undefined
      let code: number | null | undefined
      try {
        code = await Promise.race([
          this.childClosed,
          new Promise<never>((_, reject) => {
            closeTimer = setTimeout(
              () => reject(new Error('JavaScript process close timed out')),
              this.options.closeTimeoutMs ?? 3000
            )
          })
        ])
        await escalation
      } catch (error) {
        child?.stdin.destroy()
        child?.stdout.destroy()
        child?.stderr.destroy()
        try {
          if (this.target && isWebSocketTarget(this.target))
            this.target.terminate()
          else this.target?.close()
        } catch {
          /* already closed */
        }
        this.onEnd?.()
        throw error
      } finally {
        if (closeTimer) clearTimeout(closeTimer)
      }
      this.send({
        type: 'ended',
        reason,
        ...(exitCode !== undefined
          ? { exitCode }
          : code != null
            ? { exitCode: code }
            : {})
      })
      try {
        this.target?.close()
      } catch {
        /* already closed */
      }
      this.onEnd?.()
    })
    return this.stopping
  }

  get reason() {
    return this.endReason
  }
}
