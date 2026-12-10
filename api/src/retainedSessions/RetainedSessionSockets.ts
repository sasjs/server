import type { IncomingMessage } from 'http'
import type { Duplex } from 'stream'
import type { Server } from 'http'
import type { Server as HttpsServer } from 'https'
import { WebSocket, WebSocketServer } from 'ws'

import {
  consumeRetainedTicket,
  retainedSessionsAvailable,
  RetainedTicket,
  retainedOriginAllowed,
  validateRetainedTicket
} from './tickets'
import type { RequestUser } from '../types'
import type { RetainedFrame } from './RetainedSession'
import {
  RetainedRuntime,
  RetainedSessionStore,
  retainedSessionStore
} from './RetainedSessionStore'

/** The one path that accepts a retained-session upgrade. */
export const RETAINED_SESSION_PATH = '/SASjsApi/code/session'
/** How often the server pings each live socket, to notice a dead peer. */
const HEARTBEAT_MS = 30 * 1000
// Bound revocation latency without treating ticket expiry as a session TTL.
const AUTH_INTERVAL_MS = 5 * 1000
const AUTH_TIMEOUT_MS = 15 * 1000
// Bound frames waiting on the store/database just as the runtime bounds stdin.
const MAX_AUTH_QUEUE_BYTES = 1024 * 1024
const MAX_AUTH_QUEUE_FRAMES = 1024
const MAX_WS_BUFFER_BYTES = 8 * 1024 * 1024
const REJECT_DESTROY_MS = 1000

const rejectUpgrade = (socket: Duplex, status: string) => {
  if (socket.destroyed) return
  if (!socket.listenerCount('error')) {
    socket.on('error', () => socket.destroy())
  }
  const timer = setTimeout(() => {
    if (!socket.destroyed) socket.destroy()
  }, REJECT_DESTROY_MS)
  timer.unref?.()
  socket.once('close', () => clearTimeout(timer))
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
}

type Listener = Server | HttpsServer

interface SessionEntry {
  sessionId: string
  runtime: RetainedRuntime
  user: RequestUser
  terminateOnClose: boolean
  ws: WebSocket
  isAlive: boolean
  unsubscribe?: () => void
  ending?: Promise<void>
  clearAuth?: () => void
}

/**
 * Websocket transport over the unified UUID-keyed RetainedSessionStore.
 *
 * Express middleware does not run on an upgrade, and a browser cannot set an
 * Authorization or XSRF header on a websocket, so authentication is a
 * single-use ticket: an authenticated, CSRF-protected POST mints it (see
 * tickets.ts), and this handler consumes it on the upgrade. The Origin is
 * checked regardless, in desktop mode too, because CORS does not cover
 * websockets.
 *
 * Every connected websocket operates on a UUID session in RetainedSessionStore:
 * Studio tab sessions create a fresh UUID and terminate it on socket close,
 * while tickets minted with an existing sessionId attach to that session and
 * detach without terminating it when the socket closes (auth revocation still
 * terminates the underlying session).
 */
export class RetainedSessionSockets {
  private wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false
  })
  private entries = new Map<WebSocket, SessionEntry>()
  private heartbeat: NodeJS.Timeout | undefined
  private draining: Promise<void> | undefined
  private stopping = false
  private pending = new Set<Promise<void>>()
  private pendingUpgrades = new Set<() => void>()
  private teardownFailed = false

  constructor(
    servers: Listener[],
    private readonly store: RetainedSessionStore = retainedSessionStore
  ) {
    servers.forEach((server) =>
      server.on('upgrade', (req, socket, head) => {
        // Node offers no claim signal for upgrade listeners. Only reject unknown
        // paths when this is the sole handler; otherwise ownership is ambiguous.
        this.upgrade(req, socket, head, server.listenerCount('upgrade') === 1)
      })
    )

    this.heartbeat = setInterval(() => {
      this.wss.clients.forEach((ws) => {
        const entry = this.entries.get(ws)
        if (!entry) return
        if (!entry.isAlive) {
          this.end(entry, 'closed')
          return
        }
        entry.isAlive = false
        try {
          ws.ping()
        } catch {
          this.end(entry, 'closed')
        }
      })
    }, HEARTBEAT_MS)
    this.heartbeat.unref?.()
  }

  /** Other listeners own their paths; a sole handler rejects unknown paths. */
  private upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    soleHandler: boolean
  ) {
    let pathname = ''
    try {
      pathname = new URL(req.url ?? '', 'http://localhost').pathname
    } catch {
      if (soleHandler) socket.destroy()
      return
    }

    if (pathname !== RETAINED_SESSION_PATH) {
      if (soleHandler) socket.destroy()
      return
    }
    if (this.stopping || this.store.isStopping()) {
      rejectUpgrade(socket, '503 Service Unavailable')
      return
    }

    if (!retainedOriginAllowed(req)) {
      rejectUpgrade(socket, '403 Forbidden')
      return
    }
    const url = new URL(req.url ?? '', 'http://localhost')
    const ticket = consumeRetainedTicket(url.searchParams.get('ticket') ?? '')
    if (!ticket) {
      rejectUpgrade(socket, '401 Unauthorized')
      return
    }

    if (!retainedSessionsAvailable(ticket.runtime)) {
      rejectUpgrade(socket, '404 Not Found')
      return
    }
    if (!ticket.sessionId && this.store.isFull()) {
      rejectUpgrade(socket, '503 Service Unavailable')
      return
    }
    if (
      ticket.sessionId &&
      !this.store.hasLive(ticket.sessionId, ticket.user)
    ) {
      rejectUpgrade(socket, '404 Not Found')
      return
    }

    // Own the raw socket until ws takes over. In particular, an error during
    // the asynchronous store lookup must not be an unhandled socket error.
    let active = true
    let cancelValidation!: () => void
    const cancelled = new Promise<boolean>((resolve) => {
      cancelValidation = () => resolve(false)
    })
    const cleanup = () => {
      if (!active) return
      active = false
      cancelValidation()
      clearTimeout(deadline)
      this.pendingUpgrades.delete(disconnect)
      socket.removeListener('end', disconnect)
      socket.removeListener('error', disconnect)
      socket.removeListener('close', closed)
    }
    // On destruction, keep the error listener until close: an error already
    // queued by Node can otherwise arrive between destroy() and close.
    const disconnect = () => {
      if (!active) return
      socket.destroy()
    }
    const closed = () => {
      cleanup()
    }
    socket.on('error', disconnect)
    socket.on('end', disconnect)
    socket.once('close', closed)
    this.pendingUpgrades.add(disconnect)
    const deadline = setTimeout(disconnect, AUTH_TIMEOUT_MS)
    deadline.unref?.()

    void Promise.race([
      Promise.resolve().then(() =>
        active && !this.stopping && !this.store.isStopping()
          ? validateRetainedTicket(ticket, req)
          : false
      ),
      cancelled
    ])
      .then((valid) => {
        if (!active || socket.destroyed || !socket.readable || !socket.writable)
          return
        if (!valid || this.stopping || this.store.isStopping()) {
          rejectUpgrade(
            socket,
            this.stopping || this.store.isStopping()
              ? '503 Service Unavailable'
              : '401 Unauthorized'
          )
          return
        }
        if (
          ticket.sessionId &&
          !this.store.hasLive(ticket.sessionId, ticket.user)
        ) {
          rejectUpgrade(socket, '404 Not Found')
          return
        }
        if (!ticket.sessionId && this.store.isFull()) {
          rejectUpgrade(socket, '503 Service Unavailable')
          return
        }
        // handleUpgrade installs its own socket error listener synchronously.
        // Remove ours only after it has taken ownership.
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          cleanup()
          this.attach(ws, ticket, req)
        })
      })
      .catch(() => {
        if (active && !socket.destroyed) {
          rejectUpgrade(socket, '401 Unauthorized')
        }
      })
  }

  private attach(ws: WebSocket, ticket: RetainedTicket, req: IncomingMessage) {
    const runtime: RetainedRuntime = ticket.runtime === 'js' ? 'js' : 'sas'
    let sessionId: string
    let terminateOnClose: boolean

    if (ticket.sessionId) {
      const existing = this.store.hasLive(ticket.sessionId, ticket.user)
      if (!existing) {
        ws.terminate()
        return
      }
      sessionId = ticket.sessionId
      terminateOnClose = false
    } else {
      const created = this.store.create({
        runtime,
        user: ticket.user,
        preProgramVariables: ticket.preProgramVariables,
        userAutoExec: ticket.userAutoExec
      })
      if (!created.ok) {
        ws.terminate()
        return
      }
      sessionId = created.sessionId
      terminateOnClose = true
    }

    const entry: SessionEntry = {
      sessionId,
      runtime,
      user: ticket.user,
      terminateOnClose,
      ws,
      isAlive: true
    }
    this.entries.set(ws, entry)

    let outputBlocked = false
    const sendFrame = (
      frame:
        | RetainedFrame
        | { type: 'session'; sessionId: string; runtime: RetainedRuntime }
    ): boolean => {
      if (outputBlocked || ws.readyState !== WebSocket.OPEN) return false
      const encoded = JSON.stringify(frame)
      if (
        ws.bufferedAmount + Buffer.byteLength(encoded) >
        MAX_WS_BUFFER_BYTES
      ) {
        outputBlocked = true
        this.end(entry, 'closed')
        return false
      }
      try {
        ws.send(encoded, (error) => {
          if (error) {
            outputBlocked = true
            this.end(entry, 'closed')
          }
        })
        return true
      } catch {
        outputBlocked = true
        this.end(entry, 'closed')
        return false
      }
    }

    // Ticket expiry bounds only the mint-to-upgrade window, not the lifetime of
    // an established session. Keep the original binding/origin and re-use the
    // validator without extending or mutating the consumed ticket itself.
    const liveTicket = { ...ticket, expiresAt: Number.POSITIVE_INFINITY }
    // The validator only consumes these headers; do not retain the upgrade
    // request (and its URL/ticket, socket and other headers) for the session.
    const validationRequest = {
      headers: { origin: req.headers.origin, cookie: req.headers.cookie }
    } as IncomingMessage
    const queue: { code: string; bytes: number }[] = []
    let queuedBytes = 0
    let authorizing = false
    let validation: Promise<boolean> | undefined
    let authTimer: NodeJS.Timeout | undefined
    let authDeadline: NodeJS.Timeout | undefined
    let cancelValidation: (() => void) | undefined
    const checkAuthorization = (): Promise<boolean> => {
      if (validation) return validation
      const checked = Promise.race([
        validateRetainedTicket(liveTicket, validationRequest),
        new Promise<boolean>((resolve) => {
          cancelValidation = () => resolve(false)
          authDeadline = setTimeout(() => resolve(false), AUTH_TIMEOUT_MS)
          authDeadline.unref?.()
        })
      ]).finally(() => {
        if (authDeadline) clearTimeout(authDeadline)
        authDeadline = undefined
        cancelValidation = undefined
      })
      validation = checked
      void checked
        .finally(() => {
          if (validation === checked) validation = undefined
        })
        .catch(() => {})
      return checked
    }
    const scheduleValidation = () => {
      authTimer = setTimeout(() => {
        authTimer = undefined
        void checkAuthorization()
          .then((valid) => {
            if (
              entry.ending ||
              this.stopping ||
              ws.readyState !== WebSocket.OPEN
            )
              return
            if (!valid) this.end(entry, 'closed', true)
            else scheduleValidation()
          })
          .catch(() => this.end(entry, 'closed', true))
      }, AUTH_INTERVAL_MS)
      authTimer.unref?.()
    }
    const clearQueue = () => {
      queue.length = 0
      queuedBytes = 0
    }
    const processQueue = async () => {
      if (authorizing) return
      authorizing = true
      try {
        while (queue.length && !entry.ending && !this.stopping) {
          // A periodic check may have started before this frame arrived. Wait
          // for it, then make a fresh decision for the submitted code.
          if (validation && !(await validation)) {
            this.end(entry, 'closed', true)
            break
          }
          if (entry.ending || this.stopping || ws.readyState !== WebSocket.OPEN)
            break
          const valid = await checkAuthorization()
          // The socket may have closed or drain started while the store was read.
          if (entry.ending || this.stopping || ws.readyState !== WebSocket.OPEN)
            break
          if (!valid) {
            this.end(entry, 'closed', true)
            break
          }
          const next = queue.shift()!
          queuedBytes -= next.bytes
          const submitted = this.store.submit(sessionId, entry.user, next.code)
          if (!submitted.ok) {
            this.end(entry, 'closed')
            break
          }
        }
      } catch {
        // Store/database failures are refusals, not unhandled rejections.
        this.end(entry, 'closed', true)
      } finally {
        if (entry.ending || this.stopping || ws.readyState !== WebSocket.OPEN)
          clearQueue()
        authorizing = false
      }
    }

    entry.clearAuth = () => {
      cancelValidation?.()
      if (authTimer) clearTimeout(authTimer)
      if (authDeadline) clearTimeout(authDeadline)
      authTimer = undefined
      authDeadline = undefined
      clearQueue()
    }
    scheduleValidation()

    ws.on('pong', () => {
      entry.isAlive = true
    })
    ws.on('message', (data, isBinary) => {
      if (isBinary) return
      let frame: { type?: string; code?: string } | null
      try {
        frame = JSON.parse(data.toString())
      } catch {
        return
      }
      if (
        frame &&
        typeof frame === 'object' &&
        frame.type === 'run' &&
        typeof frame.code === 'string'
      ) {
        const bytes = Buffer.byteLength(frame.code)
        if (
          entry.ending ||
          this.stopping ||
          queue.length >= MAX_AUTH_QUEUE_FRAMES ||
          queuedBytes + bytes > MAX_AUTH_QUEUE_BYTES
        ) {
          clearQueue()
          this.end(entry, 'closed')
          return
        }
        queue.push({ code: frame.code, bytes })
        queuedBytes += bytes
        void processQueue()
      }
    })
    ws.on('close', () => {
      clearQueue()
      this.end(entry, 'closed')
    })
    ws.on('error', () => {
      clearQueue()
      this.end(entry, 'closed')
    })

    // Announce the session UUID immediately so clients can correlate it with
    // the REST session manager, then subscribe to buffered + live output.
    sendFrame({ type: 'session', sessionId, runtime })
    const unsubscribe = this.store.subscribe(
      sessionId,
      entry.user,
      (frame) => {
        sendFrame(frame)
        if (frame.type === 'ended') {
          this.closeAfterEnd(entry)
        }
      },
      { replay: !terminateOnClose }
    )
    if (!unsubscribe) {
      this.end(entry, 'closed')
      return
    }
    entry.unsubscribe = unsubscribe
  }

  /** Gracefully close a socket after the underlying session ended on its own. */
  private closeAfterEnd(entry: SessionEntry) {
    if (entry.ending) return
    entry.clearAuth?.()
    entry.unsubscribe?.()
    entry.unsubscribe = undefined
    const closing = Promise.resolve().then(() => {
      this.entries.delete(entry.ws)
      try {
        if (
          entry.ws.readyState === WebSocket.OPEN ||
          entry.ws.readyState === WebSocket.CONNECTING
        ) {
          entry.ws.close()
        }
      } catch {
        entry.ws.terminate()
      }
    })
    entry.ending = closing
    this.pending.add(closing)
    void closing.finally(() => {
      this.pending.delete(closing)
    })
  }

  private end(
    entry: SessionEntry,
    reason: 'closed' | 'shutdown',
    forceTerminate = false
  ) {
    // Keep entries until teardown resolves: a concurrent drain must see them.
    if (entry.ending) {
      if (reason === 'closed') entry.ws.terminate()
      return
    }
    entry.clearAuth?.()
    if (reason === 'closed') {
      entry.unsubscribe?.()
      entry.unsubscribe = undefined
    }

    const shouldTerminate = entry.terminateOnClose || forceTerminate
    const ending = Promise.resolve()
      .then(async () => {
        if (!shouldTerminate) return
        const result = await this.store.terminate(
          entry.sessionId,
          entry.user,
          reason
        )
        if (result.ok && result.teardownError !== undefined) {
          this.teardownFailed = true
        }
      })
      .catch(() => {
        this.teardownFailed = true
      })
    entry.ending = ending
    this.pending.add(ending)
    void ending.then(() => {
      entry.unsubscribe?.()
      entry.unsubscribe = undefined
      this.pending.delete(ending)
      this.entries.delete(entry.ws)
      entry.ws.terminate()
    })
    if (reason === 'closed') entry.ws.terminate()
  }

  /** Refuse new upgrades immediately and wait for all socket-owned teardown. */
  drain(): Promise<void> {
    if (this.draining) return this.draining
    this.stopping = true
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = undefined
    this.pendingUpgrades.forEach((cancel) => cancel())
    this.entries.forEach((entry) => this.end(entry, 'shutdown'))
    this.draining = (async () => {
      while (this.pending.size) await Promise.all(Array.from(this.pending))
      if (this.teardownFailed)
        throw new Error('Retained session teardown failed')
    })()
    return this.draining
  }
}
