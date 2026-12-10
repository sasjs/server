// Verify the actual provider uses the separate development API origin for BOTH
// ticket and websocket, not the origin serving the page. Run:
// node --test scripts/test-retained-session-dev-browser.mjs
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import webpack from 'webpack'

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const apiRequire = createRequire(path.join(web, '../api/package.json'))
const { chromium } = apiRequire('playwright')
const { WebSocketServer } = apiRequire('ws')

test('development provider connects to configured API host, not page host', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'retained-dev-'))
  let api, site, wss, browser, compiler
  const runs = []
  let tickets = 0,
    wrongUpgrades = 0,
    xsrf,
    untrustedXsrf,
    holdTicket = false,
    heldResponse,
    closed = 0,
    connections = 0,
    untrustedPosts = 0
  try {
    api = createServer((req, res) => {
      res.setHeader(
        'Access-Control-Allow-Origin',
        `http://localhost:${site.address().port}`
      )
      res.setHeader('Access-Control-Allow-Credentials', 'true')
      res.setHeader(
        'Access-Control-Allow-Headers',
        'content-type, x-xsrf-token'
      )
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        return res.end()
      }
      if (
        req.method === 'GET' &&
        req.url === '/SASjsApi/code/retained-session'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ available: true }))
      }
      if (
        req.method === 'POST' &&
        req.url === '/SASjsApi/code/retained-session'
      ) {
        tickets++
        xsrf = req.headers['x-xsrf-token']
        if (holdTicket) {
          heldResponse = res
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ ticket: 'dev-ticket' }))
      }
      res.writeHead(404)
      res.end()
    })
    wss = new WebSocketServer({ noServer: true })
    api.on('upgrade', (req, socket, head) => {
      if (req.url !== '/SASjsApi/code/session?ticket=dev-ticket')
        return socket.destroy()
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws))
    })
    wss.on('connection', (ws) => {
      connections++
      ws.on('close', () => closed++)
      ws.on('message', (data) => runs.push(JSON.parse(data.toString())))
      ws.send(JSON.stringify({ type: 'ready' }))
    })
    await new Promise((r) => api.listen(0, '127.0.0.1', r))
    compiler = webpack({
      mode: 'development',
      devtool: false,
      context: web,
      entry: './scripts/fixtures/retained-session-dev-browser.tsx',
      output: { path: temp, filename: 'bundle.js' },
      resolve: { extensions: ['.tsx', '.ts', '.js', '.jsx'] },
      module: {
        rules: [
          {
            test: /\.tsx?$/,
            exclude: /node_modules/,
            use: [
              {
                loader: 'ts-loader',
                options: {
                  transpileOnly: true,
                  compilerOptions: { noEmit: false }
                }
              }
            ]
          }
        ]
      },
      plugins: [
        new webpack.DefinePlugin({
          'process.env.PORT_API': JSON.stringify(String(api.address().port))
        })
      ]
    })
    await new Promise((resolve, reject) =>
      compiler.run((error, stats) =>
        error
          ? reject(error)
          : stats.hasErrors()
            ? reject(new Error(stats.toString({ all: false, errors: true })))
            : resolve()
      )
    )
    site = createServer(async (req, res) => {
      res.setHeader(
        'Access-Control-Allow-Origin',
        `http://localhost:${site.address().port}`
      )
      res.setHeader('Access-Control-Allow-Credentials', 'true')
      res.setHeader(
        'Access-Control-Allow-Headers',
        'content-type, x-xsrf-token'
      )
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        return res.end()
      }
      if (
        req.url === '/SASjsApi/code/retained-session' &&
        req.method === 'POST'
      ) {
        untrustedPosts++
        untrustedXsrf = req.headers['x-xsrf-token']
        res.writeHead(403)
        return res.end()
      }
      if (req.url === '/bundle.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' })
        return res.end(await readFile(path.join(temp, 'bundle.js')))
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<div id="root"></div><script src="/bundle.js"></script>')
    })
    site.on('upgrade', (_req, socket) => {
      wrongUpgrades++
      socket.destroy()
    })
    await new Promise((r) => site.listen(0, '127.0.0.1', r))
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    })
    const page = await browser.newPage()
    await page.goto(`http://localhost:${site.address().port}/`)
    await page.evaluate(() => {
      document.cookie = 'XSRF-TOKEN=fixture-token; path=/'
    })
    await page.getByRole('button', { name: 'Connect' }).click()
    await page.waitForTimeout(50)
    const deadline = Date.now() + 5000
    while (!runs.length && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 25))
    {
      await page.getByRole('button', { name: 'Bob' }).click()
      const until = Date.now() + 2000
      while (!closed && Date.now() < until) await page.waitForTimeout(25)
      assert.equal(closed, 1, 'identity change closes prior socket')
      await page.getByRole('button', { name: 'Connect' }).click()
      await page.waitForTimeout(300)
      assert.equal(runs.length, 2, 'new identity gets a fresh socket')
      assert.equal(tickets, 2)
      await page.getByRole('button', { name: 'Logout' }).click()
      const untilLogout = Date.now() + 2000
      while (closed < 2 && Date.now() < untilLogout)
        await page.waitForTimeout(25)
      assert.equal(closed, 2, 'logout closes socket')
      holdTicket = true
      await page.getByRole('button', { name: 'Bob' }).click()
      await page.getByRole('button', { name: 'Connect' }).click()
      while (!heldResponse) await page.waitForTimeout(25)
      await page.getByRole('button', { name: 'Logout' }).click()
      heldResponse.writeHead(200, { 'content-type': 'application/json' })
      heldResponse.end(JSON.stringify({ ticket: 'dev-ticket' }))
      await page.waitForTimeout(300)
      assert.equal(runs.length, 2, 'pending ticket cannot open after logout')
      assert.equal(closed, 2)
      assert.equal(connections, 2, 'pending ticket cannot open a socket')
    }
    assert.equal(
      xsrf,
      'fixture-token',
      'cross-origin ticket carries CSRF header'
    )
    await page.getByRole('button', { name: 'Bob' }).click()
    await page.evaluate((url) => {
      window.untrustedUrl = url
    }, `http://127.0.0.1:${site.address().port}`)
    await page.getByRole('button', { name: 'Untrusted' }).click()
    await page.waitForTimeout(200)
    assert.equal(untrustedPosts, 1, 'untrusted server received request')
    assert.equal(
      untrustedXsrf,
      undefined,
      'untrusted target does not receive token'
    )
    assert.equal(tickets, 3)
    assert.equal(wrongUpgrades, 0)
    assert.deepEqual(runs, [
      { type: 'run', code: '%put DEV_ORIGIN;\n' },
      { type: 'run', code: '%put DEV_ORIGIN;\n' }
    ])
  } finally {
    await browser?.close()
    wss?.clients.forEach((ws) => ws.terminate())
    if (wss) await new Promise((r) => wss.close(r))
    if (api) await new Promise((r) => api.close(r))
    if (site) await new Promise((r) => site.close(r))
    if (compiler) await new Promise((r) => compiler.close(r))
    await rm(temp, { recursive: true, force: true })
  }
})
