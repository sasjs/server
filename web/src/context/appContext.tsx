import {
  createContext,
  Dispatch,
  SetStateAction,
  useState,
  useEffect,
  useCallback,
  useRef,
  ReactNode
} from 'react'
import axios from 'axios'

import { rememberSignIn } from '../utils/recent'

export enum ModeType {
  Server = 'server',
  Desktop = 'desktop'
}

export enum RunTimeType {
  SAS = 'sas',
  JS = 'js',
  PY = 'py',
  R = 'r'
}

interface AppContextProps {
  checkingSession: boolean
  loggedIn: boolean
  setLoggedIn?: Dispatch<SetStateAction<boolean>>
  needsToUpdatePassword: boolean
  setNeedsToUpdatePassword?: Dispatch<SetStateAction<boolean>>
  userId?: string
  setUserId?: Dispatch<SetStateAction<string | undefined>>
  username: string
  setUsername?: Dispatch<SetStateAction<string>>
  displayName: string
  setDisplayName?: Dispatch<SetStateAction<string>>
  isAdmin: boolean
  setIsAdmin?: Dispatch<SetStateAction<boolean>>
  mode: ModeType
  modeLoaded: boolean
  runTimes: RunTimeType[]
  /**
   * External auth providers configured on the server, and the display name of
   * the OIDC provider when there is one. Both come from the public
   * /SASjsApi/info response; oidcProviderName is undefined unless OIDC is
   * configured, and drives the single sign-on button on the login screen.
   */
  authProviders: string[]
  oidcProviderName?: string
  /**
   * Whether the server accepts password sign-in for local accounts. False
   * hides the password form: the server refuses those attempts outright, so
   * offering the form would only invite a refusal.
   */
  localLoginEnabled: boolean
  /**
   * The release that produced the running server, as `v3.2.2 (4a26a3d)`, from
   * the same /SASjsApi/info response. Shown as a version stamp on every
   * screen, so a screenshot or a support report names the build without anyone
   * having to find it - empty until the answer arrives, and empty against a
   * server old enough not to report it.
   */
  version: string
  /**
   * The routes this caller may use, from
   * `GET /SASjsApi/info/myAuthorizedRoutes`. Empty until the answer arrives,
   * and empty for a caller the server grants nothing - which is what keeps the
   * Studio tab away from someone who cannot run code.
   */
  authorizedRoutes: string[]
  /**
   * Whether the list above has been answered for the current session. It is
   * false while the answer is in flight, which is not the same as "not
   * permitted" - a route that redirects on an empty list would bounce a deep
   * link to the home screen before the server had been asked.
   */
  authorizedRoutesLoaded: boolean
  /**
   * Whether the server admits a route for this caller. The list IS the gate's
   * answer, so the interface asks the same question the server answers rather
   * than re-deriving the rules and drifting from them.
   */
  isAuthorizedFor: (route: string) => boolean
  logout?: () => Promise<boolean>
}

export const AppContext = createContext<AppContextProps>({
  checkingSession: false,
  loggedIn: false,
  needsToUpdatePassword: false,
  userId: '',
  username: '',
  displayName: '',
  isAdmin: false,
  mode: ModeType.Server,
  modeLoaded: false,
  runTimes: [],
  authProviders: [],
  localLoginEnabled: true,
  version: '',
  authorizedRoutes: [],
  authorizedRoutesLoaded: false,
  isAuthorizedFor: () => false
})

/**
 * The session payload, as far as the SPA needs it, or null when the response
 * is not a session.
 *
 * Only a JSON object carrying a username is accepted. The route can be
 * answered by something other than the app: on Cloudron the platform's login
 * wall sits in front of every path except the health check, and an
 * unauthenticated poll of /SASjsApi/session is answered with a redirect to the
 * login page and a 200 text/html body. Axios resolves on that, so taking the
 * body on trust renders the authenticated shell - tabs, home page and all -
 * for a user who has no session, with an empty username and no way to sign in.
 */
export const readSession = (
  data: unknown
): {
  uid?: string
  username: string
  displayName: string
  isAdmin: boolean
  needsToUpdatePassword: boolean
} | null => {
  if (typeof data !== 'object' || data === null) return null

  const session = data as { [key: string]: unknown }

  if (typeof session.username !== 'string' || !session.username.trim())
    return null

  return {
    uid: typeof session.uid === 'string' ? session.uid : undefined,
    username: session.username,
    displayName:
      typeof session.displayName === 'string'
        ? session.displayName
        : session.username,
    isAdmin: session.isAdmin === true,
    needsToUpdatePassword: session.needsToUpdatePassword === true
  }
}

/**
 * Wait, when there is one, for the browser host to be ready to answer.
 *
 * A mock site's API is a service worker that registers while the page is
 * already running, and the loader it ships promises `window.__sasjsMockReady`
 * for exactly this - "apps can await __sasjsMockReady before calling the
 * backend" (see `host/boot.js` in sasjs/cli's mock build). Nothing here asked,
 * so on a first visit - the only visit a demonstration reliably gets - `/info`
 * and `/SASjsApi/session` went out before anything could answer them, and the
 * page rendered with no version and no run times: the dashboard's Version line
 * read "development build" and its Run times "none reported". A reload worked,
 * because by then the worker was in control, which is how it went unnoticed.
 *
 * Everywhere else there is no such promise, and this resolves at once. A host
 * that fails to start resolves too: the requests then fail on their own terms,
 * which is the behaviour this replaced.
 */
const hostReady = (): Promise<unknown> => {
  const ready = (window as { __sasjsMockReady?: unknown }).__sasjsMockReady

  return ready instanceof Promise ? ready.catch(() => {}) : Promise.resolve()
}

const AppContextProvider = (props: { children: ReactNode }) => {
  const { children } = props
  const [checkingSession, setCheckingSession] = useState(false)
  const [loggedIn, setLoggedInState] = useState(false)
  // Invalidate the initial session response as soon as a newer auth action wins.
  const sessionEpoch = useRef(0)
  const setLoggedIn: Dispatch<SetStateAction<boolean>> = useCallback(
    (value) => {
      sessionEpoch.current++
      setCheckingSession(false)
      setLoggedInState(value)
    },
    []
  )
  const [needsToUpdatePassword, setNeedsToUpdatePassword] = useState(false)
  const [userId, setUserId] = useState<string>()
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [isAdmin, setIsAdmin] = useState(false)
  const [mode, setMode] = useState(ModeType.Server)
  const [modeLoaded, setModeLoaded] = useState(false)
  const [runTimes, setRunTimes] = useState<RunTimeType[]>([])
  const [authProviders, setAuthProviders] = useState<string[]>([])
  const [oidcProviderName, setOidcProviderName] = useState<string>()
  // Defaults to true so a server that does not report the flag keeps the
  // password form rather than hiding the only way in.
  const [localLoginEnabled, setLocalLoginEnabled] = useState(true)
  const [version, setVersion] = useState('')
  const [authorizedRoutes, setAuthorizedRoutes] = useState<string[]>([])
  const [authorizedRoutesLoaded, setAuthorizedRoutesLoaded] = useState(false)

  const isAuthorizedFor = useCallback(
    (route: string) => authorizedRoutes.indexOf(route) > -1,
    [authorizedRoutes]
  )

  useEffect(() => {
    setCheckingSession(true)
    const epoch = sessionEpoch.current
    let cancelled = false
    const current = () => !cancelled && sessionEpoch.current === epoch

    /**
     * The signed-out state, plus the CSRF cookie the login POST is checked
     * against. The cookie arrives as a `Set-Cookie` header on this GET and the
     * browser stores it, so nothing here has to read the page body.
     */
    const handleSignedOut = () => {
      if (!current()) return
      setCheckingSession(false)
      setLoggedInState(false)
      setUserId(undefined)
      setUsername('')
      setDisplayName('')
      setIsAdmin(false)
      setNeedsToUpdatePassword(false)

      // Refreshes the XSRF-TOKEN cookie, which expires after a day; axios
      // echoes it as the X-XSRF-TOKEN header on the login POST.
      axios.get('/').catch(() => {})
    }

    // Everything below is the first read of the host, so it waits for a browser
    // host to be listening: one that has not claimed the page yet answers these
    // from the static site, and a page built from a 404 has nothing to say about
    // the version, the run times or the session.
    hostReady().then(() => {
      axios
        .get('/SASjsApi/session')
        .then((res) => readSession(res.data))
        .then((session) => {
          if (!current()) return
          // Anything that is not a session - a login page served by a proxy in
          // front of the app, an empty body - leaves the user signed out, so the
          // login screen (and with it the provider's sign-in button) is shown.
          if (!session) return handleSignedOut()

          setCheckingSession(false)
          setUserId(session.uid)
          setUsername(session.username)
          setDisplayName(session.displayName)
          setIsAdmin(session.isAdmin)
          setLoggedInState(true)
          setNeedsToUpdatePassword(session.needsToUpdatePassword)
        })
        .catch(handleSignedOut)

      axios
        .get('/SASjsApi/info')
        .then((res) => res.data)
        .then((data: any) => {
          if (data.mode === ModeType.Server || data.mode === ModeType.Desktop) {
            setMode(data.mode)
            setModeLoaded(true)
          }
          setRunTimes(Array.isArray(data.runTimes) ? data.runTimes : [])
          setAuthProviders(data.authProviders ?? [])
          setOidcProviderName(data.oidcProviderName)
          setLocalLoginEnabled(data.localLoginEnabled !== false)
          setVersion(typeof data.version === 'string' ? data.version : '')
        })
        .catch(() => {})
    })
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * What the server will admit for this caller, refetched whenever the session
   * changes - a sign-in from the login screen sets loggedIn, and a logout
   * clears it.
   *
   * A failure, or a signed-out state, leaves the list empty. Empty hides the
   * permissioned entries, which is the safe direction: the alternative is
   * offering an entry that answers 401.
   */
  /**
   * Records a sign-in once per browser tab session.
   *
   * The list keeps this and the previous entry, and the dashboard shows the
   * previous one - a single value written at login would always read "now".
   * sessionStorage rather than a state flag so a reload counts as the same
   * session and does not push an entry every time the page is refreshed.
   */
  useEffect(() => {
    if (!loggedIn || !username) return

    const flag = `sasjs-signin-recorded:${username.trim().toLowerCase()}`

    try {
      if (sessionStorage.getItem(flag)) return
      sessionStorage.setItem(flag, '1')
    } catch {
      // Storage unavailable: record it anyway, a duplicate entry is harmless.
    }

    rememberSignIn(username)
  }, [loggedIn, username])

  useEffect(() => {
    let current = true
    if (!loggedIn) {
      setAuthorizedRoutes([])
      setAuthorizedRoutesLoaded(false)
      return () => {
        current = false
      }
    }

    setAuthorizedRoutes([])
    setAuthorizedRoutesLoaded(false)

    axios
      .get('/SASjsApi/info/myAuthorizedRoutes')
      .then((res) => {
        if (current) setAuthorizedRoutes(res.data?.paths ?? [])
      })
      .catch(() => {
        if (current) setAuthorizedRoutes([])
      })
      .finally(() => {
        if (current) setAuthorizedRoutesLoaded(true)
      })
    return () => {
      current = false
    }
  }, [loggedIn, userId, username])

  const logout = useCallback(async (): Promise<boolean> => {
    const epoch = ++sessionEpoch.current
    setCheckingSession(false)
    try {
      await axios.get('/SASLogon/logout')
      if (sessionEpoch.current !== epoch) return false
      setLoggedInState(false)
      setUserId(undefined)
      setUsername('')
      setDisplayName('')
      setIsAdmin(false)
      return true
    } catch {
      return false
    }
  }, [])

  return (
    <AppContext.Provider
      value={{
        checkingSession,
        loggedIn,
        setLoggedIn,
        needsToUpdatePassword,
        setNeedsToUpdatePassword,
        userId,
        setUserId,
        username,
        setUsername,
        displayName,
        setDisplayName,
        isAdmin,
        setIsAdmin,
        mode,
        modeLoaded,
        runTimes,
        authProviders,
        oidcProviderName,
        localLoginEnabled,
        version,
        authorizedRoutes,
        authorizedRoutesLoaded,
        isAuthorizedFor,
        logout
      }}
    >
      {children}
    </AppContext.Provider>
  )
}

export default AppContextProvider
