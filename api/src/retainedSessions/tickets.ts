import { randomBytes } from 'crypto'
import type { Request } from 'express'
import type { IncomingMessage } from 'http'
import type { Store } from 'express-session'
import { getEffectiveCors, CorsType } from '../utils'
import { parseCorsWhiteList } from '../utils/parseCorsWhiteList'
import type { RequestUser, PreProgramVars } from '../types'
import { getGrantedRoutes } from '../utils/routeAccess'
import { getPreProgramVariables } from '../utils/getPreProgramVariables'
import { getUserAutoExec } from '../utils/desktopAutoExec'
import { ModeType, RunTimeType } from '../utils/verifyEnvVariables'
import User, { IUserDocument } from '../model/User'
import { retainedSessionStore } from './RetainedSessionStore'

const cookie: {
  parse: (value: string) => Record<string, string>
} = require('cookie')

/** A single-use ticket handed to the browser, consumed by the WS upgrade. */
export interface RetainedTicket {
  user: RequestUser
  origin: string
  runtime: 'sas' | 'js'
  sessionId?: string
  session?: { id: string; cookie: string; store: Store }
  preProgramVariables: PreProgramVars
  userAutoExec: string
  expiresAt: number
}

/**
 * How long a ticket survives between the POST that mints it and the WS upgrade
 * that consumes it. The browser opens the socket immediately, so this is a
 * guard against a ticket that was requested and never used, not a session TTL.
 */
const TICKET_TTL_MS = 60 * 1000

const tickets = new Map<string, RetainedTicket>()
const MAX_TICKETS = 1024
let ticketSweep: NodeJS.Timeout | undefined
const sweepTickets = () => {
  const now = Date.now()
  tickets.forEach((entry, key) => {
    if (entry.expiresAt <= now) tickets.delete(key)
  })
  if (!tickets.size && ticketSweep) {
    clearInterval(ticketSweep)
    ticketSweep = undefined
  }
}

// Use the same trust function Express uses for req.protocol/hostname. Forwarded
// headers are never authoritative unless the directly connected peer is trusted.
const compileTrust: (
  value: unknown
) => (address: string, hop: number) => boolean =
  require('express/lib/utils').compileTrust

export const retainedOriginAllowed = (req: IncomingMessage): boolean => {
  const origin = req.headers.origin
  const host = req.headers.host
  if (!origin || !host) return false
  // Reject duplicates and non-canonical origin/authority syntax, including userinfo.
  const count = (name: string) =>
    req.rawHeaders.filter(
      (_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === name
    ).length
  if (count('host') !== 1 || count('origin') !== 1) return false
  const bare = (value: string, protocol: string): string | undefined => {
    if (!value || /[\s\\/@?#]/.test(value)) return undefined
    try {
      const url = new URL(`${protocol}://${value}`)
      if (
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      )
        return undefined
      return url.origin
    } catch {
      return undefined
    }
  }
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(origin)
  } catch {
    return false
  }
  if (
    !['http:', 'https:'].includes(parsedOrigin.protocol) ||
    parsedOrigin.origin !== origin
  )
    return false
  let protocol = (req.socket as import('tls').TLSSocket).encrypted
    ? 'https'
    : 'http'
  let authority = host
  let trustedForwardedAuthority = false
  const trust = process.env.TRUST_PROXY
  if (trust) {
    const setting = /^\d+$/.test(trust)
      ? Number(trust)
      : trust === 'true'
        ? true
        : trust === 'false'
          ? false
          : trust.split(',').map((s) => s.trim())
    if (compileTrust(setting)(req.socket.remoteAddress ?? '', 0)) {
      const forwardedProto = req.headers['x-forwarded-proto']
      const forwardedHost = req.headers['x-forwarded-host']
      // Only a single canonical pair from the direct trusted peer is usable.
      // The proxy MUST validate Host and overwrite both headers, never append.
      if (forwardedProto !== undefined || forwardedHost !== undefined) {
        if (
          count('x-forwarded-proto') !== 1 ||
          count('x-forwarded-host') !== 1 ||
          typeof forwardedProto !== 'string' ||
          typeof forwardedHost !== 'string' ||
          !['http', 'https'].includes(forwardedProto) ||
          bare(forwardedHost, forwardedProto) !==
            `${forwardedProto}://${forwardedHost}`
        )
          return false
        protocol = forwardedProto
        authority = forwardedHost
        trustedForwardedAuthority = true
      }
    }
  }
  if (!['http', 'https'].includes(protocol) || !bare(host, protocol))
    return false
  const ownOrigin = bare(authority, protocol)
  if (!ownOrigin) return false
  // A proxy authority is valid only under the deployment trust contract above;
  // direct Host remains insufficient to authorize a DNS-rebinding request.
  const localAddress = req.socket.localAddress?.replace(/^::ffff:/, '')
  const localPort = req.socket.localPort
  const localHost = localAddress?.includes(':')
    ? `[${localAddress}]`
    : localAddress
  const localOrigin =
    localHost && localPort
      ? bare(`${localHost}:${localPort}`, protocol)
      : undefined
  const loopback =
    localAddress === '127.0.0.1' ||
    localAddress === '::1' ||
    localAddress === '::ffff:127.0.0.1'
  const localhostOrigin =
    loopback && localPort ? bare(`localhost:${localPort}`, protocol) : undefined
  let configuredOrigin: string | undefined
  try {
    configuredOrigin = process.env.API_SERVER_URL
      ? new URL(process.env.API_SERVER_URL).origin
      : undefined
  } catch {
    /* invalid configuration cannot authorize an origin */
  }
  const allowed =
    getEffectiveCors() === CorsType.ENABLED
      ? parseCorsWhiteList(process.env.WHITELIST).origins
      : []
  const trustedAuthority =
    ownOrigin === localOrigin ||
    ownOrigin === localhostOrigin ||
    ownOrigin === configuredOrigin ||
    allowed.includes(ownOrigin) ||
    trustedForwardedAuthority
  if (!trustedAuthority) return false
  return origin === ownOrigin || allowed.includes(origin)
}

/**
 * Line mode is a Unix feature. saspy documents Windows SAS as not supporting
 * stdin/stdout line mode, so the capability is refused there rather than
 * starting a SAS process that cannot read stdin.
 */
export const retainedSessionsAvailable = (
  runtime: 'sas' | 'js' = 'sas'
): boolean => {
  if (process.platform === 'win32') return false
  if (runtime === 'sas' && !process.sasLoc && !process.env.SAS_PATH)
    return false
  if (runtime === 'js' && !process.nodeLoc) return false

  // setProcessVariables leaves process.runTimes unset in NODE_ENV=test, where
  // the app never starts a real SAS process. Reading the configured value as a
  // fallback keeps the gate honest in both the running server and its tests.
  const runTimes = process.runTimes?.length
    ? process.runTimes
    : ((process.env.RUN_TIMES?.split(',') ?? []) as RunTimeType[])

  return runTimes.includes(runtime === 'sas' ? RunTimeType.SAS : RunTimeType.JS)
}

/**
 * Studio is gated on `/SASjsApi/code/execute`. A retained session runs the
 * same code, so it asks the same permission record. Desktop mode has no
 * permission model - one fixed admin account runs everything - so it is
 * admitted without a database lookup.
 */
export const canRunRetainedSession = async (
  user: RequestUser
): Promise<boolean> => {
  if (process.env.MODE === ModeType.Desktop) return true
  if (user.isAdmin) return true

  const dbUser = await User.findOne({ _id: user.userId })
  if (!dbUser) return false

  const granted = await getGrantedRoutes(dbUser as IUserDocument)
  return granted.includes('/SASjsApi/code/execute')
}

export type TicketResult =
  { ok: true; ticket: string } | { ok: false; status: number; message: string }

/**
 * The one decision behind `POST /SASjsApi/code/retained-session`: capable of
 * hosting a session, entitled to run code, and (if so) a ticket to open one.
 * Both the express route and the tsoa-documented controller call this, so the
 * documented operation and the one that answers at runtime cannot disagree.
 */
export const issueRetainedTicket = async (
  req: Request
): Promise<TicketResult> => {
  if (!retainedOriginAllowed(req))
    return { ok: false, status: 403, message: 'Forbidden origin' }

  const rawSessionId = req.body?.sessionId
  if (
    rawSessionId !== undefined &&
    (typeof rawSessionId !== 'string' || !rawSessionId)
  ) {
    return { ok: false, status: 400, message: '"sessionId" must be a string.' }
  }

  let runtime: 'sas' | 'js'
  if (rawSessionId === undefined) {
    const requested = req.body?.runtime === undefined ? 'sas' : req.body.runtime
    if (requested !== 'sas' && requested !== 'js')
      return { ok: false, status: 400, message: 'Unsupported runtime.' }
    runtime = requested
    if (!retainedSessionsAvailable(runtime))
      return {
        ok: false,
        status: 404,
        message: 'Retained sessions are not available on this server.'
      }
  } else {
    runtime = 'sas'
  }

  const user = req.user
  if (!user || (process.env.MODE === ModeType.Server && !req.session?.loggedIn))
    return { ok: false, status: 401, message: 'Unauthorized' }

  const sessionCookie = cookie.parse(req.headers.cookie ?? '')['connect.sid']
  if (
    process.env.MODE === ModeType.Server &&
    (!req.sessionID ||
      !req.sessionStore ||
      !sessionCookie ||
      !req.session.user ||
      req.session.user.userId !== user.userId)
  )
    return { ok: false, status: 401, message: 'Unauthorized' }

  if (!(await canRunRetainedSession(user)))
    return {
      ok: false,
      status: 403,
      message: 'You are not permitted to run code on this server.'
    }

  if (rawSessionId !== undefined) {
    const existing = retainedSessionStore.hasLive(rawSessionId, user)
    if (!existing)
      return {
        ok: false,
        status: 404,
        message: 'Retained session not found.'
      }
    runtime = existing.runtime
  }

  sweepTickets()
  if (tickets.size >= MAX_TICKETS)
    return { ok: false, status: 503, message: 'Too many outstanding tickets.' }

  const userAutoExec =
    rawSessionId !== undefined
      ? ''
      : process.env.MODE === ModeType.Server
        ? (user.autoExec ?? '')
        : await getUserAutoExec()

  // The autoexec lookup is asynchronous; recheck capacity after it completes.
  sweepTickets()
  if (tickets.size >= MAX_TICKETS)
    return { ok: false, status: 503, message: 'Too many outstanding tickets.' }
  const ticket = randomBytes(24).toString('hex')
  tickets.set(ticket, {
    user,
    origin: req.headers.origin!,
    runtime,
    ...(rawSessionId !== undefined ? { sessionId: rawSessionId } : {}),
    session:
      process.env.MODE === ModeType.Server
        ? { id: req.sessionID, cookie: sessionCookie, store: req.sessionStore }
        : undefined,
    preProgramVariables: getPreProgramVariables(req),
    userAutoExec,
    expiresAt: Date.now() + TICKET_TTL_MS
  })
  if (!ticketSweep) {
    ticketSweep = setInterval(sweepTickets, TICKET_TTL_MS)
    ticketSweep.unref?.()
  }

  return { ok: true, ticket }
}

/** Revalidate the live session, identity and execution grant before upgrading. */
export const validateRetainedTicket = async (
  entry: RetainedTicket,
  req: IncomingMessage
): Promise<boolean> => {
  if (entry.origin !== req.headers.origin || entry.expiresAt <= Date.now())
    return false
  if (process.env.MODE === ModeType.Desktop) return !entry.session
  const binding = entry.session
  if (
    !binding ||
    cookie.parse(req.headers.cookie ?? '')['connect.sid'] !== binding.cookie
  )
    return false
  const sessionValid = async () => {
    const current = await new Promise<
      import('express-session').SessionData | null | undefined
    >((resolve, reject) => {
      binding.store.get(binding.id, (error, session) =>
        error ? reject(error) : resolve(session)
      )
    })
    return !!(
      current?.loggedIn &&
      current.user &&
      current.user.userId === entry.user.userId &&
      (!current.cookie.expires ||
        new Date(current.cookie.expires).getTime() > Date.now())
    )
  }
  if (!(await sessionValid())) return false
  const dbUser = await User.findOne({ _id: entry.user.userId })
  if (
    !dbUser ||
    !dbUser.isActive ||
    dbUser.username !== entry.user.username ||
    dbUser.isAdmin !== entry.user.isAdmin ||
    (dbUser.needsToUpdatePassword &&
      dbUser.username === process.env.ADMIN_USERNAME)
  )
    return false
  if (
    !dbUser.isAdmin &&
    !(await getGrantedRoutes(dbUser as IUserDocument)).includes(
      '/SASjsApi/code/execute'
    )
  )
    return false
  // Session and grants live in separate stores; this narrows, but cannot remove,
  // the race between a revocation and the subsequent upgrade or stdin write.
  return (await sessionValid()) && entry.expiresAt > Date.now()
}

/** Consumes a ticket exactly once. A replay cannot open a second socket. */
export const consumeRetainedTicket = (
  ticket: string
): RetainedTicket | undefined => {
  const entry = tickets.get(ticket)
  if (!entry) return undefined

  tickets.delete(ticket)
  if (entry.expiresAt <= Date.now()) return undefined

  return entry
}
