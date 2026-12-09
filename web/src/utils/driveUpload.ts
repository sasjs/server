/**
 * Uploading files from the reader's machine into a folder on SASjs Drive.
 *
 * The drive's write route creates a file and refuses one that is already there
 * (`409`, "File already exists."), and `PATCH` replaces an existing file but
 * refuses a path with nothing at it (`404`). So an upload of a folder's worth of
 * files is two steps: POST each one, and ask about the ones the drive says it
 * already has before replacing them.
 *
 * That is what this module is, with the network call injected. The orchestration
 * is the part worth testing - how many requests a conflicting name costs, what a
 * refusal does to the rest of the batch - and a fake `request` makes it testable
 * without a browser or a server. The component that renders the button supplies
 * the real one (`uploadRequest` below, built on the app's axios instance).
 *
 * A batch is sequential on purpose. A folder of a hundred files sent in parallel
 * would put a hundred bodies in flight through one browser connection pool and
 * one drive, and the first refusal would leave the rest running with nowhere to
 * report: one at a time, the outcome names every file.
 *
 * Nothing here imports axios: the request is a parameter, so the real one lives
 * with the component that renders the button (`fileUpload.tsx`) and this module
 * stays a pure function of its inputs - which is what lets the tests in
 * `scripts/test-drive-upload.mjs` run without a browser, a server or installed
 * packages.
 */

/** The status the drive answers a create with when the name is already taken. */
export const FILE_EXISTS = 409

/** One local file: what the browser gives us, and what the request needs. */
export interface LocalFile {
  name: string
}

/** A write of `file` to `path`: create it, or replace what is there. */
export type UploadRequest = (
  path: string,
  file: unknown,
  method: 'POST' | 'PATCH'
) => Promise<void>

/** What a batch did, in the caller's terms. */
export interface UploadOutcome {
  /** Files the drive did not have, written. */
  created: string[]
  /** Files the drive already had, left untouched - the caller decides. */
  conflicts: string[]
  /** Files that could not be written, with the reason the drive gave. */
  refused: { path: string; reason: string }[]
}

/**
 * Where a file lands: the folder's path plus the file's own name.
 *
 * The name is the browser's `File.name`, which never carries a directory - a
 * dragged folder arrives as its files - and the folder is a drive path already,
 * so the only joining rule needed is "exactly one slash between them". The drive
 * root is the empty path (or `/`, on the browser host), which is why the leading
 * slash is added rather than preserved.
 */
export const uploadPathFor = (folderPath: string, fileName: string): string =>
  `/${[folderPath.replace(/^\/+|\/+$/g, ''), fileName.replace(/^\/+/, '')]
    .filter(Boolean)
    .join('/')}`

/** The status a refusal carries, if it carried one. */
export const statusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } })?.response?.status

/**
 * What a failed write should say.
 *
 * The drive sends its refusals as plain text - "Invalid file extension", "Can't
 * put file outside drive" - so that is read as it is. A request that never got
 * an answer is not a refusal and must not be dressed as one: it says what went
 * wrong instead, because "the server said no" would send the reader looking for
 * a rule that was never applied.
 */
export const refusalText = (error: unknown): string => {
  const body = (error as { response?: { data?: unknown } })?.response?.data

  if (typeof body === 'string' && body.trim()) return body.trim()

  if (body && typeof body === 'object') {
    const message = (body as { message?: unknown }).message

    if (typeof message === 'string' && message.trim()) return message.trim()
  }

  return error instanceof Error && error.message
    ? error.message
    : 'The upload did not reach the server.'
}

/**
 * Writes `files` into `folderPath`, creating only what is not there.
 *
 * A name the drive already holds is a CONFLICT, not a failure: replacing it is
 * the reader's decision, and taking it here would overwrite a file they cannot
 * see from the dialog. Everything else - a blocked extension, a path outside the
 * drive, a network fault - is a refusal, and the batch carries on so one bad
 * file does not abandon the rest.
 */
export const uploadFiles = async (
  folderPath: string,
  files: LocalFile[],
  request: UploadRequest
): Promise<UploadOutcome> => {
  const outcome: UploadOutcome = { created: [], conflicts: [], refused: [] }

  for (const file of files) {
    const path = uploadPathFor(folderPath, file.name)

    try {
      await request(path, file, 'POST')
      outcome.created.push(path)
    } catch (error) {
      if (statusOf(error) === FILE_EXISTS) {
        outcome.conflicts.push(path)

        continue
      }

      outcome.refused.push({ path, reason: refusalText(error) })
    }
  }

  return outcome
}

/**
 * Replaces the files the drive already had, after the reader agreed to it.
 *
 * A path that has gone since the conflict was reported answers `404`; that is
 * not a failure to retry but a file somebody else removed, and it is reported
 * the way any other refusal is so the reader is not told a file was replaced
 * when it was created from nothing or not written at all.
 */
export const replaceFiles = async (
  conflicts: string[],
  files: LocalFile[],
  request: UploadRequest
): Promise<Pick<UploadOutcome, 'created' | 'refused'>> => {
  // keyed by name, because a conflict is a path in a folder while the file is
  // known by the name the browser gave it - and the folder is the caller's, not
  // this function's
  const byName = new Map(files.map((file) => [file.name, file]))
  const outcome: Pick<UploadOutcome, 'created' | 'refused'> = {
    created: [],
    refused: []
  }

  for (const path of conflicts) {
    const name = path.split('/').pop() ?? ''

    // the batch that produced the conflict carried the file; a path with no file
    // behind it would be a bug in the caller rather than a drive answer
    const file = byName.get(name)

    if (!file) {
      outcome.refused.push({ path, reason: 'The file was not in this upload.' })

      continue
    }

    try {
      await request(path, file, 'PATCH')
      outcome.created.push(path)
    } catch (error) {
      outcome.refused.push({ path, reason: refusalText(error) })
    }
  }

  return outcome
}

/**
 * What the reader is told once a batch is over.
 *
 * Written as a sentence rather than a count because the two halves matter
 * differently: what landed is success, and every file that did not is a reason.
 * A notice that said "Uploaded" over a batch that dropped a blocked `.exe` would
 * leave the reader believing a file is on the drive when it is not.
 *
 * At most three kept files and three refusals are named; the rest are counted,
 * so a large batch does not fill the screen with its own notice.
 */
export const describeUpload = (
  outcome: UploadOutcome
): { message: string; failed: boolean } => {
  const files = (count: number) => `${count} file${count === 1 ? '' : 's'}`
  const written = outcome.created.length
  const refused = outcome.refused

  const landed = written ? `${files(written)} uploaded.` : ''
  const kept = outcome.conflicts
    .slice(0, 3)
    .map((path) => `"${path.split('/').pop()}" was kept.`)

  if (outcome.conflicts.length > 3)
    kept.push(`and ${outcome.conflicts.length - 3} more kept.`)

  if (!refused.length)
    return {
      message:
        [landed, ...kept].filter(Boolean).join(' ') || 'Nothing to upload.',
      failed: false
    }

  const reasons = refused
    .slice(0, 3)
    .map(
      (refusal) =>
        `"${refusal.path.split('/').pop()}" was not written: ${refusal.reason}`
    )

  if (refused.length > 3) reasons.push(`and ${refused.length - 3} more.`)

  return {
    message: [landed, ...kept, reasons.join(' ')].filter(Boolean).join(' '),
    failed: true
  }
}
