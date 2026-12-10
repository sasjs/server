import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import axios from 'axios'

import { AppContext } from './appContext'
import { apiBaseUrl } from '../utils/apiBaseUrl'

export type RetainedRuntime = 'sas' | 'js'

export interface RetainedSessionContextValue {
  /** Server-reported capability; false until the authenticated request succeeds. */
  available: boolean
  runtimes: Record<RetainedRuntime, boolean>
  retainOn: boolean
  setRetainOn: (value: boolean) => void
  /** Whether the retained WebSocket is currently open. */
  active: boolean
  /** UUID assigned by the server's retained session manager, if connected. */
  sessionId: string | null
  /** Runtime of the open or opening session, if any. */
  sessionRuntime: RetainedRuntime | null
  logText: string
  printText: string
  weboutText: string
  endReason: string | null
  run: (code: string, runtime: RetainedRuntime) => Promise<boolean>
  terminate: () => void
  /** Gate all submissions synchronously from logout initiation. */
  beginLogout: () => boolean
  endLogout: (success: boolean) => void
  isLogoutBlocked: () => boolean
  /** POST a ticket if needed, open the socket; true when open, false on failure. */
  ensureSession: (runtime: RetainedRuntime) => Promise<boolean>
}

const defaultValue: RetainedSessionContextValue = {
  available: false,
  runtimes: { sas: false, js: false },
  retainOn: false,
  setRetainOn: () => {},
  active: false,
  sessionId: null,
  sessionRuntime: null,
  logText: '',
  printText: '',
  weboutText: '',
  endReason: null,
  run: async () => false,
  terminate: () => {},
  beginLogout: () => false,
  endLogout: () => {},
  isLogoutBlocked: () => false,
  ensureSession: async () => false
}

export const RetainedSessionContext =
  createContext<RetainedSessionContextValue>(defaultValue)

export const useRetainedSession = () => useContext(RetainedSessionContext)

const TICKET_PATH = '/SASjsApi/code/retained-session'

/** Connect to the configured API host, or the page origin in production. */
const sessionUrl = (ticket: string) => {
  const base = new URL(apiBaseUrl || window.location.origin)
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  base.pathname = '/SASjsApi/code/session'
  base.search = new URLSearchParams({ ticket }).toString()
  base.hash = ''
  return base.toString()
}

type StreamFrame = {
  type?: string
  text?: string
  reason?: string
  sessionId?: string
}

export const RetainedSessionProvider = (props: { children: ReactNode }) => {
  const { children } = props
  const { loggedIn, userId, username } = useContext(AppContext)
  const [available, setAvailable] = useState(false)
  const [runtimes, setRuntimes] = useState<Record<RetainedRuntime, boolean>>({
    sas: false,
    js: false
  })

  useEffect(() => {
    let current = true
    setAvailable(false)
    setRuntimes({ sas: false, js: false })
    if (loggedIn) {
      void axios
        .get<{
          available?: unknown
          runtimes?: { sas?: unknown; js?: unknown }
        }>(TICKET_PATH)
        .then((res) => {
          if (current) {
            setAvailable(res.data?.available === true)
            setRuntimes({
              sas: res.data?.runtimes
                ? res.data.runtimes.sas === true
                : res.data?.available === true,
              js: res.data?.runtimes?.js === true
            })
          }
        })
        .catch(() => {
          if (current) setAvailable(false)
        })
    }
    return () => {
      current = false
    }
  }, [loggedIn, userId, username])

  const [retainOn, setRetainOnState] = useState(false)
  const [active, setActive] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [sessionRuntime, setSessionRuntime] = useState<RetainedRuntime | null>(
    null
  )
  const [logText, setLogText] = useState('')
  const [printText, setPrintText] = useState('')
  const [weboutText, setWeboutText] = useState('')
  const [endReason, setEndReason] = useState<string | null>(null)

  // One socket at a time. Refs survive StrictMode's mount/unmount/mount so a
  // stale frame or close can never mark a newer session inactive.
  const wsRef = useRef<WebSocket | null>(null)
  const runtimeRef = useRef<RetainedRuntime | null>(null)
  const openingRef = useRef<Promise<boolean> | null>(null)
  const mountedRef = useRef(true)
  // Concurrent submissions share the one in-flight connection.
  // Incremented by terminate(): any connection attempt that was in flight when
  // termination happened is abandoned, so the socket never opens afterwards.
  const sessionGenRef = useRef(0)
  const identityRef = useRef({ loggedIn, userId, username })
  const hadSessionRef = useRef(false)
  const logoutBlockedRef = useRef(false)
  const loginAfterLogoutRef = useRef(false)
  const isLogoutBlocked = useCallback(() => logoutBlockedRef.current, [])

  const clearText = useCallback(() => {
    setLogText('')
    setPrintText('')
    setWeboutText('')
    setEndReason(null)
  }, [])

  useLayoutEffect(() => {
    const previous = identityRef.current
    if (
      previous.loggedIn === loggedIn &&
      previous.userId === userId &&
      previous.username === username
    )
      return
    identityRef.current = { loggedIn, userId, username }
    // A successful logout remains blocked until a subsequent signed-in identity.
    if (loginAfterLogoutRef.current && !previous.loggedIn && loggedIn) {
      logoutBlockedRef.current = false
      loginAfterLogoutRef.current = false
    }
    sessionGenRef.current++
    openingRef.current = null
    const ws = wsRef.current
    wsRef.current = null
    runtimeRef.current = null
    setSessionId(null)
    setSessionRuntime(null)
    if (ws) ws.close()
    setActive(false)
    setRetainOnState(false)
    clearText()
    hadSessionRef.current = false
  }, [loggedIn, userId, username, clearText])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionGenRef.current++
      openingRef.current = null
      const ws = wsRef.current
      wsRef.current = null
      // The server reacts to close by terminating the retained SAS session.
      if (ws) ws.close()
    }
  }, [])

  /** Fresh ticket + ONE WebSocket for a NEW session. Aborts if terminate()
   * happened during the (async) connection setup, so no socket opens then. */
  const openFreshSession = useCallback(
    async (runtime: RetainedRuntime): Promise<boolean> => {
      if (
        logoutBlockedRef.current ||
        !mountedRef.current ||
        !identityRef.current.loggedIn
      )
        return false
      const gen = sessionGenRef.current
      const live = () => gen === sessionGenRef.current && mountedRef.current

      let ticket: string
      try {
        // axios rejects on any non-2xx, so a resolved call is a 200 with a
        // ticket; 404 (unavailable) and 403 (forbidden) both land in catch.
        const res = await axios.post<{ ticket?: string }>(
          TICKET_PATH,
          { runtime },
          {
            // Axios supplies the fully resolved target. Never send the cookie to a
            // changed baseURL or absolute URL outside the configured API origin.
            withXSRFToken: (config) => {
              try {
                return (
                  new URL(config.url!, document.baseURI).origin ===
                  new URL(
                    apiBaseUrl || window.location.origin,
                    document.baseURI
                  ).origin
                )
              } catch {
                return false
              }
            }
          }
        )
        const maybeTicket = res.data?.ticket
        if (typeof maybeTicket !== 'string' || !maybeTicket) {
          return false
        }
        ticket = maybeTicket
      } catch {
        return false
      }

      // Termination during the ticket round trip: do NOT open the socket.
      if (!live()) return false

      let ws: WebSocket
      try {
        ws = new WebSocket(sessionUrl(ticket))
      } catch {
        return false
      }
      if (!live()) {
        ws.close()
        return false
      }
      wsRef.current = ws
      runtimeRef.current = runtime

      return new Promise<boolean>((resolve) => {
        let settled = false
        const settle = (value: boolean) => {
          if (settled) return
          settled = true
          resolve(value)
        }

        ws.onopen = () => {
          if (!live() || wsRef.current !== ws) return settle(false)
          if (hadSessionRef.current) {
            setLogText((prev) => `${prev}\n[Starting a new session]\n`)
          }
          hadSessionRef.current = true
          setEndReason(null)
          setActive(true)
          settle(true)
        }

        ws.onmessage = (event: MessageEvent) => {
          if (!live() || wsRef.current !== ws) return
          let frame: StreamFrame
          try {
            frame = JSON.parse(event.data) as StreamFrame
          } catch {
            return
          }
          switch (frame.type) {
            case 'session': {
              if (typeof frame.sessionId === 'string' && frame.sessionId) {
                setSessionId(frame.sessionId)
              }
              break
            }
            case 'log': {
              const text = frame.text ?? ''
              setLogText((prev) => prev + text)
              break
            }
            case 'print': {
              const text = frame.text ?? ''
              setPrintText((prev) => prev + text)
              break
            }
            case 'out': {
              const text = frame.text ?? ''
              setWeboutText((prev) => prev + text)
              break
            }
            case 'ended': {
              const reason = frame.reason ?? 'ended'
              setEndReason(reason)
              setLogText(
                (prev) =>
                  `${prev}\n[${runtime.toUpperCase()} session ended: ${reason}]\n`
              )
              setActive(false)
              // Retire this socket: the next run MUST mint a fresh ticket,
              // since the old one was consumed and the session ended.
              wsRef.current = null
              runtimeRef.current = null
              setSessionId(null)
              setSessionRuntime(null)
              ws.close()
              break
            }
            default:
              break
          }
        }

        ws.onerror = () => {
          if (wsRef.current !== ws) return
          wsRef.current = null
          runtimeRef.current = null
          if (mountedRef.current) {
            setSessionId(null)
            setSessionRuntime(null)
          }
          if (mountedRef.current) {
            setActive(false)
            setEndReason((prev) => prev ?? 'error')
          }
          settle(false)
        }

        ws.onclose = () => {
          if (wsRef.current !== ws) return settle(false)
          wsRef.current = null
          runtimeRef.current = null
          if (mountedRef.current) {
            setSessionId(null)
            setSessionRuntime(null)
          }
          if (mountedRef.current) {
            setActive(false)
            setEndReason((prev) => prev ?? 'closed')
          }
          // Closed before it ever opened (or after ending): a failed session.
          settle(false)
        }
      })
    },
    []
  )

  const ensureSession = useCallback(
    (runtime: RetainedRuntime): Promise<boolean> => {
      if (
        logoutBlockedRef.current ||
        !identityRef.current.loggedIn ||
        !mountedRef.current
      )
        return Promise.resolve(false)
      const existing = wsRef.current
      if (runtimeRef.current && runtimeRef.current !== runtime)
        return Promise.resolve(false)
      if (existing && existing.readyState === WebSocket.OPEN) {
        return Promise.resolve(true)
      }
      // Reuse an in-flight open so concurrent runs share ONE connection.
      if (openingRef.current) return openingRef.current

      runtimeRef.current = runtime
      setSessionRuntime(runtime)
      const pending = openFreshSession(runtime)
      openingRef.current = pending
      const clear = () => {
        if (openingRef.current === pending) {
          openingRef.current = null
          if (!wsRef.current) {
            runtimeRef.current = null
            if (mountedRef.current) setSessionRuntime(null)
          }
        }
      }
      // No active socket (first run, or a previous one ended/closed) => a fresh
      // ticket is minted; a consumed/expired ticket is never reused.
      pending.then(clear, clear)
      return pending
    },
    [openFreshSession]
  )

  /** Open and send as one generation-bound operation. Termination invalidates
   * pending submissions before they can reach a later session. */
  const run = useCallback(
    async (code: string, runtime: RetainedRuntime): Promise<boolean> => {
      const gen = sessionGenRef.current
      const ok = await ensureSession(runtime)
      const ws = wsRef.current
      if (
        !ok ||
        logoutBlockedRef.current ||
        gen !== sessionGenRef.current ||
        !mountedRef.current ||
        !ws ||
        ws.readyState !== WebSocket.OPEN
      )
        return false
      try {
        ws.send(JSON.stringify({ type: 'run', code }))
        return true
      } catch {
        return false
      }
    },
    [ensureSession]
  )

  const terminate = useCallback(() => {
    // Invalidates any in-flight connection so a ticket that resolves later
    // does NOT open a socket; the gen check in openFreshSession does this.
    sessionGenRef.current++
    openingRef.current = null
    const ws = wsRef.current
    wsRef.current = null
    const runtime = runtimeRef.current
    runtimeRef.current = null
    setSessionId(null)
    setSessionRuntime(null)
    // close() also aborts a still-CONNECTING socket.
    if (ws) ws.close()
    setActive(false)
    if (ws) {
      setEndReason('terminated')
      setLogText(
        (prev) =>
          `${prev}\n[${(runtime ?? 'sas').toUpperCase()} session ended: terminated]\n`
      )
    }
  }, [])

  const beginLogout = useCallback(() => {
    if (logoutBlockedRef.current) return false
    logoutBlockedRef.current = true
    terminate()
    return true
  }, [terminate])

  const endLogout = useCallback((success: boolean) => {
    // On failure the authenticated shell remains usable; a subsequent run
    // starts a fresh session. On success wait for the next login to unblock.
    if (success) loginAfterLogoutRef.current = true
    else {
      logoutBlockedRef.current = false
      loginAfterLogoutRef.current = false
    }
  }, [])

  const setRetainOn = useCallback(
    (value: boolean) => {
      if (!value) terminate()
      setRetainOnState(value)
    },
    [terminate]
  )

  const value: RetainedSessionContextValue = {
    available,
    runtimes,
    retainOn,
    setRetainOn,
    active,
    sessionId,
    sessionRuntime,
    logText,
    printText,
    weboutText,
    endReason,
    run,
    terminate,
    beginLogout,
    endLogout,
    isLogoutBlocked,
    ensureSession
  }

  return (
    <RetainedSessionContext.Provider value={value}>
      {children}
    </RetainedSessionContext.Provider>
  )
}

export default RetainedSessionProvider
