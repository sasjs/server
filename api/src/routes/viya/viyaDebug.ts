import { ModeType } from '../../utils'

/**
 * Viya's `_DEBUG`, as the emulated job tiers read it.
 *
 * On Viya the parameter is a number of bit flags (128 the log, 2 timing, 1 the
 * fields, 2048 trace) or a comma-separated list of the keywords for them:
 * `_debug=log`, `_debug=fields,log,time,trace`. Either way the job receives it
 * as a macro variable, which is text. See "Debugging" in the SAS Job Execution
 * Web Application User's Guide.
 *
 * These helpers only decide what a value is. Each tier decides what to do with
 * it, because the tiers answer differently: the web tier returns a debug page,
 * while JES and Compute keep the log beside the job whatever was asked.
 */
// spaces and tabs only: a line break is not part of any debug value
const KEYWORD_LIST = /^[ \t]*[A-Za-z]+([ \t]*,[ \t]*[A-Za-z]+)*[ \t]*$/

/** One keyword, or several separated by commas - letters only, so not a number. */
export const isViyaDebugKeywords = (value: unknown): value is string =>
  typeof value === 'string' && KEYWORD_LIST.test(value)

/** Whether a keyword list names `log`, in any case. A number is not a list. */
export const viyaDebugWantsLog = (value: unknown): boolean =>
  isViyaDebugKeywords(value) &&
  value.split(',').some((keyword) => keyword.trim().toLowerCase() === 'log')

/**
 * The `_debug` a JES or Compute job is handed.
 *
 * A level is a number, as it always was here; a keyword list is the text the
 * caller sent, unchanged; nothing sent is 0. Anything else has no value, and the
 * caller refuses the job rather than guess at one.
 */
export const viyaJobDebugValue = (
  value: unknown
): string | number | undefined => {
  if (value === undefined || value === null || value === '') return 0
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  if (/^\d+$/.test(value)) return Number(value)

  return isViyaDebugKeywords(value) ? value : undefined
}

/**
 * Whether the web tier (`POST /SASJobExecution/`) refuses a `_debug` value.
 *
 * It answers three things: no debug (absent, empty or 0), the debug page for
 * 131, and a keyword list. A list naming `log` gets the same debug page as 131;
 * a list without it runs as a plain request, because the page is the only debug
 * output this mock produces. The page exists on a desktop only, so asking for
 * the log anywhere else is refused however it is spelled. Every other level
 * stays refused: 128 and 2048 have forms of their own that are not emulated.
 */
export const viyaWebDebugRefused = (value: unknown): boolean => {
  if (typeof value !== 'string') return true
  if (value === '' || value === '0') return false

  const desktop = process.env.MODE === ModeType.Desktop
  if (value === '131') return !desktop
  if (!isViyaDebugKeywords(value)) return true

  return viyaDebugWantsLog(value) && !desktop
}
