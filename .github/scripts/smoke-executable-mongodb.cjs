// Run the real pkg executable against a real mongod, including a restart with
// the original browser session. No Jest resolver or driver shim is involved.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const apiRequire = createRequire(
  path.resolve(__dirname, '../../api/package.json')
)
const { MongoMemoryServer } = apiRequire('mongodb-memory-server')
const { MongoClient } = apiRequire('mongodb')

const executable = process.argv[2] && path.resolve(process.argv[2])
if (!executable || !fs.existsSync(executable)) {
  console.error('usage: node smoke-executable-mongodb.cjs <executable>')
  process.exit(1)
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sasjs-pkg-mongo-'))
  let mongo, client, child
  let output = ''
  const stop = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const done = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await done
    clearTimeout(timer)
  }
  try {
    mongo = await MongoMemoryServer.create({
      instance: { dbName: 'packaged_smoke' }
    })
    const uri = mongo.getUri('packaged_smoke')
    client = new MongoClient(uri)
    await client.connect()
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    const env = {
      ...process.env,
      HOME: work,
      SASJS_ROOT: path.join(work, 'root'),
      MODE: 'server',
      DB_TYPE: 'mongodb',
      DB_CONNECT: uri,
      AUTH_PROVIDERS: '',
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD_INITIAL: 'smoke-test-initial-password',
      ADMIN_PASSWORD_RESET: 'NO',
      RUN_TIMES: 'js',
      NODE_PATH: process.execPath,
      HTTP_PORT: String(port),
      NODE_OPTIONS: ''
    }
    for (const key of [
      'NODE_ENV',
      'PORT',
      'HTTPS_PORT',
      'PROTOCOL',
      'DRIVE_LOCATION',
      'LOG_LOCATION'
    ])
      delete env[key]
    const boot = async () => {
      child = spawn(executable, [], {
        cwd: work,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      child.stdout.on('data', (chunk) => {
        output += chunk
      })
      child.stderr.on('data', (chunk) => {
        output += chunk
      })
      child.on('error', (error) => {
        output += String(error)
      })
      const deadline = Date.now() + 90000
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(
            `executable exited: ${child.exitCode}, ${child.signalCode}`
          )
        try {
          const response = await fetch(`${base}/SASjsApi/info`, {
            signal: AbortSignal.timeout(1000)
          })
          if (response.ok) {
            const info = await response.json()
            assert.equal(info.mode, 'server')
            assert.deepEqual(info.runTimes, ['js'])
            return
          }
        } catch (error) {
          if (error instanceof assert.AssertionError) throw error
        }
        await delay(250)
      }
      throw new Error('executable did not become ready')
    }
    const cookies = new Map()
    const request = async (route, options = {}) => {
      const headers = { ...options.headers }
      if (cookies.size)
        headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ')
      const response = await fetch(base + route, {
        ...options,
        headers,
        signal: AbortSignal.timeout(10000)
      })
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';')
        const separator = pair.indexOf('=')
        cookies.set(pair.slice(0, separator), pair.slice(separator + 1))
      }
      const text = await response.text()
      assert.ok(response.ok, `${route} returned ${response.status}: ${text}`)
      return text
    }
    const post = (route, body, method = 'POST') =>
      request(route, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-xsrf-token': decodeURIComponent(cookies.get('XSRF-TOKEN'))
        },
        body: JSON.stringify(body)
      })
    await boot()
    await request('/')
    assert.ok(cookies.get('XSRF-TOKEN'), 'missing CSRF cookie')
    const login = JSON.parse(
      await post('/SASLogon/login', {
        username: 'admin',
        password: 'smoke-test-initial-password'
      })
    )
    assert.equal(login.loggedIn, true)
    assert.ok(cookies.get('connect.sid'), 'missing session cookie')
    await post(
      '/SASjsApi/auth/updatePassword',
      {
        currentPassword: 'smoke-test-initial-password',
        newPassword: 'smoke-test-password-1'
      },
      'PATCH'
    )
    const sessionId = decodeURIComponent(cookies.get('connect.sid'))
      .slice(2)
      .split('.')[0]
    const session = await client
      .db()
      .collection('sessions')
      .findOne({ _id: sessionId })
    assert.ok(session, 'signed-in session not stored in MongoDB')
    assert.equal(JSON.parse(session.session).loggedIn, true)
    await stop()
    await boot()
    const authorization = JSON.parse(
      await post('/SASLogon/authorize', { clientId: 'clientID1' })
    )
    assert.ok(
      authorization.code,
      'original MongoDB session did not authorize after restart'
    )
    console.log(
      'packaged server: MongoDB login and persisted session after restart passed'
    )
  } catch (error) {
    console.error(error)
    console.error(
      '--- executable output ---\n' + output + '\n--- end executable output ---'
    )
    process.exitCode = 1
  } finally {
    await stop()
    if (client) await client.close()
    if (mongo) await mongo.stop()
    fs.rmSync(work, { recursive: true, force: true })
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
