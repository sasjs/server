// Full production Studio in Chromium, with an HTTP/real WebSocket stand-in (not SAS).
// Run: npm run build && node --test scripts/test-retained-session-browser.mjs
// Playwright and ws are installed in ../api; set CHROMIUM_PATH if needed.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { before, after, beforeEach, afterEach, test } from 'node:test'

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const build = path.join(web, 'build')
const requireApi = createRequire(path.join(web, '../api/package.json'))
const { chromium } = requireApi('playwright')
const { WebSocketServer } = requireApi('ws')
const separator = 'SASJS_LOGS_SEPARATOR_163ee17b6ff24f028928972d80a26784'
let server, wss, browser, context, page, origin, ticketFailure, availability
let sessions, executes, tickets, probes, ticketRuntimes

const json = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}
const waitUntil = async (fn, message, ms = 5000) => {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Timed out: ${message}`)
}

before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/SASjsApi/session')
      return json(res, {
        uid: '1000',
        username: 'tester',
        displayName: 'Tester',
        isAdmin: true
      })
    if (url.pathname === '/SASjsApi/info')
      return json(res, {
        mode: 'desktop',
        runTimes: ['sas', 'js', 'py', 'r'],
        retainedSessions: true,
        version: 'test'
      })
    if (url.pathname === '/SASjsApi/info/myAuthorizedRoutes')
      return json(res, { paths: ['/SASjsApi/code/execute'] })
    if (url.pathname === '/SASjsApi/drive/fileTree')
      return json(res, {
        status: 'success',
        tree: { name: 'Drive', relativePath: '', isFolder: true, children: [] }
      })
    if (url.pathname === '/SASjsApi/code/lint') return json(res, [])
    if (
      url.pathname === '/SASjsApi/code/retained-session' &&
      req.method === 'GET'
    ) {
      probes++
      return json(res, {
        available: availability,
        runtimes: { sas: availability, js: availability }
      })
    }
    if (
      url.pathname === '/SASjsApi/code/retained-session' &&
      req.method === 'POST'
    ) {
      tickets++
      let body = ''
      for await (const chunk of req) body += chunk
      ticketRuntimes.push(body ? JSON.parse(body).runtime : undefined)
      return ticketFailure
        ? json(res, { error: 'denied' }, 403)
        : json(res, { ticket: 'fixture-ticket' })
    }
    if (url.pathname === '/SASjsApi/code/execute') {
      let body = ''
      for await (const chunk of req) body += chunk
      executes.push(JSON.parse(body))
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end(
        `JS_ONE_SHOT_OUTPUT\n${separator}\nJS_ONE_SHOT_LOG\n${separator}`
      )
    }
    if (url.pathname.startsWith('/SASjsApi/'))
      return json(res, { error: url.pathname }, 404)
    const name =
      url.pathname === '/' ||
      url.pathname === '/studio' ||
      url.pathname === '/settings'
        ? 'index.html'
        : url.pathname.slice(1)
    const file = path.resolve(build, name)
    if (!file.startsWith(build + path.sep)) {
      res.writeHead(403)
      return res.end()
    }
    try {
      const data = await readFile(file)
      res.writeHead(200, {
        'content-type':
          {
            '.html': 'text/html',
            '.js': 'application/javascript',
            '.css': 'text/css',
            '.ttf': 'font/ttf',
            '.json': 'application/json'
          }[path.extname(file)] || 'application/octet-stream'
      })
      res.end(data)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
  })
  wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost')
    if (
      url.pathname !== '/SASjsApi/code/session' ||
      url.searchParams.get('ticket') !== 'fixture-ticket'
    )
      return socket.destroy()
    wss.handleUpgrade(req, socket, head, (ws) =>
      wss.emit('connection', ws, req)
    )
  })
  wss.on('connection', (ws) => {
    const session = { ws, runs: [], closed: false, state: '' }
    sessions.push(session)
    ws.on('close', () => {
      session.closed = true
    })
    ws.send(JSON.stringify({ type: 'ready' }))
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      session.runs.push(frame)
      if (frame.code.includes('%let saved=alpha;')) session.state = 'alpha'
      // Delay frames so the log tab has mounted with an empty stream.
      const count = session.runs.length
      setTimeout(() => {
        if (ws.readyState !== ws.OPEN) return
        for (const [type, text] of [
          ['log', `LOG_${count}_STATE_${session.state}\n`],
          ['out', `OUT_${count}_STATE_${session.state}\n`],
          ['print', `LISTING_${count}_STATE_${session.state}\n`]
        ])
          ws.send(JSON.stringify({ type, text }))
      }, 300)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  })
})

after(async () => {
  await browser?.close()
  wss?.clients.forEach((ws) => ws.terminate())
  await new Promise((r) => wss?.close(r))
  await new Promise((r) => server?.close(r))
})
beforeEach(async () => {
  sessions = []
  executes = []
  tickets = 0
  ticketRuntimes = []
  probes = 0
  ticketFailure = false
  availability = true
  context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  page = await context.newPage()
  await page.goto(`${origin}/studio`)
  await page
    .getByRole('switch', { name: 'Retain session' })
    .waitFor({ timeout: 30000 })
})
afterEach(async () => {
  await context?.close()
})

const tab = (name) =>
  page.getByRole('tab').filter({ hasText: new RegExp(`^${name}$`, 'i') })
const enterCode = async (code) => {
  await tab('Code').click()
  const editor = page.locator('.monaco-editor textarea.inputarea').first()
  await editor.focus()
  await page.waitForFunction(
    () =>
      document.activeElement ===
      document.querySelector('.monaco-editor textarea.inputarea'),
    null,
    { timeout: 5000 }
  )
  await page.keyboard.press('Control+A')
  if (code) {
    await page.keyboard.insertText(code)
    await page.waitForFunction(
      (expected) => {
        const lines = document.querySelector('.monaco-editor .view-lines')
        return Boolean(
          lines && lines.textContent?.replace(/\u00a0/g, ' ') === expected
        )
      },
      code,
      { timeout: 5000 }
    )
  }
}
const start = async (code = '%let saved=alpha;') => {
  await page.getByRole('switch', { name: 'Retain session' }).check()
  await enterCode(code)
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions.length === 1 && sessions[0].runs.length === 1,
    'first websocket run'
  )
}
const visibleText = async (text) =>
  page
    .getByText(text, { exact: false })
    .first()
    .waitFor({ state: 'visible', timeout: 5000 })

test('runs preserve one stand-in session and append webout and listing across submissions', async () => {
  await start()
  assert.deepEqual(sessions[0].runs[0], {
    type: 'run',
    code: '%let saved=alpha;'
  })
  // Submit again before waiting on rendering, so a broken live log cannot mask
  // the transport, persistent state, listing or webout assertions.
  await enterCode('%put &saved;')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(() => sessions[0].runs.length === 2, 'second websocket run')
  assert.equal(sessions.length, 1)
  assert.equal(tickets, 1)
  assert.deepEqual(sessions[0].runs[1], { type: 'run', code: '%put &saved;' })
  await tab('Webout').click()
  await visibleText('OUT_1_STATE_alpha')
  await visibleText('OUT_2_STATE_alpha')
  await tab('print').click()
  await visibleText('LISTING_1_STATE_alpha')
  await visibleText('LISTING_2_STATE_alpha')
  assert.equal(executes.length, 0)
})

test('delayed first log frame is visible without leaving the live log tab', async () => {
  await start()
  await visibleText('LOG_1_STATE_alpha')
  await enterCode('%put &saved;')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(() => sessions[0].runs.length === 2, 'second websocket run')
  await visibleText('LOG_2_STATE_alpha')
  await visibleText('LOG_1_STATE_alpha')
})

test('new session retains earlier streams and its end reason', async () => {
  await start()
  await visibleText('LOG_1_STATE_alpha')
  sessions[0].ws.send(JSON.stringify({ type: 'ended', reason: 'idle' }))
  await visibleText('SAS session ended: idle')
  await waitUntil(() => sessions[0].closed, 'ended socket closed')
  await enterCode('%put SECOND;')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions.length === 2 && sessions[1].runs.length === 1,
    'second session'
  )
  await visibleText('LOG_1_STATE_alpha')
  await visibleText('SAS session ended: idle')
  await visibleText('new session')
  await tab('Webout').click()
  await visibleText('OUT_1_STATE_alpha')
  await tab('print').click()
  await visibleText('LISTING_1_STATE_alpha')
})

test('streaming log follows bottom but respects scrolling up', async () => {
  await start()
  const send = (text) =>
    sessions[0].ws.send(JSON.stringify({ type: 'log', text }))
  send(Array.from({ length: 200 }, (_, i) => `FIRST_LINE_${i}\n`).join(''))
  await visibleText('FIRST_LINE_199')
  const log = page.locator('#log')
  const metrics = () =>
    log.evaluate((el) => ({
      top: el.scrollTop,
      height: el.scrollHeight,
      client: el.clientHeight
    }))
  let m = await metrics()
  assert.ok(m.height > m.client, 'log has its own scrollable viewport')
  assert.ok(m.height - m.client - m.top < 3, 'log follows latest output')
  await log.evaluate((el) => {
    el.scrollTop = 0
    el.dispatchEvent(new Event('scroll'))
  })
  send('MORE_WHILE_READING\n'.repeat(30))
  await visibleText('MORE_WHILE_READING')
  m = await metrics()
  assert.equal(m.top, 0, 'user scrolling up pauses follow')
  await log.evaluate((el) => {
    el.scrollTop = el.scrollHeight
    el.dispatchEvent(new Event('scroll'))
  })
  send('FOLLOW_RESUMED\n'.repeat(30))
  await visibleText('FOLLOW_RESUMED')
  m = await metrics()
  assert.ok(
    m.height - m.client - m.top < 3,
    'returning to bottom resumes follow'
  )
})

test('logout closes the retained socket before the logout request completes', async () => {
  await start()
  await page.route('**/SASLogon/logout', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2500))
    await route.fulfill({ status: 200, body: '' })
  })
  await page.getByText('Tester', { exact: true }).first().click()
  await page.getByRole('button', { name: 'Logout' }).click()
  await waitUntil(
    () => sessions[0].closed,
    'logout immediately closes socket',
    1500
  )
})

test('logout blocks new retained submissions until its request completes', async () => {
  await start()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let seen = false
  await page.route('**/SASLogon/logout', async (route) => {
    seen = true
    await gate
    await route.fulfill({ status: 200, body: '' })
  })
  try {
    await page.getByText('Tester', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Logout' }).click()
    await waitUntil(
      () => seen && sessions[0].closed,
      'logout pending and socket closed'
    )
    await enterCode('%put MUST_NOT_RUN;')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await page.waitForTimeout(700)
    assert.equal(tickets, 1, 'no new ticket during logout')
    assert.equal(sessions.length, 1, 'no new socket during logout')
    assert.equal(executes.length, 0, 'no HTTP fallback during logout')
    await page.getByRole('switch', { name: 'Retain session' }).uncheck()
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await page.waitForTimeout(300)
    assert.equal(
      executes.length,
      0,
      'switching retain off cannot bypass logout'
    )
  } finally {
    release()
  }
})

test('logout invalidates a pending ticket and failure permits a fresh run', async () => {
  let releaseTicket, releaseLogout
  const ticketGate = new Promise((resolve) => {
    releaseTicket = resolve
  })
  const logoutGate = new Promise((resolve) => {
    releaseLogout = resolve
  })
  let ticketSeen = false,
    logoutSeen = false
  await page.route('**/SASjsApi/code/retained-session', async (route) => {
    if (route.request().method() !== 'POST' || ticketSeen)
      return route.continue()
    ticketSeen = true
    await ticketGate
    await route.fulfill({ json: { ticket: 'fixture-ticket' } })
  })
  await page.route('**/SASLogon/logout', async (route) => {
    logoutSeen = true
    await logoutGate
    await route.fulfill({ status: 500, body: 'failed' })
  })
  try {
    await page.getByRole('switch', { name: 'Retain session' }).check()
    await enterCode('%put PENDING;')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await waitUntil(() => ticketSeen, 'ticket held')
    await page.getByText('Tester', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Logout' }).click()
    await waitUntil(() => logoutSeen, 'logout held')
    releaseTicket()
    await page.waitForTimeout(500)
    assert.equal(sessions.length, 0, 'pending ticket must not connect')
    await enterCode('%put BLOCKED;')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await page.waitForTimeout(300)
    assert.equal(sessions.length, 0)
    assert.equal(tickets, 0)
    assert.equal(executes.length, 0)
    releaseLogout()
    await visibleText('Logout failed')
    await enterCode('%put AFTER_FAILURE;')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await waitUntil(
      () => sessions.length === 1 && sessions[0].runs.length === 1,
      'run after failed logout'
    )
    assert.deepEqual(sessions[0].runs, [
      { type: 'run', code: '%put AFTER_FAILURE;' }
    ])
  } finally {
    releaseTicket()
    releaseLogout()
  }
})

test('startup edit survives Studio remount while host discovery is delayed', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  await page.route('**/SASjsApi/info', async (route) => {
    await gate
    await route.fulfill({ json: { mode: 'desktop', runTimes: [] } })
  })
  await page.evaluate(() => localStorage.clear())
  try {
    await page.goto(`${origin}/studio`)
    await page
      .locator('.monaco-editor textarea.inputarea')
      .first()
      .waitFor({ timeout: 30000 })
    await enterCode('PENDING_DISCOVERY_DRAFT')
    page.on('dialog', (dialog) => dialog.accept())
    await page.getByRole('tab', { name: 'Home', exact: true }).click()
    await page.getByRole('tab', { name: 'Studio', exact: true }).click()
    await page
      .getByText('PENDING_DISCOVERY_DRAFT', { exact: false })
      .first()
      .waitFor({ timeout: 5000 })
  } finally {
    release()
  }
})

test('stale initial session cannot replace a newer login', async () => {
  let release,
    seen = false
  const gate = new Promise((resolve) => {
    release = resolve
  })
  await page.route('**/SASjsApi/info', (route) =>
    route.fulfill({ json: { mode: 'server', runTimes: [] } })
  )
  await page.route('**/SASjsApi/session', async (route) => {
    seen = true
    await gate
    await route.fulfill({
      json: { uid: 'alice-id', username: 'alice', displayName: 'Alice' }
    })
  })
  await page.route('**/SASLogon/login', (route) =>
    route.fulfill({
      json: {
        loggedIn: true,
        user: { uid: 'bob-id', username: 'bob', displayName: 'Bob' }
      }
    })
  )
  await page.evaluate(() => {
    localStorage.clear()
  })
  try {
    await page.goto(`${origin}/studio`)
    await waitUntil(() => seen, 'session request held')
    await page.getByLabel('Username').fill('bob')
    await page.getByLabel('Password').fill('password')
    await page.getByRole('button', { name: 'Submit' }).click()
    await page.getByText('Bob', { exact: true }).first().waitFor()
    release()
    await page.waitForTimeout(500)
    await page.getByRole('tab', { name: 'Studio', exact: true }).click()
    await page
      .locator('.monaco-editor textarea.inputarea')
      .first()
      .waitFor({ timeout: 30000 })
    assert.equal(
      (await page.getByText('Bob', { exact: true }).count()) > 0,
      true
    )
  } finally {
    release()
  }
})

test('successful logout allows a later login to start a new retained session', async () => {
  await start()
  await page.route('**/SASLogon/logout', (route) =>
    route.fulfill({ status: 200, body: '' })
  )
  await page.route('**/SASLogon/login', (route) =>
    route.fulfill({
      json: {
        loggedIn: true,
        user: {
          uid: 'user1',
          username: 'tester',
          displayName: 'Tester',
          isAdmin: true
        }
      }
    })
  )
  await page.getByText('Tester', { exact: true }).first().click()
  await page.getByRole('button', { name: 'Logout' }).click()
  await page.getByLabel('Username').fill('tester')
  await page.getByLabel('Password').fill('password')
  await page.getByRole('button', { name: 'Submit' }).click()
  await page.getByRole('tab', { name: 'Studio', exact: true }).click()
  await page
    .getByRole('switch', { name: 'Retain session' })
    .waitFor({ timeout: 30000 })
  await page.getByRole('switch', { name: 'Retain session' }).check()
  await enterCode('%put AFTER_LOGIN;')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions.length === 2 && sessions[1].runs.length === 1,
    'run after login'
  )
  assert.deepEqual(sessions[1].runs, [
    { type: 'run', code: '%put AFTER_LOGIN;' }
  ])
})

test('header Terminate closes the websocket after navigating away from Studio', async () => {
  await start()
  await page.getByRole('tab', { name: 'Home', exact: true }).click()
  await page.getByRole('button', { name: 'Terminate session' }).click()
  await waitUntil(
    () => sessions[0].closed,
    'server observed nav terminate close'
  )
  assert.equal(
    await page.getByRole('button', { name: 'Terminate session' }).count(),
    0
  )
})

test('closing the tab closes its websocket', async () => {
  await start()
  await page.close()
  await waitUntil(() => sessions[0].closed, 'server observed tab close')
})

test('switching Retain off closes the websocket', async () => {
  await start()
  await tab('Code').click()
  await page.getByRole('switch', { name: 'Retain session' }).uncheck()
  await waitUntil(() => sessions[0].closed, 'server observed toggle-off close')
})

test('unavailable capability hides Retain even when SAS is offered', async () => {
  availability = false
  probes = 0
  const another = await browser.newContext({
    viewport: { width: 1400, height: 900 }
  })
  try {
    const p = await another.newPage()
    await p.goto(`${origin}/studio`)
    await p
      .locator('.monaco-editor textarea.inputarea')
      .first()
      .waitFor({ timeout: 30000 })
    await waitUntil(() => probes > 0, 'availability GET')
    await p.waitForTimeout(300)
    assert.equal(
      await p.getByRole('switch', { name: 'Retain session' }).count(),
      0
    )
    assert.equal(tickets, 0)
  } finally {
    await another.close()
  }
})

test('ticket refusal is explicit and never runs via HTTP', async () => {
  ticketFailure = true
  await page.getByRole('switch', { name: 'Retain session' }).check()
  await enterCode('%put should_not_run;')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await visibleText('Your code was NOT run')
  // Give any accidentally scheduled fallback a chance to reach the server.
  await page.waitForTimeout(300)
  assert.equal(tickets, 1)
  assert.equal(sessions.length, 0)
  assert.equal(executes.length, 0)
})

test('returning to Studio restores the live JS runtime without replacing the session', async () => {
  await page.locator('#run-time-select').click()
  await page.getByRole('option', { name: 'js', exact: true }).click()
  await start('globalThis.saved = 42')
  await page.getByRole('tab', { name: 'Home', exact: true }).click()
  assert.equal(sessions[0].closed, false)
  await page.getByRole('tab', { name: 'Studio', exact: true }).click()
  await tab('Code').click()
  try {
    await page.locator('#run-time-select').waitFor({ timeout: 10000 })
  } catch (error) {
    throw new Error(
      `${error}\n${await page.locator('body').innerText()}\n${page.url()}`
    )
  }
  assert.equal(await page.locator('#run-time-select').innerText(), 'js')
  await visibleText('JS interactive REPL live')
  assert.equal(
    await page.getByRole('switch', { name: 'Retain session' }).isChecked(),
    true
  )
  await enterCode('console.log(saved)')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions[0].runs.length === 2,
    'run on original JS socket'
  )
  assert.equal(sessions[0].closed, false)
  assert.equal(sessions.length, 1)
  assert.deepEqual(ticketRuntimes, ['js'])
  assert.equal(executes.length, 0)
  await tab('Code').click()
  await page.locator('#run-time-select').click()
  await page.getByRole('option', { name: 'sas', exact: true }).click()
  await waitUntil(() => sessions[0].closed, 'user switch closes JS socket')
})

test('a JS-only host never runs an unsupported Python file as JavaScript', async () => {
  await page.route('**/SASjsApi/info', (route) =>
    route.fulfill({
      json: {
        mode: 'desktop',
        runTimes: ['js'],
        retainedSessions: true,
        version: 'test'
      }
    })
  )
  await page.route('**/SASjsApi/drive/file?**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: 'print("python")'
    })
  )
  await page.goto(`${origin}/studio?filePath=%2Ftest.py`)
  const editor = page.locator('.monaco-editor textarea.inputarea').first()
  await editor.waitFor({ timeout: 30000 })
  await editor.focus()
  await page.keyboard.press('Control+Enter')
  await page.waitForTimeout(400)
  assert.equal(
    executes.length,
    0,
    'keyboard shortcut must not execute unsupported code'
  )
  assert.equal(tickets, 0)
  assert.equal(
    await page.getByRole('button', { name: 'RUN', exact: true }).count(),
    0
  )
})

test('opening a folder preserves the live JS session and opening a SAS file switches it', async () => {
  await page.route('**/SASjsApi/drive/fileTree**', (route) => {
    const folder = new URL(route.request().url()).searchParams.get(
      '_folderPath'
    )
    const children =
      !folder || folder === '/'
        ? [
            {
              name: 'work',
              relativePath: '/work',
              isFolder: true,
              children: []
            },
            {
              name: 'first.js',
              relativePath: '/first.js',
              isFolder: false,
              children: []
            },
            {
              name: 'notes.txt',
              relativePath: '/notes.txt',
              isFolder: false,
              children: []
            },
            {
              name: 'next.sas',
              relativePath: '/next.sas',
              isFolder: false,
              children: []
            }
          ]
        : []
    return route.fulfill({
      json: {
        status: 'success',
        tree: {
          name: folder === '/work' ? 'work' : 'Drive',
          relativePath: folder === '/work' ? '/work' : '',
          isFolder: true,
          children
        }
      }
    })
  })
  await page.route('**/SASjsApi/drive/file?**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/plain', body: '' })
  )
  await page.goto(`${origin}/studio?filePath=%2Ffirst.js`)
  await page
    .getByRole('switch', { name: 'Retain session' })
    .waitFor({ timeout: 30000 })
  await start('globalThis.saved = 42')
  await page
    .getByRole('treeitem', { name: 'notes.txt', exact: true })
    .locator('.MuiTreeItem-content')
    .click()
  await page.waitForURL(/notes.txt/)
  await page.waitForTimeout(400)
  assert.equal(
    sessions[0].closed,
    false,
    'non-program file must not close JS session'
  )
  await page
    .getByRole('treeitem', { name: 'work', exact: true })
    .locator('.MuiTreeItem-content')
    .click()
  await page.waitForURL(/folderPath/)
  await page.waitForTimeout(300)
  assert.equal(
    sessions[0].closed,
    false,
    'folder navigation must not close the session'
  )
  await page
    .getByRole('treeitem', { name: 'first.js', exact: true })
    .locator('.MuiTreeItem-content')
    .click()
  await page.getByRole('button', { name: 'RUN' }).waitFor({ timeout: 5000 })
  await visibleText('JS interactive REPL live')
  await enterCode('console.log(saved)')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions[0].runs.length === 2,
    'run on original JS socket'
  )
  assert.equal(sessions.length, 1)
  await page
    .getByRole('treeitem', { name: 'next.sas', exact: true })
    .locator('.MuiTreeItem-content')
    .click()
  await waitUntil(() => sessions[0].closed, 'opening SAS closes JS session')
  await enterCode('%put SAS;')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions.length === 2 && sessions[1].runs.length === 1,
    'new SAS session'
  )
  assert.deepEqual(ticketRuntimes, ['js', 'sas'])
})

test('header cancels a pending ticket and its delayed submission never executes', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let seen = false
  await page.route('**/SASjsApi/code/retained-session', async (route) => {
    if (route.request().method() !== 'POST' || seen) return route.continue()
    seen = true
    await gate
    await route.fulfill({ json: { ticket: 'fixture-ticket' } })
  })
  try {
    await page.getByRole('switch', { name: 'Retain session' }).check()
    await enterCode('%put NEVER_RUN;')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await waitUntil(() => seen, 'ticket held')
    await page.getByRole('tab', { name: 'Home', exact: true }).click()
    await page
      .getByRole('button', { name: 'Terminate session' })
      .click({ timeout: 3000 })
    await page.getByRole('tab', { name: 'Studio', exact: true }).click()
    await page
      .getByRole('switch', { name: 'Retain session' })
      .waitFor({ timeout: 30000 })
    await enterCode('%put NEW_SESSION;')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await waitUntil(
      () => sessions.length === 1 && sessions[0].runs.length === 1,
      'new submission after cancellation'
    )
    release()
    await page.waitForTimeout(500)
    assert.equal(sessions.length, 1)
    assert.deepEqual(sessions[0].runs, [
      { type: 'run', code: '%put NEW_SESSION;' }
    ])
    assert.equal(executes.length, 0)
    await page.getByRole('button', { name: 'Terminate session' }).click()
    assert.equal(
      await page.getByRole('button', { name: 'Terminate session' }).count(),
      0
    )
  } finally {
    release()
  }
})

test('late host info never opens or creates a default over a typed untitled buffer', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let infoSeen = false
  let creates = 0
  await page.route('**/SASjsApi/info', async (route) => {
    infoSeen = true
    await gate
    await route.fulfill({
      json: { mode: 'desktop', runTimes: ['sas'], version: 'test' }
    })
  })
  await page.route('**/SASjsApi/drive/file**', (route) => {
    if (route.request().url().includes('/fileTree')) return route.continue()
    if (route.request().method() === 'POST') creates++
    return route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: 'DEFAULT CONTENT'
    })
  })
  try {
    await page.evaluate(() => localStorage.clear())
    await page.goto(`${origin}/studio`)
    await waitUntil(() => infoSeen, 'held host info')
    await page
      .locator('.monaco-editor textarea.inputarea')
      .first()
      .waitFor({ timeout: 30000 })
    await enterCode('%put UNSAVED_STARTUP;')
    release()
    await page.waitForTimeout(1500)
    assert.match(
      await page.locator('.monaco-editor').first().innerText(),
      /UNSAVED_STARTUP/
    )
    assert.equal(new URL(page.url()).searchParams.has('filePath'), false)
    assert.equal(creates, 0, 'must not create a default after editing starts')
  } finally {
    release()
  }
})

test('editing while default drive listing is pending cancels the default creation', async () => {
  let releaseInfo, releaseListing
  const infoGate = new Promise((resolve) => {
    releaseInfo = resolve
  })
  const listingGate = new Promise((resolve) => {
    releaseListing = resolve
  })
  let listingSeen = false,
    creates = 0
  await page.route('**/SASjsApi/info', async (route) => {
    await infoGate
    await route.fulfill({
      json: { mode: 'desktop', runTimes: ['sas'], version: 'test' }
    })
  })
  await page.route('**/SASjsApi/drive/fileTree**', async (route) => {
    const folder = new URL(route.request().url()).searchParams.get(
      '_folderPath'
    )
    if (folder && folder !== '/') {
      listingSeen = true
      await listingGate
    }
    await route.fulfill({
      json: {
        status: 'success',
        tree: { name: 'Drive', relativePath: '', isFolder: true, children: [] }
      }
    })
  })
  await page.route('**/SASjsApi/drive/file**', (route) => {
    if (route.request().url().includes('/fileTree')) return route.fallback()
    if (route.request().method() === 'POST') creates++
    return route.fulfill({ status: 200, body: 'DEFAULT' })
  })
  try {
    await page.evaluate(() => localStorage.clear())
    await page.goto(`${origin}/studio`)
    await page
      .locator('.monaco-editor textarea.inputarea')
      .first()
      .waitFor({ timeout: 30000 })
    releaseInfo()
    await waitUntil(() => listingSeen, 'default folder listing held')
    await enterCode('%put DURING_LISTING;')
    releaseListing()
    await page.waitForTimeout(600)
    assert.equal(creates, 0)
    assert.equal(new URL(page.url()).searchParams.has('filePath'), false)
    assert.match(
      await page.locator('.monaco-editor').first().innerText(),
      /DURING_LISTING/
    )
  } finally {
    releaseInfo()
    releaseListing()
  }
})

test('browser untitled draft survives startup and Save As clears it', async () => {
  await page.evaluate(() => {
    localStorage.clear()
    localStorage.setItem('fileContent', '%put RESTORED;')
  })
  let saved = ''
  await page.route('**/SASjsApi/drive/file**', async (route) => {
    if (route.request().url().includes('/fileTree')) return route.continue()
    if (route.request().method() === 'POST')
      saved = route.request().postData() || ''
    return route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: '%put RESTORED;'
    })
  })
  await page.goto(`${origin}/studio`)
  await page
    .locator('.monaco-editor textarea.inputarea')
    .first()
    .waitFor({ timeout: 30000 })
  await page.waitForTimeout(800)
  assert.match(
    await page.locator('.monaco-editor').first().innerText(),
    /RESTORED/
  )
  assert.equal(new URL(page.url()).searchParams.has('filePath'), false)
  await page.keyboard.press('Control+s')
  await page.getByLabel('File Path').fill('/saved.sas')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Save', exact: true })
    .click()
  await page.waitForURL(/saved.sas/)
  assert.match(saved, /RESTORED/)
  assert.equal(
    await page.evaluate(() => localStorage.getItem('fileContent')),
    null
  )
})

test('unavailable draft storage does not stop editing or Save As', async () => {
  await page.route('**/SASjsApi/info', (route) =>
    route.fulfill({ json: { mode: 'desktop', runTimes: [] } })
  )
  let saved = ''
  await page.route('**/SASjsApi/drive/file**', (route) => {
    if (route.request().url().includes('/fileTree')) return route.fallback()
    if (route.request().method() === 'POST')
      saved = route.request().postData() || ''
    return route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: 'SAVED'
    })
  })
  await page.evaluate(() => localStorage.clear())
  await page.addInitScript(() => {
    for (const method of ['getItem', 'setItem', 'removeItem']) {
      const original = Storage.prototype[method]
      Storage.prototype[method] = function (key, ...args) {
        if (key === 'fileContent')
          throw new DOMException('blocked', 'SecurityError')
        return original.call(this, key, ...args)
      }
    }
  })
  await page.goto(`${origin}/studio`)
  await page
    .locator('.monaco-editor textarea.inputarea')
    .first()
    .waitFor({ timeout: 10000 })
  await enterCode('STORAGE_BLOCKED_CONTENT')
  await page.keyboard.press('Control+s')
  await page.getByLabel('File Path').fill('/saved.sas')
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Save', exact: true })
    .click()
  await waitUntil(() => saved !== '', 'Save As with unavailable storage')
  assert.match(saved, /STORAGE_BLOCKED_CONTENT/)
  await page.waitForURL(/saved\.sas/)
  await visibleText('File saved!')
})

test('clearing an untitled buffer does not restore stale browser text', async () => {
  await page.route('**/SASjsApi/info', (route) =>
    route.fulfill({ json: { mode: 'desktop', runTimes: [] } })
  )
  await page.evaluate(() => localStorage.clear())
  await page.goto(`${origin}/studio`)
  await page.locator('.monaco-editor textarea.inputarea').first().waitFor()
  await enterCode('CLEAR_THIS_BUFFER')
  await page.waitForFunction(
    () => localStorage.getItem('fileContent') === 'CLEAR_THIS_BUFFER'
  )
  await enterCode('')
  await page.keyboard.press('Backspace')
  await page.reload()
  await page.locator('.monaco-editor textarea.inputarea').first().waitFor()
  assert.doesNotMatch(
    await page.locator('.monaco-editor').first().innerText(),
    /CLEAR_THIS_BUFFER/
  )
})

test('Save writes edits to the open drive file', async () => {
  let saved = ''
  await page.route('**/SASjsApi/drive/file**', async (route) => {
    if (route.request().url().includes('/fileTree')) return route.fallback()
    if (route.request().method() === 'PATCH')
      saved = route.request().postData() || ''
    return route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: 'original'
    })
  })
  await page.goto(`${origin}/studio?filePath=%2Fexisting.sas`)
  await page.getByText('original', { exact: false }).first().waitFor()
  await enterCode('%put SAVED_EDIT;')
  await page.keyboard.press('Control+s')
  await waitUntil(() => saved !== '', 'existing file PATCH')
  assert.match(saved, /SAVED_EDIT/)
  assert.match(saved, /\/existing\.sas/)
  await visibleText('File saved!')
})

test('JS-only fresh Studio default supports running code', async () => {
  await page.route('**/SASjsApi/info', (route) =>
    route.fulfill({
      json: {
        mode: 'desktop',
        runTimes: ['js'],
        retainedSessions: true,
        version: 'test'
      }
    })
  )
  await page.route('**/SASjsApi/drive/file**', (route) => {
    if (route.request().url().includes('/fileTree')) return route.continue()
    return route.fulfill({ status: 200, contentType: 'text/plain', body: '' })
  })
  await page.evaluate(() => localStorage.clear())
  await page.goto(`${origin}/studio`)
  await page
    .locator('.monaco-editor textarea.inputarea')
    .first()
    .waitFor({ timeout: 30000 })
  await page
    .locator('button')
    .filter({ hasText: /^RUN$/ })
    .waitFor({ timeout: 4000 })
  await enterCode('console.log(42)')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(() => executes.length === 1, 'JS default one-shot execution')
  assert.equal(executes[0].runTime, 'js')
})

for (const runtime of ['py', 'r']) {
  test(`${runtime}-only Studio explains one-shot execution`, async () => {
    await page.route('**/SASjsApi/info', (route) =>
      route.fulfill({
        json: {
          mode: 'desktop',
          runTimes: [runtime],
          retainedSessions: false,
          version: 'test'
        }
      })
    )
    await page.route('**/SASjsApi/code/retained-session', (route) =>
      route.fulfill({
        json: { available: false, runtimes: { sas: false, js: false } }
      })
    )
    await page.route('**/SASjsApi/drive/file?**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/plain', body: '' })
    )
    await page.goto(`${origin}/studio?filePath=%2Ftest.${runtime}`)
    await visibleText('Retain is off')
    await visibleText('one-shot')
    await enterCode('print(42)')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await waitUntil(() => executes.length === 1, 'one-shot execution')
    assert.equal(executes[0].runTime, runtime)
  })
}

test('retained JS opens a JS session and switching runtime ends it', async () => {
  await page.locator('#run-time-select').click()
  await page.getByRole('option', { name: 'js', exact: true }).click()
  await page.getByRole('switch', { name: 'Retain session' }).check()
  await enterCode('let answer = 42')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions.length === 1 && sessions[0].runs.length === 1,
    'JS retained run'
  )
  assert.deepEqual(ticketRuntimes, ['js'])
  assert.equal(executes.length, 0)
  assert.equal(await page.getByRole('tab', { name: 'Webout' }).count(), 0)
  assert.equal(await page.getByRole('tab', { name: 'print' }).count(), 0)
  await tab('Code').click()
  await page.locator('#run-time-select').click()
  await page.getByRole('option', { name: 'sas', exact: true }).click()
  await waitUntil(() => sessions[0].closed, 'runtime switch closes JS session')
  await enterCode('%put SAS;')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(
    () => sessions.length === 2 && sessions[1].runs.length === 1,
    'SAS retained run'
  )
  assert.deepEqual(ticketRuntimes, ['js', 'sas'])
  assert.equal(executes.length, 0)
  assert.equal(await page.getByRole('tab', { name: 'Webout' }).count(), 1)
  assert.equal(await page.getByRole('tab', { name: 'print' }).count(), 1)
})

for (const runtime of ['py', 'r']) {
  test(`switching to ${runtime} explicitly disables Retain and runs one-shot`, async () => {
    await start()
    await tab('Code').click()
    await page.locator('#run-time-select').click()
    await page.getByRole('option', { name: runtime, exact: true }).click()
    await waitUntil(
      () => sessions[0].closed,
      'unsupported runtime closes session'
    )
    await visibleText('Retain is off')
    await visibleText('one-shot')
    await enterCode('print(42)')
    await page.locator('button').filter({ hasText: /^RUN$/ }).click()
    await waitUntil(() => executes.length === 1, 'one-shot POST')
    assert.equal(executes[0].runTime, runtime)
    await visibleText('JS_ONE_SHOT_OUTPUT')
    await tab('Code').click()
    await page.locator('#run-time-select').click()
    await page.getByRole('option', { name: 'sas', exact: true }).click()
    assert.equal(
      await page.getByRole('switch', { name: 'Retain session' }).isChecked(),
      false
    )
    assert.equal(sessions.length, 1)
  })
}

test('JS execution displays one-shot output when Retain is off', async () => {
  await page.locator('#run-time-select').click()
  await page.getByRole('option', { name: 'js', exact: true }).click()
  await enterCode('console.log("js")')
  await page.locator('button').filter({ hasText: /^RUN$/ }).click()
  await waitUntil(() => executes.length === 1, 'JS one-shot POST')
  assert.equal(executes[0].runTime, 'js')
  await visibleText('JS_ONE_SHOT_OUTPUT')
  assert.equal(sessions.length, 0)
})
