import { spawn, ChildProcessWithoutNullStreams } from 'child_process'
import path from 'path'
import { promises as fs } from 'fs'
import { StringDecoder } from 'string_decoder'
import type WebSocket from 'ws'

import type { RetainedTicket } from './tickets'
import {
  getPackagesFolder,
  getSessionsFolder,
  sysInitCompiledPath
} from '../utils'
import { createSASProgram } from '../controllers/internal/createSASProgram'
import { createFile, createFolder, readFile } from '@sasjs/utils'

export const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const WEB_OUT_POLL_MS = 200
const MAX_BUFFER_BYTES = 1024 * 1024
const READ_SIZE = 64 * 1024
const REMOVE_ATTEMPTS = 3

type EndReason = 'exited' | 'idle' | 'closed' | 'shutdown'
export { EndReason }
export interface RetainedFrame {
  type: 'log' | 'print' | 'out' | 'ended'
  text?: string
  reason?: EndReason
  exitCode?: number
}

export interface RetainedOutputSink {
  send(frame: RetainedFrame): boolean
  close(): void
}

export type RetainedTarget = WebSocket | RetainedOutputSink

export const isWebSocketTarget = (
  target: RetainedTarget
): target is WebSocket => typeof (target as WebSocket).readyState === 'number'

/** One line-mode process per session; submissions go directly to stdin. */
export class RetainedSession {
  private child: ChildProcessWithoutNullStreams | undefined
  private folder = ''
  private weboutPath = ''
  private weboutBytes = 0
  private weboutIdentity: { dev: number; ino: number } | undefined
  private decoder = new StringDecoder('utf8')
  private target: RetainedTarget | undefined
  private ended = false
  private endReason: EndReason | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private weboutTimer: NodeJS.Timeout | undefined
  private onEnd: (() => void) | undefined
  private starting: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private supervisorExited = false
  private programCode: number | undefined
  private supervisorSucceeded = false
  private supervisorReady = false
  private childClosed: Promise<number | null> | undefined
  private poll: Promise<void> = Promise.resolve()
  private pending: string[] = []
  private pendingBytes = 0
  private outputBlocked = false

  start(
    ticket: RetainedTicket,
    target: RetainedTarget,
    onEnd?: () => void
  ): Promise<void> {
    this.target = target
    this.onEnd = onEnd
    this.starting = this.startProcess(ticket).catch(() => {
      // Avoid exposing paths or identity data; do not reject the socket handler.
      this.send({ type: 'log', text: '\nSAS session failed to start.\n' })
      this.finishLater('exited', 1)
    })
    return this.starting
  }

  private async startProcess(ticket: RetainedTicket) {
    await createFolder(getSessionsFolder())
    this.folder = await fs.mkdtemp(path.join(getSessionsFolder(), 'retained-'))
    this.weboutPath = path.join(this.folder, 'webout.txt')
    await createFolder(path.join(this.folder, 'sasuser'))
    await createFile(this.weboutPath, '')
    await createFile(path.join(this.folder, 'code.sas'), '')
    await fs.writeFile(
      path.join(this.folder, 'reqHeaders.txt'),
      (ticket.preProgramVariables.httpHeaders ?? []).join('\n'),
      { mode: 0o600 }
    )
    await createFile(path.join(this.folder, 'weboutHeaders.txt'), '')
    const autoExecPath = path.join(this.folder, 'autoexec.sas')
    await createFile(autoExecPath, await this.autoexec(ticket))
    if (this.ended) return

    // A shell remains the process-group leader until it has escalated. This
    // pins the PGID even if SAS exits first, avoiding a signal to a reused ID.
    // Arguments are positional, never interpolated into the shell program.
    await fs.access(process.sasLoc!)
    if (this.ended) return
    const supervisor = `
trap ':' TERM
exec 4<&0
( trap - TERM; exec "$@" ) <&4 3>&- 4<&- &
program=$!
printf 'R\\n' >&3
wait "$program"
status=$?
printf 'E%s\\n' "$status" >&3
kill -TERM -$$ 2>/dev/null
sleep 1
kill -KILL -$$ 2>/dev/null
exit 1
`
    const child = spawn(
      '/bin/sh',
      [
        '-c',
        supervisor,
        'retained-supervisor',
        process.sasLoc!,
        '-nodms',
        '-stdio',
        '-nosyntaxcheck',
        '-nonews',
        '-autoexec',
        autoExecPath,
        '-work',
        this.folder,
        '-sasuser',
        path.join(this.folder, 'sasuser')
      ],
      { detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] }
    ) as ChildProcessWithoutNullStreams
    this.child = child
    const control = child.stdio[3]!
    let controlText = ''
    const signalSupervisor = () => {
      if (!child.pid || this.supervisorExited) return
      try {
        child.kill('SIGTERM')
      } catch {
        /* close will report failure */
      }
    }
    control.on('data', (data: Buffer) => {
      controlText += data.toString('ascii')
      const lines = controlText.split('\n')
      controlText = lines.pop()!
      for (const line of lines) {
        if (line === 'R') {
          this.supervisorReady = true
          if (this.ended) signalSupervisor()
        } else if (/^E\d+$/.test(line)) {
          this.programCode = Number(line.slice(1))
          this.finishLater('exited', this.programCode)
        }
      }
    })
    let spawnFailed = false
    child.on('exit', (_code, signal) => {
      this.supervisorExited = true
      this.supervisorSucceeded = signal === 'SIGKILL'
      // Reap may precede delivery of the control pipe. Defer the missing-frame
      // check one turn while still bounding a supervisor that died abnormally.
      setImmediate(() => {
        if (!this.supervisorSucceeded || this.programCode === undefined)
          this.finishLater('exited', 1)
      })
    })
    this.childClosed = new Promise((resolve) => {
      child.on('close', (code) => {
        resolve(code)
        this.finishLater(
          'exited',
          spawnFailed ? 1 : (this.programCode ?? code ?? 1)
        )
      })
    })
    child.on('error', () => {
      spawnFailed = true
      this.send({ type: 'log', text: '\nSAS process failed to start.\n' })
    })
    child.stdin.on('error', () => {
      this.finishLater('closed')
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => this.send({ type: 'log', text }))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (text: string) =>
      this.send({ type: 'print', text })
    )
    for (const text of this.pending) child.stdin.write(text)
    this.pending = []
    this.pendingBytes = 0
    this.armIdle()
    this.schedulePoll()
  }

  private async autoexec(ticket: RetainedTicket): Promise<string> {
    const compiled = await readFile(sysInitCompiledPath)
    const preamble = await createSASProgram(
      '',
      ticket.preProgramVariables,
      {},
      { path: this.folder } as any,
      this.weboutPath,
      path.join(this.folder, 'weboutHeaders.txt'),
      path.join(this.folder, 'reqHeaders.txt'),
      { userAutoExec: ticket.userAutoExec }
    )
    return `filename packages "${getPackagesFolder()}";\n${compiled}\n${preamble}`
  }

  run(code: string) {
    if (this.ended) return
    const text = `${code}\n`
    const bytes = Buffer.byteLength(text)
    if (
      bytes + (this.child?.stdin.writableLength ?? this.pendingBytes) >
      MAX_BUFFER_BYTES
    ) {
      this.finishLater('closed')
      return
    }
    if (!this.child) {
      this.pending.push(text)
      this.pendingBytes += bytes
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
      if (frame.type !== 'ended') this.armIdle()
      const encoded = JSON.stringify(frame)
      if (
        target.bufferedAmount + Buffer.byteLength(encoded) >
        MAX_BUFFER_BYTES
      ) {
        this.outputBlocked = true
        this.finishLater('closed')
        return
      }
      try {
        target.send(encoded)
      } catch {
        this.outputBlocked = true
        this.finishLater('closed')
      }
      return
    }
    if (frame.type !== 'ended') this.armIdle()
    try {
      if (!target.send(frame)) {
        this.outputBlocked = true
        this.finishLater('closed')
      }
    } catch {
      this.outputBlocked = true
      this.finishLater('closed')
    }
  }

  private schedulePoll() {
    this.weboutTimer = setTimeout(() => {
      this.poll = this.poll.then(() => this.readWebout())
      void this.poll.finally(() => {
        if (!this.ended) this.schedulePoll()
      })
    }, WEB_OUT_POLL_MS)
    this.weboutTimer.unref?.()
  }

  /** Read only the snapshot size, in bounded chunks; a single reader owns the offset. */
  private async readWebout() {
    if (
      this.outputBlocked ||
      !this.target ||
      (isWebSocketTarget(this.target) &&
        this.target.readyState !== this.target.OPEN)
    )
      return
    try {
      const file = await fs.open(this.weboutPath, 'r')
      try {
        const { size, dev, ino } = await file.stat()
        // A truncate-and-regrow past the old offset between polls cannot be
        // distinguished from append using file metadata alone.
        if (
          size < this.weboutBytes ||
          (this.weboutIdentity &&
            (this.weboutIdentity.dev !== dev ||
              this.weboutIdentity.ino !== ino))
        ) {
          // An incomplete character belongs to the old file contents and must
          // not be combined with bytes from the new generation.
          this.weboutBytes = 0
          this.decoder = new StringDecoder('utf8')
        }
        this.weboutIdentity = { dev, ino }
        while (this.weboutBytes < size) {
          const buffer = Buffer.alloc(
            Math.min(READ_SIZE, size - this.weboutBytes)
          )
          const { bytesRead } = await file.read(
            buffer,
            0,
            buffer.length,
            this.weboutBytes
          )
          if (!bytesRead) break
          this.weboutBytes += bytesRead
          const text = this.decoder.write(buffer.subarray(0, bytesRead))
          if (text) this.send({ type: 'out', text })
          // Once the recipient is gone or overloaded, do not traverse an
          // arbitrarily large file during teardown.
          if (
            this.outputBlocked ||
            !this.target ||
            (isWebSocketTarget(this.target) &&
              this.target.readyState !== this.target.OPEN)
          )
            break
        }
      } finally {
        await file.close()
      }
    } catch {
      // Startup may fail before the file exists.
    }
  }

  private armIdle() {
    if (this.ended) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.finishLater('idle')
    }, IDLE_TIMEOUT_MS)
    this.idleTimer.unref?.()
  }

  private finishLater(reason: EndReason, exitCode?: number) {
    // Socket management observes the same rejected promise via onEnd/drain.
    void this.finish(reason, exitCode).catch(() => {})
  }

  /** Resolves only after startup, process close, final output and folder cleanup. */
  finish(reason: EndReason, exitCode?: number): Promise<void> {
    if (this.stopping) return this.stopping
    this.ended = true
    this.endReason = reason
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.weboutTimer) clearTimeout(this.weboutTimer)
    this.pending = []
    this.pendingBytes = 0
    // Assign before any socket or child callbacks can re-enter finish.
    this.stopping = Promise.resolve()
      .then(async () => {
        await this.starting
        const child = this.child
        if (child && reason !== 'exited' && !this.supervisorExited) {
          // Send TERM only to the live leader. It forwards to its own group
          // after readiness, so a reaped/reused process ID is never targeted.
          if (this.supervisorReady) {
            try {
              child.kill('SIGTERM')
            } catch {
              /* bounded close below */
            }
          }
        }
        // A process that escaped the group may keep inherited pipes open. Do not
        // block shutdown forever; fail visibly and leave the folder for recovery.
        let closeTimer: NodeJS.Timeout | undefined
        const code = await Promise.race([
          this.childClosed ?? Promise.resolve(null),
          new Promise<never>((_, reject) => {
            closeTimer = setTimeout(
              () => reject(new Error('Retained session process did not close')),
              4000
            )
          })
        ]).finally(() => {
          if (closeTimer) clearTimeout(closeTimer)
        })
        if (
          child &&
          (!this.supervisorSucceeded || this.programCode === undefined)
        ) {
          throw new Error(
            `Retained session supervisor failed; inspect folder: ${this.folder}`
          )
        }
        await this.poll
        if (this.weboutPath) await this.readWebout()
        const finalText = this.decoder.end()
        if (finalText) this.send({ type: 'out', text: finalText })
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
        if (this.folder) {
          for (let attempt = 1; attempt <= REMOVE_ATTEMPTS; attempt++) {
            try {
              await fs.rm(this.folder, { recursive: true, force: true })
              break
            } catch {
              if (attempt === REMOVE_ATTEMPTS) {
                process.logger?.error(
                  `Failed to remove retained session folder: ${this.folder}`
                )
                throw new Error(
                  `Failed to remove retained session folder: ${this.folder}`
                )
              }
              await new Promise((resolve) => setTimeout(resolve, 100 * attempt))
            }
          }
        }
      })
      .catch((error) => {
        process.logger?.error(
          `Retained session teardown failed; inspect folder: ${this.folder}`
        )
        try {
          this.target?.close()
        } catch {
          /* already closed */
        }
        throw error
      })
      .finally(() => {
        this.onEnd?.()
      })
    return this.stopping
  }

  get reason() {
    return this.endReason
  }
}
