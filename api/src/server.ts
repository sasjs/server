#!/usr/bin/env node
// first, and deliberately: it installs the fatal guards as a side effect, before
// ./app and its dependency graph initialise (see the module's own note)
import './fatalGuards'
import { warmFormatEngine } from './utils/formatEngine'

import { Express } from 'express'
import appPromise from './app'
import { listen } from './listen'
import { resolveListeners } from './utils'
import { retainedSessionStore } from './retainedSessions'

/**
 * Ends every session the server is holding, so a stop does not orphan their
 * processes.
 *
 * Controllers are created lazily, on the first request for their runtime, so one
 * that was never used has no session pool and nothing to stop. `sasviya` sessions
 * run on the Viya server and are not represented here at all.
 *
 * Both are drained together rather than in turn: three pooled SAS sessions must
 * not cost three graces.
 */
const drainSessions = async () => {
  const controllers = [
    process.sessionController,
    process.sasSessionController,
    retainedSessionStore
  ].filter(Boolean) as { drain: () => Promise<void> }[]

  // Do not exit early if one controller fails while another still has children.
  const results = await Promise.allSettled(
    controllers.map((controller) =>
      Promise.resolve().then(() => controller.drain())
    )
  )
  const failure = results.find((result) => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
}

appPromise.then(async (app: Express) => {
  const { config, errors, warnings } = resolveListeners(process.env)

  warnings.forEach((warning: string) =>
    process.logger.warn(`[server] ${warning}`)
  )

  if (!config) {
    errors.forEach((error: string) => process.logger.error(`[server] ${error}`))
    process.logger.error(
      '[server] refusing to start: no usable listener configuration'
    )
    process.exit(1)
  }

  let listeners

  try {
    listeners = await listen(app, config)
  } catch (error: any) {
    process.logger.error(`[server] ${error?.message ?? error}`)
    process.exit(1)
  }

  process.logger.info(`⚡️[server]: listening: ${listeners.description}`)

  // After the listeners, deliberately: the formatter's engine is ~25 ms of module
  // graph that nothing needs until the first format request, so it is warmed while
  // the server is already answering rather than in front of its first impression.
  void warmFormatEngine()

  let stopping = false
  const stop = async (signal: string) => {
    if (stopping) return
    stopping = true
    process.logger.info(`[server] ${signal} received, closing listeners`)

    try {
      // Close starts retained-session draining immediately, while allowing in-flight
      // HTTP requests to finish. Only then drain the regular session controllers:
      // those requests may still create work that would otherwise be missed.
      try {
        await listeners.close()
      } finally {
        await drainSessions()
      }
    } catch (error: any) {
      process.logger.error(
        '[server] draining sessions failed',
        error?.message ?? error
      )
    } finally {
      // whatever the drain did, the stop is over: leaving the process up for the
      // supervisor to SIGKILL would orphan exactly what the drain just ended
      process.exit(0)
    }
  }

  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
})
