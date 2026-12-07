import path from 'path'
import os from 'os'
import {
  createFile,
  deleteFolder,
  generateTimestamp,
  readFile
} from '@sasjs/utils'
import { processProgram } from '../processProgram'
import { Session, SessionState, PreProgramVars } from '../../../types'
import {
  RunTimeType,
  getSessionsFolder,
  generateUniqueFileName
} from '../../../utils'

const preProgramVariables: PreProgramVars = {
  username: 'testUser',
  userId: '1',
  displayName: 'Test User',
  serverUrl: 'http://localhost:5000',
  localServerUrl: 'http://127.0.0.1:5000',
  httpHeaders: []
}

const makeSession = (): Session => {
  const sessionId = generateUniqueFileName(generateTimestamp())
  const sessionFolder = path.join(getSessionsFolder(), sessionId)
  const creationTimeStamp = sessionId.split('-').pop() as string
  const deathTimeStamp = (
    parseInt(creationTimeStamp) +
    15 * 60 * 1000 -
    1000
  ).toString()

  return {
    id: sessionId,
    state: SessionState.running,
    creationTimeStamp,
    deathTimeStamp,
    path: sessionFolder,
    owner: 'testUser'
  }
}

describe('processProgram (SAS runtime)', () => {
  let session: Session
  let logPath: string
  let weboutPath: string
  let headersPath: string
  let tokenFile: string

  beforeAll(() => {
    const root = path.join(
      os.tmpdir(),
      `sasjs-processProgram-spec-${generateTimestamp()}`
    )
    process.sasjsRoot = root
    process.driveLoc = path.join(root, 'drive')
  })

  beforeEach(async () => {
    session = makeSession()
    logPath = path.join(session.path, 'log.log')
    weboutPath = path.join(session.path, 'webout.txt')
    headersPath = path.join(session.path, 'stpsrv_header.txt')
    tokenFile = path.join(session.path, 'reqHeaders.txt')
    await createFile(weboutPath, '')
  })

  afterEach(async () => {
    await deleteFolder(session.path)
  })

  it('resolves instead of hanging when the session fails (e.g. %abort;)', async () => {
    // mirrors the JS/PY/R branch below: a session failure is a normal
    // outcome of running arbitrary user code (like a SAS ERROR: in the
    // log without %abort;), not a server-side/request-shape problem - so
    // processProgram must not throw here, just stop polling. Execution.ts
    // is responsible for turning session.failureReason into a 200 response
    // with the log embedded, the same way it already does for JS/PY/R.
    setTimeout(() => {
      session.state = SessionState.failed
      session.failureReason =
        'ERROR: SAS session terminated. See log for details.'
    }, 100)

    await expect(
      processProgram(
        '%abort;',
        preProgramVariables,
        {},
        session,
        weboutPath,
        headersPath,
        tokenFile,
        RunTimeType.SAS,
        logPath
      )
    ).resolves.toBeUndefined()
  }, 3000)

  it('writes the trusted owner to the actual local SAS program', async () => {
    session.state = SessionState.completed
    await processProgram(
      '%put hello world;',
      preProgramVariables,
      { sys_compute_session_owner: 'forged' },
      session,
      weboutPath,
      headersPath,
      tokenFile,
      RunTimeType.SAS,
      logPath
    )
    const program = await readFile(path.join(session.path, 'code.sas'))
    expect(program).toContain(
      '%let SYS_COMPUTE_SESSION_OWNER=%nrstr(testUser);'
    )
    expect(program).not.toMatch(/^%let sys_compute_session_owner=.*forged/im)
  })

  it('resolves without throwing when the session completes normally', async () => {
    setTimeout(() => {
      session.state = SessionState.completed
    }, 100)

    await expect(
      processProgram(
        '%put hello world;',
        preProgramVariables,
        {},
        session,
        weboutPath,
        headersPath,
        tokenFile,
        RunTimeType.SAS,
        logPath
      )
    ).resolves.toBeUndefined()
  }, 3000)
})
