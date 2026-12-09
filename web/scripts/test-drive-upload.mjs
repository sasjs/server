/**
 * Asserts the upload flow: where a file lands, what a duplicate costs, and what
 * the reader is told.
 *
 * The drive's write routes decide most of this - `POST` refuses an existing file
 * with 409, `PATCH` replaces one - so the contract a fake `request` imitates is
 * the real one. That makes the orchestration testable without a browser, a
 * server or a drive, and it is the part worth pinning: how many requests a
 * conflicting name costs, and whether one refusal abandons the rest of a batch.
 *
 * Run with `npm run test:driveupload`.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

import { tsResolverHooks } from './node-ts-resolver.mjs'

registerHooks(tsResolverHooks)

const {
  FILE_EXISTS,
  describeUpload,
  refusalText,
  replaceFiles,
  statusOf,
  uploadFiles,
  uploadPathFor
} = await import('../src/utils/driveUpload.ts')

let checks = 0
const check = (label, fn) => {
  fn()
  checks += 1
}

/** A refusal shaped like axios's: a status and the drive's plain-text body. */
const refusal = (status, data) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data }
  })

/** A request that answers from a script, recording what it was asked to do. */
const recorder = (answer = () => undefined) => {
  const calls = []
  const request = async (path, file, method) => {
    calls.push({ path, name: file.name, method })

    return answer(path, file, method)
  }

  return { request, calls }
}

const local = (...names) => names.map((name) => ({ name }))

// --- where a file lands -------------------------------------------------------

check('a file lands in the folder at its own name', () =>
  assert.equal(uploadPathFor('/Public/logs', 'run.sas'), '/Public/logs/run.sas')
)

check('the drive root has one slash, not two and not none', () => {
  assert.equal(uploadPathFor('', 'run.sas'), '/run.sas')
  assert.equal(uploadPathFor('/', 'run.sas'), '/run.sas')
})

check('a trailing slash on the folder is not doubled', () =>
  assert.equal(
    uploadPathFor('/Public/logs/', 'run.sas'),
    '/Public/logs/run.sas'
  )
)

check('a folder given without a leading slash still makes a drive path', () =>
  assert.equal(uploadPathFor('Public/logs', 'run.sas'), '/Public/logs/run.sas')
)

check('a name with no folder at all lands at the root', () =>
  assert.equal(uploadPathFor('', 'readme.md'), '/readme.md')
)

// --- the create phase ---------------------------------------------------------

{
  const { request, calls } = recorder()
  const outcome = await uploadFiles('/Public', local('a.sas', 'b.sas'), request)

  check('a batch creates every file and reports each path', () => {
    assert.deepEqual(outcome, {
      created: ['/Public/a.sas', '/Public/b.sas'],
      conflicts: [],
      refused: []
    })
    assert.deepEqual(
      calls.map((call) => call.method),
      ['POST', 'POST']
    )
  })
}

{
  // 409 is the drive saying "I have this one already", which is a question for
  // the reader rather than a failure of the batch
  const { request, calls } = recorder((path) => {
    if (path === '/Public/existing.sas')
      throw refusal(FILE_EXISTS, 'File already exists.')
  })
  const outcome = await uploadFiles(
    '/Public',
    local('existing.sas', 'fresh.sas'),
    request
  )

  check('an existing name is a conflict, and the batch carries on', () => {
    assert.deepEqual(outcome.conflicts, ['/Public/existing.sas'])
    assert.deepEqual(outcome.created, ['/Public/fresh.sas'])
    assert.deepEqual(outcome.refused, [])
    assert.equal(calls.length, 2)
    // nothing is replaced without being asked about
    assert.ok(calls.every((call) => call.method === 'POST'))
  })
}

{
  const { request, calls } = recorder((path) => {
    if (path === '/Public/virus.exe')
      throw refusal(400, 'Invalid file extension')
  })
  const outcome = await uploadFiles(
    '/Public',
    local('virus.exe', 'good.sas'),
    request
  )

  check(
    'a refusal is reported with the drive’s own words, and does not stop the batch',
    () => {
      assert.deepEqual(outcome.refused, [
        { path: '/Public/virus.exe', reason: 'Invalid file extension' }
      ])
      assert.deepEqual(outcome.created, ['/Public/good.sas'])
      assert.equal(calls.length, 2)
    }
  )
}

{
  // a request that never reached the server is not a refusal, and must not be
  // dressed as one - "the server said no" would send the reader hunting a rule
  const { request } = recorder(() => {
    throw new Error('Network Error')
  })
  const outcome = await uploadFiles('/Public', local('a.sas'), request)

  check('a request that got no answer says so', () =>
    assert.deepEqual(outcome.refused, [
      { path: '/Public/a.sas', reason: 'Network Error' }
    ])
  )
}

// --- the replace phase --------------------------------------------------------

{
  const { request, calls } = recorder()
  const files = local('existing.sas', 'other.sas')
  const replaced = await replaceFiles(['/Public/existing.sas'], files, request)

  check('a conflict is replaced with PATCH, and only that file', () => {
    assert.deepEqual(replaced, {
      created: ['/Public/existing.sas'],
      refused: []
    })
    assert.deepEqual(calls, [
      { path: '/Public/existing.sas', name: 'existing.sas', method: 'PATCH' }
    ])
  })
}

{
  const { request } = recorder(() => {
    throw refusal(404, "File doesn't exist")
  })
  const replaced = await replaceFiles(
    ['/Public/gone.sas'],
    local('gone.sas'),
    request
  )

  check('a file removed between the question and the answer is a refusal', () =>
    assert.deepEqual(replaced.refused, [
      { path: '/Public/gone.sas', reason: "File doesn't exist" }
    ])
  )
}

{
  const { request } = recorder()
  const replaced = await replaceFiles(['/Public/unknown.sas'], local(), request)

  check('a conflict with no file behind it is refused, not sent', () => {
    assert.equal(replaced.created.length, 0)
    assert.equal(replaced.refused.length, 1)
  })
}

// --- reading a refusal --------------------------------------------------------

check('the drive’s plain-text refusal is read as it is', () =>
  assert.equal(
    refusalText(refusal(400, "Can't put file outside drive")),
    "Can't put file outside drive"
  )
)

check('an object body is read for its message', () =>
  assert.equal(refusalText(refusal(400, { message: 'Bad path' })), 'Bad path')
)

check('an answered request reports its own message', () =>
  assert.equal(
    refusalText(new Error('timeout of 0ms exceeded')),
    'timeout of 0ms exceeded'
  )
)

check('an error that says nothing gets a sentence that does', () =>
  assert.equal(refusalText({}), 'The upload did not reach the server.')
)

check('a status is read when it is there and undefined when it is not', () => {
  assert.equal(statusOf(refusal(409, 'File already exists.')), 409)
  assert.equal(statusOf(new Error('Network Error')), undefined)
})

// --- what the reader is told --------------------------------------------------

check('one file, one sentence, singular', () =>
  assert.deepEqual(
    describeUpload({ created: ['/a.sas'], conflicts: [], refused: [] }),
    {
      message: '1 file uploaded.',
      failed: false
    }
  )
)

check('several files are counted in the plural', () =>
  assert.deepEqual(
    describeUpload({
      created: ['/a.sas', '/b.sas'],
      conflicts: [],
      refused: []
    }),
    { message: '2 files uploaded.', failed: false }
  )
)

check('more than three kept conflicts are counted rather than listed', () => {
  const said = describeUpload({
    created: [],
    conflicts: ['/a.sas', '/b.sas', '/c.sas', '/d.sas'],
    refused: []
  })
  assert.equal(
    said.message,
    '"a.sas" was kept. "b.sas" was kept. "c.sas" was kept. and 1 more kept.'
  )
  assert.equal(said.failed, false)
})

check('a mixed batch names kept files and refusals beside uploads', () =>
  assert.deepEqual(
    describeUpload({
      created: ['/dir/new.sas'],
      conflicts: ['/dir/old.sas'],
      refused: [{ path: '/dir/no.exe', reason: 'Invalid file extension' }]
    }),
    {
      message:
        '1 file uploaded. "old.sas" was kept. "no.exe" was not written: Invalid file extension',
      failed: true
    }
  )
)

check('kept conflicts are named when nothing was uploaded', () =>
  assert.deepEqual(
    describeUpload({
      created: [],
      conflicts: ['/dir/old.sas', '/dir/other.sas'],
      refused: []
    }),
    { message: '"old.sas" was kept. "other.sas" was kept.', failed: false }
  )
)

check('a refusal is named beside what landed', () =>
  assert.deepEqual(
    describeUpload({
      created: ['/a.sas'],
      conflicts: [],
      refused: [{ path: '/dir/virus.exe', reason: 'Invalid file extension' }]
    }),
    {
      message:
        '1 file uploaded. "virus.exe" was not written: Invalid file extension',
      failed: true
    }
  )
)

check('a batch where nothing landed does not claim anything did', () => {
  const said = describeUpload({
    created: [],
    conflicts: [],
    refused: [{ path: '/a.sas', reason: 'Network Error' }]
  })

  assert.equal(said.failed, true)
  assert.ok(!said.message.includes('uploaded'), said.message)
})

check('more than three refusals are counted rather than listed', () => {
  const refused = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
    path: `/${name}.sas`,
    reason: 'nope'
  }))
  const said = describeUpload({ created: [], conflicts: [], refused })

  assert.ok(said.message.includes('and 2 more.'), said.message)
  assert.ok(!said.message.includes('"e.sas"'), said.message)
})

console.log(`drive upload: ${checks} checks passed`)
