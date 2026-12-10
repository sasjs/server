import { Express } from 'express'
import { createServer as createHttpServer, Server } from 'http'
import { createServer as createHttpsServer } from 'https'

import { getCertificates } from './utils/getCertificates'
import { ListenerConfig } from './utils/resolveListeners'
import { RetainedSessionSockets } from './retainedSessions'

/** How long in-flight requests get to finish before their sockets are dropped. */
const SHUTDOWN_CEILING_MS = 5000

export interface RunningListeners {
  servers: Server[]
  /** What to log, e.g. `https on *:443, http on 127.0.0.1:5000`. */
  description: string
  /** Stops accepting connections, drains retained sessions and closes HTTP. */
  close: () => Promise<void>
}

/**
 * Mounts the same express app on every enabled listener.
 *
 * One app, not one per listener: routes, authentication, CSRF protection and
 * sessions are identical by construction, which is the property a second app
 * would have to be kept in step with by hand.
 *
 * A bind failure rejects rather than being logged and ignored, so the caller can
 * stop the process: half a server - TLS up and plain HTTP absent, or the reverse -
 * is worse than not starting, because the client that used the missing listener
 * gets a connection refused far from the line that explains it.
 */
export const listen = async (
  app: Express,
  config: ListenerConfig
): Promise<RunningListeners> => {
  const servers: Server[] = []
  const listening: string[] = []
  let retainedSockets: RetainedSessionSockets | undefined

  const bind = (
    server: Server,
    variable: string,
    port: number,
    address?: string
  ) =>
    new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening)
        reject(
          new Error(`${variable} could not bind port ${port}: ${error.message}`)
        )
      }

      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }

      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, address)
    })

  /**
   * Stop listeners synchronously before yielding, so a keep-alive connection
   * cannot upgrade into a new retained session during shutdown. Drain retained
   * children alongside HTTP requests; only HTTP is subject to the ceiling.
   */
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (closing) return closing

    const closed = servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeIdleConnections?.()
        })
    )
    // drain() must mark the socket manager as stopping before its first await.
    const retained = retainedSockets?.drain() ?? Promise.resolve()

    // Start the HTTP ceiling independently of retained teardown.
    let timer: NodeJS.Timeout | undefined
    const ceiling = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        servers.forEach((server) => server.closeAllConnections?.())
        resolve()
      }, SHUTDOWN_CEILING_MS)
    })
    const retainedResult = retained.then(
      () => undefined,
      (error: unknown) => ({ error })
    )
    const httpClosed = Promise.race([Promise.all(closed), ceiling]).finally(
      () => {
        if (timer) clearTimeout(timer)
      }
    )
    closing = (async () => {
      // Wait for HTTP even when retained teardown rejects, so callers can still
      // drain regular sessions started by in-flight requests.
      const [, result] = await Promise.all([httpClosed, retainedResult])
      if (result) throw result.error
    })()
    return closing
  }

  try {
    if (config.httpsPort) {
      const { key, cert, ca } = await getCertificates()

      const httpsServer = createHttpsServer({ key, cert, ca }, app)

      await bind(
        httpsServer,
        'HTTPS_PORT',
        config.httpsPort,
        config.httpsBindAddress
      )

      servers.push(httpsServer)
      listening.push(
        `https on ${config.httpsBindAddress ?? '*'}:${config.httpsPort}`
      )
    }

    if (config.httpPort) {
      const httpServer = createHttpServer(app)

      await bind(
        httpServer,
        'HTTP_PORT',
        config.httpPort,
        config.httpBindAddress
      )

      servers.push(httpServer)
      listening.push(`http on ${config.httpBindAddress}:${config.httpPort}`)
    }
  } catch (error) {
    // await: the listener that did bind holds a socket, and the caller exits on
    // the rejection, so an unawaited close would race the process teardown
    await close()
    throw error
  }

  // The upgrade handler has to sit on every listener that was actually bound,
  // so a retained session reaches the same server whether the client used the
  // plain or the TLS port. Built after the binds, so a failed listener cannot
  // leave a manager behind.
  retainedSockets = new RetainedSessionSockets(servers)

  return {
    servers,
    description: listening.join(', '),
    close
  }
}
